import { createHash } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import { getTableClient } from './tableClient.js';

export interface RateLimit {
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface CounterEntity {
  windowStart: number;
  count: number;
}

const MAX_ATTEMPTS = 3;
const ALLOWED: RateLimitResult = { allowed: true, retryAfterSeconds: 0 };

function statusOf(err: unknown): number | undefined {
  return (err as { statusCode?: number } | null)?.statusCode;
}

/** Reads the counter row, or returns null when this client has no counter yet. */
async function readCounter(
  client: TableClient,
  partitionKey: string,
  rowKey: string
): Promise<(CounterEntity & { etag: string }) | null> {
  try {
    return await client.getEntity<CounterEntity>(partitionKey, rowKey);
  } catch (err) {
    if (statusOf(err) === 404) return null;
    throw err;
  }
}

/**
 * Runs a conditional write. Returns false when a concurrent request won the race
 * (signalled by `conflictStatus`) so the caller can re-read and retry.
 */
async function tryWrite(write: () => Promise<unknown>, conflictStatus: number): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (err) {
    if (statusOf(err) === conflictStatus) return false;
    throw err;
  }
}

/** Pseudonymous row key so raw client IPs are never written to storage. */
export function hashClientKey(clientIp: string): string {
  return createHash('sha256').update(clientIp).digest('hex').slice(0, 32);
}

/**
 * Fixed-window counter per (scope, client) stored in the `ratelimits` table.
 * Uses ETag optimistic concurrency so parallel requests from one client can't both slip under the limit.
 */
export async function checkRateLimit(
  scope: string,
  clientIp: string,
  { limit, windowMs }: RateLimit,
  now = Date.now()
): Promise<RateLimitResult> {
  const client = getTableClient('ratelimits');
  const partitionKey = scope;
  const rowKey = hashClientKey(clientIp);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const counter = await readCounter(client, partitionKey, rowKey);

    if (!counter) {
      // 409: another request created the counter first, so re-read it
      const created = await tryWrite(
        () => client.createEntity({ partitionKey, rowKey, windowStart: now, count: 1 }),
        409
      );
      if (created) return ALLOWED;
      continue;
    }

    const windowExpired = now - counter.windowStart >= windowMs;
    if (!windowExpired && counter.count >= limit) {
      return { allowed: false, retryAfterSeconds: Math.ceil((counter.windowStart + windowMs - now) / 1000) };
    }

    const next = windowExpired
      ? { windowStart: now, count: 1 }
      : { windowStart: counter.windowStart, count: counter.count + 1 };

    // 412: another request updated the counter since we read it, so re-read it
    const updated = await tryWrite(
      () => client.updateEntity({ partitionKey, rowKey, ...next }, 'Replace', { etag: counter.etag }),
      412
    );
    if (updated) return ALLOWED;
  }

  return { allowed: false, retryAfterSeconds: 1 };
}

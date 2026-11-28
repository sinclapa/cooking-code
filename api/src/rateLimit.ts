import { createHash } from 'node:crypto';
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

function statusOf(err: unknown): number | undefined {
  return (err as { statusCode?: number } | null)?.statusCode;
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
    let counter: CounterEntity & { etag: string };
    try {
      counter = await client.getEntity<CounterEntity>(partitionKey, rowKey);
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
      try {
        await client.createEntity({ partitionKey, rowKey, windowStart: now, count: 1 });
        return { allowed: true, retryAfterSeconds: 0 };
      } catch (createErr) {
        if (statusOf(createErr) === 409) continue; // another request created it first; re-read
        throw createErr;
      }
    }

    const windowExpired = now - counter.windowStart >= windowMs;
    if (!windowExpired && counter.count >= limit) {
      return { allowed: false, retryAfterSeconds: Math.ceil((counter.windowStart + windowMs - now) / 1000) };
    }

    const next = windowExpired
      ? { windowStart: now, count: 1 }
      : { windowStart: counter.windowStart, count: counter.count + 1 };

    try {
      await client.updateEntity({ partitionKey, rowKey, ...next }, 'Replace', { etag: counter.etag });
      return { allowed: true, retryAfterSeconds: 0 };
    } catch (err) {
      if (statusOf(err) === 412) continue; // another request updated it first; re-read
      throw err;
    }
  }

  return { allowed: false, retryAfterSeconds: 1 };
}

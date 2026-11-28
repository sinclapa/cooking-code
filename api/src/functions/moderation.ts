import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { getTableClient } from '../tableClient.js';
import { hasRole } from '../auth.js';

const ADMIN_ROLE = 'admin';
const VALID_ACTIONS = new Set(['approve', 'delete']);

interface PendingComment {
  partitionKey: string;
  rowKey: string;
  contentType: string | null;
  slug: string | null;
  name: string;
  body: string;
  createdAt: string;
}

function statusOf(err: unknown): number | undefined {
  return (err as { statusCode?: number } | null)?.statusCode;
}

/**
 * CSRF guard. A cross-site HTML form can only send form or text/plain bodies, and a cross-site
 * fetch with a JSON content type needs a CORS preflight that this API never approves, so requiring
 * application/json stops another site from riding the admin's login cookie.
 */
function isJsonRequest(req: HttpRequest): boolean {
  const contentType = req.headers.get('content-type') ?? '';
  return contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}

async function listPending(): Promise<PendingComment[]> {
  const client = getTableClient('comments');
  const pending: PendingComment[] = [];

  for await (const entity of client.listEntities({ queryOptions: { filter: 'approved eq false' } })) {
    pending.push({
      partitionKey: entity.partitionKey as string,
      rowKey: entity.rowKey as string,
      contentType: (entity.contentType as string | undefined) ?? null,
      slug: (entity.slug as string | undefined) ?? null,
      name: entity.name as string,
      body: entity.body as string,
      createdAt: new Date((entity.createdAt ?? entity.timestamp) as string).toISOString(),
    });
  }

  return pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Admin-only moderation API. Protected by the `/api/moderation/*` route rule in
 * staticwebapp.config.json, and re-checked here so a misconfigured route can't expose it.
 */
export async function moderationHandler(req: HttpRequest, _context: InvocationContext): Promise<HttpResponseInit> {
  if (!hasRole(req, ADMIN_ROLE)) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }

  if (req.method === 'GET') {
    return { status: 200, jsonBody: { comments: await listPending() } };
  }

  if (req.method === 'POST') {
    if (!isJsonRequest(req)) {
      return { status: 415, jsonBody: { error: 'Content-Type must be application/json' } };
    }

    let raw: Record<string, unknown>;
    try {
      raw = (await req.json()) as Record<string, unknown>;
    } catch {
      return { status: 400, jsonBody: { error: 'Invalid JSON' } };
    }

    const { partitionKey, rowKey, action } = raw ?? {};
    if (
      typeof partitionKey !== 'string' || !partitionKey ||
      typeof rowKey !== 'string' || !rowKey ||
      typeof action !== 'string' || !VALID_ACTIONS.has(action)
    ) {
      return { status: 400, jsonBody: { error: 'Invalid parameters' } };
    }

    const client = getTableClient('comments');
    try {
      if (action === 'approve') {
        await client.updateEntity({ partitionKey, rowKey, approved: true }, 'Merge');
      } else {
        await client.deleteEntity(partitionKey, rowKey);
      }
    } catch (err) {
      if (statusOf(err) === 404) return { status: 404, jsonBody: { error: 'Comment not found' } };
      throw err;
    }

    return { status: 204 };
  }

  return { status: 405 };
}

app.http('moderation', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  route: 'moderation/comments',
  handler: moderationHandler,
});

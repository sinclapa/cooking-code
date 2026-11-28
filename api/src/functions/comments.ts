import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { odata } from '@azure/data-tables';
import { getTableClient } from '../tableClient.js';
import { checkRateLimit } from '../rateLimit.js';
import { getClientIp } from '../clientIp.js';

const VALID_CONTENT_TYPES = new Set(['blog', 'article']);
const COMMENT_RATE_LIMIT = { limit: 3, windowMs: 10 * 60_000 };

// Azure Table Storage forbids / \ # ? in partition/row keys
function toPartitionKey(contentType: string, slug: string): string {
  return `${contentType}:${slug.replace(/[/\\#?]/g, '-')}`;
}

function stripHtml(input: string): string {
  let result = '';
  let inTag = false;
  for (const ch of input) {
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (!inTag) result += ch;
  }
  return result.trim();
}

/** Returns the validation error message for a submitted comment, or null when it's valid. */
function validateComment(contentType: string, slug: string, name: string, body: string): string | null {
  if (!VALID_CONTENT_TYPES.has(contentType) || !slug) return 'Invalid parameters';
  if (!name || name.length > 60) return 'Name must be 1–60 characters';
  if (!body || body.length > 1000) return 'Body must be 1–1000 characters';
  return null;
}

async function getComments(req: HttpRequest): Promise<HttpResponseInit> {
  const contentType = req.query.get('contentType') ?? '';
  const slug = req.query.get('slug') ?? '';

  if (!VALID_CONTENT_TYPES.has(contentType) || !slug) {
    return { status: 400, jsonBody: { error: 'Invalid parameters' } };
  }

  const client = getTableClient('comments');
  const comments: Array<{ id: string; name: string; body: string; createdAt: string }> = [];

  for await (const entity of client.listEntities({ queryOptions: { filter: odata`PartitionKey eq ${toPartitionKey(contentType, slug)}` } })) {
    if (!entity.approved) continue;
    comments.push({
      id: entity.rowKey as string,
      name: entity.name as string,
      body: entity.body as string,
      // Timestamp changes when a comment is approved, so prefer the stored creation time
      createdAt: new Date((entity.createdAt ?? entity.timestamp) as string).toISOString(),
    });
  }

  comments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { status: 200, jsonBody: { comments } };
}

async function postComment(req: HttpRequest): Promise<HttpResponseInit> {
  const raw = (await req.json()) as Record<string, string>;
  const { contentType, slug } = raw;
  const name = stripHtml(raw.name ?? '');
  const body = stripHtml(raw.body ?? '');

  const error = validateComment(contentType, slug, name, body);
  if (error) {
    return { status: 400, jsonBody: { error } };
  }

  const rateLimit = await checkRateLimit('comments', getClientIp(req), COMMENT_RATE_LIMIT);
  if (!rateLimit.allowed) {
    return {
      status: 429,
      headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
      jsonBody: { error: 'Too many comments. Please try again later.' },
    };
  }

  const client = getTableClient('comments');
  const createdAt = new Date().toISOString();
  const rowKey = `${createdAt}_${crypto.randomUUID().slice(0, 8)}`;

  // New comments stay hidden until approved on the /admin/comments moderation page
  await client.createEntity({
    partitionKey: toPartitionKey(contentType, slug),
    rowKey,
    contentType,
    slug,
    name,
    body,
    createdAt,
    approved: false,
  });

  return { status: 201, jsonBody: { id: rowKey, name, body, createdAt, pending: true } };
}

export async function commentsHandler(req: HttpRequest, _context: InvocationContext): Promise<HttpResponseInit> {
  if (req.method === 'GET') return getComments(req);
  if (req.method === 'POST') return postComment(req);
  return { status: 405 };
}

app.http('comments', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  handler: commentsHandler,
});

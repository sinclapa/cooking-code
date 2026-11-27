import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockListEntities = vi.fn();
const mockCreateEntity = vi.fn();
const mockTableClient = { listEntities: mockListEntities, createEntity: mockCreateEntity };

vi.mock('@azure/data-tables', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@azure/data-tables')>()),
  TableClient: { fromConnectionString: vi.fn(() => mockTableClient) },
}));

vi.mock('@azure/functions', () => ({
  app: { http: vi.fn() },
}));

const mockCheckRateLimit = vi.fn().mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
vi.mock('../rateLimit.js', () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}));

import { commentsHandler } from './comments.js';

function makeRequest(
  method: string,
  options: { query?: Record<string, string>; body?: unknown; headers?: Record<string, string> } = {}
) {
  return {
    method,
    query: new URLSearchParams(options.query ?? {}),
    headers: new Headers(options.headers ?? {}),
    json: () => Promise.resolve(options.body ?? {}),
  } as unknown as import('@azure/functions').HttpRequest;
}

function makeContext() {
  return { log: vi.fn() } as unknown as import('@azure/functions').InvocationContext;
}

function makeEntityIterator(entities: object[]) {
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const e of entities) yield e;
    },
  };
}

describe('commentsHandler - GET', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 400 when contentType is missing', async () => {
    const res = await commentsHandler(makeRequest('GET', { query: { slug: 'my-post' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when slug is missing', async () => {
    const res = await commentsHandler(makeRequest('GET', { query: { contentType: 'blog' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when contentType is invalid', async () => {
    const res = await commentsHandler(makeRequest('GET', { query: { contentType: 'video', slug: 'my-post' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 200 with approved comments sorted newest first', async () => {
    const now = new Date();
    const older = new Date(now.getTime() - 60000);

    mockListEntities.mockReturnValue(
      makeEntityIterator([
        { rowKey: 'older_abc', name: 'Alice', body: 'Great post', approved: true, timestamp: older },
        { rowKey: 'newer_xyz', name: 'Bob', body: 'Very helpful', approved: true, timestamp: now },
        { rowKey: 'hidden_123', name: 'Spammer', body: 'Buy now', approved: false, timestamp: now },
      ])
    );

    const res = await commentsHandler(makeRequest('GET', { query: { contentType: 'blog', slug: 'my-post' } }), makeContext());

    expect(res.status).toBe(200);
    const body = res.jsonBody as { comments: Array<{ id: string; name: string; body: string }> };
    expect(body.comments).toHaveLength(2);
    expect(body.comments[0].name).toBe('Bob');
    expect(body.comments[1].name).toBe('Alice');
    expect(body.comments[0]).toMatchObject({ id: 'newer_xyz', name: 'Bob', body: 'Very helpful' });
  });

  it('reports the stored createdAt rather than the last-modified timestamp', async () => {
    mockListEntities.mockReturnValue(
      makeEntityIterator([
        {
          rowKey: 'abc',
          name: 'Alice',
          body: 'Great post',
          approved: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          timestamp: '2026-03-01T00:00:00.000Z',
        },
      ])
    );

    const res = await commentsHandler(makeRequest('GET', { query: { contentType: 'blog', slug: 'my-post' } }), makeContext());

    const body = res.jsonBody as { comments: Array<{ createdAt: string }> };
    expect(body.comments[0].createdAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('returns 200 with empty comments array when none exist', async () => {
    mockListEntities.mockReturnValue(makeEntityIterator([]));

    const res = await commentsHandler(makeRequest('GET', { query: { contentType: 'article', slug: 'my-article' } }), makeContext());

    expect(res.status).toBe(200);
    expect((res.jsonBody as { comments: unknown[] }).comments).toHaveLength(0);
  });
});

describe('commentsHandler - POST', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 400 when contentType is missing', async () => {
    const res = await commentsHandler(makeRequest('POST', { body: { slug: 'my-post', name: 'Alice', body: 'Great' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when slug is missing', async () => {
    const res = await commentsHandler(makeRequest('POST', { body: { contentType: 'blog', name: 'Alice', body: 'Great' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when name is empty', async () => {
    const res = await commentsHandler(makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: '', body: 'Great' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when body is empty', async () => {
    const res = await commentsHandler(makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: 'Alice', body: '' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when name exceeds 60 characters', async () => {
    const res = await commentsHandler(
      makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: 'A'.repeat(61), body: 'Great' } }),
      makeContext()
    );
    expect(res.status).toBe(400);
  });

  it('returns 400 when body exceeds 1000 characters', async () => {
    const res = await commentsHandler(
      makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: 'Alice', body: 'B'.repeat(1001) } }),
      makeContext()
    );
    expect(res.status).toBe(400);
  });

  it('stores the comment as pending moderation and returns 201', async () => {
    mockCreateEntity.mockResolvedValue({});

    const res = await commentsHandler(
      makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: 'Alice', body: 'Great post!' } }),
      makeContext()
    );

    expect(res.status).toBe(201);
    const comment = res.jsonBody as { id: string; name: string; body: string; createdAt: string; pending: boolean };
    expect(comment.name).toBe('Alice');
    expect(comment.body).toBe('Great post!');
    expect(comment.id).toBeDefined();
    expect(comment.createdAt).toBeDefined();
    expect(comment.pending).toBe(true);
    expect(mockCreateEntity).toHaveBeenCalledWith(
      expect.objectContaining({
        partitionKey: 'blog:my-post',
        contentType: 'blog',
        slug: 'my-post',
        name: 'Alice',
        body: 'Great post!',
        createdAt: comment.createdAt,
        approved: false,
      })
    );
  });

  it('rate limits comments per client IP', async () => {
    mockCreateEntity.mockResolvedValue({});

    await commentsHandler(
      makeRequest('POST', {
        body: { contentType: 'blog', slug: 'my-post', name: 'Alice', body: 'Great post!' },
        headers: { 'x-forwarded-for': '203.0.113.5:54321' },
      }),
      makeContext()
    );

    expect(mockCheckRateLimit).toHaveBeenCalledWith('comments', '203.0.113.5', { limit: 3, windowMs: 600_000 });
  });

  it('returns 429 with Retry-After and does not save when the rate limit is exceeded', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 120 });

    const res = await commentsHandler(
      makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: 'Alice', body: 'Great post!' } }),
      makeContext()
    );

    expect(res.status).toBe(429);
    expect(res.headers).toEqual({ 'Retry-After': '120' });
    expect(mockCreateEntity).not.toHaveBeenCalled();
  });

  it('does not count invalid requests against the rate limit', async () => {
    await commentsHandler(makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: '', body: '' } }), makeContext());

    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('sanitizes slug by replacing forbidden Table Storage characters', async () => {
    mockCreateEntity.mockResolvedValue({});

    const res = await commentsHandler(
      makeRequest('POST', { body: { contentType: 'article', slug: 'ccdiary/bicep-deep-dive', name: 'Alice', body: 'Great!' } }),
      makeContext()
    );

    expect(res.status).toBe(201);
    expect(mockCreateEntity).toHaveBeenCalledWith(
      expect.objectContaining({ partitionKey: 'article:ccdiary-bicep-deep-dive' })
    );
  });

  it('strips HTML tags from name and body', async () => {
    mockCreateEntity.mockResolvedValue({});

    const res = await commentsHandler(
      makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', name: '<b>Alice</b>', body: '<script>alert(1)</script>Nice post' } }),
      makeContext()
    );

    expect(res.status).toBe(201);
    const comment = res.jsonBody as { name: string; body: string };
    expect(comment.name).toBe('Alice');
    expect(comment.body).toBe('alert(1)Nice post');
  });
});

describe('commentsHandler - query injection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('escapes quotes in slug so it cannot alter the table filter', async () => {
    mockListEntities.mockReturnValue(makeEntityIterator([]));

    const res = await commentsHandler(
      makeRequest('GET', { query: { contentType: 'blog', slug: "x' or PartitionKey ne '" } }),
      makeContext()
    );

    expect(res.status).toBe(200);
    expect(mockListEntities).toHaveBeenCalledWith({
      queryOptions: { filter: "PartitionKey eq 'blog:x'' or PartitionKey ne '''" },
    });
  });
});

describe('commentsHandler - unsupported method', () => {
  it('returns 405', async () => {
    const res = await commentsHandler(makeRequest('DELETE'), makeContext());
    expect(res.status).toBe(405);
  });
});

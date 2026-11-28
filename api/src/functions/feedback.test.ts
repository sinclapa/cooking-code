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

import { feedbackHandler } from './feedback.js';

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

describe('feedbackHandler - GET', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 400 when contentType is missing', async () => {
    const res = await feedbackHandler(makeRequest('GET', { query: { slug: 'my-post' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when slug is missing', async () => {
    const res = await feedbackHandler(makeRequest('GET', { query: { contentType: 'blog' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when contentType is invalid', async () => {
    const res = await feedbackHandler(makeRequest('GET', { query: { contentType: 'invalid', slug: 'my-post' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 200 with thumbsUp and thumbsDown counts', async () => {
    mockListEntities.mockReturnValue(makeEntityIterator([{ rating: 'up' }, { rating: 'up' }, { rating: 'down' }]));

    const res = await feedbackHandler(makeRequest('GET', { query: { contentType: 'blog', slug: 'my-post' } }), makeContext());

    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ thumbsUp: 2, thumbsDown: 1 });
  });

  it('returns 200 with zero counts when no ratings exist', async () => {
    mockListEntities.mockReturnValue(makeEntityIterator([]));

    const res = await feedbackHandler(makeRequest('GET', { query: { contentType: 'article', slug: 'my-article' } }), makeContext());

    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ thumbsUp: 0, thumbsDown: 0 });
  });
});

describe('feedbackHandler - POST', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 400 when contentType is missing', async () => {
    const res = await feedbackHandler(makeRequest('POST', { body: { slug: 'my-post', rating: 'up' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when slug is missing', async () => {
    const res = await feedbackHandler(makeRequest('POST', { body: { contentType: 'blog', rating: 'up' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when rating is invalid', async () => {
    const res = await feedbackHandler(makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', rating: 'meh' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 400 when contentType is invalid', async () => {
    const res = await feedbackHandler(makeRequest('POST', { body: { contentType: 'video', slug: 'my-post', rating: 'up' } }), makeContext());
    expect(res.status).toBe(400);
  });

  it('creates entity and returns 201 with updated counts', async () => {
    mockCreateEntity.mockResolvedValue({});
    mockListEntities.mockReturnValue(makeEntityIterator([{ rating: 'up' }, { rating: 'up' }]));

    const res = await feedbackHandler(
      makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', rating: 'up' } }),
      makeContext()
    );

    expect(res.status).toBe(201);
    expect(res.jsonBody).toEqual({ thumbsUp: 2, thumbsDown: 0 });
    expect(mockCreateEntity).toHaveBeenCalledWith(
      expect.objectContaining({ partitionKey: 'blog:my-post', rating: 'up' })
    );
  });

  it('sanitizes slug by replacing forbidden Table Storage characters', async () => {
    mockCreateEntity.mockResolvedValue({});
    mockListEntities.mockReturnValue(makeEntityIterator([]));

    const res = await feedbackHandler(
      makeRequest('POST', { body: { contentType: 'article', slug: 'ccdiary/bicep-deep-dive', rating: 'up' } }),
      makeContext()
    );

    expect(res.status).toBe(201);
    expect(mockCreateEntity).toHaveBeenCalledWith(
      expect.objectContaining({ partitionKey: 'article:ccdiary-bicep-deep-dive' })
    );
  });
});

describe('feedbackHandler - rate limiting', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rate limits votes per client IP', async () => {
    mockCreateEntity.mockResolvedValue({});
    mockListEntities.mockReturnValue(makeEntityIterator([]));

    await feedbackHandler(
      makeRequest('POST', {
        body: { contentType: 'blog', slug: 'my-post', rating: 'up' },
        headers: { 'x-forwarded-for': '203.0.113.5' },
      }),
      makeContext()
    );

    expect(mockCheckRateLimit).toHaveBeenCalledWith('feedback', '203.0.113.5', { limit: 20, windowMs: 3_600_000 });
  });

  it('returns 429 with Retry-After and does not save when the rate limit is exceeded', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 300 });

    const res = await feedbackHandler(
      makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', rating: 'up' } }),
      makeContext()
    );

    expect(res.status).toBe(429);
    expect(res.headers).toEqual({ 'Retry-After': '300' });
    expect(mockCreateEntity).not.toHaveBeenCalled();
  });

  it('does not count invalid requests against the rate limit', async () => {
    await feedbackHandler(makeRequest('POST', { body: { contentType: 'blog', slug: 'my-post', rating: 'meh' } }), makeContext());

    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });
});

describe('feedbackHandler - query injection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('escapes quotes in slug so it cannot alter the table filter', async () => {
    mockListEntities.mockReturnValue(makeEntityIterator([]));

    const res = await feedbackHandler(
      makeRequest('GET', { query: { contentType: 'blog', slug: "x' or PartitionKey ne '" } }),
      makeContext()
    );

    expect(res.status).toBe(200);
    expect(mockListEntities).toHaveBeenCalledWith({
      queryOptions: { filter: "PartitionKey eq 'blog:x'' or PartitionKey ne '''" },
    });
  });
});

describe('feedbackHandler - unsupported method', () => {
  it('returns 405', async () => {
    const res = await feedbackHandler(makeRequest('DELETE'), makeContext());
    expect(res.status).toBe(405);
  });
});

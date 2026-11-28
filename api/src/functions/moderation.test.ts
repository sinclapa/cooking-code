import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockListEntities = vi.fn();
const mockUpdateEntity = vi.fn();
const mockDeleteEntity = vi.fn();
const mockTableClient = { listEntities: mockListEntities, updateEntity: mockUpdateEntity, deleteEntity: mockDeleteEntity };

vi.mock('@azure/data-tables', () => ({
  TableClient: { fromConnectionString: vi.fn(() => mockTableClient) },
}));

vi.mock('@azure/functions', () => ({
  app: { http: vi.fn() },
}));

import { moderationHandler } from './moderation.js';

function principal(roles: string[]): string {
  return Buffer.from(
    JSON.stringify({ identityProvider: 'github', userId: 'u1', userDetails: 'octocat', userRoles: roles })
  ).toString('base64');
}

const ADMIN = principal(['anonymous', 'authenticated', 'admin']);

interface RequestOptions {
  body?: unknown;
  principal?: string;
  invalidJson?: boolean;
  /** Defaults to application/json for POST; null sends no Content-Type header. */
  contentType?: string | null;
}

function makeRequest(method: string, options: RequestOptions = {}) {
  const headers = new Headers(options.principal ? { 'x-ms-client-principal': options.principal } : {});
  const contentType = options.contentType === undefined && method === 'POST' ? 'application/json' : options.contentType;
  if (contentType) headers.set('content-type', contentType);
  return {
    method,
    headers,
    json: () => (options.invalidJson ? Promise.reject(new SyntaxError('bad json')) : Promise.resolve(options.body ?? {})),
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

function storageError(statusCode: number) {
  return Object.assign(new Error(`status ${statusCode}`), { statusCode });
}

describe('moderationHandler - authorization', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 403 for anonymous requests', async () => {
    const res = await moderationHandler(makeRequest('GET'), makeContext());
    expect(res.status).toBe(403);
    expect(mockListEntities).not.toHaveBeenCalled();
  });

  it('returns 403 for signed-in users without the admin role', async () => {
    const res = await moderationHandler(makeRequest('GET', { principal: principal(['anonymous', 'authenticated']) }), makeContext());
    expect(res.status).toBe(403);
  });

  it('returns 403 for a POST without the admin role', async () => {
    const res = await moderationHandler(
      makeRequest('POST', { body: { partitionKey: 'blog:my-post', rowKey: 'r1', action: 'delete' } }),
      makeContext()
    );
    expect(res.status).toBe(403);
    expect(mockDeleteEntity).not.toHaveBeenCalled();
  });
});

describe('moderationHandler - GET', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists pending comments oldest first', async () => {
    mockListEntities.mockReturnValue(
      makeEntityIterator([
        {
          partitionKey: 'blog:my-post',
          rowKey: 'r2',
          contentType: 'blog',
          slug: 'my-post',
          name: 'Bob',
          body: 'Second',
          createdAt: '2026-02-01T00:00:00.000Z',
        },
        {
          partitionKey: 'article:ccdiary-bicep-deep-dive',
          rowKey: 'r1',
          name: 'Alice',
          body: 'First',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      ])
    );

    const res = await moderationHandler(makeRequest('GET', { principal: ADMIN }), makeContext());

    expect(res.status).toBe(200);
    expect(mockListEntities).toHaveBeenCalledWith({ queryOptions: { filter: 'approved eq false' } });
    expect(res.jsonBody).toEqual({
      comments: [
        {
          partitionKey: 'article:ccdiary-bicep-deep-dive',
          rowKey: 'r1',
          contentType: null,
          slug: null,
          name: 'Alice',
          body: 'First',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          partitionKey: 'blog:my-post',
          rowKey: 'r2',
          contentType: 'blog',
          slug: 'my-post',
          name: 'Bob',
          body: 'Second',
          createdAt: '2026-02-01T00:00:00.000Z',
        },
      ],
    });
  });
});

describe('moderationHandler - POST', () => {
  beforeEach(() => vi.clearAllMocks());

  it('approves a comment', async () => {
    mockUpdateEntity.mockResolvedValue({});

    const res = await moderationHandler(
      makeRequest('POST', { principal: ADMIN, body: { partitionKey: 'blog:my-post', rowKey: 'r1', action: 'approve' } }),
      makeContext()
    );

    expect(res.status).toBe(204);
    expect(mockUpdateEntity).toHaveBeenCalledWith({ partitionKey: 'blog:my-post', rowKey: 'r1', approved: true }, 'Merge');
  });

  it('deletes a comment', async () => {
    mockDeleteEntity.mockResolvedValue({});

    const res = await moderationHandler(
      makeRequest('POST', { principal: ADMIN, body: { partitionKey: 'blog:my-post', rowKey: 'r1', action: 'delete' } }),
      makeContext()
    );

    expect(res.status).toBe(204);
    expect(mockDeleteEntity).toHaveBeenCalledWith('blog:my-post', 'r1');
  });

  it.each([
    ['missing partitionKey', { rowKey: 'r1', action: 'approve' }],
    ['missing rowKey', { partitionKey: 'blog:my-post', action: 'approve' }],
    ['non-string rowKey', { partitionKey: 'blog:my-post', rowKey: 5, action: 'approve' }],
    ['unknown action', { partitionKey: 'blog:my-post', rowKey: 'r1', action: 'publish' }],
  ])('returns 400 for %s', async (_label, body) => {
    const res = await moderationHandler(makeRequest('POST', { principal: ADMIN, body }), makeContext());
    expect(res.status).toBe(400);
    expect(mockUpdateEntity).not.toHaveBeenCalled();
    expect(mockDeleteEntity).not.toHaveBeenCalled();
  });

  it.each([
    ['no Content-Type', null],
    ['text/plain (cross-site form trick)', 'text/plain'],
    ['a urlencoded form', 'application/x-www-form-urlencoded'],
    ['a multipart form', 'multipart/form-data; boundary=x'],
  ])('returns 415 for %s', async (_label, contentType) => {
    const res = await moderationHandler(
      makeRequest('POST', {
        principal: ADMIN,
        contentType,
        body: { partitionKey: 'blog:my-post', rowKey: 'r1', action: 'approve' },
      }),
      makeContext()
    );

    expect(res.status).toBe(415);
    expect(mockUpdateEntity).not.toHaveBeenCalled();
    expect(mockDeleteEntity).not.toHaveBeenCalled();
  });

  it('accepts a JSON Content-Type with parameters and any casing', async () => {
    mockUpdateEntity.mockResolvedValue({});

    const res = await moderationHandler(
      makeRequest('POST', {
        principal: ADMIN,
        contentType: 'Application/JSON; charset=UTF-8',
        body: { partitionKey: 'blog:my-post', rowKey: 'r1', action: 'approve' },
      }),
      makeContext()
    );

    expect(res.status).toBe(204);
  });

  it('returns 400 for a malformed JSON body', async () => {
    const res = await moderationHandler(makeRequest('POST', { principal: ADMIN, invalidJson: true }), makeContext());
    expect(res.status).toBe(400);
  });

  it('returns 404 when the comment no longer exists', async () => {
    mockUpdateEntity.mockRejectedValue(storageError(404));

    const res = await moderationHandler(
      makeRequest('POST', { principal: ADMIN, body: { partitionKey: 'blog:my-post', rowKey: 'gone', action: 'approve' } }),
      makeContext()
    );

    expect(res.status).toBe(404);
  });

  it('propagates unexpected storage errors', async () => {
    mockDeleteEntity.mockRejectedValue(storageError(500));

    await expect(
      moderationHandler(
        makeRequest('POST', { principal: ADMIN, body: { partitionKey: 'blog:my-post', rowKey: 'r1', action: 'delete' } }),
        makeContext()
      )
    ).rejects.toThrow('status 500');
  });
});

describe('moderationHandler - unsupported method', () => {
  it('returns 405', async () => {
    const res = await moderationHandler(makeRequest('PUT', { principal: ADMIN }), makeContext());
    expect(res.status).toBe(405);
  });
});

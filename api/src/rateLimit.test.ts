import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetEntity = vi.fn();
const mockCreateEntity = vi.fn();
const mockUpdateEntity = vi.fn();
const mockTableClient = { getEntity: mockGetEntity, createEntity: mockCreateEntity, updateEntity: mockUpdateEntity };

vi.mock('@azure/data-tables', () => ({
  TableClient: { fromConnectionString: vi.fn(() => mockTableClient) },
}));

import { checkRateLimit, hashClientKey } from './rateLimit.js';

const LIMIT = { limit: 3, windowMs: 60_000 };
const NOW = 1_800_000_000_000;

function storageError(statusCode: number) {
  return Object.assign(new Error(`status ${statusCode}`), { statusCode });
}

describe('hashClientKey', () => {
  it('returns a stable 32-character hex digest that does not contain the IP', () => {
    const key = hashClientKey('203.0.113.5');
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).toBe(hashClientKey('203.0.113.5'));
    expect(key).not.toBe(hashClientKey('203.0.113.6'));
  });
});

describe('checkRateLimit', () => {
  beforeEach(() => vi.clearAllMocks());

  it('creates a counter and allows the first request from a client', async () => {
    mockGetEntity.mockRejectedValue(storageError(404));
    mockCreateEntity.mockResolvedValue({});

    const result = await checkRateLimit('comments', '203.0.113.5', LIMIT, NOW);

    expect(result).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(mockCreateEntity).toHaveBeenCalledWith({
      partitionKey: 'comments',
      rowKey: hashClientKey('203.0.113.5'),
      windowStart: NOW,
      count: 1,
    });
  });

  it('increments the counter while under the limit', async () => {
    mockGetEntity.mockResolvedValue({ windowStart: NOW - 1000, count: 2, etag: 'W/"1"' });
    mockUpdateEntity.mockResolvedValue({});

    const result = await checkRateLimit('comments', '203.0.113.5', LIMIT, NOW);

    expect(result.allowed).toBe(true);
    expect(mockUpdateEntity).toHaveBeenCalledWith(
      { partitionKey: 'comments', rowKey: hashClientKey('203.0.113.5'), windowStart: NOW - 1000, count: 3 },
      'Replace',
      { etag: 'W/"1"' }
    );
  });

  it('denies the request once the limit is reached and reports when to retry', async () => {
    mockGetEntity.mockResolvedValue({ windowStart: NOW - 15_000, count: 3, etag: 'W/"1"' });

    const result = await checkRateLimit('comments', '203.0.113.5', LIMIT, NOW);

    expect(result).toEqual({ allowed: false, retryAfterSeconds: 45 });
    expect(mockUpdateEntity).not.toHaveBeenCalled();
  });

  it('starts a new window once the previous one has expired', async () => {
    mockGetEntity.mockResolvedValue({ windowStart: NOW - 60_000, count: 3, etag: 'W/"1"' });
    mockUpdateEntity.mockResolvedValue({});

    const result = await checkRateLimit('comments', '203.0.113.5', LIMIT, NOW);

    expect(result.allowed).toBe(true);
    expect(mockUpdateEntity).toHaveBeenCalledWith(
      expect.objectContaining({ windowStart: NOW, count: 1 }),
      'Replace',
      { etag: 'W/"1"' }
    );
  });

  it('re-reads and retries when a concurrent request updated the counter first', async () => {
    mockGetEntity
      .mockResolvedValueOnce({ windowStart: NOW - 1000, count: 1, etag: 'W/"1"' })
      .mockResolvedValueOnce({ windowStart: NOW - 1000, count: 2, etag: 'W/"2"' });
    mockUpdateEntity.mockRejectedValueOnce(storageError(412)).mockResolvedValueOnce({});

    const result = await checkRateLimit('comments', '203.0.113.5', LIMIT, NOW);

    expect(result.allowed).toBe(true);
    expect(mockUpdateEntity).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 3 }),
      'Replace',
      { etag: 'W/"2"' }
    );
  });

  it('re-reads when a concurrent request created the counter first', async () => {
    mockGetEntity
      .mockRejectedValueOnce(storageError(404))
      .mockResolvedValueOnce({ windowStart: NOW, count: 1, etag: 'W/"1"' });
    mockCreateEntity.mockRejectedValueOnce(storageError(409));
    mockUpdateEntity.mockResolvedValue({});

    const result = await checkRateLimit('comments', '203.0.113.5', LIMIT, NOW);

    expect(result.allowed).toBe(true);
    expect(mockUpdateEntity).toHaveBeenCalledWith(expect.objectContaining({ count: 2 }), 'Replace', { etag: 'W/"1"' });
  });

  it('denies the request when contention persists across every retry', async () => {
    mockGetEntity.mockResolvedValue({ windowStart: NOW - 1000, count: 1, etag: 'W/"1"' });
    mockUpdateEntity.mockRejectedValue(storageError(412));

    const result = await checkRateLimit('comments', '203.0.113.5', LIMIT, NOW);

    expect(result).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(mockUpdateEntity).toHaveBeenCalledTimes(3);
  });

  it('propagates unexpected storage errors', async () => {
    mockGetEntity.mockRejectedValue(storageError(500));

    await expect(checkRateLimit('comments', '203.0.113.5', LIMIT, NOW)).rejects.toThrow('status 500');
  });

  it('propagates unexpected errors when creating the counter', async () => {
    mockGetEntity.mockRejectedValue(storageError(404));
    mockCreateEntity.mockRejectedValue(storageError(500));

    await expect(checkRateLimit('comments', '203.0.113.5', LIMIT, NOW)).rejects.toThrow('status 500');
  });

  it('propagates unexpected errors when updating the counter', async () => {
    mockGetEntity.mockResolvedValue({ windowStart: NOW - 1000, count: 1, etag: 'W/"1"' });
    mockUpdateEntity.mockRejectedValue(storageError(500));

    await expect(checkRateLimit('comments', '203.0.113.5', LIMIT, NOW)).rejects.toThrow('status 500');
  });
});

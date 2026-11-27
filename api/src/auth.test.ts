import { describe, it, expect } from 'vitest';
import { getClientPrincipal, hasRole } from './auth.js';

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64');
}

function makeRequest(principal?: string) {
  const headers = new Headers(principal === undefined ? {} : { 'x-ms-client-principal': principal });
  return { headers } as unknown as import('@azure/functions').HttpRequest;
}

const adminPrincipal = {
  identityProvider: 'github',
  userId: 'abc123',
  userDetails: 'octocat',
  userRoles: ['anonymous', 'authenticated', 'admin'],
};

describe('getClientPrincipal', () => {
  it('decodes the base64 x-ms-client-principal header', () => {
    expect(getClientPrincipal(makeRequest(encode(adminPrincipal)))).toEqual(adminPrincipal);
  });

  it('returns null when the header is missing', () => {
    expect(getClientPrincipal(makeRequest())).toBeNull();
  });

  it('returns null when the header is not valid JSON', () => {
    expect(getClientPrincipal(makeRequest(Buffer.from('not json').toString('base64')))).toBeNull();
  });

  it('returns null when userRoles is not an array', () => {
    expect(getClientPrincipal(makeRequest(encode({ ...adminPrincipal, userRoles: 'admin' })))).toBeNull();
  });
});

describe('hasRole', () => {
  it('returns true when the principal has the role', () => {
    expect(hasRole(makeRequest(encode(adminPrincipal)), 'admin')).toBe(true);
  });

  it('returns false when the principal lacks the role', () => {
    const user = { ...adminPrincipal, userRoles: ['anonymous', 'authenticated'] };
    expect(hasRole(makeRequest(encode(user)), 'admin')).toBe(false);
  });

  it('returns false for anonymous requests', () => {
    expect(hasRole(makeRequest(), 'admin')).toBe(false);
  });
});

import { describe, it, expect } from 'vitest';
import { getClientIp } from './clientIp.js';

function makeRequest(headers: Record<string, string> = {}) {
  return { headers: new Headers(headers) } as unknown as import('@azure/functions').HttpRequest;
}

describe('getClientIp', () => {
  it('returns the first entry of x-forwarded-for', () => {
    expect(getClientIp(makeRequest({ 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }))).toBe('203.0.113.5');
  });

  it('strips the port from an IPv4 address', () => {
    expect(getClientIp(makeRequest({ 'x-forwarded-for': '203.0.113.5:54321' }))).toBe('203.0.113.5');
  });

  it('returns a bare IPv6 address unchanged', () => {
    expect(getClientIp(makeRequest({ 'x-forwarded-for': '2001:db8::1' }))).toBe('2001:db8::1');
  });

  it('strips brackets and port from an IPv6 address', () => {
    expect(getClientIp(makeRequest({ 'x-forwarded-for': '[2001:db8::1]:443' }))).toBe('2001:db8::1');
  });

  it('returns "unknown" when the header is missing', () => {
    expect(getClientIp(makeRequest())).toBe('unknown');
  });

  it('returns "unknown" when the header is blank', () => {
    expect(getClientIp(makeRequest({ 'x-forwarded-for': '  ' }))).toBe('unknown');
  });
});

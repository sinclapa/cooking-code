import type { HttpRequest } from '@azure/functions';

/**
 * Best-effort client IP for rate limiting, taken from the first `x-forwarded-for` entry
 * set by the Static Web Apps edge. Handles `ip:port`, bare IPv6 and `[ipv6]:port` forms.
 */
export function getClientIp(req: HttpRequest): string {
  const first = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim();
  if (!first) return 'unknown';

  if (first.startsWith('[')) {
    const end = first.indexOf(']');
    return end > 1 ? first.slice(1, end) : first;
  }

  const parts = first.split(':');
  // Exactly one colon means IPv4 with a port; more than one is a bare IPv6 address
  return parts.length === 2 ? parts[0] : first;
}

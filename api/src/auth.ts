import type { HttpRequest } from '@azure/functions';

export interface ClientPrincipal {
  identityProvider: string;
  userId: string;
  userDetails: string;
  userRoles: string[];
}

/** Decodes the `x-ms-client-principal` header that Static Web Apps adds for signed-in users. */
export function getClientPrincipal(req: HttpRequest): ClientPrincipal | null {
  const header = req.headers.get('x-ms-client-principal');
  if (!header) return null;

  try {
    const principal = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as ClientPrincipal;
    return Array.isArray(principal?.userRoles) ? principal : null;
  } catch {
    return null;
  }
}

export function hasRole(req: HttpRequest, role: string): boolean {
  return getClientPrincipal(req)?.userRoles.includes(role) ?? false;
}

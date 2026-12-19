// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

export interface OAuthConfiguration {
  readonly publicBaseUrl: string;
  readonly issuer: string;
  readonly resource: string;
  readonly metadataUrl: string;
  readonly requiredScope: string;
}

export type OAuthConfigurationResult =
  { readonly ok: true; readonly value: OAuthConfiguration } | { readonly ok: false };

export interface OAuthPrincipal {
  readonly id: string;
  readonly groups: readonly string[];
  readonly scopes: readonly string[];
}

export interface RefreshTokenClient {
  readonly clientAuthMethod?: string | undefined;
  grantTypeAllowed(grantType: string): boolean;
}

export interface RefreshTokenSource {
  readonly resource?: string | string[] | undefined;
  readonly scopes: ReadonlySet<string>;
}

const configurationSchema = z
  .object({
    publicBaseUrl: z.url(),
    requiredScope: z.string().regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/u),
  })
  .strict();

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    hostname.startsWith('127.') ||
    hostname.endsWith('.localhost')
  );
}

export function isSecureOrLoopback(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname));
}

export function parseOAuthConfiguration(input: unknown): OAuthConfigurationResult {
  const parsed = configurationSchema.safeParse(input);
  if (!parsed.success) return { ok: false };

  const baseUrl = new URL(parsed.data.publicBaseUrl);
  if (
    !isSecureOrLoopback(baseUrl) ||
    baseUrl.username.length > 0 ||
    baseUrl.password.length > 0 ||
    baseUrl.pathname !== '/' ||
    baseUrl.search.length > 0 ||
    baseUrl.hash.length > 0
  ) {
    return { ok: false };
  }

  const origin = baseUrl.origin;
  return {
    ok: true,
    value: {
      publicBaseUrl: origin,
      issuer: origin,
      resource: new URL('/mcp', origin).toString(),
      metadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', origin).toString(),
      requiredScope: parsed.data.requiredScope,
    },
  };
}

export function getProtectedResourceMetadata(config: OAuthConfiguration): Record<string, unknown> {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [config.requiredScope],
  };
}

export function getAuthorizationServerMetadata(
  config: OAuthConfiguration,
): Record<string, unknown> {
  return {
    issuer: config.issuer,
    authorization_endpoint: `${config.issuer}/oauth/authorize`,
    token_endpoint: `${config.issuer}/oauth/token`,
    registration_endpoint: `${config.issuer}/oauth/register`,
    revocation_endpoint: `${config.issuer}/oauth/revoke`,
    jwks_uri: `${config.issuer}/oauth/jwks`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [config.requiredScope],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: false,
  };
}

/** Accepts only the canonical MCP resource and scope plus optional openid scope. */
export function validateAuthorizationRequest(
  config: OAuthConfiguration,
  resources: readonly string[],
  rawScope: string | null,
): 'invalid_target' | 'invalid_scope' | null {
  if (resources.length > 1) return 'invalid_target';
  const resource = resources[0] ?? config.resource;
  if (resource !== config.resource) return 'invalid_target';
  const requestedScopes = (rawScope ?? '').split(/\s+/u).filter((scope) => scope.length > 0);
  return requestedScopes.some((scope) => scope !== 'openid' && scope !== config.requiredScope)
    ? 'invalid_scope'
    : null;
}

/** Public MCP clients receive refresh tokens only after consent for this resource. */
export function canIssueRefreshToken(
  client: Pick<RefreshTokenClient, 'clientAuthMethod' | 'grantTypeAllowed'> | undefined,
  source: RefreshTokenSource,
  config: OAuthConfiguration,
): boolean {
  return (
    client !== undefined &&
    client.clientAuthMethod === 'none' &&
    client.grantTypeAllowed('refresh_token') &&
    source.resource === config.resource &&
    source.scopes.has(config.requiredScope)
  );
}

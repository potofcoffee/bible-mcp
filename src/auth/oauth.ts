// SPDX-License-Identifier: GPL-3.0-or-later
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { JWTVerifyGetKey, JWTPayload } from 'jose';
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

export interface AccessTokenVerificationOptions {
  readonly issuer: string;
  readonly resource: string;
  readonly keySet: JWTVerifyGetKey;
}

const configurationSchema = z
  .object({
    publicBaseUrl: z.url(),
    issuer: z.url(),
    requiredScope: z.string().regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/u),
  })
  .strict();

const issuerMetadataSchema = z.object({ issuer: z.url(), jwks_uri: z.url() }).loose();

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    hostname.startsWith('127.') ||
    hostname.endsWith('.localhost')
  );
}

function isSecureOrLoopback(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname));
}

function isIssuerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      isSecureOrLoopback(url) &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.search.length === 0 &&
      url.hash.length === 0
    );
  } catch {
    return false;
  }
}

export function parseOAuthConfiguration(input: unknown): OAuthConfigurationResult {
  const parsed = configurationSchema.safeParse(input);
  if (!parsed.success) return { ok: false };

  const baseUrl = new URL(parsed.data.publicBaseUrl);
  if (
    !isSecureOrLoopback(baseUrl) ||
    !isIssuerUrl(parsed.data.issuer) ||
    baseUrl.username.length > 0 ||
    baseUrl.password.length > 0 ||
    baseUrl.pathname !== '/' ||
    baseUrl.search.length > 0 ||
    baseUrl.hash.length > 0
  ) {
    return { ok: false };
  }

  const resource = new URL('/mcp', baseUrl).toString();
  const metadataUrl = new URL('/.well-known/oauth-protected-resource/mcp', baseUrl).toString();
  return {
    ok: true,
    value: {
      publicBaseUrl: baseUrl.origin,
      issuer: parsed.data.issuer,
      resource,
      metadataUrl,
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

function readScopeClaims(payload: JWTPayload): readonly string[] | undefined {
  const rawScope = payload['scope'] ?? payload['scp'];
  if (typeof rawScope === 'string') {
    return rawScope.split(/\s+/u).filter((scope) => scope.length > 0);
  }
  if (
    Array.isArray(rawScope) &&
    rawScope.every((scope: unknown) => typeof scope === 'string' && scope.length > 0)
  ) {
    return rawScope.filter((scope: unknown): scope is string => typeof scope === 'string');
  }
  return undefined;
}

function readGroupsClaim(payload: JWTPayload): readonly string[] | undefined {
  const groups = payload['groups'];
  if (groups === undefined) return [];
  if (
    Array.isArray(groups) &&
    groups.every((group: unknown) => typeof group === 'string' && group.trim().length > 0)
  ) {
    return groups.filter(
      (group: unknown): group is string => typeof group === 'string' && group.trim().length > 0,
    );
  }
  return undefined;
}

export async function verifyOAuthAccessToken(
  token: string,
  options: AccessTokenVerificationOptions,
): Promise<OAuthPrincipal | undefined> {
  if (token.length > 8192 || token.split('.').length !== 3) return undefined;

  let payload: JWTPayload;
  let typ: string | undefined;
  try {
    const verified = await jwtVerify(token, options.keySet, {
      issuer: options.issuer,
      audience: options.resource,
      algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'EdDSA'],
      requiredClaims: ['iss', 'sub', 'aud', 'exp'],
      clockTolerance: 5,
    });
    payload = verified.payload;
    typ = verified.protectedHeader.typ;
  } catch (error) {
    if (error instanceof errors.JWKSTimeout) {
      throw error;
    }
    if (error instanceof errors.JOSEError) return undefined;
    throw error;
  }

  if (typ?.toLowerCase() !== 'at+jwt') return undefined;
  const subject = payload.sub;
  if (subject === undefined || subject.trim().length === 0) return undefined;
  const tokenUse = payload['token_use'];
  if (typeof tokenUse === 'string' && tokenUse.toLowerCase() === 'id') return undefined;
  const scopes = readScopeClaims(payload);
  if (scopes === undefined) return undefined;
  const groups = readGroupsClaim(payload);
  if (groups === undefined) return undefined;
  return { id: subject, groups, scopes };
}

export async function discoverOAuthKeySet(
  issuer: string,
  fetcher: typeof fetch = fetch,
): Promise<JWTVerifyGetKey> {
  if (!isIssuerUrl(issuer)) throw new Error('OAuth issuer must use HTTPS or loopback HTTP.');
  const discoveryUrl = new URL(
    '.well-known/openid-configuration',
    `${issuer.replace(/\/$/u, '')}/`,
  );
  const response = await fetcher(discoveryUrl, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('OAuth issuer discovery did not return a successful response.');
  const metadata = issuerMetadataSchema.safeParse(await response.json());
  if (!metadata.success || metadata.data.issuer !== issuer) {
    throw new Error('OAuth issuer metadata does not match the configured issuer.');
  }
  const jwksUrl = new URL(metadata.data.jwks_uri);
  if (!isSecureOrLoopback(jwksUrl))
    throw new Error('OAuth JWKS URL must use HTTPS or loopback HTTP.');
  return createRemoteJWKSet(jwksUrl, { timeoutDuration: 5000, cooldownDuration: 30_000 });
}

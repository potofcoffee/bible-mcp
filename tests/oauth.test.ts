// SPDX-License-Identifier: GPL-3.0-or-later
import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWTVerifyGetKey } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  getProtectedResourceMetadata,
  discoverOAuthKeySet,
  parseOAuthConfiguration,
  verifyOAuthAccessToken,
} from '../src/auth/oauth.js';

const issuer = 'https://identity.example.test/tenant';
const resource = 'https://bible.example.test/mcp';
const privateKeySetup = generateKeyPair('RS256');
let privateKey: Awaited<typeof privateKeySetup>['privateKey'];
let publicKeySet: JWTVerifyGetKey;

beforeAll(async () => {
  const { privateKey: signingKey, publicKey } = await privateKeySetup;
  privateKey = signingKey;
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'test-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  publicKeySet = createLocalJWKSet({ keys: [jwk] });
});

async function signedToken(
  overrides: {
    readonly issuer?: string;
    readonly audience?: string | string[];
    readonly subject?: string;
    readonly scope?: string;
    readonly expiresIn?: number;
    readonly type?: string;
    readonly claims?: Record<string, unknown>;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    scope: overrides.scope ?? 'bible:read',
    groups: ['readers'],
    ...overrides.claims,
  })
    .setProtectedHeader({ alg: 'RS256', typ: overrides.type ?? 'at+jwt', kid: 'test-key' })
    .setIssuer(overrides.issuer ?? issuer)
    .setAudience(overrides.audience ?? resource)
    .setSubject(overrides.subject ?? 'user-1')
    .setIssuedAt(now)
    .setExpirationTime(now + (overrides.expiresIn ?? 300))
    .sign(privateKey);
}

describe('OAuth resource configuration and access tokens', () => {
  it('builds a resource URL and RFC 9728 metadata from configured public origin', () => {
    const config = parseOAuthConfiguration({
      publicBaseUrl: 'https://bible.example.test',
      issuer: 'https://identity.example.test/tenant',
      requiredScope: 'bible:read',
    });
    expect(config).toMatchObject({
      ok: true,
      value: {
        resource: 'https://bible.example.test/mcp',
        metadataUrl: 'https://bible.example.test/.well-known/oauth-protected-resource/mcp',
        issuer: 'https://identity.example.test/tenant',
      },
    });
    if (!config.ok) throw new Error('Expected valid OAuth configuration.');
    expect(getProtectedResourceMetadata(config.value)).toEqual({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['bible:read'],
    });
  });

  it('allows plain HTTP only for loopback development resources', () => {
    expect(
      parseOAuthConfiguration({
        publicBaseUrl: 'http://localhost:3000',
        issuer: 'http://127.0.0.1:8080/issuer',
        requiredScope: 'bible:read',
      }).ok,
    ).toBe(true);
    for (const host of ['127.0.0.9', '[::1]', 'auth.localhost']) {
      expect(
        parseOAuthConfiguration({
          publicBaseUrl: `http://${host}:3000`,
          issuer: `http://${host}:8080/issuer`,
          requiredScope: 'bible:read',
        }).ok,
      ).toBe(true);
    }
    expect(
      parseOAuthConfiguration({
        publicBaseUrl: 'http://bible.example.test',
        issuer: 'https://identity.example.test',
        requiredScope: 'bible:read',
      }),
    ).toMatchObject({ ok: false });
  });

  it('rejects malformed, credential-bearing, or non-origin configuration', () => {
    for (const publicBaseUrl of [
      'not a URL',
      'https://user:password@bible.example.test',
      'https://bible.example.test/path',
      'https://bible.example.test/?host=attacker.test',
    ]) {
      expect(
        parseOAuthConfiguration({
          publicBaseUrl,
          issuer,
          requiredScope: 'bible:read',
        }),
      ).toMatchObject({ ok: false });
    }
  });

  it('rejects unknown configuration keys and malformed scopes', () => {
    expect(
      parseOAuthConfiguration({
        publicBaseUrl: 'https://bible.example.test',
        issuer,
        requiredScope: 'bible read',
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseOAuthConfiguration({
        publicBaseUrl: 'https://bible.example.test',
        issuer,
        requiredScope: 'bible:read',
        unexpected: true,
      }),
    ).toMatchObject({ ok: false });
  });

  it('accepts a signed access token bound to this resource and returns only user identity claims', async () => {
    const token = await signedToken();
    await expect(
      verifyOAuthAccessToken(token, {
        issuer,
        resource,
        keySet: publicKeySet,
      }),
    ).resolves.toEqual({ id: 'user-1', groups: ['readers'], scopes: ['bible:read'] });
  });

  it.each([
    ['wrong issuer', { issuer: 'https://other.example.test' }],
    ['wrong resource audience', { audience: 'https://other.example.test/mcp' }],
    ['expired access token', { expiresIn: -30 }],
    ['wrong token type', { type: 'JWT' }],
    ['ID token usage marker', { claims: { token_use: 'id' } }],
    ['blank subject', { subject: ' ' }],
    ['malformed groups claim', { claims: { groups: 'readers' } }],
  ] as const)('rejects %s', async (_label, overrides) => {
    const token = await signedToken(overrides);
    await expect(
      verifyOAuthAccessToken(token, {
        issuer,
        resource,
        keySet: publicKeySet,
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects malformed bearer token strings without attempting verification', async () => {
    await expect(
      verifyOAuthAccessToken('not-a-jwt', {
        issuer,
        resource,
        keySet: publicKeySet,
      }),
    ).resolves.toBeUndefined();
    await expect(
      verifyOAuthAccessToken('x'.repeat(8193), {
        issuer,
        resource,
        keySet: publicKeySet,
      }),
    ).resolves.toBeUndefined();
  });

  it('returns scopes for HTTP authorization to enforce separately from token authenticity', async () => {
    const token = await signedToken({ scope: 'profile' });
    await expect(
      verifyOAuthAccessToken(token, { issuer, resource, keySet: publicKeySet }),
    ).resolves.toMatchObject({ scopes: ['profile'] });
  });

  it('accepts standard alternate scope claims and tokens without group claims', async () => {
    const token = await signedToken({
      claims: { scope: undefined, scp: ['bible:read'], groups: undefined },
    });
    await expect(
      verifyOAuthAccessToken(token, {
        issuer,
        resource,
        keySet: publicKeySet,
      }),
    ).resolves.toEqual({ id: 'user-1', groups: [], scopes: ['bible:read'] });
  });

  it('rejects invalid array claims and propagates non-JOSE key resolver failures', async () => {
    const token = await signedToken({ claims: { scope: [1], groups: [''] } });
    await expect(
      verifyOAuthAccessToken(token, {
        issuer,
        resource,
        keySet: publicKeySet,
      }),
    ).resolves.toBeUndefined();
    await expect(
      verifyOAuthAccessToken(token, {
        issuer,
        resource,
        keySet: () => {
          throw new TypeError('key resolver unavailable');
        },
      }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('propagates a remote JWKS timeout so the HTTP layer can report authorization unavailability', async () => {
    const token = await signedToken();
    await expect(
      verifyOAuthAccessToken(token, {
        issuer,
        resource,
        keySet: () => Promise.reject(new errors.JWKSTimeout('remote key set timed out')),
      }),
    ).rejects.toBeInstanceOf(errors.JWKSTimeout);
    await expect(discoverOAuthKeySet('malformed issuer URL')).rejects.toThrow(
      'HTTPS or loopback HTTP',
    );
  });

  it('discovers and validates issuer JWKS metadata before creating a verifier', async () => {
    const successfulFetch: typeof fetch = (input) => {
      expect(
        input instanceof URL && input.href === `${issuer}/.well-known/openid-configuration`,
      ).toBe(true);
      return Promise.resolve(
        Response.json({
          issuer,
          jwks_uri: `${issuer}/keys`,
          authorization_endpoint: `${issuer}/authorize`,
        }),
      );
    };
    await expect(discoverOAuthKeySet(issuer, successfulFetch)).resolves.toBeTypeOf('function');
    await expect(
      discoverOAuthKeySet('http://external.example.test', successfulFetch),
    ).rejects.toThrow('HTTPS or loopback HTTP');
    await expect(
      discoverOAuthKeySet(issuer, () => Promise.resolve(new Response('{}', { status: 503 }))),
    ).rejects.toThrow('successful response');
    await expect(
      discoverOAuthKeySet(issuer, () =>
        Promise.resolve(
          Response.json({ issuer: 'https://wrong.example.test', jwks_uri: `${issuer}/keys` }),
        ),
      ),
    ).rejects.toThrow('does not match');
    await expect(
      discoverOAuthKeySet(issuer, () =>
        Promise.resolve(Response.json({ issuer, jwks_uri: 'http://external.example.test/keys' })),
      ),
    ).rejects.toThrow('must use HTTPS');
  });
});

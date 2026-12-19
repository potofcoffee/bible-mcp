// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  canIssueRefreshToken,
  getAuthorizationServerMetadata,
  getProtectedResourceMetadata,
  isSecureOrLoopback,
  parseOAuthConfiguration,
  validateAuthorizationRequest,
} from '../src/auth/oauth.js';
import type { OAuthConfiguration } from '../src/auth/oauth.js';

function configuration(overrides: Partial<Record<string, unknown>> = {}) {
  const parsed = parseOAuthConfiguration({
    publicBaseUrl: 'https://bible.example.test',
    requiredScope: 'bible:read',
    ...overrides,
  });
  if (!parsed.ok) throw new Error('Expected valid OAuth configuration.');
  return parsed.value;
}

describe('built-in OAuth configuration and metadata', () => {
  it('derives issuer, resource and metadata URLs from the configured public origin', () => {
    const config = configuration();
    expect(config).toEqual({
      publicBaseUrl: 'https://bible.example.test',
      issuer: 'https://bible.example.test',
      resource: 'https://bible.example.test/mcp',
      metadataUrl: 'https://bible.example.test/.well-known/oauth-protected-resource/mcp',
      requiredScope: 'bible:read',
    });
    expect(getProtectedResourceMetadata(config)).toEqual({
      resource: 'https://bible.example.test/mcp',
      authorization_servers: ['https://bible.example.test'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['bible:read'],
    });
    expect(getAuthorizationServerMetadata(config)).toEqual({
      issuer: 'https://bible.example.test',
      authorization_endpoint: 'https://bible.example.test/oauth/authorize',
      token_endpoint: 'https://bible.example.test/oauth/token',
      registration_endpoint: 'https://bible.example.test/oauth/register',
      revocation_endpoint: 'https://bible.example.test/oauth/revoke',
      jwks_uri: 'https://bible.example.test/oauth/jwks',
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['bible:read'],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
    });
  });

  it('allows plain HTTP only for loopback development origins', () => {
    expect(configuration({ publicBaseUrl: 'http://localhost:3000' }).issuer).toBe(
      'http://localhost:3000',
    );
    for (const host of ['127.0.0.9', '[::1]', 'auth.localhost']) {
      expect(configuration({ publicBaseUrl: `http://${host}:3000` }).issuer).toBe(
        `http://${host}:3000`,
      );
    }
    expect(isSecureOrLoopback(new URL('http://bible.example.test'))).toBe(false);
    expect(isSecureOrLoopback(new URL('http://127.0.0.1:3000'))).toBe(true);
    expect(
      parseOAuthConfiguration({
        publicBaseUrl: 'http://bible.example.test',
        requiredScope: 'bible:read',
      }),
    ).toEqual({ ok: false });
  });

  it('rejects malformed, credential-bearing, non-origin and unknown configuration', () => {
    for (const publicBaseUrl of [
      'not a URL',
      'https://user:password@bible.example.test',
      'https://bible.example.test/path',
      'https://bible.example.test/?host=attacker.test',
      'https://bible.example.test/#fragment',
    ]) {
      expect(parseOAuthConfiguration({ publicBaseUrl, requiredScope: 'bible:read' })).toEqual({
        ok: false,
      });
    }
    expect(
      parseOAuthConfiguration({
        publicBaseUrl: 'https://bible.example.test',
        requiredScope: 'bible read',
      }),
    ).toEqual({ ok: false });
    expect(
      parseOAuthConfiguration({
        publicBaseUrl: 'https://bible.example.test',
        requiredScope: 'bible:read',
        unexpected: true,
      }),
    ).toEqual({ ok: false });
  });

  it('accepts one canonical resource with the configured scope or openid only', () => {
    const config = configuration();
    expect(validateAuthorizationRequest(config, [], null)).toBeNull();
    expect(validateAuthorizationRequest(config, [], 'openid')).toBeNull();
    expect(validateAuthorizationRequest(config, [config.resource], 'bible:read')).toBeNull();
    expect(validateAuthorizationRequest(config, [config.resource], 'openid bible:read')).toBeNull();
    expect(
      validateAuthorizationRequest(config, [config.resource, config.resource], 'bible:read'),
    ).toBe('invalid_target');
    expect(validateAuthorizationRequest(config, ['https://other.test/mcp'], 'bible:read')).toBe(
      'invalid_target',
    );
    expect(validateAuthorizationRequest(config, [config.resource], 'bible:write')).toBe(
      'invalid_scope',
    );
    expect(
      validateAuthorizationRequest(config, [config.resource], 'bible:read offline_access'),
    ).toBe('invalid_scope');
  });

  it('issues refresh tokens only for public clients after consent for this resource', () => {
    const config: OAuthConfiguration = configuration();
    const publicClient = {
      clientAuthMethod: 'none',
      grantTypeAllowed: (grant: string): boolean => grant === 'refresh_token',
    };
    const source = (resource: string | string[], scopes: string[]) => ({
      resource,
      scopes: new Set(scopes),
    });
    expect(
      canIssueRefreshToken(publicClient, source(config.resource, ['bible:read']), config),
    ).toBe(true);
    expect(canIssueRefreshToken(publicClient, source(config.resource, ['openid']), config)).toBe(
      false,
    );
    expect(
      canIssueRefreshToken(publicClient, source('https://other.test/mcp', ['bible:read']), config),
    ).toBe(false);
    expect(
      canIssueRefreshToken(publicClient, source([config.resource], ['bible:read']), config),
    ).toBe(false);
    expect(canIssueRefreshToken(undefined, source(config.resource, ['bible:read']), config)).toBe(
      false,
    );
    expect(
      canIssueRefreshToken(
        { ...publicClient, clientAuthMethod: 'client_secret_post' },
        source(config.resource, ['bible:read']),
        config,
      ),
    ).toBe(false);
    expect(
      canIssueRefreshToken(
        { ...publicClient, grantTypeAllowed: () => false },
        source(config.resource, ['bible:read']),
        config,
      ),
    ).toBe(false);
  });
});

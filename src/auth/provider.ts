// SPDX-License-Identifier: GPL-3.0-or-later
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import Provider, { errors } from 'oidc-provider';
import type { Account, Configuration, JWK, ResourceServer } from 'oidc-provider';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { SqliteOidcAdapter } from './adapter.js';
import { canIssueRefreshToken } from './oauth.js';
import type { OAuthConfiguration, OAuthPrincipal } from './oauth.js';

const signingKeySchema = z
  .object({
    kty: z.literal('RSA'),
    kid: z.string().min(1),
    use: z.literal('sig'),
    alg: z.literal('RS256'),
    n: z.string().min(1),
    e: z.string().min(1),
    d: z.string().min(1),
    p: z.string().min(1),
    q: z.string().min(1),
    dp: z.string().min(1),
    dq: z.string().min(1),
    qi: z.string().min(1),
  })
  .loose();

const groupsSchema = z.array(z.string());

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath);
    return true;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function validateSecret(value: string): string {
  if (value.length < 32)
    throw new Error('Authentication secret must contain at least 32 characters.');
  return value;
}

export async function loadAuthSecret(
  dataDirectory: string,
  configuredSecret: string | undefined,
): Promise<string> {
  if (configuredSecret !== undefined && configuredSecret.length > 0) {
    return validateSecret(configuredSecret);
  }
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const secretPath = path.join(dataDirectory, 'auth-secret');
  if (await pathExists(secretPath)) {
    return validateSecret((await readFile(secretPath, 'utf8')).trim());
  }
  const secret = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  try {
    await writeFile(secretPath, secret, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return secret;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') {
      return validateSecret((await readFile(secretPath, 'utf8')).trim());
    }
    throw error;
  }
}

async function loadSigningKey(dataDirectory: string): Promise<JWK> {
  const keyPath = path.join(dataDirectory, 'oauth-signing-key.json');
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  try {
    const data: unknown = JSON.parse(await readFile(keyPath, 'utf8'));
    const parsed = signingKeySchema.safeParse(data);
    if (!parsed.success) throw new Error('The persistent OAuth signing key is invalid.');
    return parsed.data;
  } catch (error) {
    if (!(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )) {
      throw error;
    }
  }
  const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const exported: unknown = pair.privateKey.export({ format: 'jwk' });
  const parsed = signingKeySchema.safeParse({
    ...(typeof exported === 'object' && exported !== null ? exported : {}),
    kid: randomUUID(),
    use: 'sig',
    alg: 'RS256',
  });
  if (!parsed.success) throw new Error('Unable to generate the OAuth signing key.');
  const temporaryPath = `${keyPath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(parsed.data), { mode: 0o600, flag: 'wx' });
  await rename(temporaryPath, keyPath);
  return parsed.data;
}

export function findOAuthAccount(
  database: Database.Database,
  accountId: string,
): Promise<Account | undefined> {
  const account = database
    .prepare('SELECT id, display_name FROM users WHERE id=? AND revoked_at IS NULL')
    .get(accountId) as { id: string; display_name: string } | undefined;
  if (account === undefined) return Promise.resolve(undefined);
  return Promise.resolve({
    accountId: account.id,
    claims: () => ({ sub: account.id, name: account.display_name }),
  });
}

export interface CreateOAuthProviderOptions {
  readonly dataDirectory: string;
  readonly config: OAuthConfiguration;
  readonly appSecret: string;
  readonly production: boolean;
  readonly reportError?: (error: Error) => void;
}

export async function createOAuthProvider(
  database: Database.Database,
  options: CreateOAuthProviderOptions,
): Promise<Provider> {
  const { config } = options;
  const signingKey = await loadSigningKey(options.dataDirectory);
  const providerOptions: Configuration = {
    jwks: { keys: [signingKey] },
    adapter: (model) => new SqliteOidcAdapter(database, model),
    cookies: { keys: [options.appSecret] },
    routes: {
      authorization: '/oauth/authorize',
      token: '/oauth/token',
      registration: '/oauth/register',
      revocation: '/oauth/revoke',
      jwks: '/oauth/jwks',
    },
    interactions: {
      url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}`,
    },
    pkce: { required: () => true },
    responseTypes: ['code'],
    scopes: ['openid', config.requiredScope],
    ttl: {
      AccessToken: 3600,
      AuthorizationCode: 60,
      IdToken: 3600,
      Interaction: 3600,
      Session: 14 * 24 * 60 * 60,
      Grant: 14 * 24 * 60 * 60,
      RefreshToken: (ctx, token, client) => {
        const rotated = ctx.oidc.entities.RotatedRefreshToken;
        if (
          rotated !== undefined &&
          ((client.applicationType === 'web' && client.clientAuthMethod === 'none') ||
            rotated.totalLifetime() >= 365.25 * 24 * 60 * 60)
        ) {
          token.exp = rotated.exp;
          return rotated.remainingTTL;
        }
        return 14 * 24 * 60 * 60;
      },
    },
    // ChatGPT registers public clients without a scope metadata and needs refresh tokens,
    // but refresh tokens are still released only after consent for this MCP resource.
    issueRefreshToken: (_ctx, client, source) => canIssueRefreshToken(client, source, config),
    expiresWithSession: (ctx, source) => !canIssueRefreshToken(ctx.oidc.client, source, config),
    rotateRefreshToken: true,
    clientAuthMethods: ['none'],
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => config.resource,
        getResourceServerInfo: (_ctx, indicator): ResourceServer => {
          if (indicator !== config.resource) throw new errors.InvalidTarget();
          return {
            scope: config.requiredScope,
            audience: indicator,
            accessTokenTTL: 3600,
          };
        },
      },
      clientCredentials: { enabled: false },
      deviceFlow: { enabled: false },
      introspection: { enabled: false },
      userinfo: { enabled: false },
      clientIdMetadataDocument: { enabled: false },
    },
    findAccount: (_ctx, accountId) => findOAuthAccount(database, accountId),
  };
  const provider = new Provider(config.issuer, providerOptions);
  provider.proxy = options.production;
  return provider;
}

/** Verifies a provider access token against its audience, active local grant and user. */
export async function verifyBibleAccessToken(
  database: Database.Database,
  provider: Provider,
  config: OAuthConfiguration,
  token: string,
): Promise<OAuthPrincipal | undefined> {
  if (token.length === 0 || token.length > 8192) return undefined;
  const accessToken = await provider.AccessToken.find(token);
  const audienceMatches =
    accessToken !== undefined &&
    (Array.isArray(accessToken.aud)
      ? accessToken.aud.includes(config.resource)
      : accessToken.aud === config.resource);
  if (
    accessToken === undefined ||
    accessToken.clientId === undefined ||
    accessToken.isExpired ||
    !audienceMatches
  ) {
    return undefined;
  }
  const client = await provider.Client.find(accessToken.clientId);
  if (client === undefined) return undefined;
  const grant = database
    .prepare(
      `SELECT grant_row.scopes, users.groups_json
       FROM oauth_grants grant_row
       JOIN users ON users.id = grant_row.user_id
       WHERE grant_row.id=? AND grant_row.user_id=? AND grant_row.client_id=?
         AND grant_row.resource=? AND grant_row.revoked_at IS NULL
         AND users.revoked_at IS NULL`,
    )
    .get(accessToken.grantId, accessToken.accountId, accessToken.clientId, config.resource) as
    { scopes: string; groups_json: string } | undefined;
  if (grant === undefined) return undefined;
  const tokenScopes = [...accessToken.scopes];
  const allowedScopes = new Set(grant.scopes.split(/\s+/u).filter((scope) => scope.length > 0));
  if (tokenScopes.some((scope) => !allowedScopes.has(scope))) return undefined;
  let parsedGroups: unknown;
  try {
    parsedGroups = JSON.parse(grant.groups_json);
  } catch {
    return undefined;
  }
  const groups = groupsSchema.safeParse(parsedGroups);
  if (!groups.success) return undefined;
  return { id: accessToken.accountId, groups: groups.data, scopes: tokenScopes };
}

// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type Provider from 'oidc-provider';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBibleApplication } from '../src/app.js';
import { parseOAuthConfiguration } from '../src/auth/oauth.js';
import type { OAuthConfiguration } from '../src/auth/oauth.js';
import { findOAuthAccount, loadAuthSecret, verifyBibleAccessToken } from '../src/auth/provider.js';
import { initializeAuthSchema } from '../src/auth/schema.js';

const temporaryDirectories: string[] = [];
let database: Database.Database;
let config: OAuthConfiguration;

function configuration(): OAuthConfiguration {
  const parsed = parseOAuthConfiguration({
    publicBaseUrl: 'https://bible.example.test',
    requiredScope: 'bible:read',
  });
  if (!parsed.ok) throw new Error('Expected valid OAuth configuration.');
  return parsed.value;
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'bible-mcp-auth-provider-'));
  temporaryDirectories.push(directory);
  return directory;
}

beforeEach(() => {
  database = new Database(':memory:');
  initializeAuthSchema(database);
  database
    .prepare(
      `INSERT INTO users(id, display_name, groups_json, is_admin, created_at, revoked_at)
       VALUES ('user-1', 'Reader', '["readers"]', 0, ?, NULL)`,
    )
    .run(new Date().toISOString());
  database
    .prepare(
      `INSERT INTO oauth_grants(id, user_id, client_id, scopes, resource, created_at, revoked_at)
       VALUES ('grant-1', 'user-1', 'client-1', 'bible:read openid', ?, ?, NULL)`,
    )
    .run('https://bible.example.test/mcp', new Date().toISOString());
  config = configuration();
});

afterEach(async () => {
  database.close();
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

interface TokenShape {
  readonly aud: string | string[] | undefined;
  readonly clientId: string | undefined;
  readonly accountId: string;
  readonly grantId: string;
  readonly scopes: Set<string>;
  readonly isExpired: boolean;
}

function token(overrides: Partial<TokenShape> = {}): TokenShape {
  return {
    aud: [config.resource],
    clientId: 'client-1',
    accountId: 'user-1',
    grantId: 'grant-1',
    scopes: new Set(['bible:read']),
    isExpired: false,
    ...overrides,
  };
}

function fakeProvider(
  tokenResult: TokenShape | undefined,
  clientResult: object | null = {},
): Provider {
  return {
    AccessToken: { find: () => Promise.resolve(tokenResult) },
    Client: { find: () => Promise.resolve(clientResult === null ? undefined : clientResult) },
  } as unknown as Provider;
}

describe('auth secret and persistent OAuth provider helpers', () => {
  it('uses a configured secret, creates a persistent random secret and rejects invalid files', async () => {
    const directory = await temporaryDirectory();
    const configured = 'a'.repeat(32);
    await expect(loadAuthSecret(directory, configured)).resolves.toBe(configured);
    await expect(loadAuthSecret(directory, 'short')).rejects.toThrow(
      'Authentication secret must contain at least 32 characters.',
    );

    const first = await loadAuthSecret(directory, undefined);
    expect(first.length).toBeGreaterThanOrEqual(32);
    const secretPath = join(directory, 'auth-secret');
    expect((await stat(secretPath)).mode & 0o777).toBe(0o600);
    expect((await readFile(secretPath, 'utf8')).trim()).toBe(first);
    await expect(loadAuthSecret(directory, undefined)).resolves.toBe(first);

    const whitespaceDirectory = await temporaryDirectory();
    await writeFile(join(whitespaceDirectory, 'auth-secret'), `${'b'.repeat(40)}\n`, {
      mode: 0o600,
    });
    await expect(loadAuthSecret(whitespaceDirectory, undefined)).resolves.toBe('b'.repeat(40));

    const shortDirectory = await temporaryDirectory();
    await writeFile(join(shortDirectory, 'auth-secret'), 'too-short', { mode: 0o600 });
    await expect(loadAuthSecret(shortDirectory, undefined)).rejects.toThrow(
      'Authentication secret must contain at least 32 characters.',
    );

    const directoryPath = await temporaryDirectory();
    await mkdir(join(directoryPath, 'auth-secret'));
    await expect(loadAuthSecret(directoryPath, undefined)).rejects.toThrow();

    const concurrentDirectory = await temporaryDirectory();
    const secrets = await Promise.all([
      loadAuthSecret(concurrentDirectory, undefined),
      loadAuthSecret(concurrentDirectory, undefined),
    ]);
    expect(new Set(secrets).size).toBe(1);
  });

  it('rejects corrupt or unreadable persistent signing keys during startup', async () => {
    const corruptDirectory = await temporaryDirectory();
    const corruptData = join(corruptDirectory, 'data');
    await mkdir(corruptData, { recursive: true });
    await writeFile(join(corruptData, 'oauth-signing-key.json'), '{', { mode: 0o600 });
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: corruptData, PUBLIC_BASE_URL: 'http://localhost:3000' },
        reportError: () => undefined,
      }),
    ).rejects.toThrow();

    const invalidSchemaDirectory = await temporaryDirectory();
    const invalidSchemaData = join(invalidSchemaDirectory, 'data');
    await mkdir(invalidSchemaData, { recursive: true });
    await writeFile(
      join(invalidSchemaData, 'oauth-signing-key.json'),
      JSON.stringify({ kty: 'RSA' }),
      { mode: 0o600 },
    );
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: invalidSchemaData, PUBLIC_BASE_URL: 'http://localhost:3000' },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('The persistent OAuth signing key is invalid.');
  });

  it('loads only active OAuth accounts and returns their claims', async () => {
    await expect(findOAuthAccount(database, 'missing')).resolves.toBeUndefined();
    const account = await findOAuthAccount(database, 'user-1');
    expect(account).toMatchObject({ accountId: 'user-1' });
    expect(await account?.claims('id_token', '', {}, [])).toEqual({
      sub: 'user-1',
      name: 'Reader',
    });
    database
      .prepare('UPDATE users SET revoked_at=? WHERE id=?')
      .run(new Date().toISOString(), 'user-1');
    await expect(findOAuthAccount(database, 'user-1')).resolves.toBeUndefined();
  });

  it('verifies opaque access tokens against audience, client, grant, user and groups', async () => {
    await expect(
      verifyBibleAccessToken(database, fakeProvider(token()), config, ''),
    ).resolves.toBeUndefined();
    await expect(
      verifyBibleAccessToken(database, fakeProvider(token()), config, 'a'.repeat(8193)),
    ).resolves.toBeUndefined();
    await expect(
      verifyBibleAccessToken(database, fakeProvider(undefined), config, 'invalid'),
    ).resolves.toBeUndefined();

    for (const variant of [
      token({ aud: ['https://other.example.test/mcp'] }),
      token({ aud: 'https://other.example.test/mcp' }),
      token({ aud: undefined }),
      token({ isExpired: true }),
      token({ clientId: undefined }),
    ]) {
      await expect(
        verifyBibleAccessToken(database, fakeProvider(variant), config, 'valid-token'),
      ).resolves.toBeUndefined();
    }
    await expect(
      verifyBibleAccessToken(database, fakeProvider(token(), null), config, 'valid-token'),
    ).resolves.toBeUndefined();

    await expect(
      verifyBibleAccessToken(
        database,
        fakeProvider(token({ scopes: new Set(['bible:write']) })),
        config,
        'valid-token',
      ),
    ).resolves.toBeUndefined();

    database.prepare('DELETE FROM oauth_grants WHERE id=?').run('grant-1');
    await expect(
      verifyBibleAccessToken(database, fakeProvider(token()), config, 'valid-token'),
    ).resolves.toBeUndefined();
    database
      .prepare(
        `INSERT INTO oauth_grants(id, user_id, client_id, scopes, resource, created_at, revoked_at)
         VALUES ('grant-1', 'user-1', 'client-1', 'bible:read openid', ?, ?, NULL)`,
      )
      .run(config.resource, new Date().toISOString());

    for (const groupsJson of ['{', '{"not":"array"}']) {
      database.prepare('UPDATE users SET groups_json=? WHERE id=?').run(groupsJson, 'user-1');
      await expect(
        verifyBibleAccessToken(database, fakeProvider(token()), config, 'valid-token'),
      ).resolves.toBeUndefined();
    }
    database.prepare('UPDATE users SET groups_json=? WHERE id=?').run('["readers"]', 'user-1');
    database.prepare(`UPDATE oauth_grants SET scopes='bible:read openid' WHERE id='grant-1'`).run();
    await expect(
      verifyBibleAccessToken(
        database,
        fakeProvider(token({ aud: config.resource, scopes: new Set(['bible:read', 'openid']) })),
        config,
        'valid-token',
      ),
    ).resolves.toEqual({ id: 'user-1', groups: ['readers'], scopes: ['bible:read', 'openid'] });

    database
      .prepare('UPDATE users SET revoked_at=? WHERE id=?')
      .run(new Date().toISOString(), 'user-1');
    await expect(
      verifyBibleAccessToken(database, fakeProvider(token()), config, 'valid-token'),
    ).resolves.toBeUndefined();
  });
});

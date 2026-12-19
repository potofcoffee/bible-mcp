// SPDX-License-Identifier: GPL-3.0-or-later
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteOidcAdapter, revokeOAuthGrantArtifacts } from '../src/auth/adapter.js';
import { initializeAuthSchema } from '../src/auth/schema.js';

const databases: Database.Database[] = [];

function database(): Database.Database {
  const instance = new Database(':memory:');
  initializeAuthSchema(instance);
  databases.push(instance);
  return instance;
}

afterEach(() => {
  for (const instance of databases.splice(0)) instance.close();
});

describe('persistent OAuth artifact adapter', () => {
  it('stores OIDC models and finds identifiers by id, uid and user code', async () => {
    const adapter = new SqliteOidcAdapter(database(), 'Session');
    await adapter.upsert('internal-id', {
      jti: 'internal-id',
      uid: 'user-session',
      userCode: 'code-123',
      grantId: 'grant-1',
      kind: 'Session',
    });
    expect(await adapter.find('internal-id')).toMatchObject({ jti: 'internal-id' });
    expect(await adapter.findByUid('user-session')).toMatchObject({ uid: 'user-session' });
    expect(await adapter.findByUserCode('code-123')).toMatchObject({ userCode: 'code-123' });
    expect(await adapter.findByUid('missing')).toBeUndefined();
    expect(await adapter.findByUserCode('missing')).toBeUndefined();
    expect(await adapter.find('missing')).toBeUndefined();
  });

  it('replaces an existing artifact on upsert and hides expired artifacts', async () => {
    const adapter = new SqliteOidcAdapter(database(), 'AccessToken');
    await adapter.upsert('artifact', { jti: 'first', kind: 'AccessToken' });
    await adapter.upsert('artifact', { jti: 'second', kind: 'AccessToken' });
    expect(await adapter.find('artifact')).toMatchObject({ jti: 'second' });
    await adapter.upsert('expired', { jti: 'expired', kind: 'AccessToken' }, -1);
    expect(await adapter.find('expired')).toBeUndefined();
    await expect(adapter.consume('expired')).rejects.toThrow('expired');
  });

  it('marks codes as consumed atomically and rejects replay', async () => {
    const adapter = new SqliteOidcAdapter(database(), 'AuthorizationCode');
    await adapter.upsert('code-id', { jti: 'code-id', kind: 'AuthorizationCode' });
    await adapter.consume('code-id');
    expect(typeof (await adapter.find('code-id'))?.consumed).toBe('number');
    await expect(adapter.consume('code-id')).rejects.toThrow('already used');
    await expect(adapter.consume('missing')).rejects.toThrow('missing');
  });

  it('destroys artifacts individually and revokes all artifacts of a grant', async () => {
    const adapter = new SqliteOidcAdapter(database(), 'AccessToken');
    await adapter.upsert('token-a', { jti: 'token-a', grantId: 'grant-a' });
    await adapter.upsert('token-b', { jti: 'token-b', grantId: 'grant-b' });
    await adapter.destroy('token-a');
    expect(await adapter.find('token-a')).toBeUndefined();
    await adapter.upsert('token-a', { jti: 'token-a', grantId: 'grant-a' });
    await adapter.revokeByGrantId('grant-a');
    expect(await adapter.find('token-a')).toBeUndefined();
    expect(await adapter.find('token-b')).toMatchObject({ jti: 'token-b' });
  });

  it('removes grant, access and refresh artifacts on local authorization revocation', async () => {
    const db = database();
    const grants = new SqliteOidcAdapter(db, 'Grant');
    const refresh = new SqliteOidcAdapter(db, 'RefreshToken');
    const access = new SqliteOidcAdapter(db, 'AccessToken');
    await grants.upsert('grant-a', { jti: 'grant-a', kind: 'Grant' });
    await refresh.upsert('refresh-a', { jti: 'refresh-a', grantId: 'grant-a' });
    await access.upsert('access-a', { jti: 'access-a', grantId: 'grant-a' });
    await refresh.upsert('refresh-b', { jti: 'refresh-b', grantId: 'grant-b' });

    revokeOAuthGrantArtifacts(db, 'grant-a');

    expect(await grants.find('grant-a')).toBeUndefined();
    expect(await refresh.find('refresh-a')).toBeUndefined();
    expect(await access.find('access-a')).toBeUndefined();
    expect(await refresh.find('refresh-b')).toMatchObject({ jti: 'refresh-b' });
  });
});

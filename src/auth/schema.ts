// SPDX-License-Identifier: GPL-3.0-or-later
import type Database from 'better-sqlite3';

export function initializeAuthSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      groups_json TEXT NOT NULL DEFAULT '[]',
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL,
      transports TEXT NOT NULL,
      device_type TEXT NOT NULL DEFAULT 'singleDevice',
      backed_up INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id_hash TEXT PRIMARY KEY,
      purpose TEXT NOT NULL,
      challenge TEXT NOT NULL,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      invitation_hash TEXT,
      display_name TEXT,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invitations (
      token_hash TEXT PRIMARY KEY,
      created_by TEXT,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_grants (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      client_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      resource TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS oidc_artifacts (
      model TEXT NOT NULL,
      id_hash TEXT NOT NULL,
      payload TEXT NOT NULL,
      expires_at INTEGER,
      uid_hash TEXT,
      user_code_hash TEXT,
      grant_id TEXT,
      consumed_at INTEGER,
      PRIMARY KEY(model, id_hash)
    );

    CREATE INDEX IF NOT EXISTS oidc_artifacts_uid ON oidc_artifacts(model, uid_hash);
    CREATE INDEX IF NOT EXISTS oidc_artifacts_user_code ON oidc_artifacts(model, user_code_hash);
    CREATE INDEX IF NOT EXISTS oidc_artifacts_grant ON oidc_artifacts(grant_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS oauth_grants_user ON oauth_grants(user_id, created_at);
  `);
}

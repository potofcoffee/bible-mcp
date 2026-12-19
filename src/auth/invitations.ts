// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';

export function hashToken(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface ValidInvitation {
  readonly tokenHash: string;
  readonly isAdmin: boolean;
}

/** Creates a one-time, 24-hour invitation token and stores only its hash. */
export function createInvitation(database: Database.Database, isAdmin = false): string {
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  database
    .prepare(
      'INSERT INTO invitations(token_hash, created_by, expires_at, used_at, is_admin, created_at) VALUES (?, NULL, ?, NULL, ?, ?)',
    )
    .run(hashToken(token), expiresAt, isAdmin ? 1 : 0, now.toISOString());
  return token;
}

export function validateInvitation(
  database: Database.Database,
  token: string,
): ValidInvitation | undefined {
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(token)) return undefined;
  const tokenHash = hashToken(token);
  const row = database
    .prepare('SELECT expires_at, used_at, is_admin FROM invitations WHERE token_hash=?')
    .get(tokenHash) as { expires_at: string; used_at: string | null; is_admin: number } | undefined;
  if (row === undefined || row.used_at !== null || row.expires_at <= new Date().toISOString()) {
    return undefined;
  }
  return { tokenHash, isAdmin: row.is_admin === 1 };
}

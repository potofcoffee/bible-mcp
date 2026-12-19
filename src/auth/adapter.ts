// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Adapter, AdapterPayload } from 'oidc-provider';

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface StoredArtifact {
  readonly payload: string;
  readonly expires_at: number | null;
  readonly consumed_at: number | null;
}

function isExpired(expiresAt: number | null): boolean {
  return expiresAt !== null && expiresAt <= Math.floor(Date.now() / 1000);
}

/** SQLite adapter for short-lived OAuth artifacts; identifiers are indexed only as hashes. */
export class SqliteOidcAdapter implements Adapter {
  public constructor(
    private readonly database: Database.Database,
    private readonly model: string,
  ) {}

  // oidc-provider defines a promise-based adapter protocol even though SQLite is synchronous.
  // eslint-disable-next-line @typescript-eslint/require-await
  public async upsert(id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = expiresIn === undefined ? null : now + expiresIn;
    this.database
      .prepare(
        `INSERT INTO oidc_artifacts
          (model, id_hash, payload, expires_at, uid_hash, user_code_hash, grant_id, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(model, id_hash) DO UPDATE SET payload=excluded.payload,
           expires_at=excluded.expires_at, uid_hash=excluded.uid_hash,
           user_code_hash=excluded.user_code_hash, grant_id=excluded.grant_id,
           consumed_at=NULL`,
      )
      .run(
        this.model,
        digest(id),
        JSON.stringify(payload),
        expiresAt,
        typeof payload.uid === 'string' ? digest(payload.uid) : null,
        typeof payload.userCode === 'string' ? digest(payload.userCode) : null,
        typeof payload.grantId === 'string' ? payload.grantId : null,
      );
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  public async find(id: string): Promise<AdapterPayload | undefined> {
    const row = this.database
      .prepare(
        `SELECT payload, expires_at, consumed_at FROM oidc_artifacts
         WHERE model=? AND id_hash=?`,
      )
      .get(this.model, digest(id)) as StoredArtifact | undefined;
    return this.fromStored(row);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  public async findByUid(uid: string): Promise<AdapterPayload | undefined> {
    const row = this.database
      .prepare(
        `SELECT artifact.payload, artifact.expires_at, artifact.consumed_at
         FROM oidc_artifacts lookup
         JOIN oidc_artifacts artifact
           ON artifact.model=lookup.model AND artifact.id_hash=lookup.id_hash
         WHERE lookup.model=? AND lookup.uid_hash=?`,
      )
      .get(this.model, digest(uid)) as StoredArtifact | undefined;
    return this.fromStored(row);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  public async findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
    const row = this.database
      .prepare(
        `SELECT artifact.payload, artifact.expires_at, artifact.consumed_at
         FROM oidc_artifacts lookup
         JOIN oidc_artifacts artifact
           ON artifact.model=lookup.model AND artifact.id_hash=lookup.id_hash
         WHERE lookup.model=? AND lookup.user_code_hash=?`,
      )
      .get(this.model, digest(userCode)) as StoredArtifact | undefined;
    return this.fromStored(row);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  public async consume(id: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const result = this.database
      .prepare(
        `UPDATE oidc_artifacts SET consumed_at=?
         WHERE model=? AND id_hash=? AND consumed_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .run(now, this.model, digest(id), now);
    if (result.changes !== 1) {
      throw new Error('The OAuth artifact is missing, expired, or was already used.');
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  public async destroy(id: string): Promise<void> {
    this.database
      .prepare('DELETE FROM oidc_artifacts WHERE model=? AND id_hash=?')
      .run(this.model, digest(id));
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  public async revokeByGrantId(grantId: string): Promise<void> {
    this.database.prepare('DELETE FROM oidc_artifacts WHERE grant_id=?').run(grantId);
  }

  private fromStored(row: StoredArtifact | undefined): AdapterPayload | undefined {
    if (row === undefined || isExpired(row.expires_at)) return undefined;
    const payload = JSON.parse(row.payload) as AdapterPayload;
    return row.consumed_at === null ? payload : { ...payload, consumed: row.consumed_at };
  }
}

/** Removes a provider grant and all associated tokens after local grant revocation. */
export function revokeOAuthGrantArtifacts(database: Database.Database, grantId: string): void {
  database.prepare('DELETE FROM oidc_artifacts WHERE grant_id=?').run(grantId);
  database
    .prepare("DELETE FROM oidc_artifacts WHERE model='Grant' AND id_hash=?")
    .run(digest(grantId));
}

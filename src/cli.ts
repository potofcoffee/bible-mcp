// SPDX-License-Identifier: GPL-3.0-or-later
import { createReadStream } from 'node:fs';
import { chmod, chown, link, lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { revokeOAuthGrantArtifacts } from './auth/adapter.js';
import { createInvitation } from './auth/invitations.js';
import { parseOAuthConfiguration } from './auth/oauth.js';
import { initializeAuthSchema } from './auth/schema.js';
import { parseOsisStream } from './ingest/osis.js';
import { createBibleDatabase, BibleRepository } from './storage/sqlite.js';

export async function runCli(
  arguments_: readonly string[],
  dataDirectory: string,
  output: (text: string) => void = (text) => process.stdout.write(text),
  binaryOutput: (bytes: Uint8Array) => void | Promise<void> = async (bytes) => {
    if (!process.stdout.write(bytes)) await once(process.stdout, 'drain');
  },
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const [command, ...args] = arguments_;
  if (command === 'versions' && args.length === 0) {
    const database = await openRepository(dataDirectory);
    try {
      const versions = database.repository.listEditions();
      if (versions.length === 0) {
        output('No editions have been imported.\n');
        return;
      }
      for (const edition of versions) {
        output(
          `${edition.id}\t${edition.title}\t${edition.language}\t${edition.versification}\t${edition.verseCount.toString()} verses\n`,
        );
      }
    } finally {
      database.database.close();
      await normalizeDatabaseOwnership(dataDirectory);
    }
    return;
  }
  if (command === 'import' && args.length === 2) {
    const [osisPath, manifestPath] = args;
    if (osisPath === undefined || manifestPath === undefined)
      throw new Error('Invalid import arguments.');
    const manifestText = await readFile(manifestPath, 'utf8');
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestText) as unknown;
    } catch {
      throw new Error('The edition manifest is not valid JSON.');
    }
    const document = await parseOsisStream(createReadStream(osisPath));
    const { database, repository } = await openRepository(dataDirectory);
    try {
      const summary = repository.importEdition(manifest, document);
      output(
        `Imported ${summary.id}: ${summary.verseCount.toString()} verses; SHA-256 ${summary.checksum}.\n`,
      );
    } finally {
      database.close();
      await normalizeDatabaseOwnership(dataDirectory);
    }
    return;
  }
  if (command === 'invite' && (args.length === 0 || (args.length === 1 && args[0] === '--admin'))) {
    const parsedBaseUrl = parseOAuthConfiguration({
      publicBaseUrl: environment['PUBLIC_BASE_URL']?.trim() ?? '',
      requiredScope: 'bible:read',
    });
    if (!parsedBaseUrl.ok) {
      throw new Error('PUBLIC_BASE_URL must be a valid HTTPS origin or loopback HTTP URL.');
    }
    const { database } = await openRepository(dataDirectory);
    try {
      const accountCount = (
        database.prepare('SELECT count(*) AS count FROM users').get() as { count: number }
      ).count;
      const token = createInvitation(database, args.includes('--admin') || accountCount === 0);
      output(`${parsedBaseUrl.value.issuer}/invite?token=${encodeURIComponent(token)}\n`);
    } finally {
      database.close();
      await normalizeDatabaseOwnership(dataDirectory);
    }
    return;
  }
  if (command === 'users') {
    await runUsersCommand(args, dataDirectory, output);
    return;
  }
  if (command === 'backup' && args.length === 1) {
    const destination = args[0];
    if (destination === undefined) throw new Error('Invalid backup arguments.');
    await createBackup(destination, dataDirectory, output, binaryOutput);
    return;
  }
  if (command === 'restore' && args.length === 2 && args[1] === '--confirm') {
    const backupPath = args[0];
    if (backupPath === undefined) throw new Error('Invalid restore arguments.');
    await restoreDatabase(backupPath, dataDirectory);
    output('Restored the SQLite database. The previous database file, if any, was retained.\n');
    return;
  }
  throw new Error(
    'Usage: bible-mcp import FILE MANIFEST | versions | invite [--admin] | users [--revoke ID|--grant-admin ID|--groups ID GROUP...] | backup DESTINATION | restore BACKUP --confirm',
  );
}

async function runUsersCommand(
  args: readonly string[],
  dataDirectory: string,
  output: (text: string) => void,
): Promise<void> {
  const userId = (value: string | undefined): string => {
    if (value === undefined || !/^[A-Za-z0-9_-]{1,200}$/u.test(value)) {
      throw new Error('Usage: bible-mcp users [--revoke ID|--grant-admin ID|--groups ID GROUP...]');
    }
    return value;
  };
  const { database } = await openRepository(dataDirectory);
  try {
    if (args.length === 0) {
      const users = database
        .prepare(
          `SELECT id, display_name, is_admin, groups_json, created_at, revoked_at
           FROM users ORDER BY created_at`,
        )
        .all() as Array<{
        id: string;
        display_name: string;
        is_admin: number;
        groups_json: string;
        created_at: string;
        revoked_at: string | null;
      }>;
      for (const user of users) {
        let groups: string[] = [];
        try {
          const parsed: unknown = JSON.parse(user.groups_json);
          if (Array.isArray(parsed) && parsed.every((group) => typeof group === 'string')) {
            groups = parsed;
          }
        } catch {
          groups = [];
        }
        output(
          `${user.id}\t${user.display_name}\t${user.is_admin === 1 ? 'administrator' : 'user'}\t${user.revoked_at === null ? 'active' : 'revoked'}\t${groups.join(',') || '-'}\t${user.created_at}\n`,
        );
      }
      return;
    }
    if (args[0] === '--revoke' && args.length === 2) {
      const id = userId(args[1]);
      const revoked = database.transaction((): boolean => {
        const revokedAt = new Date().toISOString();
        const result = database
          .prepare('UPDATE users SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
          .run(revokedAt, id);
        if (result.changes === 0) return false;
        database.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        const grants = database
          .prepare('SELECT id FROM oauth_grants WHERE user_id=?')
          .all(id) as Array<{ id: string }>;
        database
          .prepare('UPDATE oauth_grants SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL')
          .run(revokedAt, id);
        for (const grant of grants) revokeOAuthGrantArtifacts(database, grant.id);
        return true;
      })();
      if (!revoked) throw new Error('User account not found or already revoked.');
      output('User account and authorizations revoked.\n');
      return;
    }
    if (args[0] === '--grant-admin' && args.length === 2) {
      const id = userId(args[1]);
      const result = database
        .prepare('UPDATE users SET is_admin=1 WHERE id=? AND revoked_at IS NULL')
        .run(id);
      if (result.changes === 0) throw new Error('User account not found or revoked.');
      output('Administrator role granted.\n');
      return;
    }
    if (args[0] === '--groups' && args.length >= 3) {
      const id = userId(args[1]);
      const groups = args.slice(2);
      if (
        groups.some((group) => !/^[\x21\x23-\x5B\x5D-\x7E]{1,100}$/u.test(group) || group === '-')
      ) {
        throw new Error('Group identifiers must be non-empty printable tokens without whitespace.');
      }
      const result = database
        .prepare('UPDATE users SET groups_json=? WHERE id=? AND revoked_at IS NULL')
        .run(JSON.stringify([...new Set(groups)]), id);
      if (result.changes === 0) throw new Error('User account not found or revoked.');
      output('User groups updated.\n');
      return;
    }
    throw new Error('Usage: bible-mcp users [--revoke ID|--grant-admin ID|--groups ID GROUP...]');
  } finally {
    database.close();
    await normalizeDatabaseOwnership(dataDirectory);
  }
}

async function openRepository(dataDirectory: string) {
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const database = createBibleDatabase(join(dataDirectory, 'bible.sqlite'));
  initializeAuthSchema(database);
  return { database, repository: new BibleRepository(database) };
}

async function createBackup(
  destination: string,
  dataDirectory: string,
  output: (text: string) => void,
  binaryOutput: (bytes: Uint8Array) => void | Promise<void>,
): Promise<void> {
  const streamToStdout = destination === '-';
  const parent = streamToStdout
    ? await mkdtemp(join(tmpdir(), 'bible-mcp-backup-'))
    : dirname(destination);
  const temporaryPath = join(parent, `.bible-mcp-backup-${randomUUID()}.sqlite`);
  const connection = await openRepository(dataDirectory);
  try {
    await connection.database.backup(temporaryPath);
  } finally {
    connection.database.close();
    await normalizeDatabaseOwnership(dataDirectory);
  }
  try {
    await chmod(temporaryPath, 0o600);
    if (streamToStdout) {
      for await (const chunk of createReadStream(temporaryPath)) {
        await binaryOutput(Buffer.from(chunk));
      }
    } else {
      await link(temporaryPath, destination);
      output(`Created SQLite backup: ${basename(destination)}\n`);
    }
  } finally {
    await rm(temporaryPath, { force: true });
    if (streamToStdout) await rm(parent, { recursive: true, force: true });
  }
}

async function normalizeDatabaseOwnership(dataDirectory: string): Promise<void> {
  const uid = parseContainerId(process.env['DATA_UID']);
  const gid = parseContainerId(process.env['DATA_GID']);
  if (uid === undefined || gid === undefined) return;
  const databasePath = join(dataDirectory, 'bible.sqlite');
  for (const suffix of ['', '-wal', '-shm']) {
    const filePath = `${databasePath}${suffix}`;
    if (!(await pathExists(filePath))) continue;
    await chown(filePath, uid, gid);
    await chmod(filePath, 0o600);
  }
}

function parseContainerId(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value)) throw new Error('Container data ownership IDs must be integers.');
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 0) {
    throw new Error('Container data ownership IDs must be non-negative safe integers.');
  }
  return id;
}

async function restoreDatabase(backupPath: string, dataDirectory: string): Promise<void> {
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
  const temporaryPath = join(dataDirectory, `.bible-mcp-restore-${randomUUID()}.sqlite`);
  const databasePath = join(dataDirectory, 'bible.sqlite');
  try {
    validateBackupDatabase(backup);
    await backup.backup(temporaryPath);
  } finally {
    backup.close();
  }
  let previousPath: string | undefined;
  let installed = false;
  try {
    if (await pathExists(databasePath)) {
      const current = new Database(databasePath, { timeout: 250 });
      try {
        const checkpoint = z
          .array(z.object({ busy: z.number() }).loose())
          .parse(current.pragma('wal_checkpoint(TRUNCATE)'))[0];
        if (checkpoint?.busy !== 0) {
          throw new Error('The active SQLite database could not be quiesced for restore.');
        }
      } finally {
        current.close();
      }
      if ((await pathExists(`${databasePath}-wal`)) || (await pathExists(`${databasePath}-shm`))) {
        throw new Error(
          'SQLite sidecar files remain; stop all users of the database before restore.',
        );
      }
      previousPath = `${databasePath}.pre-restore-${randomUUID()}`;
      await rename(databasePath, previousPath);
    }
    await rename(temporaryPath, databasePath);
    installed = true;
    await normalizeDatabaseOwnership(dataDirectory);
  } catch (error) {
    if (installed) await rm(databasePath, { force: true });
    if (previousPath !== undefined) {
      await rename(previousPath, databasePath);
    }
    throw error;
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function validateBackupDatabase(database: Database.Database): void {
  if (database.pragma('integrity_check', { simple: true }) !== 'ok') {
    throw new Error('The backup failed SQLite integrity validation.');
  }
  const tables = new Set(
    database
      .prepare<[], { readonly name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  for (const table of ['editions', 'verses', 'verse_references', 'quotation_usage']) {
    if (!tables.has(table)) {
      throw new Error('The backup does not have the expected Bible database schema.');
    }
  }
  const foreignKeyViolations = z.array(z.unknown()).parse(database.pragma('foreign_key_check'));
  if (foreignKeyViolations.length > 0) {
    throw new Error('The backup contains invalid edition or verse references.');
  }
  const repository = new BibleRepository(database);
  for (const edition of repository.listEditions()) {
    repository.getEdition(edition.id);
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

if (
  process.argv[1]?.endsWith('/cli.js') === true ||
  process.argv[1]?.endsWith('/cli.ts') === true
) {
  runCli(process.argv.slice(2), process.env['DATA_DIR']?.trim() || '/data').catch(
    (error: unknown) => {
      const message = error instanceof Error ? error.message : 'The command failed.';
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    },
  );
}

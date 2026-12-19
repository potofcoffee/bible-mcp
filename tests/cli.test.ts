// SPDX-License-Identifier: GPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'bible-mcp-cli-'));
  temporaryDirectories.push(path);
  return path;
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('local administration commands', () => {
  it('imports synthetic OSIS against a manifest and lists the resulting immutable edition', async () => {
    const directory = await temporaryDirectory();
    const osisPath = join(directory, 'fixture.osis');
    const manifestPath = join(directory, 'manifest.json');
    const dataPath = join(directory, 'data');
    await writeFile(
      osisPath,
      '<osis xmlns="http://www.bibletechnologies.net/2003/OSIS/namespace"><osisText><div type="book"><chapter osisID="Gen.1"><verse osisID="Gen.1.1">בְּרֵאשִׁית Greek α</verse></chapter></div></osisText></osis>',
    );
    await writeFile(
      manifestPath,
      JSON.stringify({
        id: 'fixture',
        title: 'Synthetic Fixture',
        language: 'en',
        source: 'local synthetic fixture',
        versification: 'synthetic',
        rightsHolder: 'test fixture author',
        rightsBasis: 'original test content',
        evidenceReference: 'test-fixture',
        attribution: 'Synthetic fixture',
        permissions: {
          read: true,
          quote: true,
          reproduce: false,
          transform: false,
          analyze: false,
          transmit_to_ai: false,
        },
        quotationLimit: { type: 'unlimited' },
        usageScope: 'tests only',
      }),
    );
    const output: string[] = [];
    await runCli(['import', osisPath, manifestPath], dataPath, (value) => output.push(value));
    await runCli(['versions'], dataPath, (value) => output.push(value));
    expect(output.join('')).toContain('Imported fixture: 1 verses; SHA-256');
    expect(output.join('')).toContain('fixture\tSynthetic Fixture\ten\tsynthetic\t1 verses');

    const runtimeCli = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'versions'], {
      cwd: process.cwd(),
      env: { ...process.env, DATA_DIR: dataPath },
      encoding: 'utf8',
    });
    expect(runtimeCli.status).toBe(0);
    expect(runtimeCli.stdout).toContain('fixture\tSynthetic Fixture\ten\tsynthetic\t1 verses');

    const backupPath = join(directory, 'fixture-backup.sqlite');
    await runCli(['backup', backupPath], dataPath, (value) => output.push(value));
    expect(output.join('')).toContain('Created SQLite backup: fixture-backup.sqlite');
    await expect(runCli(['backup', backupPath], dataPath)).rejects.toThrow();
    const binaryBackup: Uint8Array[] = [];
    await runCli(
      ['backup', '-'],
      dataPath,
      () => undefined,
      (bytes) => {
        binaryBackup.push(bytes);
      },
    );
    expect(Buffer.concat(binaryBackup).subarray(0, 16).toString()).toBe('SQLite format 3\u0000');

    const restoreData = join(directory, 'restored-data');
    await expect(runCli(['restore', backupPath], restoreData)).rejects.toThrow('Usage:');
    await runCli(['restore', backupPath, '--confirm'], restoreData, (value) => output.push(value));
    await runCli(['versions'], restoreData, (value) => output.push(value));
    expect(output.join('')).toContain('fixture\tSynthetic Fixture\ten\tsynthetic\t1 verses');

    const existingData = join(directory, 'existing-data');
    await runCli(['import', osisPath, manifestPath], existingData, () => undefined);
    await runCli(['restore', backupPath, '--confirm'], existingData, () => undefined);
    expect(
      (await readdir(existingData)).some((name) => name.startsWith('bible.sqlite.pre-restore-')),
    ).toBe(true);

    const targetManifestPath = join(directory, 'target-manifest.json');
    const targetManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    targetManifest['id'] = 'target-edition';
    await writeFile(targetManifestPath, JSON.stringify(targetManifest));
    await runCli(['import', osisPath, targetManifestPath], existingData, () => undefined);
    const originalDataUid = process.env['DATA_UID'];
    try {
      process.env['DATA_UID'] = 'malformed';
      await expect(runCli(['restore', backupPath, '--confirm'], existingData)).rejects.toThrow(
        'Container data ownership IDs must be integers.',
      );
    } finally {
      if (originalDataUid === undefined) delete process.env['DATA_UID'];
      else process.env['DATA_UID'] = originalDataUid;
    }
    const restoredList: string[] = [];
    await runCli(['versions'], existingData, (value) => restoredList.push(value));
    expect(restoredList.join('')).toContain('target-edition');
  });

  it('rejects invalid command arguments without modifying the data directory', async () => {
    const directory = await temporaryDirectory();
    await expect(runCli(['import', 'only-one-file'], join(directory, 'data'))).rejects.toThrow(
      'Usage: bible-mcp import FILE MANIFEST',
    );
    const missingImportArguments = new Array<string>(3);
    missingImportArguments[0] = 'import';
    await expect(runCli(missingImportArguments, join(directory, 'sparse-import'))).rejects.toThrow(
      'Invalid import arguments.',
    );
    const missingBackupArgument = new Array<string>(2);
    missingBackupArgument[0] = 'backup';
    await expect(runCli(missingBackupArgument, join(directory, 'sparse-backup'))).rejects.toThrow(
      'Invalid backup arguments.',
    );
    const missingRestoreArgument = new Array<string>(3);
    missingRestoreArgument[0] = 'restore';
    missingRestoreArgument[2] = '--confirm';
    await expect(runCli(missingRestoreArgument, join(directory, 'sparse-restore'))).rejects.toThrow(
      'Invalid restore arguments.',
    );
  });

  it('prints an empty edition list and rejects malformed manifests and invalid OSIS', async () => {
    const directory = await temporaryDirectory();
    const dataPath = join(directory, 'empty-data');
    const output: string[] = [];
    await runCli(['versions'], dataPath, (value) => output.push(value));
    expect(output.join('')).toBe('No editions have been imported.\n');

    const osisPath = join(directory, 'bad.osis');
    const manifestPath = join(directory, 'bad.json');
    await writeFile(osisPath, '<not-osis/>');
    await writeFile(manifestPath, '{');
    await expect(runCli(['import', osisPath, manifestPath], dataPath)).rejects.toThrow(
      'The edition manifest is not valid JSON.',
    );
    await writeFile(manifestPath, '{}');
    await expect(runCli(['import', osisPath, manifestPath], dataPath)).rejects.toThrow();
    const corruptBackup = join(directory, 'corrupt.sqlite');
    await writeFile(corruptBackup, 'not a SQLite database');
    await expect(runCli(['restore', corruptBackup, '--confirm'], dataPath)).rejects.toThrow();
  });

  it('validates restore schema and foreign keys before replacing the local database', async () => {
    const directory = await temporaryDirectory();
    const invalidSchema = join(directory, 'invalid-schema.sqlite');
    const schemaDatabase = new Database(invalidSchema);
    schemaDatabase.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    schemaDatabase.close();
    await expect(
      runCli(['restore', invalidSchema, '--confirm'], join(directory, 'schema-target')),
    ).rejects.toThrow('expected Bible database schema');

    const validBackup = join(directory, 'source.sqlite');
    await runCli(['backup', validBackup], join(directory, 'source-data'), () => undefined);
    const invalidForeignKeys = join(directory, 'invalid-foreign-keys.sqlite');
    await copyFile(validBackup, invalidForeignKeys);
    const foreignKeyDatabase = new Database(invalidForeignKeys);
    foreignKeyDatabase.pragma('foreign_keys = OFF');
    foreignKeyDatabase
      .prepare(
        `INSERT INTO verses
          (edition_id, source_order, original_osis_id, osis_ids_json, lookup_ids_json, text, markup_json)
         VALUES (?, 0, ?, ?, ?, ?, ?)`,
      )
      .run('orphan-edition', 'Gen.1.1', '["Gen.1.1"]', '["Gen.1.1"]', 'synthetic', '[]');
    foreignKeyDatabase.close();
    await expect(
      runCli(['restore', invalidForeignKeys, '--confirm'], join(directory, 'fk-target')),
    ).rejects.toThrow('invalid edition or verse references');
  });

  it('handles incomplete container ownership settings and rejects malformed IDs', async () => {
    const directory = await temporaryDirectory();
    const dataPath = join(directory, 'ownership-data');
    const originalUid = process.env['DATA_UID'];
    const originalGid = process.env['DATA_GID'];
    try {
      process.env['DATA_UID'] = '0';
      delete process.env['DATA_GID'];
      await runCli(['versions'], dataPath, () => undefined);
      process.env['DATA_GID'] = '0';
      process.env['DATA_UID'] = 'invalid';
      await expect(runCli(['versions'], dataPath, () => undefined)).rejects.toThrow(
        'Container data ownership IDs must be integers.',
      );
      process.env['DATA_UID'] = '999999999999999999999999';
      await expect(runCli(['versions'], dataPath, () => undefined)).rejects.toThrow(
        'Container data ownership IDs must be non-negative safe integers.',
      );
      process.env['DATA_UID'] = String(process.getuid?.() ?? 0);
      process.env['DATA_GID'] = String(process.getgid?.() ?? 0);
      await expect(runCli(['versions'], dataPath, () => undefined)).resolves.toBeUndefined();
    } finally {
      if (originalUid === undefined) delete process.env['DATA_UID'];
      else process.env['DATA_UID'] = originalUid;
      if (originalGid === undefined) delete process.env['DATA_GID'];
      else process.env['DATA_GID'] = originalGid;
    }
  });

  it('refuses restores while another SQLite connection holds WAL state', async () => {
    const directory = await temporaryDirectory();
    const backupPath = join(directory, 'snapshot.sqlite');
    await runCli(['backup', backupPath], join(directory, 'snapshot-data'), () => undefined);

    const busyData = join(directory, 'busy-data');
    await runCli(['versions'], busyData, () => undefined);
    const busyConnection = new Database(join(busyData, 'bible.sqlite'));
    busyConnection.pragma('journal_mode = WAL');
    busyConnection.exec('CREATE TABLE hold_write (id INTEGER PRIMARY KEY)');
    busyConnection.exec('BEGIN IMMEDIATE');
    busyConnection.exec('INSERT INTO hold_write VALUES (1)');
    await expect(runCli(['restore', backupPath, '--confirm'], busyData)).rejects.toThrow(
      'could not be quiesced',
    );
    busyConnection.exec('ROLLBACK');
    busyConnection.close();

    const sidecarData = join(directory, 'sidecar-data');
    await runCli(['versions'], sidecarData, () => undefined);
    const sidecarConnection = new Database(join(sidecarData, 'bible.sqlite'));
    sidecarConnection.pragma('journal_mode = WAL');
    sidecarConnection.exec('CREATE TABLE hold_wal (id INTEGER PRIMARY KEY)');
    await expect(runCli(['restore', backupPath, '--confirm'], sidecarData)).rejects.toThrow(
      'sidecar files remain',
    );
    sidecarConnection.close();
  });
  it('creates one-time invitations and administers local accounts and groups', async () => {
    const directory = await temporaryDirectory();
    const dataPath = join(directory, 'accounts-data');
    const environment = { PUBLIC_BASE_URL: 'https://bible.example.test/' };
    const inviteOutput: string[] = [];
    await runCli(
      ['invite', '--admin'],
      dataPath,
      (value) => inviteOutput.push(value),
      () => Promise.resolve(),
      environment,
    );
    const invitationUrl = inviteOutput.join('').trim();
    expect(invitationUrl).toMatch(
      /^https:\/\/bible\.example\.test\/invite\?token=[A-Za-z0-9_-]{43}$/u,
    );
    const noState = (value: string) => value;
    await expect(
      runCli(['invite'], join(directory, 'missing-url'), noState, () => Promise.resolve(), {
        PUBLIC_BASE_URL: 'http://remote.example.test',
      }),
    ).rejects.toThrow('PUBLIC_BASE_URL must be a valid HTTPS origin or loopback HTTP URL.');
    await expect(
      runCli(
        ['invite', '--unexpected'],
        join(directory, 'bad-argument'),
        noState,
        () => Promise.resolve(),
        environment,
      ),
    ).rejects.toThrow('Usage: bible-mcp import');

    const freshOutput: string[] = [];
    await runCli(
      ['invite'],
      join(directory, 'fresh-accounts'),
      (value) => freshOutput.push(value),
      () => Promise.resolve(),
      environment,
    );
    expect(freshOutput.join('')).toContain('/invite?token=');
    await expect(
      runCli(['invite'], join(directory, 'no-url'), noState, () => Promise.resolve(), {}),
    ).rejects.toThrow('PUBLIC_BASE_URL must be a valid HTTPS origin or loopback HTTP URL.');

    const authDatabase = new Database(join(dataPath, 'bible.sqlite'));
    authDatabase
      .prepare(
        "INSERT INTO users(id, display_name, groups_json, is_admin, created_at, revoked_at) VALUES ('user-1', 'Reader', '[]', 0, ?, NULL)",
      )
      .run(new Date().toISOString());
    authDatabase
      .prepare(
        "INSERT INTO oauth_grants(id, user_id, client_id, scopes, resource, created_at, revoked_at) VALUES ('grant-1', 'user-1', 'client-1', 'bible:read', 'https://bible.example.test/mcp', ?, NULL)",
      )
      .run(new Date().toISOString());
    authDatabase
      .prepare(
        "INSERT INTO oidc_artifacts(model, id_hash, payload, grant_id) VALUES ('AccessToken', 'hash', '{}', 'grant-1')",
      )
      .run();
    authDatabase.close();

    const output: string[] = [];
    await runCli(['users'], dataPath, (value) => output.push(value));
    expect(output.join('')).toContain('user-1\tReader\tuser\tactive\t-\t');
    output.length = 0;
    await runCli(['users', '--groups', 'user-1', 'readers', 'editors'], dataPath, (value) =>
      output.push(value),
    );
    expect(output.join('')).toContain('User groups updated.');
    output.length = 0;
    await runCli(['users', '--grant-admin', 'user-1'], dataPath, (value) => output.push(value));
    expect(output.join('')).toContain('Administrator role granted.');
    output.length = 0;
    await runCli(['users'], dataPath, (value) => output.push(value));
    expect(output.join('')).toContain('user-1\tReader\tadministrator\tactive\treaders,editors\t');
    output.length = 0;
    await runCli(['users', '--revoke', 'user-1'], dataPath, (value) => output.push(value));
    expect(output.join('')).toContain('User account and authorizations revoked.');
    output.length = 0;
    await runCli(['users'], dataPath, (value) => output.push(value));
    expect(output.join('')).toContain('user-1\tReader\tadministrator\trevoked\treaders,editors\t');
    const checkDatabase = new Database(join(dataPath, 'bible.sqlite'), { readonly: true });
    const revokedGrant = checkDatabase
      .prepare("SELECT revoked_at FROM oauth_grants WHERE id='grant-1'")
      .get() as { revoked_at: string | null };
    expect(typeof revokedGrant.revoked_at).toBe('string');
    expect(
      checkDatabase
        .prepare("SELECT count(*) AS count FROM oidc_artifacts WHERE grant_id='grant-1'")
        .get(),
    ).toEqual({ count: 0 });
    checkDatabase.close();

    await expect(runCli(['users', '--revoke', 'user-1'], dataPath, noState)).rejects.toThrow(
      'User account not found or already revoked.',
    );
    await expect(runCli(['users', '--grant-admin', 'user-1'], dataPath, noState)).rejects.toThrow(
      'User account not found or revoked.',
    );
    await expect(
      runCli(['users', '--groups', 'missing', 'readers'], dataPath, noState),
    ).rejects.toThrow('User account not found or revoked.');
    await expect(
      runCli(['users', '--groups', 'user-1', 'bad group'], dataPath, noState),
    ).rejects.toThrow('Group identifiers must be');
    await expect(runCli(['users', '--unknown'], dataPath, noState)).rejects.toThrow(
      'Usage: bible-mcp users',
    );
    await expect(runCli(['users', '--revoke'], dataPath, noState)).rejects.toThrow(
      'Usage: bible-mcp users',
    );
    await expect(runCli(['users', '--revoke', 'bad id'], dataPath, noState)).rejects.toThrow(
      'Usage: bible-mcp users',
    );
    await expect(
      runCli(['users', '--groups', 'bad id', 'readers'], dataPath, noState),
    ).rejects.toThrow('Usage: bible-mcp users');

    const malformedData = join(directory, 'malformed-groups');
    await runCli(['versions'], malformedData, () => undefined);
    const malformedDatabase = new Database(join(malformedData, 'bible.sqlite'));
    const insertMalformed = malformedDatabase.prepare(
      'INSERT INTO users(id, display_name, groups_json, is_admin, created_at, revoked_at) VALUES (?, ?, ?, 0, ?, NULL)',
    );
    insertMalformed.run('user-json', 'Bad JSON', '{', new Date().toISOString());
    insertMalformed.run('user-shape', 'Bad Shape', '{"not":"array"}', new Date().toISOString());
    malformedDatabase.close();
    const malformedOutput: string[] = [];
    await runCli(['users'], malformedData, (value) => malformedOutput.push(value));
    expect(malformedOutput.join('')).toContain('user-json\tBad JSON\tuser\tactive\t-\t');
    expect(malformedOutput.join('')).toContain('user-shape\tBad Shape\tuser\tactive\t-\t');
  });
});

// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBibleApplication } from '../src/app.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'bible-mcp-app-'));
  temporaryDirectories.push(path);
  return path;
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('application configuration', () => {
  it('rejects a non-HTTPS sermon archive URL at startup', async () => {
    const directory = await temporaryDirectory();
    await expect(
      createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'invalid-archive'),
          ARCHIVE_URL: 'http://archive.example.test/sermons.txt',
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('ARCHIVE_URL must be an absolute HTTPS URL.');
  });

  it('creates a persistent database and starts with MCP disabled when OAuth is unconfigured', async () => {
    const directory = await temporaryDirectory();
    const data = join(directory, 'data');
    const mappings = join(directory, 'versification-mappings.json');
    await writeFile(
      mappings,
      JSON.stringify([
        {
          fromEdition: 'source',
          toEdition: 'target',
          fromOsisId: 'Gen.1.1',
          toOsisIds: ['Gen.1.1'],
        },
      ]),
      { mode: 0o600 },
    );
    const application = await createBibleApplication({
      environment: {
        DATA_DIR: data,
        ENTITLEMENTS_FILE: join(directory, 'missing-entitlements.json'),
        VERSIFICATION_MAP_FILE: mappings,
      },
      reportError: () => undefined,
    });
    expect(await readFile(join(data, 'bible.sqlite'))).toBeInstanceOf(Buffer);
    application.close();
  });

  it('rejects malformed entitlement policy and invalid OAuth secret at startup', async () => {
    const directory = await temporaryDirectory();
    const policy = join(directory, 'entitlements.json');
    await writeFile(policy, '[{"editionId":"private"}]', { mode: 0o600 });
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: join(directory, 'invalid'), ENTITLEMENTS_FILE: policy },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('The entitlement policy does not match the required schema.');

    await expect(
      createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'short-secret'),
          PUBLIC_BASE_URL: 'https://bible.example.test',
          APP_SECRET: 'too-short',
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('Authentication secret must contain at least 32 characters.');
  });

  it('fails startup when explicit versification mapping configuration is malformed', async () => {
    const directory = await temporaryDirectory();
    const mappings = join(directory, 'versification-mappings.json');
    await writeFile(mappings, '[{"fromEdition":"a","toEdition":"b"}]', { mode: 0o600 });
    await expect(
      createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'data'),
          VERSIFICATION_MAP_FILE: mappings,
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('The versification mappings do not match the required schema.');

    await writeFile(mappings, '{', { mode: 0o600 });
    await expect(
      createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'invalid-json'),
          VERSIFICATION_MAP_FILE: mappings,
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('The versification mappings are not valid JSON.');

    await expect(
      createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'unreadable'),
          VERSIFICATION_MAP_FILE: directory,
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('Unable to read the configured versification mappings.');
  });

  it('validates configured allowed browser origins at startup', async () => {
    const directory = await temporaryDirectory();
    for (const value of [
      'not a url',
      'http://chatgpt.com',
      'https://chatgpt.com/path',
      'https://user@chatgpt.com',
    ]) {
      await expect(
        createBibleApplication({
          environment: {
            DATA_DIR: join(directory, 'invalid-origins'),
            PUBLIC_BASE_URL: 'https://bible.example.test',
            ALLOWED_ORIGINS: value,
          },
          reportError: () => undefined,
        }),
      ).rejects.toThrow('ALLOWED_ORIGINS must contain valid HTTPS origins.');
    }
  });

  it('rejects malformed or undersized persistent quota keys', async () => {
    const directory = await temporaryDirectory();
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: join(directory, 'bad-key'), USAGE_HMAC_KEY: 'not-base64url!' },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('USAGE_HMAC_KEY must be base64url encoded.');
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: join(directory, 'short-key'), USAGE_HMAC_KEY: 'YQ' },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('USAGE_HMAC_KEY must encode at least 32 bytes without padding.');
  });

  it('starts the built-in OAuth server and persists its secret and signing key', async () => {
    const directory = await temporaryDirectory();
    const data = join(directory, 'oauth-data');
    const application = await createBibleApplication({
      environment: {
        DATA_DIR: data,
        PUBLIC_BASE_URL: 'http://localhost:3000',
      },
      reportError: () => undefined,
    });
    try {
      expect((await readFile(join(data, 'auth-secret'), 'utf8')).length).toBeGreaterThanOrEqual(32);
      const signingKey = JSON.parse(
        await readFile(join(data, 'oauth-signing-key.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(signingKey['kty']).toBe('RSA');
      expect(signingKey['alg']).toBe('RS256');
    } finally {
      application.close();
    }
    const restarted = await createBibleApplication({
      environment: {
        DATA_DIR: data,
        PUBLIC_BASE_URL: 'http://localhost:3000',
      },
      reportError: () => undefined,
    });
    restarted.close();
  });

  it('accepts a canonical 32-byte quota key and rejects unreadable or malformed policy files', async () => {
    const directory = await temporaryDirectory();
    const policy = join(directory, 'entitlements.json');
    await writeFile(policy, 'not json', { mode: 0o600 });
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: join(directory, 'bad-json'), ENTITLEMENTS_FILE: policy },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('The entitlement policy is not valid JSON.');
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: join(directory, 'not-file'), ENTITLEMENTS_FILE: directory },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('Unable to read the configured entitlement policy.');
    await expect(
      createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'oauth-invalid'),
          PUBLIC_BASE_URL: 'http://remote.example.test',
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('OAuth authorization-server configuration is invalid.');

    const application = await createBibleApplication({
      environment: {
        DATA_DIR: join(directory, 'valid-key'),
        USAGE_HMAC_KEY: Buffer.alloc(32, 7).toString('base64url'),
      },
      reportError: () => undefined,
    });
    application.close();
  });
});

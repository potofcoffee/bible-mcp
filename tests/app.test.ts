// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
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

  it('rejects partial OAuth configuration and malformed entitlement policy at startup', async () => {
    const directory = await temporaryDirectory();
    await expect(
      createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'partial'),
          PUBLIC_BASE_URL: 'https://bible.test',
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('PUBLIC_BASE_URL and OAUTH_ISSUER must be configured together.');

    const policy = join(directory, 'entitlements.json');
    await writeFile(policy, '[{"editionId":"private"}]', { mode: 0o600 });
    await expect(
      createBibleApplication({
        environment: { DATA_DIR: join(directory, 'invalid'), ENTITLEMENTS_FILE: policy },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('The entitlement policy does not match the required schema.');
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

  it('discovers a configured loopback OAuth issuer during startup', async () => {
    const directory = await temporaryDirectory();
    let issuer = '';
    const discoveryServer = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          request.url === '/jwks' ? { keys: [] } : { issuer, jwks_uri: `${issuer}/jwks` },
        ),
      );
    });
    discoveryServer.listen(0, '127.0.0.1');
    await once(discoveryServer, 'listening');
    const address = discoveryServer.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address.');
    issuer = `http://127.0.0.1:${address.port.toString()}`;
    let application: Awaited<ReturnType<typeof createBibleApplication>> | undefined;
    try {
      application = await createBibleApplication({
        environment: {
          DATA_DIR: join(directory, 'oauth-data'),
          PUBLIC_BASE_URL: 'https://bible.example.test',
          OAUTH_ISSUER: issuer,
        },
        reportError: () => undefined,
      });
    } finally {
      application?.close();
      discoveryServer.close();
      await once(discoveryServer, 'close');
    }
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
          OAUTH_ISSUER: 'https://identity.example.test',
        },
        reportError: () => undefined,
      }),
    ).rejects.toThrow('OAuth resource-server configuration is invalid.');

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

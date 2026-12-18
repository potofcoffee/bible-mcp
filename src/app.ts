// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  discoverOAuthKeySet,
  parseOAuthConfiguration,
  verifyOAuthAccessToken,
} from './auth/oauth.js';
import { parseEditionEntitlements } from './domain/rights.js';
import { parseVersificationMappings } from './domain/versification.js';
import { createPersistentQuotationUsageTracker } from './domain/quota.js';
import { createSermonArchiveReader } from './archive/reader.js';
import { createBibleHttpServer } from './http/server.js';
import type { BibleHttpOAuthOptions } from './http/server.js';
import { createBibleDatabase, BibleRepository } from './storage/sqlite.js';

export interface ApplicationOptions {
  readonly environment: NodeJS.ProcessEnv;
  readonly reportError: (error: Error) => void;
}

export interface BibleApplication {
  readonly server: ReturnType<typeof createBibleHttpServer>;
  close(): void;
}

function configuredOAuth(
  environment: NodeJS.ProcessEnv,
): readonly [string, string, string] | undefined {
  const publicBaseUrl = environment['PUBLIC_BASE_URL']?.trim() ?? '';
  const issuer = environment['OAUTH_ISSUER']?.trim() ?? '';
  const requiredScope = environment['OAUTH_REQUIRED_SCOPE']?.trim() || 'bible:read';
  if (publicBaseUrl.length === 0 && issuer.length === 0) return undefined;
  if (publicBaseUrl.length === 0 || issuer.length === 0) {
    throw new Error('PUBLIC_BASE_URL and OAUTH_ISSUER must be configured together.');
  }
  return [publicBaseUrl, issuer, requiredScope];
}

function usageHmacKey(value: string | undefined): Uint8Array | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (!/^[A-Za-z0-9_-]+$/u.test(value))
    throw new Error('USAGE_HMAC_KEY must be base64url encoded.');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.byteLength < 32 || bytes.toString('base64url') !== value) {
    throw new Error('USAGE_HMAC_KEY must encode at least 32 bytes without padding.');
  }
  return bytes;
}

export async function createBibleApplication(
  options: ApplicationOptions,
): Promise<BibleApplication> {
  const dataDirectory = options.environment['DATA_DIR']?.trim() || '/data';
  const entitlementsFile =
    options.environment['ENTITLEMENTS_FILE']?.trim() || '/config/entitlements.json';
  const mappingsFile =
    options.environment['VERSIFICATION_MAP_FILE']?.trim() || '/config/versification-mappings.json';
  const sermonArchiveReader = createSermonArchiveReader(options.environment['ARCHIVE_URL']);
  const entitlements = await loadEntitlements(entitlementsFile);
  const versificationMappings = await loadVersificationMappings(mappingsFile);
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const database = createBibleDatabase(join(dataDirectory, 'bible.sqlite'));
  try {
    const repository = new BibleRepository(database);
    const key = usageHmacKey(options.environment['USAGE_HMAC_KEY']);
    const usageTracker =
      key === undefined ? undefined : createPersistentQuotationUsageTracker(repository, key);
    const oauthSettings = configuredOAuth(options.environment);
    let oauth: BibleHttpOAuthOptions | undefined;
    if (oauthSettings !== undefined) {
      const parsed = parseOAuthConfiguration({
        publicBaseUrl: oauthSettings[0],
        issuer: oauthSettings[1],
        requiredScope: oauthSettings[2],
      });
      if (!parsed.ok) throw new Error('OAuth resource-server configuration is invalid.');
      const keySet = await discoverOAuthKeySet(parsed.value.issuer);
      oauth = {
        config: parsed.value,
        verifyAccessToken: (token) =>
          verifyOAuthAccessToken(token, {
            issuer: parsed.value.issuer,
            resource: parsed.value.resource,
            keySet,
          }),
      };
    }
    const server = createBibleHttpServer({
      repository,
      entitlements,
      versificationMappings,
      ...(sermonArchiveReader === undefined ? {} : { sermonArchiveReader }),
      ...(usageTracker === undefined ? {} : { usageTracker }),
      ...(oauth === undefined ? {} : { oauth }),
      reportError: options.reportError,
    });
    let closed = false;
    return {
      server,
      close() {
        if (closed) return;
        closed = true;
        database.close();
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

async function loadVersificationMappings(path: string) {
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw new Error('Unable to read the configured versification mappings.', { cause: error });
  }
  let input: unknown;
  try {
    input = JSON.parse(contents) as unknown;
  } catch {
    throw new Error('The versification mappings are not valid JSON.');
  }
  try {
    return parseVersificationMappings(input);
  } catch {
    throw new Error('The versification mappings do not match the required schema.');
  }
}

async function loadEntitlements(path: string) {
  let contents: string;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw new Error('Unable to read the configured entitlement policy.', { cause: error });
  }
  let input: unknown;
  try {
    input = JSON.parse(contents) as unknown;
  } catch {
    throw new Error('The entitlement policy is not valid JSON.');
  }
  try {
    return parseEditionEntitlements(input);
  } catch {
    throw new Error('The entitlement policy does not match the required schema.');
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

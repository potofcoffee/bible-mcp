// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isSecureOrLoopback, parseOAuthConfiguration } from './auth/oauth.js';
import type { OAuthConfiguration } from './auth/oauth.js';
import { createOAuthProvider, loadAuthSecret, verifyBibleAccessToken } from './auth/provider.js';
import { createAuthRouteHandler } from './auth/routes.js';
import { initializeAuthSchema } from './auth/schema.js';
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
): { readonly publicBaseUrl: string; readonly requiredScope: string } | undefined {
  const publicBaseUrl = environment['PUBLIC_BASE_URL']?.trim() ?? '';
  if (publicBaseUrl.length === 0) return undefined;
  const requiredScope = environment['OAUTH_REQUIRED_SCOPE']?.trim() || 'bible:read';
  return { publicBaseUrl, requiredScope };
}

function allowedOrigins(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim().length === 0) return [];
  const origins = new Set<string>();
  for (const item of value.split(',')) {
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('ALLOWED_ORIGINS must contain valid HTTPS origins.');
    }
    if (
      !isSecureOrLoopback(url) ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.pathname !== '/' ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      trimmed.replace(/\/$/u, '') !== url.origin
    ) {
      throw new Error('ALLOWED_ORIGINS must contain valid HTTPS origins.');
    }
    origins.add(url.origin);
  }
  return [...origins];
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
  const configuredAllowedOrigins = allowedOrigins(options.environment['ALLOWED_ORIGINS']);
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const database = createBibleDatabase(join(dataDirectory, 'bible.sqlite'));
  initializeAuthSchema(database);
  try {
    const repository = new BibleRepository(database);
    const key = usageHmacKey(options.environment['USAGE_HMAC_KEY']);
    const usageTracker =
      key === undefined ? undefined : createPersistentQuotationUsageTracker(repository, key);
    const oauthSettings = configuredOAuth(options.environment);
    let oauth: BibleHttpOAuthOptions | undefined;
    let authHandler: Awaited<ReturnType<typeof createAuthRouteHandler>> | undefined;
    if (oauthSettings !== undefined) {
      const parsed = parseOAuthConfiguration({
        publicBaseUrl: oauthSettings.publicBaseUrl,
        requiredScope: oauthSettings.requiredScope,
      });
      if (!parsed.ok) throw new Error('OAuth authorization-server configuration is invalid.');
      const config: OAuthConfiguration = parsed.value;
      const production = options.environment['NODE_ENV'] === 'production';
      const appSecret = await loadAuthSecret(dataDirectory, options.environment['APP_SECRET']);
      const provider = await createOAuthProvider(database, {
        dataDirectory,
        config,
        appSecret,
        production,
        reportError: options.reportError,
      });
      oauth = {
        config,
        verifyAccessToken: (token) => verifyBibleAccessToken(database, provider, config, token),
      };
      authHandler = createAuthRouteHandler({
        database,
        provider,
        oauthConfig: config,
        appSecret,
        production,
        reportError: options.reportError,
      });
    }
    const server = createBibleHttpServer({
      repository,
      entitlements,
      versificationMappings,
      ...(configuredAllowedOrigins.length === 0
        ? {}
        : { allowedOrigins: configuredAllowedOrigins }),
      ...(sermonArchiveReader === undefined ? {} : { sermonArchiveReader }),
      ...(usageTracker === undefined ? {} : { usageTracker }),
      ...(oauth === undefined ? {} : { oauth }),
      ...(authHandler === undefined ? {} : { authHandler }),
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

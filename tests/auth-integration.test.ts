// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import type {
  AuthenticatorTransportFuture,
  VerifiedAuthenticationResponse,
  VerifiedRegistrationResponse,
} from '@simplewebauthn/server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createBibleApplication } from '../src/app.js';
import { createInvitation, hashToken } from '../src/auth/invitations.js';
import { initializeAuthSchema } from '../src/auth/schema.js';
import { createBibleDatabase, BibleRepository } from '../src/storage/sqlite.js';
import { validateEditionManifest } from '../src/domain/manifest.js';

vi.mock('@simplewebauthn/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@simplewebauthn/server')>();
  return {
    ...actual,
    verifyRegistrationResponse: vi.fn(),
    verifyAuthenticationResponse: vi.fn(),
  };
});

const mockVerifyRegistration = vi.mocked(verifyRegistrationResponse);
const mockVerifyAuthentication = vi.mocked(verifyAuthenticationResponse);

const tokenResponseSchema = z
  .object({
    access_token: z.string(),
    refresh_token: z.string().optional(),
    token_type: z.string(),
    expires_in: z.number(),
    scope: z.string().optional(),
  })
  .loose();
const errorResponseSchema = z.object({ error: z.string() }).loose();
const jsonResponseSchema = z.record(z.string(), z.unknown());

const permissions = {
  read: true,
  quote: true,
  reproduce: true,
  transform: true,
  analyze: true,
  transmit_to_ai: true,
} as const;

interface Fixture {
  readonly directory: string;
  readonly data: string;
  readonly origin: string;
  readonly application: Awaited<ReturnType<typeof createBibleApplication>>;
  readonly userId: string;
  readonly sessionToken: string;
  readonly errors: Error[];
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP port.');
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
  return port;
}

async function createFixture(
  options: { seedUser?: boolean; production?: boolean } = {},
): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), 'bible-mcp-auth-'));
  const data = join(directory, 'data');
  await mkdir(data, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port.toString()}`;
  const databasePath = join(data, 'bible.sqlite');
  const database = createBibleDatabase(databasePath);
  initializeAuthSchema(database);
  const userId = 'user-1';
  const sessionToken = randomBytes(32).toString('base64url');
  if (options.seedUser !== false) {
    database
      .prepare(
        `INSERT INTO users(id, display_name, groups_json, is_admin, created_at, revoked_at)
         VALUES (?, ?, ?, 1, ?, NULL)`,
      )
      .run(userId, 'Synthetic Reader', JSON.stringify(['readers']), new Date().toISOString());
    database
      .prepare('INSERT INTO sessions(id_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(
        hashToken(sessionToken),
        userId,
        new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        new Date().toISOString(),
      );
    const repository = new BibleRepository(database);
    const manifest = validateEditionManifest({
      id: 'synthetic-edition',
      title: 'Synthetic Edition',
      language: 'en',
      source: 'synthetic fixture',
      versification: 'synthetic-v1',
      rightsHolder: 'Synthetic Rights Holder',
      rightsBasis: 'Synthetic test license',
      evidenceReference: 'test-fixture:manifest',
      attribution: 'Synthetic test attribution',
      permissions,
      quotationLimit: { type: 'unlimited' },
      usageScope: 'Authenticated test users only',
    });
    if (!manifest.ok) throw new Error('Synthetic manifest is invalid.');
    repository.importEdition(manifest.value, {
      checksum: 'a'.repeat(64),
      bytesRead: 1,
      verses: [
        {
          originalOsisId: 'Gen.1.1',
          osisIds: ['Gen.1.1'],
          lookupIds: ['Gen.1.1'],
          text: 'בְּרֵאשִׁית λόγος',
          markup: [],
          sourceOrder: 0,
        },
      ],
    });
  }
  database.close();
  const entitlementsFile = join(directory, 'entitlements.json');
  await writeFile(
    entitlementsFile,
    JSON.stringify([
      {
        editionId: 'synthetic-edition',
        subject: { type: 'group', id: 'readers' },
        permissions,
      },
    ]),
    { mode: 0o600 },
  );
  const mappingsFile = join(directory, 'versification-mappings.json');
  await writeFile(mappingsFile, '[]', { mode: 0o600 });
  const errors: Error[] = [];
  const application = await createBibleApplication({
    environment: {
      DATA_DIR: data,
      PUBLIC_BASE_URL: origin,
      ENTITLEMENTS_FILE: entitlementsFile,
      VERSIFICATION_MAP_FILE: mappingsFile,
      ...(options.production === true ? { NODE_ENV: 'production' } : {}),
    },
    reportError: (error) => errors.push(error),
  });
  await new Promise<void>((resolve, reject) => {
    application.server.once('error', reject);
    application.server.listen(port, '127.0.0.1', resolve);
  });
  const fixture: Fixture = {
    directory,
    data,
    origin,
    application,
    userId,
    sessionToken,
    errors,
    async close() {
      await new Promise<void>((resolve, reject) => {
        application.server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
      application.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

beforeEach(() => {
  mockVerifyRegistration.mockReset();
  mockVerifyAuthentication.mockReset();
});

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

class CookieJar {
  private readonly cookies = new Map<string, string>();

  set(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  capture(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const parts = header.split(';');
      const pair = parts[0] ?? '';
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const expired = parts.some((part) => part.trim().toLowerCase() === 'max-age=0');
      if (expired || value.length === 0) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  async fetch(url: URL | string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookie = this.header();
    if (cookie.length > 0) headers.set('cookie', cookie);
    const response = await fetch(url, { ...init, headers, redirect: init.redirect ?? 'manual' });
    this.capture(response);
    return response;
  }
}

function withDatabase<T>(fixture: Fixture, action: (database: Database.Database) => T): T {
  const database = new Database(join(fixture.data, 'bible.sqlite'));
  database.pragma('busy_timeout = 5000');
  try {
    return action(database);
  } finally {
    database.close();
  }
}

function sessionJar(fixture: Fixture): CookieJar {
  const jar = new CookieJar();
  jar.set('bible_mcp_session', fixture.sessionToken);
  return jar;
}

async function registerClient(
  fixture: Fixture,
  overrides: Record<string, unknown> = {},
  expectedStatus = 201,
): Promise<string> {
  const response = await fetch(`${fixture.origin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://client.example.test/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_name: 'Synthetic AI Client',
      ...overrides,
    }),
  });
  expect(response.status).toBe(expectedStatus);
  if (expectedStatus !== 201) return '';
  const parsed = jsonResponseSchema.parse(await response.json());
  const clientId = parsed['client_id'];
  if (typeof clientId !== 'string') throw new Error('Expected a registered client id.');
  return clientId;
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

interface AuthorizationResult {
  readonly redirect: URL;
}

async function authorize(
  fixture: Fixture,
  jar: CookieJar,
  clientId: string,
  challenge: string,
  options: {
    decision?: 'approve' | 'deny';
    state?: string;
    scope?: string;
    includeResource?: boolean;
    onConsent?: (html: string) => void;
  } = {},
): Promise<AuthorizationResult> {
  const redirectUri = 'https://client.example.test/callback';
  const state = options.state ?? 'state-1';
  const scope = options.scope ?? 'bible:read';
  const authorizeParams = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  if (options.includeResource !== false) authorizeParams.set('resource', `${fixture.origin}/mcp`);
  const authorizeUrl = new URL('/oauth/authorize', fixture.origin);
  authorizeUrl.search = authorizeParams.toString();
  let current = authorizeUrl;
  for (let step = 0; step < 12; step += 1) {
    const response = await jar.fetch(current, { method: 'GET' });
    const isInteraction = /^\/oauth\/interaction\/[^/]+$/u.test(current.pathname);
    if (response.status === 200 && isInteraction) {
      const html = await response.text();
      options.onConsent?.(html);
      const csrf = /name="csrf" value="([^"]+)"/u.exec(html)?.[1];
      if (csrf === undefined) throw new Error('Consent page did not include a CSRF token.');
      const posted = await jar.fetch(current, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: fixture.origin,
        },
        body: new URLSearchParams({
          csrf,
          decision: options.decision ?? 'approve',
        }).toString(),
      });
      if (posted.status !== 303) {
        throw new Error(
          `Consent POST returned ${posted.status.toString()}: ${await posted.text()}`,
        );
      }
      const location = posted.headers.get('location');
      if (location === null) throw new Error('Consent POST did not redirect.');
      const next = new URL(location, fixture.origin);
      if (next.origin !== fixture.origin) return { redirect: next };
      current = next;
      continue;
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) throw new Error('Authorization returned no redirect location.');
      const next = new URL(location, fixture.origin);
      if (next.origin !== fixture.origin) return { redirect: next };
      current = next;
      continue;
    }
    throw new Error(
      `Unexpected authorization response ${response.status.toString()}: ${await response.text()}`,
    );
  }
  throw new Error('Authorization did not finish.');
}

async function exchangeToken(
  fixture: Fixture,
  params: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${fixture.origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  return { status: response.status, body: (await response.json()) as unknown };
}

async function obtainTokens(
  fixture: Fixture,
  jar: CookieJar,
  clientId: string,
): Promise<z.infer<typeof tokenResponseSchema>> {
  const { verifier, challenge } = pkce();
  const result = await authorize(fixture, jar, clientId, challenge);
  expect(result.redirect.searchParams.get('state')).toBe('state-1');
  expect(result.redirect.searchParams.get('iss')).toBe(fixture.origin);
  const code = result.redirect.searchParams.get('code');
  expect(code).toEqual(expect.any(String));
  const token = await exchangeToken(fixture, {
    grant_type: 'authorization_code',
    code: code ?? '',
    redirect_uri: 'https://client.example.test/callback',
    client_id: clientId,
    code_verifier: verifier,
  });
  expect(token.status).toBe(200);
  return tokenResponseSchema.parse(token.body);
}

async function withMcpClient<T>(
  origin: string,
  accessToken: string,
  action: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: 'oauth-flow-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  try {
    await client.connect(transport);
    return await action(client);
  } finally {
    await client.close();
  }
}

async function jsonPost(
  fixture: Fixture,
  path: string,
  body: unknown,
  origin = fixture.origin,
  cookieHeader?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin,
  };
  if (cookieHeader !== undefined) headers['cookie'] = cookieHeader;
  return fetch(`${fixture.origin}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function registrationVerification(
  fixture: Fixture,
  credentialId: string,
  publicKeyByte: number,
  options: { transports?: AuthenticatorTransportFuture[]; backedUp?: boolean } = {},
): VerifiedRegistrationResponse {
  return {
    verified: true,
    registrationInfo: {
      fmt: 'none',
      aaguid: '0'.repeat(16),
      credential: {
        id: credentialId,
        publicKey: new Uint8Array([publicKeyByte]),
        counter: 0,
        ...(options.transports === undefined ? {} : { transports: options.transports }),
      },
      credentialType: 'public-key',
      attestationObject: new Uint8Array(),
      userVerified: true,
      credentialDeviceType: 'singleDevice',
      credentialBackedUp: options.backedUp ?? false,
      origin: fixture.origin,
      rpID: new URL(fixture.origin).hostname,
    },
  };
}

function authenticationVerification(
  fixture: Fixture,
  credentialId: string,
  counter = 1,
): VerifiedAuthenticationResponse {
  return {
    verified: true,
    authenticationInfo: {
      credentialID: credentialId,
      newCounter: counter,
      userVerified: true,
      credentialDeviceType: 'singleDevice',
      credentialBackedUp: false,
      origin: fixture.origin,
      rpID: new URL(fixture.origin).hostname,
    },
  };
}

describe('built-in OAuth authorization server and MCP interoperability', () => {
  it('publishes discovery metadata and accepts DCR public-client metadata without scope', async () => {
    const fixture = await createFixture();
    const protectedMetadata = await fetch(
      `${fixture.origin}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(protectedMetadata.status).toBe(200);
    expect(await protectedMetadata.json()).toEqual({
      resource: `${fixture.origin}/mcp`,
      authorization_servers: [fixture.origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['bible:read'],
    });
    const authorizationMetadata = await fetch(
      `${fixture.origin}/.well-known/oauth-authorization-server`,
    );
    expect(authorizationMetadata.status).toBe(200);
    const authorizationMetadataBody = jsonResponseSchema.parse(await authorizationMetadata.json());
    expect(authorizationMetadataBody).toMatchObject({
      issuer: fixture.origin,
      authorization_endpoint: `${fixture.origin}/oauth/authorize`,
      token_endpoint: `${fixture.origin}/oauth/token`,
      registration_endpoint: `${fixture.origin}/oauth/register`,
      revocation_endpoint: `${fixture.origin}/oauth/revoke`,
      jwks_uri: `${fixture.origin}/oauth/jwks`,
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
    });
    const openidMetadata = await fetch(`${fixture.origin}/.well-known/openid-configuration`);
    expect(await openidMetadata.json()).toEqual(authorizationMetadataBody);

    const clientId = await registerClient(fixture, { scope: undefined });
    expect(clientId.length).toBeGreaterThan(10);
    await registerClient(
      fixture,
      { client_name: 'Unknown scope', scope: 'bible:read unknown' },
      400,
    );
    await registerClient(fixture, { response_types: ['implicit'], grant_types: ['implicit'] }, 400);
    await registerClient(fixture, { token_endpoint_auth_method: 'client_secret_post' }, 400);
    await registerClient(fixture, { redirect_uris: ['http://remote.example.test/cb'] }, 400);

    const invalidAuthorize = await fetch(
      `${fixture.origin}/oauth/authorize?client_id=${clientId}&scope=bible:write`,
    );
    expect(invalidAuthorize.status).toBe(400);
    expect(errorResponseSchema.parse(await invalidAuthorize.json())).toEqual({
      error: 'invalid_scope',
    });
    const targetAuthorize = await fetch(
      `${fixture.origin}/oauth/authorize?client_id=${clientId}&resource=https://other.test/mcp`,
    );
    expect(targetAuthorize.status).toBe(400);
    expect(errorResponseSchema.parse(await targetAuthorize.json())).toEqual({
      error: 'invalid_target',
    });
    const multiResource = await fetch(
      `${fixture.origin}/oauth/authorize?client_id=${clientId}&resource=${encodeURIComponent(`${fixture.origin}/mcp`)}&resource=https://other.test/mcp`,
    );
    expect(multiResource.status).toBe(400);
    expect(errorResponseSchema.parse(await multiResource.json())).toEqual({
      error: 'invalid_target',
    });
  });

  it('completes passkey-session consent, issues refreshable tokens, serves MCP and revokes access', async () => {
    const fixture = await createFixture();
    const clientId = await registerClient(fixture);
    const jar = sessionJar(fixture);
    const tokens = await obtainTokens(fixture, jar, clientId);
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.refresh_token).toEqual(expect.any(String));

    const result = await withMcpClient(fixture.origin, tokens.access_token, async (client) => {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(12);
      expect(
        tools.tools.every(
          (tool) =>
            JSON.stringify(tool['_meta']) ===
            JSON.stringify({
              securitySchemes: [{ type: 'oauth2', scopes: ['bible:read'] }],
            }),
        ),
      ).toBe(true);
      const versions = await client.callTool({ name: 'list_versions', arguments: {} });
      expect(versions.structuredContent).toMatchObject({
        versions: [{ id: 'synthetic-edition', title: 'Synthetic Edition' }],
      });
      const passage = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'synthetic-edition', reference: 'Gen.1.1' },
      });
      expect(JSON.stringify(passage)).toContain('בְּרֵאשִׁית λόγος');
      return passage;
    });
    expect(result.isError).not.toBe(true);

    const refreshedResponse = await exchangeToken(fixture, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      client_id: clientId,
    });
    expect(refreshedResponse.status).toBe(200);
    const refreshed = tokenResponseSchema.parse(refreshedResponse.body);
    expect(refreshed.refresh_token).toBeTruthy();
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    await withMcpClient(fixture.origin, refreshed.access_token, async (client) => {
      const versions = await client.callTool({ name: 'list_versions', arguments: {} });
      expect(versions.structuredContent).toMatchObject({
        versions: [{ id: 'synthetic-edition' }],
      });
    });

    const account = await jar.fetch(`${fixture.origin}/account`);
    expect(account.status).toBe(200);
    const accountHtml = await account.text();
    expect(accountHtml).toContain('Synthetic Reader');
    expect(accountHtml).toContain(fixture.userId);
    const grantId = /data-revoke-authorization="([^"]+)"/u.exec(accountHtml)?.[1];
    expect(grantId).toBeTruthy();
    const revoked = await jar.fetch(`${fixture.origin}/api/auth/authorizations/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: fixture.origin },
      body: JSON.stringify({ grantId: grantId ?? '' }),
    });
    expect(revoked.status).toBe(200);

    const denied = await fetch(`${fixture.origin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${refreshed.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{}',
    });
    expect(denied.status).toBe(401);
    const revokedRefresh = await exchangeToken(fixture, {
      grant_type: 'refresh_token',
      refresh_token: refreshed.refresh_token ?? '',
      client_id: clientId,
    });
    expect(revokedRefresh.status).toBe(400);
  });

  it('handles denial, CSRF, unauthenticated login redirect and refresh replay revocation', async () => {
    const fixture = await createFixture();
    const clientId = await registerClient(fixture);
    const { challenge } = pkce();
    const anonymousJar = new CookieJar();
    const authorizeUrl = new URL('/oauth/authorize', fixture.origin);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'https://client.example.test/callback',
      scope: 'bible:read',
      resource: `${fixture.origin}/mcp`,
      state: 'denied-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();
    const initial = await anonymousJar.fetch(authorizeUrl);
    expect(initial.status).toBe(303);
    const interactionLocation = initial.headers.get('location');
    expect(interactionLocation).toBeTruthy();
    const interactionUrl = new URL(interactionLocation ?? '', fixture.origin);
    const unauthenticated = await anonymousJar.fetch(interactionUrl);
    expect(unauthenticated.status).toBe(302);
    expect(unauthenticated.headers.get('location')).toContain('/login?returnTo=');

    const sessionJarValue = anonymousJar;
    sessionJarValue.set('bible_mcp_session', fixture.sessionToken);
    const wrongInteractionUid = await sessionJarValue.fetch(
      new URL('/oauth/interaction/different-uid', fixture.origin),
    );
    expect(wrongInteractionUid.status).toBe(400);
    let currentInteraction = interactionUrl;
    let interactionResponse = await sessionJarValue.fetch(currentInteraction);
    for (let step = 0; step < 6; step += 1) {
      if (
        interactionResponse.status === 200 &&
        /^\/oauth\/interaction\/[^/]+$/u.test(currentInteraction.pathname)
      ) {
        break;
      }
      if (interactionResponse.status < 300 || interactionResponse.status >= 400) {
        throw new Error(`Unexpected interaction response ${interactionResponse.status.toString()}`);
      }
      const location = interactionResponse.headers.get('location');
      if (location === null) throw new Error('Interaction returned no location.');
      currentInteraction = new URL(location, fixture.origin);
      interactionResponse = await sessionJarValue.fetch(currentInteraction);
    }
    const consentPage = interactionResponse;
    expect(consentPage.status).toBe(200);
    const consentHtml = await consentPage.text();
    const csrf = /name="csrf" value="([^"]+)"/u.exec(consentHtml)?.[1] ?? '';

    const missingCsrf = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: fixture.origin,
      },
      body: new URLSearchParams({ decision: 'approve' }).toString(),
    });
    expect(missingCsrf.status).toBe(403);
    const noOriginMissingCsrf = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ decision: 'approve' }).toString(),
    });
    expect(noOriginMissingCsrf.status).toBe(403);
    expect(await noOriginMissingCsrf.text()).toContain('Invalid CSRF token');
    const oversizedForm = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: fixture.origin,
      },
      body: `csrf=x&padding=${'a'.repeat(300 * 1024)}`,
    });
    expect(oversizedForm.status).toBe(413);

    const badOrigin = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://attacker.example.test',
      },
      body: new URLSearchParams({ csrf: 'wrong', decision: 'approve' }).toString(),
    });
    expect(badOrigin.status).toBe(403);
    expect(await badOrigin.text()).toContain('Invalid CSRF token');
    const nullOriginMissingCsrf = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'null',
      },
      body: new URLSearchParams({ decision: 'approve' }).toString(),
    });
    expect(nullOriginMissingCsrf.status).toBe(403);
    expect(await nullOriginMissingCsrf.text()).toContain('Invalid CSRF token');
    const badCsrf = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: fixture.origin,
      },
      body: new URLSearchParams({ csrf: 'wrong', decision: 'approve' }).toString(),
    });
    expect(badCsrf.status).toBe(403);
    const badContentType = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: { origin: fixture.origin },
      body: 'csrf=x',
    });
    expect(badContentType.status).toBe(415);
    const badDecision = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: fixture.origin,
      },
      body: new URLSearchParams({ csrf, decision: 'maybe' }).toString(),
    });
    expect(badDecision.status).toBe(400);
    const denied = await sessionJarValue.fetch(currentInteraction, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: fixture.origin,
      },
      body: new URLSearchParams({ csrf, decision: 'deny' }).toString(),
    });
    expect(denied.status).toBe(303);
    const deniedLocation = new URL(denied.headers.get('location') ?? '', fixture.origin);
    let deniedCallback: URL;
    if (deniedLocation.origin === fixture.origin) {
      const resumed = await sessionJarValue.fetch(deniedLocation);
      expect(resumed.status).toBe(303);
      deniedCallback = new URL(resumed.headers.get('location') ?? '', fixture.origin);
    } else {
      deniedCallback = deniedLocation;
    }
    expect(deniedCallback.searchParams.get('error')).toBe('access_denied');
    expect(deniedCallback.searchParams.get('state')).toBe('denied-state');
    expect(deniedCallback.searchParams.get('iss')).toBe(fixture.origin);

    const replayJar = sessionJar(fixture);
    const tokens = await obtainTokens(fixture, replayJar, clientId);
    const invalidResourceRefresh = await exchangeToken(fixture, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      client_id: clientId,
      resource: 'https://other.example.test/mcp',
    });
    expect(invalidResourceRefresh.status).toBe(400);
    expect(errorResponseSchema.parse(invalidResourceRefresh.body).error).toBe('invalid_target');
    const refreshedResponse = await exchangeToken(fixture, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      client_id: clientId,
    });
    expect(refreshedResponse.status).toBe(200);
    const refreshed = tokenResponseSchema.parse(refreshedResponse.body);
    const replay = await exchangeToken(fixture, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      client_id: clientId,
    });
    expect(replay.status).toBe(400);
    expect(errorResponseSchema.parse(replay.body).error).toBe('invalid_grant');
    const invalidated = await fetch(`${fixture.origin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${refreshed.access_token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(invalidated.status).toBe(401);
    const scopeEscalation = await exchangeToken(fixture, {
      grant_type: 'refresh_token',
      refresh_token: refreshed.refresh_token ?? '',
      client_id: clientId,
      scope: 'bible:write',
    });
    expect(scopeEscalation.status).toBe(400);
  });

  it('rejects invalid interactions, tokens, refreshes and unauthorised origins', async () => {
    const fixture = await createFixture();
    const clientId = await registerClient(fixture);
    const { verifier } = pkce();
    const badVerifier = await exchangeToken(fixture, {
      grant_type: 'authorization_code',
      code: 'invalid-code',
      redirect_uri: 'https://client.example.test/callback',
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(badVerifier.status).toBe(400);

    const invalidInteraction = await sessionJar(fixture).fetch(
      `${fixture.origin}/oauth/interaction/missing-interaction`,
    );
    expect(invalidInteraction.status).toBe(400);
    const badMethodInteraction = await sessionJar(fixture).fetch(
      `${fixture.origin}/oauth/interaction/missing-interaction`,
      { method: 'PUT' },
    );
    expect(badMethodInteraction.status).toBe(405);
    const anonymousInteractionPost = await fetch(
      `${fixture.origin}/oauth/interaction/missing-interaction`,
      { method: 'POST', headers: { origin: fixture.origin } },
    );
    expect(anonymousInteractionPost.status).toBe(401);
    const malformedUid = await sessionJar(fixture).fetch(
      `${fixture.origin}/oauth/interaction/%E0%A4%A`,
    );
    expect(malformedUid.status).toBe(400);

    const sessionToken = fixture.sessionToken;
    expect(
      await fetch(`${fixture.origin}/api/auth/authorizations/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://attacker.example.test',
          cookie: `bible_mcp_session=${sessionToken}`,
        },
        body: JSON.stringify({ grantId: 'missing' }),
      }).then((response) => response.status),
    ).toBe(403);
    expect(
      await fetch(`${fixture.origin}/api/auth/authorizations/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: fixture.origin,
          cookie: `bible_mcp_session=${sessionToken}`,
        },
        body: JSON.stringify({ grantId: 'missing' }),
      }).then((response) => response.status),
    ).toBe(404);
    expect(
      await fetch(`${fixture.origin}/account`, {
        headers: { cookie: 'bible_mcp_session=bad' },
        redirect: 'manual',
      }).then((response) => response.status),
    ).toBe(302);

    expect(
      await fetch(`${fixture.origin}/oauth/authorize`, { method: 'PATCH' }).then(
        (response) => response.status,
      ),
    ).toBe(405);
    expect(
      await fetch(`${fixture.origin}/.well-known/oauth-authorization-server`, {
        headers: { origin: 'https://attacker.example.test' },
      }).then((response) => response.status),
    ).toBe(403);
    expect(await fetch(`${fixture.origin}/auth.js`).then((response) => response.status)).toBe(200);
    expect(await fetch(`${fixture.origin}/auth.css`).then((response) => response.status)).toBe(200);
    expect(
      await fetch(`${fixture.origin}/auth.js`, { method: 'POST' }).then(
        (response) => response.status,
      ),
    ).toBe(405);
    expect(
      await fetch(`${fixture.origin}/login`, { method: 'POST' }).then(
        (response) => response.status,
      ),
    ).toBe(405);
  });
});

describe('OAuth registration and consent edge cases', () => {
  it('validates dynamic client registration metadata and redirect URI security', async () => {
    const fixture = await createFixture();
    const postRegistration = async (
      body: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(`${fixture.origin}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: jsonResponseSchema.parse(await response.json()) };
    };
    expect((await fetch(`${fixture.origin}/oauth/register`)).status).toBe(405);
    expect(
      (
        await fetch(`${fixture.origin}/oauth/register`, {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(`${fixture.origin}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{',
        })
      ).status,
    ).toBe(400);
    expect((await postRegistration({})).status).toBe(400);
    expect((await postRegistration({ redirect_uris: 'not-an-array' })).status).toBe(400);
    expect((await postRegistration({ redirect_uris: [] })).status).toBe(400);

    for (const redirectUri of [
      'not a URL',
      'https://user:password@client.example.test/cb',
      'https://client.example.test/cb#fragment',
      'ftp://client.example.test/cb',
      'http://remote.example.test/cb',
    ]) {
      const response = await postRegistration({ redirect_uris: [redirectUri] });
      expect(response.status).toBe(400);
      expect(errorResponseSchema.parse(response.body)).toEqual({
        error: 'invalid_redirect_uri',
      });
    }

    for (const body of [
      { redirect_uris: ['https://client.example.test/cb'], grant_types: [] },
      { redirect_uris: ['https://client.example.test/cb'], grant_types: ['implicit'] },
      { redirect_uris: ['https://client.example.test/cb'], response_types: ['token'] },
      { redirect_uris: ['https://client.example.test/cb'], response_types: ['code', 'code'] },
      {
        redirect_uris: ['https://client.example.test/cb'],
        token_endpoint_auth_method: 'client_secret_post',
      },
      { redirect_uris: ['https://client.example.test/cb'], application_type: 'desktop' },
      { redirect_uris: ['https://client.example.test/cb'], scope: 'bible:read unknown' },
    ]) {
      const response = await postRegistration(body);
      expect(response.status).toBe(400);
      expect(errorResponseSchema.parse(response.body)).toEqual({
        error: 'invalid_client_metadata',
      });
    }
    expect(fixture.errors.map((error) => error.message)).toContain(
      'OAuth client registration rejected.',
    );
    expect(fixture.errors.map((error) => error.message).join(' ')).not.toContain(
      'bible:read unknown',
    );

    const minimal = await postRegistration({
      redirect_uris: ['http://localhost:3000/callback'],
    });
    expect(minimal.status).toBe(201);
    expect(minimal.body).toMatchObject({
      redirect_uris: ['http://localhost:3000/callback'],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'web',
    });
    expect(typeof minimal.body['client_id']).toBe('string');

    const native = await postRegistration({
      redirect_uris: ['https://native.example.test/callback'],
      application_type: 'native',
      scope: 'bible:read',
      client_name: 'Native AI',
    });
    expect(native.status).toBe(201);
    expect(native.body).toMatchObject({
      application_type: 'native',
      scope: 'bible:read',
      client_name: 'Native AI',
    });
  });

  it('supports openid-only consent with the default resource and without MCP scope', async () => {
    const fixture = await createFixture();
    const clientId = await registerClient(fixture, { client_name: undefined });
    const jar = sessionJar(fixture);
    const { verifier, challenge } = pkce();
    let consentHtml = '';
    const result = await authorize(fixture, jar, clientId, challenge, {
      scope: 'openid',
      includeResource: false,
      state: 'openid-state',
      onConsent: (html) => {
        consentHtml = html;
      },
    });
    expect(consentHtml).toContain('requested access to this MCP server.');
    expect(consentHtml).toContain(clientId);
    expect(consentHtml).not.toContain('Requested scopes:');
    expect(result.redirect.searchParams.get('state')).toBe('openid-state');
    expect(result.redirect.searchParams.get('iss')).toBe(fixture.origin);
    const code = result.redirect.searchParams.get('code');
    const tokenResponse = await exchangeToken(fixture, {
      grant_type: 'authorization_code',
      code: code ?? '',
      redirect_uri: 'https://client.example.test/callback',
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = tokenResponseSchema.parse(tokenResponse.body);
    expect(tokens.refresh_token).toBeUndefined();
    const mcpDenied = await fetch(`${fixture.origin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(mcpDenied.status).toBe(401);
  });

  it('covers account API method, origin, body and input validation branches', async () => {
    const fixture = await createFixture();
    const cookie = `bible_mcp_session=${fixture.sessionToken}`;
    const postPaths = [
      '/api/auth/register/options',
      '/api/auth/register/verify',
      '/api/auth/login/options',
      '/api/auth/login/verify',
      '/api/auth/logout',
      '/api/auth/credentials/options',
      '/api/auth/credentials/verify',
      '/api/auth/credentials/revoke',
      '/api/auth/authorizations/revoke',
    ];
    for (const path of postPaths) {
      expect((await fetch(`${fixture.origin}${path}`, { method: 'GET' })).status).toBe(405);
      expect(
        (
          await fetch(`${fixture.origin}${path}`, {
            method: 'POST',
            headers: { origin: fixture.origin },
            body: '{}',
          })
        ).status,
      ).toBe(415);
      expect(
        (
          await fetch(`${fixture.origin}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: 'https://attacker.example.test',
              cookie,
            },
            body: '{}',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${fixture.origin}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: fixture.origin,
              cookie,
            },
            body: '{',
          })
        ).status,
      ).toBe(400);
    }
    for (const path of ['/account', '/invite', '/auth.css']) {
      expect((await fetch(`${fixture.origin}${path}`, { method: 'POST' })).status).toBe(405);
    }
    expect((await fetch(`${fixture.origin}/login`)).status).toBe(200);
    expect((await fetch(`${fixture.origin}/invite`)).status).toBe(410);

    const invalidSchemaCases: Array<[string, unknown]> = [
      ['/api/auth/register/verify', {}],
      ['/api/auth/login/verify', {}],
      ['/api/auth/credentials/verify', {}],
      ['/api/auth/credentials/revoke', {}],
      ['/api/auth/authorizations/revoke', {}],
    ];
    for (const [path, body] of invalidSchemaCases) {
      expect(
        (
          await fetch(`${fixture.origin}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: fixture.origin,
              cookie,
            },
            body: JSON.stringify(body),
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/login/verify`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: fixture.origin,
          },
          body: JSON.stringify({ challengeId: 'a'.repeat(43), response: { id: 'missing' } }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/logout`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: fixture.origin,
            cookie: 'bible_mcp_session=%E0%A4%A; invalid; =value',
          },
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/logout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/logout`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'sec-fetch-site': 'same-origin',
            cookie,
          },
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/logout`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            referer: `${fixture.origin}/account`,
            cookie,
          },
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/logout`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            referer: 'https://attacker.example.test/page',
            cookie,
          },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/logout`, {
          method: 'POST',
          headers: { origin: fixture.origin, cookie },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/register/options`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: fixture.origin,
          },
          body: `{"padding":"${'a'.repeat(300 * 1024)}"}`,
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await fetch(`${fixture.origin}/api/auth/register/options`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'not a URL',
          },
          body: JSON.stringify({ token: 'x', displayName: 'x' }),
        })
      ).status,
    ).toBe(403);
  });
});

describe('passkey account lifecycle and invitations', () => {
  it('registers the first account from a one-time invitation and manages passkeys and sessions', async () => {
    const fixture = await createFixture({ seedUser: false });
    const invitation = withDatabase(fixture, (database) => createInvitation(database, false));
    const invalidInvite = await fetch(`${fixture.origin}/invite?token=invalid`);
    expect(invalidInvite.status).toBe(410);
    const invitePage = await fetch(`${fixture.origin}/invite?token=${invitation}`);
    expect(invitePage.status).toBe(200);
    expect(await invitePage.text()).toContain(invitation);

    const registerOptions = await jsonPost(fixture, '/api/auth/register/options', {
      token: invitation,
      displayName: 'First User',
    });
    expect(registerOptions.status).toBe(200);
    const optionsBody = jsonResponseSchema.parse(await registerOptions.json());
    const challengeId = optionsBody['challengeId'];
    if (typeof challengeId !== 'string') throw new Error('Expected registration challenge id.');

    mockVerifyRegistration.mockResolvedValueOnce(
      registrationVerification(fixture, 'credential-1', 11),
    );
    const verified = await fetch(`${fixture.origin}/api/auth/register/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: fixture.origin },
      body: JSON.stringify({
        token: invitation,
        displayName: 'First User',
        challengeId,
        response: {},
      }),
    });
    expect(verified.status).toBe(200);
    expect(jsonResponseSchema.parse(await verified.json())).toMatchObject({
      status: 'registered',
      redirect: '/account',
    });
    const cookie = verified.headers.getSetCookie()[0]?.split(';')[0];
    expect(cookie).toBeTruthy();
    const cookieHeader = cookie ?? '';
    const user = withDatabase(fixture, (database) =>
      database.prepare('SELECT id, display_name, is_admin FROM users').get(),
    ) as { id: string; display_name: string; is_admin: number };
    expect(user).toMatchObject({ display_name: 'First User', is_admin: 1 });

    const account = await fetch(`${fixture.origin}/account`, {
      headers: { cookie: cookieHeader },
    });
    expect(account.status).toBe(200);
    expect(await account.text()).toContain(user.id);

    const reusedInvitation = await jsonPost(fixture, '/api/auth/register/verify', {
      token: invitation,
      displayName: 'First User',
      challengeId,
      response: {},
    });
    expect(reusedInvitation.status).toBe(410);

    const addOptions = await fetch(`${fixture.origin}/api/auth/credentials/options`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie: cookieHeader,
      },
      body: '{}',
    });
    expect(addOptions.status).toBe(200);
    const addBody = jsonResponseSchema.parse(await addOptions.json());
    const addChallenge = addBody['challengeId'];
    if (typeof addChallenge !== 'string') throw new Error('Expected additional challenge id.');
    mockVerifyRegistration.mockResolvedValueOnce(
      registrationVerification(fixture, 'credential-2', 12),
    );
    const added = await fetch(`${fixture.origin}/api/auth/credentials/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie: cookieHeader,
      },
      body: JSON.stringify({ challengeId: addChallenge, response: {} }),
    });
    expect(added.status).toBe(200);
    expect(jsonResponseSchema.parse(await added.json())).toEqual({ status: 'passkey_added' });

    const revokeMissing = await fetch(`${fixture.origin}/api/auth/credentials/revoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie: cookieHeader,
      },
      body: JSON.stringify({ credentialId: 'missing-credential' }),
    });
    expect(revokeMissing.status).toBe(404);
    const revokeSecond = await fetch(`${fixture.origin}/api/auth/credentials/revoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie: cookieHeader,
      },
      body: JSON.stringify({ credentialId: 'credential-2' }),
    });
    expect(revokeSecond.status).toBe(200);
    const revokeLast = await fetch(`${fixture.origin}/api/auth/credentials/revoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie: cookieHeader,
      },
      body: JSON.stringify({ credentialId: 'credential-1' }),
    });
    expect(revokeLast.status).toBe(409);

    const logout = await fetch(`${fixture.origin}/api/auth/logout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie: cookieHeader,
      },
      body: '{}',
    });
    expect(logout.status).toBe(200);
    const loginOptions = await jsonPost(fixture, '/api/auth/login/options', {});
    expect(loginOptions.status).toBe(200);
    const loginBody = jsonResponseSchema.parse(await loginOptions.json());
    const loginChallenge = loginBody['challengeId'];
    if (typeof loginChallenge !== 'string') throw new Error('Expected login challenge id.');
    mockVerifyAuthentication.mockResolvedValueOnce(
      authenticationVerification(fixture, 'credential-1', 1),
    );
    const login = await jsonPost(fixture, '/api/auth/login/verify', {
      challengeId: loginChallenge,
      response: { id: 'credential-1' },
    });
    expect(login.status).toBe(200);
    expect(login.headers.getSetCookie()[0]).toContain('bible_mcp_session=');
    expect(jsonResponseSchema.parse(await login.json())).toEqual({ status: 'authenticated' });

    mockVerifyAuthentication.mockResolvedValueOnce({
      verified: false,
      authenticationInfo: authenticationVerification(fixture, 'credential-1', 2).authenticationInfo,
    });
    const secondOptions = await jsonPost(fixture, '/api/auth/login/options', {});
    const secondChallenge = jsonResponseSchema.parse(await secondOptions.json())['challengeId'];
    if (typeof secondChallenge !== 'string') throw new Error('Expected login challenge id.');
    const userVerifiedFalse = await jsonPost(fixture, '/api/auth/login/verify', {
      challengeId: secondChallenge,
      response: { id: 'credential-1' },
    });
    expect(userVerifiedFalse.status).toBe(401);
  });

  it('validates invitations, registration failures, passkey errors and API input', async () => {
    const fixture = await createFixture();
    const invitation = withDatabase(fixture, (database) => createInvitation(database, false));
    const badOrigin = await jsonPost(
      fixture,
      '/api/auth/register/options',
      { token: invitation, displayName: 'Reader' },
      'https://attacker.example.test',
    );
    expect(badOrigin.status).toBe(403);
    expect(
      await fetch(`${fixture.origin}/api/auth/register/options`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: fixture.origin },
        body: '{}',
      }).then((response) => response.status),
    ).toBe(415);
    expect(
      await fetch(`${fixture.origin}/api/auth/register/options`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: fixture.origin },
        body: '{',
      }).then((response) => response.status),
    ).toBe(400);
    expect(
      await jsonPost(fixture, '/api/auth/register/options', { token: 'x', displayName: '' }).then(
        (response) => response.status,
      ),
    ).toBe(400);
    expect(
      await jsonPost(fixture, '/api/auth/register/options', {
        token: 'a'.repeat(43),
        displayName: 'Reader',
      }).then((response) => response.status),
    ).toBe(410);
    expect(
      await fetch(`${fixture.origin}/api/auth/register/options`, {
        method: 'GET',
        headers: { origin: fixture.origin },
      }).then((response) => response.status),
    ).toBe(405);
    expect(
      await fetch(`${fixture.origin}/api/auth/login/options`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: fixture.origin },
        body: 'not-json',
      }).then((response) => response.status),
    ).toBe(400);
    expect(
      await fetch(`${fixture.origin}/api/auth/login/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: fixture.origin },
        body: JSON.stringify({ challengeId: 'a'.repeat(43), response: {} }),
      }).then((response) => response.status),
    ).toBe(400);
    expect(
      await jsonPost(fixture, '/api/auth/login/verify', {
        challengeId: 'a'.repeat(43),
        response: { id: 'missing' },
      }).then((response) => response.status),
    ).toBe(401);

    const registerOptions = await jsonPost(fixture, '/api/auth/register/options', {
      token: invitation,
      displayName: 'Second User',
    });
    const challengeId = jsonResponseSchema.parse(await registerOptions.json())['challengeId'];
    if (typeof challengeId !== 'string') throw new Error('Expected challenge id.');
    mockVerifyRegistration.mockResolvedValueOnce({ verified: false });
    expect(
      await jsonPost(fixture, '/api/auth/register/verify', {
        token: invitation,
        displayName: 'Second User',
        challengeId,
        response: {},
      }).then((response) => response.status),
    ).toBe(400);
    mockVerifyRegistration.mockRejectedValueOnce(new Error('verification failed'));
    const retryOptions = await jsonPost(fixture, '/api/auth/register/options', {
      token: invitation,
      displayName: 'Second User',
    });
    const retryChallenge = jsonResponseSchema.parse(await retryOptions.json())['challengeId'];
    if (typeof retryChallenge !== 'string') throw new Error('Expected challenge id.');
    expect(
      await jsonPost(fixture, '/api/auth/register/verify', {
        token: invitation,
        displayName: 'Different Name',
        challengeId: retryChallenge,
        response: {},
      }).then((response) => response.status),
    ).toBe(410);
    expect(
      await jsonPost(
        fixture,
        '/api/auth/register/options',
        { token: invitation, displayName: 'Second User' },
        'https://attacker.example.test',
      ).then((response) => response.status),
    ).toBe(403);
  });

  it('covers account API input failures and credential verification failures', async () => {
    const fixture = await createFixture();
    const cookie = `bible_mcp_session=${fixture.sessionToken}`;
    for (const path of [
      '/api/auth/credentials/options',
      '/api/auth/credentials/verify',
      '/api/auth/credentials/revoke',
      '/api/auth/authorizations/revoke',
    ]) {
      expect(
        await fetch(`${fixture.origin}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: fixture.origin },
          body: '{}',
        }).then((response) => response.status),
      ).toBe(401);
    }
    expect(
      await fetch(`${fixture.origin}/api/auth/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: fixture.origin },
        body: '{}',
      }).then((response) => response.status),
    ).toBe(200);
    expect(
      await fetch(`${fixture.origin}/api/auth/credentials/options`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: fixture.origin, cookie },
        body: '{}',
      }).then((response) => response.status),
    ).toBe(200);
    const options = await fetch(`${fixture.origin}/api/auth/credentials/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie,
      },
      body: JSON.stringify({ challengeId: 'invalid', response: {} }),
    });
    expect(options.status).toBe(400);
    const missingChallenge = await fetch(`${fixture.origin}/api/auth/credentials/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie,
      },
      body: JSON.stringify({ challengeId: 'a'.repeat(43), response: {} }),
    });
    expect(missingChallenge.status).toBe(410);
    expect(
      await fetch(`${fixture.origin}/api/auth/credentials/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: fixture.origin, cookie },
        body: '{}',
      }).then((response) => response.status),
    ).toBe(400);
    expect(
      await fetch(`${fixture.origin}/api/auth/authorizations/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: fixture.origin, cookie },
        body: '{}',
      }).then((response) => response.status),
    ).toBe(400);

    const addOptions = await fetch(`${fixture.origin}/api/auth/credentials/options`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: fixture.origin, cookie },
      body: '{}',
    });
    const challenge = jsonResponseSchema.parse(await addOptions.json())['challengeId'];
    if (typeof challenge !== 'string') throw new Error('Expected challenge.');
    mockVerifyRegistration.mockResolvedValueOnce({ verified: false });
    const failed = await fetch(`${fixture.origin}/api/auth/credentials/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: fixture.origin, cookie },
      body: JSON.stringify({ challengeId: challenge, response: {} }),
    });
    expect(failed.status).toBe(400);

    const secondOptions = await fetch(`${fixture.origin}/api/auth/credentials/options`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: fixture.origin, cookie },
      body: '{}',
    });
    const challenge2 = jsonResponseSchema.parse(await secondOptions.json())['challengeId'];
    if (typeof challenge2 !== 'string') throw new Error('Expected challenge.');
    mockVerifyRegistration.mockRejectedValueOnce(new Error('failed'));
    const rejected = await fetch(`${fixture.origin}/api/auth/credentials/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: fixture.origin, cookie },
      body: JSON.stringify({ challengeId: challenge2, response: {} }),
    });
    expect(rejected.status).toBe(400);

    expect(
      await fetch(`${fixture.origin}/api/auth/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://attacker.test', cookie },
        body: '{}',
      }).then((response) => response.status),
    ).toBe(403);
  });
  it('rejects a registration race, supports non-admin invitations and malformed credential transports', async () => {
    const fixture = await createFixture({ seedUser: false });
    const invitation = withDatabase(fixture, (database) => createInvitation(database, false));
    const optionsResponse = await jsonPost(fixture, '/api/auth/register/options', {
      token: invitation,
      displayName: 'Race User',
    });
    const challengeId = jsonResponseSchema.parse(await optionsResponse.json())['challengeId'];
    if (typeof challengeId !== 'string') throw new Error('Expected registration challenge.');
    mockVerifyRegistration.mockImplementationOnce(() => {
      withDatabase(fixture, (database) =>
        database
          .prepare('DELETE FROM webauthn_challenges WHERE id_hash=?')
          .run(hashToken(challengeId)),
      );
      return Promise.resolve(
        registrationVerification(fixture, 'credential-race', 21, {
          transports: ['internal'],
          backedUp: true,
        }),
      );
    });
    const raced = await jsonPost(fixture, '/api/auth/register/verify', {
      token: invitation,
      displayName: 'Race User',
      challengeId,
      response: {},
    });
    expect(raced.status).toBe(400);

    const retryOptions = await jsonPost(fixture, '/api/auth/register/options', {
      token: invitation,
      displayName: 'Race User',
    });
    const retryChallenge = jsonResponseSchema.parse(await retryOptions.json())['challengeId'];
    if (typeof retryChallenge !== 'string') throw new Error('Expected registration challenge.');
    mockVerifyRegistration.mockResolvedValueOnce(
      registrationVerification(fixture, 'credential-race', 22, { backedUp: true }),
    );
    const registered = await jsonPost(fixture, '/api/auth/register/verify', {
      token: invitation,
      displayName: 'Race User',
      challengeId: retryChallenge,
      response: {},
    });
    expect(registered.status).toBe(200);
    const firstCookie = registered.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    const storedIdentity = withDatabase(fixture, (database) =>
      database
        .prepare(
          `SELECT users.is_admin, credentials.transports, credentials.backed_up
           FROM users JOIN credentials ON credentials.user_id = users.id
           WHERE credentials.id='credential-race'`,
        )
        .get(),
    ) as { is_admin: number; transports: string; backed_up: number };
    expect(storedIdentity).toEqual({ is_admin: 1, transports: '[]', backed_up: 1 });
    const firstAccount = await fetch(`${fixture.origin}/account`, {
      headers: { cookie: firstCookie },
      redirect: 'manual',
    });
    expect(firstAccount.status).toBe(200);
    const firstAccountHtml = await firstAccount.text();
    expect(firstAccountHtml).toContain('Groups: none');
    expect(firstAccountHtml).toContain('backed up');
    expect(firstAccountHtml).toContain('(administrator)');

    const secondInvitation = withDatabase(fixture, (database) => createInvitation(database, false));
    const secondOptions = await jsonPost(fixture, '/api/auth/register/options', {
      token: secondInvitation,
      displayName: 'Second User',
    });
    const secondChallenge = jsonResponseSchema.parse(await secondOptions.json())['challengeId'];
    if (typeof secondChallenge !== 'string') throw new Error('Expected registration challenge.');
    mockVerifyRegistration.mockResolvedValueOnce(
      registrationVerification(fixture, 'credential-second', 23, {
        transports: ['internal'],
        backedUp: false,
      }),
    );
    const secondRegistered = await jsonPost(fixture, '/api/auth/register/verify', {
      token: secondInvitation,
      displayName: 'Second User',
      challengeId: secondChallenge,
      response: {},
    });
    expect(secondRegistered.status).toBe(200);
    const secondCookie = secondRegistered.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    const secondUser = withDatabase(fixture, (database) =>
      database.prepare("SELECT is_admin FROM users WHERE display_name='Second User'").get(),
    ) as { is_admin: number };
    expect(secondUser.is_admin).toBe(0);
    const secondAccount = await fetch(`${fixture.origin}/account`, {
      headers: { cookie: secondCookie },
      redirect: 'manual',
    });
    const secondAccountHtml = await secondAccount.text();
    expect(secondAccountHtml).not.toContain('(administrator)');
    expect(secondAccountHtml).toContain('Groups: none');

    for (const transports of ['not-json', '["bogus"]']) {
      withDatabase(fixture, (database) =>
        database
          .prepare('UPDATE credentials SET transports=? WHERE id=?')
          .run(transports, 'credential-second'),
      );
      const loginOptions = await jsonPost(fixture, '/api/auth/login/options', {});
      const loginChallenge = jsonResponseSchema.parse(await loginOptions.json())['challengeId'];
      if (typeof loginChallenge !== 'string') throw new Error('Expected login challenge.');
      const login = await jsonPost(fixture, '/api/auth/login/verify', {
        challengeId: loginChallenge,
        response: { id: 'credential-second' },
      });
      expect(login.status).toBe(401);
    }
    withDatabase(fixture, (database) =>
      database
        .prepare('UPDATE credentials SET transports=? WHERE id=?')
        .run('[]', 'credential-second'),
    );
    const finalOptions = await jsonPost(fixture, '/api/auth/login/options', {});
    const finalChallenge = jsonResponseSchema.parse(await finalOptions.json())['challengeId'];
    if (typeof finalChallenge !== 'string') throw new Error('Expected login challenge.');
    mockVerifyAuthentication.mockRejectedValueOnce(new Error('verification failed'));
    const failedLogin = await jsonPost(fixture, '/api/auth/login/verify', {
      challengeId: finalChallenge,
      response: { id: 'credential-second' },
    });
    expect(failedLogin.status).toBe(401);
  });

  it('rejects malformed sessions and renders passkey and account variations', async () => {
    const fixture = await createFixture();
    expect(
      (
        await fetch(`${fixture.origin}/account`, {
          redirect: 'manual',
        })
      ).status,
    ).toBe(302);
    expect(
      (
        await fetch(`${fixture.origin}/account`, {
          headers: { cookie: 'invalid; =value; bible_mcp_session=%E0%A4%A' },
          redirect: 'manual',
        })
      ).status,
    ).toBe(302);
    const jar = sessionJar(fixture);
    for (const groupsJson of ['{', '{"not":"array"}']) {
      withDatabase(fixture, (database) =>
        database.prepare('UPDATE users SET groups_json=? WHERE id=?').run(groupsJson, 'user-1'),
      );
      expect((await jar.fetch(`${fixture.origin}/account`)).status).toBe(302);
    }
    withDatabase(fixture, (database) => {
      database.prepare('UPDATE users SET groups_json=? WHERE id=?').run('[]', 'user-1');
      const insertCredential = database.prepare(
        `INSERT INTO credentials
          (id, user_id, public_key, counter, transports, device_type, backed_up, created_at, revoked_at)
         VALUES (?, 'user-1', ?, 0, '["internal"]', 'singleDevice', ?, ?, NULL)`,
      );
      insertCredential.run('credential-a', Buffer.from([1]), 1, new Date().toISOString());
      insertCredential.run('credential-b', Buffer.from([2]), 0, new Date().toISOString());
    });
    const account = await jar.fetch(`${fixture.origin}/account`);
    expect(account.status).toBe(200);
    const html = await account.text();
    expect(html).toContain('Groups: none');
    expect(html).toContain('backed up');
    expect(html).toContain('data-revoke-credential="credential-a"');
  });

  it('uses host-prefixed secure cookies in production', async () => {
    const fixture = await createFixture({ seedUser: false, production: true });
    const invitation = withDatabase(fixture, (database) => createInvitation(database, false));
    const optionsResponse = await jsonPost(fixture, '/api/auth/register/options', {
      token: invitation,
      displayName: 'Production User',
    });
    const challengeId = jsonResponseSchema.parse(await optionsResponse.json())['challengeId'];
    if (typeof challengeId !== 'string') throw new Error('Expected registration challenge.');
    mockVerifyRegistration.mockResolvedValueOnce(
      registrationVerification(fixture, 'credential-prod', 31, { transports: ['internal'] }),
    );
    const registered = await jsonPost(fixture, '/api/auth/register/verify', {
      token: invitation,
      displayName: 'Production User',
      challengeId,
      response: {},
    });
    expect(registered.status).toBe(200);
    const setCookie = registered.headers.getSetCookie()[0] ?? '';
    expect(setCookie).toContain('__Host-bible_mcp=');
    expect(setCookie).toContain('Secure');
    const cookiePair = setCookie.split(';')[0] ?? '';
    const account = await fetch(`${fixture.origin}/account`, {
      headers: { cookie: cookiePair },
      redirect: 'manual',
    });
    expect(account.status).toBe(200);
    const logout = await fetch(`${fixture.origin}/api/auth/logout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: fixture.origin,
        cookie: cookiePair,
      },
      body: '{}',
    });
    expect(logout.status).toBe(200);
    const clearedCookie = logout.headers.getSetCookie()[0] ?? '';
    expect(clearedCookie).toContain('__Host-bible_mcp=;');
    expect(clearedCookie).toContain('Secure');
  });
});

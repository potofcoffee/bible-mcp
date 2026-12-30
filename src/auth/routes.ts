// SPDX-License-Identifier: GPL-3.0-or-later
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
  WebAuthnCredential,
} from '@simplewebauthn/server';
import type Provider from 'oidc-provider';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { SqliteOidcAdapter, revokeOAuthGrantArtifacts } from './adapter.js';
import { hashToken, validateInvitation } from './invitations.js';
import { validateAuthorizationRequest } from './oauth.js';
import type { OAuthConfiguration } from './oauth.js';
import {
  AUTH_CSS,
  AUTH_SCRIPT,
  escapeHtml,
  renderAuthPage,
  renderInviteInvalidPage,
  renderInvitePage,
  renderLoginPage,
} from './ui.js';

const MAX_BODY_BYTES = 256 * 1024;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const COOKIE_NAME_PRODUCTION = '__Host-bible_mcp';
const COOKIE_NAME_DEVELOPMENT = 'bible_mcp_session';
const CHALLENGE_ID_PATTERN = /^[A-Za-z0-9_-]{32,100}$/u;
const TRANSPORTS = ['usb', 'nfc', 'ble', 'cable', 'hybrid', 'internal', 'smart-card'] as const;

const registrationInput = z
  .object({
    token: z.string().min(1).max(200),
    displayName: z.string().trim().min(1).max(100),
  })
  .strict();
const verificationInput = registrationInput
  .extend({
    challengeId: z.string().regex(CHALLENGE_ID_PATTERN),
    response: z.record(z.string(), z.unknown()),
  })
  .strict();
const loginInput = z
  .object({
    challengeId: z.string().regex(CHALLENGE_ID_PATTERN),
    response: z.record(z.string(), z.unknown()),
  })
  .strict();
const credentialVerificationInput = z
  .object({
    challengeId: z.string().regex(CHALLENGE_ID_PATTERN),
    response: z.record(z.string(), z.unknown()),
  })
  .strict();
const credentialRevocationInput = z.object({ credentialId: z.string().min(1).max(1024) }).strict();
const authorizationRevocationInput = z.object({ grantId: z.string().min(1).max(200) }).strict();
const dcrInputSchema = z.object({
  redirect_uris: z.array(z.string().min(1).max(2048)).min(1).max(10),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  application_type: z.string().optional(),
  scope: z.string().max(1000).optional(),
  client_name: z.string().min(1).max(200).optional(),
});
const groupsSchema = z.array(z.string());
const transportsSchema = z.array(z.enum(TRANSPORTS));

export interface UserSession {
  readonly id: string;
  readonly displayName: string;
  readonly isAdmin: boolean;
  readonly groups: readonly string[];
}

export interface AuthRouteOptions {
  readonly database: Database.Database;
  readonly provider: Provider;
  readonly oauthConfig: OAuthConfiguration;
  readonly appSecret: string;
  readonly production: boolean;
  readonly reportError: (error: Error) => void;
}

export type AuthRouteHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) => Promise<boolean>;

interface ChallengeInput {
  readonly purpose: string;
  readonly challenge: string;
  readonly userId?: string;
  readonly invitationHash?: string;
  readonly displayName?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizedOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function isSameOrigin(request: IncomingMessage, expectedOrigin: string): boolean {
  const expected = normalizedOrigin(expectedOrigin);
  if (expected === undefined) return false;
  const origin = request.headers.origin;
  if (origin !== undefined) {
    if (origin.trim().toLowerCase() === 'null') return true;
    return normalizedOrigin(origin) === expected;
  }
  const referer = request.headers.referer;
  if (referer !== undefined) return normalizedOrigin(referer) === expected;
  const site = request.headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin';
  // No browser origin metadata was supplied (for example a same-origin form POST
  // after a strict Referrer-Policy). CSRF tokens, SameSite cookies and bearer
  // tokens still authenticate and protect the request.
  return true;
}

function originDiagnostic(request: IncomingMessage): string {
  const origin = request.headers.origin;
  const referer = request.headers.referer;
  return `origin=${origin === undefined ? 'absent' : JSON.stringify(origin.slice(0, 200))} refererOrigin=${
    referer === undefined
      ? 'absent'
      : JSON.stringify((normalizedOrigin(referer) ?? 'invalid').slice(0, 200))
  } secFetchSite=${JSON.stringify(request.headers['sec-fetch-site'] ?? null)}`;
}

function createInteractionCsrfToken(uid: string, userId: string, secret: string): string {
  return createHmac('sha256', secret).update(`${uid}:${userId}`).digest('base64url');
}

function verifyInteractionCsrfToken(
  token: string,
  uid: string,
  userId: string,
  secret: string,
): boolean {
  const actual = Buffer.from(token);
  const expected = Buffer.from(createInteractionCsrfToken(uid, userId, secret));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  if (response.headersSent) return;
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function sendText(
  response: ServerResponse,
  statusCode: number,
  body: string,
  contentType = 'text/plain; charset=utf-8',
  headers: Readonly<Record<string, string>> = {},
): void {
  if (response.headersSent) return;
  response.writeHead(statusCode, {
    'content-type': contentType,
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(body);
}

function htmlHeaders(): Record<string, string> {
  return {
    'content-security-policy':
      "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
}

function sendHtml(response: ServerResponse, statusCode: number, html: string): void {
  sendText(response, statusCode, html, 'text/html; charset=utf-8', htmlHeaders());
}

function redirect(response: ServerResponse, location: string, statusCode = 302): void {
  if (response.headersSent) return;
  response.writeHead(statusCode, {
    location,
    'cache-control': 'no-store',
    'content-length': '0',
  });
  response.end();
}

function methodNotAllowed(response: ServerResponse, allow: string): true {
  sendJson(response, 405, { error: 'method_not_allowed' }, { allow });
  return true;
}

async function readBody(
  request: IncomingMessage,
): Promise<
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly status: 400 | 413 }
> {
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  for await (const chunk of request) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
    bytesRead += bytes.byteLength;
    if (bytesRead > MAX_BODY_BYTES) {
      request.resume();
      return { ok: false, status: 413 };
    }
    chunks.push(bytes);
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

async function readJson(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
  const contentType = request.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    request.resume();
    sendJson(response, 415, { error: 'Expected application/json.' });
    return { ok: false };
  }
  const body = await readBody(request);
  if (!body.ok) {
    sendJson(response, body.status, { error: 'Request body could not be read.' });
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(body.text) as unknown };
  } catch {
    sendJson(response, 400, { error: 'Invalid JSON.' });
    return { ok: false };
  }
}

async function readForm(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<URLSearchParams | undefined> {
  const contentType = request.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    request.resume();
    sendText(response, 415, 'Expected application/x-www-form-urlencoded.');
    return undefined;
  }
  const body = await readBody(request);
  if (!body.ok) {
    sendText(response, body.status, 'Request body could not be read.');
    return undefined;
  }
  return new URLSearchParams(body.text);
}

function cookieName(production: boolean): string {
  return production ? COOKIE_NAME_PRODUCTION : COOKIE_NAME_DEVELOPMENT;
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (header === undefined) return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const raw = part.slice(separator + 1).trim();
    if (name.length === 0) continue;
    try {
      cookies.set(name, decodeURIComponent(raw));
    } catch {
      cookies.set(name, raw);
    }
  }
  return cookies;
}

function setSessionCookie(response: ServerResponse, token: string, production: boolean): void {
  response.setHeader(
    'set-cookie',
    `${cookieName(production)}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${(SESSION_TTL_MS / 1000).toString()}${production ? '; Secure' : ''}`,
  );
}

function clearSessionCookie(response: ServerResponse, production: boolean): void {
  response.setHeader(
    'set-cookie',
    `${cookieName(production)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${production ? '; Secure' : ''}`,
  );
}

function createSession(database: Database.Database, userId: string): string {
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  database
    .prepare('INSERT INTO sessions(id_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(
      hashToken(token),
      userId,
      new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      now.toISOString(),
    );
  return token;
}

function insertChallenge(database: Database.Database, input: ChallengeInput): string {
  const challengeId = randomBytes(32).toString('base64url');
  database
    .prepare(
      `INSERT INTO webauthn_challenges
        (id_hash, purpose, challenge, user_id, invitation_hash, display_name, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hashToken(challengeId),
      input.purpose,
      input.challenge,
      input.userId ?? null,
      input.invitationHash ?? null,
      input.displayName ?? null,
      new Date(Date.now() + CHALLENGE_TTL_MS).toISOString(),
    );
  return challengeId;
}

function findUserSession(
  database: Database.Database,
  request: IncomingMessage,
  production: boolean,
): UserSession | undefined {
  const token = parseCookies(request.headers.cookie).get(cookieName(production));
  if (token === undefined || !/^[A-Za-z0-9_-]{40,60}$/u.test(token)) return undefined;
  const row = database
    .prepare(
      `SELECT users.id, users.display_name, users.is_admin, users.groups_json
       FROM sessions JOIN users ON users.id = sessions.user_id
       WHERE sessions.id_hash=? AND sessions.expires_at>? AND users.revoked_at IS NULL`,
    )
    .get(hashToken(token), nowIso()) as
    { id: string; display_name: string; is_admin: number; groups_json: string } | undefined;
  if (row === undefined) return undefined;
  let parsedGroups: unknown;
  try {
    parsedGroups = JSON.parse(row.groups_json);
  } catch {
    return undefined;
  }
  const groups = groupsSchema.safeParse(parsedGroups);
  if (!groups.success) return undefined;
  return {
    id: row.id,
    displayName: row.display_name,
    isAdmin: row.is_admin === 1,
    groups: groups.data,
  };
}

function parseStoredTransports(value: string): AuthenticatorTransportFuture[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  const result = transportsSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

function requestedResourceScopes(
  config: OAuthConfiguration,
  params: Record<string, unknown>,
  promptDetails: Record<string, unknown>,
): string[] {
  const rawScope = params['scope'];
  const fromParams =
    typeof rawScope === 'string'
      ? rawScope.split(/\s+/u).filter((scope) => scope === config.requiredScope)
      : [];
  const missing = promptDetails['missingResourceScopes'];
  const fromMissing =
    typeof missing === 'object' && missing !== null && !Array.isArray(missing)
      ? Object.values(missing).flatMap((value) =>
          Array.isArray(value)
            ? value.filter(
                (scope): scope is string =>
                  typeof scope === 'string' && scope === config.requiredScope,
              )
            : [],
        )
      : [];
  return [...new Set([...fromParams, ...fromMissing])];
}

function clientNameForConsent(
  params: Record<string, unknown>,
  provider: Provider,
): Promise<string> {
  const rawClientId = params['client_id'];
  const clientId = typeof rawClientId === 'string' ? rawClientId : '';
  if (clientId.length === 0) return Promise.resolve('Unknown client');
  return provider.Client.find(clientId).then(
    (client) =>
      typeof client?.clientName === 'string' && client.clientName.length > 0
        ? client.clientName
        : clientId,
    () => clientId,
  );
}

function scopeSummary(scopes: readonly string[]): string {
  return scopes.length > 0
    ? `requested access to the Bible text and edition metadata allowed for your account (${scopes.join(', ')}).`
    : 'requested access to this MCP server.';
}

function renderAccountPage(
  user: UserSession,
  credentials: readonly {
    readonly id: string;
    readonly created_at: string;
    readonly device_type: string;
    readonly backed_up: number;
  }[],
  authorizations: readonly {
    readonly id: string;
    readonly client_id: string;
    readonly scopes: string;
    readonly resource: string;
    readonly created_at: string;
  }[],
): string {
  const credentialList =
    credentials.length === 0
      ? '<p>No active passkeys.</p>'
      : `<ul class="list">${credentials
          .map(
            (credential) =>
              `<li class="list-item"><code>${escapeHtml(credential.id.slice(0, 16))}…</code> · ${escapeHtml(credential.created_at)} · ${escapeHtml(credential.device_type)}${credential.backed_up === 1 ? ' · backed up' : ''}${credentials.length > 1 ? ` <button class="danger" type="button" data-revoke-credential="${escapeHtml(credential.id)}">Revoke</button>` : ''}</li>`,
          )
          .join('')}</ul>`;
  const authorizationList =
    authorizations.length === 0
      ? '<p>No active MCP authorizations.</p>'
      : `<ul class="list">${authorizations
          .map(
            (authorization) =>
              `<li class="list-item"><strong>${escapeHtml(authorization.client_id)}</strong><br>Scopes: <code>${escapeHtml(authorization.scopes)}</code> · Resource: <code>${escapeHtml(authorization.resource)}</code> · Granted: ${escapeHtml(authorization.created_at)}<br><button class="danger" type="button" data-revoke-authorization="${escapeHtml(authorization.id)}">Revoke authorization</button></li>`,
          )
          .join('')}</ul>`;
  return renderAuthPage(
    'Account',
    `<h1>Account</h1>
<p>Signed in as <strong>${escapeHtml(user.displayName)}</strong>${user.isAdmin ? ' (administrator)' : ''}.</p>
<p>Account ID: <code>${escapeHtml(user.id)}</code></p>
<p>Groups: ${user.groups.length === 0 ? 'none' : user.groups.map((group) => `<code>${escapeHtml(group)}</code>`).join(', ')}</p>
<section><h2>Passkeys</h2><p>You can register multiple passkeys. At least one active passkey must remain.</p>${credentialList}<button type="button" data-add-passkey>Add passkey</button></section>
<section><h2>MCP authorizations</h2><p>Revoking an authorization immediately invalidates its tokens.</p>${authorizationList}</section>
<section><button class="secondary" type="button" data-logout>Sign out</button></section>`,
  );
}

function renderAccount(
  options: AuthRouteOptions,
  user: UserSession,
  response: ServerResponse,
): void {
  const credentials = options.database
    .prepare(
      `SELECT id, created_at, device_type, backed_up FROM credentials
       WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at`,
    )
    .all(user.id) as Array<{
    id: string;
    created_at: string;
    device_type: string;
    backed_up: number;
  }>;
  const authorizations = options.database
    .prepare(
      `SELECT id, client_id, scopes, resource, created_at FROM oauth_grants
       WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC`,
    )
    .all(user.id) as Array<{
    id: string;
    client_id: string;
    scopes: string;
    resource: string;
    created_at: string;
  }>;
  sendHtml(response, 200, renderAccountPage(user, credentials, authorizations));
}

function oauthProviderCallback(provider: Provider) {
  return provider.callback();
}

function isConsentMissingResourcesValid(
  value: unknown,
  selectedResource: string,
  allowedScopes: readonly string[],
): value is Record<string, readonly unknown[]> {
  if (value === undefined) return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([resource, scopes]) =>
      resource === selectedResource &&
      Array.isArray(scopes) &&
      scopes.every((scope) => typeof scope === 'string' && allowedScopes.includes(scope)),
  );
}

function handleAuthApi(
  options: AuthRouteOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<boolean> | undefined {
  const { database, oauthConfig, production } = options;
  const method = request.method ?? 'GET';
  const pathname = url.pathname;
  const requireSameOrigin = (): boolean => {
    if (isSameOrigin(request, oauthConfig.publicBaseUrl)) return true;
    options.reportError(
      new Error(`Rejected cross-origin request to ${pathname}: ${originDiagnostic(request)}`),
    );
    sendJson(response, 403, { error: 'Origin not allowed.' });
    return false;
  };

  if (pathname === '/auth.js') {
    if (method !== 'GET') return Promise.resolve(methodNotAllowed(response, 'GET'));
    sendText(response, 200, AUTH_SCRIPT, 'text/javascript; charset=utf-8', {
      'cache-control': 'public, max-age=300',
    });
    return Promise.resolve(true);
  }
  if (pathname === '/auth.css') {
    if (method !== 'GET') return Promise.resolve(methodNotAllowed(response, 'GET'));
    sendText(response, 200, AUTH_CSS, 'text/css; charset=utf-8', {
      'cache-control': 'public, max-age=300',
    });
    return Promise.resolve(true);
  }
  if (pathname === '/login') {
    if (method !== 'GET') return Promise.resolve(methodNotAllowed(response, 'GET'));
    sendHtml(response, 200, renderLoginPage());
    return Promise.resolve(true);
  }
  if (pathname === '/invite') {
    if (method !== 'GET') return Promise.resolve(methodNotAllowed(response, 'GET'));
    const token = url.searchParams.get('token') ?? '';
    const invitation = validateInvitation(database, token);
    if (invitation === undefined) {
      sendHtml(response, 410, renderInviteInvalidPage());
      return Promise.resolve(true);
    }
    sendHtml(response, 200, renderInvitePage(token));
    return Promise.resolve(true);
  }
  if (pathname === '/account') {
    if (method !== 'GET') return Promise.resolve(methodNotAllowed(response, 'GET'));
    const user = findUserSession(database, request, production);
    if (user === undefined) {
      redirect(response, '/login?returnTo=%2Faccount');
      return Promise.resolve(true);
    }
    renderAccount(options, user, response);
    return Promise.resolve(true);
  }

  if (pathname === '/api/auth/register/options') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const input = registrationInput.safeParse(body.value);
      if (!input.success) {
        sendJson(response, 400, { error: 'Invalid registration data.' });
        return true;
      }
      const invitation = validateInvitation(database, input.data.token);
      if (invitation === undefined) {
        sendJson(response, 410, { error: 'Invitation is invalid or expired.' });
        return true;
      }
      const optionsForCeremony = await generateRegistrationOptions({
        rpName: 'Bible MCP',
        rpID: new URL(oauthConfig.publicBaseUrl).hostname,
        userName: input.data.displayName,
        userDisplayName: input.data.displayName,
        userID: randomBytes(32),
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      const challengeId = insertChallenge(database, {
        purpose: 'registration',
        challenge: optionsForCeremony.challenge,
        invitationHash: invitation.tokenHash,
        displayName: input.data.displayName,
      });
      sendJson(response, 200, { challengeId, options: optionsForCeremony });
      return true;
    })();
  }

  if (pathname === '/api/auth/register/verify') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const input = verificationInput.safeParse(body.value);
      if (!input.success) {
        sendJson(response, 400, { error: 'Invalid registration data.' });
        return true;
      }
      const challenge = database
        .prepare(
          `SELECT challenge, invitation_hash, display_name FROM webauthn_challenges
           WHERE id_hash=? AND purpose='registration' AND expires_at>?`,
        )
        .get(hashToken(input.data.challengeId), nowIso()) as
        { challenge: string; invitation_hash: string; display_name: string } | undefined;
      const invitation = validateInvitation(database, input.data.token);
      if (
        challenge === undefined ||
        invitation === undefined ||
        challenge.invitation_hash !== invitation.tokenHash ||
        challenge.display_name !== input.data.displayName
      ) {
        sendJson(response, 410, { error: 'Registration is expired or invalid.' });
        return true;
      }
      try {
        const verified = await verifyRegistrationResponse({
          response: input.data.response as unknown as RegistrationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: oauthConfig.publicBaseUrl,
          expectedRPID: new URL(oauthConfig.publicBaseUrl).hostname,
          requireUserVerification: true,
        });
        if (!verified.verified) {
          sendJson(response, 400, { error: 'Passkey could not be verified.' });
          return true;
        }
        const registrationInfo = verified.registrationInfo;
        const createAccount = database.transaction((): string => {
          const currentInvitation = database
            .prepare('SELECT expires_at, used_at, is_admin FROM invitations WHERE token_hash=?')
            .get(invitation.tokenHash) as
            { expires_at: string; used_at: string | null; is_admin: number } | undefined;
          const currentChallenge = database
            .prepare(
              `SELECT id_hash FROM webauthn_challenges
               WHERE id_hash=? AND purpose='registration' AND expires_at>?`,
            )
            .get(hashToken(input.data.challengeId), nowIso());
          if (
            currentInvitation === undefined ||
            currentInvitation.used_at !== null ||
            currentInvitation.expires_at <= nowIso() ||
            currentChallenge === undefined
          ) {
            throw new Error('Invitation or challenge was already used.');
          }
          const userId = randomBytes(24).toString('base64url');
          const firstUser = database.prepare('SELECT 1 FROM users LIMIT 1').get() === undefined;
          const isAdmin = currentInvitation.is_admin === 1 || firstUser;
          database
            .prepare(
              `INSERT INTO users(id, display_name, groups_json, is_admin, created_at, revoked_at)
               VALUES (?, ?, '[]', ?, ?, NULL)`,
            )
            .run(userId, input.data.displayName, isAdmin ? 1 : 0, nowIso());
          database
            .prepare(
              `INSERT INTO credentials
                (id, user_id, public_key, counter, transports, device_type, backed_up, created_at, revoked_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
            )
            .run(
              registrationInfo.credential.id,
              userId,
              Buffer.from(registrationInfo.credential.publicKey),
              registrationInfo.credential.counter,
              JSON.stringify(registrationInfo.credential.transports ?? []),
              registrationInfo.credentialDeviceType,
              registrationInfo.credentialBackedUp ? 1 : 0,
              nowIso(),
            );
          database
            .prepare('UPDATE invitations SET used_at=? WHERE token_hash=?')
            .run(nowIso(), invitation.tokenHash);
          database
            .prepare('DELETE FROM webauthn_challenges WHERE id_hash=?')
            .run(hashToken(input.data.challengeId));
          return createSession(database, userId);
        });
        const token = createAccount();
        setSessionCookie(response, token, production);
        sendJson(response, 200, { status: 'registered', redirect: '/account' });
      } catch {
        sendJson(response, 400, { error: 'Passkey could not be registered.' });
      }
      return true;
    })();
  }

  if (pathname === '/api/auth/login/options') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const optionsForCeremony = await generateAuthenticationOptions({
        rpID: new URL(oauthConfig.publicBaseUrl).hostname,
        userVerification: 'required',
      });
      const challengeId = insertChallenge(database, {
        purpose: 'authentication',
        challenge: optionsForCeremony.challenge,
      });
      sendJson(response, 200, { challengeId, options: optionsForCeremony });
      return true;
    })();
  }

  if (pathname === '/api/auth/login/verify') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const input = loginInput.safeParse(body.value);
      if (!input.success || typeof input.data.response['id'] !== 'string') {
        sendJson(response, 400, { error: 'Invalid sign-in data.' });
        return true;
      }
      const challenge = database
        .prepare(
          `SELECT challenge FROM webauthn_challenges
           WHERE id_hash=? AND purpose='authentication' AND expires_at>?`,
        )
        .get(hashToken(input.data.challengeId), nowIso()) as { challenge: string } | undefined;
      const credentialId = input.data.response['id'];
      const saved = database
        .prepare(
          `SELECT credentials.id, credentials.user_id, credentials.public_key, credentials.counter, credentials.transports
           FROM credentials JOIN users ON users.id = credentials.user_id
           WHERE credentials.id=? AND credentials.revoked_at IS NULL AND users.revoked_at IS NULL`,
        )
        .get(credentialId) as
        | {
            id: string;
            user_id: string;
            public_key: Buffer;
            counter: number;
            transports: string;
          }
        | undefined;
      if (challenge === undefined || saved === undefined) {
        sendJson(response, 401, { error: 'Sign-in failed.' });
        return true;
      }
      const transports = parseStoredTransports(saved.transports);
      if (transports === undefined) {
        sendJson(response, 401, { error: 'Sign-in failed.' });
        return true;
      }
      try {
        const credential: WebAuthnCredential = {
          id: saved.id,
          publicKey: new Uint8Array(saved.public_key),
          counter: saved.counter,
          transports,
        };
        const verified = await verifyAuthenticationResponse({
          response: input.data.response as unknown as AuthenticationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: oauthConfig.publicBaseUrl,
          expectedRPID: new URL(oauthConfig.publicBaseUrl).hostname,
          credential,
          requireUserVerification: true,
        });
        if (!verified.verified || !verified.authenticationInfo.userVerified) {
          sendJson(response, 401, { error: 'Sign-in failed.' });
          return true;
        }
        const login = database.transaction((): string => {
          const stillValid = database
            .prepare(
              `SELECT 1 FROM webauthn_challenges
               WHERE id_hash=? AND purpose='authentication' AND expires_at>?`,
            )
            .get(hashToken(input.data.challengeId), nowIso());
          if (stillValid === undefined) throw new Error('Challenge was already used.');
          database
            .prepare('UPDATE credentials SET counter=? WHERE id=?')
            .run(verified.authenticationInfo.newCounter, saved.id);
          database
            .prepare('DELETE FROM webauthn_challenges WHERE id_hash=?')
            .run(hashToken(input.data.challengeId));
          return createSession(database, saved.user_id);
        });
        setSessionCookie(response, login(), production);
        sendJson(response, 200, { status: 'authenticated' });
      } catch {
        sendJson(response, 401, { error: 'Sign-in failed.' });
      }
      return true;
    })();
  }

  if (pathname === '/api/auth/logout') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const token = parseCookies(request.headers.cookie).get(cookieName(production));
      if (token !== undefined) {
        database.prepare('DELETE FROM sessions WHERE id_hash=?').run(hashToken(token));
      }
      clearSessionCookie(response, production);
      sendJson(response, 200, { status: 'signed_out' });
      return true;
    })();
  }

  if (pathname === '/api/auth/credentials/options') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const user = findUserSession(database, request, production);
      if (user === undefined) {
        sendJson(response, 401, { error: 'Authentication required.' });
        return true;
      }
      const existing = database
        .prepare('SELECT id, transports FROM credentials WHERE user_id=? AND revoked_at IS NULL')
        .all(user.id) as Array<{ id: string; transports: string }>;
      const excludeCredentials = existing.flatMap((credential) => {
        const transports = parseStoredTransports(credential.transports);
        return transports === undefined ? [] : [{ id: credential.id, transports }];
      });
      const optionsForCeremony = await generateRegistrationOptions({
        rpName: 'Bible MCP',
        rpID: new URL(oauthConfig.publicBaseUrl).hostname,
        userName: user.displayName,
        userDisplayName: user.displayName,
        userID: Buffer.from(user.id),
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials,
      });
      const challengeId = insertChallenge(database, {
        purpose: 'additional-registration',
        challenge: optionsForCeremony.challenge,
        userId: user.id,
        displayName: user.displayName,
      });
      sendJson(response, 200, { challengeId, options: optionsForCeremony });
      return true;
    })();
  }

  if (pathname === '/api/auth/credentials/verify') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const user = findUserSession(database, request, production);
      if (user === undefined) {
        sendJson(response, 401, { error: 'Authentication required.' });
        return true;
      }
      const input = credentialVerificationInput.safeParse(body.value);
      if (!input.success) {
        sendJson(response, 400, { error: 'Invalid passkey data.' });
        return true;
      }
      const challenge = database
        .prepare(
          `SELECT challenge FROM webauthn_challenges
           WHERE id_hash=? AND purpose='additional-registration' AND user_id=? AND expires_at>?`,
        )
        .get(hashToken(input.data.challengeId), user.id, nowIso()) as
        { challenge: string } | undefined;
      if (challenge === undefined) {
        sendJson(response, 410, { error: 'Registration expired.' });
        return true;
      }
      try {
        const verified = await verifyRegistrationResponse({
          response: input.data.response as unknown as RegistrationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: oauthConfig.publicBaseUrl,
          expectedRPID: new URL(oauthConfig.publicBaseUrl).hostname,
          requireUserVerification: true,
        });
        if (!verified.verified) {
          sendJson(response, 400, { error: 'Passkey could not be verified.' });
          return true;
        }
        const registrationInfo = verified.registrationInfo;
        const save = database.transaction(() => {
          const valid = database
            .prepare(
              `SELECT 1 FROM webauthn_challenges
               WHERE id_hash=? AND purpose='additional-registration' AND user_id=? AND expires_at>?`,
            )
            .get(hashToken(input.data.challengeId), user.id, nowIso());
          if (valid === undefined) throw new Error('Challenge was already used.');
          database
            .prepare(
              `INSERT INTO credentials
                (id, user_id, public_key, counter, transports, device_type, backed_up, created_at, revoked_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
            )
            .run(
              registrationInfo.credential.id,
              user.id,
              Buffer.from(registrationInfo.credential.publicKey),
              registrationInfo.credential.counter,
              JSON.stringify(registrationInfo.credential.transports ?? []),
              registrationInfo.credentialDeviceType,
              registrationInfo.credentialBackedUp ? 1 : 0,
              nowIso(),
            );
          database
            .prepare('DELETE FROM webauthn_challenges WHERE id_hash=?')
            .run(hashToken(input.data.challengeId));
        });
        save();
        sendJson(response, 200, { status: 'passkey_added' });
      } catch {
        sendJson(response, 400, { error: 'Passkey could not be added.' });
      }
      return true;
    })();
  }

  if (pathname === '/api/auth/credentials/revoke') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const user = findUserSession(database, request, production);
      if (user === undefined) {
        sendJson(response, 401, { error: 'Authentication required.' });
        return true;
      }
      const input = credentialRevocationInput.safeParse(body.value);
      if (!input.success) {
        sendJson(response, 400, { error: 'Invalid passkey data.' });
        return true;
      }
      const result = database.transaction((): 'revoked' | 'last' | 'not_found' => {
        const active = database
          .prepare(
            'SELECT count(*) AS count FROM credentials WHERE user_id=? AND revoked_at IS NULL',
          )
          .get(user.id) as { count: number };
        if (active.count <= 1) return 'last';
        const updated = database
          .prepare(
            'UPDATE credentials SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL',
          )
          .run(nowIso(), input.data.credentialId, user.id);
        return updated.changes === 1 ? 'revoked' : 'not_found';
      })();
      if (result === 'last') {
        sendJson(response, 409, { error: 'At least one active passkey must remain.' });
        return true;
      }
      if (result === 'not_found') {
        sendJson(response, 404, { error: 'Passkey not found.' });
        return true;
      }
      sendJson(response, 200, { status: 'passkey_revoked' });
      return true;
    })();
  }

  if (pathname === '/api/auth/authorizations/revoke') {
    if (method !== 'POST') return Promise.resolve(methodNotAllowed(response, 'POST'));
    return (async () => {
      if (!requireSameOrigin()) return true;
      const body = await readJson(request, response);
      if (!body.ok) return true;
      const user = findUserSession(database, request, production);
      if (user === undefined) {
        sendJson(response, 401, { error: 'Authentication required.' });
        return true;
      }
      const input = authorizationRevocationInput.safeParse(body.value);
      if (!input.success) {
        sendJson(response, 400, { error: 'Invalid authorization.' });
        return true;
      }
      const revoked = database.transaction(() => {
        const updated = database
          .prepare(
            'UPDATE oauth_grants SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL',
          )
          .run(nowIso(), input.data.grantId, user.id);
        if (updated.changes === 1) revokeOAuthGrantArtifacts(database, input.data.grantId);
        return updated.changes;
      })();
      if (revoked !== 1) {
        sendJson(response, 404, { error: 'Authorization not found.' });
        return true;
      }
      sendJson(response, 200, { status: 'authorization_revoked' });
      return true;
    })();
  }

  return undefined;
}

async function handleInteraction(
  options: AuthRouteOptions,
  request: IncomingMessage,
  response: ServerResponse,
  uid: string,
): Promise<boolean> {
  const { database, oauthConfig, provider, appSecret, production } = options;
  const method = request.method ?? 'GET';
  if (method !== 'GET' && method !== 'POST') {
    methodNotAllowed(response, 'GET, POST');
    return true;
  }
  const user = findUserSession(database, request, production);
  if (user === undefined) {
    if (method === 'GET') {
      redirect(response, `/login?returnTo=${encodeURIComponent(`/oauth/interaction/${uid}`)}`);
    } else {
      sendJson(response, 401, { error: 'Authentication required.' });
    }
    return true;
  }
  let details;
  try {
    details = await provider.interactionDetails(request, response);
  } catch {
    sendText(response, 400, 'Invalid authorization request.');
    return true;
  }
  if (details.uid !== uid) {
    sendText(response, 400, 'Invalid authorization request.');
    return true;
  }
  if (method === 'GET') {
    if (details.prompt.name === 'login') {
      await provider.interactionFinished(
        request,
        response,
        {
          login: {
            accountId: user.id,
            remember: true,
            ts: Math.floor(Date.now() / 1000),
            amr: ['passkey'],
            acr: 'urn:bible-mcp:passkey',
          },
        },
        { mergeWithLastSubmission: false },
      );
      return true;
    }
    if (details.prompt.name !== 'consent') {
      sendText(response, 400, 'Unsupported authorization interaction.');
      return true;
    }
    const clientName = await clientNameForConsent(details.params, provider);
    const scopes = requestedResourceScopes(oauthConfig, details.params, details.prompt.details);
    const csrfToken = createInteractionCsrfToken(uid, user.id, appSecret);
    const scopeList =
      scopes.length > 0
        ? `<p>Requested scopes: ${scopes.map((scope) => `<code>${escapeHtml(scope)}</code>`).join(' ')}</p>`
        : '';
    sendHtml(
      response,
      200,
      renderAuthPage(
        'Authorize access',
        `<h1>Authorize access</h1>
<p>The application <strong>${escapeHtml(clientName)}</strong> ${escapeHtml(scopeSummary(scopes))}</p>
${scopeList}
<form method="post">
<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
<button type="submit" name="decision" value="approve">Approve</button>
<button class="secondary" type="submit" name="decision" value="deny">Deny</button>
</form>`,
      ),
    );
    return true;
  }

  const form = await readForm(request, response);
  if (form === undefined) return true;
  const csrfToken = form.get('csrf') ?? '';
  if (!verifyInteractionCsrfToken(csrfToken, uid, user.id, appSecret)) {
    sendText(response, 403, 'Invalid CSRF token.');
    return true;
  }
  if (!isSameOrigin(request, oauthConfig.publicBaseUrl)) {
    options.reportError(
      new Error(
        `Accepted consent with valid CSRF despite origin metadata: ${originDiagnostic(request)}`,
      ),
    );
  }
  const decision = form.get('decision');
  if (decision !== 'approve' && decision !== 'deny') {
    sendText(response, 400, 'Invalid authorization decision.');
    return true;
  }
  if (decision === 'deny') {
    await provider.interactionFinished(
      request,
      response,
      { error: 'access_denied', error_description: 'Access was denied.' },
      { mergeWithLastSubmission: false },
    );
    return true;
  }
  const rawClientId = details.params['client_id'];
  const clientId = typeof rawClientId === 'string' ? rawClientId : '';
  if (clientId.length === 0) {
    sendText(response, 400, 'Invalid OAuth client.');
    return true;
  }
  const rawResource = details.params['resource'];
  const resources =
    rawResource === undefined
      ? []
      : typeof rawResource === 'string'
        ? [rawResource]
        : Array.isArray(rawResource) && rawResource.every((value) => typeof value === 'string')
          ? rawResource
          : [''];
  const rawScope = details.params['scope'];
  if (
    validateAuthorizationRequest(
      oauthConfig,
      resources,
      typeof rawScope === 'string' ? rawScope : null,
    ) !== null
  ) {
    sendText(response, 400, 'Resource or scope does not match this OAuth authorization.');
    return true;
  }
  const selectedResource = resources[0] ?? oauthConfig.resource;
  if (selectedResource !== oauthConfig.resource) {
    sendText(response, 400, 'Invalid MCP resource.');
    return true;
  }
  const promptDetails = details.prompt.details;
  const missingOidcScopes = Array.isArray(promptDetails['missingOIDCScope'])
    ? promptDetails['missingOIDCScope'].filter(
        (scope): scope is string => typeof scope === 'string',
      )
    : [];
  const missingOidcClaims = Array.isArray(promptDetails['missingOIDCClaims'])
    ? promptDetails['missingOIDCClaims'].filter(
        (claim): claim is string => typeof claim === 'string',
      )
    : [];
  const missingResources = promptDetails['missingResourceScopes'];
  if (
    !isConsentMissingResourcesValid(missingResources, selectedResource, [oauthConfig.requiredScope])
  ) {
    sendText(response, 400, 'Invalid OAuth consent scope.');
    return true;
  }
  const requestedScopes = requestedResourceScopes(oauthConfig, details.params, promptDetails);
  const grant = details.grantId
    ? await provider.Grant.find(details.grantId)
    : new provider.Grant({ accountId: user.id, clientId });
  if (grant === undefined) {
    sendText(response, 400, 'OAuth authorization could not be loaded.');
    return true;
  }
  if (missingOidcScopes.length > 0) grant.addOIDCScope(missingOidcScopes.join(' '));
  if (missingOidcClaims.length > 0) grant.addOIDCClaims(missingOidcClaims);
  if (requestedScopes.length > 0) {
    grant.addResourceScope(selectedResource, requestedScopes.join(' '));
  }
  const grantId = await grant.save();
  const existing = database
    .prepare('SELECT scopes FROM oauth_grants WHERE id=? AND user_id=?')
    .get(grantId, user.id) as { scopes: string } | undefined;
  const persistedScopes = [
    ...new Set([
      ...(existing?.scopes.split(/\s+/u) ?? []),
      ...missingOidcScopes,
      ...requestedScopes,
    ]),
  ]
    .filter((scope) => scope.length > 0)
    .join(' ');
  database
    .prepare(
      `INSERT INTO oauth_grants(id, user_id, client_id, scopes, resource, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id, client_id=excluded.client_id,
         scopes=excluded.scopes, resource=excluded.resource, revoked_at=NULL`,
    )
    .run(grantId, user.id, clientId, persistedScopes, selectedResource, nowIso());
  await provider.interactionFinished(
    request,
    response,
    { consent: { grantId } },
    { mergeWithLastSubmission: true },
  );
  return true;
}

function isAcceptableRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

async function handleDynamicClientRegistration(
  options: AuthRouteOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  if ((request.method ?? 'GET') !== 'POST') {
    methodNotAllowed(response, 'POST');
    return true;
  }
  const body = await readJson(request, response);
  if (!body.ok) return true;
  const input = dcrInputSchema.safeParse(body.value);
  if (!input.success) {
    sendJson(response, 400, { error: 'invalid_client_metadata' });
    return true;
  }
  const grantTypes = [...new Set(input.data.grant_types ?? ['authorization_code'])];
  const responseTypes = input.data.response_types ?? ['code'];
  const authMethod = input.data.token_endpoint_auth_method ?? 'none';
  const rawApplicationType = input.data.application_type;
  if (
    grantTypes.length === 0 ||
    grantTypes.some((grant) => grant !== 'authorization_code' && grant !== 'refresh_token') ||
    responseTypes.length !== 1 ||
    responseTypes[0] !== 'code' ||
    authMethod !== 'none' ||
    (rawApplicationType !== undefined &&
      rawApplicationType !== 'web' &&
      rawApplicationType !== 'native')
  ) {
    sendJson(response, 400, { error: 'invalid_client_metadata' });
    return true;
  }
  const applicationType: 'web' | 'native' = rawApplicationType ?? 'web';
  if (!input.data.redirect_uris.every(isAcceptableRedirectUri)) {
    sendJson(response, 400, { error: 'invalid_redirect_uri' });
    return true;
  }
  const clientId = randomBytes(32).toString('base64url');
  const metadata = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: input.data.redirect_uris,
    grant_types: grantTypes,
    response_types: ['code'] as const,
    token_endpoint_auth_method: 'none' as const,
    application_type: applicationType,
    ...(input.data.scope === undefined ? {} : { scope: input.data.scope }),
    ...(input.data.client_name === undefined ? {} : { client_name: input.data.client_name }),
  };
  try {
    await options.provider.Client.validate(metadata);
    await new SqliteOidcAdapter(options.database, 'Client').upsert(clientId, metadata);
  } catch {
    sendJson(response, 400, { error: 'invalid_client_metadata' });
    options.reportError(new Error('OAuth client registration rejected.'));
    return true;
  }
  sendJson(response, 201, metadata);
  return true;
}

/** Creates the built-in OAuth authorization server and passkey UI request handler. */
export function createAuthRouteHandler(options: AuthRouteOptions): AuthRouteHandler {
  const providerCallback = oauthProviderCallback(options.provider);
  return async (request, response, url) => {
    const method = request.method ?? 'GET';
    const pathname = url.pathname;
    const interactionMatch = /^\/oauth\/interaction\/([^/]+)$/u.exec(pathname);
    if (interactionMatch !== null) {
      const rawUid = interactionMatch[1];
      if (rawUid === undefined) return true;
      let uid: string;
      try {
        uid = decodeURIComponent(rawUid);
      } catch {
        sendText(response, 400, 'Invalid authorization request.');
        return true;
      }
      return handleInteraction(options, request, response, uid);
    }
    if (pathname === '/oauth/register') {
      return handleDynamicClientRegistration(options, request, response);
    }
    const apiHandled = handleAuthApi(options, request, response, url);
    if (apiHandled !== undefined) return apiHandled;
    if (pathname === '/oauth/authorize') {
      const error = validateAuthorizationRequest(
        options.oauthConfig,
        url.searchParams.getAll('resource'),
        url.searchParams.get('scope'),
      );
      if (error !== null) {
        sendJson(response, 400, { error });
        return true;
      }
    }
    if (pathname.startsWith('/oauth/')) {
      if (method === 'OPTIONS' || method === 'GET' || method === 'POST' || method === 'DELETE') {
        await providerCallback(request, response);
      } else {
        methodNotAllowed(response, 'GET, POST, DELETE, OPTIONS');
      }
      return true;
    }
    return false;
  };
}

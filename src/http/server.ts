// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getAuthorizationServerMetadata, getProtectedResourceMetadata } from '../auth/oauth.js';
import type { OAuthConfiguration, OAuthPrincipal } from '../auth/oauth.js';
import type { AuthRouteHandler } from '../auth/routes.js';
import type { SermonArchiveReader } from '../archive/reader.js';
import type { EditionEntitlement } from '../domain/rights.js';
import type { VersificationMapping } from '../domain/versification.js';
import type { QuotationUsageTracker } from '../domain/quota.js';
import { createBibleMcpServer } from '../mcp/server.js';
import type { BibleRepository } from '../storage/sqlite.js';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SESSIONS = 256;
const SESSION_IDLE_MS = 30 * 60 * 1000;

export interface BibleHttpOAuthOptions {
  readonly config: OAuthConfiguration;
  readonly verifyAccessToken: (token: string) => Promise<OAuthPrincipal | undefined>;
}

export interface BibleHttpServerOptions {
  readonly repository: BibleRepository;
  readonly entitlements?: readonly EditionEntitlement[];
  readonly versificationMappings?: readonly VersificationMapping[];
  readonly usageTracker?: QuotationUsageTracker;
  readonly sermonArchiveReader?: SermonArchiveReader;
  readonly oauth?: BibleHttpOAuthOptions;
  readonly authHandler?: AuthRouteHandler;
  readonly allowedOrigins?: readonly string[];
  readonly reportError?: (error: Error) => void;
  readonly sessionLimit?: number;
  readonly sessionIdleMs?: number;
}

interface McpSession {
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
  readonly subjectId: string;
  readonly groups: readonly string[];
  readonly scopes: readonly string[];
  lastUsedAt: number;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function allowedRequestOrigin(
  request: IncomingMessage,
  allowedOrigins: ReadonlySet<string>,
): { readonly ok: true; readonly origin: string | undefined } | { readonly ok: false } {
  const header = request.headers.origin;
  if (header === undefined) return { ok: true, origin: undefined };
  let origin: string;
  try {
    origin = new URL(header).origin;
  } catch {
    return { ok: false };
  }
  if (origin !== header || !allowedOrigins.has(origin)) return { ok: false };
  return { ok: true, origin };
}

function corsHeaders(origin: string | undefined): Record<string, string> {
  if (origin === undefined) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers':
      'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
    'access-control-expose-headers': 'Mcp-Session-Id, WWW-Authenticate',
    vary: 'Origin',
  };
}

function sendUnauthorized(
  response: ServerResponse,
  metadataUrl: string,
  scope: string,
  invalid: boolean,
): void {
  const challenge = invalid
    ? `Bearer error="invalid_token", resource_metadata="${metadataUrl}", scope="${scope}"`
    : `Bearer resource_metadata="${metadataUrl}", scope="${scope}"`;
  sendJson(
    response,
    401,
    { error: invalid ? 'invalid_token' : 'unauthorized' },
    { 'www-authenticate': challenge },
  );
}

function sendInsufficientScope(response: ServerResponse, metadataUrl: string, scope: string): void {
  sendJson(
    response,
    403,
    { error: 'insufficient_scope' },
    {
      'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${metadataUrl}"`,
    },
  );
}

function bearerToken(
  request: IncomingMessage,
):
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly present: boolean } {
  const authorization = request.headers.authorization;
  if (authorization === undefined) return { ok: false, present: false };
  const match = /^Bearer ([^\s]+)$/iu.exec(authorization);
  const token = match?.[1];
  return token === undefined ? { ok: false, present: true } : { ok: true, token };
}

async function readJsonBody(
  request: IncomingMessage,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: 400 | 413 | 415 }
> {
  const contentType = request.headers['content-type'];
  if (contentType === undefined || !contentType.toLowerCase().startsWith('application/json')) {
    request.resume();
    return { ok: false, status: 415 };
  }

  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  for await (const chunk of request) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    bytesRead += bytes.byteLength;
    if (bytesRead > MAX_BODY_BYTES) {
      request.resume();
      return { ok: false, status: 413 };
    }
    chunks.push(bytes);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
  } catch {
    return { ok: false, status: 400 };
  }
}

function samePrincipal(session: McpSession, principal: OAuthPrincipal): boolean {
  const currentGroups = [...principal.groups].sort();
  const currentScopes = [...principal.scopes].sort();
  return (
    session.subjectId === principal.id &&
    session.groups.length === currentGroups.length &&
    session.groups.every((group, index) => group === currentGroups[index]) &&
    session.scopes.length === currentScopes.length &&
    session.scopes.every((scope, index) => scope === currentScopes[index])
  );
}

function sessionId(request: IncomingMessage): string | undefined {
  const value = request.headers['mcp-session-id'];
  return typeof value === 'string' ? value : undefined;
}

function isInitializeRequest(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('method' in value)) return false;
  return value.method === 'initialize';
}

export function createBibleHttpServer(options: BibleHttpServerOptions): Server {
  const sessions = new Map<string, McpSession>();
  const entitlements = options.entitlements ?? [];
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  if (options.oauth !== undefined) allowedOrigins.add(options.oauth.config.publicBaseUrl);
  const reportError = options.reportError ?? (() => undefined);
  const sessionLimit = options.sessionLimit ?? MAX_SESSIONS;
  const sessionIdleMs = options.sessionIdleMs ?? SESSION_IDLE_MS;

  const closeSession = (id: string, session: McpSession): void => {
    sessions.delete(id);
    void session.server.close().catch((error: unknown) => {
      reportError(error instanceof Error ? error : new Error('MCP session shutdown failed.'));
    });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestUrl = new URL(request.url ?? '/', 'http://localhost');
    const oauth = options.oauth;
    const mcpPath = '/mcp';

    if (requestUrl.pathname === '/health') {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      sendJson(response, 200, { status: 'ok' });
      return;
    }

    if (
      oauth !== undefined &&
      (requestUrl.pathname === '/.well-known/oauth-protected-resource/mcp' ||
        requestUrl.pathname === '/.well-known/oauth-authorization-server' ||
        requestUrl.pathname === '/.well-known/openid-configuration')
    ) {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const requestOrigin = allowedRequestOrigin(request, allowedOrigins);
      if (!requestOrigin.ok) {
        sendJson(response, 403, { error: 'origin_not_allowed' });
        return;
      }
      const metadata =
        requestUrl.pathname === '/.well-known/oauth-protected-resource/mcp'
          ? getProtectedResourceMetadata(oauth.config)
          : getAuthorizationServerMetadata(oauth.config);
      sendJson(response, 200, metadata, {
        'cache-control': 'public, max-age=300',
        ...corsHeaders(requestOrigin.origin),
      });
      return;
    }

    if (options.authHandler !== undefined) {
      const handled = await options.authHandler(request, response, requestUrl);
      if (handled) return;
    }

    if (requestUrl.pathname !== mcpPath) {
      sendJson(response, 404, { error: 'not_found' });
      return;
    }
    if (oauth === undefined) {
      sendJson(response, 503, { error: 'oauth_not_configured' });
      return;
    }
    const requestOrigin = allowedRequestOrigin(request, allowedOrigins);
    if (!requestOrigin.ok) {
      sendJson(response, 403, { error: 'origin_not_allowed' });
      return;
    }
    for (const [name, value] of Object.entries(corsHeaders(requestOrigin.origin))) {
      response.setHeader(name, value);
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, corsHeaders(requestOrigin.origin));
      response.end();
      return;
    }

    const credentials = bearerToken(request);
    if (!credentials.ok) {
      if (credentials.present) {
        sendJson(
          response,
          400,
          { error: 'invalid_request' },
          {
            'www-authenticate': `Bearer error="invalid_request", resource_metadata="${oauth.config.metadataUrl}", scope="${oauth.config.requiredScope}"`,
          },
        );
      } else {
        sendUnauthorized(response, oauth.config.metadataUrl, oauth.config.requiredScope, false);
      }
      return;
    }

    let principal: OAuthPrincipal | undefined;
    try {
      principal = await oauth.verifyAccessToken(credentials.token);
    } catch (error) {
      reportError(error instanceof Error ? error : new Error('OAuth verifier unavailable.'));
      sendJson(response, 503, { error: 'authorization_unavailable' });
      return;
    }
    if (principal === undefined) {
      sendUnauthorized(response, oauth.config.metadataUrl, oauth.config.requiredScope, true);
      return;
    }
    if (!principal.scopes.includes(oauth.config.requiredScope)) {
      sendInsufficientScope(response, oauth.config.metadataUrl, oauth.config.requiredScope);
      return;
    }
    if (request.method !== 'POST' && request.method !== 'GET' && request.method !== 'DELETE') {
      response.writeHead(405, { allow: 'GET, POST, DELETE, OPTIONS' });
      response.end();
      return;
    }

    const incomingSessionId = sessionId(request);
    for (const [id, activeSession] of sessions) {
      if (Date.now() - activeSession.lastUsedAt > sessionIdleMs) {
        closeSession(id, activeSession);
      }
    }
    let session = incomingSessionId === undefined ? undefined : sessions.get(incomingSessionId);
    if (incomingSessionId !== undefined) {
      if (session === undefined || !samePrincipal(session, principal)) {
        sendJson(response, 404, { error: 'session_not_found' });
        return;
      }
      session.lastUsedAt = Date.now();
    } else {
      const body = request.method === 'POST' ? await readJsonBody(request) : undefined;
      if (body !== undefined && !body.ok) {
        sendJson(response, body.status, { error: 'invalid_request_body' });
        return;
      }
      if (body === undefined || !isInitializeRequest(body.value)) {
        sendJson(response, 400, { error: 'session_required' });
        return;
      }
      if (sessions.size >= sessionLimit) {
        sendJson(response, 503, { error: 'session_limit' });
        return;
      }
      const mcpServer = createBibleMcpServer({
        repository: options.repository,
        subject: { id: principal.id, groups: principal.groups },
        entitlements,
        scope: oauth.config.requiredScope,
        ...(options.versificationMappings === undefined
          ? {}
          : { versificationMappings: options.versificationMappings }),
        ...(options.usageTracker === undefined ? {} : { usageTracker: options.usageTracker }),
        ...(options.sermonArchiveReader === undefined
          ? {}
          : { sermonArchiveReader: options.sermonArchiveReader }),
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
      await mcpServer.connect(transport);
      const groups = [...principal.groups].sort();
      const scopes = [...principal.scopes].sort();
      session = {
        server: mcpServer,
        transport,
        subjectId: principal.id,
        groups,
        scopes,
        lastUsedAt: Date.now(),
      };
      const parsedBody = body.value;
      await transport.handleRequest(request, response, parsedBody);
      const allocatedId = transport.sessionId;
      if (allocatedId !== undefined) {
        sessions.set(allocatedId, session);
        const previousOnClose = transport.onclose;
        transport.onclose = () => {
          sessions.delete(allocatedId);
          previousOnClose?.();
        };
      } else if (!response.headersSent) {
        await mcpServer.close();
      }
      return;
    }

    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      if (!body.ok) {
        sendJson(response, body.status, { error: 'invalid_request_body' });
        return;
      }
      await session.transport.handleRequest(request, response, body.value);
      return;
    }
    await session.transport.handleRequest(request, response);
  };

  const server = createServer((request, response) => {
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    void handle(request, response).catch((error: unknown) => {
      reportError(error instanceof Error ? error : new Error('HTTP request failed.'));
      if (!response.headersSent) sendJson(response, 500, { error: 'internal_error' });
      else response.destroy();
    });
  });
  server.on('close', () => {
    for (const [id, session] of sessions) closeSession(id, session);
  });
  return server;
}

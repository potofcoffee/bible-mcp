// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getProtectedResourceMetadata } from '../auth/oauth.js';
import type { OAuthConfiguration, OAuthPrincipal } from '../auth/oauth.js';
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
  readonly reportError?: (error: Error) => void;
  readonly sessionLimit?: number;
  readonly sessionIdleMs?: number;
}

interface McpSession {
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
  readonly subjectId: string;
  readonly groups: readonly string[];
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

function hasAllowedOrigin(request: IncomingMessage, publicOrigin: string): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).origin === publicOrigin;
  } catch {
    return false;
  }
}

function corsHeaders(request: IncomingMessage, publicOrigin: string): Record<string, string> {
  if (request.headers.origin === undefined) return {};
  return {
    'access-control-allow-origin': publicOrigin,
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers':
      'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
    'access-control-expose-headers': 'Mcp-Session-Id, WWW-Authenticate',
    vary: 'Origin',
  };
}

function resourceMetadataUrl(config: OAuthConfiguration): string {
  return config.metadataUrl;
}

function sendUnauthorized(response: ServerResponse, metadataUrl: string, invalid: boolean): void {
  const challenge = invalid
    ? `Bearer error="invalid_token", resource_metadata="${metadataUrl}"`
    : `Bearer resource_metadata="${metadataUrl}"`;
  sendJson(
    response,
    401,
    { error: invalid ? 'invalid_token' : 'unauthorized' },
    { 'www-authenticate': challenge },
  );
}

function sendInsufficientScope(response: ServerResponse, config: OAuthConfiguration): void {
  sendJson(
    response,
    403,
    { error: 'insufficient_scope' },
    {
      'www-authenticate': `Bearer error="insufficient_scope", scope="${config.requiredScope}", resource_metadata="${resourceMetadataUrl(config)}"`,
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
  return (
    session.subjectId === principal.id &&
    session.groups.length === currentGroups.length &&
    session.groups.every((group, index) => group === currentGroups[index])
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
    const mcpPath = oauth === undefined ? '/mcp' : new URL(oauth.config.resource).pathname;
    const metadataPath =
      oauth === undefined
        ? '/.well-known/oauth-protected-resource/mcp'
        : new URL(oauth.config.metadataUrl).pathname;

    if (requestUrl.pathname === '/health') {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      sendJson(response, 200, { status: 'ok' }, { 'cache-control': 'no-store' });
      return;
    }

    if (requestUrl.pathname === metadataPath && oauth !== undefined) {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      if (!hasAllowedOrigin(request, oauth.config.publicBaseUrl)) {
        sendJson(response, 403, { error: 'origin_not_allowed' });
        return;
      }
      sendJson(response, 200, getProtectedResourceMetadata(oauth.config), {
        'cache-control': 'public, max-age=300',
        ...corsHeaders(request, oauth.config.publicBaseUrl),
      });
      return;
    }

    if (requestUrl.pathname !== mcpPath) {
      sendJson(response, 404, { error: 'not_found' });
      return;
    }
    if (oauth === undefined) {
      sendJson(response, 503, { error: 'oauth_not_configured' });
      return;
    }
    if (!hasAllowedOrigin(request, oauth.config.publicBaseUrl)) {
      sendJson(response, 403, { error: 'origin_not_allowed' });
      return;
    }
    for (const [name, value] of Object.entries(corsHeaders(request, oauth.config.publicBaseUrl))) {
      response.setHeader(name, value);
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, corsHeaders(request, oauth.config.publicBaseUrl));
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
            'www-authenticate': `Bearer error="invalid_request", resource_metadata="${oauth.config.metadataUrl}"`,
          },
        );
      } else {
        sendUnauthorized(response, oauth.config.metadataUrl, false);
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
      sendUnauthorized(response, oauth.config.metadataUrl, true);
      return;
    }
    if (!principal.scopes.includes(oauth.config.requiredScope)) {
      sendInsufficientScope(response, oauth.config);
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
      for (const [id, activeSession] of sessions) {
        if (Date.now() - activeSession.lastUsedAt > sessionIdleMs) {
          closeSession(id, activeSession);
        }
      }
      if (sessions.size >= sessionLimit) {
        sendJson(response, 503, { error: 'session_limit' });
        return;
      }
      const mcpServer = createBibleMcpServer({
        repository: options.repository,
        subject: principal,
        entitlements,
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
      session = {
        server: mcpServer,
        transport,
        subjectId: principal.id,
        groups,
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

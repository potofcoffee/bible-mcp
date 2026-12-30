// SPDX-License-Identifier: GPL-3.0-or-later
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { parseOAuthConfiguration } from '../src/auth/oauth.js';
import type { OAuthPrincipal } from '../src/auth/oauth.js';
import { createBibleHttpServer } from '../src/http/server.js';
import type { BibleHttpServerOptions } from '../src/http/server.js';
import { createBibleDatabase, BibleRepository } from '../src/storage/sqlite.js';

const servers: ReturnType<typeof createBibleHttpServer>[] = [];
const databases = [] as ReturnType<typeof createBibleDatabase>[];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
    });
  }
  for (const database of databases.splice(0)) database.close();
});

function oauthConfig() {
  const parsed = parseOAuthConfiguration({
    publicBaseUrl: 'https://bible.example.test',
    requiredScope: 'bible:read',
  });
  if (!parsed.ok) throw new Error('Test OAuth configuration is invalid');
  return parsed.value;
}

function server(options: Partial<BibleHttpServerOptions> = {}) {
  const database = createBibleDatabase(':memory:');
  databases.push(database);
  const repository = new BibleRepository(database);
  const instance = createBibleHttpServer({ repository, ...options });
  servers.push(instance);
  return instance;
}

async function listen(instance: ReturnType<typeof createBibleHttpServer>): Promise<string> {
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address() as AddressInfo;
  return `http://127.0.0.1:${address.port.toString()}`;
}

const principal: OAuthPrincipal = {
  id: 'user-1',
  groups: ['readers'],
  scopes: ['bible:read'],
};

function options(overrides: Partial<BibleHttpServerOptions> = {}): Partial<BibleHttpServerOptions> {
  return {
    oauth: {
      config: oauthConfig(),
      verifyAccessToken: (token) =>
        Promise.resolve(
          token === 'valid-token'
            ? principal
            : token === 'other-user-token'
              ? { ...principal, id: 'other-user' }
              : token === 'profile-token'
                ? { ...principal, scopes: ['profile'] }
                : undefined,
        ),
    },
    ...overrides,
  };
}

const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'http-test', version: '1.0.0' },
  },
});

function initializeRequest(origin: string, token = 'valid-token', browserOrigin?: string) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  if (browserOrigin !== undefined) headers['origin'] = browserOrigin;
  return fetch(`${origin}/mcp`, {
    method: 'POST',
    headers,
    body: initializeBody,
  });
}

describe('Bible HTTP resource server', () => {
  it('serves a data-free health response and RFC 9728 metadata without authentication', async () => {
    const app = server(options());
    const origin = await listen(app);

    const health = await fetch(`${origin}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({
      resource: 'https://bible.example.test/mcp',
      authorization_servers: ['https://bible.example.test'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['bible:read'],
    });
    const serverMetadata = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    expect(serverMetadata.status).toBe(200);
    expect(await serverMetadata.json()).toMatchObject({
      issuer: 'https://bible.example.test',
      authorization_endpoint: 'https://bible.example.test/oauth/authorize',
      token_endpoint: 'https://bible.example.test/oauth/token',
      registration_endpoint: 'https://bible.example.test/oauth/register',
      client_id_metadata_document_supported: false,
    });
    const openidMetadata = await fetch(`${origin}/.well-known/openid-configuration`);
    expect(openidMetadata.status).toBe(200);
    expect(await openidMetadata.json()).toEqual(
      await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json(),
    );
  });

  it('requires a bearer token, validates its resource identity, and enforces the required scope', async () => {
    const app = server(options());
    const origin = await listen(app);
    const resource = `${origin}/mcp`;

    const missing = await fetch(resource, { method: 'POST' });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(missing.headers.get('www-authenticate')).toContain('scope="bible:read"');
    expect(missing.headers.get('www-authenticate')).not.toContain('invalid_token');

    const invalid = await fetch(resource, {
      method: 'POST',
      headers: { authorization: 'Bearer invalid-token' },
    });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toContain('invalid_token');
    expect(invalid.headers.get('www-authenticate')).toContain('scope="bible:read"');

    const wrongScope = await fetch(resource, {
      method: 'POST',
      headers: { authorization: 'Bearer profile-token' },
    });
    expect(wrongScope.status).toBe(403);
    expect(wrongScope.headers.get('www-authenticate')).toContain('insufficient_scope');
    expect(wrongScope.headers.get('www-authenticate')).toContain('scope="bible:read"');
  });

  it('rejects disallowed browser origins and supports exact-origin preflight', async () => {
    const app = server(options());
    const origin = await listen(app);

    const denied = await fetch(`${origin}/mcp`, {
      method: 'OPTIONS',
      headers: { origin: 'https://attacker.example.test' },
    });
    expect(denied.status).toBe(403);

    const accepted = await fetch(`${origin}/mcp`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://bible.example.test',
        'access-control-request-method': 'POST',
      },
    });
    expect(accepted.status).toBe(204);
    expect(accepted.headers.get('access-control-allow-origin')).toBe('https://bible.example.test');
  });

  it('allows explicitly configured browser origins for metadata and MCP requests', async () => {
    const app = server(options({ allowedOrigins: ['https://chatgpt.com'] }));
    const origin = await listen(app);

    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, {
      headers: { origin: 'https://chatgpt.com' },
    });
    expect(metadata.status).toBe(200);
    expect(metadata.headers.get('access-control-allow-origin')).toBe('https://chatgpt.com');

    const preflight = await fetch(`${origin}/mcp`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://chatgpt.com',
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://chatgpt.com');

    const initialized = await initializeRequest(origin, 'valid-token', 'https://chatgpt.com');
    expect(initialized.status).toBe(200);
    expect(initialized.headers.get('access-control-allow-origin')).toBe('https://chatgpt.com');
  });

  it('does not expose MCP when OAuth is unconfigured and returns unavailable on verifier outages', async () => {
    const unconfigured = server();
    const disabledOrigin = await listen(unconfigured);
    const disabled = await fetch(`${disabledOrigin}/mcp`, { method: 'POST' });
    expect(disabled.status).toBe(503);

    const unavailable = server(
      options({
        oauth: {
          config: oauthConfig(),
          verifyAccessToken: () => Promise.reject(new Error('issuer unavailable')),
        },
      }),
    );
    const unavailableOrigin = await listen(unavailable);
    const response = await fetch(`${unavailableOrigin}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer any-token' },
    });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('issuer unavailable');
  });

  it('rejects authenticated requests without a supported MCP method', async () => {
    const app = server(options());
    const origin = await listen(app);
    const response = await fetch(`${origin}/mcp`, {
      method: 'PATCH',
      headers: { authorization: 'Bearer valid-token' },
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toContain('POST');
  });

  it('handles method, path, origin, bearer syntax, and initialize body failures explicitly', async () => {
    const app = server(options());
    const origin = await listen(app);
    expect((await fetch(`${origin}/health`, { method: 'POST' })).status).toBe(405);
    expect(
      (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, { method: 'POST' }))
        .status,
    ).toBe(405);
    expect(
      (
        await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, {
          headers: { origin: 'https://other.example.test' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, {
          headers: { origin: 'not a URL' },
        })
      ).status,
    ).toBe(403);
    expect(
      (await fetch(`${origin}/mcp`, { headers: { authorization: 'Bearer valid-token' } })).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${origin}/mcp`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer valid-token',
            'content-type': 'application/json',
          },
          body: 'null',
        })
      ).status,
    ).toBe(400);
    expect((await fetch(`${origin}/missing`)).status).toBe(404);
    expect(
      (
        await fetch(`${origin}/mcp`, {
          method: 'OPTIONS',
          headers: { origin: 'https://bible.example.test' },
        })
      ).status,
    ).toBe(204);
    expect(
      (await fetch(`${origin}/mcp`, { headers: { origin: 'https://other.example.test' } })).status,
    ).toBe(403);
    const malformedBearer = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Basic token' },
    });
    expect(malformedBearer.status).toBe(400);

    const missingType = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token' },
      body: initializeBody,
    });
    expect(missingType.status).toBe(415);
    const malformedJson = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token', 'content-type': 'application/json' },
      body: '{',
    });
    expect(malformedJson.status).toBe(400);
    const notInitialize = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(notInitialize.status).toBe(400);
  });

  it('limits request bodies and keeps streamable sessions within their configured bounds', async () => {
    const bodyLimited = server(options());
    const limitedOrigin = await listen(bodyLimited);
    const oversized = await fetch(`${limitedOrigin}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer valid-token', 'content-type': 'application/json' },
      body: ' '.repeat(1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);

    const capped = server(options({ sessionLimit: 1 }));
    const cappedOrigin = await listen(capped);
    const first = await initializeRequest(
      cappedOrigin,
      'valid-token',
      'https://bible.example.test',
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('access-control-allow-origin')).toBe('https://bible.example.test');
    expect(first.headers.get('mcp-session-id')).toBeTruthy();
    expect((await initializeRequest(cappedOrigin)).status).toBe(503);

    const expired = server(options({ sessionIdleMs: 0 }));
    const expiredOrigin = await listen(expired);
    const created = await initializeRequest(expiredOrigin);
    const id = created.headers.get('mcp-session-id');
    expect(id).toBeTruthy();
    const stale = await fetch(`${expiredOrigin}/mcp`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer valid-token', 'mcp-session-id': id ?? '' },
    });
    expect(stale.status).toBe(404);
  });

  it('rejects unknown and cross-principal session ids and permits the owning principal to close one', async () => {
    const app = server(options());
    const origin = await listen(app);
    const unknown = await fetch(`${origin}/mcp`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer valid-token', 'mcp-session-id': 'missing-session' },
    });
    expect(unknown.status).toBe(404);
    const initialized = await initializeRequest(origin);
    const id = initialized.headers.get('mcp-session-id');
    expect(id).toBeTruthy();
    const malformedSessionBody = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-token',
        'content-type': 'application/json',
        'mcp-session-id': id ?? '',
      },
      body: '{',
    });
    expect(malformedSessionBody.status).toBe(400);
    const wrongOwner = await fetch(`${origin}/mcp`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer other-user-token', 'mcp-session-id': id ?? '' },
    });
    expect(wrongOwner.status).toBe(404);
    const closed = await fetch(`${origin}/mcp`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer valid-token', 'mcp-session-id': id ?? '' },
    });
    expect(closed.status).toBe(200);
  });

  it('serves tools over Streamable HTTP and binds each session to its authenticated principal', async () => {
    const app = server(
      options({
        sermonArchiveReader: () =>
          Promise.resolve({
            sourceUrl: 'https://christoph-fischer.de/predigtarchiv.txt',
            content: '# Predigtarchiv\n\nGrüße בְּרֵאשִׁית λόγος',
          }),
        oauth: {
          config: oauthConfig(),
          verifyAccessToken: (token) =>
            Promise.resolve(
              token === 'other-user-token'
                ? { ...principal, id: 'other-user' }
                : token === 'valid-token'
                  ? principal
                  : undefined,
            ),
        },
      }),
    );
    const origin = await listen(app);
    const client = new Client({ name: 'streamable-http-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer valid-token' } },
    });

    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(
        tools.tools.every(
          (tool) =>
            JSON.stringify(tool['_meta']) ===
            JSON.stringify({
              securitySchemes: [{ type: 'oauth2', scopes: ['bible:read'] }],
            }),
        ),
      ).toBe(true);
      expect(tools.tools.map((tool) => tool.name)).toEqual([
        'get_sermon_archive',
        'list_versions',
        'list_books',
        'resolve_reference',
        'get_version_info',
        'get_verse',
        'get_passage',
        'get_passages',
        'get_formatted_passage',
        'get_morphology',
        'search_verses',
        'compare_editions',
      ]);
      const archive = await client.callTool({ name: 'get_sermon_archive', arguments: {} });
      expect(archive.content).toEqual([
        { type: 'text', text: '# Predigtarchiv\n\nGrüße בְּרֵאשִׁית λόγος' },
      ]);
      expect(archive.structuredContent).toEqual({
        source_url: 'https://christoph-fischer.de/predigtarchiv.txt',
      });
      const sessionId = transport.sessionId;
      if (sessionId === undefined) throw new Error('Expected an authenticated MCP session.');

      const crossUser = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer other-user-token',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(crossUser.status).toBe(404);
    } finally {
      await client.close();
    }
  });
});

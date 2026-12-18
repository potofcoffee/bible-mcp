// SPDX-License-Identifier: GPL-3.0-or-later
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createSermonArchiveReader } from '../src/archive/reader.js';
import { createBibleMcpServer } from '../src/mcp/server.js';
import { BibleRepository, createBibleDatabase } from '../src/storage/sqlite.js';

const sourceUrl = 'https://christoph-fischer.de/predigtarchiv.txt';

describe('sermon archive reader', () => {
  it('passes the configured UTF-8 archive text through without changing it', async () => {
    const text = '# Predigtarchiv\n\nGrüße בְּרֵאשִׁית λόγος\n';
    const reader = createSermonArchiveReader(sourceUrl, (input, init) => {
      expect(input).toBe(sourceUrl);
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Promise.resolve(
        new Response(text, {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
    });

    await expect(reader?.()).resolves.toEqual({ sourceUrl, content: text });
  });

  it('rejects invalid URLs when configured and treats a blank URL as disabled', () => {
    expect(createSermonArchiveReader('  ')).toBeUndefined();
    expect(() => createSermonArchiveReader('http://archive.example.test/archive.txt')).toThrow(
      'ARCHIVE_URL must be an absolute HTTPS URL.',
    );
    expect(() => createSermonArchiveReader('https://user:pass@example.test/archive.txt')).toThrow(
      'ARCHIVE_URL must not contain credentials or a fragment.',
    );
  });

  it('rejects non-success responses and invalid UTF-8 without returning partial content', async () => {
    const unavailable = createSermonArchiveReader(sourceUrl, () =>
      Promise.resolve(new Response(null, { status: 503 })),
    );
    await expect(unavailable?.()).rejects.toThrow(
      'The sermon archive returned an unsuccessful response.',
    );

    const empty = createSermonArchiveReader(sourceUrl, () =>
      Promise.resolve(new Response(null, { status: 200 })),
    );
    await expect(empty?.()).rejects.toThrow('The sermon archive returned no content.');

    const malformed = createSermonArchiveReader(sourceUrl, () =>
      Promise.resolve(
        new Response(new Uint8Array([0xc3, 0x28]), {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      ),
    );
    await expect(malformed?.()).rejects.toThrow('The sermon archive is not valid UTF-8 text.');

    const unreachable = createSermonArchiveReader(sourceUrl, () =>
      Promise.reject(new Error('private network detail')),
    );
    await expect(unreachable?.()).rejects.toThrow('The sermon archive could not be reached.');
  });

  it('rejects a response larger than the configured transport limit', async () => {
    const oversized = createSermonArchiveReader(sourceUrl, () =>
      Promise.resolve(
        new Response('archive', {
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': (16 * 1024 * 1024 + 1).toString(),
          },
        }),
      ),
    );
    await expect(oversized?.()).rejects.toThrow(
      'The sermon archive exceeds the maximum supported size.',
    );

    const chunk = new Uint8Array(1024 * 1024);
    const streamingOversized = createSermonArchiveReader(sourceUrl, () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let index = 0; index < 17; index += 1) controller.enqueue(chunk);
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/plain; charset=utf-8' } },
        ),
      ),
    );
    await expect(streamingOversized?.()).rejects.toThrow(
      'The sermon archive exceeds the maximum supported size.',
    );
  });
});

describe('sermon archive MCP tool', () => {
  it('returns the original archive text and source URL to the authenticated MCP session', async () => {
    const text = '# Predigtarchiv\n\nOriginal text: Grüße בְּרֵאשִׁית λόγος';
    const reader = createSermonArchiveReader(sourceUrl, () =>
      Promise.resolve(
        new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
      ),
    );
    const database = createBibleDatabase(':memory:');
    const server = createBibleMcpServer({
      repository: new BibleRepository(database),
      subject: { id: 'archive-user', groups: [] },
      entitlements: [],
      ...(reader === undefined ? {} : { sermonArchiveReader: reader }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'archive-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const result = await client.callTool({ name: 'get_sermon_archive', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text }]);
      expect(result.structuredContent).toEqual({ source_url: sourceUrl });
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('reports an unconfigured archive while leaving the tool discoverable', async () => {
    const database = createBibleDatabase(':memory:');
    const server = createBibleMcpServer({
      repository: new BibleRepository(database),
      subject: { id: 'archive-user', groups: [] },
      entitlements: [],
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'archive-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const result = await client.callTool({ name: 'get_sermon_archive', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: 'text', text: 'The sermon archive is not configured.' },
      ]);
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('does not disclose remote archive errors to the MCP client', async () => {
    const reader = createSermonArchiveReader(sourceUrl, () =>
      Promise.reject(new Error('private network detail')),
    );
    const database = createBibleDatabase(':memory:');
    const server = createBibleMcpServer({
      repository: new BibleRepository(database),
      subject: { id: 'archive-user', groups: [] },
      entitlements: [],
      ...(reader === undefined ? {} : { sermonArchiveReader: reader }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'archive-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const result = await client.callTool({ name: 'get_sermon_archive', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: 'text', text: 'The sermon archive is unavailable.' },
      ]);
      expect(JSON.stringify(result)).not.toContain('private network detail');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });
});

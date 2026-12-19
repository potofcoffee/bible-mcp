// SPDX-License-Identifier: GPL-3.0-or-later
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { validateEditionManifest } from '../src/domain/manifest.js';
import type { EditionManifest } from '../src/domain/manifest.js';
import { createPersistentQuotationUsageTracker } from '../src/domain/quota.js';
import type { QuotationUsageTracker } from '../src/domain/quota.js';
import type { EditionEntitlement } from '../src/domain/rights.js';
import type { VersificationMapping } from '../src/domain/versification.js';
import { createBibleMcpServer } from '../src/mcp/server.js';
import { BibleRepository, createBibleDatabase } from '../src/storage/sqlite.js';

const permissions = {
  read: true,
  quote: true,
  reproduce: false,
  transform: false,
  analyze: true,
  transmit_to_ai: true,
} as const;

function manifest(
  quotationLimit: EditionManifest['quotationLimit'] = {
    type: 'maximum',
    amount: 10,
    unit: 'verses',
    scope: 'per-request',
  },
) {
  const parsed = validateEditionManifest({
    id: 'mcp-fixture',
    title: 'Synthetic MCP Edition',
    language: 'en',
    source: 'synthetic fixture',
    versification: 'synthetic-v1',
    rightsHolder: 'Synthetic Rights Holder',
    rightsBasis: 'Synthetic test license',
    evidenceReference: 'test-fixture:manifest',
    attribution: 'Synthetic test attribution',
    permissions,
    quotationLimit,
    usageScope: 'Authenticated test users only',
  });
  if (!parsed.ok) throw new Error('Test manifest is invalid');
  return parsed.value;
}

function fixture(quotationLimit?: EditionManifest['quotationLimit']) {
  const database = createBibleDatabase(':memory:');
  const repository = new BibleRepository(database);
  const edition = manifest(quotationLimit);
  repository.importEdition(edition, {
    checksum: 'a'.repeat(64),
    bytesRead: 1,
    verses: [
      {
        originalOsisId: 'Gen.1.1',
        osisIds: ['Gen.1.1'],
        lookupIds: ['Gen.1.1'],
        text: 'בְּרֵאשִׁית λόγος',
        markup: [
          {
            kind: 'start',
            element: 'w',
            attributes: [
              { name: 'lemma', value: 'G3056' },
              { name: 'morph', value: 'T-NSM' },
            ],
          },
          { kind: 'text', text: 'λόγος' },
          { kind: 'end', element: 'w' },
        ],
        sourceOrder: 0,
      },
      {
        originalOsisId: 'Gen.1.2',
        osisIds: ['Gen.1.2'],
        lookupIds: ['Gen.1.2'],
        text: 'synthetic second verse',
        markup: [],
        sourceOrder: 1,
      },
      {
        originalOsisId: 'Gen.2.1',
        osisIds: ['Gen.2.1'],
        lookupIds: ['Gen.2.1'],
        text: 'synthetic third verse',
        markup: [],
        sourceOrder: 2,
      },
    ],
  });
  return { database, repository, edition };
}

const user = { id: 'user-1', groups: ['readers'] };
const entitlement: EditionEntitlement = {
  editionId: 'mcp-fixture',
  subject: { type: 'user', id: 'user-1' },
  permissions,
};

async function connectedClient(
  repository: BibleRepository,
  entitlements: readonly EditionEntitlement[],
  usageTracker?: QuotationUsageTracker,
  versificationMappings: readonly VersificationMapping[] = [],
) {
  const server = createBibleMcpServer({
    repository,
    subject: user,
    entitlements,
    versificationMappings,
    ...(usageTracker === undefined ? {} : { usageTracker }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'synthetic-test-client', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

describe('Bible MCP tools', () => {
  it('returns text, source order, structured rights, and equivalent text content', async () => {
    const { database, repository } = fixture();
    const { client, server } = await connectedClient(repository, [entitlement]);

    try {
      const result = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1-2' },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        version: 'mcp-fixture',
        normalizedReference: { startOsisId: 'Gen.1.1', endOsisId: 'Gen.1.2' },
        verses: [
          { osis_id: 'Gen.1.1', text: 'בְּרֵאשִׁית λόγος', source_order: 0 },
          { osis_id: 'Gen.1.2', text: 'synthetic second verse', source_order: 1 },
        ],
        rights: permissions,
        usage_notice:
          'The authenticated user may read, quote and transmit to AI Synthetic MCP Edition up to 10 verses per request. Preserve this attribution: Synthetic test attribution.',
      });
      expect(JSON.stringify(result.content)).toContain('בְּרֵאשִׁית λόγος');

      const chapter = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Genesis 1' },
      });
      expect(chapter.structuredContent).toMatchObject({
        normalizedReference: { startOsisId: 'Gen.1.1', endOsisId: 'Gen.1.2' },
        verses: [{ osis_id: 'Gen.1.1' }, { osis_id: 'Gen.1.2' }],
      });
      const chapters = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Genesis 1-2' },
      });
      expect(chapters.structuredContent).toMatchObject({
        normalizedReference: { startOsisId: 'Gen.1.1', endOsisId: 'Gen.2.1' },
        verses: [{ osis_id: 'Gen.1.1' }, { osis_id: 'Gen.1.2' }, { osis_id: 'Gen.2.1' }],
      });
      const missingStartChapter = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Genesis 3' },
      });
      expect(missingStartChapter.isError).toBe(true);
      const missingChapter = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Genesis 1-3' },
      });
      expect(missingChapter.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('returns a generic denial without revealing an inaccessible edition', async () => {
    const { database, repository } = fixture();
    const { client, server } = await connectedClient(repository, []);

    try {
      const result = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toContainEqual({
        type: 'text',
        text: 'The requested edition or reference is unavailable.',
      });
      expect(JSON.stringify(result)).not.toContain('Synthetic MCP Edition');
      expect(JSON.stringify(result)).not.toContain('Gen.1.1');

      const books = await client.callTool({
        name: 'list_books',
        arguments: { version: 'mcp-fixture' },
      });
      expect(books.isError).toBe(true);
      const resolved = await client.callTool({
        name: 'resolve_reference',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(resolved.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('distinguishes malformed references from ranges in reverse order', async () => {
    const { database, repository } = fixture();
    const { client, server } = await connectedClient(repository, [entitlement]);

    try {
      const result = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.2-Gen.1.1' },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toContainEqual({
        type: 'text',
        text: 'The reference is invalid.',
      });
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('exposes edition metadata and single-verse tools only to entitled users', async () => {
    const { database, repository } = fixture();
    const { client, server } = await connectedClient(repository, [entitlement]);

    try {
      const versions = await client.callTool({ name: 'list_versions', arguments: {} });
      expect(versions.structuredContent).toMatchObject({ versions: [{ id: 'mcp-fixture' }] });

      const books = await client.callTool({
        name: 'list_books',
        arguments: { version: 'mcp-fixture' },
      });
      expect(books.structuredContent).toMatchObject({ books: ['Gen'] });

      const resolved = await client.callTool({
        name: 'resolve_reference',
        arguments: { version: 'mcp-fixture', reference: 'Genesis 1' },
      });
      expect(resolved.structuredContent).toMatchObject({
        normalizedReference: { startOsisId: 'Gen.1.1', endOsisId: 'Gen.1.2' },
        references: [{ osis_id: 'Gen.1.1' }, { osis_id: 'Gen.1.2' }],
      });
      expect(JSON.stringify(resolved)).not.toContain('בְּרֵאשִׁית');

      const batch = await client.callTool({
        name: 'get_passages',
        arguments: { version: 'mcp-fixture', references: ['Gen.1.1', 'Gen.1.2'] },
      });
      expect(batch.structuredContent).toMatchObject({
        passages: [
          { reference: 'Gen.1.1', verses: [{ osis_id: 'Gen.1.1' }] },
          { reference: 'Gen.1.2', verses: [{ osis_id: 'Gen.1.2' }] },
        ],
      });

      const incompleteBatch = await client.callTool({
        name: 'get_passages',
        arguments: { version: 'mcp-fixture', references: ['Gen.1.1', 'Gen.3.1'] },
      });
      expect(incompleteBatch.isError).toBe(true);
      expect(JSON.stringify(incompleteBatch)).not.toContain('בְּרֵאשִׁית');

      const info = await client.callTool({
        name: 'get_version_info',
        arguments: { version: 'mcp-fixture' },
      });
      expect(info.structuredContent).toMatchObject({
        title: 'Synthetic MCP Edition',
        attribution: 'Synthetic test attribution',
        rights: permissions,
      });

      const verse = await client.callTool({
        name: 'get_verse',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(verse.structuredContent).toMatchObject({
        verses: [{ osis_id: 'Gen.1.1', text: 'בְּרֵאשִׁית λόγος' }],
      });

      const invalid = await client.callTool({
        name: 'get_verse',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1-2' },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid)).toContain('invalid for a single verse');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('returns source markup, explicit morphology, and diacritic-insensitive search results', async () => {
    const { database, repository } = fixture();
    const { client, server } = await connectedClient(repository, [entitlement]);

    try {
      const formatted = await client.callTool({
        name: 'get_formatted_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(formatted.structuredContent).toMatchObject({
        verses: [
          {
            markup: [
              {
                kind: 'start',
                element: 'w',
                attributes: [
                  { name: 'lemma', value: 'G3056' },
                  { name: 'morph', value: 'T-NSM' },
                ],
              },
              { kind: 'text', text: 'λόγος' },
              { kind: 'end', element: 'w' },
            ],
          },
        ],
      });

      const morphology = await client.callTool({
        name: 'get_morphology',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(morphology.structuredContent).toMatchObject({
        verses: [{ morphology: [{ text: 'λόγος', lemma: 'G3056', morphology: 'T-NSM' }] }],
      });

      const search = await client.callTool({
        name: 'search_verses',
        arguments: { version: 'mcp-fixture', query: 'בראשית λογος' },
      });
      expect(search.structuredContent).toMatchObject({
        query: 'בראשית λογος',
        results: [{ osis_id: 'Gen.1.1', text: 'בְּרֵאשִׁית λόγος' }],
      });
      expect(JSON.stringify(search.content)).toContain('בְּרֵאשִׁית λόγος');

      const noMatches = await client.callTool({
        name: 'search_verses',
        arguments: { version: 'mcp-fixture', query: 'nothingmatches' },
      });
      expect(noMatches.structuredContent).toMatchObject({ results: [] });
      expect(JSON.stringify(noMatches.content)).toContain('No matching verses.');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('requires AI transmission permission for text tools', async () => {
    const { database, repository } = fixture();
    const noTransmission = {
      ...entitlement,
      permissions: { ...permissions, transmit_to_ai: false },
    } satisfies EditionEntitlement;
    const { client, server } = await connectedClient(repository, [noTransmission]);

    try {
      const result = await client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('בְּרֵאשִׁית');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('requires analysis permission and rejects an invalid search query', async () => {
    const { database, repository } = fixture();
    const noAnalysis = {
      ...entitlement,
      permissions: { ...permissions, analyze: false },
    } satisfies EditionEntitlement;
    const { client, server } = await connectedClient(repository, [noAnalysis]);
    try {
      const denied = await client.callTool({
        name: 'search_verses',
        arguments: { version: 'mcp-fixture', query: 'λόγος' },
      });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).not.toContain('λόγος');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }

    const nextFixture = fixture();
    const nextClient = await connectedClient(nextFixture.repository, [entitlement]);
    try {
      const invalid = await nextClient.client.callTool({
        name: 'search_verses',
        arguments: { version: 'mcp-fixture', query: '---' },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid)).not.toContain('בְּרֵאשִׁית');
    } finally {
      await nextClient.client.close();
      await nextClient.server.close();
      nextFixture.database.close();
    }
  });

  it('applies the edition quotation ceiling to the complete search result', async () => {
    const { database, repository } = fixture({
      type: 'maximum',
      amount: 1,
      unit: 'verses',
      scope: 'per-request',
    });
    const { client, server } = await connectedClient(repository, [entitlement]);
    try {
      const result = await client.callTool({
        name: 'search_verses',
        arguments: { version: 'mcp-fixture', query: 'synthetic' },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('synthetic second verse');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('enforces combined batch quotation limits before returning any verse', async () => {
    const { database, repository } = fixture({
      type: 'maximum',
      amount: 1,
      unit: 'verses',
      scope: 'per-request',
    });
    const { client, server } = await connectedClient(repository, [entitlement]);
    try {
      const result = await client.callTool({
        name: 'get_passages',
        arguments: { version: 'mcp-fixture', references: ['Gen.1.1', 'Gen.1.2'] },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('בְּרֵאשִׁית');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('caps the aggregate verse count across a large batch request', async () => {
    const database = createBibleDatabase(':memory:');
    const repository = new BibleRepository(database);
    const edition = manifest({ type: 'unlimited' });
    repository.importEdition(edition, {
      checksum: 'a'.repeat(64),
      bytesRead: 1,
      verses: Array.from({ length: 100 }, (_, index) => {
        const number = index + 1;
        const id = `Gen.1.${number.toString()}`;
        return {
          originalOsisId: id,
          osisIds: [id],
          lookupIds: [id],
          text: `synthetic verse ${number.toString()}`,
          markup: [],
          sourceOrder: index,
        };
      }),
    });
    const { client, server } = await connectedClient(repository, [entitlement]);
    try {
      const result = await client.callTool({
        name: 'get_passages',
        arguments: {
          version: 'mcp-fixture',
          references: Array.from({ length: 10 }, () => 'Gen.1.1-100'),
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('synthetic verse 1');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('compares editions only when an explicit complete OSIS mapping exists', async () => {
    const { database, repository, edition } = fixture({ type: 'unlimited' });
    const targetManifest = { ...edition, id: 'target-edition', title: 'Target Edition' };
    repository.importEdition(targetManifest, {
      checksum: 'b'.repeat(64),
      bytesRead: 1,
      verses: [
        {
          originalOsisId: 'Gen.1.1',
          osisIds: ['Gen.1.1'],
          lookupIds: ['Gen.1.1'],
          text: 'target verse text',
          markup: [],
          sourceOrder: 0,
        },
      ],
    });
    const targetEntitlement = { ...entitlement, editionId: 'target-edition' };
    const mapping = {
      fromEdition: 'mcp-fixture',
      toEdition: 'target-edition',
      fromOsisId: 'Gen.1.1',
      toOsisIds: ['Gen.1.1'],
    };
    const { client, server } = await connectedClient(
      repository,
      [entitlement, targetEntitlement],
      undefined,
      [mapping],
    );

    try {
      const compared = await client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'target-edition',
          reference: 'Gen.1.1',
        },
      });
      expect(compared.structuredContent).toMatchObject({
        comparisons: [
          {
            source: { osis_id: 'Gen.1.1', text: 'בְּרֵאשִׁית λόγος' },
            targets: [{ osis_id: 'Gen.1.1', text: 'target verse text' }],
          },
        ],
        attribution: {
          source: 'Synthetic test attribution',
          target: 'Synthetic test attribution',
        },
        quotation_limit: { source: { type: 'unlimited' }, target: { type: 'unlimited' } },
      });
      const sameEdition = await client.callTool({
        name: 'compare_editions',
        arguments: { fromVersion: 'mcp-fixture', toVersion: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(sameEdition.isError).toBe(true);
      const missingEdition = await client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'missing-edition',
          reference: 'Gen.1.1',
        },
      });
      expect(missingEdition.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('does not silently substitute identical references when an explicit map is absent', async () => {
    const { database, repository, edition } = fixture({ type: 'unlimited' });
    repository.importEdition(
      { ...edition, id: 'target-edition', title: 'Target Edition' },
      {
        checksum: 'b'.repeat(64),
        bytesRead: 1,
        verses: [
          {
            originalOsisId: 'Gen.1.1',
            osisIds: ['Gen.1.1'],
            lookupIds: ['Gen.1.1'],
            text: 'must not leak',
            markup: [],
            sourceOrder: 0,
          },
        ],
      },
    );
    const { client, server } = await connectedClient(repository, [
      entitlement,
      { ...entitlement, editionId: 'target-edition' },
    ]);
    try {
      const result = await client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'target-edition',
          reference: 'Gen.1.1',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('must not leak');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('rejects a configured mapping whose target verse does not exist', async () => {
    const { database, repository, edition } = fixture({ type: 'unlimited' });
    repository.importEdition(
      { ...edition, id: 'target-edition', title: 'Target Edition' },
      {
        checksum: 'b'.repeat(64),
        bytesRead: 1,
        verses: [
          {
            originalOsisId: 'Gen.1.1',
            osisIds: ['Gen.1.1'],
            lookupIds: ['Gen.1.1'],
            text: 'must not leak',
            markup: [],
            sourceOrder: 0,
          },
        ],
      },
    );
    const { client, server } = await connectedClient(
      repository,
      [entitlement, { ...entitlement, editionId: 'target-edition' }],
      undefined,
      [
        {
          fromEdition: 'mcp-fixture',
          toEdition: 'target-edition',
          fromOsisId: 'Gen.1.1',
          toOsisIds: ['Gen.9.9'],
        },
      ],
    );
    try {
      const result = await client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'target-edition',
          reference: 'Gen.1.1',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('must not leak');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('denies comparison when either edition lacks its own entitlement', async () => {
    const { database, repository, edition } = fixture({ type: 'unlimited' });
    repository.importEdition(
      { ...edition, id: 'target-edition', title: 'Target Edition' },
      {
        checksum: 'b'.repeat(64),
        bytesRead: 1,
        verses: [
          {
            originalOsisId: 'Gen.1.1',
            osisIds: ['Gen.1.1'],
            lookupIds: ['Gen.1.1'],
            text: 'must not leak',
            markup: [],
            sourceOrder: 0,
          },
        ],
      },
    );
    const { client, server } = await connectedClient(repository, [entitlement], undefined, [
      {
        fromEdition: 'mcp-fixture',
        toEdition: 'target-edition',
        fromOsisId: 'Gen.1.1',
        toOsisIds: ['Gen.1.1'],
      },
    ]);
    try {
      const result = await client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'target-edition',
          reference: 'Gen.1.1',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('must not leak');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('applies the target edition quotation limit independently in comparisons', async () => {
    const { database, repository, edition } = fixture({ type: 'unlimited' });
    const targetManifest = {
      ...edition,
      id: 'target-edition',
      title: 'Target Edition',
      quotationLimit: {
        type: 'maximum' as const,
        amount: 1,
        unit: 'verses' as const,
        scope: 'per-request' as const,
      },
    };
    repository.importEdition(targetManifest, {
      checksum: 'b'.repeat(64),
      bytesRead: 1,
      verses: [
        {
          originalOsisId: 'Gen.1.1',
          osisIds: ['Gen.1.1'],
          lookupIds: ['Gen.1.1'],
          text: 'target one',
          markup: [],
          sourceOrder: 0,
        },
        {
          originalOsisId: 'Gen.1.2',
          osisIds: ['Gen.1.2'],
          lookupIds: ['Gen.1.2'],
          text: 'target two',
          markup: [],
          sourceOrder: 1,
        },
      ],
    });
    const { client, server } = await connectedClient(
      repository,
      [entitlement, { ...entitlement, editionId: 'target-edition' }],
      undefined,
      [
        {
          fromEdition: 'mcp-fixture',
          toEdition: 'target-edition',
          fromOsisId: 'Gen.1.1',
          toOsisIds: ['Gen.1.1'],
        },
        {
          fromEdition: 'mcp-fixture',
          toEdition: 'target-edition',
          fromOsisId: 'Gen.1.2',
          toOsisIds: ['Gen.1.2'],
        },
      ],
    );
    try {
      const result = await client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'target-edition',
          reference: 'Gen.1.1-2',
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('target one');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });

  it('applies per-request limits by verse, word, and Unicode code-point count', async () => {
    const limits: readonly EditionManifest['quotationLimit'][] = [
      { type: 'maximum', amount: 1, unit: 'verses', scope: 'per-request' },
      { type: 'maximum', amount: 1, unit: 'words', scope: 'per-request' },
      { type: 'maximum', amount: 1, unit: 'characters', scope: 'per-request' },
      { type: 'maximum', amount: 20, unit: 'words', scope: 'per-user' },
      { type: 'maximum', amount: 20, unit: 'words', scope: 'aggregate' },
      { type: 'unlimited' },
    ];

    for (const limit of limits) {
      const { database, repository } = fixture(limit);
      const { client, server } = await connectedClient(
        repository,
        [entitlement],
        createPersistentQuotationUsageTracker(repository, new Uint8Array(32).fill(8)),
      );
      try {
        const result = await client.callTool({
          name: 'get_passage',
          arguments: { version: 'mcp-fixture', reference: 'Gen.1.1-2' },
        });
        if (
          limit.type === 'unlimited' ||
          (limit.type === 'maximum' && limit.amount > 1 && limit.scope !== 'per-request')
        ) {
          expect(result.structuredContent).toMatchObject({
            verses: [{ osis_id: 'Gen.1.1' }, { osis_id: 'Gen.1.2' }],
          });
        } else {
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result)).toContain('exceeds the edition quotation limit');
        }
      } finally {
        await client.close();
        await server.close();
        database.close();
      }
    }
  });

  it('enforces a shared per-user quotation limit across MCP calls', async () => {
    const { database, repository } = fixture({
      type: 'maximum',
      amount: 3,
      unit: 'verses',
      scope: 'per-user',
    });
    const tracker = createPersistentQuotationUsageTracker(repository, new Uint8Array(32).fill(5));
    const { client, server } = await connectedClient(repository, [entitlement], tracker);

    try {
      const request = {
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1-2' },
      } as const;
      const first = await client.callTool(request);
      const second = await client.callTool(request);
      expect(first.structuredContent).toMatchObject({
        verses: [{ osis_id: 'Gen.1.1' }, { osis_id: 'Gen.1.2' }],
      });
      expect(second.isError).toBe(true);
      expect(JSON.stringify(second)).toContain('exceeds the edition quotation limit');
    } finally {
      await client.close();
      await server.close();
      database.close();
    }
  });
  it('handles unavailable editions, invalid references and persistent limits without a tracker', async () => {
    const { database, repository, edition } = fixture();
    const { client, server } = await connectedClient(repository, []);
    try {
      const noVersions = await client.callTool({ name: 'list_versions', arguments: {} });
      expect(noVersions.content).toContainEqual({
        type: 'text',
        text: 'No editions are available.',
      });
      const unauthorizedBatch = await client.callTool({
        name: 'get_passages',
        arguments: { version: 'mcp-fixture', references: ['Gen.1.1'] },
      });
      expect(unauthorizedBatch.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      database.close();
    }

    const deniedFixture = fixture();
    const deniedClient = await connectedClient(deniedFixture.repository, [entitlement]);
    try {
      const missing = await deniedClient.client.callTool({
        name: 'get_passage',
        arguments: { version: 'missing-edition', reference: 'Gen.1.1' },
      });
      expect(missing.isError).toBe(true);
      expect(JSON.stringify(missing)).toContain('unavailable');
      const missingInfo = await deniedClient.client.callTool({
        name: 'get_version_info',
        arguments: { version: 'missing-edition' },
      });
      expect(missingInfo.isError).toBe(true);
      const missingBooks = await deniedClient.client.callTool({
        name: 'list_books',
        arguments: { version: 'missing-edition' },
      });
      expect(missingBooks.isError).toBe(true);
      const invalidReference = await deniedClient.client.callTool({
        name: 'resolve_reference',
        arguments: { version: 'mcp-fixture', reference: '---' },
      });
      expect(invalidReference.isError).toBe(true);
      const invalidBatchReference = await deniedClient.client.callTool({
        name: 'get_passages',
        arguments: { version: 'mcp-fixture', references: ['---'] },
      });
      expect(invalidBatchReference.isError).toBe(true);
      const missingBatchEdition = await deniedClient.client.callTool({
        name: 'get_passages',
        arguments: { version: 'missing-edition', references: ['Gen.1.1'] },
      });
      expect(missingBatchEdition.isError).toBe(true);
      const invalidComparisonReference = await deniedClient.client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'target-edition',
          reference: '---',
        },
      });
      expect(invalidComparisonReference.isError).toBe(true);
    } finally {
      await deniedClient.client.close();
      await deniedClient.server.close();
      deniedFixture.database.close();
    }

    const missingEditionComparison = fixture({ type: 'unlimited' });
    missingEditionComparison.repository.importEdition(
      { ...edition, id: 'target-edition', title: 'Target Edition' },
      {
        checksum: 'b'.repeat(64),
        bytesRead: 1,
        verses: [
          {
            originalOsisId: 'Gen.1.1',
            osisIds: ['Gen.1.1'],
            lookupIds: ['Gen.1.1'],
            text: 'target verse',
            markup: [],
            sourceOrder: 0,
          },
        ],
      },
    );
    const compareClient = await connectedClient(missingEditionComparison.repository, [
      entitlement,
      { ...entitlement, editionId: 'target-edition' },
    ]);
    try {
      const invalidSource = await compareClient.client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'mcp-fixture',
          toVersion: 'target-edition',
          reference: '---',
        },
      });
      expect(invalidSource.isError).toBe(true);
      const missingSourceEdition = await compareClient.client.callTool({
        name: 'compare_editions',
        arguments: {
          fromVersion: 'missing-edition',
          toVersion: 'target-edition',
          reference: 'Gen.1.1',
        },
      });
      expect(missingSourceEdition.isError).toBe(true);
    } finally {
      await compareClient.client.close();
      await compareClient.server.close();
      missingEditionComparison.database.close();
    }

    const persistentFixture = fixture({
      type: 'maximum',
      amount: 100,
      unit: 'verses',
      scope: 'per-user',
    });
    const persistentClient = await connectedClient(persistentFixture.repository, [entitlement]);
    try {
      const result = await persistentClient.client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1' },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('exceeds the edition quotation limit');
    } finally {
      await persistentClient.client.close();
      await persistentClient.server.close();
      persistentFixture.database.close();
    }

    const largeDatabase = createBibleDatabase(':memory:');
    const largeRepository = new BibleRepository(largeDatabase);
    largeRepository.importEdition(manifest({ type: 'unlimited' }), {
      checksum: 'c'.repeat(64),
      bytesRead: 1,
      verses: Array.from({ length: 101 }, (_, index) => {
        const number = index + 1;
        const id = `Gen.1.${number.toString()}`;
        return {
          originalOsisId: id,
          osisIds: [id],
          lookupIds: [id],
          text: `synthetic verse ${number.toString()}`,
          markup: [],
          sourceOrder: index,
        };
      }),
    });
    const largeClient = await connectedClient(largeRepository, [entitlement]);
    try {
      const singleRange = await largeClient.client.callTool({
        name: 'get_passage',
        arguments: { version: 'mcp-fixture', reference: 'Gen.1.1-101' },
      });
      expect(singleRange.isError).toBe(true);
      expect(JSON.stringify(singleRange)).toContain('exceeds the server response limit');
      const batchRange = await largeClient.client.callTool({
        name: 'get_passages',
        arguments: { version: 'mcp-fixture', references: ['Gen.1.1-101'] },
      });
      expect(batchRange.isError).toBe(true);
      expect(JSON.stringify(batchRange)).toContain('exceeds the server response limit');
    } finally {
      await largeClient.client.close();
      await largeClient.server.close();
      largeDatabase.close();
    }
  });
});

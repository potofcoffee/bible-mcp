// SPDX-License-Identifier: GPL-3.0-or-later
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { EditionManifest } from '../src/domain/manifest.js';
import { validateEditionManifest } from '../src/domain/manifest.js';
import type { OsisVerse, ParsedOsisDocument } from '../src/ingest/osis.js';
import { parseOsisStream } from '../src/ingest/osis.js';
import { BibleRepository, RepositoryError, createBibleDatabase } from '../src/storage/sqlite.js';

const openDatabases: Database.Database[] = [];
const osisNamespace = 'http://www.bibletechnologies.net/2003/OSIS/namespace';

afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
});

function manifest(): EditionManifest {
  const result = validateEditionManifest({
    id: 'synthetic-edition',
    title: 'Synthetic Test Edition',
    language: 'en',
    source: 'synthetic fixture generated for tests',
    versification: 'synthetic-v1',
    rightsHolder: 'Synthetic Rights Holder',
    rightsBasis: 'Synthetic test license',
    evidenceReference: 'test-fixture:manifest',
    attribution: 'Synthetic test attribution',
    permissions: {
      read: true,
      quote: true,
      reproduce: false,
      transform: false,
      analyze: true,
      transmit_to_ai: false,
    },
    quotationLimit: { type: 'unknown' },
    usageScope: 'Authenticated test users only',
  });
  if (!result.ok) throw new Error('Test manifest is invalid');
  return result.value;
}

function verse(osisId: string, text: string, sourceOrder: number): OsisVerse {
  return {
    originalOsisId: osisId,
    osisIds: [osisId],
    lookupIds: [osisId],
    text,
    markup: [],
    sourceOrder,
  };
}

function document(verses: readonly OsisVerse[]): ParsedOsisDocument {
  return { verses, checksum: 'a'.repeat(64), bytesRead: 1 };
}

function database(): BibleRepository {
  const connection = createBibleDatabase(':memory:');
  openDatabases.push(connection);
  return new BibleRepository(connection);
}

describe('BibleRepository', () => {
  it('stores editions atomically and retrieves cross-chapter verses in source order', async () => {
    const repository = database();
    const parsed = await parseOsisStream(
      Readable.from([
        Buffer.from(
          `<osis xmlns="${osisNamespace}"><osisText><div type="book" osisID="Gen"><verse osisID="Gen.1.31">וַיְהִי־עֶרֶב</verse><verse sID="Gen.2.1"/>בְּרֵאשִׁית<verse eID="Gen.2.1"/></div></osisText></osis>`,
        ),
      ]),
    );
    const edition = repository.importEdition(manifest(), parsed);

    expect(edition).toMatchObject({ id: 'synthetic-edition', verseCount: 2 });
    expect(repository.listEditions()).toHaveLength(1);
    expect(repository.getPassage('synthetic-edition', 'Gen.1.31', 'Gen.2.1', 10)).toMatchObject({
      ok: true,
      verses: [
        { originalOsisId: 'Gen.1.31', text: 'וַיְהִי־עֶרֶב', sourceOrder: 0 },
        { originalOsisId: 'Gen.2.1', text: 'בְּרֵאשִׁית', sourceOrder: 1 },
      ],
    });
  });

  it('returns explicit missing-edition and missing-endpoint outcomes', () => {
    const repository = database();
    expect(repository.getPassage('missing', 'Gen.1.1', 'Gen.1.1', 10)).toEqual({
      ok: false,
      error: 'edition_not_found',
    });
    repository.importEdition(manifest(), document([verse('Gen.1.1', 'text', 0)]));
    expect(repository.getPassage('synthetic-edition', 'Gen.1.2', 'Gen.1.2', 10)).toEqual({
      ok: false,
      error: 'missing_start',
    });
    expect(repository.getPassage('synthetic-edition', 'Gen.1.1', 'Gen.1.2', 10)).toEqual({
      ok: false,
      error: 'missing_end',
    });
  });

  it('enforces response limits and rejects reversed ranges', () => {
    const repository = database();
    repository.importEdition(
      manifest(),
      document([verse('Gen.1.1', 'first', 0), verse('Gen.1.2', 'second', 1)]),
    );
    expect(repository.getPassage('synthetic-edition', 'Gen.1.1', 'Gen.1.2', 1)).toEqual({
      ok: false,
      error: 'range_limit',
    });
    expect(repository.getPassage('synthetic-edition', 'Gen.1.2', 'Gen.1.1', 10)).toEqual({
      ok: false,
      error: 'invalid_range',
    });
  });

  it('resolves chapter boundaries from the edition-specific source order', () => {
    const repository = database();
    repository.importEdition(
      manifest(),
      document([
        verse('Gen.1.1', 'first', 0),
        verse('Gen.1.2', 'second', 1),
        verse('Gen.2.1', 'third', 2),
      ]),
    );
    expect(repository.getChapterBounds('synthetic-edition', 'Gen.1')).toEqual({
      firstOsisId: 'Gen.1.1',
      lastOsisId: 'Gen.1.2',
    });
    expect(repository.getChapterBounds('synthetic-edition', 'Gen.3')).toBeUndefined();
    expect(repository.getChapterBounds('synthetic-edition', 'not-an-osis-chapter')).toBeUndefined();
  });

  it('searches normalized Hebrew and Greek without changing retrieved source Unicode', () => {
    const repository = database();
    repository.importEdition(
      manifest(),
      document([verse('Gen.1.1', 'בְּרֵאשִׁית λόγος', 0), verse('Gen.1.2', 'plain synthetic text', 1)]),
    );

    expect(repository.searchVerses('synthetic-edition', 'בראשית λογος', 10)).toMatchObject([
      { originalOsisId: 'Gen.1.1', text: 'בְּרֵאשִׁית λόγος' },
    ]);
    expect(repository.searchVerses('synthetic-edition', 'plain missing', 10)).toEqual([]);
  });

  it('does not replace an installed immutable edition', () => {
    const repository = database();
    repository.importEdition(manifest(), document([verse('Gen.1.1', 'original', 0)]));

    expect(() =>
      repository.importEdition(manifest(), document([verse('Gen.1.1', 'replacement', 0)])),
    ).toThrow(RepositoryError);
    expect(repository.getPassage('synthetic-edition', 'Gen.1.1', 'Gen.1.1', 1)).toMatchObject({
      ok: true,
      verses: [{ text: 'original' }],
    });
  });

  it('validates stored manifests and verse markup and detects database gaps', () => {
    const connection = createBibleDatabase(':memory:');
    openDatabases.push(connection);
    const repository = new BibleRepository(connection);
    expect(repository.getEdition('missing')).toBeUndefined();
    repository.importEdition(
      manifest(),
      document([verse('Gen.1.1', 'first', 0), verse('Gen.1.2', 'second', 1)]),
    );
    expect(repository.getEdition('synthetic-edition')).toEqual(manifest());
    expect(() => repository.getPassage('synthetic-edition', 'Gen.1.1', 'Gen.1.1', 0)).toThrow(
      RangeError,
    );

    connection.prepare('UPDATE verses SET markup_json = ? WHERE source_order = 0').run('null');
    expect(() => repository.getPassage('synthetic-edition', 'Gen.1.1', 'Gen.1.1', 10)).toThrow(
      RepositoryError,
    );
    connection.prepare('UPDATE editions SET manifest_json = ?').run('{');
    expect(() => repository.getEdition('synthetic-edition')).toThrow(RepositoryError);
    connection.prepare('UPDATE editions SET manifest_json = ?').run('{}');
    expect(() => repository.getEdition('synthetic-edition')).toThrow(RepositoryError);

    connection.prepare('UPDATE verses SET source_order = 3 WHERE source_order = 1').run();
    expect(() => repository.getPassage('synthetic-edition', 'Gen.1.1', 'Gen.1.2', 10)).toThrow(
      RepositoryError,
    );
  });

  it('rejects invalid manifest and imported-document metadata before writing', () => {
    const repository = database();
    expect(() => repository.importEdition(null, document([verse('Gen.1.1', 'text', 0)]))).toThrow(
      RepositoryError,
    );
    expect(() =>
      repository.importEdition(manifest(), {
        ...document([verse('Gen.1.1', 'text', 0)]),
        bytesRead: 0,
      }),
    ).toThrow(RepositoryError);
    expect(repository.listEditions()).toEqual([]);
  });

  it('rejects invalid verse order and lookup identifiers before committing the edition', () => {
    const repository = database();
    const validVerse = verse('Gen.1.1', 'text', 0);
    const invalidVerses: readonly OsisVerse[] = [
      { ...validVerse, sourceOrder: 1 },
      { ...validVerse, osisIds: [] },
      { ...validVerse, lookupIds: [] },
      { ...validVerse, lookupIds: [''] },
    ];

    for (const invalidVerse of invalidVerses) {
      expect(() => repository.importEdition(manifest(), document([invalidVerse]))).toThrow(
        RepositoryError,
      );
      expect(repository.listEditions()).toEqual([]);
    }
  });

  it('rolls back all rows when an OSIS identifier conflicts during import', () => {
    const repository = database();
    expect(() =>
      repository.importEdition(
        manifest(),
        document([verse('Gen.1.1', 'first', 0), verse('Gen.1.1', 'duplicate', 1)]),
      ),
    ).toThrow(RepositoryError);
    expect(repository.listEditions()).toEqual([]);
    expect(repository.getPassage('synthetic-edition', 'Gen.1.1', 'Gen.1.1', 10)).toEqual({
      ok: false,
      error: 'edition_not_found',
    });
  });

  it('records per-user and edition-wide quotation usage atomically against configured limits', () => {
    const repository = database();
    repository.importEdition(manifest(), document([verse('Gen.1.1', 'text', 0)]));

    expect(
      repository.consumeQuotationUsage({
        editionId: 'synthetic-edition',
        scope: 'per-user',
        subjectKey: 'opaque-user-one',
        unit: 'verses',
        maximum: 3,
        amount: 2,
      }),
    ).toBe(true);
    expect(
      repository.consumeQuotationUsage({
        editionId: 'synthetic-edition',
        scope: 'per-user',
        subjectKey: 'opaque-user-one',
        unit: 'verses',
        maximum: 3,
        amount: 2,
      }),
    ).toBe(false);
    expect(
      repository.consumeQuotationUsage({
        editionId: 'synthetic-edition',
        scope: 'per-user',
        subjectKey: 'opaque-user-two',
        unit: 'verses',
        maximum: 3,
        amount: 2,
      }),
    ).toBe(true);
    expect(
      repository.consumeQuotationUsage({
        editionId: 'synthetic-edition',
        scope: 'aggregate',
        subjectKey: 'ignored-for-aggregate',
        unit: 'verses',
        maximum: 2,
        amount: 2,
      }),
    ).toBe(true);
    expect(
      repository.consumeQuotationUsage({
        editionId: 'synthetic-edition',
        scope: 'aggregate',
        subjectKey: 'different-user',
        unit: 'verses',
        maximum: 2,
        amount: 1,
      }),
    ).toBe(false);
    expect(() =>
      repository.consumeQuotationUsage({
        editionId: 'synthetic-edition',
        scope: 'per-user',
        subjectKey: '',
        unit: 'verses',
        maximum: 2,
        amount: 1,
      }),
    ).toThrow(RangeError);
  });
});

// SPDX-License-Identifier: GPL-3.0-or-later
import Database from 'better-sqlite3';
import { z } from 'zod';
import { validateEditionManifest } from '../domain/manifest.js';
import type { EditionManifest } from '../domain/manifest.js';
import {
  normalizeSearchText,
  normalizeSearchQuery,
  toSearchMatchExpression,
} from '../domain/search.js';
import type { OsisMarkupEvent, OsisVerse, ParsedOsisDocument } from '../ingest/osis.js';

const markupEventSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('start'),
      element: z.string(),
      attributes: z.array(z.object({ name: z.string(), value: z.string() }).strict()),
    })
    .strict(),
  z.object({ kind: z.literal('end'), element: z.string() }).strict(),
  z.object({ kind: z.literal('text'), text: z.string() }).strict(),
  z.object({ kind: z.literal('cdata'), text: z.string() }).strict(),
]);
const stringArraySchema = z.array(z.string());

export type RepositoryErrorCode =
  'edition_exists' | 'invalid_manifest' | 'invalid_import' | 'database_corrupt';

export class RepositoryError extends Error {
  constructor(
    readonly code: RepositoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RepositoryError';
  }
}

export interface EditionSummary {
  readonly id: string;
  readonly title: string;
  readonly language: string;
  readonly versification: string;
  readonly checksum: string;
  readonly verseCount: number;
  readonly importedAt: string;
}

export interface QuotationUsageInput {
  readonly editionId: string;
  readonly scope: 'per-user' | 'aggregate';
  readonly subjectKey: string;
  readonly unit: 'verses' | 'words' | 'characters';
  readonly maximum: number;
  readonly amount: number;
}

export type StoredVerse = OsisVerse;

export type PassageResult =
  | { readonly ok: true; readonly verses: readonly StoredVerse[] }
  | {
      readonly ok: false;
      readonly error:
        'edition_not_found' | 'missing_start' | 'missing_end' | 'invalid_range' | 'range_limit';
    };

interface EditionRow {
  readonly id: string;
  readonly title: string;
  readonly language: string;
  readonly versification: string;
  readonly checksum: string;
  readonly verse_count: number;
  readonly imported_at: string;
  readonly manifest_json: string;
}

interface VerseRow {
  readonly id: number;
  readonly source_order: number;
  readonly original_osis_id: string;
  readonly osis_ids_json: string;
  readonly lookup_ids_json: string;
  readonly text: string;
  readonly markup_json: string;
}

interface ReferenceRow {
  readonly source_order: number;
}

interface ChapterReferenceRow {
  readonly osis_id: string;
  readonly source_order: number;
}

function decodeJson<T>(serialized: string, schema: z.ZodType<T>, field: string): T {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new RepositoryError('database_corrupt', `Stored ${field} JSON is malformed.`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new RepositoryError(
      'database_corrupt',
      `Stored ${field} data does not match the database schema.`,
    );
  }
  return parsed.data;
}

function toEditionSummary(row: EditionRow): EditionSummary {
  return {
    id: row.id,
    title: row.title,
    language: row.language,
    versification: row.versification,
    checksum: row.checksum,
    verseCount: row.verse_count,
    importedAt: row.imported_at,
  };
}

function toStoredVerse(row: VerseRow): StoredVerse {
  return {
    originalOsisId: row.original_osis_id,
    osisIds: decodeJson(row.osis_ids_json, stringArraySchema, 'OSIS identifier list'),
    lookupIds: decodeJson(row.lookup_ids_json, stringArraySchema, 'OSIS lookup identifiers'),
    text: row.text,
    markup: decodeJson<readonly OsisMarkupEvent[]>(
      row.markup_json,
      z.array(markupEventSchema),
      'verse markup',
    ),
    sourceOrder: row.source_order,
  };
}

export function createBibleDatabase(path: string | Buffer): Database.Database {
  const database = new Database(path);
  database.pragma('foreign_keys = ON');
  database.pragma('busy_timeout = 5000');
  database.pragma('journal_mode = WAL');
  database.pragma('synchronous = FULL');
  database.exec(`
    CREATE TABLE IF NOT EXISTS editions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      language TEXT NOT NULL,
      versification TEXT NOT NULL,
      checksum TEXT NOT NULL CHECK (length(checksum) = 64),
      verse_count INTEGER NOT NULL CHECK (verse_count > 0),
      manifest_json TEXT NOT NULL,
      imported_at TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS verses (
      id INTEGER PRIMARY KEY,
      edition_id TEXT NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
      source_order INTEGER NOT NULL CHECK (source_order >= 0),
      original_osis_id TEXT NOT NULL,
      osis_ids_json TEXT NOT NULL,
      lookup_ids_json TEXT NOT NULL,
      text TEXT NOT NULL,
      markup_json TEXT NOT NULL,
      UNIQUE (edition_id, source_order),
      UNIQUE (edition_id, id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS verse_references (
      edition_id TEXT NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
      osis_id TEXT NOT NULL,
      verse_id INTEGER NOT NULL,
      PRIMARY KEY (edition_id, osis_id),
      FOREIGN KEY (edition_id, verse_id) REFERENCES verses(edition_id, id) ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS quotation_usage (
      edition_id TEXT NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
      scope TEXT NOT NULL CHECK (scope IN ('per-user', 'aggregate')),
      subject_key TEXT NOT NULL,
      unit TEXT NOT NULL CHECK (unit IN ('verses', 'words', 'characters')),
      used INTEGER NOT NULL CHECK (used >= 0),
      PRIMARY KEY (edition_id, scope, subject_key, unit)
    ) STRICT, WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS verses_by_edition_order ON verses(edition_id, source_order);

    CREATE VIRTUAL TABLE IF NOT EXISTS verse_search USING fts5(
      edition_id UNINDEXED,
      normalized_text,
      tokenize = 'unicode61'
    );
  `);
  const unindexedVerses = database
    .prepare<[], { readonly id: number; readonly edition_id: string; readonly text: string }>(
      `SELECT v.id, v.edition_id, v.text FROM verses v
       WHERE NOT EXISTS (SELECT 1 FROM verse_search s WHERE s.rowid = v.id)`,
    )
    .all();
  const insertSearchText = database.prepare<[number, string, string]>(
    'INSERT OR REPLACE INTO verse_search (rowid, edition_id, normalized_text) VALUES (?, ?, ?)',
  );
  const backfillSearchText = database.transaction(() => {
    for (const verse of unindexedVerses) {
      insertSearchText.run(verse.id, verse.edition_id, normalizeSearchText(verse.text));
    }
  });
  backfillSearchText.immediate();
  return database;
}

export class BibleRepository {
  constructor(private readonly database: Database.Database) {}

  consumeQuotationUsage(input: QuotationUsageInput): boolean {
    if (
      input.editionId.trim().length === 0 ||
      (input.scope === 'per-user' && input.subjectKey.trim().length === 0) ||
      !Number.isSafeInteger(input.maximum) ||
      input.maximum < 1 ||
      !Number.isSafeInteger(input.amount) ||
      input.amount < 1
    ) {
      throw new RangeError('Quotation usage values must be valid positive identifiers and counts.');
    }

    const subjectKey = input.scope === 'aggregate' ? '*' : input.subjectKey;
    const consume = this.database.prepare<
      [string, string, string, string, number, number, number, number]
    >(
      `INSERT INTO quotation_usage (edition_id, scope, subject_key, unit, used)
       SELECT ?, ?, ?, ?, ? WHERE ? <= ?
       ON CONFLICT (edition_id, scope, subject_key, unit)
       DO UPDATE SET used = quotation_usage.used + excluded.used
       WHERE quotation_usage.used + excluded.used <= ?`,
    );
    const transaction = this.database.transaction(() => {
      const result = consume.run(
        input.editionId,
        input.scope,
        subjectKey,
        input.unit,
        input.amount,
        input.amount,
        input.maximum,
        input.maximum,
      );
      return result.changes === 1;
    });
    return transaction.immediate();
  }

  importEdition(manifestInput: unknown, document: ParsedOsisDocument): EditionSummary {
    const validation = validateEditionManifest(manifestInput);
    if (!validation.ok) {
      throw new RepositoryError('invalid_manifest', 'Edition manifest is invalid.');
    }
    const manifest: EditionManifest = validation.value;
    if (
      document.verses.length === 0 ||
      !/^[a-f0-9]{64}$/u.test(document.checksum) ||
      !Number.isSafeInteger(document.bytesRead) ||
      document.bytesRead < 1
    ) {
      throw new RepositoryError('invalid_import', 'Parsed OSIS document metadata is invalid.');
    }

    const importedAt = new Date().toISOString();
    const transaction = this.database.transaction((): EditionSummary => {
      const existing = this.database
        .prepare<[string], { readonly id: string }>('SELECT id FROM editions WHERE id = ?')
        .get(manifest.id);
      if (existing !== undefined) {
        throw new RepositoryError(
          'edition_exists',
          `Edition ${manifest.id} is immutable and already exists.`,
        );
      }

      this.database
        .prepare<[string, string, string, string, string, number, string, string]>(
          `INSERT INTO editions
            (id, title, language, versification, checksum, verse_count, manifest_json, imported_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          manifest.id,
          manifest.title,
          manifest.language,
          manifest.versification,
          document.checksum,
          document.verses.length,
          JSON.stringify(manifest),
          importedAt,
        );

      const insertVerse = this.database.prepare<
        [string, number, string, string, string, string, string]
      >(
        `INSERT INTO verses
          (edition_id, source_order, original_osis_id, osis_ids_json, lookup_ids_json, text, markup_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertReference = this.database.prepare<[string, string, number]>(
        'INSERT INTO verse_references (edition_id, osis_id, verse_id) VALUES (?, ?, ?)',
      );
      const insertSearchText = this.database.prepare<[number, string, string]>(
        'INSERT INTO verse_search (rowid, edition_id, normalized_text) VALUES (?, ?, ?)',
      );
      const seenReferences = new Set<string>();

      document.verses.forEach((verse, expectedOrder) => {
        if (
          verse.sourceOrder !== expectedOrder ||
          verse.osisIds.length === 0 ||
          verse.lookupIds.length === 0 ||
          verse.lookupIds.some((id) => id.length === 0)
        ) {
          throw new RepositoryError('invalid_import', 'Verse order or identifiers are invalid.');
        }
        const inserted = insertVerse.run(
          manifest.id,
          verse.sourceOrder,
          verse.originalOsisId,
          JSON.stringify(verse.osisIds),
          JSON.stringify(verse.lookupIds),
          verse.text,
          JSON.stringify(verse.markup),
        );
        const verseId = Number(inserted.lastInsertRowid);
        insertSearchText.run(verseId, manifest.id, normalizeSearchText(verse.text));
        for (const id of verse.lookupIds) {
          if (seenReferences.has(id)) {
            throw new RepositoryError('invalid_import', `OSIS identifier ${id} is not unique.`);
          }
          seenReferences.add(id);
          insertReference.run(manifest.id, id, verseId);
        }
      });

      return {
        id: manifest.id,
        title: manifest.title,
        language: manifest.language,
        versification: manifest.versification,
        checksum: document.checksum,
        verseCount: document.verses.length,
        importedAt,
      };
    });

    return transaction.immediate();
  }

  listEditions(): readonly EditionSummary[] {
    const rows = this.database
      .prepare<[], EditionRow>(
        `SELECT id, title, language, versification, checksum, verse_count, imported_at, manifest_json
         FROM editions ORDER BY id`,
      )
      .all();
    return rows.map(toEditionSummary);
  }

  getEdition(id: string): EditionManifest | undefined {
    const row = this.database
      .prepare<[string], EditionRow>('SELECT * FROM editions WHERE id = ?')
      .get(id);
    if (row === undefined) return undefined;
    let storedManifest: unknown;
    try {
      storedManifest = JSON.parse(row.manifest_json);
    } catch {
      throw new RepositoryError('database_corrupt', 'Stored edition manifest JSON is malformed.');
    }
    const validation = validateEditionManifest(storedManifest);
    if (!validation.ok) {
      throw new RepositoryError('database_corrupt', 'Stored edition manifest is invalid.');
    }
    return validation.value;
  }

  getPassage(
    editionId: string,
    startOsisId: string,
    endOsisId: string,
    maxVerses: number,
  ): PassageResult {
    if (!Number.isSafeInteger(maxVerses) || maxVerses < 1) {
      throw new RangeError('Passage verse limit must be a positive safe integer.');
    }
    const edition = this.database
      .prepare<[string], { readonly id: string }>('SELECT id FROM editions WHERE id = ?')
      .get(editionId);
    if (edition === undefined) return { ok: false, error: 'edition_not_found' };

    const findReference = this.database.prepare<[string, string], ReferenceRow>(
      `SELECT v.source_order
       FROM verse_references r JOIN verses v ON v.id = r.verse_id
       WHERE r.edition_id = ? AND r.osis_id = ?`,
    );
    const start = findReference.get(editionId, startOsisId);
    if (start === undefined) return { ok: false, error: 'missing_start' };
    const end = findReference.get(editionId, endOsisId);
    if (end === undefined) return { ok: false, error: 'missing_end' };
    if (end.source_order < start.source_order) return { ok: false, error: 'invalid_range' };
    if (end.source_order - start.source_order + 1 > maxVerses) {
      return { ok: false, error: 'range_limit' };
    }

    const rows = this.database
      .prepare<[string, number, number], VerseRow>(
        `SELECT id, source_order, original_osis_id, osis_ids_json, lookup_ids_json, text, markup_json
         FROM verses
         WHERE edition_id = ? AND source_order BETWEEN ? AND ?
         ORDER BY source_order`,
      )
      .all(editionId, start.source_order, end.source_order);
    if (rows.length !== end.source_order - start.source_order + 1) {
      throw new RepositoryError('database_corrupt', 'Stored verse order contains a gap.');
    }
    return { ok: true, verses: rows.map(toStoredVerse) };
  }

  getChapterBounds(
    editionId: string,
    osisChapterId: string,
  ): { readonly firstOsisId: string; readonly lastOsisId: string } | undefined {
    if (!/^[A-Za-z0-9]+\.\d+$/u.test(osisChapterId)) return undefined;
    const prefix = `${osisChapterId}.%`;
    const rows = this.database
      .prepare<[string, string], ChapterReferenceRow>(
        `SELECT r.osis_id, v.source_order
         FROM verse_references r JOIN verses v ON v.id = r.verse_id
         WHERE r.edition_id = ? AND r.osis_id LIKE ?
         ORDER BY v.source_order, r.osis_id`,
      )
      .all(editionId, prefix);
    const first = rows[0];
    const last = rows.at(-1);
    if (first === undefined || last === undefined) return undefined;
    return { firstOsisId: first.osis_id, lastOsisId: last.osis_id };
  }

  listBookIds(editionId: string): readonly string[] {
    const references = this.database
      .prepare<[string], { readonly osis_id: string }>(
        `SELECT r.osis_id
         FROM verse_references r JOIN verses v ON v.id = r.verse_id
         WHERE r.edition_id = ? ORDER BY v.source_order, r.osis_id`,
      )
      .all(editionId);
    const bookIds = new Set<string>();
    for (const reference of references) {
      const book = /^([^.\s]+)\./u.exec(reference.osis_id)?.[1];
      if (book !== undefined) bookIds.add(book);
    }
    return [...bookIds];
  }

  searchVerses(editionId: string, query: string, maxResults: number): readonly StoredVerse[] {
    if (!Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 50) {
      throw new RangeError('Search result limits must be between 1 and 50.');
    }
    const match = toSearchMatchExpression(normalizeSearchQuery(query));
    const rows = this.database
      .prepare<[string, string, number], VerseRow>(
        `SELECT v.id, v.source_order, v.original_osis_id, v.osis_ids_json,
                v.lookup_ids_json, v.text, v.markup_json
         FROM verse_search s JOIN verses v ON v.id = s.rowid
         WHERE s.edition_id = ? AND verse_search MATCH ?
         ORDER BY v.source_order LIMIT ?`,
      )
      .all(editionId, match, maxResults);
    return rows.map(toStoredVerse);
  }
}

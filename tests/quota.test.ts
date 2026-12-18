// SPDX-License-Identifier: GPL-3.0-or-later
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { validateEditionManifest } from '../src/domain/manifest.js';
import { createPersistentQuotationUsageTracker } from '../src/domain/quota.js';
import { BibleRepository, createBibleDatabase } from '../src/storage/sqlite.js';

const connections: Database.Database[] = [];

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
});

function repository(): {
  readonly connection: Database.Database;
  readonly repository: BibleRepository;
} {
  const parsed = validateEditionManifest({
    id: 'quota-edition',
    title: 'Synthetic Quota Edition',
    language: 'en',
    source: 'synthetic fixture',
    versification: 'synthetic-v1',
    rightsHolder: 'Synthetic Rights Holder',
    rightsBasis: 'Synthetic test license',
    evidenceReference: 'test-fixture:manifest',
    attribution: 'Synthetic attribution',
    permissions: {
      read: true,
      quote: true,
      reproduce: false,
      transform: false,
      analyze: true,
      transmit_to_ai: false,
    },
    quotationLimit: { type: 'unknown' },
    usageScope: 'Synthetic test users',
  });
  if (!parsed.ok) throw new Error('Test manifest is invalid');

  const connection = createBibleDatabase(':memory:');
  connections.push(connection);
  const repo = new BibleRepository(connection);
  repo.importEdition(parsed.value, {
    checksum: 'a'.repeat(64),
    bytesRead: 1,
    verses: [
      {
        originalOsisId: 'Gen.1.1',
        osisIds: ['Gen.1.1'],
        lookupIds: ['Gen.1.1'],
        text: 'synthetic',
        markup: [],
        sourceOrder: 0,
      },
    ],
  });
  return { connection, repository: repo };
}

describe('persistent quotation usage tracking', () => {
  it('requires a secret of at least 256 bits for per-user pseudonyms', () => {
    const { repository: repo } = repository();
    expect(() => createPersistentQuotationUsageTracker(repo, new Uint8Array(31))).toThrow(
      RangeError,
    );
  });

  it('enforces user and aggregate totals across tracker instances without storing raw user IDs', () => {
    const { connection, repository: repo } = repository();
    const key = new Uint8Array(32).fill(7);
    const first = createPersistentQuotationUsageTracker(repo, key);
    const second = createPersistentQuotationUsageTracker(repo, key);

    expect(
      first.consume({
        editionId: 'quota-edition',
        subjectId: 'user-sensitive-id',
        scope: 'per-user',
        unit: 'verses',
        maximum: 3,
        amount: 2,
      }),
    ).toBe(true);
    expect(
      second.consume({
        editionId: 'quota-edition',
        subjectId: 'user-sensitive-id',
        scope: 'per-user',
        unit: 'verses',
        maximum: 3,
        amount: 2,
      }),
    ).toBe(false);
    expect(
      second.consume({
        editionId: 'quota-edition',
        subjectId: 'another-user',
        scope: 'per-user',
        unit: 'verses',
        maximum: 3,
        amount: 2,
      }),
    ).toBe(true);

    const stored = connection
      .prepare('SELECT subject_key FROM quotation_usage WHERE scope = ?')
      .all('per-user') as readonly { readonly subject_key: string }[];
    expect(stored).toHaveLength(2);
    expect(stored.some((row) => row.subject_key.includes('user-sensitive-id'))).toBe(false);
    expect(stored.every((row) => /^[a-f0-9]{64}$/u.test(row.subject_key))).toBe(true);

    expect(
      first.consume({
        editionId: 'quota-edition',
        subjectId: 'user-one',
        scope: 'aggregate',
        unit: 'words',
        maximum: 2,
        amount: 2,
      }),
    ).toBe(true);
    expect(
      second.consume({
        editionId: 'quota-edition',
        subjectId: 'user-two',
        scope: 'aggregate',
        unit: 'words',
        maximum: 2,
        amount: 1,
      }),
    ).toBe(false);
  });

  it('rejects invalid counts and identity values before touching the database', () => {
    const { repository: repo } = repository();
    const tracker = createPersistentQuotationUsageTracker(repo, new Uint8Array(32).fill(1));
    expect(() =>
      tracker.consume({
        editionId: 'quota-edition',
        subjectId: ' ',
        scope: 'per-user',
        unit: 'verses',
        maximum: 2,
        amount: 1,
      }),
    ).toThrow(RangeError);
  });
});

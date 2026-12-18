// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { parseReference } from '../src/domain/reference.js';

describe('parseReference', () => {
  it('parses canonical OSIS book and verse identifiers', () => {
    expect(parseReference('Gen.1.1')).toEqual({
      ok: true,
      value: {
        book: 'Gen',
        start: { chapter: 1, verse: 1 },
        startOsisId: 'Gen.1.1',
        endOsisId: 'Gen.1.1',
      },
    });
  });

  it('parses German names and cross-chapter comma notation', () => {
    expect(parseReference('Johannes 3,16-4,2')).toEqual({
      ok: true,
      value: {
        book: 'John',
        start: { chapter: 3, verse: 16 },
        end: { chapter: 4, verse: 2 },
        startOsisId: 'John.3.16',
        endOsisId: 'John.4.2',
      },
    });
  });

  it('supports common English and German book abbreviations', () => {
    expect(parseReference('1 Cor 13:1')).toMatchObject({ ok: true, value: { book: '1Cor' } });
    expect(parseReference('Joh 3,16')).toMatchObject({ ok: true, value: { book: 'John' } });
  });

  it('parses English multi-word aliases and same-chapter ranges', () => {
    expect(parseReference('1 Corinthians 13:1-3')).toEqual({
      ok: true,
      value: {
        book: '1Cor',
        start: { chapter: 13, verse: 1 },
        end: { chapter: 13, verse: 3 },
        startOsisId: '1Cor.13.1',
        endOsisId: '1Cor.13.3',
      },
    });
  });

  it('parses chapter-only and abbreviated range endpoints', () => {
    expect(parseReference('Psalm 23')).toEqual({
      ok: true,
      value: {
        book: 'Ps',
        start: { chapter: 23 },
        startOsisId: 'Ps.23',
        endOsisId: 'Ps.23',
      },
    });
    expect(parseReference('John 3:16-18')).toEqual({
      ok: true,
      value: {
        book: 'John',
        start: { chapter: 3, verse: 16 },
        end: { chapter: 3, verse: 18 },
        startOsisId: 'John.3.16',
        endOsisId: 'John.3.18',
      },
    });
    expect(parseReference('John 3-3')).toMatchObject({
      ok: true,
      value: { start: { chapter: 3 }, end: { chapter: 3 } },
    });
  });

  it('parses explicit same-book OSIS ranges across chapters', () => {
    expect(parseReference('Gen.1.31-Gen.2.2')).toEqual({
      ok: true,
      value: {
        book: 'Gen',
        start: { chapter: 1, verse: 31 },
        end: { chapter: 2, verse: 2 },
        startOsisId: 'Gen.1.31',
        endOsisId: 'Gen.2.2',
      },
    });
  });

  it.each([
    ['', 'empty'],
    ['NotABook 1:1', 'unknown_book'],
    ['John chapter one', 'invalid_syntax'],
    ['John 0:1', 'invalid_syntax'],
    ['John 3:16-2:1', 'invalid_range'],
    ['John 3:16-Matthew 1:1', 'invalid_range'],
    ['John -3', 'invalid_syntax'],
    ['John 3:16-', 'invalid_range'],
    ['John 3:16-15', 'invalid_range'],
    ['John 9007199254740992', 'invalid_syntax'],
    ['John 1:9007199254740992', 'invalid_syntax'],
    ['John 1:1-2-3', 'invalid_range'],
    ['John 1:1-foo', 'invalid_range'],
  ] as const)('rejects invalid input %j with %s', (input, code) => {
    expect(parseReference(input)).toEqual({ ok: false, error: { code } });
  });
});

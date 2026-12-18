// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { normalizeSearchQuery } from '../src/domain/search.js';

describe('search normalization', () => {
  it('folds diacritics in a separate query representation while preserving script', () => {
    expect(normalizeSearchQuery('בְּרֵאשִׁית λόγος')).toBe('בראשית λογος');
  });

  it('rejects empty or oversized queries and punctuation-only text', () => {
    expect(() => normalizeSearchQuery('   ')).toThrow(RangeError);
    expect(() => normalizeSearchQuery('--- …')).toThrow(RangeError);
    expect(() => normalizeSearchQuery('a'.repeat(129))).toThrow(RangeError);
  });
});

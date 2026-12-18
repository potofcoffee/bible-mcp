// SPDX-License-Identifier: GPL-3.0-or-later

const MAX_QUERY_CODE_POINTS = 128;

export function normalizeSearchText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

export function normalizeSearchQuery(input: string): string {
  if (Array.from(input).length > MAX_QUERY_CODE_POINTS) {
    throw new RangeError(
      `Search queries may contain at most ${MAX_QUERY_CODE_POINTS.toString()} characters.`,
    );
  }
  const normalized = normalizeSearchText(input)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (normalized.length === 0)
    throw new RangeError('A search query must contain letters or numbers.');
  return normalized;
}

export function toSearchMatchExpression(normalizedQuery: string): string {
  return normalizedQuery
    .split(' ')
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(' AND ');
}

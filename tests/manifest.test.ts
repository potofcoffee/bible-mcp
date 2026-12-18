// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { validateEditionManifest } from '../src/domain/manifest.js';

const validManifest = {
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
  quotationLimit: { type: 'maximum', amount: 25, unit: 'verses', scope: 'per-request' },
  usageScope: 'Authenticated test users only',
};

describe('validateEditionManifest', () => {
  it('accepts explicit, complete edition rights metadata', () => {
    expect(validateEditionManifest(validManifest)).toEqual({ ok: true, value: validManifest });
  });

  it.each([
    [{ ...validManifest, language: 'not_a_language' }],
    [{ ...validManifest, id: 'contains spaces' }],
    [{ ...validManifest, permissions: { ...validManifest.permissions, read: undefined } }],
    [
      {
        ...validManifest,
        quotationLimit: { type: 'maximum', amount: 0, unit: 'verses', scope: 'per-user' },
      },
    ],
    [{ ...validManifest, quotationLimit: { type: 'unknown', amount: 25 } }],
    [{ ...validManifest, unexpected: 'field' }],
    [null],
  ])('rejects malformed or incomplete manifest data %#', (input) => {
    const result = validateEditionManifest(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });

  it('distinguishes unknown and unlimited quotation rights', () => {
    const unknown = validateEditionManifest({
      ...validManifest,
      quotationLimit: { type: 'unknown' },
    });
    const unlimited = validateEditionManifest({
      ...validManifest,
      quotationLimit: { type: 'unlimited' },
    });

    expect(unknown.ok).toBe(true);
    expect(unlimited.ok).toBe(true);
  });
});

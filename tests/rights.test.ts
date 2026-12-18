// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { validateEditionManifest } from '../src/domain/manifest.js';
import { evaluateEditionRights, parseEditionEntitlements } from '../src/domain/rights.js';

const manifestInput = {
  id: 'edition-one',
  title: 'Synthetic Edition',
  language: 'en',
  source: 'synthetic fixture',
  versification: 'synthetic-v1',
  rightsHolder: 'Synthetic Rights Holder',
  rightsBasis: 'Synthetic test license',
  evidenceReference: 'test-fixture:manifest',
  attribution: 'Synthetic test attribution',
  permissions: {
    read: true,
    quote: true,
    reproduce: false,
    transform: true,
    analyze: true,
    transmit_to_ai: false,
  },
  quotationLimit: { type: 'maximum', amount: 40, unit: 'verses', scope: 'per-request' },
  usageScope: 'Authenticated test users only',
} as const;

function manifest() {
  const parsed = validateEditionManifest(manifestInput);
  if (!parsed.ok) throw new Error('Test manifest is invalid');
  return parsed.value;
}

const user = { id: 'user-1', groups: ['readers'] };
const allPermissions = {
  read: true,
  quote: true,
  reproduce: true,
  transform: true,
  analyze: true,
  transmit_to_ai: true,
};

function grant(overrides: Record<string, unknown> = {}) {
  return {
    editionId: 'edition-one',
    subject: { type: 'user', id: 'user-1' },
    permissions: allPermissions,
    ...overrides,
  };
}

describe('evaluateEditionRights', () => {
  it('parses only complete entitlement records at the configuration boundary', () => {
    expect(parseEditionEntitlements([grant()])).toEqual([grant()]);
    expect(() => parseEditionEntitlements([{ editionId: 'edition-one' }])).toThrow();
  });

  it('intersects user entitlement with edition rights and creates a trusted usage notice', () => {
    expect(evaluateEditionRights(manifest(), user, [grant()], ['read', 'quote'])).toEqual({
      allowed: true,
      reason: 'allowed',
      editionId: 'edition-one',
      attribution: 'Synthetic test attribution',
      permissions: {
        read: true,
        quote: true,
        reproduce: false,
        transform: true,
        analyze: true,
        transmit_to_ai: false,
      },
      quotationLimit: manifestInput.quotationLimit,
      usageNotice:
        'The authenticated user may read and quote Synthetic Edition up to 40 verses per request. Preserve this attribution: Synthetic test attribution.',
    });
  });

  it('denies access when there is no matching user or group entitlement', () => {
    expect(
      evaluateEditionRights(
        manifest(),
        user,
        [grant({ subject: { type: 'user', id: 'other' } })],
        ['read'],
      ),
    ).toMatchObject({
      allowed: false,
      reason: 'no_entitlement',
    });
  });

  it('recognizes group entitlement but never grants permissions the edition forbids', () => {
    const result = evaluateEditionRights(
      manifest(),
      user,
      [grant({ subject: { type: 'group', id: 'readers' } })],
      ['read', 'transmit_to_ai'],
    );
    expect(result).toMatchObject({ allowed: false, reason: 'permission_denied' });
  });

  it('intersects every matching entitlement so overlapping grants cannot elevate rights', () => {
    const result = evaluateEditionRights(
      manifest(),
      user,
      [
        grant(),
        grant({
          subject: { type: 'group', id: 'readers' },
          permissions: { ...allPermissions, quote: false },
        }),
      ],
      ['read', 'quote'],
    );
    expect(result).toMatchObject({ allowed: false, reason: 'permission_denied' });
  });

  it('denies text access for unknown quotation limits and reports explicitly unlimited limits', () => {
    const unknown = validateEditionManifest({
      ...manifestInput,
      quotationLimit: { type: 'unknown' },
    });
    const unlimited = validateEditionManifest({
      ...manifestInput,
      quotationLimit: { type: 'unlimited' },
    });
    if (!unknown.ok || !unlimited.ok) throw new Error('Test manifests are invalid');

    expect(evaluateEditionRights(unknown.value, user, [grant()], ['read', 'quote'])).toMatchObject({
      allowed: false,
      reason: 'unknown_quote_limit',
    });
    const unlimitedResult = evaluateEditionRights(
      unlimited.value,
      user,
      [grant()],
      ['read', 'quote'],
    );
    expect(unlimitedResult).toMatchObject({
      allowed: true,
      quotationLimit: { type: 'unlimited' },
    });
    if (!unlimitedResult.allowed) throw new Error('Unlimited quotation should be allowed.');
    expect(unlimitedResult.usageNotice).toContain('without a quotation limit');
  });

  it('does not disclose text when a user may inspect metadata under unknown quotation rights', () => {
    const unknown = validateEditionManifest({
      ...manifestInput,
      quotationLimit: { type: 'unknown' },
    });
    if (!unknown.ok) throw new Error('Test manifest is invalid');

    const result = evaluateEditionRights(unknown.value, user, [grant()], ['read']);
    expect(result).toMatchObject({ allowed: true, quotationLimit: { type: 'unknown' } });
    if (!result.allowed) throw new Error('Metadata access should remain available.');
    expect(result.usageNotice).toContain('Quotation permissions are unknown');
  });

  it('denies malformed entitlements, invalid users, and empty required capabilities', () => {
    expect(
      evaluateEditionRights(manifest(), user, [{ ...grant(), permissions: {} }], ['read']),
    ).toMatchObject({
      allowed: false,
      reason: 'invalid_policy',
    });
    expect(
      evaluateEditionRights(manifest(), { id: ' ', groups: [] }, [grant()], ['read']),
    ).toMatchObject({
      allowed: false,
      reason: 'invalid_policy',
    });
    expect(evaluateEditionRights(manifest(), user, [grant()], [])).toMatchObject({
      allowed: false,
      reason: 'invalid_policy',
    });
  });
});

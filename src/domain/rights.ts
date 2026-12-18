// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import type { EditionManifest } from './manifest.js';

export const RIGHTS_PERMISSIONS = [
  'read',
  'quote',
  'reproduce',
  'transform',
  'analyze',
  'transmit_to_ai',
] as const;

export type RightsPermission = (typeof RIGHTS_PERMISSIONS)[number];

const nonblankString = z.string().refine((value) => value.trim().length > 0);
const permissionSchema = z
  .object({
    read: z.boolean(),
    quote: z.boolean(),
    reproduce: z.boolean(),
    transform: z.boolean(),
    analyze: z.boolean(),
    transmit_to_ai: z.boolean(),
  })
  .strict();
const userSchema = z.object({ id: nonblankString, groups: z.array(nonblankString) }).strict();
const entitlementSchema = z
  .object({
    editionId: nonblankString,
    subject: z.object({ type: z.enum(['user', 'group']), id: nonblankString }).strict(),
    permissions: permissionSchema,
  })
  .strict();
const entitlementsSchema = z.array(entitlementSchema);
const requiredPermissionsSchema = z.array(z.enum(RIGHTS_PERMISSIONS)).min(1);

export interface AuthenticatedRightsSubject {
  readonly id: string;
  readonly groups: readonly string[];
}

export interface EditionEntitlement {
  readonly editionId: string;
  readonly subject: { readonly type: 'user' | 'group'; readonly id: string };
  readonly permissions: Readonly<Record<RightsPermission, boolean>>;
}

export function parseEditionEntitlements(input: unknown): readonly EditionEntitlement[] {
  return entitlementsSchema.parse(input);
}

export type RightsDenialReason =
  'invalid_policy' | 'no_entitlement' | 'permission_denied' | 'unknown_quote_limit';

export type EditionRightsDecision =
  | { readonly allowed: false; readonly reason: RightsDenialReason }
  | {
      readonly allowed: true;
      readonly reason: 'allowed';
      readonly editionId: string;
      readonly attribution: string;
      readonly permissions: Readonly<Record<RightsPermission, boolean>>;
      readonly quotationLimit: EditionManifest['quotationLimit'];
      readonly usageNotice: string;
    };

function usageNotice(
  manifest: EditionManifest,
  requiredPermissions: readonly RightsPermission[],
): string {
  const permissionNames: Readonly<Record<RightsPermission, string>> = {
    read: 'read',
    quote: 'quote',
    reproduce: 'reproduce',
    transform: 'transform',
    analyze: 'analyze',
    transmit_to_ai: 'transmit to AI',
  };
  const names = requiredPermissions.map((permission) => permissionNames[permission]);
  const capabilities =
    names.length < 3
      ? names.join(' and ')
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
  if (manifest.quotationLimit.type === 'unlimited') {
    return `The authenticated user may ${capabilities} ${manifest.title} without a quotation limit. Preserve this attribution: ${manifest.attribution}.`;
  }
  if (manifest.quotationLimit.type === 'maximum') {
    const { amount, unit, scope } = manifest.quotationLimit;
    const scopeText = scope.replaceAll('-', ' ');
    return `The authenticated user may ${capabilities} ${manifest.title} up to ${amount.toString()} ${unit} ${scopeText}. Preserve this attribution: ${manifest.attribution}.`;
  }
  return `The authenticated user may ${capabilities} ${manifest.title}. Quotation permissions are unknown; do not reproduce this text. Preserve this attribution: ${manifest.attribution}.`;
}

export function evaluateEditionRights(
  manifest: EditionManifest,
  subjectInput: unknown,
  entitlementInputs: readonly unknown[],
  requiredPermissionInputs: readonly unknown[],
): EditionRightsDecision {
  const subject = userSchema.safeParse(subjectInput);
  const entitlements = z.array(entitlementSchema).safeParse(entitlementInputs);
  const requiredPermissions = requiredPermissionsSchema.safeParse(requiredPermissionInputs);
  if (!subject.success || !entitlements.success || !requiredPermissions.success) {
    return { allowed: false, reason: 'invalid_policy' };
  }

  const groups = new Set(subject.data.groups);
  const matching = entitlements.data.filter(
    (entitlement) =>
      entitlement.editionId === manifest.id &&
      ((entitlement.subject.type === 'user' && entitlement.subject.id === subject.data.id) ||
        (entitlement.subject.type === 'group' && groups.has(entitlement.subject.id))),
  );
  if (matching.length === 0) return { allowed: false, reason: 'no_entitlement' };

  const permissions = Object.fromEntries(
    RIGHTS_PERMISSIONS.map((permission) => [
      permission,
      manifest.permissions[permission] &&
        matching.every((entitlement) => entitlement.permissions[permission]),
    ]),
  ) as Record<RightsPermission, boolean>;

  if (!requiredPermissions.data.every((permission) => permissions[permission])) {
    return { allowed: false, reason: 'permission_denied' };
  }
  if (requiredPermissions.data.includes('quote') && manifest.quotationLimit.type === 'unknown') {
    return { allowed: false, reason: 'unknown_quote_limit' };
  }

  return {
    allowed: true,
    reason: 'allowed',
    editionId: manifest.id,
    attribution: manifest.attribution,
    permissions,
    quotationLimit: manifest.quotationLimit,
    usageNotice: usageNotice(manifest, requiredPermissions.data),
  };
}

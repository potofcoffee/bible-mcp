// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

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
const quotationLimitSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('unlimited') }).strict(),
  z.object({ type: z.literal('unknown') }).strict(),
  z
    .object({
      type: z.literal('maximum'),
      amount: z.number().int().positive(),
      unit: z.enum(['words', 'verses', 'characters']),
      scope: z.enum(['per-request', 'per-user', 'aggregate']),
    })
    .strict(),
]);

const editionManifestSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u),
    title: nonblankString,
    language: nonblankString.refine((value) => {
      try {
        return Intl.getCanonicalLocales(value).length === 1;
      } catch {
        return false;
      }
    }),
    source: nonblankString,
    versification: nonblankString,
    rightsHolder: nonblankString,
    rightsBasis: nonblankString,
    evidenceReference: nonblankString,
    attribution: nonblankString,
    permissions: permissionSchema,
    quotationLimit: quotationLimitSchema,
    usageScope: nonblankString,
  })
  .strict();

export type EditionManifest = z.infer<typeof editionManifestSchema>;

export type EditionManifestValidation =
  | { readonly ok: true; readonly value: EditionManifest }
  | {
      readonly ok: false;
      readonly issues: readonly { readonly path: string; readonly message: string }[];
    };

export function validateEditionManifest(input: unknown): EditionManifestValidation {
  const parsed = editionManifestSchema.safeParse(input);
  if (parsed.success) return { ok: true, value: parsed.data };

  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.map((part) => part.toString()).join('.'),
      message: issue.message,
    })),
  };
}

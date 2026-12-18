// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

const identifier = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !/\s/u.test(value));
const mappingSchema = z
  .object({
    fromEdition: identifier,
    toEdition: identifier,
    fromOsisId: identifier,
    toOsisIds: z.array(identifier).min(1).max(8),
  })
  .strict()
  .refine((mapping) => mapping.toOsisIds.length === new Set(mapping.toOsisIds).size);

export interface VersificationMapping {
  readonly fromEdition: string;
  readonly toEdition: string;
  readonly fromOsisId: string;
  readonly toOsisIds: readonly string[];
}

export function parseVersificationMappings(input: unknown): readonly VersificationMapping[] {
  const parsed = z.array(mappingSchema).safeParse(input);
  if (!parsed.success) throw new Error('Versification mappings do not match the required schema.');
  const keys = new Set<string>();
  for (const mapping of parsed.data) {
    const key = `${mapping.fromEdition}\u0000${mapping.toEdition}\u0000${mapping.fromOsisId}`;
    if (keys.has(key))
      throw new Error('Versification mappings contain a duplicate source reference.');
    keys.add(key);
  }
  return parsed.data;
}

export function findVersificationMapping(
  mappings: readonly VersificationMapping[],
  fromEdition: string,
  toEdition: string,
  fromOsisId: string,
): readonly string[] | undefined {
  return mappings.find(
    (mapping) =>
      mapping.fromEdition === fromEdition &&
      mapping.toEdition === toEdition &&
      mapping.fromOsisId === fromOsisId,
  )?.toOsisIds;
}

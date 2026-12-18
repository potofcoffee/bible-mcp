// SPDX-License-Identifier: GPL-3.0-or-later
import type { OsisMarkupEvent } from '../ingest/osis.js';

export interface MorphologyAnnotation {
  readonly text: string;
  readonly lemma?: string;
  readonly morphology?: string;
  readonly attributes: readonly { readonly name: string; readonly value: string }[];
}

interface ActiveWord {
  readonly attributes: readonly { readonly name: string; readonly value: string }[];
  text: string;
  depth: number;
}

export function extractMorphology(
  markup: readonly OsisMarkupEvent[],
): readonly MorphologyAnnotation[] {
  const annotations: MorphologyAnnotation[] = [];
  let active: ActiveWord | undefined;
  for (const event of markup) {
    if (event.kind === 'start') {
      const element = event.element.split(':').at(-1);
      if (element === 'w') {
        if (active !== undefined)
          throw new RangeError('Nested OSIS word elements are unsupported.');
        active = { attributes: event.attributes, text: '', depth: 1 };
      } else if (active !== undefined) {
        active.depth += 1;
      }
    } else if (event.kind === 'end' && active !== undefined) {
      active.depth -= 1;
      if (active.depth === 0) {
        const findAttribute = (name: string) =>
          active?.attributes.find((attribute) => attribute.name.split(':').at(-1) === name)?.value;
        const lemma = findAttribute('lemma');
        const morphology = findAttribute('morph');
        annotations.push({
          text: active.text,
          ...(lemma === undefined ? {} : { lemma }),
          ...(morphology === undefined ? {} : { morphology }),
          attributes: active.attributes,
        });
        active = undefined;
      }
    } else if ((event.kind === 'text' || event.kind === 'cdata') && active !== undefined) {
      active.text += event.text;
    }
  }
  return annotations;
}

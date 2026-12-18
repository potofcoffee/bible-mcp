// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { extractMorphology } from '../src/domain/morphology.js';

describe('OSIS morphology extraction', () => {
  it('returns the original annotated word and its source attributes', () => {
    expect(
      extractMorphology([
        {
          kind: 'start',
          element: 'w',
          attributes: [
            { name: 'lemma', value: 'G3056' },
            { name: 'morph', value: 'T-NSM' },
          ],
        },
        { kind: 'text', text: 'λόγος' },
        { kind: 'end', element: 'w' },
      ]),
    ).toEqual([
      {
        text: 'λόγος',
        lemma: 'G3056',
        morphology: 'T-NSM',
        attributes: [
          { name: 'lemma', value: 'G3056' },
          { name: 'morph', value: 'T-NSM' },
        ],
      },
    ]);
  });

  it('does not invent annotations where no OSIS word markup exists', () => {
    expect(extractMorphology([{ kind: 'text', text: 'plain text' }])).toEqual([]);
  });

  it('retains nested inline markup within an annotated word', () => {
    expect(
      extractMorphology([
        { kind: 'start', element: 'w', attributes: [{ name: 'lemma', value: 'H7225' }] },
        { kind: 'start', element: 'hi', attributes: [] },
        { kind: 'text', text: 'בְּרֵאשִׁית' },
        { kind: 'end', element: 'hi' },
        { kind: 'end', element: 'w' },
      ]),
    ).toMatchObject([{ text: 'בְּרֵאשִׁית', lemma: 'H7225' }]);
  });

  it('rejects nested OSIS word elements instead of guessing their boundaries', () => {
    expect(() =>
      extractMorphology([
        { kind: 'start', element: 'w', attributes: [] },
        { kind: 'start', element: 'w', attributes: [] },
      ]),
    ).toThrow('Nested OSIS word elements are unsupported.');
  });
});

// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  findVersificationMapping,
  parseVersificationMappings,
} from '../src/domain/versification.js';

describe('explicit versification mappings', () => {
  it('resolves only the exact edition pair and source OSIS identifier', () => {
    const mappings = parseVersificationMappings([
      { fromEdition: 'a', toEdition: 'b', fromOsisId: 'Ps.3.1', toOsisIds: ['Ps.3.1', 'Ps.3.2'] },
    ]);
    expect(findVersificationMapping(mappings, 'a', 'b', 'Ps.3.1')).toEqual(['Ps.3.1', 'Ps.3.2']);
    expect(findVersificationMapping(mappings, 'a', 'b', 'Ps.3.2')).toBeUndefined();
    expect(findVersificationMapping(mappings, 'b', 'a', 'Ps.3.1')).toBeUndefined();
  });

  it('preserves explicit many-to-one collisions and rejects duplicate source mappings', () => {
    const mappings = parseVersificationMappings([
      { fromEdition: 'a', toEdition: 'b', fromOsisId: 'Ps.3.1', toOsisIds: ['Ps.3.1'] },
      { fromEdition: 'a', toEdition: 'b', fromOsisId: 'Ps.3.2', toOsisIds: ['Ps.3.1'] },
    ]);
    expect(mappings).toHaveLength(2);
    expect(() => parseVersificationMappings([mappings[0], mappings[0]])).toThrow(
      'duplicate source reference',
    );
  });

  it('rejects empty or repeated target references and unknown fields', () => {
    expect(() =>
      parseVersificationMappings([
        { fromEdition: 'a', toEdition: 'b', fromOsisId: 'Ps.1.1', toOsisIds: [] },
      ]),
    ).toThrow();
    expect(() =>
      parseVersificationMappings([
        { fromEdition: 'a', toEdition: 'b', fromOsisId: 'Ps.1.1', toOsisIds: ['Ps.1.1', 'Ps.1.1'] },
      ]),
    ).toThrow();
    expect(() =>
      parseVersificationMappings([
        {
          fromEdition: 'a',
          toEdition: 'b',
          fromOsisId: 'Ps.1.1',
          toOsisIds: ['Ps.1.1'],
          inferred: true,
        },
      ]),
    ).toThrow();
  });
});

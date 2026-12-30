// SPDX-License-Identifier: GPL-3.0-or-later
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { OsisParseError, parseOsisStream } from '../src/ingest/osis.js';

const namespace = 'http://www.bibletechnologies.net/2003/OSIS/namespace';

function streamXml(xml: string, chunkBytes = Buffer.byteLength(xml)): Readable {
  const bytes = Buffer.from(xml, 'utf8');
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    chunks.push(bytes.subarray(offset, offset + chunkBytes));
  }
  return Readable.from(chunks);
}

const envelope = (contents: string): string =>
  `<osis xmlns="${namespace}"><osisText><div type="book" osisID="Gen">${contents}</div></osisText></osis>`;

describe('parseOsisStream', () => {
  it('parses container verses, keeps Hebrew and Greek code points, and excludes note text', async () => {
    const xml = envelope(
      '<chapter osisID="Gen.1"/><verse osisID="Gen.1.1">בְּרֵאשִׁית <hi type="italic">λόγος</hi><note>private note text</note> τέλος</verse>',
    );
    const parsed = await parseOsisStream(streamXml(xml, 3));

    expect(parsed.verses).toHaveLength(1);
    expect(parsed.verses[0]).toMatchObject({
      originalOsisId: 'Gen.1.1',
      osisIds: ['Gen.1.1'],
      sourceOrder: 0,
      text: 'בְּרֵאשִׁית λόγος τέλος',
    });
    expect(
      parsed.verses[0]?.markup.some((event) => event.kind === 'start' && event.element === 'hi'),
    ).toBe(true);
    expect(
      parsed.verses[0]?.markup.some(
        (event) => event.kind === 'text' && event.text === 'private note text',
      ),
    ).toBe(true);
    expect(parsed.checksum).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('pairs milestone verses and preserves edition source order across chapters', async () => {
    const parsed = await parseOsisStream(
      streamXml(
        envelope(
          '<chapter osisID="Gen.1"/><verse sID="Gen.1.31"/>וַיְהִי־עֶרֶב<verse eID="Gen.1.31"/><chapter osisID="Gen.2"/><verse sID="Gen.2.1"/>בְּרֵאשִׁית<verse eID="Gen.2.1"/>',
        ),
      ),
    );

    expect(parsed.verses.map((verse) => [verse.osisIds[0], verse.sourceOrder, verse.text])).toEqual(
      [
        ['Gen.1.31', 0, 'וַיְהִי־עֶרֶב'],
        ['Gen.2.1', 1, 'בְּרֵאשִׁית'],
      ],
    );
  });

  it('preserves CDATA and expands OSIS range identifiers for endpoint lookup', async () => {
    const parsed = await parseOsisStream(
      streamXml(
        envelope(
          '<verse osisID="Gen.1.1-Gen.1.2">first<![CDATA[ & exact]]></verse><verse osisID="Gen.1.3">last</verse>',
        ),
      ),
    );

    expect(parsed.verses[0]).toMatchObject({
      originalOsisId: 'Gen.1.1-Gen.1.2',
      osisIds: ['Gen.1.1-Gen.1.2'],
      lookupIds: ['Gen.1.1-Gen.1.2', 'Gen.1.1', 'Gen.1.2'],
      text: 'first & exact',
    });
    expect(parsed.verses[0]?.markup).toContainEqual({ kind: 'cdata', text: ' & exact' });
  });

  it('preserves prefixed scholarly attributes without decoding or normalizing their value', async () => {
    const parsed = await parseOsisStream(
      streamXml(
        envelope(
          '<verse osisID="Gen.1.1"><w lemma="strong:G7225" x:lemma="strong:H7225" xmlns:x="urn:scholarly">בְּרֵאשִׁית</w></verse>',
        ),
      ),
    );

    const wordEvent = parsed.verses[0]?.markup.find(
      (event) => event.kind === 'start' && event.element === 'w',
    );
    if (wordEvent === undefined || wordEvent.kind !== 'start') {
      throw new Error('Expected preserved word markup.');
    }
    expect(wordEvent.attributes).toContainEqual({ name: 'lemma', value: 'strong:G7225' });
    expect(wordEvent.attributes).toContainEqual({ name: 'x:lemma', value: 'strong:H7225' });
  });

  it('rejects malformed XML, DTDs, duplicate identifiers, and unpaired milestones', async () => {
    await expect(
      parseOsisStream(streamXml('<osis><verse osisID="Gen.1.1">broken</osis>')),
    ).rejects.toBeInstanceOf(Error);
    await expect(
      parseOsisStream(streamXml('<!DOCTYPE osis SYSTEM "file:///etc/passwd"><osis/>')),
    ).rejects.toMatchObject({ code: 'doctype_forbidden' });
    await expect(
      parseOsisStream(
        streamXml(envelope('<verse osisID="Gen.1.1">a</verse><verse osisID="Gen.1.1">b</verse>')),
      ),
    ).rejects.toMatchObject({ code: 'duplicate_osis_id' });
    await expect(
      parseOsisStream(streamXml(envelope('<verse sID="Gen.1.1"/>text<verse eID="Gen.1.2"/>'))),
    ).rejects.toMatchObject({ code: 'milestone_mismatch' });
    await expect(
      parseOsisStream(streamXml(envelope('<verse osisID="Gen.1.1">&external;</verse>'))),
    ).rejects.toMatchObject({
      code: 'malformed_xml',
    });
    await expect(
      parseOsisStream(streamXml(envelope('<verse eID="Gen.1.1"/>'))),
    ).rejects.toMatchObject({
      code: 'milestone_mismatch',
    });
    await expect(
      parseOsisStream(streamXml(envelope('<verse sID="Gen.1.1"/>'))),
    ).rejects.toMatchObject({
      code: 'milestone_mismatch',
    });
    await expect(parseOsisStream(streamXml(envelope('<verse/>')))).rejects.toMatchObject({
      code: 'unsupported_verse',
    });
    await expect(parseOsisStream(streamXml(envelope('<verse sID=" "/>')))).rejects.toMatchObject({
      code: 'unsupported_verse',
    });
    await expect(parseOsisStream(streamXml(envelope('<verse osisID=" "/>')))).rejects.toMatchObject(
      {
        code: 'unsupported_verse',
      },
    );
    await expect(
      parseOsisStream(streamXml(envelope('<verse sID="Gen.1.1"/><verse sID="Gen.1.2"/>'))),
    ).rejects.toMatchObject({ code: 'unsupported_verse' });
    await expect(
      parseOsisStream(
        streamXml(envelope('<verse osisID="Gen.1.1"><verse osisID="Gen.1.2"/></verse>')),
      ),
    ).rejects.toMatchObject({ code: 'unsupported_verse' });
  });

  it('bounds input bytes and element nesting', async () => {
    const xml = envelope('<verse osisID="Gen.1.1"><hi><em>text</em></hi></verse>');
    await expect(parseOsisStream(streamXml(xml), { maxBytes: 16 })).rejects.toMatchObject({
      code: 'size_limit',
    });
    await expect(parseOsisStream(streamXml(xml), { maxDepth: 3 })).rejects.toMatchObject({
      code: 'depth_limit',
    });
    await expect(
      parseOsisStream(streamXml(envelope('<verse osisID="Gen.1.1">a</verse>')), { maxVerses: 1 }),
    ).resolves.toMatchObject({ verses: [{ osisIds: ['Gen.1.1'] }] });
    await expect(
      parseOsisStream(
        streamXml(envelope('<verse osisID="Gen.1.1">a</verse><verse osisID="Gen.1.2">b</verse>')),
        { maxVerses: 1 },
      ),
    ).rejects.toMatchObject({ code: 'verse_limit' });
  });

  it('skips metadata headers, titles and front matter outside verses', async () => {
    const xml = `<osis xmlns="${namespace}"><osisText>
      <header><work><title>Edition title</title><rights>Copyright notice</rights></work></header>
      <div type="front"><titlePage><p>Title page text</p></titlePage><div type="x-license"><title>License</title><p>License text</p></div></div>
      <div type="book" osisID="Gen"><title type="main">Genesis</title><chapter osisID="Gen.1"><title>Chapter One</title><verse osisID="Gen.1.1">In the beginning</verse></chapter></div>
    </osisText></osis>`;
    const parsed = await parseOsisStream(streamXml(xml, 7));

    expect(parsed.verses).toHaveLength(1);
    expect(parsed.verses[0]).toMatchObject({
      osisIds: ['Gen.1.1'],
      text: 'In the beginning',
    });
  });

  it('rejects unexpected non-whitespace text outside a verse', async () => {
    await expect(
      parseOsisStream(streamXml(envelope('<p>Unsupported heading</p>'))),
    ).rejects.toBeInstanceOf(OsisParseError);
    await expect(
      parseOsisStream(streamXml(envelope('<p>Unsupported heading</p>'))),
    ).rejects.toMatchObject({ code: 'unsupported_text' });
  });

  it('requires OSIS elements to use the OSIS namespace', async () => {
    await expect(
      parseOsisStream(
        streamXml(
          '<wrong:osis xmlns:wrong="urn:wrong"><wrong:verse osisID="Gen.1.1">x</wrong:verse></wrong:osis>',
        ),
      ),
    ).rejects.toMatchObject({ code: 'unsupported_namespace' });
    await expect(parseOsisStream(streamXml('<osis><osisText/></osis>'))).rejects.toMatchObject({
      code: 'unsupported_namespace',
    });
    await expect(
      parseOsisStream(
        streamXml(
          `<osis xmlns="${namespace}"><osisText><foreign:verse xmlns:foreign="urn:wrong" osisID="Gen.1.1">x</foreign:verse></osisText></osis>`,
        ),
      ),
    ).rejects.toMatchObject({ code: 'unsupported_namespace' });
  });

  it('rejects invalid limits, documents without verses, and invalid roots', async () => {
    await expect(
      parseOsisStream(streamXml(envelope('<verse osisID="Gen.1.1">x</verse>')), { maxBytes: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      parseOsisStream(streamXml(envelope('<verse osisID="Gen.1.1">x</verse>')), { maxDepth: -1 }),
    ).rejects.toThrow(RangeError);
    await expect(
      parseOsisStream(streamXml(envelope('<verse osisID="Gen.1.1">x</verse>')), {
        maxVerses: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toThrow(RangeError);
    await expect(parseOsisStream(streamXml(envelope('')))).rejects.toMatchObject({
      code: 'missing_verse',
    });
    await expect(parseOsisStream(streamXml('<root/>'))).rejects.toMatchObject({
      code: 'missing_root',
    });
  });

  it('rejects non-whitespace CDATA outside a verse without discarding it', async () => {
    await expect(
      parseOsisStream(streamXml(envelope('<p><![CDATA[unmapped text]]></p>'))),
    ).rejects.toMatchObject({ code: 'unsupported_text' });
  });
});

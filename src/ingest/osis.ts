// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import sax from 'sax';
import type { QualifiedTag, Tag } from 'sax';

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 128;
const DEFAULT_MAX_VERSES = 1_000_000;
const OSIS_NAMESPACE = 'http://www.bibletechnologies.net/2003/OSIS/namespace';
const createParser: typeof sax.parser = sax.parser;

export type OsisParseErrorCode =
  | 'malformed_xml'
  | 'doctype_forbidden'
  | 'size_limit'
  | 'depth_limit'
  | 'verse_limit'
  | 'missing_root'
  | 'unsupported_namespace'
  | 'missing_verse'
  | 'unsupported_text'
  | 'unsupported_verse'
  | 'milestone_mismatch'
  | 'duplicate_osis_id';

export class OsisParseError extends Error {
  constructor(
    readonly code: OsisParseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'OsisParseError';
  }
}

export type OsisMarkupEvent =
  | {
      readonly kind: 'start';
      readonly element: string;
      readonly attributes: readonly { readonly name: string; readonly value: string }[];
    }
  | { readonly kind: 'end'; readonly element: string }
  | { readonly kind: 'text' | 'cdata'; readonly text: string };

export interface OsisVerse {
  readonly originalOsisId: string;
  readonly osisIds: readonly string[];
  readonly lookupIds: readonly string[];
  readonly text: string;
  readonly markup: readonly OsisMarkupEvent[];
  readonly sourceOrder: number;
}

export interface ParsedOsisDocument {
  readonly verses: readonly OsisVerse[];
  readonly checksum: string;
  readonly bytesRead: number;
}

export interface OsisParseOptions {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly maxVerses?: number;
}

interface ActiveVerse {
  readonly originalOsisId: string;
  readonly osisIds: readonly string[];
  readonly lookupIds: readonly string[];
  readonly kind: 'container' | 'milestone';
  text: string;
  readonly markup: OsisMarkupEvent[];
}

interface ElementFrame {
  readonly element: string;
  verseRole: 'container' | 'start-marker' | 'end-marker' | undefined;
  readonly isNote: boolean;
  readonly isMetadata: boolean;
}

function localName(tag: Tag | QualifiedTag): string {
  return 'local' in tag ? tag.local : (tag.name.split(':').at(-1) ?? tag.name);
}

function getAttribute(tag: Tag | QualifiedTag, name: string): string | undefined {
  const attribute = tag.attributes[name];
  if (attribute === undefined) return undefined;
  return typeof attribute === 'string' ? attribute : attribute.value;
}

function getAttributes(
  tag: Tag | QualifiedTag,
): readonly { readonly name: string; readonly value: string }[] {
  return Object.keys(tag.attributes).flatMap((name) => {
    const value = getAttribute(tag, name);
    return value === undefined ? [] : [{ name, value }];
  });
}

function splitIds(value: string): readonly string[] {
  return value
    .trim()
    .split(/\s+/u)
    .filter((part) => part.length > 0);
}

function expandLookupIds(osisIds: readonly string[]): readonly string[] {
  const lookupIds = new Set<string>();
  for (const id of osisIds) {
    lookupIds.add(id);
    const range = /^(.+)-(.+)$/u.exec(id);
    const first = range?.[1];
    const last = range?.[2];
    if (first !== undefined && last !== undefined) {
      lookupIds.add(first);
      lookupIds.add(last);
    }
  }
  return [...lookupIds];
}

function parseError(code: OsisParseErrorCode, message: string): OsisParseError {
  return new OsisParseError(code, message);
}

export async function parseOsisStream(
  source: AsyncIterable<Uint8Array>,
  options: OsisParseOptions = {},
): Promise<ParsedOsisDocument> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxVerses = options.maxVerses ?? DEFAULT_MAX_VERSES;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    !Number.isSafeInteger(maxDepth) ||
    maxDepth < 1 ||
    !Number.isSafeInteger(maxVerses) ||
    maxVerses < 1
  ) {
    throw new RangeError('OSIS parser limits must be positive safe integers');
  }

  const verses: OsisVerse[] = [];
  const identifiers = new Set<string>();
  const frames: ElementFrame[] = [];
  const checksum = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  const parser = createParser(true, { xmlns: true });
  let activeVerse: ActiveVerse | undefined;
  let noteDepth = 0;
  let metadataDepth = 0;
  let depth = 0;
  let bytesRead = 0;
  let rootSeen = false;

  const finalizeVerse = (): void => {
    if (activeVerse === undefined) {
      throw parseError('unsupported_verse', 'Encountered a verse end without an active verse.');
    }
    if (verses.length >= maxVerses) {
      throw parseError(
        'verse_limit',
        `OSIS input exceeds the ${maxVerses.toString()} verse limit.`,
      );
    }
    for (const id of activeVerse.lookupIds) {
      if (identifiers.has(id)) {
        throw parseError('duplicate_osis_id', `Duplicate OSIS verse identifier: ${id}`);
      }
      identifiers.add(id);
    }
    verses.push({
      originalOsisId: activeVerse.originalOsisId,
      osisIds: activeVerse.osisIds,
      lookupIds: activeVerse.lookupIds,
      text: activeVerse.text,
      markup: activeVerse.markup,
      sourceOrder: verses.length,
    });
    activeVerse = undefined;
  };

  parser.onerror = (error) => {
    throw parseError(
      'malformed_xml',
      `Malformed OSIS XML at line ${parser.line.toString()}: ${error.message}`,
    );
  };
  parser.ondoctype = () => {
    throw parseError(
      'doctype_forbidden',
      'OSIS DTD declarations and external entities are forbidden.',
    );
  };
  parser.onopentag = (tag) => {
    depth += 1;
    if (depth > maxDepth) {
      throw parseError(
        'depth_limit',
        `OSIS XML nesting exceeds the ${maxDepth.toString()} level limit.`,
      );
    }
    const element = localName(tag);
    if (depth === 1) {
      if (rootSeen || element !== 'osis') {
        throw parseError('missing_root', 'The XML document root must be <osis>.');
      }
      if (!('uri' in tag) || tag.uri !== OSIS_NAMESPACE) {
        throw parseError('unsupported_namespace', 'The OSIS root must use the OSIS XML namespace.');
      }
      rootSeen = true;
    }
    if (
      ['osisText', 'div', 'chapter', 'verse'].includes(element) &&
      (!('uri' in tag) || tag.uri !== OSIS_NAMESPACE)
    ) {
      throw parseError(
        'unsupported_namespace',
        `Element <${element}> is outside the OSIS XML namespace.`,
      );
    }

    const isMetadata =
      element === 'header' ||
      element === 'title' ||
      element === 'titlePage' ||
      (element === 'div' && getAttribute(tag, 'type') === 'front');
    const frame: ElementFrame = {
      element,
      verseRole: undefined,
      isNote: element === 'note',
      isMetadata,
    };
    if (frame.isNote) noteDepth += 1;
    if (isMetadata) metadataDepth += 1;

    if (element === 'verse') {
      const startId = getAttribute(tag, 'sID');
      const endId = getAttribute(tag, 'eID');
      const osisId = getAttribute(tag, 'osisID');
      if (startId !== undefined) {
        if (activeVerse !== undefined) {
          throw parseError(
            'unsupported_verse',
            'A verse milestone started before the previous verse ended.',
          );
        }
        const osisIds = splitIds(startId);
        if (osisIds.length === 0)
          throw parseError('unsupported_verse', 'Verse milestone sID is empty.');
        activeVerse = {
          originalOsisId: startId,
          osisIds,
          lookupIds: expandLookupIds(osisIds),
          kind: 'milestone',
          text: '',
          markup: [],
        };
        frame.verseRole = 'start-marker';
      } else if (endId !== undefined) {
        if (
          activeVerse === undefined ||
          activeVerse.kind !== 'milestone' ||
          activeVerse.originalOsisId !== endId
        ) {
          throw parseError(
            'milestone_mismatch',
            `Verse milestone eID does not match an active sID: ${endId}`,
          );
        }
        frame.verseRole = 'end-marker';
        finalizeVerse();
      } else if (osisId !== undefined) {
        if (activeVerse !== undefined) {
          throw parseError(
            'unsupported_verse',
            'Nested or overlapping container verses are unsupported.',
          );
        }
        const osisIds = splitIds(osisId);
        if (osisIds.length === 0)
          throw parseError('unsupported_verse', 'Container verse osisID is empty.');
        activeVerse = {
          originalOsisId: osisId,
          osisIds,
          lookupIds: expandLookupIds(osisIds),
          kind: 'container',
          text: '',
          markup: [{ kind: 'start', element, attributes: getAttributes(tag) }],
        };
        frame.verseRole = 'container';
      } else {
        throw parseError('unsupported_verse', 'A verse element requires osisID, sID, or eID.');
      }
    } else if (activeVerse !== undefined) {
      activeVerse.markup.push({ kind: 'start', element: tag.name, attributes: getAttributes(tag) });
    }
    frames.push(frame);
  };
  parser.onclosetag = (elementName) => {
    const frame = frames.pop();
    if (frame === undefined) throw parseError('malformed_xml', 'Unexpected closing XML element.');
    if (frame.verseRole === 'container') {
      activeVerse?.markup.push({ kind: 'end', element: 'verse' });
      finalizeVerse();
    } else if (frame.verseRole === undefined && activeVerse !== undefined) {
      activeVerse.markup.push({ kind: 'end', element: elementName });
    }
    if (frame.isNote) noteDepth -= 1;
    if (frame.isMetadata) metadataDepth -= 1;
    depth -= 1;
  };
  parser.ontext = (text) => {
    if (activeVerse === undefined) {
      if (text.trim().length > 0 && metadataDepth === 0) {
        throw parseError(
          'unsupported_text',
          'Non-verse text occurs outside a verse; import was stopped to avoid text loss.',
        );
      }
      return;
    }
    activeVerse.markup.push({ kind: 'text', text });
    if (noteDepth === 0) activeVerse.text += text;
  };
  parser.oncdata = (text) => {
    if (activeVerse === undefined) {
      if (text.trim().length > 0 && metadataDepth === 0) {
        throw parseError(
          'unsupported_text',
          'CDATA text occurs outside a verse; import was stopped to avoid text loss.',
        );
      }
      return;
    }
    activeVerse.markup.push({ kind: 'cdata', text });
    if (noteDepth === 0) activeVerse.text += text;
  };

  try {
    for await (const chunk of source) {
      bytesRead += chunk.byteLength;
      if (bytesRead > maxBytes) {
        throw parseError('size_limit', `OSIS input exceeds the ${maxBytes.toString()} byte limit.`);
      }
      checksum.update(chunk);
      parser.write(decoder.write(chunk));
    }
    parser.write(decoder.end());
    parser.close();
  } catch (error) {
    if (error instanceof OsisParseError) throw error;
    const message = error instanceof Error ? error.message : 'Unknown XML parser error.';
    throw parseError('malformed_xml', message);
  }

  if (activeVerse !== undefined) {
    throw parseError('milestone_mismatch', `Verse ${activeVerse.originalOsisId} did not end.`);
  }
  if (verses.length === 0) throw parseError('missing_verse', 'OSIS document contains no verses.');

  return { verses, checksum: checksum.digest('hex'), bytesRead };
}

// SPDX-License-Identifier: GPL-3.0-or-later

const bookDefinitions = [
  ['Gen', 'Genesis', 'Gen', '1. Mose', '1 Mose'],
  ['Exod', 'Exodus', 'Exod', '2. Mose', '2 Mose'],
  ['Lev', 'Leviticus', 'Lev', '3. Mose', '3 Mose'],
  ['Num', 'Numbers', 'Num', '4. Mose', '4 Mose'],
  ['Deut', 'Deuteronomy', 'Deut', '5. Mose', '5 Mose'],
  ['Josh', 'Joshua', 'Josh', 'Josua'],
  ['Judg', 'Judges', 'Judg', 'Richter'],
  ['Ruth', 'Ruth', 'Rut'],
  ['1Sam', '1 Samuel', '1Sam', '1. Samuel'],
  ['2Sam', '2 Samuel', '2Sam', '2. Samuel'],
  ['1Kgs', '1 Kings', '1Kgs', '1. Könige', '1 Könige'],
  ['2Kgs', '2 Kings', '2Kgs', '2. Könige', '2 Könige'],
  ['1Chr', '1 Chronicles', '1Chr', '1. Chronik'],
  ['2Chr', '2 Chronicles', '2Chr', '2. Chronik'],
  ['Ezra', 'Ezra', 'Esra'],
  ['Neh', 'Nehemiah', 'Neh', 'Nehemia'],
  ['Esth', 'Esther', 'Esth', 'Ester'],
  ['Job', 'Job', 'Hiob'],
  ['Ps', 'Psalm', 'Psalms', 'Ps', 'Psa', 'Psalmen'],
  ['Prov', 'Proverbs', 'Prov', 'Sprüche'],
  ['Eccl', 'Ecclesiastes', 'Eccl', 'Prediger', 'Kohelet'],
  ['Song', 'Song of Songs', 'Song', 'Song of Solomon', 'Hoheslied'],
  ['Isa', 'Isaiah', 'Isa', 'Jesaja'],
  ['Jer', 'Jeremiah', 'Jer', 'Jeremia'],
  ['Lam', 'Lamentations', 'Lam', 'Klagelieder'],
  ['Ezek', 'Ezekiel', 'Ezek', 'Hesekiel', 'Ezechiel'],
  ['Dan', 'Daniel', 'Dan'],
  ['Hos', 'Hosea', 'Hos'],
  ['Joel', 'Joel'],
  ['Amos', 'Amos'],
  ['Obad', 'Obadiah', 'Obad', 'Obadja'],
  ['Jonah', 'Jonah', 'Jona'],
  ['Mic', 'Micah', 'Mic', 'Micha'],
  ['Nah', 'Nahum', 'Nah'],
  ['Hab', 'Habakkuk', 'Hab', 'Habakuk'],
  ['Zeph', 'Zephaniah', 'Zeph', 'Zefanja'],
  ['Hag', 'Haggai', 'Hag', 'Haggai'],
  ['Zech', 'Zechariah', 'Zech', 'Sacharja'],
  ['Mal', 'Malachi', 'Mal', 'Maleachi'],
  ['Matt', 'Matthew', 'Matt', 'Matthäus', 'Matthaeus'],
  ['Mark', 'Mark', 'Mk', 'Markus'],
  ['Luke', 'Luke', 'Lk', 'Lukas'],
  ['John', 'John', 'Jn', 'Joh', 'Johannes'],
  ['Acts', 'Acts', 'Apostelgeschichte', 'Apg'],
  ['Rom', 'Romans', 'Rom', 'Römer', 'Roemer'],
  ['1Cor', '1 Corinthians', '1Cor', '1. Korinther', '1 Cor', '1Kor'],
  ['2Cor', '2 Corinthians', '2Cor', '2. Korinther', '2 Cor', '2Kor'],
  ['Gal', 'Galatians', 'Gal', 'Galater'],
  ['Eph', 'Ephesians', 'Eph', 'Epheser'],
  ['Phil', 'Philippians', 'Phil', 'Philipper'],
  ['Col', 'Colossians', 'Col', 'Kolosser'],
  ['1Thess', '1 Thessalonians', '1Thess', '1. Thessalonicher'],
  ['2Thess', '2 Thessalonians', '2Thess', '2. Thessalonicher'],
  ['1Tim', '1 Timothy', '1Tim', '1. Timotheus'],
  ['2Tim', '2 Timothy', '2Tim', '2. Timotheus'],
  ['Titus', 'Titus'],
  ['Phlm', 'Philemon', 'Phlm', 'Philemon'],
  ['Heb', 'Hebrews', 'Heb', 'Hebräer', 'Hebraeer'],
  ['Jas', 'James', 'Jas', 'Jakobus'],
  ['1Pet', '1 Peter', '1Pet', '1. Petrus', '1 Pet', '1Petr'],
  ['2Pet', '2 Peter', '2Pet', '2. Petrus', '2 Pet', '2Petr'],
  ['1John', '1 John', '1John', '1. Johannes'],
  ['2John', '2 John', '2John', '2. Johannes'],
  ['3John', '3 John', '3John', '3. Johannes'],
  ['Jude', 'Jude'],
  ['Rev', 'Revelation', 'Rev', 'Offenbarung', 'Offb'],
  ['Tob', 'Tobit'],
  ['Jdt', 'Judith'],
  ['AddEsth', 'Additions to Esther'],
  ['Wis', 'Wisdom', 'Wisdom of Solomon', 'Weisheit'],
  ['Sir', 'Sirach', 'Ecclesiasticus'],
  ['Bar', 'Baruch'],
  ['EpJer', 'Epistle of Jeremiah', 'Letter of Jeremiah'],
  ['PrAzar', 'Prayer of Azariah'],
  ['Sus', 'Susanna'],
  ['Bel', 'Bel and the Dragon'],
  ['1Macc', '1 Maccabees', '1. Makkabäer'],
  ['2Macc', '2 Maccabees', '2. Makkabäer'],
  ['3Macc', '3 Maccabees'],
  ['4Macc', '4 Maccabees'],
  ['1Esd', '1 Esdras'],
  ['2Esd', '2 Esdras'],
  ['PrMan', 'Prayer of Manasseh'],
  ['Ps151', 'Psalm 151'],
] as const;

type BookId = (typeof bookDefinitions)[number][0];

export interface ReferenceCoordinate {
  readonly chapter: number;
  readonly verse?: number;
}

export interface ParsedReference {
  readonly book: BookId;
  readonly start: ReferenceCoordinate;
  readonly end?: ReferenceCoordinate;
  readonly startOsisId: string;
  readonly endOsisId: string;
}

export type ReferenceErrorCode = 'empty' | 'unknown_book' | 'invalid_syntax' | 'invalid_range';

export type ReferenceParseResult =
  | { readonly ok: true; readonly value: ParsedReference }
  | { readonly ok: false; readonly error: { readonly code: ReferenceErrorCode } };

interface Alias {
  readonly book: BookId;
  readonly text: string;
}

const aliases: readonly Alias[] = bookDefinitions
  .flatMap(([book, ...names]) => names.map((text): Alias => ({ book, text })))
  .sort((left, right) => right.text.length - left.text.length);

function findBook(
  input: string,
): { readonly book: BookId; readonly remainder: string } | undefined {
  const lowerInput = input.toLowerCase();
  const matches = aliases.filter((alias) => {
    const aliasText = alias.text.toLowerCase();
    if (!lowerInput.startsWith(aliasText)) return false;
    const boundary = input.charAt(alias.text.length);
    return boundary === '' || /[\s.,]/u.test(boundary);
  });
  const match = matches[0];
  if (match === undefined) return undefined;
  return {
    book: match.book,
    remainder: input.slice(match.text.length).replace(/^[\s.]+/u, ''),
  };
}

function parseCoordinate(input: string): ReferenceCoordinate | undefined {
  const match = /^(\d+)(?:\s*[:.,]\s*(\d+))?$/u.exec(input.trim());
  if (match === null) return undefined;
  const chapter = Number(match[1]);
  if (!Number.isSafeInteger(chapter) || chapter < 1) return undefined;
  const verseText = match[2];
  if (verseText === undefined) return { chapter };
  const verse = Number(verseText);
  if (!Number.isSafeInteger(verse) || verse < 1) return undefined;
  return { chapter, verse };
}

function coordinateToOsisId(book: BookId, coordinate: ReferenceCoordinate): string {
  return coordinate.verse === undefined
    ? `${book}.${coordinate.chapter.toString()}`
    : `${book}.${coordinate.chapter.toString()}.${coordinate.verse.toString()}`;
}

function isBefore(left: ReferenceCoordinate, right: ReferenceCoordinate): boolean {
  if (left.chapter !== right.chapter) return left.chapter < right.chapter;
  if (left.verse === undefined || right.verse === undefined) return false;
  return left.verse < right.verse;
}

export function parseReference(input: string): ReferenceParseResult {
  const trimmed = input.trim().replace(/\s+/gu, ' ');
  if (trimmed.length === 0) return { ok: false, error: { code: 'empty' } };

  const foundBook = findBook(trimmed);
  if (foundBook === undefined) return { ok: false, error: { code: 'unknown_book' } };

  const rangeParts = foundBook.remainder.split(/[-–—]/u);
  if (rangeParts.length > 2) return { ok: false, error: { code: 'invalid_range' } };
  const firstText = rangeParts[0];
  if (firstText === undefined || firstText.length === 0) {
    return { ok: false, error: { code: 'invalid_syntax' } };
  }
  const start = parseCoordinate(firstText);
  if (start === undefined) return { ok: false, error: { code: 'invalid_syntax' } };

  if (rangeParts.length === 1) {
    const osisId = coordinateToOsisId(foundBook.book, start);
    return {
      ok: true,
      value: { book: foundBook.book, start, startOsisId: osisId, endOsisId: osisId },
    };
  }

  const rawEnd = rangeParts[1]?.trim();
  if (rawEnd === undefined || rawEnd.length === 0) {
    return { ok: false, error: { code: 'invalid_range' } };
  }
  const endBook = findBook(rawEnd);
  if (endBook !== undefined && endBook.book !== foundBook.book) {
    return { ok: false, error: { code: 'invalid_range' } };
  }
  const endText = endBook?.remainder ?? rawEnd;
  const parsedEnd = parseCoordinate(endText);
  if (parsedEnd === undefined) return { ok: false, error: { code: 'invalid_range' } };

  let end = parsedEnd;
  if (parsedEnd.verse === undefined && start.verse !== undefined) {
    end = { chapter: start.chapter, verse: parsedEnd.chapter };
  }
  if (isBefore(end, start)) return { ok: false, error: { code: 'invalid_range' } };

  return {
    ok: true,
    value: {
      book: foundBook.book,
      start,
      end,
      startOsisId: coordinateToOsisId(foundBook.book, start),
      endOsisId: coordinateToOsisId(foundBook.book, end),
    },
  };
}

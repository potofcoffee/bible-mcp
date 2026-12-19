// SPDX-License-Identifier: GPL-3.0-or-later
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { EditionManifest } from '../domain/manifest.js';
import { parseReference } from '../domain/reference.js';
import { extractMorphology } from '../domain/morphology.js';
import { normalizeSearchQuery } from '../domain/search.js';
import { findVersificationMapping } from '../domain/versification.js';
import type { VersificationMapping } from '../domain/versification.js';
import type { AuthenticatedRightsSubject, EditionEntitlement } from '../domain/rights.js';
import { evaluateEditionRights } from '../domain/rights.js';
import type { QuotationUsageTracker } from '../domain/quota.js';
import type { SermonArchiveReader } from '../archive/reader.js';
import type { BibleRepository, EditionSummary, StoredVerse } from '../storage/sqlite.js';

const MAX_PASSAGE_VERSES = 100;

export interface BibleMcpServerOptions {
  readonly repository: BibleRepository;
  readonly subject: AuthenticatedRightsSubject;
  readonly entitlements: readonly EditionEntitlement[];
  readonly versificationMappings?: readonly VersificationMapping[];
  readonly usageTracker?: QuotationUsageTracker;
  readonly sermonArchiveReader?: SermonArchiveReader;
  readonly scope?: string;
}

interface PassageOutput {
  readonly version: string;
  readonly normalizedReference: { readonly startOsisId: string; readonly endOsisId: string };
  readonly verses: readonly {
    readonly osis_id: string;
    readonly text: string;
    readonly source_order: number;
    readonly markup?: StoredVerse['markup'];
    readonly morphology?: ReturnType<typeof extractMorphology>;
  }[];
  readonly rights: EditionManifest['permissions'];
  readonly attribution: string;
  readonly quotation_limit: EditionManifest['quotationLimit'];
  readonly usage_notice: string;
}

type PassageOperation =
  | { readonly ok: true; readonly output: PassageOutput; readonly plainText: string }
  | { readonly ok: false; readonly error: string };

function resultText(text: string, structuredContent?: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(structuredContent === undefined ? {} : { structuredContent }),
  };
}

function errorText(text: string) {
  return { ...resultText(text), isError: true };
}

function wordCount(verses: readonly StoredVerse[]): number {
  return verses.reduce((count, verse) => {
    const words = verse.text
      .trim()
      .split(/\s+/u)
      .filter((word) => word.length > 0);
    return count + words.length;
  }, 0);
}

function characterCount(verses: readonly StoredVerse[]): number {
  return verses.reduce((count, verse) => count + Array.from(verse.text).length, 0);
}

function withinQuotationLimit(
  manifest: EditionManifest,
  subject: AuthenticatedRightsSubject,
  verses: readonly StoredVerse[],
  usageTracker: QuotationUsageTracker | undefined,
): boolean {
  const limit = manifest.quotationLimit;
  if (limit.type === 'unknown') return false;
  if (limit.type === 'unlimited') return verses.length <= MAX_PASSAGE_VERSES;
  const used =
    limit.unit === 'verses'
      ? verses.length
      : limit.unit === 'words'
        ? wordCount(verses)
        : characterCount(verses);
  if (verses.length > MAX_PASSAGE_VERSES) return false;
  if (limit.scope === 'per-request') return used <= limit.amount;
  if (usageTracker === undefined) return false;
  return usageTracker.consume({
    editionId: manifest.id,
    subjectId: subject.id,
    scope: limit.scope,
    unit: limit.unit,
    maximum: limit.amount,
    amount: used,
  });
}

function plainPassageText(
  manifest: EditionManifest,
  reference: string,
  verses: readonly StoredVerse[],
  notice: string,
): string {
  const body = verses.map((verse) => `${verse.originalOsisId} ${verse.text}`).join('\n');
  return `${manifest.title} · ${reference}\n${body}\n\n${manifest.attribution}\n${notice}`;
}

type ResolvedPassage =
  | {
      readonly ok: true;
      readonly startOsisId: string;
      readonly endOsisId: string;
      readonly verses: readonly StoredVerse[];
    }
  | {
      readonly ok: false;
      readonly error: 'invalid_reference' | 'missing_reference' | 'range_limit';
    };

function resolvePassage(
  repository: BibleRepository,
  version: string,
  reference: string,
): ResolvedPassage {
  const parsed = parseReference(reference);
  if (!parsed.ok) return { ok: false, error: 'invalid_reference' };
  let startOsisId = parsed.value.startOsisId;
  let endOsisId = parsed.value.endOsisId;
  if (parsed.value.start.verse === undefined) {
    const bounds = repository.getChapterBounds(version, startOsisId);
    if (bounds === undefined) return { ok: false, error: 'missing_reference' };
    startOsisId = bounds.firstOsisId;
    if (parsed.value.end === undefined) endOsisId = bounds.lastOsisId;
  }
  if (parsed.value.end !== undefined && parsed.value.end.verse === undefined) {
    const bounds = repository.getChapterBounds(
      version,
      `${parsed.value.book}.${parsed.value.end.chapter.toString()}`,
    );
    if (bounds === undefined) return { ok: false, error: 'missing_reference' };
    endOsisId = bounds.lastOsisId;
  }
  const passage = repository.getPassage(version, startOsisId, endOsisId, MAX_PASSAGE_VERSES);
  if (!passage.ok) {
    return {
      ok: false,
      error: passage.error === 'range_limit' ? 'range_limit' : 'missing_reference',
    };
  }
  return { ok: true, startOsisId, endOsisId, verses: passage.verses };
}

function getPassageOutput(
  repository: BibleRepository,
  subject: AuthenticatedRightsSubject,
  entitlements: readonly EditionEntitlement[],
  usageTracker: QuotationUsageTracker | undefined,
  version: string,
  reference: string,
  detail: 'plain' | 'markup' | 'morphology' = 'plain',
): PassageOperation {
  const manifest = repository.getEdition(version);
  if (manifest === undefined) return { ok: false, error: 'unavailable' };
  const requiredPermissions =
    detail === 'morphology'
      ? (['read', 'quote', 'analyze', 'transmit_to_ai'] as const)
      : (['read', 'quote', 'transmit_to_ai'] as const);
  const rights = evaluateEditionRights(manifest, subject, entitlements, requiredPermissions);
  if (!rights.allowed) return { ok: false, error: 'unavailable' };

  const passage = resolvePassage(repository, version, reference);
  if (!passage.ok) return { ok: false, error: passage.error };
  if (!withinQuotationLimit(manifest, subject, passage.verses, usageTracker)) {
    return { ok: false, error: 'quotation_limit' };
  }

  const output: PassageOutput = {
    version,
    normalizedReference: {
      startOsisId: passage.startOsisId,
      endOsisId: passage.endOsisId,
    },
    verses: passage.verses.map((verse) => ({
      osis_id: verse.originalOsisId,
      text: verse.text,
      source_order: verse.sourceOrder,
      ...(detail === 'markup' ? { markup: verse.markup } : {}),
      ...(detail === 'morphology' ? { morphology: extractMorphology(verse.markup) } : {}),
    })),
    rights: rights.permissions,
    attribution: rights.attribution,
    quotation_limit: rights.quotationLimit,
    usage_notice: rights.usageNotice,
  };
  return {
    ok: true,
    output,
    plainText: plainPassageText(manifest, reference, passage.verses, rights.usageNotice),
  };
}

function safeEdition(
  repository: BibleRepository,
  subject: AuthenticatedRightsSubject,
  entitlements: readonly EditionEntitlement[],
  version: string,
): { readonly summary: EditionSummary; readonly manifest: EditionManifest } | undefined {
  const manifest = repository.getEdition(version);
  if (manifest === undefined) return undefined;
  const rights = evaluateEditionRights(manifest, subject, entitlements, ['read']);
  if (!rights.allowed) return undefined;
  const summary = repository.listEditions().find((edition) => edition.id === version);
  return summary === undefined ? undefined : { summary, manifest };
}

export function createBibleMcpServer(options: BibleMcpServerOptions): McpServer {
  const { repository, subject, entitlements, usageTracker, sermonArchiveReader } = options;
  const versificationMappings = options.versificationMappings ?? [];
  const securityMeta = {
    securitySchemes: [{ type: 'oauth2', scopes: [options.scope ?? 'bible:read'] }],
  };
  const server = new McpServer({ name: 'bible-mcp', version: '0.1.0' });
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    'get_sermon_archive',
    {
      description:
        'Fetch and pass through the configured sermon archive as UTF-8 text without interpreting it.',
      annotations: { ...readOnly, openWorldHint: true },
      _meta: securityMeta,
    },
    async () => {
      if (sermonArchiveReader === undefined) {
        return errorText('The sermon archive is not configured.');
      }
      try {
        const archive = await sermonArchiveReader();
        return {
          content: [{ type: 'text' as const, text: archive.content }],
          structuredContent: { source_url: archive.sourceUrl },
        };
      } catch {
        return errorText('The sermon archive is unavailable.');
      }
    },
  );

  server.registerTool(
    'list_versions',
    {
      description: 'List Bible editions available to the authenticated user.',
      annotations: readOnly,
      _meta: securityMeta,
    },
    () => {
      const versions = repository.listEditions().flatMap((summary) => {
        const accessible = safeEdition(repository, subject, entitlements, summary.id);
        return accessible === undefined ? [] : [accessible.summary];
      });
      return resultText(
        versions.map((edition) => `${edition.id}: ${edition.title}`).join('\n') ||
          'No editions are available.',
        { versions },
      );
    },
  );

  server.registerTool(
    'list_books',
    {
      description: 'List OSIS book identifiers present in an edition available to the user.',
      inputSchema: { version: z.string().min(1).max(64) },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version }) => {
      if (safeEdition(repository, subject, entitlements, version) === undefined) {
        return errorText('The requested edition is unavailable.');
      }
      const books = repository.listBookIds(version);
      return resultText(books.join('\n') || 'No books are available.', { version, books });
    },
  );

  server.registerTool(
    'resolve_reference',
    {
      description:
        'Resolve a reference against edition-specific OSIS identifiers without returning verse text.',
      inputSchema: { version: z.string().min(1).max(64), reference: z.string().min(1).max(200) },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version, reference }) => {
      if (safeEdition(repository, subject, entitlements, version) === undefined) {
        return errorText('The requested edition is unavailable.');
      }
      const passage = resolvePassage(repository, version, reference);
      if (!passage.ok) return errorText('The requested reference is unavailable.');
      const references = passage.verses.map((verse) => ({
        osis_id: verse.originalOsisId,
        source_order: verse.sourceOrder,
      }));
      return resultText(references.map((item) => item.osis_id).join('\n'), {
        version,
        reference,
        normalizedReference: {
          startOsisId: passage.startOsisId,
          endOsisId: passage.endOsisId,
        },
        references,
      });
    },
  );

  server.registerTool(
    'get_version_info',
    {
      description: 'Get metadata for an edition available to the authenticated user.',
      inputSchema: { version: z.string().min(1).max(64) },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version }) => {
      const accessible = safeEdition(repository, subject, entitlements, version);
      if (accessible === undefined) return errorText('The requested edition is unavailable.');
      const rights = evaluateEditionRights(accessible.manifest, subject, entitlements, ['read']);
      if (!rights.allowed) return errorText('The requested edition is unavailable.');
      const info = {
        ...accessible.summary,
        language: accessible.manifest.language,
        source: accessible.manifest.source,
        rights: rights.permissions,
        attribution: rights.attribution,
        usage_notice: rights.usageNotice,
      };
      return resultText(
        `${info.title} (${info.id})\n${info.attribution}\n${info.usage_notice}`,
        info,
      );
    },
  );

  server.registerTool(
    'get_verse',
    {
      description: 'Retrieve one verse with edition-specific rights and attribution.',
      inputSchema: { version: z.string().min(1).max(64), reference: z.string().min(1).max(200) },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version, reference }) => {
      const parsed = parseReference(reference);
      if (
        !parsed.ok ||
        parsed.value.start.verse === undefined ||
        parsed.value.startOsisId !== parsed.value.endOsisId
      ) {
        return errorText('The reference is invalid for a single verse.');
      }
      return getPassageToolResult(
        repository,
        subject,
        entitlements,
        usageTracker,
        version,
        reference,
      );
    },
  );

  server.registerTool(
    'get_passage',
    {
      description:
        'Retrieve an ordered verse passage without silent truncation or edition substitution.',
      inputSchema: { version: z.string().min(1).max(64), reference: z.string().min(1).max(200) },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version, reference }) =>
      getPassageToolResult(repository, subject, entitlements, usageTracker, version, reference),
  );

  server.registerTool(
    'get_passages',
    {
      description: 'Retrieve several references as one bounded, rights-checked request.',
      inputSchema: {
        version: z.string().min(1).max(64),
        references: z.array(z.string().min(1).max(200)).min(1).max(10),
      },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version, references }) => {
      const manifest = repository.getEdition(version);
      if (manifest === undefined) return errorText('The requested edition is unavailable.');
      const rights = evaluateEditionRights(manifest, subject, entitlements, [
        'read',
        'quote',
        'transmit_to_ai',
      ]);
      if (!rights.allowed) return errorText('The requested edition is unavailable.');
      const passages = references.map((reference) =>
        resolvePassage(repository, version, reference),
      );
      const invalid = passages.find(
        (passage): passage is Extract<ResolvedPassage, { readonly ok: false }> => !passage.ok,
      );
      if (invalid !== undefined) {
        return errorText(
          invalid.error === 'invalid_reference'
            ? 'A requested reference is invalid.'
            : invalid.error === 'range_limit'
              ? 'A requested range exceeds the server response limit.'
              : 'A requested reference is unavailable.',
        );
      }
      const allVerses = passages.flatMap((passage) => (passage.ok ? passage.verses : []));
      if (allVerses.length > MAX_PASSAGE_VERSES) {
        return errorText('The combined request exceeds the server response limit.');
      }
      if (!withinQuotationLimit(manifest, subject, allVerses, usageTracker)) {
        return errorText('The combined request exceeds the edition quotation limit.');
      }
      const results = passages.map((passage, index) => {
        if (!passage.ok) return undefined;
        return {
          reference: references[index] ?? '',
          normalizedReference: {
            startOsisId: passage.startOsisId,
            endOsisId: passage.endOsisId,
          },
          verses: passage.verses.map((verse) => ({
            osis_id: verse.originalOsisId,
            text: verse.text,
            source_order: verse.sourceOrder,
          })),
        };
      });
      const passagesFound = results.flatMap((result) => (result === undefined ? [] : [result]));
      const text = `${passagesFound
        .map(
          (passage) =>
            `${passage.reference}\n${passage.verses.map((verse) => `${verse.osis_id} ${verse.text}`).join('\n')}`,
        )
        .join('\n\n')}\n\n${rights.attribution}\n${rights.usageNotice}`;
      return resultText(text, {
        version,
        passages: passagesFound,
        rights: rights.permissions,
        attribution: rights.attribution,
        quotation_limit: rights.quotationLimit,
        usage_notice: rights.usageNotice,
      });
    },
  );

  server.registerTool(
    'get_formatted_passage',
    {
      description: 'Retrieve a passage with its original ordered OSIS markup events.',
      inputSchema: { version: z.string().min(1).max(64), reference: z.string().min(1).max(200) },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version, reference }) =>
      getPassageToolResult(
        repository,
        subject,
        entitlements,
        usageTracker,
        version,
        reference,
        'markup',
      ),
  );

  server.registerTool(
    'get_morphology',
    {
      description: 'Return source word-level OSIS morphology annotations without inferring data.',
      inputSchema: { version: z.string().min(1).max(64), reference: z.string().min(1).max(200) },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version, reference }) =>
      getPassageToolResult(
        repository,
        subject,
        entitlements,
        usageTracker,
        version,
        reference,
        'morphology',
      ),
  );

  server.registerTool(
    'search_verses',
    {
      description: 'Search normalized text while returning the original source Unicode.',
      inputSchema: {
        version: z.string().min(1).max(64),
        query: z.string().min(1).max(128),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ version, query, limit }) => {
      const manifest = repository.getEdition(version);
      if (manifest === undefined) return errorText('The requested edition is unavailable.');
      const rights = evaluateEditionRights(manifest, subject, entitlements, [
        'read',
        'quote',
        'analyze',
        'transmit_to_ai',
      ]);
      if (!rights.allowed) return errorText('The requested edition is unavailable.');
      let normalizedQuery: string;
      try {
        normalizedQuery = normalizeSearchQuery(query);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return errorText('The search query is invalid.');
      }
      const results = repository.searchVerses(version, query, limit);
      if (results.length > 0 && !withinQuotationLimit(manifest, subject, results, usageTracker)) {
        return errorText('The requested search results exceed the edition quotation limit.');
      }
      const structured = {
        version,
        query: normalizedQuery,
        results: results.map((verse) => ({
          osis_id: verse.originalOsisId,
          text: verse.text,
          source_order: verse.sourceOrder,
        })),
        rights: rights.permissions,
        attribution: rights.attribution,
        quotation_limit: rights.quotationLimit,
        usage_notice: rights.usageNotice,
      };
      const text =
        results.length === 0
          ? `No matching verses.\n\n${rights.attribution}\n${rights.usageNotice}`
          : `${results.map((verse) => `${verse.originalOsisId} ${verse.text}`).join('\n')}\n\n${rights.attribution}\n${rights.usageNotice}`;
      return resultText(text, structured);
    },
  );

  server.registerTool(
    'compare_editions',
    {
      description:
        'Compare two editions only through explicit administrator-provided OSIS mappings.',
      inputSchema: {
        fromVersion: z.string().min(1).max(64),
        toVersion: z.string().min(1).max(64),
        reference: z.string().min(1).max(200),
      },
      annotations: readOnly,
      _meta: securityMeta,
    },
    ({ fromVersion, toVersion, reference }) => {
      if (fromVersion === toVersion) return errorText('Choose two different editions to compare.');
      const sourceManifest = repository.getEdition(fromVersion);
      const targetManifest = repository.getEdition(toVersion);
      if (sourceManifest === undefined || targetManifest === undefined) {
        return errorText('The requested editions are unavailable.');
      }
      const sourceRights = evaluateEditionRights(sourceManifest, subject, entitlements, [
        'read',
        'quote',
        'transmit_to_ai',
      ]);
      const targetRights = evaluateEditionRights(targetManifest, subject, entitlements, [
        'read',
        'quote',
        'transmit_to_ai',
      ]);
      if (!sourceRights.allowed || !targetRights.allowed) {
        return errorText('The requested editions are unavailable.');
      }
      const source = resolvePassage(repository, fromVersion, reference);
      if (!source.ok) return errorText('The requested reference is unavailable.');
      const targetPassages = source.verses.map((verse) => {
        const targetIds = findVersificationMapping(
          versificationMappings,
          fromVersion,
          toVersion,
          verse.originalOsisId,
        );
        if (targetIds === undefined) return undefined;
        const verses = targetIds.map((targetId) =>
          repository.getPassage(toVersion, targetId, targetId, 8),
        );
        if (verses.some((passage) => !passage.ok)) return undefined;
        return verses.flatMap((passage) => (passage.ok ? passage.verses : []));
      });
      if (targetPassages.some((passage) => passage === undefined)) {
        return errorText('The explicit versification map does not cover the requested reference.');
      }
      const targetVerses = targetPassages.flatMap((passage) => passage ?? []);
      if (
        !withinQuotationLimit(sourceManifest, subject, source.verses, usageTracker) ||
        !withinQuotationLimit(targetManifest, subject, targetVerses, usageTracker)
      ) {
        return errorText('The requested comparison exceeds an edition quotation limit.');
      }
      const comparisons = source.verses.map((verse, index) => ({
        source: { osis_id: verse.originalOsisId, text: verse.text },
        targets: (targetPassages[index] ?? []).map((target) => ({
          osis_id: target.originalOsisId,
          text: target.text,
        })),
      }));
      const structured = {
        fromVersion,
        toVersion,
        reference,
        comparisons,
        rights: { source: sourceRights.permissions, target: targetRights.permissions },
        quotation_limit: {
          source: sourceRights.quotationLimit,
          target: targetRights.quotationLimit,
        },
        attribution: { source: sourceRights.attribution, target: targetRights.attribution },
        usage_notice: { source: sourceRights.usageNotice, target: targetRights.usageNotice },
      };
      const text = comparisons
        .map(
          ({ source: original, targets }) =>
            `${original.osis_id} [${fromVersion}]: ${original.text}\n${targets.map((target) => `${target.osis_id} [${toVersion}]: ${target.text}`).join('\n')}`,
        )
        .join('\n\n');
      return resultText(
        `${text}\n\n${sourceRights.attribution}\n${targetRights.attribution}\n${sourceRights.usageNotice}\n${targetRights.usageNotice}`,
        structured,
      );
    },
  );

  return server;
}

function getPassageToolResult(
  repository: BibleRepository,
  subject: AuthenticatedRightsSubject,
  entitlements: readonly EditionEntitlement[],
  usageTracker: QuotationUsageTracker | undefined,
  version: string,
  reference: string,
  detail: 'plain' | 'markup' | 'morphology' = 'plain',
) {
  const result = getPassageOutput(
    repository,
    subject,
    entitlements,
    usageTracker,
    version,
    reference,
    detail,
  );
  if (!result.ok) {
    const message =
      result.error === 'invalid_reference'
        ? 'The reference is invalid.'
        : result.error === 'missing_reference'
          ? 'The requested reference is unavailable.'
          : result.error === 'range_limit'
            ? 'The requested range exceeds the server response limit.'
            : result.error === 'quotation_limit'
              ? 'The requested passage exceeds the edition quotation limit.'
              : 'The requested edition or reference is unavailable.';
    return errorText(message);
  }
  return resultText(result.plainText, { ...result.output });
}

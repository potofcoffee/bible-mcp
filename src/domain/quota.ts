// SPDX-License-Identifier: GPL-3.0-or-later
import { createHmac } from 'node:crypto';
import type { BibleRepository } from '../storage/sqlite.js';

export interface QuotationUsageRequest {
  readonly editionId: string;
  readonly subjectId: string;
  readonly scope: 'per-user' | 'aggregate';
  readonly unit: 'verses' | 'words' | 'characters';
  readonly maximum: number;
  readonly amount: number;
}

export interface QuotationUsageTracker {
  consume(request: QuotationUsageRequest): boolean;
}

export function createPersistentQuotationUsageTracker(
  repository: BibleRepository,
  hmacKey: Uint8Array,
): QuotationUsageTracker {
  if (hmacKey.byteLength < 32) {
    throw new RangeError('Quotation usage HMAC key must contain at least 32 bytes.');
  }

  return {
    consume(request) {
      if (
        request.editionId.trim().length === 0 ||
        request.subjectId.trim().length === 0 ||
        !Number.isSafeInteger(request.maximum) ||
        request.maximum < 1 ||
        !Number.isSafeInteger(request.amount) ||
        request.amount < 1
      ) {
        throw new RangeError('Quotation usage request contains invalid identifiers or counts.');
      }
      const subjectKey =
        request.scope === 'aggregate'
          ? '*'
          : createHmac('sha256', hmacKey).update(request.subjectId, 'utf8').digest('hex');
      return repository.consumeQuotationUsage({
        editionId: request.editionId,
        scope: request.scope,
        subjectKey,
        unit: request.unit,
        maximum: request.maximum,
        amount: request.amount,
      });
    },
  };
}

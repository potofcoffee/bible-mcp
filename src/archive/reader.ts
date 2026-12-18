// SPDX-License-Identifier: GPL-3.0-or-later

const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const ARCHIVE_TIMEOUT_MS = 10_000;

export interface SermonArchiveDocument {
  readonly sourceUrl: string;
  readonly content: string;
}

export type SermonArchiveReader = () => Promise<SermonArchiveDocument>;

function parseArchiveUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error('ARCHIVE_URL must be an absolute HTTPS URL.', { cause: error });
  }
  if (url.protocol !== 'https:') {
    throw new Error('ARCHIVE_URL must be an absolute HTTPS URL.');
  }
  if (url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) {
    throw new Error('ARCHIVE_URL must not contain credentials or a fragment.');
  }
  return url;
}

async function readBoundedBody(response: Response): Promise<Uint8Array> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > MAX_ARCHIVE_BYTES) {
    throw new Error('The sermon archive exceeds the maximum supported size.');
  }
  const body: unknown = Reflect.get(response, 'body');
  if (!isByteStream(body)) throw new Error('The sermon archive returned no content.');

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ARCHIVE_BYTES) {
        await reader.cancel();
        throw new Error('The sermon archive exceeds the maximum supported size.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function isByteStream(body: unknown): body is ReadableStream<Uint8Array> {
  return body instanceof ReadableStream;
}

export function createSermonArchiveReader(
  configuredUrl: string | undefined,
  fetcher: typeof fetch = fetch,
): SermonArchiveReader | undefined {
  const value = configuredUrl?.trim() ?? '';
  if (value.length === 0) return undefined;
  const url = parseArchiveUrl(value);

  return async () => {
    let response: Response;
    try {
      response = await fetcher(url.href, {
        headers: { accept: 'text/plain' },
        redirect: 'error',
        signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error('The sermon archive could not be reached.', { cause: error });
    }
    if (!response.ok) throw new Error('The sermon archive returned an unsuccessful response.');

    const bytes = await readBoundedBody(response);
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error('The sermon archive is not valid UTF-8 text.', { cause: error });
      }
      throw error;
    }
    return { sourceUrl: url.href, content };
  };
}

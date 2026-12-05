import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { type Commands } from './commands';
import { ApiError, type Api, id } from './http';
import { UploadParallelism } from './upload-parallelism';

export function analysisScenarioLabel(scenario: 1 | 2): string {
  return scenario === 1 ? 'Проверка по каталогу' : 'Первичный и углублённый разбор';
}

export type Receipt = {
  analysisScenario?: 1 | 2;
  analysisBaseReviewId?: string | null;
  receiptId: string; number: number; sealed: boolean; inventoryOpen: boolean;
  source?: string; createdAt?: string;
};
export type Part = { number: number; offset: number; length: number; sha256: string };
export type Finalization = 'queued' | 'waiting' | 'failed';
export type Upload = {
  uploadId: string; occurrenceId: string; status: string; size: number; sha256: string;
  partSize: number; expiresAt: string; confirmedBytes: number; parts?: Part[];
  parallelParts?: number; backgroundFinalization?: boolean; finalization?: Finalization | null;
};
export type Occurrence = {
  occurrenceId: string; relativePath: string; parentOccurrenceId?: string;
  importId?: string; status: string; inventoryPending: boolean; restriction?: string;
  mediaType?: string; documentId?: string; versionId?: string; originalId?: string;
  size?: number; sha256?: string;
};
export type ManifestMode = 'once' | 'open';
export type NewInput = { itemId: string; scopeIds?: string[] } & (
  { kind: 'link'; url: string } |
  { kind: 'file'; relativePath: string; size: number; sha256: string; mediaType?: string }
);
export type ManifestItem = {
  itemId: string; kind: 'file' | 'archive' | 'link'; relativePath: string | null; status: string;
  size: number | null; sha256: string | null; confirmedBytes: number; reason: string | null;
  uploadId: string | null; importId: string | null; occurrenceId: string | null; expiresAt: string | null;
  canRetry: boolean; finalization?: Finalization | null;
};
export type Manifest = { mode: ManifestMode; version: number; items: ManifestItem[] };
export type Inventory = Receipt & {
  projectId: string;
  manifest?: Manifest | null;
  uploads: Upload[]; occurrences: Occurrence[];
  imports: { importId: string; status: string; reason?: string }[];
};
export type Capabilities = {
  analysisScenarios?: (1 | 2)[];
  defaultAnalysisScenario?: 1 | 2;
  analysisBases?: { id: string; number: number; createdAt: string }[];
  partSize?: number; maxReceiptBytes?: number; uploadTtlSeconds?: number;
  archiveFormats?: string[]; archiveIsolationConfigured?: boolean; channels?: string[];
};
export type UploadProgress = (value: { phase: 'hashing' | 'transfer' | 'retrying' | 'waiting' | 'finalizing'; bytes: number; total: number }) => void;

export function receiptPath(receiptId: string) {
  return '/api/receipts/' + id(receiptId);
}

export function relativePath(file: File) {
  return file.webkitRelativePath || file.name;
}

export async function fileChecksum(file: Blob, signal: AbortSignal, onProgress: UploadProgress) {
  const hash = sha256.create();
  const blockSize = 2 * 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += blockSize) {
    signal.throwIfAborted();
    const end = Math.min(offset + blockSize, file.size);
    hash.update(new Uint8Array(await file.slice(offset, end).arrayBuffer()));
    onProgress({ phase: 'hashing', bytes: end, total: file.size });
  }
  signal.throwIfAborted();
  return bytesToHex(hash.digest());
}

const transientUploadStatuses = [408, 429, 499, 500, 502, 503, 504];

function samePart(server: Part, expected: Part) {
  return server.number === expected.number && server.offset === expected.offset
    && server.length === expected.length && server.sha256 === expected.sha256;
}

function transientUploadError(error: unknown) {
  return error instanceof ApiError
    ? transientUploadStatuses.includes(error.status) || (error.status === 409 && error.code === 'upload_busy')
    : error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
}

async function sendPart(
  api: Api, path: string, expected: Part, piece: Blob, signal: AbortSignal,
  upload: Upload, parallelism: UploadParallelism, onRetry: (waiting: boolean) => void,
) {
  // Allow for slow uplinks. The server identifies a part by upload ID, number and checksum.
  const timeout = Math.max(180_000, 30_000 + Math.ceil(piece.size / (32 * 1024)) * 1_000);
  for (let attempt = 1; ; attempt++) {
    const generation = await parallelism.acquire(signal);
    const attemptId = crypto.randomUUID();
    try {
      await api.response(path + '/parts/' + expected.number, {
        method: 'PUT', body: piece, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        headers: { 'Content-Type': 'application/octet-stream', 'X-Part-SHA256': expected.sha256,
          'X-Upload-Attempt': attemptId,
          ...(upload.backgroundFinalization && { 'X-Upload-Finalization': 'background' }) },
      });
      parallelism.accepted(piece.size, generation);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (!transientUploadError(error)) throw error;
      parallelism.retry();
    } finally {
      parallelism.release();
    }
    // Stop holding a sending slot while reconciling an uncertain PUT.
    for (let probe = 0; ; probe++) {
      signal.throwIfAborted();
      if (Date.now() >= Date.parse(upload.expiresAt)) {
        throw new Error('Срок докачки истёк. Откройте квитанцию для повторной передачи.');
      }
      let status: Upload;
      try {
        status = await api.json<Upload>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
      } catch (statusError) {
        signal.throwIfAborted();
        if (!transientUploadError(statusError)) throw statusError;
        onRetry(true);
        await retryDelay(attempt + probe, signal);
        continue;
      }
      const saved = status.parts?.find(part => part.number === expected.number);
      if (saved) {
        if (!samePart(saved, expected)) throw new Error('Подтверждённая часть не совпадает с выбранным файлом.');
        return;
      }
      if (status.status !== 'uploading') throw new Error('Передача в этом состоянии недоступна.');
      onRetry(attempt >= 3);
      await retryDelay(attempt, signal);
      break;
    }
  }
}

async function retryDelay(attempt: number, signal: AbortSignal) {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(Math.min(attempt, 15) * 1_000)]);
  if (!wait.aborted) await new Promise<void>(resolve => wait.addEventListener('abort', () => resolve(), { once: true }));
  signal.throwIfAborted();
}

export async function sendFile(options: {
  api: Api; commands: Commands; receiptId: string; file: File; scopeId?: string;
  previous?: Upload; replacements?: string; checksum?: string; signal: AbortSignal; onProgress: UploadProgress;
  remember: (uploadId: string) => void;
}) {
  const { api, commands, file, scopeId, signal, onProgress, previous, receiptId, replacements, remember } = options;
  const checksum = options.checksum ?? await fileChecksum(file, signal, onProgress);
  const active = previous ?? await commands.send<Upload>(receiptPath(receiptId) + '/uploads', 'POST', {
    relativePath: relativePath(file), size: file.size, sha256: checksum,
    mediaType: file.type || undefined, scopeIds: scopeId ? [scopeId] : undefined,
    replacesVersionId: replacements || undefined,
  }, undefined, signal);
  remember(active.uploadId);
  const path = '/api/uploads/' + id(active.uploadId);
  const confirmed = await api.json<Upload>(path, { signal });
  if (confirmed.sha256 !== checksum || confirmed.size !== file.size) {
    throw new Error('Выбранный файл отличается от объявленного оригинала.');
  }
  if (confirmed.status === 'complete') {
    onProgress({ phase: 'transfer', bytes: file.size, total: file.size });
    return;
  }
  if (confirmed.status !== 'uploading' || !Number.isSafeInteger(confirmed.partSize) || confirmed.partSize <= 0) {
    throw new Error('Передача в этом состоянии недоступна.');
  }

  const parts = new Map((confirmed.parts ?? []).map((part) => [part.number, part]));
  const retries = new Map<number, boolean>();
  const failed = new AbortController();
  const transferSignal = AbortSignal.any([signal, failed.signal]);
  const parallelism = new UploadParallelism(confirmed.parallelParts);
  let transferred = confirmed.confirmedBytes;
  let nextPart = 1;
  const partCount = Math.ceil(file.size / confirmed.partSize);
  const reportTransfer = () => {
    const phase = [...retries.values()].includes(true) ? 'waiting' : retries.size ? 'retrying' : 'transfer';
    onProgress({ phase, bytes: transferred, total: file.size });
  };
  async function transferParts() {
    while (nextPart <= partCount) {
      transferSignal.throwIfAborted();
      const number = nextPart++;
      const offset = (number - 1) * confirmed.partSize;
      const length = Math.min(confirmed.partSize, file.size - offset);
      const piece = file.slice(offset, offset + length);
      const partHash = bytesToHex(sha256(new Uint8Array(await piece.arrayBuffer())));
      const expected = { number, offset, length, sha256: partHash };
      const existing = parts.get(number);
      if (existing) {
        if (!samePart(existing, expected)) {
          throw new Error('Подтверждённая часть не совпадает с выбранным файлом.');
        }
        continue;
      }
      await sendPart(api, path, expected, piece, transferSignal, confirmed, parallelism, waiting => {
        retries.set(number, waiting);
        reportTransfer();
      });
      retries.delete(number);
      transferred += length;
      reportTransfer();
    }
  }
  reportTransfer();
  const transfers = Array.from({ length: Math.min(parallelism.maximum, partCount) }, transferParts);
  try {
    await Promise.all(transfers);
  } catch (error) {
    failed.abort(error);
    await Promise.allSettled(transfers);
    throw error;
  }
  onProgress({ phase: 'finalizing', bytes: transferred, total: file.size });
  if (!confirmed.backgroundFinalization) {
    await commands.send(path + '/complete', 'POST', {}, undefined, signal);
  } else if (confirmed.confirmedBytes === file.size) {
    // Empty files and fully transferred legacy uploads have no pending PUT to enqueue work.
    await commands.send(path + '/finalize', 'POST', {}, undefined, signal);
  }
}

export function itemPath(receiptId: string, itemId: string) {
  return receiptPath(receiptId) + '/manifest/' + id(itemId);
}

export async function sendManifestFile(options: {
  api: Api; commands: Commands; receiptId: string; item: ManifestItem; file: File; checksum: string;
  signal: AbortSignal; onProgress: UploadProgress;
}) {
  const { commands, receiptId, item, file, checksum, signal } = options;
  if (relativePath(file) !== item.relativePath || file.size !== item.size || checksum !== item.sha256) {
    throw new Error('Выбранный файл отличается от объявленного оригинала.');
  }
  const upload = await commands.send<Upload>(itemPath(receiptId, item.itemId) + '/upload', 'POST', {
    restartUploadId: item.status === 'expired' ? item.uploadId : undefined,
  }, undefined, signal);
  await sendFile({ ...options, previous: upload, remember: () => {} });
}

// A receipt id is enough to recover a committed declaration after loss of the
// response. File handles, checksums and public share URLs stay out of localStorage.
export function pendingReceipt(projectId: string, receiptId?: string | null): string {
  const key = 'facade:intake:pending:' + projectId;
  try {
    if (receiptId === null) localStorage.removeItem(key);
    else if (receiptId) localStorage.setItem(key, receiptId);
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

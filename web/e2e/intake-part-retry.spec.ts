import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { Commands } from '../src/lib/commands';
import { Api, ApiError } from '../src/lib/http';
import { sendFile, type Upload, type UploadProgress } from '../src/lib/intake';

const checksum = (text: string) => createHash('sha256').update(text).digest('hex');
const file = new File(['ABCD'], 'sample.zip');

function fixture(put: (signal: AbortSignal, upload: Upload) => Promise<Response>) {
  const upload: Upload = {
    uploadId: 'upload', occurrenceId: 'item', status: 'uploading',
    size: 4, sha256: checksum('ABCD'), partSize: 2,
    expiresAt: '2026-12-09T14:28:00Z', confirmedBytes: 2,
    parts: [{ number: 1, offset: 0, length: 2, sha256: checksum('AB') }],
  };
  const api = new Api(() => {});
  const sent: { path: string; hash: string | null; body: string }[] = [];
  const attempts: (string | null)[] = [];
  const progress: Parameters<UploadProgress>[0][] = [];
  let completed = 0;
  api.json = async <T>() => upload as T;
  api.response = async (path, options) => {
    if (!(options?.body instanceof Blob) || !options.signal) throw new Error('Expected an upload part');
    const headers = new Headers(options.headers);
    sent.push({ path, hash: headers.get('X-Part-SHA256'), body: await options.body.text() });
    attempts.push(headers.get('X-Upload-Attempt'));
    return put(options.signal, upload);
  };
  api.mutate = async <T>() => {
    completed++;
    return {} as T;
  };
  const transfer = (signal = new AbortController().signal) => sendFile({
    api, commands: new Commands(() => api), receiptId: 'receipt', file, previous: upload,
    checksum: upload.sha256, onProgress: (event) => progress.push(event), remember: () => {}, signal,
  });
  return { transfer, sent, attempts, progress, completed: () => completed };
}

test('Загрузчик повторяет часть после тайм-аута и HTTP 504 и завершает передачу', async () => {
  let attempt = 0;
  const run = fixture(async (signal) => {
    attempt++;
    if (attempt === 1) {
      await new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (attempt === 2) throw new ApiError(504, 'http_error', 'Gateway Timeout');
    return new Response();
  });

  const controller = new AbortController();
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (milliseconds) => timeout(milliseconds >= 180_000 ? 20 : milliseconds);
  const testDeadline = setTimeout(() => controller.abort(), 5_000);
  try {
    await run.transfer(controller.signal);
  } finally {
    clearTimeout(testDeadline);
    AbortSignal.timeout = timeout;
  }
  expect(run.sent).toEqual(Array(3).fill({
    path: '/api/uploads/upload/parts/2', hash: checksum('CD'), body: 'CD',
  }));
  expect(run.progress.map(({ bytes }) => bytes)).toEqual([2, 2, 2, 4, 4]);
  expect(run.completed()).toBe(1);
  expect(new Set(run.attempts).size).toBe(3);
});

test('Загрузчик прекращает передачу при отмене и конфликте контрольной суммы', async () => {
  const control = new AbortController();
  const cancelled = fixture(async () => {
    control.abort();
    throw new DOMException('Connection closed', 'TimeoutError');
  });
  await expect(cancelled.transfer(control.signal)).rejects.toHaveProperty('name', 'AbortError');
  expect(cancelled.sent).toHaveLength(1);
  expect(cancelled.completed()).toBe(0);

  const conflict = fixture(async () => {
    throw new ApiError(409, 'part_conflict', 'Part checksum differs');
  });
  await expect(conflict.transfer()).rejects.toHaveProperty('code', 'part_conflict');
  expect(conflict.sent).toHaveLength(1);
  expect(conflict.completed()).toBe(0);
});


test('Загрузчик сверяет часть на сервере после потери ответа на PUT', async () => {
  const run = fixture(async (_signal, upload) => {
    upload.parts?.push({ number: 2, offset: 2, length: 2, sha256: checksum('CD') });
    upload.confirmedBytes = 4;
    throw new TypeError('Response lost');
  });
  await run.transfer();
  expect(run.sent).toHaveLength(1);
  expect(run.completed()).toBe(1);
  expect(run.progress.map(({ bytes }) => bytes)).toEqual([2, 4, 4]);
});

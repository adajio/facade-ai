import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { Commands } from '../src/lib/commands';
import { Api, ApiError } from '../src/lib/http';
import { sendFile, type Upload, type UploadProgress } from '../src/lib/intake';
import { UploadParallelism } from '../src/lib/upload-parallelism';

const checksum = (text: string) => createHash('sha256').update(text).digest('hex');
const file = new File(['ABCD'], 'sample.zip');

function fixture(put: (signal: AbortSignal, upload: Upload) => Promise<Response>) {
  const upload: Upload = {
    uploadId: 'upload', occurrenceId: 'item', status: 'uploading',
    size: 4, sha256: checksum('ABCD'), partSize: 2,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmedBytes: 2,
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

test('После обрыва на части 56 загрузка дожидается связи и сохраняет первые 55 частей', async () => {
  const bytes = 'A'.repeat(60);
  const selected = new File([bytes], 'large.zip');
  const upload: Upload = {
    uploadId: 'upload', occurrenceId: 'item', status: 'uploading',
    size: bytes.length, sha256: checksum(bytes), partSize: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), confirmedBytes: 55,
    parts: Array.from({ length: 55 }, (_, offset) => ({ number: offset + 1, offset, length: 1, sha256: checksum('A') })),
  };
  const api = new Api(() => {});
  const requested: number[] = [];
  const phases = new Set<string>();
  api.json = async <T>() => upload as T;
  api.response = async path => {
    const number = Number(path.split('/').at(-1));
    requested.push(number);
    if (requested.length <= 4) throw new TypeError('Connection interrupted');
    return new Response();
  };
  api.mutate = async <T>() => ({} as T);
  const keepAlive = setTimeout(() => {}, 2_000);
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = milliseconds => timeout(milliseconds >= 180_000 ? milliseconds : Math.min(milliseconds, 8));
  try {
    await sendFile({
      api, commands: new Commands(() => api), receiptId: 'receipt', file: selected, previous: upload,
      checksum: upload.sha256, signal: timeout(2_000), onProgress: ({ phase }) => phases.add(phase), remember: () => {},
    });
  } finally {
    clearTimeout(keepAlive);
    AbortSignal.timeout = timeout;
  }
  expect(requested).toEqual([56, 56, 56, 56, 56, 57, 58, 59, 60]);
  expect(phases.has('waiting')).toBeTruthy();
});

function measure(parallelism: UploadParallelism) {
  const signal = new AbortController().signal;
  let now = 0;
  return async (count: number, interval: number) => {
    for (let i = 0; i < count; i++) {
      const generation = await parallelism.acquire(signal);
      now += interval;
      parallelism.accepted(16 * 1024 ** 2, generation, now);
      parallelism.release();
    }
  };
}

test('Параллельность растёт до четырёх при росте скорости и снижается при замедлении', async () => {
  const parallelism = new UploadParallelism(4);
  const confirm = measure(parallelism);
  expect(parallelism.limit).toBe(2);
  await confirm(5, 100);
  expect(parallelism.limit).toBe(1);
  await confirm(3, 200);
  expect(parallelism.limit).toBe(2);
  await confirm(5, 100);
  expect(parallelism.limit).toBe(3);
  await confirm(7, 70);
  await confirm(6, 70);
  expect(parallelism.limit).toBe(4);
  await confirm(9, 50);
  await confirm(8, 120);
  expect(parallelism.limit).toBe(3);
});

test('При одинаковой скорости браузер удерживает один запрос', async () => {
  const parallelism = new UploadParallelism(4);
  const confirm = measure(parallelism);
  await confirm(5, 100);
  await confirm(3, 100);
  expect(parallelism.limit).toBe(1);
  await confirm(6, 100);
  expect(parallelism.limit).toBe(2);
  await confirm(5, 100);
  expect(parallelism.limit).toBe(1);
});

test('При сбое новые PUT ждут, пока активные запросы освободят сниженный лимит', async () => {
  const parallelism = new UploadParallelism(4);
  const signal = new AbortController().signal;
  await parallelism.acquire(signal);
  await parallelism.acquire(signal);
  parallelism.retry();
  expect(parallelism.limit).toBe(1);
  let started = false;
  const queued = parallelism.acquire(signal).then(() => { started = true; });
  parallelism.release();
  await Promise.resolve();
  expect(started).toBe(false);
  const abort = new AbortController();
  const cancelled = parallelism.acquire(abort.signal);
  abort.abort();
  await expect(cancelled).rejects.toHaveProperty('name', 'AbortError');
  parallelism.release();
  await queued;
  expect(started).toBe(true);
  parallelism.release();
});

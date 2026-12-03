import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const dist = process.env.FACADE_STEP11_DIST ?? resolve('dist');
const { createFormatAdapters } = await import(pathToFileURL(join(dist,'src/modules/formats/index.js')));

test('the same DWG adapter rediscovers a broker that starts after the worker', async t => {
  const scratch = await mkdtemp(join(tmpdir(),'dwgretry-'));
  const socket = join(scratch,'broker.sock');
  const original = process.env.FACADE_CONVERTER_SOCKET;
  process.env.FACADE_CONVERTER_SOCKET = socket;
  t.mock.timers.enable({apis:['Date']});
  const adapter = createFormatAdapters().find(({format}) => format === 'dwg');
  const identity = 'sha256:'+'b'.repeat(64);
  let requests = 0;
  const broker = createServer((_, response) => {
    requests++;
    response.setHeader('Content-Type','application/json');
    response.end(JSON.stringify({dwgEngine:'oda',dwg:'sha256:'+'a'.repeat(64),
      dwgIdentity:identity,dwgClientTimeoutMs:180_000,dwgReserveBytes:1_048_576}));
  });
  try {
    assert.match(await adapter.version(),/:dwg:unavailable:/);
    broker.listen(socket);
    await once(broker,'listening');
    assert.match(await adapter.version(),/:dwg:unavailable:/);
    assert.equal(requests,0);
    t.mock.timers.tick(5_001);
    const versions = await Promise.all([adapter.version(),adapter.version()]);
    for (const version of versions) assert.ok(version.includes(`:dwg:${identity}:`),version);
    assert.equal(requests,1);
  } finally {
    if (broker.listening) await new Promise(resolve => broker.close(resolve));
    if (original === undefined) delete process.env.FACADE_CONVERTER_SOCKET;
    else process.env.FACADE_CONVERTER_SOCKET = original;
    await rm(scratch,{recursive:true,force:true});
  }
});

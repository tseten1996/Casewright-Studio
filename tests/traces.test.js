import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buffer, text } from 'node:stream/consumers';
import { fromBufferPromise } from 'yauzl';
import { traceStore } from '../src/traces.js';

// Stored (uncompressed) trace.network with one synthetic authorization header.
const sample = Buffer.from('UEsDBBQAAAAAABwill0AO3oYQwAAAEMAAAANAAAAdHJhY2UubmV0d29ya3siaGVhZGVycyI6W3sibmFtZSI6ImF1dGhvcml6YXRpb24iLCJ2YWx1ZSI6IkJlYXJlciBhYmMuZGVmLmdoaSJ9XX1QSwECFAMUAAAAAAAcIpZdADt6GEMAAABDAAAADQAAAAAAAAAAAAAAgAEAAAAAdHJhY2UubmV0d29ya1BLBQYAAAAAAQABADsAAABuAAAAAAA=', 'base64');

test('saves only scrubbed bytes and retains an in-memory report', async t => {
  const root = await mkdtemp(join(tmpdir(), 'casewright-traces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source.zip');
  await writeFile(source, sample);
  const store = traceStore(root);
  const name = await store.save(source);
  const bytes = await buffer(await store.download(name));
  assert.ok(sample.includes('Bearer abc.def.ghi'));
  assert.ok(!bytes.includes('Bearer abc.def.ghi'));
  const archive = await fromBufferPromise(bytes);
  assert.equal(archive.entryCount, 1);
  for await (const entry of archive.eachEntry()) {
    const event = JSON.parse(await text(await archive.openReadStreamPromise(entry)));
    assert.equal(event.headers[0].value, '[REDACTED]');
  }
  assert.equal(store.scrubReport(name).redactions['auth-header'], 1);
  assert.equal(traceStore(root).scrubReport(name), undefined);
});

test('private trace retention survives restart and only prunes Studio archives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'casewright-traces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'sample');
  await writeFile(source, sample);
  const folder = join(root, 'traces');
  const store = traceStore(root);
  const first = await store.save(source);
  await utimes(join(folder, first), 1, 1);
  await writeFile(join(folder, 'other.zip'), 'unrelated');
  const recent = [];
  for (let i = 0; i < 10; i++) recent.push(await traceStore(root).save(source));
  assert.deepEqual((await readdir(folder)).sort(), [...recent, 'other.zip'].sort());
  await assert.rejects(store.download(first), { code: 'ENOENT' });
  assert.equal(await store.download('../sample'), undefined);
  assert.equal(await store.download('other.zip'), undefined);
  if (process.platform !== 'win32') {
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(join(folder, recent[0]))).mode & 0o777, 0o600);
    await symlink(source, join(folder, first));
    assert.equal(await store.download(first), undefined);
  }
});

test('malformed archives leave no stored or temporary file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'casewright-traces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'bad.zip');
  await writeFile(source, 'invalid zip');
  await assert.rejects(traceStore(root).save(source));
  assert.deepEqual(await readdir(join(root, 'traces')), []);
});

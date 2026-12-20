import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { traceStore } from '../src/traces.js';

test('private trace retention survives restart and only prunes Studio archives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'casewright-traces-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'sample');
  await writeFile(source, 'synthetic');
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

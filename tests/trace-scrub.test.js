import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { scrubTraceZip } from '../src/trace-scrub.js';

// Synthetic archives allow deliberately unsafe names and header fields.
function zip(entries) {
  const files = [], directory = [];
  let offset = 0;
  for (const [path, value = '', flags = 0, mode = 0] of entries) {
    const name = Buffer.from(path), data = Buffer.from(value), compressed = deflateRawSync(data);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50);
    local.copy(central, 6, 4);
    central.writeUInt16LE(mode, 40);
    central.writeUInt32LE(offset, 42);
    files.push(local, name, compressed);
    directory.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const end = Buffer.alloc(22), index = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}

async function fixture(t, entries) {
  const root = await mkdtemp(join(tmpdir(), 'trace-scrub-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source.zip'), destination = join(root, 'output.zip');
  await writeFile(source, zip(entries));
  return { source, destination };
}

async function contents(path) {
  const archive = await fromBufferPromise(await readFile(path));
  const files = new Map();
  for await (const entry of archive.eachEntry())
    files.set(entry.fileName, await buffer(await archive.openReadStreamPromise(entry)));
  return files;
}

const sample = [
  ['trace.trace', '{"method":"fill","params":{"value":"private input"}}'],
  ['trace.network', '{"headers":[{"name":"authorization","value":"Bearer abc.def.ghi"}]}'],
  ['resources/page@1.jpeg', 'pixels'],
];

test('scrubs events and network headers while retaining flagged screenshots', async t => {
  const { source, destination } = await fixture(t, sample);
  const { report, images } = await scrubTraceZip(source, destination);
  const files = await contents(destination);
  assert.equal(JSON.parse(files.get('trace.trace')).params.value, '[REDACTED]');
  assert.equal(JSON.parse(files.get('trace.network')).headers[0].value, '[REDACTED]');
  assert.equal(files.get('resources/page@1.jpeg').toString(), 'pixels');
  assert.deepEqual(report.flagged, [{ path: 'resources/page@1.jpeg', reason: 'screenshot' }]);
  assert.equal(report.reviewRequired, true);
  assert.deepEqual(images, []);
});

test('collects only the requested media and flags video for review', async t => {
  const { source, destination } = await fixture(t, [...sample, ['clip.webm', 'movie']]);
  const { images, report } = await scrubTraceZip(source, destination, { collectImages: 1 });
  assert.deepEqual(images, [{ path: 'resources/page@1.jpeg', data: Buffer.from('pixels') }]);
  assert.deepEqual(report.flagged.at(-1), { path: 'clip.webm', reason: 'video' });
  assert.equal((await contents(destination)).get('clip.webm').toString(), 'movie');
});

async function rejects(t, entries) {
  const { source, destination } = await fixture(t, entries);
  await assert.rejects(scrubTraceZip(source, destination));
  await assert.rejects(access(destination), { code: 'ENOENT' });
}

test('rejects unsafe paths, duplicates, encryption, links and excessive entry counts', async t => {
  for (const entries of [
    [['same'], ['same']], [['../evil']], [['/absolute']], [['C:/evil']], [['a\\b']],
    [['encrypted', '', 1]], [['link', 'target', 0, 0o120777]],
    Array.from({ length: 5001 }, (_, i) => [String(i)]),
  ]) await rejects(t, entries);
});

test('rejects a 1 MiB resource compressed beyond 200:1', async t => {
  await rejects(t, [['bomb.txt', Buffer.alloc(1024 * 1024)]]);
});

test('drops unknown binary resources and requires review', async t => {
  const { source, destination } = await fixture(t, [['unknown.bin', 'opaque']]);
  const { report } = await scrubTraceZip(source, destination);
  assert.equal((await contents(destination)).size, 0);
  assert.deepEqual(report.flagged, [{ path: 'unknown.bin', reason: 'binary' }]);
  assert.equal(report.reviewRequired, true);
});

test('scrubs stacks, HTML and text resources and produces stable bytes on a second pass', async t => {
  const secret = 'synthetic-secret';
  const entries = [...sample, ['page.html', '<img alt="synthetic-secret">'],
    ['trace.stacks', '{"files":["synthetic-secret"]}'], ['data.json', '{"key":"synthetic-secret"}'],
    ['note.txt', secret], ['style.css', '/* synthetic-secret */']];
  const { source, destination } = await fixture(t, entries);
  const options = { secrets: [secret] };
  const { report } = await scrubTraceZip(source, destination, options);
  const files = await contents(destination);
  assert.equal(files.size, entries.length);
  for (const data of files.values()) assert.ok(!data.includes(secret));
  assert.ok(report.flagged.some(flag => flag.path === 'page.html' && flag.reason === 'screenshot'));
  const second = destination + '.zip';
  await scrubTraceZip(destination, second, options);
  assert.deepEqual(await readFile(second), await readFile(destination));
});

test('rejects corrupt payloads and secret-bearing entry names before publication', async t => {
  const { source, destination } = await fixture(t, sample);
  const corrupt = await readFile(source);
  corrupt.writeUInt32LE(0, 14);
  corrupt.writeUInt32LE(0, corrupt.indexOf(Buffer.from([80, 75, 1, 2])) + 16);
  await writeFile(source, corrupt);
  await assert.rejects(scrubTraceZip(source, destination));
  await assert.rejects(access(destination), { code: 'ENOENT' });
  await writeFile(source, zip([['resources/synthetic-secret.jpeg', 'pixels']]));
  await assert.rejects(scrubTraceZip(source, destination, { secrets: ['synthetic-secret'] }));
  await assert.rejects(access(destination), { code: 'ENOENT' });
});

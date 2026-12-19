const { randomUUID } = require('node:crypto');
const {
  constants, openSync, closeSync, fstatSync, readSync, renameSync, unlinkSync,
  lstatSync, mkdirSync, realpathSync, statSync, writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { inspect, template } = require('./playwright-project.cjs');

const exclusive = { flag: 'wx', mode: 0o600 };

function refuse(status) {
  throw Object.assign(new Error('Unsafe or changed destination'), { status });
}

function snapshot(name) {
  const entry = lstatSync(name, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile() || entry.nlink !== 1) refuse(4);
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size > 1024n * 1024n) refuse(4);
    const bytes = Buffer.alloc(Number(info.size) + 1);
    if (readSync(fd, bytes) !== Number(info.size)) refuse(3);
    const source = bytes.subarray(0, -1);
    const text = source.toString('utf8');
    if (text.includes('\0') || !Buffer.from(text).equals(source)) refuse(4);
    return { id: `${info.dev}:${info.ino}:${info.ctimeNs}`, text };
  } finally {
    closeSync(fd);
  }
}

function replace(name, code, existing) {
  const temp = `.casewright-${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', exclusive.mode);
  try {
    try {
      writeFileSync(fd, code);
    } finally {
      closeSync(fd);
    }
    // Check the reviewed file again immediately before the atomic rename.
    if (!isDeepStrictEqual(snapshot(name), existing)) refuse(3);
    renameSync(temp, name);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

process.once('message', async ({ directory, dev, ino, setup, name, code, baseURL, review, existing }) => {
  try {
    const current = statSync('.', { bigint: true });
    if (realpathSync('.') !== directory || String(current.dev) !== dev || String(current.ino) !== ino) process.exit(1);
    if (!isDeepStrictEqual(await inspect('.'), setup)) refuse(3);
    if (!review && !existing && setup.testsId && lstatSync(join('tests', name), { throwIfNoEntry: false })) process.exit(2);
    if (!setup.testsId) mkdirSync('tests', { mode: 0o700 });
    const tests = lstatSync('tests', { bigint: true });
    if (!tests.isDirectory()) refuse(3);
    if (!review) {
      for (const file of setup.files) writeFileSync(file, template[file](baseURL), exclusive);
    }

    // Pin the child directory too, so a swapped tests symlink cannot redirect the spec.
    process.chdir('tests');
    const pinned = statSync('.', { bigint: true });
    if (realpathSync('.') !== join(directory, 'tests') || pinned.dev !== tests.dev || pinned.ino !== tests.ino ||
        (setup.testsId && setup.testsId !== `${pinned.dev}:${pinned.ino}`)) refuse(3);
    if (review) return process.send(snapshot(name), () => process.exit(0));
    if (existing) replace(name, code, existing);
    else writeFileSync(name, code, exclusive);
    process.exit(0);
  } catch (error) {
    process.exit(error.status ?? (error.code === 'EEXIST' ? 2 : 1));
  }
});

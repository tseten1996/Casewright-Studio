const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const {
  constants, openSync, closeSync, fchmodSync, fstatSync, readSync, renameSync, unlinkSync,
  lstatSync, mkdirSync, mkdtempSync, rmSync, realpathSync, statSync, writeFileSync,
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
    return { id: `${info.dev}:${info.ino}:${info.ctimeNs}`, mode: Number(info.mode & 0o777n), text };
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
      if (name === '.gitignore') fchmodSync(fd, existing.mode);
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

// Initialize privately so Git never opens an existing or swapped .git entry.
// Moving only .git keeps the repository relative to the pinned project folder.
function initializeGit() {
  const temp = mkdtempSync('.casewright-git-');
  try {
    execFileSync('git', ['init', '--template=', temp], {
      env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: 'ignore', timeout: 10000,
    });
    if (lstatSync('.git', { throwIfNoEntry: false })) refuse(3);
    renameSync(join(temp, '.git'), '.git');
  } catch (error) {
    refuse(error.status === 3 ? 3 : 5);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Pin each parent before creating its child, then revalidate the project root.
function writeWorkflow(directory, root, workflow) {
  const parts = workflow.path.split('/');
  const name = parts.pop();
  let parent = directory;
  for (const part of parts) {
    if (!lstatSync(part, { throwIfNoEntry: false })) mkdirSync(part, { mode: 0o700 });
    const entry = lstatSync(part, { bigint: true });
    if (!entry.isDirectory()) refuse(3);
    process.chdir(part);
    parent = join(parent, part);
    const pinned = statSync('.', { bigint: true });
    if (realpathSync('.') !== parent || pinned.dev !== entry.dev || pinned.ino !== entry.ino) refuse(3);
  }
  writeFileSync(name, workflow.contents, exclusive);
  process.chdir(directory);
  const current = statSync('.', { bigint: true });
  if (current.dev !== root.dev || current.ino !== root.ino) refuse(3);
}

process.once('message', async ({ directory, dev, ino, setup, browsers, names, code, baseURL, review, reviewIgnore, ignore, existing, initGit, workflow, addWorkflow }) => {
  try {
    const current = statSync('.', { bigint: true });
    if (realpathSync('.') !== directory || String(current.dev) !== dev || String(current.ino) !== ino) process.exit(1);
    if (!isDeepStrictEqual(await inspect('.'), setup)) refuse(3);
    const previousIgnore = reviewIgnore || ignore ? snapshot('.gitignore') : undefined;
    if (review && !setup.testsId)
      return process.send({ ignore: previousIgnore }, () => process.exit(0));
    if (ignore && !isDeepStrictEqual(previousIgnore, ignore.existing)) refuse(3);
    if (!review && !existing && setup.testsId &&
        names.some(name => lstatSync(join('tests', name), { throwIfNoEntry: false }))) refuse(2);
    if (ignore && ignore.after !== previousIgnore?.text) {
      if (previousIgnore) replace('.gitignore', ignore.after, previousIgnore);
      else writeFileSync('.gitignore', ignore.after, exclusive);
    }
    if (!review && addWorkflow) writeWorkflow(directory, current, workflow);
    if (!review && initGit && setup.canInitGit) initializeGit();
    if (!setup.testsId) mkdirSync('tests', { mode: 0o700 });
    const tests = lstatSync('tests', { bigint: true });
    if (!tests.isDirectory()) refuse(3);
    if (!review) {
      for (const file of setup.files) writeFileSync(file, template[file](baseURL, browsers), exclusive);
    }

    // Pin the child directory too, so a swapped tests symlink cannot redirect the spec.
    process.chdir('tests');
    const pinned = statSync('.', { bigint: true });
    if (realpathSync('.') !== join(directory, 'tests') || pinned.dev !== tests.dev || pinned.ino !== tests.ino ||
        (setup.testsId && setup.testsId !== `${pinned.dev}:${pinned.ino}`)) refuse(3);
    if (review) {
      const result = names.length === 1 ? snapshot(names[0]) : names.map(name => {
        const entry = lstatSync(name, { throwIfNoEntry: false });
        if (entry && (!entry.isFile() || entry.nlink !== 1)) refuse(4);
        return Boolean(entry);
      });
      return process.send({ result, ignore: previousIgnore }, () => process.exit(0));
    }
    if (existing) replace(names[0], code[0], existing);
    else {
      // Reserve every filename exclusively before writing any spec content.
      const created = [];
      try {
        for (const name of names) created.push({ name, fd: openSync(name, 'wx', exclusive.mode) });
        created.forEach(({ fd }, index) => writeFileSync(fd, code[index]));
      } catch (error) {
        for (const { name, fd } of created) {
          const entry = lstatSync(name, { throwIfNoEntry: false });
          const original = fstatSync(fd);
          if (entry?.ino === original.ino && entry.dev === original.dev) unlinkSync(name);
        }
        throw error;
      } finally {
        for (const { fd } of created) closeSync(fd);
      }
    }
    process.exit(0);
  } catch (error) {
    process.exit(error.status ?? (error.code === 'EEXIST' ? 2 : 1));
  }
});

const { randomUUID } = require('node:crypto');
const { lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

// Exit codes: 1 failed, 2 the destination exists, 3 a folder changed.
function refuse(status) {
  throw Object.assign(new Error('Unsafe or changed destination'), { status });
}

const same = (a, b) => Boolean(a && b) && a.dev === b.dev && a.ino === b.ino;
const here = () => statSync('.', { bigint: true });
const entry = name => lstatSync(name, { bigint: true, throwIfNoEntry: false });

/** Enters a child folder and proves that no link or replacement redirected the move. */
function enter(name) {
  const path = join(realpathSync('.'), name), child = entry(name);
  if (!child?.isDirectory()) refuse(3);
  process.chdir(name);
  if (realpathSync('.') !== path || !same(here(), child)) refuse(3);
  return child;
}

/** Climbs to a folder by identity, because its path can point somewhere else by now. */
function climb(folder) {
  for (let current = here(); !same(current, folder);) {
    process.chdir('..');
    const above = here();
    if (same(above, current)) refuse(3);
    current = above;
  }
}

function writeFiles(root, files) {
  for (const { path, content } of files) {
    const parts = path.split('/');
    if (!parts.every(part => /^[\w-][\w.-]*$/.test(part))) refuse(1);
    const name = parts.pop();
    for (const part of parts) {
      if (!entry(part)) mkdirSync(part, { mode: 0o700 });
      enter(part);
    }
    writeFileSync(name, content, { flag: 'wx', mode: 0o600 });
    climb(root);
  }
}

/** Moves the finished folder into place without replacing anything. */
function publish(temp, name) {
  if (entry(name)) refuse(2);
  // Windows refuses to rename over a folder. Elsewhere rename replaces an empty one, so claim the name first.
  if (process.platform === 'win32') return renameSync(temp, name);
  mkdirSync(name, { mode: 0o700 });
  const claimed = entry(name);
  try {
    renameSync(temp, name);
  } catch (error) {
    if (same(entry(name), claimed)) rmdirSync(name);
    throw error;
  }
}

process.once('message', ({ directory, name, dev, ino, files }) => {
  const parent = here();
  const temp = `.casewright-${randomUUID()}.tmp`;
  let root;
  try {
    if (realpathSync('.') !== directory || String(parent.dev) !== dev || String(parent.ino) !== ino) refuse(3);
    if (!/^[a-z0-9-]+$/.test(name)) refuse(1);
    if (entry(name)) refuse(2);
    mkdirSync(temp, { mode: 0o700 });
    root = entry(temp);
    if (!same(enter(temp), root)) refuse(3);
    writeFiles(root, files);
    climb(parent);
    if (realpathSync('.') !== directory || !same(entry(temp), root)) refuse(3);
    publish(temp, name);
    process.exit(0);
  } catch (error) {
    try {
      climb(parent);
      if (same(entry(temp), root)) rmSync(temp, { recursive: true, force: true });
    } catch {
      // The temporary folder was moved, so nothing here is safe to remove.
    }
    process.exit(error.status ?? (['EEXIST', 'ENOTEMPTY'].includes(error.code) ? 2 : 1));
  }
});

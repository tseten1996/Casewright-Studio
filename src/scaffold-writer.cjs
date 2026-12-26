const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { lstatSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

// Exit codes: 1 failed, 2 the destination exists, 3 a folder changed, 4 no safe rename.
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

// Node's rename can replace an empty folder, so call the exclusive rename that each system provides.
const exclusiveRename = 'my ($call, $at, $flag, $from, $to) = @ARGV; ' +
  'exit(syscall($call + 0, $at + 0, $from, $at + 0, $to, $flag + 0) == 0 ? 0 : 1);';
// System call number, "current folder" value and the flag that forbids replacing.
const systemCalls = {
  darwin: { x64: [488, -2, 4], arm64: [488, -2, 4] }, // renameatx_np, RENAME_EXCL
  linux: { x64: [316, -100, 1], arm64: [276, -100, 1] }, // renameat2, RENAME_NOREPLACE
};

function renameExclusively(from, to) {
  const options = { stdio: /** @type {const} */ ('ignore'), timeout: 10_000, windowsHide: true };
  if (process.platform === 'win32') {
    // Directory.Move fails if the destination exists.
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = `try { [IO.Directory]::Move('${from}', '${to}') } catch { exit 1 }`;
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], options);
    return;
  }
  const call = systemCalls[process.platform]?.[process.arch];
  if (!call) refuse(4);
  execFileSync('/usr/bin/perl', ['-e', exclusiveRename, '--', ...call.map(String), from, to], options);
}

/** Moves the finished folder into place without replacing anything. There is no fallback to a plain rename. */
function publish(temp, name) {
  try {
    renameExclusively(temp, name);
  } catch {
    refuse(entry(name) ? 2 : 4);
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
    process.exit(error.status ?? 1);
  }
});

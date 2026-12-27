const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');

// Exit codes: 1 failed, 2 the destination exists, 3 a folder changed, 4 no safe rename.
function refuse(status) {
  throw Object.assign(new Error('Unsafe or changed destination'), { status });
}

const same = (a, b) => Boolean(a && b) && a.dev === b.dev && a.ino === b.ino;
const here = () => statSync('.', { bigint: true });
const id = folder => `${folder.dev}:${folder.ino}`;
const entry = name => lstatSync(name, { bigint: true, throwIfNoEntry: false });
// A lookup can ignore case, so only the directory listing proves how a name is spelled.
const present = (name, info) => readdirSync('.').includes(name) && same(entry(name), info);

/** Enters a child folder and proves that no link or replacement redirected the move. */
function enter(name) {
  const path = join(realpathSync('.'), name), child = entry(name);
  if (!child?.isDirectory() || !present(name, child)) refuse(3);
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

/** Writes the files and records each entry in `created` as soon as it exists, so that a rollback can recognize its own work. */
function writeFiles(root, files, created) {
  for (const { path, content } of files) {
    const parts = path.split('/');
    if (!parts.every(part => /^[\w-][\w.-]*$/.test(part))) refuse(1);
    const name = parts.pop();
    for (const [depth, part] of parts.entries()) {
      if (!entry(part)) {
        mkdirSync(part, { mode: 0o700 });
        created.push({ parents: parts.slice(0, depth), name: part, info: entry(part) });
      }
      enter(part);
    }
    const file = openSync(name, 'wx', 0o600);
    const item = { parents: parts, name, info: entry(name), content, complete: false };
    try {
      if (item.info?.ino !== fstatSync(file, { bigint: true }).ino) refuse(3);
      created.push(item);
      writeFileSync(file, content);
    } finally {
      closeSync(file);
    }
    item.complete = true;
    climb(root);
  }
}

/** Compares a file with the bytes this request wrote. An interrupted write leaves only the first part of them. */
function holds({ name, content, complete }) {
  const bytes = readFileSync(name), expected = Buffer.from(content);
  return bytes.equals(complete ? expected : expected.subarray(0, bytes.length));
}

/** Checks that the current folder holds exactly the entries this request wrote, by name, type, identity and bytes. */
function unchanged(created, parents = []) {
  const folder = here();
  const expected = created.filter(item => item.parents.join('/') === parents.join('/'));
  if (readdirSync('.').length !== expected.length) return false;
  return expected.every(item => {
    const { name, info, content } = item;
    if (!present(name, info)) return false;
    if (content !== undefined) return info.isFile() && holds(item);
    enter(name);
    const result = unchanged(created, [...parents, name]);
    climb(folder);
    return result;
  });
}

/** Refuses a scaffold that anyone changed. The path leads to it from the current folder. */
function verify(path, root, created) {
  const folder = here();
  try {
    for (const part of path) enter(part);
    if (!same(here(), root) || !unchanged(created)) refuse(3);
  } catch {
    refuse(3); // An entry that cannot be read is not the one that was written.
  }
  climb(folder);
}

/** Removes the entries this request created and nobody changed. Other people can reach the folder at any time. */
function removeCreated(root, created) {
  // Newest first, so a folder comes after the files inside it.
  for (const item of created.reverse()) {
    const { parents, name, info, content } = item;
    climb(root);
    try {
      for (const part of parents) enter(part);
      if (!present(name, info)) continue;
      if (info.isSymbolicLink()) unlinkSync(name); // Took the place of a new folder. Its target stays as it is.
      else if (content === undefined) rmdirSync(name); // Fails if the folder still holds anything.
      else if (holds(item)) unlinkSync(name);
    } catch {
      // Something here was added, replaced or locked, so it stays.
    }
  }
}

/** Removes a finished or partial scaffold from any name it can have by now, and keeps whatever this request did not write. */
function removeScaffold(paths, root, created) {
  const parent = here();
  for (const path of paths) {
    try {
      climb(parent);
      process.chdir('.'); // Node caches the current path, which is stale if the parent moved.
      for (const part of path.slice(0, -1)) enter(part);
      const folder = here(), name = path.at(-1);
      if (!present(name, root)) continue;
      enter(name);
      removeCreated(root, created);
      climb(folder);
      if (present(name, root)) rmdirSync(name);
    } catch {
      // The path leads somewhere else, or the folder still holds someone else's files.
    }
  }
  climb(parent);
}

// Node's rename can replace an empty folder, so call the exclusive rename that each system provides.
// The call finds its source by name. The helper therefore works inside the finished folder and names it through "..",
// so replacing the temporary folder has no effect and a scaffold that was moved out of it is not found.
// The last check runs right before the call, but neither system can join the two. A replacement that slips in between
// them is moved and the save is refused. The helper never moves anything back: by then it cannot tell whose folder
// has the reviewed name.
const exclusiveRename = `
  my ($call, $at, $flag, $temp, $inner, $to, $directory, $parent, $holder, $root) = @ARGV;
  sub id { my @info = lstat($_[0]); return @info ? "$info[0]:$info[1]" : '' }
  open(my $into, '<', '.') or exit 4;
  exit 3 if id('.') ne $parent || id($directory) ne $parent || id($temp) ne $holder;
  exit 3 if !chdir($temp) || id('.') ne $holder || !chdir($inner) || id('.') ne $root;
  my ($from, $target) = ("../$inner", fileno($into));
  exit 3 if id('..') ne $holder || id($from) ne $root;
  my $moved = id($from) eq $root && syscall($call + 0, $at + 0, $from, $target, $to, $flag + 0) == 0;
  exit 0 if $moved;
  exit(id($from) eq $root ? 1 : 3);`;
// System call number, "current folder" value and the flag that forbids replacing.
const systemCalls = {
  darwin: { x64: [488, -2, 4], arm64: [488, -2, 4] }, // renameatx_np, RENAME_EXCL
  linux: { x64: [316, -100, 1], arm64: [276, -100, 1] }, // renameat2, RENAME_NOREPLACE
};

// Windows opens the staged folder once, then checks and renames that same handle, so a replacement is never moved.
// The file index is enough: the handle does not follow links, and a rename to the parent cannot cross volumes.
const windowsRename = (from, to, root) => `
  $ErrorActionPreference = 'Stop'
  try {
    $native = Add-Type -PassThru -Namespace Casewright -Name Native -MemberDefinition '
      [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
      public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
      [DllImport("kernel32.dll")]
      public static extern bool GetFileInformationByHandle(IntPtr file, [Out] uint[] info);
      [DllImport("kernel32.dll")]
      public static extern bool SetFileInformationByHandle(IntPtr file, int kind, byte[] info, uint size);'
    # DELETE and read attributes, shared access, OPEN_EXISTING, then BACKUP_SEMANTICS and OPEN_REPARSE_POINT.
    $folder = $native::CreateFileW('${from}', 0x00010080, 7, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
    # BY_HANDLE_FILE_INFORMATION is 13 DWORDs that end with the high and low halves of the file index.
    $info = New-Object 'uint32[]' 13
    if (-not $native::GetFileInformationByHandle($folder, $info)) { exit 3 }
    if (('{0:x8}{1:x8}' -f $info[11], $info[12]) -ne '${root.ino.toString(16).padStart(16, '0')}') { exit 3 }
    # FILE_RENAME_INFO: ReplaceIfExists stays 0, then the root handle, the name length in bytes and the name.
    $name = [Text.Encoding]::Unicode.GetBytes([IO.Path]::GetFullPath('${to}'))
    $length = 2 * [IntPtr]::Size
    $rename = New-Object 'byte[]' ($length + 4 + $name.Length + 2)
    [BitConverter]::GetBytes([uint32]$name.Length).CopyTo($rename, $length)
    $name.CopyTo($rename, $length + 4)
    if (-not $native::SetFileInformationByHandle($folder, 3, $rename, $rename.Length)) { exit 1 }
    exit 0
  } catch { exit 1 }`;

function renameExclusively({ temp, inner, name, directory, parent, holder, root }) {
  const options = { stdio: /** @type {const} */ ('ignore'), timeout: 30_000, windowsHide: true };
  if (process.platform === 'win32') {
    // Windows cannot move the parent while this process works in it, so only the staged folder needs a check.
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', windowsRename(join(temp, inner), name, root)], options);
    return;
  }
  const call = systemCalls[process.platform]?.[process.arch];
  if (!call) refuse(4);
  const identities = [parent, holder, root].map(id);
  execFileSync('/usr/bin/perl', ['-e', exclusiveRename, '--', ...call.map(String), temp, inner, name, directory, ...identities], options);
}

/** Moves the finished folder into place without replacing anything. There is no fallback to a plain rename. */
function publish(staged, created) {
  const { name, directory, parent, root } = staged;
  try {
    renameExclusively(staged);
  } catch (error) {
    if (error.status === 3) refuse(3);
    refuse(entry(name) ? 2 : 4);
  }
  // A successful exit does not prove that the reviewed path holds the checked files.
  verify([name], root, created);
  if (realpathSync('.') !== directory || !same(entry(directory), parent) || !same(entry(join(directory, name)), root)) refuse(3);
}

process.once('message', ({ directory, name, dev, ino, files }) => {
  const parent = here();
  // The scaffold is built one level down, so its final move starts inside a private folder.
  const temp = `.casewright-${randomUUID()}.tmp`, inner = randomUUID();
  const created = [];
  let holder, root, status = 0;
  try {
    if (realpathSync('.') !== directory || String(parent.dev) !== dev || String(parent.ino) !== ino) refuse(3);
    if (!/^[a-z0-9-]+$/.test(name)) refuse(1);
    if (entry(name)) refuse(2);
    mkdirSync(temp, { mode: 0o700 });
    holder = entry(temp);
    if (!same(enter(temp), holder)) refuse(3);
    mkdirSync(inner, { mode: 0o700 });
    root = entry(inner);
    if (!same(enter(inner), root)) refuse(3);
    writeFiles(root, files, created);
    climb(parent);
    if (realpathSync('.') !== directory || !same(entry(temp), holder)) refuse(3);
    verify([temp, inner], root, created);
    publish({ temp, inner, name, directory, parent, holder, root }, created);
  } catch (error) {
    status = error.status ?? 1;
  }
  try {
    climb(parent);
    if (status && root) removeScaffold([[name], [temp], [temp, inner]], root, created);
    if (present(temp, holder)) rmdirSync(temp); // Fails if someone else's files are inside.
  } catch {
    // The parent was lost or the temporary folder holds someone else's files, so leave the rest.
  }
  process.exit(status);
});

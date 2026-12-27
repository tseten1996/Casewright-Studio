const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const {
  chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');

// Exit codes: 1 failed, 2 the destination exists, 3 a folder changed, 4 the system or disk cannot save safely.
function refuse(status) {
  throw Object.assign(new Error('Unsafe or changed destination'), { status });
}

const same = (a, b) => Boolean(a && b) && a.dev === b.dev && a.ino === b.ino;
const here = () => statSync('.', { bigint: true });
const entry = name => lstatSync(name, { bigint: true, throwIfNoEntry: false });
// A lookup can ignore case, so only the directory listing proves how a name is spelled.
const present = (name, info) => readdirSync('.').includes(name) && same(entry(name), info);

// Creating a folder returns no handle, so another program can move it away and take its name before the first lookup.
// The mode is the only mark that a new folder carries from the start: its owner can read it but not add to it.
// Folders do not get this mode by default, so one without it belongs to someone else. Windows has no such modes.
const newFolder = 0o500, marked = process.platform !== 'win32';
const isMarked = info => (Number(info.mode) & 0o777) === newFolder;

/** Creates a folder and returns its identity, or refuses and leaves the entry alone if it may not be the new one. */
function create(name) {
  try {
    mkdirSync(name, { mode: newFolder });
  } catch (error) {
    if (error.code === 'EEXIST') refuse(2);
    throw error;
  }
  const info = entry(name);
  if (!info?.isDirectory() || (marked && !isMarked(info))) refuse(3);
  return info;
}

/** Confirms that this disk keeps the mark, with a file because its handle proves whose it is. */
function checkMark(name) {
  if (!marked) return;
  const file = openSync(name, 'wx', newFolder);
  try {
    const info = fstatSync(file, { bigint: true });
    if (present(name, info)) unlinkSync(name);
    if (!isMarked(info)) refuse(4);
  } finally {
    closeSync(file);
  }
}

/** Enters a child folder and proves that no link or replacement redirected the move. A new folder opens for writing. */
function enter(name, created) {
  const path = join(realpathSync('.'), name), child = entry(name);
  if (!child?.isDirectory() || !present(name, child) || (created && !same(child, created))) refuse(3);
  process.chdir(name);
  if (!same(here(), child)) refuse(3);
  if (created && marked) chmodSync('.', 0o700);
  if (realpathSync('.') !== path) refuse(3);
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

/** Returns to the reviewed parent, by its path if the current folder was moved out of it. */
function climbBack(parent, directory) {
  try {
    climb(parent);
  } catch {
    process.chdir(directory);
    if (!same(here(), parent)) refuse(3);
  }
}

/** Writes the files and records each entry in `created` as soon as it exists, so that a rollback can recognize its own work. */
function writeFiles(root, files, created) {
  for (const { path, content } of files) {
    const parts = path.split('/');
    if (!parts.every(part => /^[\w-][\w.-]*$/.test(part))) refuse(1);
    const name = parts.pop();
    for (const [depth, part] of parts.entries()) {
      const parents = parts.slice(0, depth);
      let folder = created.find(item => item.name === part && item.parents.join('/') === parents.join('/'));
      if (!folder) created.push(folder = { parents, name: part, info: create(part) });
      enter(part, folder.info);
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

/** Builds the scaffold in a new folder and records it in `tree`, whose path leads to it from the reviewed parent. */
function build(tree, files) {
  const name = tree.path.at(-1);
  tree.root = create(name);
  enter(name, tree.root);
  writeFiles(tree.root, files, tree.created);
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
function verify({ path, root, created }) {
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
      if (content === undefined) rmdirSync(name); // Fails if the folder still holds anything.
      else if (holds(item)) unlinkSync(name);
    } catch {
      // Something here was added, replaced or locked, so it stays.
    }
  }
}

/** Removes a finished or partial scaffold from any name it can have by now, and keeps whatever this request did not write. */
function removeScaffold(paths, { root, created }) {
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

/** Moves the staged folder into place without replacing anything. There is no fallback to a plain rename. */
function renameStaged(staged, name) {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    // Windows cannot move the parent while this process works in it, so only the staged folder needs a check.
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', windowsRename(join(...staged.path), name, staged.root)],
      { stdio: 'ignore', timeout: 30_000, windowsHide: true });
  } catch (error) {
    if (error.status === 3) refuse(3);
    refuse(entry(name) ? 2 : 4);
  }
}

process.once('message', ({ directory, name, dev, ino, files }) => {
  const parent = here();
  const temp = `.casewright-${randomUUID()}.tmp`, inner = randomUUID();
  const staged = { path: [temp, inner], root: undefined, created: [] };
  const saved = { path: [name], root: undefined, created: [] };
  const paths = [[name], [temp], [temp, inner]];
  let holder, status = 0;
  const checkParent = () => {
    climbBack(parent, directory);
    process.chdir('.'); // Node caches the current path, which is stale if the parent moved.
    if (realpathSync('.') !== directory || !same(entry(directory), parent)) refuse(3);
  };
  const removeStaged = () => {
    try {
      climbBack(parent, directory);
      const { root, created } = staged;
      staged.root = undefined; // Tried once only: the disk can give a removed folder's identity to someone else's.
      if (root && root !== saved.root) removeScaffold(paths, { root, created });
      if (present(temp, holder)) rmdirSync(temp); // Fails if someone else's files are inside.
    } catch {
      // The parent was lost or the temporary folder holds someone else's files, so leave the rest.
    }
  };
  try {
    if (String(parent.dev) !== dev || String(parent.ino) !== ino) refuse(3);
    checkParent();
    if (!/^[a-z0-9-]+$/.test(name)) refuse(1);
    if (entry(name)) refuse(2);
    checkMark(temp);
    holder = create(temp);
    enter(temp, holder);
    build(staged, files);
    checkParent();
    verify(staged);
    if (process.platform === 'win32') {
      renameStaged(staged, name);
      Object.assign(saved, { root: staged.root, created: staged.created });
    } else {
      // macOS and Linux can only move a folder by name, so a replacement could be moved instead. Nothing is moved here:
      // creating the destination fails if it exists, and the checked bytes are written straight into it.
      build(saved, files);
      checkParent();
      verify(staged); // Someone who changed the staged copy may have reached the new folder too.
    }
    // Cleanup takes time in which the destination can change, so the last checks follow it and nothing comes after them.
    removeStaged();
    checkParent();
    verify(saved);
    if (entry(temp)) refuse(1); // Cleanup keeps what it cannot remove, and a second copy or a leftover is not a clean save.
    checkParent();
    if (!same(entry(join(directory, name)), saved.root)) refuse(3);
  } catch (error) {
    status = error.status ?? 1;
    try {
      climbBack(parent, directory);
      if (saved.root) removeScaffold(paths, saved);
    } catch {
      // The parent was lost, so leave the rest.
    }
    removeStaged();
  }
  process.exit(status);
});

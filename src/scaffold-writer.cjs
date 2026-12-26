const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const {
  lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync,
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

/** Writes the files and records each new entry in `created`, so that a rollback can recognize its own work. */
function writeFiles(root, files, created) {
  for (const { path, content } of files) {
    const parts = path.split('/');
    if (!parts.every(part => /^[\w-][\w.-]*$/.test(part))) refuse(1);
    const name = parts.pop();
    for (const [depth, part] of parts.entries()) {
      const fresh = !entry(part);
      if (fresh) mkdirSync(part, { mode: 0o700 });
      const info = enter(part);
      if (fresh) created.push({ parents: parts.slice(0, depth), name: part, info });
    }
    writeFileSync(name, content, { flag: 'wx', mode: 0o600 });
    created.push({ parents: parts, name, info: entry(name), content });
    climb(root);
  }
}

/** Removes the entries this request created and nobody changed. Other people can reach a published folder. */
function removeCreated(root, created) {
  // Newest first, so a folder comes after the files inside it.
  for (const { parents, name, info, content } of created.reverse()) {
    climb(root);
    try {
      for (const part of parents) enter(part);
      if (!same(entry(name), info)) continue;
      if (content === undefined) rmdirSync(name); // Fails if the folder still holds anything.
      else if (readFileSync(name).equals(Buffer.from(content))) unlinkSync(name);
    } catch {
      // Something here was added, replaced or locked, so it stays.
    }
  }
}

// Node's rename can replace an empty folder, so call the exclusive rename that each system provides.
// The helper takes time to start, so it checks the parent and the finished folder again just before the move.
const exclusiveRename = `
  my ($call, $at, $flag, $from, $to, $directory, $parent, $root) = @ARGV;
  sub id { my @info = lstat($_[0]); return @info ? "$info[0]:$info[1]" : '' }
  exit 3 if id('.') ne $parent || id($directory) ne $parent || id($from) ne $root;
  exit(syscall($call + 0, $at + 0, $from, $at + 0, $to, $flag + 0) == 0 ? 0 : 1);`;
// System call number, "current folder" value and the flag that forbids replacing.
const systemCalls = {
  darwin: { x64: [488, -2, 4], arm64: [488, -2, 4] }, // renameatx_np, RENAME_EXCL
  linux: { x64: [316, -100, 1], arm64: [276, -100, 1] }, // renameat2, RENAME_NOREPLACE
};

// Windows opens the staged folder once, then checks and renames that same handle, so a replacement is never moved.
// The file index is enough: the folder is a direct child of the pinned parent, and the handle does not follow links.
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

function renameExclusively(from, to, directory, parent, root) {
  const options = { stdio: /** @type {const} */ ('ignore'), timeout: 30_000, windowsHide: true };
  if (process.platform === 'win32') {
    // Windows cannot move the parent while this process works in it, so only the staged folder needs a check.
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', windowsRename(from, to, root)], options);
    return;
  }
  const call = systemCalls[process.platform]?.[process.arch];
  if (!call) refuse(4);
  execFileSync('/usr/bin/perl', ['-e', exclusiveRename, '--', ...call.map(String), from, to, directory, id(parent), id(root)], options);
}

/** Moves the finished folder into place without replacing anything. There is no fallback to a plain rename. */
function publish(temp, name, directory, parent, root) {
  try {
    renameExclusively(temp, name, directory, parent, root);
  } catch (error) {
    if (error.status === 3) refuse(3);
    refuse(entry(name) ? 2 : 4);
  }
  // A successful exit does not prove that the reviewed path holds the checked files.
  if (realpathSync('.') !== directory || !same(entry(directory), parent) || !same(entry(join(directory, name)), root)) refuse(3);
}

process.once('message', ({ directory, name, dev, ino, files }) => {
  const parent = here();
  const temp = `.casewright-${randomUUID()}.tmp`;
  const created = [];
  let root;
  try {
    if (realpathSync('.') !== directory || String(parent.dev) !== dev || String(parent.ino) !== ino) refuse(3);
    if (!/^[a-z0-9-]+$/.test(name)) refuse(1);
    if (entry(name)) refuse(2);
    mkdirSync(temp, { mode: 0o700 });
    root = entry(temp);
    if (!same(enter(temp), root)) refuse(3);
    writeFiles(root, files, created);
    climb(parent);
    if (realpathSync('.') !== directory || !same(entry(temp), root)) refuse(3);
    publish(temp, name, directory, parent, root);
    process.exit(0);
  } catch (error) {
    try {
      climb(parent);
      if (same(entry(temp), root)) rmSync(temp, { recursive: true, force: true });
      else if (same(entry(name), root)) {
        // The folder was already published, so it can hold files from someone else.
        process.chdir('.'); // Node caches the current path, which is stale if the parent moved.
        enter(name);
        removeCreated(root, created);
        climb(parent);
        rmdirSync(name);
      }
    } catch {
      // The parent was lost or the published folder still holds someone else's files, so leave the rest.
    }
    process.exit(error.status ?? 1);
  }
});

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import project from './playwright-project.cjs';

const run = promisify(execFile);
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

async function git(directory: string, args: string[], index?: string, input?: Buffer | string) {
  const result = run('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgSign=false', '-c', 'core.splitIndex=false', ...args,
  ], {
    cwd: directory, timeout: 10000,
    env: {
      HOME: process.env.HOME, PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_INDEX_FILE: index,
    },
  });
  if (input) {
    result.child.stdin.on('error', () => {}); // Early Git exit is reported by execFile.
    result.child.stdin.end(input);
  }
  return (await result).stdout.trimEnd();
}

async function repository(directory: string) {
  if (await realpath(directory) !== directory) throw new Error();
  const marker = await lstat(join(directory, '.git'));
  if (!marker.isDirectory() && !marker.isFile()) throw new Error();
  const [root, gitDir] = (await git(directory, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])).split('\n');
  if (root !== directory || await realpath(gitDir) !== gitDir) throw new Error();
  // A linked worktree must point back to this exact project.
  if (marker.isFile() && (await readFile(join(gitDir, 'gitdir'), 'utf8')).trimEnd() !== join(directory, '.git'))
    throw new Error();
  const info = await lstat(gitDir, { bigint: true });
  const ref = await git(directory, ['symbolic-ref', 'HEAD']);
  if (!ref.startsWith('refs/heads/')) throw new Error();
  const head = await git(directory, ['rev-parse', '--verify', 'HEAD']).catch(() => '');
  return { gitDir, id: `${info.dev}:${info.ino}`, ref, head };
}

export async function reviewCommit({ directory, setup, browsers, names, ignore }: import('./spec-save.js').Destination, codes: string[], base: string) {
  try {
    const repo = await repository(directory);
    const saved = [
      // Existing ignore files may contain unrelated, uncommitted edits.
      ...(ignore && !ignore.existing ? [['.gitignore', ignore.after]] : []),
      ...setup.files.map(path => [path, project.template[path](base, browsers)]),
      ...names.map((name, i) => ['tests/' + name, codes[i]]),
    ];
    const tracked = repo.head ? await git(directory, [
      'ls-tree', repo.head, '--', ...saved.map(([path]) => path),
    ]) : '';
    const entries = new Set(tracked.split('\n'));
    const files: { path: string, hash: string }[] = [];
    for (const [path, text] of saved) {
      if (tracked) {
        const oid = await git(directory, ['hash-object', '--stdin'], undefined, text);
        if (entries.has(`100644 blob ${oid}\t${path}`)) continue;
      }
      files.push({ path, hash: digest(text) });
    }
    if (!files.length) return;
    const count = files.filter(file => file.path.startsWith('tests/')).length;
    const review = {
      confirmation: randomUUID(), files: files.map(file => file.path),
      message: count === 0 ? 'Add Playwright project setup'
        : count === 1 ? 'Save approved Playwright spec' : `Save ${count} approved Playwright specs`,
    };
    return { directory, repo, files, review };
  } catch {
    // Git is optional. A failed probe must never turn a successful save into an error.
  }
}

async function savedBytes(directory: string, { path, hash }: { path: string, hash: string }) {
  const file = join(directory, path);
  if (await realpath(file) !== file) throw new Error();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error();
    const bytes = await handle.readFile();
    if (digest(bytes) !== hash) throw new Error();
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function commitSaved({ directory, repo, files, review }: Awaited<ReturnType<typeof reviewCommit>>) {
  const { gitDir, ref, head } = repo;
  const index = join(gitDir, 'index');
  const lock = index + '.lock';
  const command = (args: string[], alternate?: string) => git(directory, args, alternate);
  if (!isDeepStrictEqual(await repository(directory), repo)) throw new Error();
  const handle = await open(lock, 'wx');
  let temp;
  try {
    for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge']) {
      if (lstatSync(join(gitDir, state), { throwIfNoEntry: false })) throw new Error();
    }
    if (await command(['ls-files', '-u']) ||
        await command(['diff', '--cached', '--no-ext-diff', '--name-only', '--', ...review.files])) throw new Error();

    // Build from HEAD alone. Prepare a separate copy of the user's index so
    // unrelated staged changes survive and failures leave the index untouched.
    temp = await mkdtemp(join(gitDir, 'casewright-'));
    const isolated = join(temp, 'isolated');
    const staged = join(temp, 'staged');
    await command(['read-tree', head || '--empty'], isolated);
    const current = lstatSync(index, { throwIfNoEntry: false });
    if (current && !current.isFile()) throw new Error();
    await copyFile(current ? index : isolated, staged);
    const add = ['update-index', '--add'];
    for (const file of files) {
      const bytes = await savedBytes(directory, file);
      // Hash only verified bytes, bypassing repository clean filters.
      const oid = await git(directory, ['hash-object', '-w', '--stdin'], undefined, bytes);
      add.push('--cacheinfo', '100644', oid, file.path);
    }
    await command(add, isolated);
    await command(add, staged);
    const tree = await command(['write-tree'], isolated);
    if (head && tree === await command(['rev-parse', 'HEAD^{tree}'])) throw new Error();
    const sha = await command(['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', review.message]);
    if (await command(['symbolic-ref', 'HEAD']) !== ref) throw new Error();
    await command(['update-ref', '-m', review.message, ref, sha, head || '0'.repeat(sha.length)]);
    await rename(staged, index);
    return sha;
  } finally {
    await handle.close();
    await rm(lock, { force: true });
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

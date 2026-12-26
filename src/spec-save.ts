import project from './playwright-project.cjs';
import { fork } from 'node:child_process';
import { homedir } from 'node:os';
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileName } from '../web/filename.js';

type FileSnapshot = { id: string, mode: number, text: string };
type WriterReview = { result?: FileSnapshot | boolean[], ignore?: FileSnapshot };
export type Destination = {
  browsers?: string[],
  directory: string, setup: Awaited<ReturnType<typeof project.inspect>>, names: string[], paths: string[],
  dev: string, ino: string, workflow?: Awaited<ReturnType<typeof project.availableWorkflow>>,
  existing?: FileSnapshot, conflicts?: boolean[], ignore?: { existing?: FileSnapshot, after: string },
};

export async function checkedDirectory(folder: string) {
  if (typeof folder !== 'string' || !folder.isWellFormed() || !isAbsolute(folder) ||
      /[\p{Cc}\p{Cf}]/u.test(folder) || folder.split(/[\\/]/).includes('..'))
    throw new Error('Enter an absolute folder path without .. or control characters.');
  const directory = resolve(folder);
  let info;
  try {
    if (await realpath(directory) !== directory)
      throw new Error('Use the real folder path without symbolic links.');
    info = await stat(directory, { bigint: true });
  } catch (error) {
    if (!error.code) throw error;
    throw new Error('Choose an existing, accessible folder.');
  }
  if (!info.isDirectory()) throw new Error('Choose a folder, not a file.');
  return { directory, info };
}

export async function listFolders(folder = homedir()) {
  const { directory } = await checkedDirectory(folder);
  const entries = await readdir(directory, { withFileTypes: true });
  const children = entries
    .filter(entry => entry.isDirectory() && !/[\p{Cc}\p{Cf}]/u.test(entry.name))
    .map(entry => ({ name: entry.name, path: join(directory, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { directory, parent: dirname(directory), children };
}

export async function destination(folder: string, titles: string[], needsLogin = false) {
  const { directory, info } = await checkedDirectory(folder);
  const names = titles.map(title => fileName(title) + '.spec.ts');
  if (new Set(names).size !== names.length)
    throw new Error('Selected workflows have the same spec filename. Rename one and approve it again.');
  const setup = await project.inspect(directory);
  const target: Destination = { directory, setup, names, paths: names.map(name => join(directory, 'tests', name)), dev: String(info.dev), ino: String(info.ino) };
  if (setup.createProject) target.workflow = await project.availableWorkflow(directory);
  const reviewIgnore = needsLogin && setup.createProject;
  if (setup.testsId || reviewIgnore) {
    const { result, ignore } = await writer(target, { review: true, reviewIgnore });
    if (names.length === 1) target.existing = result as FileSnapshot;
    else target.conflicts = result as boolean[];
    if (reviewIgnore) {
      const before = ignore?.text ?? '';
      const rule = 'playwright/.auth/';
      const newline = before.includes('\r\n') ? '\r\n' : '\n';
      const separator = before && !before.endsWith('\n') ? newline : '';
      const lines = before.split(/\r?\n/);
      // A later negation can re-include the directory.
      const covered = lines.lastIndexOf(rule) > lines.findLastIndex(line => line.startsWith('!'));
      const after = covered ? before : before + separator + rule + newline;
      target.ignore = { existing: ignore, after };
    }
  }
  return target;
}

// Node has no openat. Give a short-lived writer its own working directory so
// replacing an ancestor after the identity check cannot redirect the write.
export function saveSpec(target: Destination, code: string[], baseURL: string, initGit = false, addWorkflow = false) {
  return writer(target, { code, baseURL, initGit, addWorkflow });
}

type WriterAction = { review: true, reviewIgnore: boolean }
  | { review?: false, code: string[], baseURL: string, initGit: boolean, addWorkflow: boolean };

function writer(target: Destination, action: WriterAction) {
  return new Promise<WriterReview | undefined>((resolve, reject) => {
    const child = fork(new URL('./spec-writer.cjs', import.meta.url), [], {
      cwd: target.directory, env: {}, execArgv: [],
    });
    const failed = () => reject(new Error('Could not save. Check the folder and its permissions.'));
    child.once('error', failed);
    let result: WriterReview | undefined;
    child.once('message', (message: WriterReview) => { result = message; });
    child.once('exit', (status) => {
      if (status === 0 && (!action.review || result !== undefined)) resolve(result);
      else if (status === 5)
        reject(new Error('Could not initialize Git. Check that Git is installed or save without Git.'));
      else if (status === 4)
        reject(new Error('Choose a regular UTF-8 spec or .gitignore file up to 1 MiB without links.'));
      else if (status === 3)
        reject(Object.assign(new Error('The destination changed. Review the path again.'), { status: 409 }));
      else if (status === 2)
        reject(Object.assign(new Error('A file already exists at this path. Nothing was overwritten.'), { status: 409 }));
      else failed();
    });
    child.send({ ...target, ...action }, (error) => { if (error) failed(); });
  });
}

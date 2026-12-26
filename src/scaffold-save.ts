import { fork } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileName } from '../web/filename.js';
import type { ScaffoldFile } from './scaffold.js';
import { checkedDirectory } from './spec-save.js';

/** A new folder and the identity of the reviewed parent that will hold it. */
export type ScaffoldDestination = { directory: string, name: string, path: string, dev: string, ino: string };

const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
const occupied = () => conflict('This folder already exists. Nothing was overwritten.');

export async function reviewDestination(folder: unknown, title: string): Promise<ScaffoldDestination> {
  const { directory, info } = await checkedDirectory(folder as string);
  const name = fileName(title), path = join(directory, name);
  const existing = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw new Error('Choose an existing, accessible folder.');
  });
  if (existing) throw occupied();
  return { directory, name, path, dev: String(info.dev), ino: String(info.ino) };
}

// The writer gets its own working directory, so replacing the parent cannot redirect the files.
export function saveScaffold(target: ScaffoldDestination, files: ScaffoldFile[]) {
  return new Promise<void>((resolve, reject) => {
    const child = fork(new URL('./scaffold-writer.cjs', import.meta.url), [], {
      cwd: target.directory, env: {}, execArgv: [],
    });
    const failed = () => reject(new Error('Could not save. Check the folder and its permissions.'));
    child.once('error', failed);
    child.once('exit', status => {
      if (status === 0) resolve();
      else if (status === 2) reject(occupied());
      else if (status === 3) reject(conflict('The destination changed. Review the folder again.'));
      else if (status === 4)
        reject(new Error('This system could not move the finished folder into place safely. Nothing was saved.'));
      else failed();
    });
    child.send({ ...target, files }, error => { if (error) failed(); });
  });
}

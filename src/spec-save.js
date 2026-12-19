import project from './playwright-project.cjs';
import { fork } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileName } from '../web/filename.js';

export async function destination(folder, title) {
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
  const name = fileName(title) + '.spec.ts';
  const setup = await project.inspect(directory);
  return { directory, setup, name, path: join(directory, 'tests', name), dev: String(info.dev), ino: String(info.ino) };
}

// Node has no openat. Give a short-lived writer its own working directory so
// replacing an ancestor after the identity check cannot redirect the write.
export function saveSpec(target, code, baseURL) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./spec-writer.cjs', import.meta.url), [], {
      cwd: target.directory, env: {}, execArgv: [],
    });
    const failed = () => reject(new Error('Could not save. Check the folder and its permissions.'));
    child.once('error', failed);
    child.once('exit', (status) => {
      if (status === 0) resolve();
      else if (status === 3)
        reject(Object.assign(new Error('The destination changed. Review the path again.'), { status: 409 }));
      else if (status === 2)
        reject(Object.assign(new Error('A file already exists at this path. Nothing was overwritten.'), { status: 409 }));
      else failed();
    });
    child.send({ ...target, code, baseURL }, (error) => { if (error) failed(); });
  });
}

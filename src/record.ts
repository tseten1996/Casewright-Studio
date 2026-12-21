import { browserEnvironment } from './sensitive.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const directory = process.env.CASEWRIGHT_DESKTOP === '1'
  ? join(homedir(), '.casewright', 'recordings')
  : fileURLToPath(new URL('../../../recordings', import.meta.url));

// Older captures used only the first eight characters of the session UUID.
const recordingName = /^recording-[a-f0-9]{8}(?:-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})?\.ts$/;

async function hasDirectory(root) {
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error('Expected a local recordings directory.');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function listRecordings(root = directory) {
  if (!(await hasDirectory(root))) return [];
  return (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isFile() && recordingName.test(entry.name))
    .map(entry => entry.name)
    .sort();
}

export async function deleteRecording(name, root = directory) {
  if (typeof name !== 'string' || !recordingName.test(name) || !(await hasDirectory(root)))
    throw new Error('Choose a local recording.');
  const file = join(root, name);
  try {
    if (!(await lstat(file)).isFile()) throw new Error('Choose a regular recording file.');
    await unlink(file);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Recording no longer exists.');
    throw error;
  }
}

const standalone = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

type Launch = (command: string, args: string[], options: import('node:child_process').SpawnOptions) =>
  import('node:events').EventEmitter & { kill?(signal: NodeJS.Signals): void };

export async function record(start?: string, launch: Launch = spawn, signal?: AbortSignal, root = directory) {
  const args = [
    fileURLToPath(import.meta.resolve('@playwright/test/cli')),
    'codegen',
    '--target=playwright-test',
  ];
  const url = typeof start === 'string' && URL.parse(start);
  if (start !== undefined && (!url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.hash || url.search))
    throw new Error('Use a plain HTTP(S) URL with no credentials, query or fragment.');

  await mkdir(root, { recursive: true, mode: 0o700 });
  const sessionId = randomUUID();
  const file = join(root, 'recording-' + sessionId + '.ts');
  // Keep the original descriptor so a replaced path cannot redirect the import.
  const output = await open(file, 'wx+', 0o600);
  try {
    if (standalone) console.log('Use synthetic data. Close the recorder, then import the local file in Studio.\n' + file);
    args.push('-o', file);
    if (url) args.push(url.href);
    if (signal?.aborted) return;
    const child = launch(process.execPath, args, {
      stdio: process.platform === 'win32' && !standalone ? 'ignore' : 'inherit',
      windowsHide: true, shell: false, env: browserEnvironment(),
    });
    // Give Playwright time to close its browser, but bound a stuck shutdown.
    let timeout;
    const stop = () => {
      child.kill('SIGTERM');
      timeout = setTimeout(() => child.kill('SIGKILL'), 2000);
    };
    signal?.addEventListener('abort', stop, { once: true });
    let code;
    try {
      [code] = await once(child, 'close');
    } finally {
      signal?.removeEventListener('abort', stop);
      clearTimeout(timeout);
    }
    if (signal?.aborted) return;
    if (code !== 0) throw new Error('Playwright recording failed. Check the recorder and try again.');
    if (!standalone) return { sessionId, source: await output.readFile('utf8') };
  } finally {
    await output.close();
  }
}

if (standalone) {
  if (process.platform !== 'win32') process.umask(0o077);
  await record(process.argv[2]);
}

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, open } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';

const directory = process.env.CASEWRIGHT_DESKTOP === '1'
  ? join(homedir(), '.casewright', 'recordings')
  : fileURLToPath(new URL('../recordings/', import.meta.url));

const standalone = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

export async function record(start, launch = spawn, signal) {
  const args = [
    fileURLToPath(import.meta.resolve('@playwright/test/cli')),
    'codegen',
    '--target=playwright-test',
  ];
  const url = typeof start === 'string' && URL.parse(start);
  if (start !== undefined && (!url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.hash || url.search))
    throw new Error('Use a plain HTTP(S) URL with no credentials, query or fragment.');

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const sessionId = randomUUID();
  const file = join(directory, 'recording-' + sessionId + '.ts');
  // Keep the original descriptor so a replaced path cannot redirect the import.
  const output = await open(file, 'wx+', 0o600);
  try {
    if (standalone) console.log('Use synthetic data. Close the recorder, then import the local file in Studio.\n' + file);
    args.push('-o', file);
    if (url) args.push(url.href);
    const env = { ...process.env };
    delete env.MODEL_API_KEY;
    delete env.CASEWRIGHT_GITHUB_TOKEN;
    if (signal?.aborted) return;
    const child = launch(process.execPath, args, { stdio: 'inherit', shell: false, env });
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

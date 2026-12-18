// Start the official recorder in the user's desktop session, outside the HTTP server.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../recordings/', import.meta.url));
mkdirSync(directory, { recursive: true, mode: 0o700 });
const file = directory + 'recording-' + randomUUID().slice(0, 8) + '.ts';
const args = [
  fileURLToPath(import.meta.resolve('@playwright/test/cli')),
  'codegen',
  '--target=playwright-test',
  '-o',
  file,
];
if (process.argv[2]) {
  const url = new URL(process.argv[2]);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw new Error('Use a plain HTTP(S) URL with no credentials, query or fragment.');
  args.push(url.href);
}
if (process.platform !== 'win32') process.umask(0o077);
const env = { ...process.env };
delete env.MODEL_API_KEY;
console.log('Use synthetic data. Close the recorder, then import the local file in Studio.\n' + file);
const child = spawn(process.execPath, args, { stdio: 'inherit', shell: false, env });
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});

import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
rmSync('dist/build', { recursive: true, force: true });
execFileSync(process.execPath, [compiler, '-p', 'tsconfig.build.json'], { stdio: 'inherit' });

// Keep browser scripts and fixtures byte-for-byte alongside the compiled server.
for (const path of ['web', 'examples']) {
  cpSync(path, 'dist/build/' + path, { recursive: true });
}

import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
rmSync('dist/build', { recursive: true, force: true });
execFileSync(process.execPath, [compiler, '-p', 'tsconfig.build.json'], { stdio: 'inherit' });

// TypeScript emits the browser modules alongside these static assets.
cpSync('web', 'dist/build/web', { recursive: true, filter: path => !path.endsWith('.ts') });
cpSync('examples', 'dist/build/examples', { recursive: true });

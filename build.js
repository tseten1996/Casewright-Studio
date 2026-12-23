import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, renameSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
rmSync('dist/build', { recursive: true, force: true });
execFileSync(process.execPath, [compiler, '-p', 'tsconfig.build.json'], { stdio: 'inherit' });

// TypeScript emits the browser modules alongside these static assets.
cpSync('web', 'dist/build/web', { recursive: true, filter: path => !path.endsWith('.ts') });
cpSync('examples', 'dist/build/examples', { recursive: true });

const dashboard = 'dist/build/web/dashboard';
await build({
  entryPoints: ['dashboard/src/main.tsx'],
  bundle: true,
  format: 'esm',
  minify: true,
  splitting: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'external',
  outfile: dashboard + '/app.js',
});
const tailwind = new URL('dist/index.mjs', import.meta.resolve('@tailwindcss/cli/package.json'));
execFileSync(process.execPath, [fileURLToPath(tailwind), '-i', 'dashboard/src/styles.css',
  '-o', dashboard + '/app.css', '--minify'], { stdio: 'inherit' });
cpSync('dashboard/index.html', dashboard + '/index.html');
renameSync(dashboard + '/app.js.LEGAL.txt', dashboard + '/THIRD-PARTY-LICENSES.txt');

await build({
  entryPoints: ['dashboard/src/features/evals/metrics.test.ts'],
  platform: 'node',
  format: 'esm',
  bundle: true,
  outfile: 'dist/build/tests/dashboard-evals-metrics.test.js',
});

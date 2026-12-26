import { execFileSync } from 'node:child_process';
import { cpSync } from 'node:fs';
import { join } from 'node:path';

export function install(cwd) {
  execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--ignore-scripts', '--omit=dev'],
    { cwd, stdio: 'inherit' });
}

export function stageStudio(resources) {
  cpSync('desktop/main.js', join(resources, 'main.js'));
  for (const path of ['package.json', 'package-lock.json', 'LICENSE', 'src', 'web', 'examples/sample.json', 'examples/blueprint.json']) {
    cpSync(['src', 'web'].includes(path) ? join('dist/build', path) : path, join(resources, path), { recursive: true });
  }
  install(resources);
}

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { install, stageStudio } from './stage.js';

if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('Build with x64 Node.js on Linux.');
}

process.umask(0o022);
const root = resolve('dist/linux');
const app = join(root, 'opt/casewright-studio');
const resources = join(app, 'Resources');
const browsers = join(resources, 'browsers');
const output = resolve('dist/casewright-studio_' + pkg.version + '_amd64.deb');

rmSync(root, { recursive: true, force: true });
mkdirSync(resources, { recursive: true });
install('desktop');
cpSync('desktop/node_modules/node-linux-x64/bin/node', join(resources, 'node'));
cpSync('desktop/node_modules/node-linux-x64/LICENSE', join(resources, 'NODE-LICENSE'));
cpSync('desktop/studio', join(app, 'bin/studio'));
stageStudio(resources);

execFileSync(join(resources, 'node'), ['node_modules/playwright/cli.js', 'install', 'chromium'], {
  cwd: resources, stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
});
rmSync(join(browsers, '.links'), { recursive: true, force: true });

cpSync('desktop/casewright-studio.desktop', join(root, 'usr/share/applications/casewright-studio.desktop'));
mkdirSync(join(root, 'DEBIAN'), { mode: 0o755 });
writeFileSync(join(root, 'DEBIAN/control'), `Package: casewright-studio
Version: ${pkg.version}
Architecture: amd64
Maintainer: Casewright Studio contributors <tseten1996@users.noreply.github.com>
Description: ${pkg.description}
Depends: libasound2, libatk-bridge2.0-0, libatk1.0-0, libatspi2.0-0, libcairo2,
 libcups2, libdbus-1-3, libdrm2, libgbm1, libglib2.0-0, libnspr4, libnss3,
 libpango-1.0-0, libwayland-client0, libx11-6, libxcb1, libxcomposite1,
 libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2, libstdc++6
`);
execFileSync('dpkg-deb', ['--root-owner-group', '-Zgzip', '-z3', '--build', root, output],
  { stdio: 'inherit' });

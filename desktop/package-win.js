import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stageStudio } from './stage.js';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Build with x64 Node.js on Windows.');
}

const app = resolve('dist/Casewright Studio');
const resources = join(app, 'resources');
const browsers = join(resources, 'browsers');
const system = join(process.env.SystemRoot, 'System32');
const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');

// Verify the official archive before extracting or executing the bundled runtime.
const runtime = 'node-v24.24.0-win-x64';
const response = await fetch('https://nodejs.org/dist/v24.24.0/' + runtime + '.zip');
if (!response.ok) throw new Error('Node download failed: ' + response.status);
const bytes = Buffer.from(await response.arrayBuffer());
if (createHash('sha256').update(bytes).digest('hex') !==
    '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc') {
  throw new Error('Unexpected Node archive checksum.');
}

rmSync(app, { recursive: true, force: true });
mkdirSync(resources, { recursive: true });
const archive = join(app, 'runtime.zip');
writeFileSync(archive, bytes);
execFileSync(join(system, 'tar.exe'), ['-xf', archive, '-C', resources, '--strip-components', '1',
  runtime + '/node.exe', runtime + '/LICENSE']);
rmSync(archive);
renameSync(join(resources, 'LICENSE'), join(resources, 'NODE-LICENSE'));
stageStudio(resources);

execFileSync(join(resources, 'node.exe'), ['node_modules/playwright/cli.js', 'install', 'chromium'], {
  cwd: resources, stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
});
// Playwright's cache registration contains the build machine's absolute path.
rmSync(join(browsers, '.links'), { recursive: true, force: true });
execFileSync(compiler, ['/nologo', '/target:winexe', '/reference:System.Windows.Forms.dll',
  '/out:' + join(app, 'Casewright Studio.exe'), resolve('desktop', 'Launcher.cs')], { stdio: 'inherit' });
console.log('Open ' + join(app, 'Casewright Studio.exe'));

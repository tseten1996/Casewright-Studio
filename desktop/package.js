import { signAndNotarize, takeSigningConfig } from './sign.js';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { install, stageStudio } from './stage.js';
import { chromium } from '@playwright/test';
import browsers from '../node_modules/playwright-core/browsers.json' with { type: 'json' };

if (process.platform !== 'darwin') throw new Error('Build the macOS app on a Mac.');
const signing = takeSigningConfig(process.env);
const app = 'dist/Casewright Studio.app';
const contents = join(app, 'Contents');
const resources = join(contents, 'Resources');
const runtime = process.arch === 'arm64' ? 'node-bin-darwin-arm64' : 'node-darwin-x64';
install('desktop');
rmSync(app, { recursive: true, force: true });
mkdirSync(resources, { recursive: true });
cpSync('desktop/Info.plist', join(contents, 'Info.plist'));
cpSync('desktop/studio', join(contents, 'MacOS/studio'));
const node = join('desktop/node_modules', runtime);
cpSync(join(node, 'bin/node'), join(resources, 'node'));
cpSync(join(node, 'LICENSE'), join(resources, 'NODE-LICENSE'));
stageStudio(resources);

// Preserve macOS framework symlinks and include only the pinned browser builds.
const cache = join(chromium.executablePath(), '../../../../../..');
for (const { name, revision } of browsers.browsers) {
  if (!['chromium', 'chromium-headless-shell', 'ffmpeg'].includes(name)) continue;
  const dir = name.replaceAll('-', '_') + '-' + revision;
  execFileSync('/usr/bin/ditto', [join(cache, dir), join(resources, 'browsers', dir)]);
}
if (signing) signAndNotarize(app, signing);
console.log('Open ' + app);

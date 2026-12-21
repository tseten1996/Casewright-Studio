import { chromium } from '@playwright/test';
import { homedir } from 'node:os';
import { constants, copyFile, mkdir } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { browserEnvironment } from './src/sensitive.js';
import { makeServer } from './src/server.js';

// Playwright deletes downloads with the temporary profile. Keep a copy without
// overwriting an earlier export, even when two downloads finish together.
async function saveDownload(download) {
  const source = await download.path();
  const folder = join(homedir(), 'Downloads');
  await mkdir(folder, { recursive: true });
  const { name, ext } = parse(basename(download.suggestedFilename()));
  for (let i = 0; i < 1000; i++) {
    const file = name + (i ? ' (' + i + ')' : '') + ext;
    try {
      return await copyFile(source, join(folder, file), constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Too many downloads with the same name.');
}

if (process.platform !== 'win32') process.umask(0o077);
const server = makeServer(process.env.CASEWRIGHT_DB || undefined, process.env.CASEWRIGHT_APP_ORIGIN);
let context;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  context = await chromium.launchPersistentContext('', {
    headless: false,
    chromiumSandbox: true,
    viewport: null,
    env: browserEnvironment(),
    args: ['--app=about:blank', '--window-size=1280,900'],
    ignoreDefaultArgs: ['about:blank', '--enable-automation'],
  });
  const [page] = context.pages();
  page.on('download', (download) => {
    if (new URL(page.url()).origin !== origin) return;
    saveDownload(download).catch(() => {
      if (process.platform !== 'darwin') {
        return page.evaluate(() => {
          const toast = document.getElementById('toast');
          toast.textContent = 'Could not save the export. Check your Downloads folder and try again.';
          toast.hidden = false;
        }).catch(() => {});
      }
      execFileSync('/usr/bin/osascript', ['-e',
        'display alert "Could not save the export" message "Check your Downloads folder and try again."']);
    });
  });
  const closed = once(/** @type {typeof page & import('node:events').EventEmitter} */ (page), 'close');
  await page.goto(origin);
  await closed;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  if (process.platform === 'darwin') execFileSync('/usr/bin/osascript', ['-e',
    'display alert "Casewright Studio could not start" message "Try rebuilding the app with its bundled Chromium."']);
} finally {
  server.close();
  server.closeAllConnections();
  await context?.close();
}

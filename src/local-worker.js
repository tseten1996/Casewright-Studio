import { createServer } from 'node:net';
import { once } from 'node:events';
import { chromium, expect } from '@playwright/test';
import { performStep } from './plan.js';
import { checkTarget } from './local-runner.js';

let browser, stopping = false;
async function stop() {
  stopping = true;
  await browser?.close().catch(() => {});
}
process.on('disconnect', stop);

async function execute(input, origin) {
  let blocked = false, step = 0;
  const sink = createServer(socket => {
    blocked = true;
    socket.destroy();
  });
  let message = 'Could not launch Chromium. Check your Playwright installation.';
  const denied = { passed: false, message: 'Blocked network request. Use one origin without redirects, WebSockets, SharedWorkers or WebRTC.' };
  try {
    const plan = checkTarget(input, origin);
    // Chromium has no working outbound proxy. Only the handler below fetches HTTP
    // responses, one hop at a time, from the configured numeric loopback origin.
    sink.listen(0, '127.0.0.1');
    await once(sink, 'listening');
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--proxy-server=http://127.0.0.1:' + sink.address().port, '--proxy-bypass-list=<-loopback>',
        '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    if (stopping) return;
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    context.setDefaultTimeout(4000);
    // These APIs can initiate traffic outside Playwright's page routes. Refuse
    // them up front as well as keeping the browser-level network restrictions.
    await context.exposeBinding('__casewrightBlocked', () => { blocked = true; });
    await context.addInitScript(() => {
      const report = window.__casewrightBlocked;
      for (const name of ['SharedWorker', 'RTCPeerConnection', 'webkitRTCPeerConnection']) {
        if (!(name in window)) continue;
        Object.defineProperty(window, name, {
          value: class {
            constructor() {
              void report();
              throw new DOMException('Unavailable in local tests', 'SecurityError');
            }
          },
        });
      }
    });
    await context.routeWebSocket('**/*', socket => {
      blocked = true;
      void socket.close().catch(() => {});
    });
    await context.route('**/*', async route => {
      try {
        const url = new URL(route.request().url());
        if (url.origin !== origin || url.username || url.password || blocked) {
          blocked = true;
        } else {
          const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
          if (response.status() < 300 || response.status() >= 400) {
            await route.fulfill({ response });
            return;
          }
          blocked = true;
        }
      } catch {
        // Never forward browser or application diagnostics to the editor.
      }
      await route.abort().catch(() => {});
    });
    const page = await context.newPage();
    message = 'Could not open the configured local application.';
    const response = await page.goto(plan.url, { timeout: 6000 });
    if (!response?.ok()) return { passed: false, message };
    for (const item of plan.steps) {
      if (blocked) return denied;
      step++;
      if (process.connected) process.send({ step });
      message = 'Step ' + step + ' failed. Check the locator and expected result.';
      await performStep(page, expect.configure({ timeout: 2000 }), item);
    }
    return blocked ? denied : { passed: true, message: 'All local application steps passed in Chromium.' };
  } catch {
    return blocked ? denied : { passed: false, message };
  } finally {
    await stop();
    sink.close();
  }
}

process.on('message', async data => {
  if (data.stop) return stop();
  const result = await execute(data.plan, data.origin);
  if (process.connected) {
    process.send(result || { passed: false, message: 'Run cancelled.' });
    process.disconnect();
  }
});

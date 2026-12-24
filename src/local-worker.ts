import { compareScreenshot } from './screenshot.js';
import { launchError } from './browsers.js';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { chromium, expect, type Browser, type BrowserContext, type Request } from '@playwright/test';
import { failureCause } from './failure.js';
import { AccessibilityFailure, resolveLocator, performStep, requestChecks, requestTimeout } from './plan.js';
import { checkTarget, type WorkerInput } from './local-runner.js';
import { sensitiveSegment } from './sensitive.js';
import type { AppError } from './triage.js';

// Keep only bounded metadata from the untrusted app. Never decode paths for display.
function requestSummary(method: string, pathname: string, step: number) {
  let path = '[redacted]';
  if (pathname.length <= 512) {
    try {
      const decoded = decodeURIComponent(pathname);
      if (!/[?#%;=\x00-\x1f]/.test(decoded) && !decoded.split('/').some(sensitiveSegment))
        path = pathname;
    } catch {
      // Malformed escapes stay redacted.
    }
  }
  return {
    method: /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method) ? method : 'OTHER',
    path,
    step: step || null,
    status: null,
  };
}

// Keep the newest 50, because only errors near the failed step affect triage.
// Console noise goes first so it cannot push out an uncaught page error.
function recordError(errors: AppError[], error: AppError) {
  if (errors.length >= 50) errors.splice(Math.max(0, errors.findIndex(({ kind }) => kind === 'console')), 1);
  errors.push(error);
}

let browser: Browser, stopping = false;
async function stop() {
  stopping = true;
  await browser?.close().catch(() => {});
}
process.on('disconnect', stop);

type Capture = {
  requests: ReturnType<typeof requestSummary>[], omitted: number, errors: AppError[],
  serverErrors: Record<number, number>, candidate?: string, needsBaseline?: boolean,
};

async function execute(
  input: unknown, origin: string, report: Capture, captureTrace: boolean,
  replay: WorkerInput['replay'], viewport: WorkerInput['viewport'], baselines: WorkerInput['baselines'],
) {
  let context: BrowserContext;
  let blocked = false, step = 0;
  const sink = createServer(socket => {
    blocked = true;
    socket.destroy();
  });
  let message = 'Could not launch Chromium. Check your Playwright installation.';
  const denied = () => ({
    passed: false,
    failedStep: step || undefined,
    cause: 'blocked network request',
    message: (step ? 'Step ' + step + ' failed. ' : '') +
      'Blocked network request. Use one origin without redirects, WebSockets, SharedWorkers or WebRTC.',
  });
  try {
    const plan = checkTarget(input, origin);
    if (replay) plan.steps = plan.steps.slice(0, replay.before - 1);
    // Chromium has no working outbound proxy. Only the handler below fetches HTTP
    // responses, one hop at a time, from the configured numeric loopback origin.
    sink.listen(0, '127.0.0.1');
    await once(sink, 'listening');
    browser = await chromium.launch({
      headless: !replay,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--proxy-server=http://127.0.0.1:' + (sink.address() as import('node:net').AddressInfo).port, '--proxy-bypass-list=<-loopback>',
        '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    if (stopping) return;
    context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false });
    context.setDefaultTimeout(4000);
    // These APIs can initiate traffic outside Playwright's page routes. Refuse
    // them up front as well as keeping the browser-level network restrictions.
    await context.exposeBinding('__casewrightBlocked', () => { blocked = true; });
    await context.addInitScript(() => {
      const report = (window as Window & {__casewrightBlocked?: () => void}).__casewrightBlocked;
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
        if (url.origin !== origin || url.username || url.password || (replay?.demo && url.href !== plan.url) || blocked) {
          blocked = true;
        } else {
          const entry = requestSummary(route.request().method(), url.pathname, step);
          if (report.requests.length < 500) report.requests.push(entry);
          else report.omitted++;
          const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
          entry.status = response.status();
          // Count by arrival step, even for requests that started earlier or are not listed.
          if (entry.status >= 500 && entry.status <= 599)
            report.serverErrors[step] = (report.serverErrors[step] ?? 0) + 1;
          if (entry.status < 300 || entry.status >= 400) {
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
    context.on('weberror', () => recordError(report.errors, { kind: 'page', step }));
    context.on('console', entry => {
      // Response statuses already cover failed resources.
      if (entry.type() === 'error' && !entry.text().startsWith('Failed to load resource'))
        recordError(report.errors, { kind: 'console', step });
    });
    if (captureTrace) await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    const statuses = new Map<number, Promise<number | null>>();
    const sent = new Set<number>();
    function armChecks(start: number) {
      const observers: ((request: Request) => void)[] = [];
      for (const index of requestChecks(plan.steps, start)) {
        const { action, method, path } = plan.steps[index];
        const matches = (request: Request) => {
          const url = new URL(request.url());
          return request.method() === method && url.origin === origin && url.pathname === path;
        };
        if (action === 'noRequest') {
          const observe = (request: Request) => { if (matches(request)) sent.add(index); };
          observers.push(observe);
          page.on('request', observe);
          continue;
        }
        // Handle rejection immediately, even if the trigger itself fails.
        statuses.set(index, page.waitForRequest(matches, { timeout: requestTimeout }).then(async request => (await request.response())?.status()).catch(() => null));
      }
      return async () => {
        // Match the export's navigation-safe round trip before detaching listeners.
        if (observers.length) await page.locator(':root').waitFor({ state: 'attached' });
        for (const observe of observers) page.off('request', observe);
      };
    }
    const endNavigation = armChecks(0);
    message = 'Could not open the configured local application.';
    const response = await page.goto(plan.url, { timeout: 6000 });
    await endNavigation();
    if (!response?.ok()) return blocked ? denied() : { passed: false, message, cause: 'unknown' };
    for (const item of plan.steps) {
      if (blocked) return denied();
      step++;
      if (process.connected) process.send({ step });
      if (item.action === 'noRequest') {
        message = 'Step ' + step + ' failed. A matching request was sent.';
        expect(sent.has(step - 1)).toBe(false);
        continue;
      }
      if (item.action === 'request') {
        const status = await statuses.get(step - 1);
        message = 'Step ' + step + (status == null
          ? ' failed. No matching request with a response.'
          : ' failed. Expected HTTP ' + item.status + ', received ' + status + '.');
        expect(status).toBe(item.status);
        continue;
      }
      const endStep = armChecks(step);
      message = 'Step ' + step + (item.action === 'url'
        ? ' failed. The page URL path did not match.'
        : ' failed. Check the locator and expected result.');
      if (item.action === 'screenshot') {
        const target = item.locator ? resolveLocator(page, item.locator) : page;
        await compareScreenshot(target, baselines[item.value], png => {
          if (blocked) return;
          report.candidate = png.toString('base64');
          if (!baselines[item.value]) report.needsBaseline = true;
        });
      } else await performStep(page, expect.configure({ timeout: 2000 }), item);
      await endStep();
    }
    if (blocked) return denied();
    if (replay) {
      message = 'Could not open the Playwright recorder.';
      // The pinned Playwright codegen CLI uses this hook. Attach only after
      // replay so the Inspector records new actions on the existing page.
      await (context as BrowserContext & { _enableRecorder(options: object): Promise<void> })._enableRecorder({
        language: 'playwright-test', mode: 'recording', outputFile: replay.outputFile, handleSIGINT: false,
      });
      process.send({ recording: true });
      if (!page.isClosed()) await once((page as typeof page & import('node:events').EventEmitter), 'close');
      return blocked ? denied() : { passed: true, message: 'Recorder closed.' };
    }
    return { passed: true, message: 'All local application steps passed.' };
  } catch (error) {
    if (error.message === 'Screenshot did not stabilize.')
      message = 'Step ' + step + ' failed. Screenshot did not stabilize.';
    if (error.message === 'Screenshot differs from baseline.')
      message = 'Step ' + step + ' failed. Screenshot differs from baseline.';
    if (!browser && !blocked) message = launchError('chromium', error.message);
    if (blocked) return denied();
    if (error instanceof AccessibilityFailure) {
      return {
        passed: false, failedStep: step, cause: 'assertion did not match',
        message: 'Step ' + step + ' failed. Accessibility violations found.',
        violations: error.violations,
      };
    }
    return { passed: false, failedStep: step, message, cause: failureCause(error) };
  } finally {
    if (captureTrace && !stopping && context) {
      await context.tracing.stop({ path: 'trace.zip' }).catch(() => {});
    }
    await stop();
    sink.close();
  }
}

process.on('message', async (data: WorkerInput) => {
  if (data.stop) return stop();
  const report: Capture = { requests: [], omitted: 0, errors: [], serverErrors: {} };
  const result = await execute(data.plan, data.origin, report, data.captureTrace, data.replay, data.viewport, data.baselines);
  if (process.connected) {
    // A review PNG can exceed the IPC buffer. Drain the write before closing.
    process.send(result ? { ...result, ...report } : { passed: false, message: 'Run cancelled.' }, () => {
      if (process.connected) process.disconnect();
    });
  }
});

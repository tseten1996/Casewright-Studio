import { browserLabel, launchError } from './browsers.js';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { failureCause } from './failure.js';
import { traceSkipReason } from './sensitive.js';
import { compilePlan } from './plan.js';

const cliUrl = import.meta.resolve('@playwright/test/cli');
const cli = fileURLToPath(cliUrl);

function config(baseURL, faulty, skipTrace, browserName, viewport) {
  return {
    testDir: '.',
    testMatch: 'demo.spec.ts',
    outputDir: 'results',
    preserveOutput: 'always',
    reporter: [['json', { outputFile: 'report.json' }]],
    workers: 1,
    retries: 0,
    timeout: 12_000,
    globalTimeout: 20_000,
    expect: { timeout: 2_000 },
    use: {
      baseURL,
      browserName,
      viewport,
      headless: true,
      actionTimeout: 4_000,
      navigationTimeout: 5_000,
      serviceWorkers: 'block',
      launchOptions: browserName === 'chromium' ? { executablePath: process.env.CHROMIUM_PATH } : {},
      extraHTTPHeaders: faulty ? { 'X-Casewright-Fixture': 'faulty' } : {},
      trace: skipTrace ? 'off' : { mode: 'on', sources: false },
      screenshot: 'off',
      video: 'off',
    },
  };
}

function execute(cwd: string) {
  // Keep browser profiles and Playwright's TypeScript cache inside this run.
  const env = { TMPDIR: cwd, TMP: cwd, TEMP: cwd };
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'LOCALAPPDATA',
    'SystemRoot',
    'XDG_CACHE_HOME',
    'PLAYWRIGHT_BROWSERS_PATH',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'test', '--config', 'playwright.config.cjs'], {
      cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: 'ignore',
      timeout: 25_000,
      killSignal: 'SIGKILL',
    });
    child.once('error', () =>
      reject(new Error('Could not start the Playwright CLI. Run npm ci and try again.')),
    );
    child.once('close', (code, signal) => {
      if (signal) reject(new Error('The demo run exceeded its time limit or was interrupted.'));
      else resolve(code);
    });
  });
}

// Never return snippets, paths, locators or text copied from the reporter.
function describeFailure(result, cause, browserName) {
  const message = stripVTControlCharacters(result.error?.message ?? '');
  // A locator or expected value in the call log can itself contain error names.
  const [heading] = message.split('\n', 1);
  if (heading === 'Error: Screenshot did not stabilize.') return 'Screenshot did not stabilize.';
  if (heading === 'Error: Screenshot differs from baseline.') return 'Screenshot differs from baseline.';
  if (heading.startsWith('Error: browserType.launch:')) throw new Error(launchError(browserName, heading));
  if (cause === 'target not found') return 'No element matched the locator.';
  if (cause === 'target not unique')
    return 'The locator matched multiple elements. Choose a more specific target.';
  if (heading.includes('not.toHaveCount')) return 'The number of matching elements equaled the excluded count.';
  if (heading.includes('not.toHaveText')) return 'The element matched the excluded text.';
  if (heading.includes('not.toHaveValue')) return 'The field matched the excluded value.';
  if (heading.includes('toHaveCount')) {
    const counts = /^Expected(?: count)?: +(\d+)\r?\nReceived(?: count)?: +(\d+)$/m.exec(message);
    if (counts) return `Expected ${counts[1]} matching elements, received ${counts[2]}.`;
    return 'The number of matching elements differed from the expected count.';
  }
  if (heading.includes('toHaveURL')) return 'The page URL path did not match.';
  if (heading.includes('toHaveText')) return 'The element did not match the expected text.';
  if (heading.includes('toHaveValue')) return 'The field did not match the expected value.';
  if (heading.includes('toBeVisible')) return 'The expected element was not visible.';
  if (heading.includes('toBeHidden')) return 'The element was still visible.';
  if (heading.includes('toBeEmpty')) return 'The expected element was not empty.';
  if (heading.includes('not.toBeChecked')) return 'The control was still checked.';
  if (heading.includes('toBeChecked')) return 'The expected control was not checked.';
  if (heading.includes('page.goto')) return browserLabel(browserName) + ' could not open the local demo.';
  if (result.status === 'timedOut' || heading.includes('Timeout'))
    return 'A step timed out. Check the locator and whether the control is ready.';
  return 'The demo test failed. Check the actions and expected results.';
}

function summarize(report, code, browserName) {
  const test = report.suites[0]?.specs[0]?.tests[0];
  const result = test?.results[0];
  if (!result || report.errors.length)
    throw new Error('Playwright could not complete the demo. Check the installation and time limit.');
  if (code === 0 && result.status === 'passed' && report.stats.expected === 1) {
    return { passed: true, message: 'All demo steps passed.' };
  }
  // Demo steps run sequentially and stop on failure, including inside multiline scans.
  const started = test.annotations.findLast(item => item.type === 'demo-step-start');
  const step = Number(started?.description ?? 0);
  const prefix = step ? `Step ${step} failed. ` : '';
  const cause = failureCause(result.error, result.status);
  return { passed: false, failedStep: step, message: prefix + describeFailure(result, cause, browserName), cause };
}

// The compiler validates the complete input before the runner uses its steps.
export type DemoInput = {
  title: string, url: string,
  steps: { action: string, value?: string, locator?: { by: string, role?: string, name: string, container?: { hasText: string } } }[],
};

export async function runDemo(
  plan: DemoInput, baseURL: string, faulty = false,
  traces?: { save(path: string): Promise<string> }, browserName = 'chromium',
  viewport?: object, baselines?: Record<string, string>,
) {
  const browser = browserLabel(browserName);
  if (plan?.url !== '/demo') throw new Error('Only /demo plans can run locally.');
  const port = typeof baseURL === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(baseURL)?.[1];
  if (!port || Number(port) > 65535)
    throw new Error('The demo requires a numeric loopback origin and port.');
  if (typeof faulty !== 'boolean') throw new Error('Choose a valid demo fixture.');
  const source = compilePlan(plan, { studioRun: true, allowRedacted: true, observeDemo: true, originalValues: true, baselines });
  const skipTrace = traceSkipReason(plan);
  const start = performance.now();
  const cwd = await mkdtemp(join(tmpdir(), 'casewright-demo-'));
  try {
    // Packaged resources can be read-only. Resolve the generated spec's import
    // against the bundled Playwright even when running outside the app.
    await symlink(new URL('../../', cliUrl), join(cwd, 'node_modules'), 'junction');
    for (const file of ['demo-changes.js', 'sensitive.js', 'screenshot.js'])
      await copyFile(new URL(file, import.meta.url), join(cwd, file));
    await writeFile(join(cwd, 'demo.spec.ts'), source);
    await writeFile(
      join(cwd, 'playwright.config.cjs'),
      'module.exports = ' + JSON.stringify(config(baseURL, faulty, skipTrace, browserName, viewport)),
    );
    const code = await execute(cwd);
    let report;
    try {
      report = JSON.parse(await readFile(join(cwd, 'report.json'), 'utf8'));
    } catch {
      throw new Error('Playwright did not produce a readable report. Check the local installation.');
    }
    const result: ReturnType<typeof summarize> & { stepChanges?: object[], candidate?: string, traceSkipReason?: string, trace?: string } = summarize(report, code, browserName);
    const test = report.suites[0].specs[0].tests[0];
    result.stepChanges = test.annotations
      .filter(item => item.type === 'demo-step')
      .map(item => JSON.parse(item.description));
    const { attachments } = test.results[0];
    const candidate = attachments.find(item => item.name === 'candidate');
    if (candidate) result.candidate = candidate.body;
    const trace = attachments.find(item => item.name === 'trace');
    if (skipTrace) result.traceSkipReason = skipTrace;
    else if (traces && (!candidate || baselines[plan.steps[result.failedStep - 1].value])) result.trace = trace ? await traces.save(trace.path).catch(() => null) : null;
    return { ...result, browser, durationMs: Math.round(performance.now() - start) };
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

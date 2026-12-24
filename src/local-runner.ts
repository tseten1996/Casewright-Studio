import { fork } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRowSteps, validatePlan } from './plan.js';
import { configuredSecrets, sensitive, traceSkipReason } from './sensitive.js';
import type { AppError } from './triage.js';

// Never derive the allowlist from a plan, recording or browser request.
export function localOrigin(value: string, studio?: string) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(value)?.[1];
  return port && Number(port) >= 1024 && Number(port) <= 65535 && value !== studio ? value : '';
}

export function checkTarget(input: unknown, origin: string) {
  const plan = validatePlan(input, { allowRedacted: true });
  checkLocalUrl(plan.url, origin);
  const serialized = JSON.stringify(plan);
  if (configuredSecrets().some(key => serialized.includes(key)) || plan.steps.some(({ value }) =>
    sensitive('', value?.trim() || '')
  )) throw new Error('Remove sensitive inputs before running.');
  return plan;
}

export function checkLocalUrl(url: string, origin: string) {
  if (!localOrigin(origin) || !(url === origin || url.startsWith(origin + '/')) || new URL(url).origin !== origin)
    throw new Error('Choose a URL on the configured local application.');
  let path;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    throw new Error('Check the local application URL.');
  }
  if (/(?:^|\/)(?:access[-_]?token|token|secret|api[-_]?key|password|reset[-_]?password|magic[-_]?link)(?:[=/:]|$)/i.test(path)
    || path.split('/').some(part => sensitive('', part)) || configuredSecrets().some(key => path.includes(key)))
    throw new Error('Remove sensitive URL values before running.');
}

export async function runLocal(
  input: unknown, origin: string, signal: AbortSignal, timeout?: number,
  traces?: WorkerOptions['traces'], viewport?: Viewport, baselines: Record<string, string>[] = [],
): Promise<LocalResult> {
  const { rows, ...plan } = checkTarget(input, origin);
  const options = { timeout, traces, viewport, skipTrace: traceSkipReason(plan) };
  const browser = 'Chromium';
  if (!rows) return { ...await runWorker(plan, origin, signal, { ...options, baselines: baselines[0] }), browser };

  // Each changed pair can hold two 4 MiB PNGs. Reserve a separate slot
  // for the first missing baseline, which pauses the batch for setup.
  let differences = 0;
  const results: LocalResult['rows'] = [];
  for (const { name, values } of rows) {
    if (signal.aborted) break;
    const resolved = { ...plan, steps: resolveRowSteps(plan.steps, values) };
    try {
      const report = await runWorker(resolved, origin, signal, { ...options, baselines: baselines[results.length] });
      if (report.candidate && !report.needsBaseline && ++differences > 4) {
        delete report.candidate;
        report.message += ' Review limit reached. Resolve earlier differences and run again.';
      }
      results.push({ name, ...report });
      if (report.needsBaseline) break;
    } catch (error) {
      if (signal.aborted) break;
      if (!error.workerFailure) throw error;
      results.push({ name, passed: false, message: error.message, failedStep: error.failedStep, requests: [] });
    }
  }
  const cancelled = results.length < rows.length && !results.at(-1)?.needsBaseline;
  return { browser, rows: results, cancelled, passed: !cancelled && results.every(row => row.passed) };
}

export async function replayLocal(
  input: unknown, origin: string, signal: AbortSignal, replay: WorkerOptions['replay'],
): Promise<Pick<WorkerReport, 'passed' | 'source' | 'message' | 'failedStep'>> {
  const { passed, message, failedStep, source } = await runWorker(checkTarget(input, origin), origin, signal, { replay });
  return { passed, message, failedStep, source };
}

type LocalResult = Partial<WorkerReport> & {
  browser: string, passed: boolean, rows?: (WorkerReport & { name: string })[], cancelled?: boolean,
  history?: Awaited<ReturnType<typeof import('./github.js').githubHistory>>,
};

type WorkerReport = {
  requests: { method: string, path: string, step: number | null, status: number | null }[],
  errors?: AppError[], serverErrors?: Record<number, number>,
  cause?: string, omitted?: number, violations?: import('./plan.js').AccessibilityFailure['violations'],
  passed: boolean, durationMs?: number, message?: string, failedStep?: number,
  candidate?: string, needsBaseline?: boolean, source?: string, trace?: string | void, traceSkipReason?: string,
};

type WorkerMessage = (WorkerReport & { recording?: never, step?: never })
  | { recording: true, step?: never } | { step: number, recording?: never };

type Viewport = { width: number, height: number };

export type WorkerInput = {
  stop?: boolean, plan?: unknown, origin?: string, captureTrace?: boolean,
  replay?: WorkerOptions['replay'], viewport?: Viewport, baselines?: Record<string, string>,
};

type WorkerOptions = {
  timeout?: number, traces?: { save(path: string): Promise<string | void> }, viewport?: Viewport,
  replay?: { before: number, demo: boolean, outputFile?: string }, skipTrace?: string, baselines?: Record<string, string>,
};

async function runWorker(plan: object, origin: string, signal: AbortSignal,
  { timeout = 25000, traces, viewport, replay, skipTrace, baselines = {} }: WorkerOptions) {
  const start = performance.now();
  const cwd = await mkdtemp(join(tmpdir(), 'casewright-app-'));
  try {
    const env: NodeJS.ProcessEnv = { TMPDIR: cwd, TMP: cwd, TEMP: cwd };
    for (const name of ['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'SystemRoot',
      'XDG_CACHE_HOME', 'PLAYWRIGHT_BROWSERS_PATH', 'CHROMIUM_PATH']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    if (replay) {
      for (const name of ['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR'])
        if (process.env[name]) env[name] = process.env[name];
      replay = { ...replay, outputFile: join(cwd, 'recording.ts') };
    }
    const report = await new Promise<WorkerReport>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Run cancelled.'));
      const child = fork(new URL('./local-worker.js', import.meta.url), [], {
        cwd, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let result: WorkerReport, stopped: string, force: NodeJS.Timeout, step: number;
      function stop(reason: string) {
        if (stopped) return;
        stopped = reason;
        if (child.connected) child.send({ stop: true }, () => {});
        force = setTimeout(() => child.kill('SIGKILL'), 1500);
      }
      const cancel = () => stop('Run cancelled.');
      const limit = setTimeout(() => stop(step
        ? 'Local application run timed out during step ' + step + '.'
        : 'Local application run timed out before the first step.'), timeout);
      signal.addEventListener('abort', cancel, { once: true });
      child.on('error', () => stop('Could not start the local worker.'));
      child.on('message', (data: WorkerMessage) => {
        if (replay && data.recording) clearTimeout(limit);
        else if (Number.isInteger(data.step)) step = data.step;
        else result = data as WorkerReport;
      });
      child.once('close', code => {
        clearTimeout(limit);
        clearTimeout(force);
        signal.removeEventListener('abort', cancel);
        if (stopped || code !== 0 || !result)
          reject(Object.assign(new Error(stopped || 'Local worker stopped unexpectedly.'), {
            workerFailure: true, failedStep: step,
          }));
        else resolve({ ...result, durationMs: Math.round(performance.now() - start) });
      });
      child.send({ plan, origin, viewport, baselines, captureTrace: !replay && !skipTrace, replay } satisfies WorkerInput);
    });
    if (replay) {
      // Inspector flushes its generated test on context close, before worker exit.
      if (report.passed) report.source = await readFile(replay.outputFile, 'utf8');
      return report;
    }
    if (skipTrace) report.traceSkipReason = skipTrace;
    else if (traces && !report.needsBaseline) report.trace = await traces.save(join(cwd, 'trace.zip')).catch(() => null);
    return report;
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

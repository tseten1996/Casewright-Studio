import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type Scenario, scenarioDigest, validateScenario } from './scenario.js';
import {
  ApprovalRequiredError, RunnerRegistry, runScenario, StaleApprovalError, type ScenarioRunContext, type ScenarioRunOutcome,
  type ScenarioRunResult,
} from './scenario-runner.js';

export type JobSpec = {
  // Names the job and its artifact folder. Submitting the same job twice runs it once.
  id: string;
  scenario: unknown;
  // Take this from the stored human approval. Never compute it from the scenario being run.
  approvedDigest: string | undefined;
  // Starts when the job starts, not while it waits for a worker.
  timeoutMs?: number;
};

export type JobResult = {
  id: string;
  artifactDir: string;
  // Null when the runner started but reported no valid cost. The real cost is then unknown, not zero.
  costUsd: number | null;
  run: ScenarioRunResult;
};

export type WorkerPoolOptions = {
  // Each job gets a new private folder here, so parallel jobs cannot prune or overwrite each other's files.
  artifactRoot: string;
  // Give this folder to the runner's trace store and any other output.
  registryFor: (artifactDir: string) => RunnerRegistry;
  maxConcurrency?: number;
};

const concurrencyLimit = 8;
const maxTimeout = 7_200_000;
const fields = ['id', 'scenario', 'approvedDigest', 'timeoutMs'];

const reportedUsage = z.object({ usage: z.object({ costUsd: z.number().nonnegative() }) });

type Job = { id: string; scenario: Scenario; approvedDigest: string; timeoutMs: number };

function checkJob(spec: JobSpec): Job {
  if (Object.keys(spec).some(key => !fields.includes(key))) throw new Error('The job has an unknown field.');
  const { id, approvedDigest, timeoutMs = 120_000 } = spec;
  // Lowercase only, because some file systems ignore case.
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
    throw new Error('Job ID must be 1 to 64 lowercase letters, digits or hyphens.');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeout)
    throw new Error(`Choose a deadline from 1 to ${maxTimeout} ms.`);
  if (!approvedDigest) throw new ApprovalRequiredError();
  // A validated copy, so the caller cannot change a waiting job.
  const scenario = validateScenario(spec.scenario);
  if (scenarioDigest(scenario) !== approvedDigest) throw new StaleApprovalError();
  return { id, scenario, approvedDigest, timeoutMs };
}

export class WorkerPool {
  private free: number;
  private waiting = new Set<() => void>();
  private jobs = new Map<string, { job: Job; stop: AbortController; result: Promise<JobResult> }>();
  private stop = new AbortController();
  // Workers whose run has ended but whose runner is still working.
  private abandoned = 0;
  private maxConcurrency: number;

  constructor(private options: WorkerPoolOptions) {
    const { maxConcurrency = 2 } = options;
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > concurrencyLimit)
      throw new Error(`Choose a concurrency limit from 1 to ${concurrencyLimit}.`);
    this.maxConcurrency = this.free = maxConcurrency;
  }

  // Throws before anything runs when the job is invalid or its approval does not match.
  submit(spec: JobSpec): Promise<JobResult> {
    const job = checkJob(spec);
    const known = this.jobs.get(job.id);
    if (known) {
      if (!isDeepStrictEqual(known.job, job)) throw new Error(`Job ID ${job.id} is already used for different work.`);
      return known.result;
    }
    const stop = new AbortController();
    const result = this.start(job, AbortSignal.any([this.stop.signal, stop.signal]));
    this.jobs.set(job.id, { job, stop, result });
    return result;
  }

  // Without an ID, stops every job and closes the pool. Later jobs are cancelled before they start.
  cancel(id?: string) {
    (id === undefined ? this.stop : this.jobs.get(id)?.stop)?.abort();
  }

  // Resolves to false when the job is cancelled before a worker is free.
  private async acquire(signal: AbortSignal) {
    if (signal.aborted) return false;
    if (this.free > 0) {
      this.free--;
      return true;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const take = () => resolve(true);
    this.waiting.add(take);
    signal.addEventListener('abort', () => {
      if (this.waiting.delete(take)) resolve(false);
    }, { once: true });
    return promise;
  }

  private release() {
    const [next] = this.waiting;
    if (!next) {
      this.free++;
      return;
    }
    this.waiting.delete(next);
    next();
  }

  // Releasing the worker earlier would let more than maxConcurrency runners work at once.
  private releaseAfter(running: Promise<unknown>) {
    this.abandoned++;
    const release = () => {
      this.abandoned--;
      this.release();
    };
    running.then(release, release);
    // No worker may ever become free, so do not leave the other jobs waiting.
    if (this.abandoned === this.maxConcurrency) this.cancel();
  }

  private async start({ id, scenario, approvedDigest, timeoutMs }: Job, signal: AbortSignal): Promise<JobResult> {
    const acquired = await this.acquire(signal);
    const artifactDir = join(this.options.artifactRoot, 'job-' + id);
    let started = false;
    let running: Promise<ScenarioRunOutcome> | undefined;
    const dispatch = async (scenario: Scenario, context: ScenarioRunContext) => {
      const start = performance.now();
      const runner = await this.prepare(scenario.kind, artifactDir);
      // The job can be cancelled or expire during setup, and a runner may only listen for later aborts.
      context.signal.throwIfAborted();
      // Blocking setup can delay the deadline timer. runScenario reports this as a timeout.
      if (performance.now() - start >= timeoutMs) throw new Error('The deadline passed during setup.');
      started = true;
      return runner.run(scenario, context);
    };
    const registry = new RunnerRegistry();
    registry.register({
      kind: scenario.kind,
      run: (scenario, context) => running = dispatch(scenario, context).finally(() => { running = undefined; }),
    });
    try {
      const run = await runScenario(scenario, { registry, approvedDigest, timeoutMs, signal });
      const reported = reportedUsage.safeParse(run.evidence);
      const costUsd = reported.success ? reported.data.usage.costUsd : null;
      return { id, artifactDir, costUsd: started ? costUsd : 0, run };
    } finally {
      if (running) this.releaseAfter(running);
      else if (acquired) this.release();
    }
  }

  private async prepare(kind: Scenario['kind'], artifactDir: string) {
    try {
      await mkdir(this.options.artifactRoot, { recursive: true, mode: 0o700 });
      await mkdir(artifactDir, { mode: 0o700 });
    } catch {
      // The original message contains a local path.
      throw new Error('Could not create a new artifact folder for this job. It may exist from an earlier run.');
    }
    return this.options.registryFor(artifactDir).get(kind);
  }
}

export async function runParallelJobs(
  specs: JobSpec[], { signal, ...options }: WorkerPoolOptions & { signal?: AbortSignal },
) {
  const pool = new WorkerPool(options);
  const cancel = () => pool.cancel();
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  const start = performance.now();
  let jobs: Promise<JobResult>[];
  try {
    // A repeated job returns the same promise, so it is reported and counted once.
    jobs = [...new Set(specs.map(spec => pool.submit(spec)))];
  } catch (error) {
    // Jobs start asynchronously, so none of this batch has reached a runner yet.
    cancel();
    signal?.removeEventListener('abort', cancel);
    throw error;
  }
  const results = await Promise.all(jobs).finally(() => signal?.removeEventListener('abort', cancel));
  const count = (verdict: ScenarioRunResult['verdict']) => results.filter(({ run }) => run.verdict === verdict).length;
  return {
    results,
    totals: {
      passed: count('passed'), failed: count('failed'), cancelled: count('cancelled'),
      durationMs: results.reduce((sum, { run }) => sum + run.durationMs, 0),
      costUsd: results.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0),
      unmetered: results.filter(({ costUsd }) => costUsd === null).length,
      elapsedMs: Math.round(performance.now() - start),
    },
  };
}

// Contract for a future opt-in worker on another machine. Nothing implements or calls it, and no
// setting turns it on. docs/runner.md lists what must exist first.
export type RemoteJob = {
  schema: 'casewright.remote-job/v1';
  // Idempotency key. A retry with the same ID must not run or bill the job twice.
  id: string;
  scenario: Scenario;
  // The worker must compute the scenario's digest itself and refuse a mismatch.
  approvedDigest: string;
  timeoutMs: number;
  maxCostUsd: number;
};

export interface RemoteWorker {
  // A shared process, user account or host is not enough.
  isolation: 'container' | 'microvm';
  // Resolves only after the sandbox is destroyed, including after an abort. The outcome is untrusted.
  run(job: RemoteJob, context: ScenarioRunContext): Promise<ScenarioRunOutcome>;
}

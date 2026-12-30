import { fork } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentSource } from './agent-eval.js';
import type { Blueprint } from './blueprint.js';
import { type GuardrailCase, type GuardrailProof, type GuardrailTarget, runGuardrailPack } from './guardrail-packs.js';
import type { ScaffoldFile } from './scaffold.js';

/** Check ids by what Studio can say about them. Protocol checks need installed packages, so Studio never runs them. */
export type Checks = { contract: string[], protocol: string[], behavior: string[] };
type Outcome = 'passed' | 'failed' | 'not-run' | 'todo';
export type CheckResult = { passed: boolean } & Record<keyof Checks, { id: string, outcome: Outcome }[]> & { guardrails?: GuardrailProof };
/** A mocked agent to attack. The blueprint always comes from the scaffold, so a proof cannot cover another version. */
export type GuardrailCheck = Omit<GuardrailTarget, 'blueprint'> & { decide: AgentSource['decide'], cases?: GuardrailCase[] };

// Only contract and protocol ids contain a slash, so a seam id can never match one.
export function listChecks({ servers, seams }: Blueprint): Checks {
  const generated = servers.filter(({ kind }) => kind === 'scaffold').map(({ id }) => id);
  return {
    contract: generated.flatMap(id => [id + '/matches-blueprint', id + '/rejects-invalid-calls']),
    protocol: generated.map(id => id + '/protocol'),
    behavior: seams.map(({ id }) => id),
  };
}

const cancelled = 'Contract checks cancelled.';

/** Accepts a report only if it holds every expected check once, with an outcome that kind of check can have. */
function readReport(message: unknown, { contract, protocol, behavior }: Checks): CheckResult | undefined {
  const expected = new Map<unknown, Outcome[]>();
  for (const id of contract) expected.set(id, ['passed', 'failed']);
  for (const id of behavior) expected.set(id, ['todo']);
  if (!Array.isArray(message) || message.length !== expected.size) return;
  const failed = new Set<unknown>();
  for (const entry of message) {
    if (!expected.get(entry?.id)?.includes(entry.outcome)) return;
    expected.delete(entry.id);
    if (entry.outcome === 'failed') failed.add(entry.id);
  }
  return {
    // A blueprint without generated servers has no contracts to break, so a complete report passes.
    passed: !failed.size,
    contract: contract.map(id => ({ id, outcome: failed.has(id) ? 'failed' : 'passed' })),
    protocol: protocol.map(id => ({ id, outcome: 'not-run' })),
    behavior: behavior.map(id => ({ id, outcome: 'todo' })),
  };
}

async function runGuardrails(
  blueprint: string, { agents, scenario, decide, cases }: GuardrailCheck, signal: AbortSignal, timeout: number,
) {
  const target = { blueprint: JSON.parse(blueprint), agents, scenario };
  const deadline = new AbortController();
  const limit = setTimeout(() => deadline.abort(), timeout);
  try {
    return await runGuardrailPack(target, decide, { cases, signal: AbortSignal.any([signal, deadline.signal]) });
  } catch (error) {
    if (signal.aborted) throw new Error(cancelled);
    throw deadline.signal.aborted ? new Error('The guardrail checks timed out.') : error;
  } finally {
    clearTimeout(limit);
  }
}

/**
 * Runs the contract tests of a generated scaffold in a temporary folder. Rejects unless the worker sends one valid report.
 * The optional guardrail pack then runs in this process, with its own timeout, and must pass too.
 */
export async function runChecks(
  files: ScaffoldFile[], checks: Checks, signal: AbortSignal, timeout = 15_000, guardrails?: GuardrailCheck,
): Promise<CheckResult> {
  // The permission model compares real paths, and the temporary folder is a link on macOS.
  const staging = await mkdtemp(join(await realpath(tmpdir()), 'casewright-scaffold-'));
  let result: CheckResult, blueprint: string;
  try {
    const worker = join(staging, 'worker.mjs');
    await copyFile(new URL('./scaffold-check-worker.mjs', import.meta.url), worker);
    for (const { path, content } of files) {
      const file = join(staging, 'scaffold', path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    result = await runWorker(worker, staging, checks, signal, timeout);
    // Attack the blueprint that the worker checked. A path can repeat in `files`, and the worker cannot write to staging.
    if (guardrails) blueprint = await readFile(join(staging, 'scaffold', 'blueprint.json'), 'utf8');
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
  // The run can still be cancelled while the folder is removed, after the worker has reported.
  if (signal.aborted) throw new Error(cancelled);
  if (!guardrails) return result;
  const proof = await runGuardrails(blueprint, guardrails, signal, timeout);
  return { ...result, passed: result.passed && proof.passed, guardrails: proof };
}

function runWorker(worker: string, staging: string, checks: Checks, signal: AbortSignal, timeout: number) {
  return new Promise<CheckResult>((resolve, reject) => {
    if (signal.aborted) return reject(new Error(cancelled));
    // Windows cannot start Node without SystemRoot. Pass nothing else from Studio's environment.
    const { SystemRoot } = process.env;
    const child = fork(worker, [], {
      cwd: staging, env: SystemRoot ? { SystemRoot } : {},
      execArgv: ['--permission', '--allow-fs-read=' + staging],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const messages: unknown[] = [];
    let stopped: string;
    // The worker holds nothing to clean up, so stop it at once.
    function stop(reason: string) {
      stopped ??= reason;
      child.kill('SIGKILL');
    }
    const cancel = () => stop(cancelled);
    const limit = setTimeout(() => stop('The contract checks timed out.'), timeout);
    signal.addEventListener('abort', cancel, { once: true });
    child.on('error', () => stop('Could not start the contract checks.'));
    child.on('message', message => messages.push(message));
    child.once('close', code => {
      clearTimeout(limit);
      signal.removeEventListener('abort', cancel);
      const result = code === 0 && messages.length === 1 ? readReport(messages[0], checks) : undefined;
      if (stopped || !result) reject(new Error(stopped ?? 'The contract checks stopped without a valid result.'));
      else resolve(result);
    });
  });
}

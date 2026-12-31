import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { checkLocalUrl } from './local-runner.js';

// Every fault must state how often it may occur, and every profile when it ends.
const bounds = {
  maxInjected: z.int().min(1).max(100),
  // A step name, tool id or agent id. Without one, the fault applies to any call of its kind.
  target: z.string().min(1).max(160).optional(),
};
const ms = z.int().min(1).max(30_000);

const serviceFaults = [
  z.strictObject({ fault: z.literal('http-429'), ...bounds, retryAfter: z.int().min(0).max(30).optional() }),
  z.strictObject({ fault: z.literal('http-500'), ...bounds }),
  z.strictObject({ fault: z.literal('latency'), ...bounds, ms }),
  z.strictObject({ fault: z.literal('timeout'), ...bounds, ms }),
  z.strictObject({ fault: z.literal('duplicate-delivery'), ...bounds }),
] as const;
const providerFaults = [
  z.strictObject({ fault: z.literal('provider-outage'), ...bounds }),
  z.strictObject({ fault: z.literal('token-budget'), ...bounds }),
] as const;

const common = { format: z.literal('casewright-fault-profile/v1'), deadlineMs: z.int().min(1).max(600_000) };
const profileSchema = z.discriminatedUnion('layer', [
  z.strictObject({
    ...common, layer: z.literal('loopback'), origin: z.string(),
    faults: z.array(z.discriminatedUnion('fault', serviceFaults)).min(1).max(20),
  }),
  z.strictObject({
    ...common, layer: z.literal('mock'),
    faults: z.array(z.discriminatedUnion('fault', [...serviceFaults, ...providerFaults])).min(1).max(20),
  }),
]);
export type FaultProfile = z.infer<typeof profileSchema>;
export type FaultPolicy = FaultProfile['faults'][number];

export type ApprovedFaults = {
  profile: unknown;
  // Take this from the stored human approval. Never compute it from the profile being used.
  approvedDigest: string | undefined;
};

type CallKind = 'http' | 'tool' | 'llm';
// What the calling runner can reach. Only the API runner has an origin.
export type FaultScope = { origin?: string; targets: Partial<Record<CallKind, string[]>> };
export type InjectedRecord = { fault: FaultPolicy['fault']; kind: CallKind; target: string; atMs: number };

export class InjectedFault extends Error {
  readonly status?: number;
  readonly retryAfter?: number;

  constructor(readonly fault: FaultPolicy['fault'], message: string, details: { status?: number; retryAfter?: number } = {}) {
    super(message);
    this.status = details.status;
    this.retryAfter = details.retryAfter;
    if (fault === 'timeout') this.name = 'TimeoutError';
  }
}

function failureFor(policy: FaultPolicy) {
  switch (policy.fault) {
    case 'http-429': {
      const { retryAfter } = policy;
      const advice = retryAfter === undefined ? '' : ` Retry after ${retryAfter} s.`;
      return new InjectedFault(policy.fault, `HTTP 429: too many requests.${advice}`, { status: 429, retryAfter });
    }
    case 'http-500': return new InjectedFault(policy.fault, 'HTTP 500: internal server error.', { status: 500 });
    // A proxy answers for a service that does not.
    case 'timeout': return new InjectedFault(policy.fault, 'The request timed out.', { status: 504 });
    case 'provider-outage': return new InjectedFault(policy.fault, 'The AI provider is unavailable.');
    case 'token-budget': return new InjectedFault(policy.fault, 'The token budget is exhausted.');
  }
}

const isProviderFault = ({ fault }: FaultPolicy) => fault === 'provider-outage' || fault === 'token-budget';

export function validateFaultProfile(input: unknown): FaultProfile {
  const result = profileSchema.safeParse(input);
  if (!result.success) {
    // Zod can quote unknown keys, so name only the known path.
    const field = ['Fault profile', result.error.issues[0].path.join('.')].filter(Boolean).join(' ');
    throw new Error(`${field} is missing, unsupported or has an unknown field.`);
  }
  const profile = result.data;
  if (profile.layer === 'loopback') checkLocalUrl(profile.origin, profile.origin);
  return profile;
}

export function faultProfileDigest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(validateFaultProfile(input))).digest('hex');
}

function checkApproved({ profile: input, approvedDigest }: ApprovedFaults, { origin, targets }: FaultScope) {
  if (!approvedDigest) throw new Error('Review and approve this fault profile before running it.');
  const profile = validateFaultProfile(input);
  if (faultProfileDigest(profile) !== approvedDigest)
    throw new Error('The fault profile changed after approval. Review and approve this version.');
  if (profile.layer !== (origin === undefined ? 'mock' : 'loopback'))
    throw new Error('The fault profile is for another layer than this scenario.');
  if (profile.layer === 'loopback') checkLocalUrl(profile.origin, origin);
  // Each layer reaches only its own kinds of call, whatever else the scope names.
  const serviceKind = profile.layer === 'loopback' ? 'http' : 'tool';
  const reachable = new Map<CallKind, Set<string>>([[serviceKind, new Set(targets[serviceKind])]]);
  if (profile.layer === 'mock') reachable.set('llm', new Set(targets.llm));
  for (const policy of profile.faults) {
    const names = reachable.get(isProviderFault(policy) ? 'llm' : serviceKind);
    if (policy.target !== undefined && !names?.has(policy.target))
      throw new Error(`The fault profile has an unknown target for ${policy.fault}.`);
  }
  return { ...profile, reachable };
}

/**
 * Wraps the calls of one run. Faults apply in the order of the profile, one to a call, until each reaches
 * its maximum or the deadline passes. After that every call goes straight through. A call outside the scope is
 * refused before it uses a fault or is delivered.
 */
export function withFaultInjection(approved: ApprovedFaults, scope: FaultScope, signal?: AbortSignal) {
  const { faults, deadlineMs, reachable } = checkApproved(approved, scope);
  const remaining = faults.map(policy => policy.maxInjected);
  const injected: InjectedRecord[] = [];
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const stopped = () => signal?.aborted || elapsed() >= deadlineMs;
  const wait = (time: number) => delay(Math.max(0, Math.min(time, deadlineMs - elapsed())), undefined, { signal });

  function take(kind: CallKind, target: string) {
    if (stopped()) return;
    const index = faults.findIndex((policy, i) => remaining[i] > 0 &&
      isProviderFault(policy) === (kind === 'llm') && (policy.target ?? target) === target);
    if (index < 0) return;
    remaining[index]--;
    return faults[index];
  }

  // checkRepeat runs before a second delivery, and an error from it stops the call.
  async function call<T>(kind: CallKind, target: string, live: () => Promise<T>, checkRepeat?: () => void): Promise<T> {
    if (!reachable.get(kind)?.has(target)) throw new Error(`The ${kind} call is outside the scope of the fault profile.`);
    const policy = take(kind, target);
    if (!policy) return live();
    const record = () => injected.push({ fault: policy.fault, kind, target, atMs: Math.round(elapsed()) });
    if (policy.fault === 'duplicate-delivery') {
      const first = await live();
      if (stopped()) return first;
      checkRepeat?.();
      record();
      // Refusing a repeated event is correct, so an error here is not a failure. A later check reads the effect.
      await live().catch(() => {});
      return first;
    }
    record();
    if (policy.fault === 'latency' || policy.fault === 'timeout') await wait(policy.ms);
    if (policy.fault === 'latency') return live();
    throw failureFor(policy);
  }

  return { call, injected };
}

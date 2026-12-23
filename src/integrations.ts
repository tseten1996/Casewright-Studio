import { emptyReport, scrubText, type ScrubReport } from './scrubber.js';
import { checkSecret, configuredSecrets, hasCredential } from './sensitive.js';
import { z } from 'zod';

const itemSchema = z.strictObject({ title: z.string(), body: z.string() });

export type ExternalRef =
  | { kind: 'github'; owner: string; repo: string; number: number; ref: string }
  | { kind: 'jira'; key: string; ref: string }
  | { kind: 'linear'; id: string; ref: string };

export const integrationErrors = Object.freeze({
  ref: 'Choose a GitHub issue (owner/repo/issues/N), a Linear issue (TEAM-N) or a Jira issue (jira:PROJ-N).',
  shape: 'The connected app returned an unexpected item.',
  size: 'The external item is too large to import.',
  secret: 'The external item may contain credentials. Edit it at the source before importing.',
  unavailable: 'The connected app is unavailable. Try again later.',
  summary: 'Send a summary of 1 to 16,000 characters.',
  summarySecret: 'The summary may contain secrets or redacted data. Review the PR Proof Pack before sending.',
  destination: 'Choose a configured destination.',
});

function fail(key: keyof typeof integrationErrors, status = 400): never {
  throw Object.assign(new Error(integrationErrors[key]), { status });
}

export function parseRef(value: unknown): ExternalRef {
  if (typeof value !== 'string' || value.length > 160) fail('ref');
  const ref = value.trim();
  const jira = /^jira:([A-Za-z][A-Za-z0-9_]{1,9}-[1-9][0-9]{0,8})$/i.exec(ref);
  if (jira) {
    const key = jira[1].toUpperCase();
    return { kind: 'jira', key, ref: 'jira:' + key };
  }
  const github = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/issues\/([1-9][0-9]{0,9})$/.exec(ref);
  if (github && github[2] !== '.' && github[2] !== '..')
    return { kind: 'github', owner: github[1], repo: github[2], number: Number(github[3]), ref };
  if (/^[A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]{0,8}$/.test(ref)) {
    const id = ref.toUpperCase();
    return { kind: 'linear', id, ref: id };
  }
  fail('ref');
}

export interface IntegrationAdapter {
  readonly id: 'fake' | 'composio';
  readonly label: string;
  fetchItem(source: ExternalRef, signal: AbortSignal): Promise<unknown>;
  postComment(destination: ExternalRef, body: string, signal: AbortSignal): Promise<void>;
}

export function fakeAdapter(items: Record<string, unknown> = {}): IntegrationAdapter & { sent: { ref: string; body: string }[] } {
  const sent: { ref: string; body: string }[] = [];
  return {
    id: 'fake', label: 'Fake', sent,
    async fetchItem({ ref }) {
      if (!Object.hasOwn(items, ref)) fail('unavailable', 502);
      return items[ref];
    },
    async postComment({ ref }, body) {
      sent.push({ ref, body });
    },
  };
}

export type IntakeResult = { source: { kind: ExternalRef['kind']; ref: string }; text: string };

export async function intake(adapter: IntegrationAdapter, source: unknown, signal = AbortSignal.timeout(10_000)): Promise<IntakeResult> {
  const issue = parseRef(source);
  let raw: unknown;
  try {
    raw = await adapter.fetchItem(issue, signal);
  } catch {
    fail('unavailable', 502);
  }
  let item: z.infer<typeof itemSchema>;
  try {
    item = itemSchema.parse(raw);
  } catch {
    fail('shape', 502);
  }
  const { title, body } = item;
  if (!title.length || title.length > 512 || body.length > 20_000 ||
      !title.isWellFormed() || !body.isWellFormed() || title.includes('\0') || body.includes('\0'))
    fail('size');
  const full = title + '\n' + body;
  try {
    checkSecret('External item', full);
  } catch {
    fail('secret');
  }
  if (hasCredential(full)) fail('secret');

  const text = (title + ' — ' + body).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return { source: { kind: issue.kind, ref: issue.ref }, text: Array.from(text).slice(0, 1000).join('') };
}

export function deliveryText(summary: unknown): string {
  if (typeof summary !== 'string') fail('summary');
  const text = summary.trim();
  if (!text || text.length > 16_000 || !text.isWellFormed() || text.includes('\0')) fail('summary');
  const report: ScrubReport = emptyReport();
  const scrubbed = scrubText(text, report, { secrets: configuredSecrets() });
  if (scrubbed !== text || Object.keys(report.redactions).length || hasCredential(text)) fail('summarySecret');
  try {
    checkSecret('Summary', text);
  } catch {
    fail('summarySecret');
  }
  return text;
}

export type Integration = { adapter: IntegrationAdapter; destinations: readonly ExternalRef[] };

export async function deliver(integration: Integration, destination: unknown, text: string,
  signal = AbortSignal.timeout(10_000)): Promise<{ delivered: true; destination: string }> {
  let issue: ExternalRef;
  try {
    issue = parseRef(destination);
  } catch {
    fail('destination', 403);
  }
  if (!integration.destinations.some(entry => entry.ref === issue.ref)) fail('destination', 403);
  const body = deliveryText(text);
  try {
    await integration.adapter.postComment(issue, body, signal);
  } catch {
    fail('unavailable', 502);
  }
  return { delivered: true, destination: issue.ref };
}

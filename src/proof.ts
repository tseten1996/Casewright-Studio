import type { failureCause } from './failure.js';
import { approvedFailureIssue } from './failure-issue-draft.js';
import { configuredSecrets, hasCredential } from './sensitive.js';
import { localOrigin } from './local-runner.js';
import { z } from 'zod';

export const proofMarker = 'Independently run by Casewright from an approved plan';

export type ProofScrubSummary = {
  redactions: Record<string, number>;
  flagged: { path: string; reason: string }[];
};

export type ProofInput = {
  title: unknown; planDigest: unknown; target: unknown; createdAt: unknown;
  run: unknown; scrub: unknown; files: unknown;
  guardSignOff?: unknown; lintWaivers?: unknown;
  // Take the digest from the stored human approval of the draft.
  failureIssue?: { draft: unknown; approvedDigest?: unknown };
};

export type ProofVerdict = {
  schema: 'casewright.proof/v1'; verdict: 'passed' | 'failed' | 'cancelled';
  independentlyRun: true; humanApproved: true; planDigest: string; target: string; createdAt: string;
  browser: string; failedStep?: number; cause?: string; durationMs?: number;
  redactions: Record<string, number>; screenshotsNeedingReview: number; reviewRequired: boolean;
  lintWaivers: number; weakenedAssertionsSignedOff: number; files: string[];
  failureIssue?: ReturnType<typeof approvedFailureIssue>['link'];
};

const causes = z.enum([
  'target not found', 'target not unique', 'assertion did not match', 'timed out', 'unknown',
] satisfies ReturnType<typeof failureCause>[]);
const count = z.int().nonnegative();
const schema = z.object({
  title: z.string(),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/i),
  target: z.string().refine(value => !!localOrigin(value.replace(/\/demo$/, ''))),
  createdAt: z.iso.datetime({ offset: true }),
  run: z.object({
    passed: z.boolean(), cancelled: z.boolean().optional(),
    failedStep: z.int().positive().optional(),
    cause: z.string().transform(value => causes.safeParse(value).data ?? 'unknown').optional(),
    browser: z.enum(['Chromium', 'Firefox', 'WebKit', 'chromium', 'firefox', 'webkit']),
    durationMs: count.optional(),
  }),
  scrub: z.object({
    redactions: z.partialRecord(z.enum([
      'auth-header', 'cookie', 'token', 'env-secret', 'fill-value', 'storage-value', 'url-param',
    ]), count),
    flagged: z.array(z.object({
      path: z.string().min(1), reason: z.enum(['screenshot', 'video', 'binary', 'unparsed']),
    })),
  }),
  files: z.array(z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,80}$/).refine(path => !path.includes('..'))),
  guardSignOff: count.default(0), lintWaivers: count.default(0),
});

function heading(title: string) {
  const clean = title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
  if (hasCredential(title) || hasCredential(clean) || configuredSecrets().some(s => title.includes(s) || clean.includes(s)))
    throw new Error('Remove sensitive data from the title.');
  if (!clean) throw new Error('Invalid proof title.');
  // Encode ASCII punctuation so GitHub cannot interpret even bare URLs or mentions.
  return Array.from(clean).slice(0, 120).join('').replace(/[!-/:-@[-`{-~]/g, c => `&#${c.charCodeAt(0)};`);
}

export function buildProof(input: ProofInput): { verdict: ProofVerdict; markdown: string } {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error('Invalid proof input.');
  const { title, planDigest, target, createdAt, run, scrub, files, guardSignOff, lintWaivers } = result.data;
  if (configuredSecrets().some(secret => files.some(path => path.includes(secret))))
    throw new Error('Invalid proof file.');
  const issue = input.failureIssue && approvedFailureIssue(input.failureIssue.draft, input.failureIssue.approvedDigest);
  const { passed, cancelled, ...details } = run;
  const verdict: ProofVerdict = {
    schema: 'casewright.proof/v1', verdict: cancelled ? 'cancelled' : passed ? 'passed' : 'failed',
    independentlyRun: true, humanApproved: true, planDigest, target, createdAt, ...details,
    redactions: scrub.redactions,
    screenshotsNeedingReview: scrub.flagged.filter(flag => flag.reason === 'screenshot').length,
    reviewRequired: scrub.flagged.length > 0,
    lintWaivers, weakenedAssertionsSignedOff: guardSignOff, files,
    ...(issue && { failureIssue: issue.link }),
  };
  const duration = run.durationMs === undefined ? '—' : run.durationMs + ' ms';
  const markdown = [
    '## ' + heading(title), '', '**' + proofMarker + '.**', '',
    '| Verdict | Browser | Duration | Failed step | Cause |',
    '| --- | --- | --- | --- | --- |',
    `| ${verdict.verdict} | ${run.browser} | ${duration} | ${run.failedStep ?? '—'} | ${run.cause ?? '—'} |`, '',
    'Redactions: ' + (Object.entries(scrub.redactions).map(([key, n]) => key + ': ' + n).join(', ') || '0'),
    `${verdict.screenshotsNeedingReview} screenshots need human review before sharing`,
    '', '### Bundle files', ...files.map(path => '- `' + path + '`'), '',
    ...(issue ? ['## Failure issue draft', '', issue.text, ''] : []),
    'Generated locally. Nothing was posted to GitHub. Review and attach files manually.',
  ].join('\n');
  return { verdict, markdown };
}

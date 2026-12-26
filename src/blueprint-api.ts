import { createHash, randomUUID } from 'node:crypto';
import { blueprintDigest, blueprintMarkdown, reviewBlueprint, validateBlueprint, type Blueprint } from './blueprint.js';
import { blueprintFromPlan, draftBlueprint } from './blueprint-draft.js';
import type { openProjects } from './projects.js';
import { buildScaffold } from './scaffold.js';
import { listChecks, runChecks } from './scaffold-checks.js';

const fail = (message: string, status = 400): never => {
  throw Object.assign(new Error(message), { status });
};

const review = (blueprint: Blueprint) => ({
  blueprint, findings: reviewBlueprint(blueprint), digest: blueprintDigest(blueprint), markdown: blueprintMarkdown(blueprint),
});

type Options = {
  approvedPlan: ReturnType<typeof openProjects>['approvedPlan'],
  /** Runs one model request at a time across Studio. */
  exclusive: <T>(request: () => Promise<T>) => Promise<T>,
};

type Approval = {
  /** The blueprint digest a person reviewed. */
  digest: string,
  /** The next check a person confirmed, and the version it covers. */
  check?: { confirmation: string, binding: string },
  /** The version that last passed its contract checks. */
  receipt?: string,
};

/** Holds Studio's run lock until the work ends. The signal aborts when the run with this token is cancelled. */
type Run = <T>(token: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T>;

// Each server owns its store, so a restart requires approval again.
export function blueprintApi({ approvedPlan, exclusive }: Options) {
  // Plan approvals stay in a separate store.
  const approvals = new Map<string, Approval>();

  return async (path: string, data: Record<string, unknown>, run: Run) => {
    if (path === '/api/blueprint/from-workflow') {
      const workflow = data.workflow as Parameters<typeof approvedPlan>[0];
      if (!workflow || typeof workflow !== 'object') fail('Choose an approved workflow.');
      return review(blueprintFromPlan(approvedPlan(workflow)));
    }
    if (path === '/api/blueprint/draft') {
      if (data.consent !== true) fail('Review what will be sent to the model first.', 403);
      const { blueprint, questions, warnings } = await exclusive(() => draftBlueprint(data.description));
      return { ...review(blueprint), questions, warnings };
    }
    const blueprint = validateBlueprint(data.blueprint);
    if (path === '/api/blueprint/review') return review(blueprint);
    const digest = blueprintDigest(blueprint);
    if (path === '/api/blueprint/approve') {
      if (data.reviewed !== true) fail('Review the blueprint first.');
      if (data.digest !== digest) fail('The blueprint changed after review. Review this version first.', 409);
      if (reviewBlueprint(blueprint).length) fail('Resolve every finding before approval.', 409);
      const token = randomUUID();
      if (approvals.size >= 64) approvals.delete(approvals.keys().next().value);
      approvals.set(token, { digest });
      return { token };
    }
    if (!['/api/blueprint/export', '/api/blueprint/scaffold', '/api/blueprint/check-confirm', '/api/blueprint/check'].includes(path))
      fail('Unknown action.', 404);
    const token = data.token as string, approval = approvals.get(token);
    if (approval?.digest !== digest) fail('Review and approve this version first.', 403);
    if (path === '/api/blueprint/export') return { blueprint, markdown: blueprintMarkdown(blueprint) };

    // Always rebuild the files here, so nothing the browser sends can reach the worker.
    const { files, digest: manifest } = buildScaffold(blueprint);
    const checks = listChecks(blueprint);
    const binding = createHash('sha256').update(JSON.stringify([digest, manifest, checks])).digest('hex');
    if (path === '/api/blueprint/scaffold') return { files, digest: manifest, checks, checked: approval.receipt === binding };
    if (path === '/api/blueprint/check-confirm') {
      if (data.manifest !== manifest) fail('Review and confirm these files again.', 403);
      approval.check = { confirmation: randomUUID(), binding };
      return { confirmation: approval.check.confirmation };
    }
    return run(token, async signal => {
      const { check } = approval;
      if (data.confirm !== true || !check || check.confirmation !== data.confirmation || check.binding !== binding)
        fail('Review and confirm these files again.', 403);
      delete approval.check;
      delete approval.receipt;
      const result = await runChecks(files, checks, signal);
      if (result.passed) approval.receipt = binding;
      return result;
    });
  };
}

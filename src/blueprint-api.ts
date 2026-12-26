import { randomUUID } from 'node:crypto';
import { blueprintDigest, blueprintMarkdown, reviewBlueprint, validateBlueprint, type Blueprint } from './blueprint.js';
import { blueprintFromPlan, draftBlueprint } from './blueprint-draft.js';
import type { openProjects } from './projects.js';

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

// Each server owns its store, so a restart requires approval again.
export function blueprintApi({ approvedPlan, exclusive }: Options) {
  // Tokens map to the digest a person reviewed. Plan approvals stay in a separate store.
  const approvals = new Map<string, string>();

  return async (path: string, data: Record<string, unknown>) => {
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
      approvals.set(token, digest);
      return { token };
    }
    if (path === '/api/blueprint/export') {
      if (approvals.get(data.token as string) !== digest) fail('Review and approve this version first.', 403);
      return { blueprint, markdown: blueprintMarkdown(blueprint) };
    }
    return fail('Unknown action.', 404);
  };
}

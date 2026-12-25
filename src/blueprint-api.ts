import { randomUUID } from 'node:crypto';
import { blueprintDigest, blueprintMarkdown, reviewBlueprint, validateBlueprint } from './blueprint.js';

const fail = (message: string, status = 400): never => {
  throw Object.assign(new Error(message), { status });
};

// Each server owns its store, so a restart requires approval again.
export function blueprintApi() {
  // Tokens map to the digest a person reviewed. Plan approvals stay in a separate store.
  const approvals = new Map<string, string>();

  return (path: string, data: Record<string, unknown>) => {
    const blueprint = validateBlueprint(data.blueprint);
    const digest = blueprintDigest(blueprint);
    if (path === '/api/blueprint/review') return {
      blueprint, findings: reviewBlueprint(blueprint), digest, markdown: blueprintMarkdown(blueprint),
    };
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

import type { IncomingMessage } from 'node:http';
import { connectionStatuses, type ConnectionContext } from './connections.js';
import { buildCoverageMatrix } from './coverage-map.js';
import type { ImpactReport } from './impact-analysis.js';
import type { proofStore } from './proof-store.js';
import type { openProjects } from './projects.js';

type DashboardContext = ConnectionContext & {
  proofs: ReturnType<typeof proofStore>;
  projects: () => ReturnType<typeof openProjects>;
  latestImpact?: ImpactReport;
};

const routes = new Map<string, (context: DashboardContext) => unknown>([
  ['/api/dashboard/evals', context => {
    const projects = context.projects();
    const evals = projects.metrics.evalSeries().map(row => {
      let label: string | null = null;
      if (row.workflowId) {
        try {
          label = projects.readKnowledge({ id: row.workflowId, version: row.workflowVersion }).plan.title;
        } catch {
          // A missing or invalid workflow leaves the metric unlabelled.
        }
      }
      return { ...row, label };
    });
    return { evals };
  }],
  ['/api/dashboard/activity', async context => {
    const { metrics } = context.projects();
    const recent = (await context.proofs.list()).map(({ created, verdict }) => ({ created, verdict }));
    const byVerdict: Record<string, number> = {};
    for (const { verdict } of recent) byVerdict[verdict] = (byVerdict[verdict] ?? 0) + 1;
    return {
      runs: metrics.runSeries(), repairs: metrics.repairSummary(),
      proofs: { total: recent.length, byVerdict, recent },
    };
  }],
  // Counts only, because the full report names files and workflows.
  ['/api/dashboard/impact', ({ latestImpact }) => ({
    impact: latestImpact ? {
      created: latestImpact.created, safe: latestImpact.safe, risk: latestImpact.risk,
      files: latestImpact.files.length, scenarios: latestImpact.scenarios.length,
      unverifiedFiles: latestImpact.unverifiedFiles.length,
      unverifiedEntities: latestImpact.unverifiedEntities.length,
      staleEvidence: latestImpact.staleEvidence.length,
    } : null,
  })],
  ['/api/dashboard/coverage', context => buildCoverageMatrix(context.projects())],
  ['/api/dashboard/connections', async context => ({
    connections: await connectionStatuses(process.env, context),
  })],
]);

export function isDashboardApi(path: string) {
  return path.startsWith('/api/dashboard/');
}

export function assertDashboardRead(req: IncomingMessage, self: string) {
  if (req.method !== 'GET')
    throw Object.assign(new Error('Method not allowed.'), { status: 405 });
  const { origin, 'sec-fetch-site': site } = req.headers;
  if ((origin !== undefined && origin !== self) || (site !== undefined && site !== 'same-origin'))
    throw Object.assign(new Error('Read dashboard data from Studio.'), { status: 403 });
}

export function dashboardRead(req: IncomingMessage, self: string, context: DashboardContext) {
  assertDashboardRead(req, self);
  const route = routes.get(req.url);
  if (!route) throw Object.assign(new Error('Page not found.'), { status: 404 });
  return route(context);
}

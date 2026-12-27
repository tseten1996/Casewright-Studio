import { blueprintApi } from './blueprint-api.js';
import { assertDashboardRead, dashboardRead, isDashboardApi } from './dashboard-api.js';
import { traceSkipReason } from './sensitive.js';
import { buildProof } from './proof.js';
import { emptyReport, mergeReports, scrubText, secretsFromEnv } from './scrubber.js';
import { scrubTraceZip, type TraceScrubResult } from './trace-scrub.js';
import { proofArchive, proofFiles, proofStore, shortRedactor } from './proof-store.js';
import { guardPlan, type GuardReport } from './assertion-guard.js';
import { isDeepStrictEqual } from 'node:util';
import { browserLabel, runViewport } from './browsers.js';
import { type LintFinding, type LintWaiver, lintPlan, lintSpec, unresolvedBlockers } from './drift-lint.js';
import { picker } from './picker.js';
import { commitSaved, reviewCommit } from './spec-commit.js';
import { createTwoFilesPatch } from 'diff';
import { githubHistory } from './github.js';
import { analyzeImpact, formatImpactMarkdown, readChange, readStorage, type ImpactReport } from './impact-analysis.js';
import { compareBuilds, suggestedChecks } from './harness.js';
import project from './playwright-project.cjs';
import { destination, listFolders, saveSpec } from './spec-save.js';
import { integrationFromEnv } from './composio.js';
import { deliver, deliveryText, intake, integrationErrors, type Integration } from './integrations.js';
import { z } from 'zod';
import { createInbox, type RunSummary } from './inbox.js';
import { openProjects, checkSaveData, checkSecret, hasCredential } from './projects.js';
import { trustedOrigin } from './trusted-origin.js';
import { checkTarget, localOrigin, replayLocal, runLocal } from './local-runner.js';
import { mockProvider } from './mock-provider.js';
import { proposeHeal } from './self-heal.js';
import { createProvider, listAdapters } from './agent-adapters.js';
import { readSnapshots } from './snapshots.js';
import { traceLimit, traceStore } from './traces.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { deleteRecording, listRecordings, record } from './record.js';
import { parseRecording } from './importer.js';
import { type Plan, isAssertion, validatePlan, validateStep, validateRows, compilePlan, compilePlanWithLines, roles } from './plan.js';
import { draftPlan, modelInfo, rankChecks } from './planner.js';
import { runOutcomes, type MemoryStore } from './memory-store.js';
import { approvedChoice, limitCandidates, sessionRejections, type RepairDraft } from './repair-memory.js';
import type { Proposal, ProposalProvider } from './proposal.js';
import { runEval, validateK, type EvalAttemptResult, type EvalRunner } from './eval.js';
import { runDemo } from './runner.js';
import { appBugMessage, triageFailure, type Triage, type TriageHistory } from './triage.js';

const files = new Map([
  ['/dashboard', ['dashboard/index.html', 'text/html']],
  ['/dashboard/app.js', ['dashboard/app.js', 'text/javascript']],
  ['/dashboard/app.css', ['dashboard/app.css', 'text/css']],
  ['/', ['index.html', 'text/html']],
  ['/projects.js', ['projects.js', 'text/javascript']],
  ['/blueprint.js', ['blueprint.js', 'text/javascript']],
  ['/filename.js', ['filename.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/theme.js', ['theme.js', 'text/javascript']],
  ['/theme.css', ['theme.css', 'text/css']],
  ['/style.css', ['style.css', 'text/css']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/fonts/host-grotesk.woff2', ['fonts/host-grotesk.woff2', 'font/woff2']],
  ['/fonts/atkinson-hyperlegible-mono.woff2', ['fonts/atkinson-hyperlegible-mono.woff2', 'font/woff2']],
  ['/sample.json', ['../examples/sample.json', 'application/json']],
  ['/blueprint-sample.json', ['../examples/blueprint.json', 'application/json']],
  ['/demo', ['demo.html', 'text/html']],
]);
const hash = (plan: unknown) => createHash('sha256').update(JSON.stringify(plan)).digest('hex');
const fail = (message: string, status = 400) => {
  throw Object.assign(new Error(message), { status });
};
async function readBody(req: http.IncomingMessage) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) fail('Input exceeds 256 KiB.', 413);
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail('Invalid JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('Send a JSON object.');
  return data;
}

const allRejected = { status: 'unavailable', reason: 'Every candidate was already rejected.' };

type SaveReview = {
  target: Awaited<ReturnType<typeof destination>>, confirmation: string, binding: string,
  options?: ReturnType<typeof project.projectOptions>, updateIgnore: boolean,
};

function acceptedWaivers(lint: LintFinding[], submitted: unknown = []): LintWaiver[] {
  if (!Array.isArray(submitted) || submitted.length > 50) return fail('Provide at most 50 waivers.');
  const accepted: LintWaiver[] = [];
  for (const waiver of submitted) {
    if (typeof waiver?.reason === 'string') checkSecret('Waiver reason', waiver.reason);
    const blocker = lint.find(f => f.severity === 'blocker' && f.id === waiver?.id);
    if (blocker && !unresolvedBlockers([blocker], [waiver]).length) accepted.push(waiver);
  }
  return accepted;
}

function comparePlans(before: Plan, after: Plan): GuardReport {
  if (isAssertion(before.steps.at(-1)) && isAssertion(after.steps.at(-1))) return guardPlan(before, after);

  // Lint waivers permit assertion-free drafts. Give the guard a unique terminal
  // check only where required, then exclude it from the review and its digest.
  const names = new Set([...before.steps, ...after.steps].map(step => step.locator?.name));
  let name = 'draft-end';
  while (names.has(name)) name += '-';
  function checked(plan: Plan, action: string) {
    if (isAssertion(plan.steps.at(-1))) return plan;
    return { ...plan, steps: [...plan.steps, { action, locator: { by: 'text', name } }] };
  }
  const compare = (action: string) => guardPlan(checked(before, action), checked(after, action));
  let report = compare('visible');
  // The diff may pair a replacement with the same action. Change the marker
  // so filtering it out never hides a real assertion on the opposite side.
  if (report.rows.some(row => row.kind === 'changed' &&
      (row.baseline?.index === before.steps.length || row.proposed?.index === after.steps.length)))
    report = compare('hidden');
  const real = ({ baseline, proposed }: GuardReport['rows'][number] | GuardReport['findings'][number]) =>
    baseline?.index !== before.steps.length && proposed?.index !== after.steps.length;
  const rows = report.rows.filter(real);
  const findings = report.findings.filter(f => f.kind === 'removed-row' || real(f));
  return { rows, findings, weakening: findings.some(f => f.severity === 'weakening'),
    digest: hash([hash(before), hash(after), findings]) };
}

type Approval = {
  plan: Plan,
  guard?: { baselineDigest: string; reportDigest: string; signOffs: number },
  waivers?: LintWaiver[],
  inboxId?: string,
  digest: string, missed: boolean, runs: { clean: number, failures: number, expectedFaultyFailures: number },
  result?: string, confirmation?: string, save?: SaveReview,
  proofConfirmation?: string,
  replay?: { confirmation: string, before: number, id: string },
  issue?: Awaited<ReturnType<typeof githubHistory>>['issue'],
  savedWorkflow?: { id: string, version: number }, suggestions?: ReturnType<typeof suggestedChecks>,
};

type ComparisonRunner = (...args: Parameters<typeof runDemo>) => Promise<{ passed: boolean, stepChanges?: object[] }>;

type WithHistory<T> = Awaited<T> & { history?: Awaited<ReturnType<typeof githubHistory>> };
type Comparison = WithHistory<ReturnType<typeof compareBuilds>>;
type LocalReport = Partial<Awaited<ReturnType<typeof runLocal>>['rows'][number]> & { passed: boolean, triage?: Triage };
type DemoResult = WithHistory<ReturnType<typeof runDemo>> & { suggestions?: ReturnType<typeof suggestedChecks> };

// Single-user, loopback-only server. A review token binds actions to one exact plan.
// This is an editor workflow, not authentication or a service for untrusted clients.
export function makeServer(
  projectFile?: string, configuredOrigin?: string, comparisonRunner?: ComparisonRunner,
  launchRecorder?: Parameters<typeof record>[1], recordingsDir?: string, replayRunner = replayLocal,
  trustedOriginOrRunners: string | { demo?: typeof runDemo; local?: typeof runLocal } = '',
  integration: Integration | null = integrationFromEnv(process.env).integration ?? null,
) {
  const evalRunners = typeof trustedOriginOrRunners === 'string' ? {} : trustedOriginOrRunners;
  const trustedOrigin = typeof trustedOriginOrRunners === 'string' ? trustedOriginOrRunners : '';
  const trustedHost = trustedOrigin && new URL(trustedOrigin).host;
  // In-memory test workspaces must never evict the user's traces.
  const temporary = projectFile === ':memory:' ? mkdtempSync(join(tmpdir(), 'casewright-test-')) : undefined;
  const traces = traceStore(temporary);
  const proofs = proofStore(temporary);
  let projects: ReturnType<typeof openProjects>;
  // The latest comparison can produce a candidate for each build.
  const pendingBaselines = new Map();
  const approvals = new Map<string, Approval>();
  const blueprintRequest = blueprintApi({
    approvedPlan: ref => (projects ??= openProjects(projectFile)).approvedPlan(ref),
    async exclusive(request) {
      if (planning) fail('Another model request is in progress.', 409);
      planning = true;
      try {
        return await request();
      } finally {
        planning = false;
      }
    },
  });
  const commits = new Map<string, Awaited<ReturnType<typeof reviewCommit>>>();
  const savedReviews = new Map<string, SaveReview>();
  const adapters = listAdapters();
  const repairs = new Map<string, { approval: Approval; stepIndex: number; triage?: Triage }>();
  // Repair drafts by proposal record, held until a human approves the exact plan.
  const repairDrafts = new Map<string, RepairDraft>();
  const rejections = sessionRejections();
  const deliveries = new Map<string, { proofId: string; destination: string; digest: string }>();
  async function summaryText(proofId: string) {
    const stream = await proofs.read(proofId, 'summary.md');
    if (!stream) return fail('Proof pack unavailable or expired.', 404);
    return deliveryText(await readText(stream));
  }
  let integrating = false;
  async function connected(call: () => Promise<unknown>) {
    if (integrating) fail('Another connected-app request is in progress.', 409);
    integrating = true;
    try {
      return await call();
    } finally {
      integrating = false;
    }
  }
  let running = false;
  let active: { controller: AbortController, token: string };
  /** Runs a blueprint check under the shared run lock. /api/cancel with its token, or closing the page, aborts it. */
  async function runBlueprint<T>(res: http.ServerResponse, token: string, work: (signal: AbortSignal) => Promise<T>) {
    if (running) fail('A test is already running.', 409);
    running = true;
    const controller = new AbortController();
    active = { controller, token };
    const cancel = () => controller.abort();
    res.once('close', cancel);
    try {
      return await work(controller.signal);
    } finally {
      res.off('close', cancel);
      active = undefined;
      running = false;
    }
  }
  const selection = picker();
  let recording: { controller: AbortController, id: string };
  let planning = false;
  const inbox = createInbox();
  let latestImpact: ImpactReport | undefined;

  function recordInboxRun(approval: Approval, result: RunSummary & { cancelled?: boolean }, browserId: string) {
    if (!approval.inboxId || result.cancelled) return;
    const { passed, failedStep, cause, durationMs } = result;
    try {
      inbox.recordRun(approval.inboxId, {
        passed, failedStep: failedStep > 0 ? failedStep : undefined, cause, durationMs, browser: browserId,
      });
    } catch {
      // An invalid summary must never interrupt the Studio report.
    }
  }

  function history() {
    projects ??= openProjects(projectFile);
    return projects.history;
  }
  async function remember(write: (memory: MemoryStore) => Promise<void>) {
    try {
      projects ??= openProjects(projectFile);
      await write(projects.memory);
    } catch {
      // Memory is optional. A rejected write must never change a response.
    }
  }

  async function syncGraph() {
    try {
      await projects.graph.sync();
    } catch {
      // The save already succeeded. The next successful sync repairs the graph.
    }
  }

  function rememberRun({ url, steps }: Plan, result: Parameters<typeof runOutcomes>[1]) {
    return remember(memory => memory.recordOutcomes({ route: url, outcomes: runOutcomes(steps, result) }));
  }

  async function triageHistory({ plan, digest }: Approval, failedStep?: number): Promise<TriageHistory> {
    const past: TriageHistory = {};
    try {
      projects ??= openProjects(projectFile);
      // Check every retained run. Each data row records its own run, so one passing row says nothing about the others.
      if (!plan.rows) past.planPassed = projects.metrics.runSeries(2000)
        .some(run => run.passed && run.kind === 'local' && run.planDigest === digest);
    } catch {
      // History is optional. Triage falls back to the current run.
    }
    try {
      const locator = plan.steps[failedStep - 1]?.locator;
      if (locator) {
        const [health] = await projects.memory.locatorHealth({ route: plan.url, locators: [locator] });
        past.locatorPasses = health?.passes ?? 0;
      }
    } catch {
      // Memory is optional too.
    }
    return past;
  }

  function trackRepair(plan: Plan, stepIndex: number, draft: { recordId?: string; plan?: Plan }) {
    if (!draft.recordId || !draft.plan) return;
    if (repairDrafts.size >= 64) repairDrafts.delete(repairDrafts.keys().next().value);
    const repair = {
      route: plan.url, before: plan.steps[stepIndex].locator, after: draft.plan.steps[stepIndex].locator,
    };
    repairDrafts.set(draft.recordId, repair);
    rejections.track(draft.recordId, repair);
  }

  // Both repair routes choose their provider here, after their approval and consent checks.
  // Returns nothing when the reviewer rejected every candidate.
  async function repairOptions(plan: Plan, stepIndex: number, candidates, provider: ProposalProvider, providerId: string) {
    const step = plan.steps[stepIndex];
    const failed = { route: plan.url, before: step.locator };
    const remaining = rejections.remaining(failed, candidates);
    if (!remaining.length) return;
    let choice: number;
    try {
      projects ??= openProjects(projectFile);
      // An approved locator is evidence for an action, never for changing an assertion.
      if (!isAssertion(step)) choice = await approvedChoice(projects.memory, failed, candidates, remaining);
    } catch {
      // Memory is optional. Ask the provider when it cannot be read.
    }
    if (choice === undefined) return { provider: limitCandidates(provider, remaining), record: recorder(providerId) };
    return { provider: { propose: async () => ({ choice }) }, record: recorder('memory') };
  }

  const agentProvider = process.env.CASEWRIGHT_AGENT_PROVIDER === 'openai' ? 'openai' : 'mock';
  const agentKey = process.env.OPENAI_API_KEY?.trim();
  async function agentOptions(data) {
    if (agentProvider === 'mock') return { record: recorder(agentProvider) };
    if (data.consent !== true || data.agentProvider !== 'openai')
      fail('Review the OpenAI agent request first.', 403);
    if (!agentKey) fail('Set OPENAI_API_KEY to use the OpenAI agent.');
    const { openAIProvider } = await import('./openai-provider.js');
    return { provider: openAIProvider(agentKey), record: recorder(agentProvider) };
  }

  function recorder(provider: string) {
    return (kind: string, proposal: Proposal | null, accepted: boolean, draft?: object): string =>
      history().record(provider, kind, proposal, accepted, draft && hash(draft));
  }
  const server = http.createServer(async (req, res) => {
    const address = server.address() as import('node:net').AddressInfo;
    if (!address) return res.end();
    const host = '127.0.0.1:' + address.port;
    const base = 'http://' + host;
    const self = req.headers.host === host ? base :
      trustedOrigin && req.headers.host === trustedHost ? trustedOrigin : '';
    const path = req.url;
    let revisionConsumed = false;
    const target = localOrigin(configuredOrigin, base);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'" +
        (path === '/' ? "; img-src 'self' data:" : '') +
        (path === '/demo' ? "; style-src 'unsafe-inline'; script-src 'unsafe-inline'" : ''),
    );
    const send = (value, status = 200, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
      res.end(type === 'application/json' ? JSON.stringify(value) : value);
    };
    try {
      if (!self) fail('Use the exact address printed at startup.', 403);
      if (req.method === 'GET') {
        if (path === '/api/info') return send({ integration: integration && {
          provider: integration.adapter.id, label: integration.adapter.label, destinations: integration.destinations.map(item => item.ref),
        }, studioOrigin: base, roles, provider: modelInfo(), target, agentProvider, adapters: await adapters });
        if (path.startsWith('/api/proof/')) {
          if ((req.headers.origin && req.headers.origin !== self) ||
              (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
            fail('Download proof from Studio.', 403);
          const [, , , id, ...parts] = path.split('/');
          const file = parts.join('/');
          const stream = await proofs.read(id, file);
          if (!stream) fail('Proof unavailable or expired.', 404);
          res.writeHead(200, {
            'Content-Type': file.endsWith('.json') ? 'application/json' : file.endsWith('.zip') ? 'application/zip'
              : file.endsWith('.md') ? 'text/markdown' : file.endsWith('.png') ? 'image/png' : 'image/jpeg',
            'Content-Disposition': 'attachment; filename="' + parts.at(-1) + '"',
          });
          return await pipeline(stream, res);
        }
        if (path.startsWith('/api/traces/')) {
          if ((req.headers.origin && req.headers.origin !== self) ||
              (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
            fail('Use the run report to download traces.', 403);
          const snapshots = path.endsWith('/snapshots');
          const name = path.slice('/api/traces/'.length, snapshots ? -'/snapshots'.length : undefined);
          const stream = await traces.download(name).catch(() => undefined);
          if (!stream) fail('Trace unavailable or expired.', 404);
          if (snapshots) {
            const pair = await readSnapshots(stream).catch(() => undefined);
            if (!pair) fail('Page snapshots unavailable.', 404);
            return send(pair);
          }
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="casewright-' + name + '"',
          });
          return await pipeline(stream, res);
        }
        if (isDashboardApi(path)) return send(await dashboardRead(req, self, {
          integration, trustedOrigin, projectFile, proofs, projects: () => projects ??= openProjects(projectFile),
          latestImpact,
        }));
        const asset = files.get(path);
        if (!asset) fail('Page not found.', 404);
        const bytes = await readFile(new URL('../web/' + asset[0], import.meta.url));
        if (asset[1] === 'font/woff2') {
          res.writeHead(200, { 'Content-Type': asset[1] });
          return res.end(bytes);
        }
        let body = bytes.toString('utf8');
        if (path === '/demo')
          body = body.replace(
            'BUILD_VARIANT',
            req.headers['x-casewright-fixture'] === 'faulty' ? 'faulty' : 'healthy',
          );
        return send(asset[1] === 'application/json' ? JSON.parse(body) : body, 200, asset[1]);
      }
      if (isDashboardApi(path)) assertDashboardRead(req, self);
      if (req.method !== 'POST') fail('Method not allowed.', 405);
      if (
        req.headers.origin !== self ||
        req.headers['x-casewright'] !== 'studio' ||
        req.headers['content-type']?.split(';')[0] !== 'application/json'
      )
        fail('Only requests from this workspace are accepted.', 403);
      const data = await readBody(req);
      if (path.startsWith('/api/blueprint/')) return send(await blueprintRequest(path, data, (token, work) => runBlueprint(res, token, work)));
      if (path === '/api/agent-history') return send({ records: history().list() });
      if (path === '/api/agent-history/delete' || path === '/api/agent-history/decision') {
        if (typeof data.id !== 'string') fail('Choose a proposal.');
        if (path.endsWith('/delete')) history().delete(data.id);
        else {
          history().decide(data.id, data.decision);
          rejections.decide(data.id, data.decision);
        }
        return send({ ok: true });
      }
      if (path === '/api/proposals') {
        if (Object.keys(data).length !== 1 || !Object.hasOwn(data, 'plan')) fail('Send only a plan.');
        let id: string;
        try {
          id = inbox.add(data.plan).id;
        } catch (error) {
          const full = 'The approval inbox is full. Review pending drafts in Studio.';
          return fail(error.message, error.message === full ? 409 : 400);
        }
        return send({ queued: true, id }, 202);
      }
      if (path === '/api/proposals/take') {
        const item = inbox.next();
        if (item) inbox.markLoaded(item.id);
        const pending = inbox.list().filter(entry => entry.status === 'pending').length;
        return send({ plan: item?.plan, id: item?.id, pending });
      }
      if (path === '/api/inbox/list') return send({ items: inbox.list() });
      if (path === '/api/inbox/status') {
        const parsed = z.strictObject({ id: z.uuid() }).safeParse(data);
        if (!parsed.success) return fail('Choose an inbox item.');
        const item = inbox.list().find(entry => entry.id === parsed.data.id);
        if (!item) return fail('Unknown approval inbox item.', 404);
        return send({ item });
      }
      if (path === '/api/inbox/load' || path === '/api/inbox/discard') {
        const { id } = data;
        if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) fail('Choose an inbox item.');
        const item = inbox.get(id);
        if (!item) return fail('Unknown approval inbox item.', 404);
        if (item.status !== 'pending' && item.status !== 'loaded')
          fail('This inbox item is no longer open.', 409);
        if (path === '/api/inbox/discard') return send({ item: inbox.markDiscarded(id) });
        if (item.status === 'loaded') return send({ item });
        inbox.markLoaded(id);
        return send({ item: inbox.get(id) });
      }
      if (path === '/api/picker') return send(await selection.open(data.url, base, target));
      if (path === '/api/picker/finish') return send(await selection.finish(data));
      async function savePlans(plans: Plan[], approval?: Approval) {
        plans.forEach(plan => checkSaveData(plan));
        const codes = plans.map(plan => compilePlan(plan));
        const binding = hash([data.workflows, plans]);
        if (path === '/api/spec-path') {
          const target = await destination(data.folder, plans.map(plan => plan.title), plans.some(plan => plan.loginStatePath));
          const { paths } = target;
          if (target.conflicts?.some(Boolean))
            return send({ paths, conflicts: target.conflicts });
          const code = codes[0];
          let diff;
          if (target.existing) {
            const { text } = target.existing;
            checkSecret('Existing spec', text);
            diff = text === code ? 'No changes. The saved spec matches the approved version.'
              : createTwoFilesPatch('Saved spec', 'Approved spec', text, code, '', '', { maxEditLength: 2000 });
            if (!diff) fail('Too many changes to review safely. Choose another destination.');
          }
          let ignoreDiff;
          if (target.ignore) {
            const { existing, after } = target.ignore;
            if (existing) checkSecret('Existing .gitignore', existing.text);
            if (existing?.text !== after)
              ignoreDiff = createTwoFilesPatch(existing ? '.gitignore' : '/dev/null', '.gitignore', existing?.text ?? '', after);
          }
          const confirmation = randomUUID();
          const options = target.setup.createProject ? project.projectOptions(base, target.workflow) : undefined;
          const updateIgnore = Boolean(target.ignore?.existing && ignoreDiff);
          const review = { target, confirmation, binding, options, updateIgnore };
          if (approval) approval.save = review;
          else {
            if (savedReviews.size >= 16) savedReviews.delete(savedReviews.keys().next().value);
            savedReviews.set(confirmation, review);
          }
          const { createProject, canInitGit, files, testsId } = target.setup;
          return send({ path: paths[0], paths, confirmation, diff, ignoreDiff, updateIgnore, options, createProject, canInitGit, workflow: target.workflow, files, createTests: !testsId });
        }
        const pending = approval ? approval.save : savedReviews.get(data.confirmation);
        if (!pending || pending.binding !== binding || data.confirm !== true || data.confirmation !== pending.confirmation ||
            (pending.target.setup.createProject && data.createProject !== true) ||
            (pending.updateIgnore && data.updateIgnore !== true) ||
            (data.addWorkflow === true && !pending.target.workflow) ||
            (data.initGit === true && !pending.target.setup.canInitGit))
          fail('Review and confirm the destination again.', 403);
        if (pending.options) {
          const browsers = data.browsers === undefined ? [] : data.browsers;
          const selected = pending.options.find(option => isDeepStrictEqual(option.browsers, browsers));
          if (!selected) fail('Choose a reviewed browser combination.');
          pending.target.browsers = selected.browsers;
          pending.target.workflow = selected.workflow;
        } else if (data.browsers !== undefined) fail('Browser choices require a new project.');
        if (Boolean(pending.target.existing) !== (data.replace === true))
          fail('Review and confirm replacement of the existing spec.', 409);
        if (approval) delete approval.save;
        else savedReviews.delete(data.confirmation);
        await saveSpec(pending.target, codes, base, data.initGit === true, data.addWorkflow === true);
        const offer = await reviewCommit(pending.target, codes, base);
        if (offer) {
          if (commits.size >= 16) commits.delete(commits.keys().next().value);
          commits.set(offer.review.confirmation, offer);
        }
        return send({ path: pending.target.paths[0], commit: offer?.review });
      }
      if (path === '/api/commit-specs') {
        const offer = commits.get(data.confirmation);
        if (!offer || data.confirm !== true) fail('Review and confirm the local commit first.', 403);
        commits.delete(data.confirmation);
        try {
          return send({ sha: await commitSaved(offer) });
        } catch {
          fail('Files were saved. Check the repository status, saved files and Git identity before committing manually.', 409);
        }
      }
      if (path === '/api/save-choices') {
        projects ??= openProjects(projectFile);
        return send(projects.saveChoices());
      }
      if (['/api/spec-path', '/api/save-spec', '/api/folders'].includes(path) && data.workflows !== undefined) {
        if (!Array.isArray(data.workflows) || !data.workflows.length || data.workflows.length > 64 ||
            data.workflows.some(ref => !ref || typeof ref !== 'object'))
          fail('Choose between 1 and 64 approved workflows.');
        projects ??= openProjects(projectFile);
        const plans = data.workflows.map(ref => projects.approvedPlan(ref));
        if (path === '/api/folders') return send(await listFolders(data.folder));
        return await savePlans(plans);
      }
      if (path === '/api/knowledge/list' || path === '/api/knowledge/read') {
        projects ??= openProjects(projectFile);
        return send(path === '/api/knowledge/list' ? projects.listKnowledge() : projects.readKnowledge(data));
      }
      if (path === '/api/requests/list' || path === '/api/requests/delete') {
        projects ??= openProjects(projectFile);
        return send(path === '/api/requests/list' ? projects.listRequests() : projects.deleteRequest(data));
      }
      if (path === '/api/requests' || path === '/api/requests/compose') {
        projects ??= openProjects(projectFile);
        return send(path === '/api/requests' ? projects.submitRequest(data.text)
          : projects.composeDraft(data.text, data.selected));
      }
      if (path === '/api/cancel') {
        if (!active || active.token !== data.token) fail('No matching run.', 409);
        active.controller.abort();
        return send({ cancelled: true });
      }
      if (path.startsWith('/api/projects/')) {
        const action = path.slice('/api/projects/'.length);
        let review = 'Draft', issue, runs;
        if (action === 'save') {
          const approval = approvals.get(data.token);
          if (approval && approval.digest === hash(validatePlan(data.plan))) {
            review = approval.result || 'Approved';
            issue = approval.issue;
            runs = approval.runs;
          }
        }
        projects ??= openProjects(projectFile);
        if (action === 'delete-baselines') {
          if (running) fail('Finish the run before deleting baselines.', 409);
          if (data.confirm !== true) fail('Confirm deletion of all local baselines.', 403);
          projects.deleteAllBaselines();
          pendingBaselines.clear();
          return send({ deleted: true });
        }
        if (action === 'delete' && running) fail('Finish the run before deleting a project.', 409);
        const result = projects.request(action, data, review, issue, runs);
        if (action === 'delete') pendingBaselines.clear();
        if (['save', 'restore', 'delete'].includes(action)) await syncGraph();
        // History previews leave the current editor intact. An actual switch retires its token.
        if (action === 'open' || action === 'restore') approvals.delete(data.token);
        return send(result);
      }
      if (path === '/api/rows') {
        if (!Array.isArray(data.parameters) || data.parameters.length > 80) fail('Check the parameters.');
        const parameters = data.parameters.map(step => validateStep(step));
        return send({ rows: validateRows(parameters, data.rows) });
      }
      if (path === '/api/step') return send({ step: validateStep(data.step) });
      if (path === '/api/recordings/list') return send(await listRecordings(recordingsDir));
      if (path === '/api/recordings/delete') {
        if (data.confirm !== true) fail('Confirm deletion first.');
        if (recording) fail('Close or cancel the recorder first.', 409);
        await deleteRecording(data.name, recordingsDir);
        return send({ deleted: true });
      }
      if (path === '/api/record/cancel') {
        if (!recording || !data.id || data.id !== recording.id) fail('No matching recording.', 409);
        recording.controller.abort();
        return send({ cancelled: true });
      }
      if (path === '/api/record') {
        if (recording) fail('A recording is already in progress. Close or cancel the recorder first.', 409);
        const { url, id } = data;
        if (typeof url !== 'string' || Object.keys(data).some(key => !['url', 'id'].includes(key)) ||
            (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))))
          fail('Send a start URL and optional recording ID.');
        const controller = new AbortController();
        recording = { id, controller };
        const disconnect = () => controller.abort();
        res.once('close', disconnect);
        try {
          const result = await record(url === '/demo' ? base + '/demo' : url, launchRecorder, controller.signal, recordingsDir);
          if (controller.signal.aborted) return send({ cancelled: true });
          return send(parseRecording(result.source, { sessionId: result.sessionId, start: url }));
        } finally {
          res.off('close', disconnect);
          recording = undefined;
        }
      }
      if (path === '/api/lint') return send({ findings: lintPlan(data.plan) });
      if (path === '/api/impact') {
        const change = readChange(data);
        const analyze = (store: Parameters<typeof analyzeImpact>[1]) => analyzeImpact(change, store);
        // Opening the workspace would create or migrate its database.
        const report = await (projects ? analyze(projects) : readStorage(analyze, projectFile));
        latestImpact = report;
        return send({ report, markdown: formatImpactMarkdown(report) });
      }
      if (path === '/api/import') {
        if (typeof data.source !== 'string') fail('Choose a TypeScript recording.');
        const lint = lintSpec(data.source);
        try {
          return send({ ...parseRecording(data.source), lint });
        } catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith('Line ')) throw error;
          return send({ error: error.message, lint }, 400);
        }
      }
      if (path === '/api/draft') {
        if (data.consent !== true) fail('Review what will be sent to the model first.', 403);
        if (planning) fail('Another model request is in progress.', 409);
        planning = true;
        try {
          return send(await draftPlan(data));
        } finally {
          planning = false;
        }
      }
      if (['/api/integrations/intake', '/api/integrations/deliver-confirm', '/api/integrations/deliver'].includes(path)) {
        if (!integration) fail('Connected apps are not configured.', 404);
        if (path === '/api/integrations/intake') {
          const input = z.strictObject({ source: z.string().max(160) }).safeParse(data);
          if (!input.success) return fail(integrationErrors.ref);
          return send(await connected(() => intake(integration.adapter, input.data.source)));
        }
        const target = z.strictObject({ proofId: z.string().max(128), destination: z.string().max(160) });
        if (path === '/api/integrations/deliver-confirm') {
          const input = target.safeParse(data);
          if (!input.success) return fail(integrationErrors.destination, 403);
          const { proofId, destination } = input.data;
          const text = await summaryText(proofId);
          if (!integration.destinations.some(item => item.ref === destination)) fail(integrationErrors.destination, 403);
          const confirmation = randomUUID();
          deliveries.set(confirmation, { proofId, destination, digest: hash(text) });
          if (deliveries.size > 16) deliveries.delete(deliveries.keys().next().value);
          return send({ confirmation, destination, text });
        }
        const input = target.extend({ confirmation: z.uuid(), confirm: z.literal(true) }).safeParse(data);
        const retry = 'Review and confirm this delivery again.';
        if (!input.success) return fail(retry, 403);
        const { confirmation, proofId, destination } = input.data;
        const pending = deliveries.get(confirmation);
        if (!pending || pending.proofId !== proofId || pending.destination !== destination) return fail(retry, 403);
        deliveries.delete(confirmation);
        const text = await summaryText(proofId);
        if (hash(text) !== pending.digest) fail('The summary changed. Review it again.', 409);
        return send(await connected(() => deliver(integration, destination, text)));
      }
      if (path === '/api/proof/list') return send(await proofs.list());
      if (!['/api/guard', '/api/baseline', '/api/knowledge/save', '/api/folders', '/api/spec-path', '/api/save-spec', '/api/preview', '/api/approve', '/api/run', '/api/eval', '/api/replay-confirm', '/api/replay', '/api/proof', '/api/proof-confirm', '/api/local-confirm', '/api/local', '/api/compare', '/api/agent', '/api/repair', '/api/heal', '/api/revise', '/api/rank'].includes(path)) fail('Unknown action.', 404);
      // A reviewed run can use a literal placeholder. Persistence and model calls stay strict.
      const allowRedacted = ['/api/guard', '/api/baseline', '/api/preview', '/api/approve', '/api/run', '/api/eval', '/api/compare',
        '/api/replay-confirm', '/api/replay', '/api/proof', '/api/proof-confirm', '/api/local-confirm', '/api/local'].includes(path);
      let plan: Plan;
      let code: string;
      let stepLines: number[][];
      try {
        plan = validatePlan(data.plan, { allowRedacted });
        ({ code, stepLines } = compilePlanWithLines(plan, { allowRedacted }));
      } catch (error) {
        if (path !== '/api/guard' && path !== '/api/approve' && path !== '/api/preview') throw error;
        if (!lintPlan(data.plan).some(f => f.rule === 'plan/no-assertion')) throw error;
        // The compiler requires a final assertion. Remove the temporary URL check
        // from every compiled row and the normalized plan before hashing or export.
        const steps = [...data.plan.steps, { action: 'url', path: '/draft-end' }];
        plan = validatePlan({ ...data.plan, steps }, { allowRedacted });
        const compiled = compilePlanWithLines(plan, { allowRedacted });
        const removed = compiled.stepLines.pop();
        code = compiled.code.split('\n').filter((_, i) => !removed.includes(i + 1)).join('\n');
        stepLines = compiled.stepLines.map(lines =>
          lines.map(line => line - removed.filter(gone => gone < line).length));
        plan.steps.pop();
        if (path === '/api/preview' && approvals.get(data.token)?.digest !== hash(plan)) throw error;
      }
      if (path === '/api/guard') {
        const baseline = approvals.get(data.baseline?.token);
        if (!baseline) fail('Approve the baseline version first.', 404);
        return send(comparePlans(baseline.plan, plan));
      }
      if (path === '/api/preview') return send(data.importing === true ? { plan } : { code, stepLines });
      if (path === '/api/approve') {
        if (data.reviewed !== true) fail('Review the assertions first.');
        if (data.acceptWeakening !== undefined &&
            (typeof data.acceptWeakening !== 'string' || !/^[a-f0-9]{64}$/i.test(data.acceptWeakening)))
          fail('Expected a 64-character hexadecimal weakening digest.');
        const lint = [...lintPlan(plan), ...lintSpec(code)];
        const waivers = acceptedWaivers(lint, data.waivers);
        // Each generated row repeats the same missing assertion. Require the
        // plan waiver for that omission and keep the full report for review.
        const missing = lint.find(f => f.rule === 'plan/no-assertion');
        const pending = unresolvedBlockers(lint, waivers);
        const blocked = pending.some(f => !missing || f.rule !== 'spec/no-assertion');
        const baseline = approvals.get(data.baseline?.token);
        if (data.baseline !== undefined && !baseline) fail('Approve the baseline version first.', 409);
        const guard = baseline && comparePlans(baseline.plan, plan);
        if (guard?.weakening && data.acceptWeakening !== guard.digest)
          return send({ error: 'Sign off on weakened assertions before approval.', guard, lint: blocked ? lint : undefined }, 409);
        if (blocked) return send({ error: 'Resolve or waive drift-lint blockers before approval.', lint }, 409);
        const token = randomUUID();
        const digest = hash(plan);
        const proposalApproved = typeof data.recordId === 'string' && history().approve(data.recordId, digest);
        if (proposalApproved) rejections.approve(data.recordId);
        const repaired = proposalApproved ? repairDrafts.get(data.recordId) : undefined;
        const approval: Approval = { plan, digest, waivers, missed: false, runs: { clean: 0, failures: 0, expectedFaultyFailures: 0 } };
        if (guard) approval.guard = {
          baselineDigest: baseline.digest, reportDigest: guard.digest,
          signOffs: guard.findings.filter(finding => finding.severity === 'weakening').length,
        };
        const id = z.uuid().safeParse(data.inboxId).data;
        const item = id && inbox.get(id);
        if (item && (item.status === 'loaded' || (item.status === 'approved' && item.digest === digest))
            && hash(validatePlan(item.plan, { allowRedacted: true })) === digest) {
          inbox.markApproved(id, digest);
          approval.inboxId = id;
        }
        if (approvals.size >= 64) approvals.delete(approvals.keys().next().value);
        approvals.set(token, approval);
        if (repaired) {
          repairDrafts.delete(data.recordId);
          await remember(memory => memory.recordApprovedRepair(repaired));
        }
        return send({ token, code, stepLines, lint });
      }
      const approval = approvals.get(data.token);
      if (approval?.digest !== hash(plan)) fail('Review and approve this version first.', 403);
      const snapshots = plan.steps.filter(step => step.action === 'screenshot');
      if (path === '/api/proof-confirm' || path === '/api/proof') {
        if (traceSkipReason(plan)) fail('Proof packs need a trace. Remove sensitive data first.');
        if (plan.rows) fail('Proof packs need a single trace. Choose a plan without data rows.');
        const local = target && (plan.url === target || plan.url.startsWith(target + '/'));
        if (local) checkTarget(plan, target);
        const destination = local ? target : base + '/demo';
        if (path === '/api/proof-confirm') {
          approval.proofConfirmation = randomUUID();
          return send({ confirmation: approval.proofConfirmation, target: destination,
            planDigest: approval.digest, files: [...proofFiles, 'screenshots/'] });
        }
        if (!approval.proofConfirmation || data.confirmation !== approval.proofConfirmation)
          fail('Confirm this proof request again.', 403);
        if (running) fail('A test is already running.', 409);
        delete approval.proofConfirmation;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        const secrets = secretsFromEnv(data.scrubEnv === undefined ? [] : data.scrubEnv);
        const fills = plan.steps.flatMap(step => step.action === 'fill' ? [step.value] : []);
        const extra = emptyReport();
        const clean = shortRedactor(fills, secrets, extra);
        const title = scrubText(String(clean ? clean('title', plan.title) : plan.title), extra, { secrets });
        const viewport = runViewport('desktop');
        const hashes = baselines(0);
        const staging = mkdtempSync(join(tmpdir(), 'casewright-proof-'));
        const archive = join(staging, 'trace.zip');
        let cleaned: TraceScrubResult;
        const capture = {
          async save(source: string) {
            if (controller.signal.aborted) throw new Error('Proof cancelled.');
            cleaned = await scrubTraceZip(source, archive, { secrets: [...secrets, ...fills], collectImages: 10 });
            return 'trace.zip';
          },
        };
        running = true;
        active = { controller, token: data.token };
        res.once('close', cancel);
        try {
          const result = local
            ? await (evalRunners.local ?? runLocal)(plan, target, controller.signal, undefined, capture, viewport, [hashes])
            : await (evalRunners.demo ?? runDemo)({ ...plan, url: '/demo' }, base, false, capture, 'chromium', viewport, hashes);
          if (controller.signal.aborted) fail('Proof cancelled.');
          if (!cleaned) fail('Proof packs need a trace. No scrubbed trace was available.');
          const images = new Map<string, Buffer>();
          for (const image of cleaned.images) {
            if (!/\.(png|jpe?g)$/i.test(image.path)) continue;
            const ext = /\.png$/i.test(image.path) ? 'png' : 'jpeg';
            const path = 'screenshots/' + String(images.size + 1).padStart(2, '0') + '.' + ext;
            images.set(path, image.data);
            extra.flagged.push({ path, reason: 'screenshot' });
          }
          const trace = await proofArchive(archive, clean);
          if (controller.signal.aborted) fail('Proof cancelled.');
          const scrub = mergeReports(cleaned.report, extra);
          const { verdict, markdown } = buildProof({
            title, planDigest: approval.digest, target: destination, createdAt: new Date().toISOString(),
            run: { ...result, browser: browserLabel('chromium'), failedStep: result.failedStep > 0 ? result.failedStep : undefined },
            scrub, files: [...proofFiles, ...images.keys()],
            guardSignOff: approval.guard?.signOffs, lintWaivers: approval.waivers?.length,
          });
          const { id, dir } = await proofs.create();
          try {
            await proofs.write(id, 'trace.zip', trace);
            for (const [file, bytes] of images) await proofs.write(id, file, bytes);
            await proofs.write(id, 'summary.md', markdown);
            await proofs.write(id, 'scrub-report.json', JSON.stringify(scrub));
            await proofs.write(id, 'verdict.json', JSON.stringify(verdict));
            if (controller.signal.aborted) fail('Proof cancelled.');
          } catch (error) {
            rmSync(dir, { recursive: true, force: true });
            throw error;
          }
          return send({ id, verdict, markdown, scrub });
        } finally {
          res.off('close', cancel);
          active = undefined;
          running = false;
          rmSync(staging, { recursive: true, force: true });
        }
      }
      function requireLocalTarget() {
        if (!target || !(plan.url === target || plan.url.startsWith(target + '/')) || data.confirm !== true)
          fail('Confirm the configured local application before running.', 403);
      }
      function consumeLocalConfirmation() {
        if (!approval.confirmation || approval.confirmation !== data.confirmation)
          fail('Confirm this local run again.', 403);
        delete approval.confirmation;
      }
      if (path === '/api/eval') {
        try {
          validateK(data.k);
        } catch (error) {
          fail(error.message);
        }
        if (data.target !== 'demo' && data.target !== 'local') fail('Choose a demo or local target.');
        if (data.faulty !== undefined && typeof data.faulty !== 'boolean') fail('Choose a boolean faulty value.');
        if (plan.rows) fail('Evaluate plans without data rows.');
        if (snapshots.length) fail('Evaluate plans without screenshot steps.');
        if (data.target === 'demo' && plan.url !== '/demo') fail('Choose the bundled demo plan.', 403);
        const local = data.target === 'local';
        if (local) requireLocalTarget();
        if (running) fail('A test is already running.', 409);
        if (local) consumeLocalConfirmation();
        const controller = new AbortController();
        const viewport = runViewport('desktop');
        const runner: EvalRunner = async (_, signal) => {
          const result: EvalAttemptResult = local
            ? await (evalRunners.local ?? runLocal)(plan, target, signal, undefined, undefined, viewport)
            : await (evalRunners.demo ?? runDemo)(plan, base, data.faulty === true, undefined, 'chromium', viewport);
          const { passed, failedStep, cause, durationMs, requests } = result;
          if ((local || data.faulty !== true) && !signal.aborted) await rememberRun(plan, result);
          return { passed, failedStep: failedStep > 0 ? failedStep : undefined, cause, durationMs, requests };
        };
        running = true;
        active = { controller, token: data.token };
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const report = await runEval(data.k, runner, controller.signal);
          try {
            projects ??= openProjects(projectFile);
            projects.metrics.recordEval(report, {
              target: data.target, faulty: data.faulty === true, planDigest: approval.digest, workflow: approval.savedWorkflow,
            });
          } catch {
            // Metrics are optional even when local storage is unavailable.
          }
          return send({ report });
        } finally {
          res.off('close', cancel);
          active = undefined;
          running = false;
        }
      }
      if (path === '/api/baseline') {
        if (running) fail('Finish the run first.', 409);
        if (data.action === 'delete' && data.confirm === true) {
          projects ??= openProjects(projectFile);
          projects.deleteBaselines(approval.digest);
          if ([...pendingBaselines.values()].some(item => item.digest === approval.digest)) pendingBaselines.clear();
          return send({ deleted: true });
        }
        const candidate = pendingBaselines.get(data.id);
        if (!candidate || candidate.approval !== approval)
          fail('Screenshot review expired. Run again.', 409);
        if (data.action === 'replace' && candidate.expected && data.confirm === true) projects.replaceBaseline(candidate);
        else if (data.action === 'save' && !candidate.expected && data.confirm === true) projects.saveBaseline(candidate);
        else if (data.action !== 'cancel') fail('Confirm or cancel the screenshot review.');
        pendingBaselines.delete(data.id);
        if (!candidate.expected) approval.result = undefined;
        return send({ saved: data.action !== 'cancel' });
      }
      function environment(row) {
        return JSON.stringify([data.browser ?? 'chromium', data.screenSize ?? 'desktop', row]);
      }
      function baselines(row) {
        if (!snapshots.length) return;
        projects ??= openProjects(projectFile);
        return projects.baselineHashes(approval.digest, environment(row));
      }
      function reviewScreenshot(report, row, hashes) {
        if (report.passed && snapshots.length) report.message += ' Screenshots matched the saved baselines.';
        if (!report.candidate) return;
        const name = plan.steps[report.failedStep - 1].value;
        const id = randomUUID();
        const expected = hashes[name];
        const baseline = expected && projects.baselineImage(approval.digest, environment(row), name, expected);
        pendingBaselines.set(id, { approval, digest: approval.digest, environment: environment(row), expected,
          name, png: Buffer.from(report.candidate, 'base64') });
        report.review = { id, name, image: report.candidate, baseline };
        delete report.candidate;
        if (expected) return false;
        delete report.cause;
        report.message = 'Review the captured screenshot before saving a baseline.';
        approval.result = undefined;
        return true;
      }
      if (path === '/api/replay-confirm' || path === '/api/replay') {
        const { before, id } = data;
        const demo = plan.url === '/demo';
        const origin = demo ? base : target;
        const url = demo ? base + '/demo' : plan.url;
        if (!origin || data.confirm !== true || data.destination !== url)
          fail('Confirm the replay destination.', 403);
        if (!Number.isInteger(before) || before < 1 || before > plan.steps.length ||
            typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))
          fail('Choose a step and recording ID.');
        if (plan.steps.slice(0, before - 1).some(step => step.action === 'screenshot'))
          fail('Replay cannot cross a screenshot step.');
        if (running || recording) fail('Close the current run or recorder first.', 409);
        const input = checkTarget({ ...plan, url }, origin);
        if (path === '/api/replay-confirm') {
          const confirmation = randomUUID();
          approval.replay = { confirmation, before, id };
          return send({ confirmation });
        }
        const confirmed = approval.replay;
        if (!confirmed || confirmed.confirmation !== data.confirmation ||
            confirmed.before !== before || confirmed.id !== id)
          fail('Confirm this replay again.', 403);
        delete approval.replay;
        const controller = new AbortController();
        recording = { id, controller };
        running = true;
        const disconnect = () => controller.abort();
        res.once('close', disconnect);
        try {
          const { passed, message, failedStep, source } = await replayRunner(input, origin, controller.signal, { before, demo });
          if (controller.signal.aborted) return send({ cancelled: true });
          if (!passed) return send({ passed, message, failedStep });
          const { steps, warnings } = parseRecording(source, { start: plan.url, insertion: true });
          checkSaveData({ ...plan, steps });
          const combined = plan.steps.toSpliced(before - 1, 0, ...steps);
          validatePlan({ ...plan, steps: combined }, { allowRedacted: true });
          return send({ passed, steps, warnings });
        } catch (error) {
          if (controller.signal.aborted) return send({ cancelled: true });
          throw error;
        } finally {
          res.off('close', disconnect);
          recording = undefined;
          running = false;
        }
      }
      function explainAppBug(triage?: Triage) {
        return appBugMessage(triage, !plan.rows && !traceSkipReason(plan));
      }
      function requireRepair() {
        const repair = repairs.get(data.trace);
        if (repair?.approval !== approval) fail('Choose a missing target from this approved run.', 403);
        const appBug = explainAppBug(repair.triage);
        if (appBug) fail('Locator repair is blocked. ' + appBug, 409);
        return repair;
      }
      if (path === '/api/heal') {
        const repair = requireRepair();
        const adapter = (await adapters).find(item => item.id === data.adapter);
        if (!adapter) fail('Unknown agent adapter.');
        if (!adapter.available) fail('Agent adapter unavailable.');
        if (adapter.remote && data.consent !== true) fail('Review the agent request first.', 403);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          // The registry mock defaults to a check proposal. Repairs use the first ranked candidate.
          const provider = adapter.id === 'mock' ? mockProvider({ choice: 0 }) : await createProvider(adapter.id);
          const stream = await traces.download(data.trace).catch(() => undefined);
          const pair = stream && await readSnapshots(stream).catch(() => undefined);
          if (!pair?.candidates?.length) fail('Repair candidates unavailable.', 404);
          const options = await repairOptions(plan, repair.stepIndex, pair.candidates, provider, adapter.id);
          if (!options) return send(allRejected);
          const draft = await proposeHeal({
            plan, failedStep: repair.stepIndex + 1, cause: 'target not found', candidates: pair.candidates,
          }, options.provider, controller.signal, { record: options.record });
          if (draft.status === 'draft') trackRepair(plan, repair.stepIndex, draft);
          return send(draft);
        } finally {
          res.off('close', cancel);
        }
      }
      if (path === '/api/repair') {
        const repair = requireRepair();
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const stream = await traces.download(data.trace).catch(() => undefined);
          const pair = stream && await readSnapshots(stream).catch(() => undefined);
          if (!pair?.candidates?.length) fail('Repair candidates unavailable.', 404);
          const { provider = mockProvider({ choice: 0 }) } = await agentOptions(data);
          const options = await repairOptions(plan, repair.stepIndex, pair.candidates, provider, agentProvider);
          if (!options) return send(allRejected);
          const { proposeRepair } = await import('./agent.js');
          const draft = await proposeRepair(plan, repair.stepIndex, pair.candidates, controller.signal, options);
          trackRepair(plan, repair.stepIndex, draft);
          return send(draft);
        } finally {
          res.off('close', cancel);
        }
      }
      if (path === '/api/folders') return send(await listFolders(data.folder));
      if (path === '/api/knowledge/save') {
        if (approval.savedWorkflow) fail('Already saved. Approve a new version first.', 409);
        projects ??= openProjects(projectFile);
        const saved = projects.saveKnowledge(plan, data.id, approval.runs, approval.issue, data.summary);
        approval.savedWorkflow = saved;
        await syncGraph();
        return send(saved);
      }
      if (path === '/api/spec-path' || path === '/api/save-spec')
        return await savePlans([plan], approval);
      // Only this approval can save or update its workflow version.
      async function lookupHistory(demo: boolean) {
        const history = await githubHistory(demo);
        if (history.issue) {
          approval.issue = history.issue;
          if (approval.savedWorkflow) projects.linkIssue(approval.savedWorkflow, history.issue);
        }
        return history;
      }
      function sendRun(result, viewport) {
        return send({ ...result, viewport, screenSize: data.screenSize ?? 'desktop', runs: approval.runs, issue: approval.issue });
      }
      async function recordRun(result, kind: 'demo' | 'local', browser: string, faulty = false, expectedFaultyFailure = false) {
        const { passed, cause, failedStep, durationMs } = result;
        try {
          projects ??= openProjects(projectFile);
          projects.metrics.recordRun({
            passed, cause, failedStep: failedStep > 0 ? failedStep : undefined, durationMs,
          }, { kind, browser, planDigest: approval.digest });
        } catch {
          // Preserve the run response if validation or storage fails.
        }
        if (!faulty) await rememberRun(plan, result);
        if (!result.passed && result.cause === 'target not found' && result.trace && result.failedStep) {
          // Match the trace store's ten-archive retention window.
          if (repairs.size >= traceLimit) repairs.delete(repairs.keys().next().value);
          repairs.set(result.trace, { approval, stepIndex: result.failedStep - 1, triage: result.triage });
        }
        if (result.passed) approval.runs.clean++;
        else if (expectedFaultyFailure) approval.runs.expectedFaultyFailures++;
        else approval.runs.failures++;
        if (approval.savedWorkflow) projects.updateRuns(approval.savedWorkflow, approval.runs);
        return result;
      }
      if (path === '/api/local' || path === '/api/local-confirm') {
        requireLocalTarget();
        if (running) fail('A test is already running.', 409);
        if (browserLabel(data.browser) !== 'Chromium')
          fail('Local runs require Chromium. Studio cannot enforce its proxy, DNS and WebRTC limits in Firefox or WebKit.');
        const viewport = runViewport(data.screenSize);
        if (path === '/api/local-confirm') {
          approval.confirmation = randomUUID();
          return send({ confirmation: approval.confirmation });
        }
        consumeLocalConfirmation();
        running = true;
        const controller = new AbortController();
        active = { controller, token: data.token };
        const cancel = () => controller.abort();
        res.once('close', cancel);
        approval.result = undefined;
        try {
          pendingBaselines.clear();
          const hashes = Array.from({ length: plan.rows?.length ?? 1 }, (_, index) => baselines(index));
          const result = await runLocal(plan, target, controller.signal, undefined, traces, viewport, hashes);
          const reports: LocalReport[] = result.rows ?? [result];
          // Older archives can expire before the batch report reaches the editor.
          const archived = reports.filter(report => report.trace);
          for (const report of archived.slice(0, -traceLimit)) {
            delete report.trace;
            report.traceSkipReason = 'Trace expired during this run.';
          }
          // Read history for every row before recording any of them.
          for (const report of reports) {
            if (report.passed || report.needsBaseline) continue;
            report.triage = triageFailure(report, await triageHistory(approval, report.failedStep));
            const appBug = explainAppBug(report.triage);
            if (appBug) report.message += ' ' + appBug;
          }
          for (const [index, report] of reports.entries()) {
            if (reviewScreenshot(report, index, hashes[index])) return sendRun(result, viewport);
            await recordRun(report, 'local', 'chromium');
          }
          if (!result.cancelled) for (const report of reports) recordInboxRun(approval, report, 'chromium');
          approval.result = 'Approved · Local app ' + (result.cancelled ? 'cancelled' : result.passed ? 'passed' : 'failed');
          if (reports.some(report => !report.passed)) result.history = await lookupHistory(false);
          return sendRun(result, viewport);
        } finally {
          res.off('close', cancel);
          active = undefined;
          running = false;
        }
      }
      if (plan.url !== '/demo') fail('This action is only available for the bundled demo.', 403);
      if (path === '/api/rank') {
        if (data.consent !== true || !approval.suggestions?.length ||
            hash(data.suggestions ?? null) !== hash(approval.suggestions))
          fail('Review the observed checks and model request first.', 403);
        const { requirement } = data;
        if (typeof requirement !== 'string' || !requirement.trim() || requirement.length > 4000)
          fail('Enter a requirement of 1 to 4,000 characters.');
        if (hasCredential(requirement)) fail('Remove credentials before ranking checks.');
        checkSecret('Requirement', requirement);
        if (planning) fail('Another model request is in progress.', 409);
        planning = true;
        try {
          return send(await rankChecks(requirement, approval.suggestions));
        } finally {
          planning = false;
        }
      }
      if (path === '/api/revise' || path === '/api/agent') {
        if (!approval.missed || data.consent !== true)
          fail('Compare both builds and review the model request first.', 403);
        if (planning) fail('Another model request is in progress.', 409);
        planning = true;
        try {
          const consumeRevision = () => {
            approval.missed = false;
            revisionConsumed = true;
          };
          if (path === '/api/agent') {
            const controller = new AbortController();
            const cancel = () => controller.abort();
            res.once('close', cancel);
            try {
              const { proposeCheck } = await import('./agent.js');
              return send(await proposeCheck(plan, controller.signal, { onRequest: consumeRevision, ...await agentOptions(data) }));
            } finally {
              res.off('close', cancel);
            }
          }
          return send(await draftPlan({ ...plan, requirement: data.requirement }, true, consumeRevision));
        } finally {
          planning = false;
        }
      }
      if (running) fail('A test is already running.', 409);
      const browser = browserLabel(data.browser);
      const viewport = runViewport(data.screenSize);
      running = true;
      try {
        const hashes = baselines(0);
        // A faulty-only run leaves the last healthy observations available for review.
        if (path === '/api/compare' || data.faulty !== true) approval.suggestions = undefined;
        if ((path === '/api/compare' || data.faulty === true) && snapshots.some(step => !hashes[step.value]))
          fail('Run Healthy first to review missing screenshot baselines.');
        pendingBaselines.clear();
        if (path === '/api/compare') {
          approval.missed = false;
          const comparison: Comparison = await compareBuilds(plan, base, async (plan, base, faulty) => {
            const result = await (comparisonRunner ?? runDemo)(plan, base, faulty, traces, data.browser, viewport, hashes);
            const waiting = reviewScreenshot(result, 0, hashes);
            if (!faulty && !waiting) recordInboxRun(approval, result, data.browser ?? 'chromium');
            // Only the faulty result needs the comparison outcome to classify it.
            return faulty ? result : recordRun(result, 'demo', data.browser ?? 'chromium');
          });
          await recordRun(comparison.faulty, 'demo', data.browser ?? 'chromium', true, comparison.outcome === 'difference');
          approval.missed = comparison.outcome === 'missed';
          approval.result = 'Approved · Comparison: ' + comparison.outcome;
          if (!comparison.healthy.passed || !comparison.faulty.passed)
            comparison.history = await lookupHistory(true);
          approval.suggestions = comparison.suggestions;
          return sendRun({ ...comparison, browser }, viewport);
        }
        const faulty = data.faulty === true;
        const result: DemoResult = await runDemo(plan, base, faulty, traces, data.browser, viewport, hashes);
        if (reviewScreenshot(result, 0, hashes)) return sendRun(result, viewport);
        await recordRun(result, 'demo', data.browser ?? 'chromium', faulty);
        if (!faulty) {
          recordInboxRun(approval, result, data.browser ?? 'chromium');
          result.suggestions = suggestedChecks(plan, result);
          approval.suggestions = result.suggestions;
        }
        approval.result = 'Approved · ' + (faulty ? 'Faulty' : 'Healthy') +
          (result.passed ? ' passed' : ' failed');
        if (!result.passed) result.history = await lookupHistory(true);
        return sendRun(result, viewport);
      } finally {
        running = false;
      }
    } catch (error) {
      if (res.headersSent) return res.end();
      const internal = Boolean(error.code) || error instanceof TypeError || error instanceof RangeError;
      send(
        {
          ...(path === '/api/revise' || path === '/api/agent' ? { revisionConsumed } : {}),
          error: internal
            ? 'Could not complete that operation. Check your input and local setup.'
            : error.message,
        },
        error.status || (internal ? 500 : 400),
      );
    }
  });
  server.once('close', () => {
    selection.close();
    projects?.close();
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 4317);
  const trusted = trustedOrigin(process.env.CASEWRIGHT_TRUSTED_ORIGIN);
  const { integration, warning } = integrationFromEnv(process.env);
  const server = makeServer(process.env.CASEWRIGHT_DB || undefined, process.env.CASEWRIGHT_APP_ORIGIN,
    undefined, undefined, undefined, undefined, trusted, integration ?? null);
  process.once('SIGTERM', () => server.close());
  server.on('error', (err) => {
    console.error(
      (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? 'Port in use. Set PORT to another local port.'
        : 'Could not start the local server.',
    );
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    if (integration) console.log('Connected apps   Composio (' + integration.destinations.length + ' destinations)');
    if (warning) console.warn(warning);
    if (process.env.CASEWRIGHT_TRUSTED_ORIGIN !== undefined) {
      if (trusted) console.log('Trusted origin   ' + trusted);
      else console.warn('Trusted origin ignored. Use exactly https://HOST (no path, slash, query or credentials). Studio stays loopback-only.');
    }
    if (process.env.CASEWRIGHT_APP_ORIGIN) {
      const target = localOrigin(process.env.CASEWRIGHT_APP_ORIGIN, 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port);
      console.log(target ? 'Local test application   ' + target :
        'Local app runner disabled. Use http://127.0.0.1:PORT with a separate port from 1024 to 65535.');
    }
    console.log('Casewright Studio   http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port);
  });
}

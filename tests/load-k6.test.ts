import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { type ApiScenarioSpec, apiSpecDigest } from '../src/api-runner.js';
import { compareK6Summary, generateK6Script, importK6Summary, type LoadProfile, loadProfileDigest } from '../src/load-k6.js';
import { metricsStore, metricsTables } from '../src/metrics-store.js';
import { scenarioDigest } from '../src/scenario.js';

const origin = 'http://127.0.0.1:3000';
const spec: ApiScenarioSpec = {
  format: 'casewright-api-scenario/v1',
  steps: [
    {
      name: 'Open a desk', method: 'POST', path: '/desks', status: 201,
      headers: { Authorization: 'Bearer {{env.DESK_CREDENTIAL}}' }, extract: { session: '/body/token', desk: '/headers/x-desk' },
    },
    {
      name: 'Create an order', method: 'POST', path: '/orders/{{desk}}', status: 201,
      headers: { Authorization: 'Bearer {{session}}' }, body: { item: 'lamp for {{desk}}', desk: '{{desk}}', tags: ['new'] },
    },
  ],
};
const profile: LoadProfile = {
  format: 'casewright-load-profile/v1', kind: 'baseline', vus: 10, durationSeconds: 60, maxRequests: 1001,
  thresholds: { p50Ms: 100, p95Ms: 250, p99Ms: 500, errorRate: 0.07 },
};

function generate({ target = origin, url = target + '/desks', apiSpec = spec, load = profile as unknown, approved = {} } = {}) {
  const scenario = {
    format: 'casewright-scenario/v1', kind: 'api', payload: { title: 'Order\nlifecycle', url, method: 'POST', status: 201 },
  };
  return generateK6Script(scenario, apiSpec, load, { origin: target, approved: {
    scenario: scenarioDigest(scenario), spec: apiSpecDigest(apiSpec),
    // A profile that is invalid on purpose has no digest.
    profile: load === profile ? loadProfileDigest(profile) : 'a'.repeat(64), ...approved,
  } });
}

const approve = (load: LoadProfile) => generate({ load, approved: { profile: loadProfileDigest(load) } });

type Request = { method: string; url: string; body: string | null; params: Record<string, any> };
type Reply = { status: number; headers?: Record<string, string>; body?: string | null };

// Runs the script as k6 would, with its three modules replaced.
function load(script: string, replies: Reply[] = [], env: Record<string, string> = { DESK_CREDENTIAL: 'synthetic-value' }) {
  const requests: Request[] = [];
  const checks: boolean[] = [];
  const sleeps: number[] = [];
  const scenario = { iterationInTest: 0 };
  const modules = {
    __ENV: env,
    check: (value: unknown, tests: Record<string, (value: unknown) => boolean>) => {
      // k6 keeps this separator for its own groups.
      if (Object.keys(tests).some(name => name.includes('::'))) throw new Error('group and check names may not contain \'::\'');
      const passed = Object.values(tests).every(run => run(value));
      checks.push(passed);
      return passed;
    },
    sleep: (seconds: number) => { sleeps.push(seconds); },
    exec: { scenario, test: { abort: (reason: string) => { throw new Error(reason); } } },
    http: {
      expectedStatuses: (status: number) => status,
      request: (method: string, url: string, body: string | null, params: Record<string, any>) => {
        requests.push({ method, url, body, params });
        return { headers: {}, body: null, ...replies[requests.length - 1] };
      },
    },
  };
  const source = script.replace(/^import .*$/gm, '').replace('export default function ', 'function iterate').replace(/^export /gm, '');
  const { options, iterate, handleSummary } = new Function(...Object.keys(modules),
    source + '\nreturn { options, iterate, handleSummary };')(...Object.values(modules));
  return { options, iterate, handleSummary, requests, checks, sleeps, scenario };
}

const opened = { status: 201, headers: { 'Content-Type': 'application/json', 'X-Desk': 'north/1' }, body: '{"token":"synthetic-session"}' };

test('a generated script is deterministic and states its target, thresholds and limits', () => {
  const script = generate();
  assert.equal(generate(), script);
  assert.ok(script.includes(`const origin = "${origin}";`));
  assert.deepEqual([...script.matchAll(/^import .* from '(.*)';$/gm)].map(match => match[1]), ['k6', 'k6/execution', 'k6/http']);
  assert.deepEqual(load(script).options, {
    scenarios: { baseline: {
      executor: 'ramping-vus', startVUs: 0,
      stages: [{ duration: '6s', target: 10 }, { duration: '48s', target: 10 }, { duration: '6s', target: 0 }],
      gracefulStop: '0s', gracefulRampDown: '0s',
    } },
    thresholds: {
      http_req_duration: ['p(50)<=100', 'p(95)<=250', 'p(99)<=500'],
      http_req_failed: ['rate<=0.07'],
      checks: ['rate>=0.93'],
    },
    summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  });
});

test('every kind of load keeps to its approved users and duration', () => {
  for (const kind of ['smoke', 'baseline', 'stress', 'spike', 'soak'] as const) {
    for (const [vus, durationSeconds] of [[1, 10], [5, 59]]) {
      const { stages, startVUs } = load(approve({ ...profile, kind, vus, durationSeconds })).options.scenarios[kind];
      const targets = [startVUs, ...stages.map((stage: { target: number }) => stage.target)];
      assert.equal(Math.max(...targets), vus, kind);
      assert.equal(stages.reduce((sum: number, stage: { duration: string }) => sum + parseInt(stage.duration), 0), durationSeconds, kind);
    }
  }
});

test('the script runs the chain on the local application without following redirects', () => {
  const { iterate, requests, checks } = load(generate(), [opened, { status: 201 }]);
  iterate();
  assert.deepEqual(checks, [true, true]);
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [`POST ${origin}/desks`, `POST ${origin}/orders/north%2F1`]);
  assert.equal(requests[0].params.headers.Authorization, 'Bearer synthetic-value');
  assert.equal(requests[1].params.headers.Authorization, 'Bearer synthetic-session');
  assert.equal(requests[1].params.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(requests[1].body ?? ''), { item: 'lamp for north/1', desk: 'north/1', tags: ['new'] });
  assert.ok(requests.every(({ params }) => params.redirects === 0 && params.responseCallback === 201));
});

test('a failed step ends its iteration and fails its check', () => {
  for (const reply of [{ ...opened, status: 500 }, { ...opened, body: '{}' }, { ...opened, body: 'not JSON' }]) {
    const { iterate, requests, checks } = load(generate(), [reply]);
    iterate();
    assert.equal(requests.length, 1);
    assert.deepEqual(checks, [false]);
  }
});

test('a step name that k6 refuses as a check name does not interrupt the chain', () => {
  const [first, second] = spec.steps;
  const apiSpec = { ...spec, steps: [{ ...first, name: 'Orders::open' }, second] };
  const { iterate, requests, checks, sleeps } = load(generate({ apiSpec }), [opened, { status: 201 }]);
  iterate();
  assert.deepEqual(checks, [true, true]);
  assert.deepEqual(requests.map(({ params }) => params.tags.name), ['Orders::open', 'Create an order']);
  assert.deepEqual(sleeps, [1]);
});

test('the script stops before it can pass the request budget', () => {
  // 1001 requests hold 500 chains of two.
  const { iterate, requests, scenario } = load(generate(), [opened, { status: 201 }]);
  scenario.iterationInTest = 500;
  assert.throws(iterate, /budget/);
  assert.equal(requests.length, 0);
  scenario.iterationInTest = 499;
  iterate();
  assert.equal(requests.length, 2);
  assert.throws(() => approve({ ...profile, maxRequests: 1 }), /maxRequests/);
});

test('a script holds no credential and refuses to start without one', () => {
  assert.throws(() => load(generate(), [], {}), /Set DESK_CREDENTIAL/);
});

test('placeholder text outside a request needs no credential', () => {
  const apiSpec: ApiScenarioSpec = { ...spec, steps: [
    { name: 'Check {{env.LABEL}}', method: 'POST', path: '/desks', status: 201, extract: { desk: '/body/{{env.POINTER}}' } },
  ] };
  const { iterate, checks } = load(generate({ apiSpec }), [{ ...opened, body: '{"{{env.POINTER}}":"north"}' }], {});
  iterate();
  assert.deepEqual(checks, [true]);
});

test('a target outside the configured loopback application is refused', () => {
  for (const target of ['https://example.org', 'http://192.168.1.2:3000', 'http://0.0.0.0:3000', 'http://127.0.0.1.example.org:3000'])
    assert.throws(() => generate({ target, url: target + '/desks' }), /local application/, target);
  assert.throws(() => generate({ url: 'http://127.0.0.1:4000/desks' }), /local application/);
});

test('missing, unlimited and excessive limits are refused', () => {
  const { vus, durationSeconds, maxRequests, thresholds, ...rest } = profile;
  const limits = { vus, durationSeconds, maxRequests, thresholds };
  for (const field of Object.keys(limits)) {
    assert.throws(() => generate({ load: { ...rest, ...limits, [field]: undefined } }), new RegExp(field), field);
  }
  for (const field of ['vus', 'durationSeconds', 'maxRequests']) {
    for (const value of [Infinity, NaN, 0, -1, 1.5, '10', 1_000_000])
      assert.throws(() => generate({ load: { ...profile, [field]: value } }), new RegExp(field), `${field} ${value}`);
  }
  for (const [kind, most, seconds] of [['smoke', 5, 60], ['baseline', 20, 600], ['stress', 100, 600], ['spike', 100, 300], ['soak', 20, 3600]] as const) {
    assert.ok(approve({ ...profile, kind, vus: most, durationSeconds: seconds }));
    assert.throws(() => generate({ load: { ...profile, kind, vus: most + 1, durationSeconds: seconds } }), /vus/);
    assert.throws(() => generate({ load: { ...profile, kind, vus: most, durationSeconds: seconds + 1 } }), /durationSeconds/);
  }
  assert.throws(() => generate({ load: { ...profile, private: true } }), error => !/private/.test(String(error)));
});

test('the scenario, its specification and the load profile each need a current approval', () => {
  for (const key of ['scenario', 'spec', 'profile']) {
    assert.throws(() => generate({ approved: { [key]: undefined } }), /Review and approve/, key);
    assert.throws(() => generate({ approved: { [key]: 'b'.repeat(64) } }), /approve this version/, key);
  }
});

// The shape that k6 1.8 and 2.4 pass to handleSummary, shortened.
const exported = () => ({
  root_group: { name: '', checks: [{ name: 'private step', passes: 99, fails: 1 }] },
  metrics: {
    http_req_duration: { type: 'trend', contains: 'time', values: { med: 20, 'p(95)': 80, 'p(99)': 100, max: 140 } },
    http_req_failed: { type: 'rate', contains: 'default', values: { rate: 0.01, passes: 1, fails: 99 } },
    http_reqs: { type: 'counter', contains: 'default', values: { count: 100, rate: 10 } },
  },
});
const baseline = { p50Ms: 20, p95Ms: 80, p99Ms: 100, errorRate: 0.01, requests: 100 };
const tolerance = { latency: 0.1, errorRate: 0.02 };

test('an imported summary keeps only its percentiles, error rate and request count', () => {
  assert.deepEqual(importK6Summary(exported()), baseline);
});

test('a damaged, empty or incomplete summary is refused', () => {
  for (const damage of [
    (metrics: any) => { delete metrics.http_req_duration; },
    (metrics: any) => { delete metrics.http_req_duration.values['p(99)']; },
    (metrics: any) => { metrics.http_req_duration.values.med = '20'; },
    (metrics: any) => { metrics.http_req_duration.values.med = 90; },
    (metrics: any) => { metrics.http_req_failed.values.rate = 1.1; },
    (metrics: any) => { metrics.http_reqs.values.count = 0; },
  ]) {
    const summary = exported();
    damage(summary.metrics);
    assert.throws(() => importK6Summary(summary), /k6 summary/);
  }
  assert.throws(() => importK6Summary(null), /k6 summary/);
});

test('latency and error regressions are flagged against the baseline', () => {
  assert.equal(compareK6Summary(baseline, baseline, tolerance).passed, true);
  // Exactly at each limit, 1.1 times the latency and 0.02 more errors.
  const atLimit = { ...baseline, p50Ms: 22, p95Ms: 88, p99Ms: 110, errorRate: 0.03 };
  assert.equal(compareK6Summary(baseline, atLimit, tolerance).passed, true);
  for (const [metric, current] of [['p50Ms', 22.1], ['p95Ms', 88.1], ['p99Ms', 110.1], ['errorRate', 0.031]] as const) {
    const { passed, metrics } = compareK6Summary(baseline, { ...atLimit, [metric]: current }, tolerance);
    assert.equal(passed, false);
    assert.deepEqual(metrics.filter(row => row.regressed), [
      { metric, baseline: baseline[metric], current, limit: atLimit[metric], regressed: true },
    ]);
  }
});

test('a comparison refuses an invalid summary or tolerance', () => {
  assert.throws(() => compareK6Summary({ ...baseline, p95Ms: NaN }, baseline, tolerance), /Baseline k6 summary p95Ms/);
  assert.throws(() => compareK6Summary(baseline, { ...baseline, errorRate: 2 }, tolerance), /Current k6 summary errorRate/);
  for (const field of ['latency', 'errorRate']) {
    for (const value of [undefined, NaN, Infinity, -0.1])
      assert.throws(() => compareK6Summary(baseline, baseline, { ...tolerance, [field]: value } as typeof tolerance), new RegExp(`tolerance ${field}`));
  }
});

test('the metrics store keeps imported summaries and skips damaged rows', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  metricsTables(db);
  const metrics = metricsStore(db);
  const scriptDigest = 'c'.repeat(64);
  metrics.recordK6(importK6Summary(exported()), scriptDigest);
  const [{ created, ...row }] = metrics.k6Series();
  assert.equal(new Date(created).toISOString(), created);
  assert.deepEqual(row, { scriptDigest, summary: baseline });
  assert.throws(() => metrics.recordK6({ ...baseline, p50Ms: -1 }, scriptDigest));
  assert.throws(() => metrics.recordK6(baseline, 'bad'));
  for (let i = 0; i <= 500; i++) metrics.recordK6(baseline, scriptDigest);
  assert.equal(metrics.k6Series().length, 200);
  assert.equal(metrics.k6Series(501).length, 500);
  db.exec('UPDATE k6_runs SET p95_ms = 1 WHERE id = 3; UPDATE k6_runs SET script_digest = \'private\' WHERE id = 4');
  assert.equal(metrics.k6Series(501).length, 498);
});

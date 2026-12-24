import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import sample from '../examples/sample.json' with { type: 'json' };
import { compilePlan, compilePlanWithLines } from '../src/plan.js';
import { makeServer } from '../src/server.js';

const button = { by: 'role', role: 'button', name: 'Save' };
const dialog = { by: 'role', role: 'dialog', name: '' };
const click = { action: 'click', locator: button };
const saved = { action: 'request', method: 'POST', path: '/api/save', status: 201 };
const absent = { action: 'noRequest', method: 'GET', path: '/api/old' };
const pageScan = { action: 'accessibility' };
const scan = { ...pageScan, locator: dialog };
const message = { action: 'text', locator: dialog, parameter: 'Message', value: 'Original' };
const screenshot = { action: 'screenshot', value: 'page.png' };
const rows = ['A', 'B'].map(value => ({ name: 'Row ' + value, values: { Message: value } }));

const clickLine = 'await page.getByRole("button", { name: "Save", exact: true }).click();';
const messageLine = value => `await expect(page.getByRole("dialog")).toHaveText("${value}");`;
// Wrapping a scan indents only its first line. Approved specs depend on that.
const scanBlock = indent => `${indent}{
    const target = await page.getByRole("dialog").elementHandle();
    const marker = 'data-axe-' + crypto.randomUUID();
    try {
      await target.evaluate((el, attr) => el.setAttribute(attr, ''), marker);
      const results = await new AxeBuilder({ page }).include('[' + marker + ']').analyze();
      expect(results.violations).toEqual([]);
    } finally {
      await target.evaluate((el, attr) => el.removeAttribute(attr), marker);
      await target.dispose();
    }
  }`;
const requestSetup = (number, origin) => `  const status${number} = page.waitForRequest(request => {
    const url = new URL(request.url());
    return request.method() === "POST" && url.origin === ${origin} && url.pathname === "/api/save";
  }, { timeout: 4000 })
    .then(async request => (await request.response())?.status())
    .catch(() => null);`;
const absentSetup = (number, origin) => `  let sent${number} = false;
  const observe${number} = (request: Request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.origin === ${origin} && url.pathname === "/api/old") sent${number} = true;
  };
  page.on('request', observe${number});`;
const indent = text => text.replace(/^/gm, '  ');
const exampleOrigin = '"https://example.test"';
const demoOrigin = 'new URL(baseURL!).origin';

// Each step lists its [first line, exact source] segments.
const cases = [
  {
    name: 'login state, accessibility checks, positions, screenshots and escaped line breaks',
    plan: {
      title: 'Save\u2028draft', url: '/demo', loginStatePath: 'playwright/.auth/reviewer.json',
      steps: [
        { action: 'click', locator: { ...button, position: 'first' } },
        scan, pageScan,
        { action: 'text', locator: { ...dialog, position: 1 }, value: 'One\ntwo\r\u2028three\u2029' },
        screenshot,
      ],
    },
    expected: [
      [[8, '  await page.getByRole("button", { name: "Save", exact: true }).first().click();']],
      [[9, scanBlock('  ')]],
      [[21, '  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);']],
      [[22, '  await expect(page.getByRole("dialog").nth(1)).toHaveText("One\\ntwo\\r\\u2028three\\u2029");']],
      [[23, '  await expect(page).toHaveScreenshot("page.png");']],
    ],
  },
  {
    name: 'consecutive request checks around navigation and a later trigger',
    plan: { title: 'Save', url: 'https://example.test/form', steps: [saved, absent, click, saved, absent] },
    expected: [
      [[4, requestSetup(1, exampleOrigin)], [19, '  expect(await status1).toBe(201);']],
      [[10, absentSetup(2, exampleOrigin)], [18, "  page.off('request', observe2);"], [20, '  expect(sent2).toBe(false);']],
      [[33, '  ' + clickLine]],
      [[21, requestSetup(4, exampleOrigin)], [36, '  expect(await status4).toBe(201);']],
      [[27, absentSetup(5, exampleOrigin)], [35, "  page.off('request', observe5);"], [37, '  expect(sent5).toBe(false);']],
    ],
  },
  {
    name: 'data rows with a multi-line accessibility check and prefixed screenshots',
    plan: { title: 'Save', url: '/demo', steps: [click, scan, message, screenshot], rows },
    expected: [
      [[7, '    ' + clickLine], [26, '    ' + clickLine]],
      [[8, scanBlock('    ')], [27, scanBlock('    ')]],
      [[20, '    ' + messageLine('A')], [39, '    ' + messageLine('B')]],
      [[21, '    await expect(page).toHaveScreenshot("row-1-page.png");'],
        [40, '    await expect(page).toHaveScreenshot("row-2-page.png");']],
    ],
  },
  {
    name: 'request checks in every data row',
    plan: { title: 'Save', url: '/demo', steps: [click, saved, absent, message], rows },
    expected: [
      [[18, '    ' + clickLine], [40, '    ' + clickLine]],
      [[6, indent(requestSetup(2, demoOrigin))], [21, '    expect(await status2).toBe(201);'],
        [28, indent(requestSetup(2, demoOrigin))], [43, '    expect(await status2).toBe(201);']],
      [[12, indent(absentSetup(3, demoOrigin))], [20, "    page.off('request', observe3);"], [22, '    expect(sent3).toBe(false);'],
        [34, indent(absentSetup(3, demoOrigin))], [42, "    page.off('request', observe3);"], [44, '    expect(sent3).toBe(false);']],
      [[23, '    ' + messageLine('A')], [45, '    ' + messageLine('B')]],
    ],
  },
  {
    name: 'statements inside demo observation wrappers',
    options: { observeDemo: true, baselines: {} },
    plan: { title: 'Save', url: '/demo', steps: [absent, click, saved, scan, screenshot] },
    expected: [
      [[8, absentSetup(1, demoOrigin)], [16, "  page.off('request', observe1);"], [20, '    expect(sent1).toBe(false);']],
      [[32, '    ' + clickLine]],
      [[24, requestSetup(3, demoOrigin)], [38, '    expect(await status3).toBe(201);']],
      [[44, scanBlock('    ')]],
      [[61, `    await compareScreenshot(page, "", body => test.info().attach('candidate', { body, contentType: 'image/png' }));`]],
    ],
  },
  {
    name: 'original values in place of data rows',
    options: { originalValues: true },
    plan: { title: 'Save', url: '/demo', steps: [click, message], rows },
    expected: [[[5, '  ' + clickLine]], [[6, '  ' + messageLine('Original')]]],
  },
];

test('the four-step sample maps each step to one line', () => {
  const alert = { by: 'role', role: 'alert', name: '' };
  const steps = [
    { action: 'click', locator: { by: 'role', role: 'button', name: 'Add driver' } },
    { action: 'visible', locator: alert },
    { action: 'text', locator: alert, value: 'Enter a license number' },
    { action: 'count', locator: { by: 'role', role: 'listitem', name: '' }, value: '0' },
  ];
  assert.deepEqual(compilePlanWithLines({ title: 'Reject a blank license', url: '/demo', steps }).stepLines,
    [[5], [6], [7], [8]]);
});

test('data rows keep the exact source of a multi-line accessibility check', () => {
  const { code } = compilePlanWithLines({ title: 'Save', url: '/demo', steps: [scan, message], rows });
  assert.equal(code, `import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';

test.describe("Save", () => {
  test("Row A", async ({ page }) => {
    await page.goto("/demo");
${scanBlock('    ')}
    await expect(page.getByRole("dialog")).toHaveText("A");
  });

  test("Row B", async ({ page }) => {
    await page.goto("/demo");
${scanBlock('    ')}
    await expect(page.getByRole("dialog")).toHaveText("B");
  });
});
`);
});

for (const { name, plan, options, expected } of cases) {
  test('step lines cover ' + name, () => {
    const { code, stepLines } = compilePlanWithLines(plan, options);
    assert.equal(code, compilePlan(plan, options));
    const source = code.split('\n');
    const actual = stepLines.map(lines => lines.map(line => [line, source[line - 1]]));
    assert.deepEqual(actual, expected.map(segments => segments.flatMap(([first, text]) =>
      text.split('\n').map((line, offset) => [first + offset, line]))));
    assert.deepEqual(compilePlanWithLines(structuredClone(plan), options), { code, stepLines });
  });
}

test('compiling with lines rejects an invalid plan', () => {
  assert.throws(() => compilePlanWithLines({ title: 'Save', url: '/demo', steps: [click] }), /End the plan with an assertion/);
});

/** @param {import('node:test').TestContext} t */
async function workspace(t) {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const origin = 'http://127.0.0.1:' + port;
  return async function post(path, body = {}, status = 200) {
    const headers = { origin, 'x-casewright': 'studio', 'content-type': 'application/json' };
    const req = request(origin + '/api/' + path, { method: 'POST', headers, agent: false });
    req.end(JSON.stringify(body));
    const [res] = await once(req, 'response');
    const text = (await res.setEncoding('utf8').toArray()).join('');
    assert.equal(res.statusCode, status, text);
    return JSON.parse(text);
  };
}

test('preview and approval return step lines beside the code', async t => {
  const post = await workspace(t);
  const compiled = compilePlanWithLines(sample);
  assert.deepEqual(await post('preview', { plan: sample }), compiled);
  const { token, code, stepLines } = await post('approve', { plan: sample, reviewed: true });
  assert.ok(token);
  assert.deepEqual({ code, stepLines }, compiled);
  assert.deepEqual(Object.keys(await post('preview', { plan: sample, importing: true })), ['plan']);
});

test('invalid plans and changed approval tokens return no step lines', async t => {
  const post = await workspace(t);
  const { token } = await post('approve', { plan: sample, reviewed: true });
  const invalid = await post('preview', { plan: { ...sample, url: 'file:///tmp/form' } }, 400);
  assert.deepEqual(Object.keys(invalid), ['error']);
  const changed = await post('run', { plan: { ...sample, title: 'Changed' }, token }, 403);
  assert.deepEqual(changed, { error: 'Review and approve this version first.' });
});

test('a waived missing assertion maps only the real steps in every row', async t => {
  const post = await workspace(t);
  const fill = { action: 'fill', locator: { by: 'label', name: 'City' }, parameter: 'City', value: 'Oslo' };
  const plan = {
    title: 'Choose a city', url: '/demo', steps: [fill, click],
    rows: ['Oslo', 'Bergen', 'Tromso'].map(City => ({ name: City, values: { City } })),
  };
  const { lint } = await post('approve', { plan, reviewed: true }, 409);
  const waivers = [{ id: lint[0].id, reason: 'Manual verification of the city form' }];
  const { token, code, stepLines } = await post('approve', { plan, reviewed: true, waivers });
  assert.doesNotMatch(code, /draft-end/);
  assert.deepEqual(stepLines, [[6, 12, 18], [7, 13, 19]]);
  const source = code.split('\n');
  assert.deepEqual(stepLines.map(lines => lines.map(line => source[line - 1])), [
    ['Oslo', 'Bergen', 'Tromso'].map(city => `    await page.getByLabel("City", { exact: true }).fill("${city}");`),
    Array(3).fill('    ' + clickLine),
  ]);
  assert.deepEqual(await post('preview', { plan, token }), { code, stepLines });
  await post('preview', { plan: { ...plan, title: 'Edited' }, token }, 400);
});

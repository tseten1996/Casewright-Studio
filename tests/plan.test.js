import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { compilePlan, performStep, roles, validatePlan, validateStep, validateUrl } from '../src/plan.js';

const submit = { action: 'click', locator: { by: 'role', role: 'button', name: 'Add driver' } };
const alert = { by: 'role', role: 'alert', name: '' };
const visible = { action: 'visible', locator: alert };
const message = { action: 'text', locator: alert, value: 'Enter a license number' };
const count = { action: 'count', locator: { by: 'role', role: 'listitem', name: '' }, value: '0' };
const plan = { title: 'Reject a blank license', url: '/demo', steps: [submit, visible, message, count] };

test('the demo generates the same exact, readable Playwright spec on each run', () => {
  const expected = `import { test, expect } from '@playwright/test';

test("Reject a blank license", async ({ page }) => {
  await page.goto("/demo");
  await page.getByRole("button", { name: "Add driver", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText("Enter a license number");
  await expect(page.getByRole("listitem")).toHaveCount(0);
});
`;
  assert.equal(compilePlan(plan), expected);
  assert.equal(compilePlan(structuredClone(plan)), expected);
});

test('returns independent, canonical data without modifying the input', () => {
  const original = { ...plan, title: '  Count drivers ', steps: [{ ...count, value: '0003' }] };
  const result = validatePlan(original);
  assert.equal(result.title, 'Count drivers');
  assert.equal(result.steps[0].value, '3');
  assert.equal(original.steps[0].value, '0003');
  assert.notEqual(result.steps[0].locator, original.steps[0].locator);
  assert.deepEqual(validatePlan(result), result);
  assert.deepEqual(validateStep(submit), submit);
});

test('supports all documented locator kinds, keys, roles and operations', () => {
  const locator = { by: 'label', name: 'First name' };
  const checkbox = { by: 'testId', name: 'accepted' };
  const steps = [
    { action: 'fill', locator, value: '' },
    { action: 'value', locator, value: '' },
    { action: 'press', locator, value: 'Enter' },
    { action: 'selectOption', locator: { by: 'label', name: 'State' }, value: 'CA' },
    { action: 'check', locator: checkbox },
    { action: 'checked', locator: checkbox },
    { action: 'uncheck', locator: checkbox },
    { action: 'visible', locator: { by: 'text', name: 'Continue' } },
  ];
  const source = compilePlan({ ...plan, url: 'https://example.test/quote', steps });
  for (const fragment of [
    'page.goto("https://example.test/quote")',
    'getByLabel("First name", { exact: true }).fill("")',
    'toHaveValue("")',
    'press("Enter")',
    'selectOption("CA")',
    'getByTestId("accepted").check()',
    'toBeChecked()',
    'uncheck()',
    'getByText("Continue", { exact: true })',
  ])
    assert.ok(source.includes(fragment), fragment);
  for (const value of ['Enter', 'Escape', 'Tab', 'Space', 'ArrowDown', 'ArrowUp']) {
    validateStep({ action: 'press', locator, value });
  }
  for (const role of roles) validateStep({ ...visible, locator: { ...alert, role } });
});

test('only absolute HTTP(S) addresses without credentials, queries and fragments or /demo', () => {
  for (const url of ['/demo', 'http://localhost:3000', 'https://example.test/a%20b', 'http://[::1]/']) {
    assert.equal(validateUrl(url), url);
  }
  for (const url of [
    '',
    null,
    'file:///demo',
    'javascript:alert()',
    'data:text/plain,x',
    '/other',
    '//example.test',
    'https:///example.test',
    'https://',
    'http:/example.test',
    'https://user:pw@example.test',
    'https://@example.test',
    'https://example.test/path?x=1',
    'https://example.test/#part',
    'https://example.test/?',
    'https://example.test/#',
    'https://example.test/\\foo',
    'https://bad host',
    'https://ex\nample.test',
    'https://example.test:99999/',
  ]) {
    assert.throws(() => compilePlan({ ...plan, url }), /URL/);
  }
});

test('accepts read-only checks and requires an assertion after the last action', () => {
  for (const steps of [[visible], [visible, submit, message], Array(80).fill(visible)]) {
    validatePlan({ ...plan, steps });
  }
  for (const steps of [[], [submit], [visible, submit], [null], Array(81).fill(visible), Array(3), {}]) {
    assert.throws(() => compilePlan({ ...plan, steps }));
  }
});

test('rejects malformed shapes, unsupported methods and unknown fields at each level', () => {
  for (const input of [
    null,
    1,
    {},
    [],
    { ...plan, status: 'approved' },
    { ...plan, extra: true },
    { ...plan, ['__proto__']: {} },
  ]) {
    assert.throws(() => validatePlan(input));
  }
  for (const step of [
    { ...submit, extra: 'x' },
    { ...submit, value: '' },
    { ...message, value: null },
    { ...visible, action: 'evaluate' },
    { ...visible, action: '__proto__' },
    { ...visible, action: 'constructor' },
    { ...visible, action: 'text' },
    ...[
      { by: 'css', name: 'button' },
      { by: 'xpath', name: '//*' },
      { ...alert, selector: 'button' },
      { ...alert, role: 'unknown' },
      { ...alert, name: /Submit/ },
      { by: 'role', role: 'button' },
      { by: 'text', name: '' },
      { by: 'testId', name: '   ' },
      { by: 'label', role: 'textbox', name: 'Name' },
    ].map((locator) => ({ ...visible, locator })),
  ])
    assert.throws(() => compilePlan({ ...plan, steps: [submit, step, visible] }), /Step 2/);

  let reads = 0;
  const accessor = {
    get action() {
      reads++;
      return 'click';
    },
    locator: submit.locator,
  };
  assert.throws(() => validateStep(accessor));
  assert.equal(reads, 0);
});

test('enforces text lengths, value rules, key names and numeric count limits', () => {
  validatePlan({ ...plan, title: 'a'.repeat(160), steps: [{ ...message, value: 'x'.repeat(512) }] });
  for (const title of ['  ', null, 'x'.repeat(161), '\u0000', '\ud800']) {
    assert.throws(() => compilePlan({ ...plan, title }));
  }
  for (const value of ['-1', '3.1', '1e2', '0x10', '', '2 ', '9007199254740992', 1, null]) {
    assert.throws(() => validateStep({ ...count, value }));
  }
  for (const value of ['', 'Control++A', 'Backspace', 'enter']) {
    assert.throws(() => validateStep({ ...submit, action: 'press', value }));
  }
  for (const value of ['', ' ', 'x'.repeat(513), 12]) {
    assert.throws(() => validateStep({ ...message, value }));
    assert.throws(() => validateStep({ ...message, action: 'selectOption', value }));
  }
});

test('blocks redaction markers and excludes untrusted content from diagnostics', () => {
  const token = 'private-example [REDACTED]';
  for (const input of [
    { ...plan, title: token },
    { ...plan, url: 'https://example.test/%5BREDACTED%5D' },
    { ...plan, steps: [{ ...message, value: token }] },
    { ...plan, steps: [{ ...visible, locator: { ...alert, name: token } }] },
    { ...plan, steps: [{ ...message, action: 'fill', value: token }, visible] },
    { ...plan, steps: [{ ...message, action: 'value', value: token }] },
    { ...plan, steps: [{ ...submit, action: token }] },
    { ...plan, [token]: true },
  ]) {
    assert.throws(
      () => compilePlan(input),
      /** @param {Error} error */ (error) => !error.message.includes('private-example'),
    );
  }
});

test('quotes untrusted source-like text as string literals, never as instructions', () => {
  const tricky = '"\\\n`\${example}`; throw new Error("stop"); //\u2028\u2029end';
  const source = compilePlan({
    title: tricky,
    url: '/demo',
    steps: [{ action: 'text', locator: { by: 'text', name: tricky }, value: tricky }],
  });
  const file = ts.createSourceFile('case.spec.ts', source, ts.ScriptTarget.Latest, true);
  assert.equal(/** @type {typeof file & {parseDiagnostics: readonly import('typescript').Diagnostic[]}} */ (file).parseDiagnostics.length, 0);
  assert.equal(file.statements.length, 2);
  const literals = [];
  function inspect(node) {
    assert.ok(!ts.isThrowStatement(node));
    if (ts.isStringLiteral(node)) literals.push(node.text);
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  assert.deepEqual(literals, ['@playwright/test', tricky, '/demo', tricky, tricky]);
});

test('empty and unchecked steps use matching assertions in the local runner', async () => {
  const calls = [];
  const page = /** @type {import('@playwright/test').Page} */ (/** @type {unknown} */ ({
    getByTestId: name => name,
  }));
  const expect = /** @type {typeof import('@playwright/test').expect} */ (/** @type {unknown} */ (target => ({
    toBeEmpty: () => calls.push(['empty', target]),
    not: { toBeChecked: () => calls.push(['unchecked', target]) },
  })));
  await performStep(page, expect, { action: 'empty', locator: { by: 'testId', name: 'field' } });
  await performStep(page, expect, { action: 'unchecked', locator: { by: 'testId', name: 'box' } });
  assert.deepEqual(calls, [['empty', 'field'], ['unchecked', 'box']]);
});

test('untrusted plans cannot inject locator suffixes or invalid indices', () => {
  for (const position of [null, -1, 1.5, 2 ** 53, '0', 'first().click()', {}]) {
    assert.throws(() => validateStep({ ...submit, locator: { ...submit.locator, position } }));
  }
});

test('local execution applies the recorded position before pressing a shortcut', async () => {
  const calls = [];
  const target = index => ({ press: key => calls.push([index, key]) });
  const page = /** @type {import('@playwright/test').Page} */ (/** @type {unknown} */ ({
    getByTestId: () => ({ first: () => target('first'), nth: target }),
  }));
  for (const position of ['first', 0, 2]) {
    await performStep(page, null, {
      action: 'press', locator: { by: 'testId', name: 'field', position }, value: 'ControlOrMeta+a',
    });
  }
  assert.deepEqual(calls, [['first', 'ControlOrMeta+a'], [0, 'ControlOrMeta+a'], [2, 'ControlOrMeta+a']]);
});

test('named data rows follow step validation and exclude sensitive data', () => {
  const steps = [
    { action: 'fill', locator: { by: 'label', name: 'City' }, value: '', parameter: 'City' },
    { action: 'selectOption', locator: { by: 'label', name: 'Region' }, value: 'NW', parameter: 'Region' },
    { ...count, parameter: 'Matches' },
  ];
  const values = { City: '', Region: 'SE', Matches: '02' };
  const row = { name: 'Empty city', values };
  const input = { ...plan, steps, rows: [row] };
  assert.deepEqual(validatePlan(input).rows[0].values, { ...values, Matches: '2' });
  for (const invalid of [
    { ...row, name: ' ' }, { ...row, name: 'Bearer abc123456' },
    { ...row, values: { ...values, extra: '' } },
    { ...row, values: { City: '', Matches: '1' } },
    ...[{ City: 'me@example.org' }, { City: '[REDACTED]' }, { Region: '' },
      { Matches: '-1' }, { City: 'password=short' }, { Region: 2 }]
      .map(change => ({ ...row, values: { ...values, ...change } })),
  ]) assert.throws(() => validatePlan({ ...input, rows: [invalid] }, { allowRedacted: true }), /Row 1/);
  assert.throws(() => validatePlan({ ...input, rows: [row, row] }), /unique row name/);
  assert.throws(() => validatePlan({ ...input, steps: [...steps, steps[2]] }), /unique name/);
  assert.throws(() => validateStep({ ...submit, parameter: 'Button' }), /unsupported/);
  assert.throws(() => validateStep({ ...steps[0], locator: { by: 'label', name: 'Password' } }), /sensitive/);
});

test('export resolves each row independently with quoted strings and numeric counts', () => {
  const steps = [submit, { ...message, parameter: 'Message' }, { ...count, parameter: 'Total' }];
  const rows = [
    { name: 'First "case"', values: { Message: 'Say "hello"', Total: '002' } },
    { name: 'Second', values: { Message: 'Goodbye', Total: '3' } },
  ];
  assert.equal(compilePlan({ ...plan, steps, rows: [] }), compilePlan({ ...plan, steps: [submit, message, count] }));
  const source = compilePlan({ ...plan, steps, rows });
  assert.equal(source.match(/^import /gm).length, 1);
  assert.ok(source.includes('test.describe("Reject a blank license",'));
  const [, ...tests] = source.split('  test(');
  assert.equal(tests.length, 2);
  for (const [i, body] of tests.entries()) {
    const { name, values } = rows[i];
    assert.ok(body.startsWith(JSON.stringify(name) + ','));
    assert.ok(body.includes('await page.goto("/demo")'));
    assert.ok(body.includes('.click()'));
    assert.ok(body.includes('.toHaveText(' + JSON.stringify(values.Message) + ')'));
    assert.ok(body.includes('.toHaveCount(' + Number(values.Total) + ')'));
  }
  assert.equal(source.includes(message.value), false);
  assert.equal(compilePlan({ ...plan, steps, rows }, { originalValues: true }), compilePlan({ ...plan, steps }));
});

test('screenshot comparisons export a PNG name for a page or supported locator', () => {
  const page = { action: 'screenshot', value: 'Checkout_1-page.png' };
  const element = { ...page, value: 'alert.png', locator: { ...alert, position: 1 } };
  const code = compilePlan({ ...plan, steps: [page, element] });
  assert.ok(code.includes('await expect(page).toHaveScreenshot("Checkout_1-page.png");'));
  assert.ok(code.includes('await expect(page.getByRole("alert").nth(1)).toHaveScreenshot("alert.png");'));
  for (const value of ['', undefined, 3, '../x.png', 'a/b.png', 'a\\b.png', 'a.png\n', 'a.jpg', 'x y.png',
    'NUL.png', 'x'.repeat(97) + '.png', 'data:image/png;base64,AAAA', 'ghp_example.png'])
    assert.throws(() => validateStep({ ...page, value }, { allowRedacted: true }));
  for (const extra of [{ locator: null }, { locator: { by: 'css', name: '*' } }, { image: 'AAAA' }, { parameter: 'file' }])
    assert.throws(() => validateStep({ ...page, ...extra }));
});

test('page and locator screenshots cannot share a filename even with different casing', () => {
  const page = { action: 'screenshot', value: 'form.png' };
  for (const value of ['form.png', 'FORM.png']) {
    const input = { ...plan, steps: [page, submit, { ...page, locator: alert, value }] };
    assert.throws(() => validatePlan(input), /Step 3: .*unique snapshot name/i);
    assert.throws(() => compilePlan(input), /unique snapshot name/i);
  }
});

test('each exported row has distinct snapshot names independent of row text', () => {
  const fill = { action: 'fill', locator: { by: 'label', name: 'License number' }, parameter: 'License', value: '' };
  const page = { action: 'screenshot', value: 'form.png' };
  const steps = [fill, page, { ...page, value: 'field.png', locator: fill.locator }];
  const rows = ['A', 'B'].map(License => ({ name: 'Trial / ' + License, values: { License } }));
  const input = { ...plan, steps, rows };
  const code = compilePlan(input);
  assert.deepEqual([...code.matchAll(/toHaveScreenshot\("([^"]+)"\)/g)].map(match => match[1]),
    ['row-1-form.png', 'row-1-field.png', 'row-2-form.png', 'row-2-field.png']);
  assert.equal(compilePlan(input), code);
  assert.equal(page.value, 'form.png');
});

test('login state is an optional safe path only', () => {
  const marked = { ...plan, loginStatePath: 'playwright/.auth/qa_user-2.local.json' };
  assert.deepEqual(validatePlan(marked), marked);
  const ordinary = { ...plan, loginStatePath: 'playwright/.auth/token.json' };
  assert.deepEqual(validatePlan(ordinary), ordinary);
  assert.ok(compilePlan(marked).includes(`test.use({ storageState: "${marked.loginStatePath}" });`));
  assert.equal(compilePlan(marked, { studioRun: true }), compilePlan(plan));
  for (const loginStatePath of [
    null, { cookies: [] }, '', 'user.json', '/playwright/.auth/user.json', 'playwright/.auth/',
    ...['../user', 'sub/user', 'sub\\user', 'a%2fb', '.hidden', 'a b', 'NUL.json', 'user.',
      '123-45-6789.json', '4111111111111111.json', 'user.json?key', '{"cookies":[]}', 'ghp_synthetic.json', 'eyJabc.def.ghi', 'x'.repeat(161)]
      .map(name => 'playwright/.auth/' + name),
  ]) assert.throws(() => validatePlan({ ...plan, loginStatePath }, { allowRedacted: true }), /Login state|filename/);
  assert.throws(() => validatePlan({ ...marked, storageState: { cookies: [] } }), /unsupported field/);
});

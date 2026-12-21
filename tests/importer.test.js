import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRecording } from '../src/importer.js';
import { compilePlan, performStep, validateStep } from '../src/plan.js';

const click = "await page.getByRole('button', { name: 'Apply', exact: true }).click();";
const wrapper = `test('Apply changes', async ({ page }) => {
  await page.goto('/demo');
  ${click}
  await expect(page.getByRole('alert')).toHaveText('Saved');
});`;

test('imports a single test and round trips through the compiler', () => {
  const parsed = parseRecording(`import { test, expect } from '@playwright/test';\n${wrapper}`);
  const sessionId = parsed.steps[0].provenance.sessionId;
  const common = { sessionId, environment: '/demo' };
  assert.deepEqual(parsed, {
    title: 'Apply changes',
    url: '/demo',
    steps: [
      { action: 'click', locator: { by: 'role', role: 'button', name: 'Apply' },
        provenance: { ...common, action: 'click', target: 'button', targetId: 1 } },
      { action: 'text', locator: { by: 'role', role: 'alert', name: '' }, value: 'Saved',
        provenance: { ...common, action: 'text', target: 'alert', targetId: 2 } },
    ],
    warnings: [],
  });
  const { warnings, ...plan } = parsed;
  const code = compilePlan(plan);
  assert.ok(!code.includes(sessionId));
  const next = parseRecording(code);
  assert.notEqual(next.steps[0].provenance.sessionId, sessionId);
  assert.deepEqual(parseRecording(code, { sessionId }), parsed);
});

test('supports raw code, missing metadata, empty fields and interleaved checks', () => {
  const parsed = parseRecording(`
    await page.getByLabel('Search', { exact: true }).fill('');
    await expect(page.getByLabel('Search', { exact: true })).toHaveValue('');
    await page.getByTestId('filter').selectOption('verified');
    await page.getByTestId('accept').check();
    await expect(page.getByTestId('accept')).toBeChecked();
    await page.getByTestId('accept').uncheck();
    await page.getByLabel('Search', { exact: true }).press('Enter');
    await expect(page.getByText('Done', { exact: true })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(0);
  `);
  assert.deepEqual([parsed.title, parsed.url, parsed.warnings], ['', '', []]);
  assert.deepEqual(
    parsed.steps.map((s) => s.action),
    ['fill', 'value', 'selectOption', 'check', 'checked', 'uncheck', 'press', 'visible', 'count'],
  );
  assert.deepEqual(
    parsed.steps.map((s) => s.value),
    ['', '', 'verified', undefined, undefined, undefined, 'Enter', undefined, '0'],
  );
  assert.deepEqual(parsed.steps[7].locator, { by: 'text', name: 'Done' });
});

test('warns about tightened comparisons and removal of query parameters and fragments', () => {
  const result = parseRecording(`
    await page.goto("https://example.test/account?data=NOT_PUBLIC#NOT_PUBLIC");
    await page.getByRole("button", { "name": "Save" }).click();
    await expect(page.getByLabel("Message", { exact: false })).toContainText("Done");
  `);
  assert.equal(result.url, 'https://example.test/account');
  assert.doesNotMatch(JSON.stringify(result), /NOT_PUBLIC/);
  assert.equal(result.steps[1].action, 'text');
  assert.equal(result.warnings.length, 3);
  assert.match(result.warnings.join(' '), /exact/);
  assert.match(result.warnings.join(' '), /full text/);
});

test('masks sensitive inputs and expected values before returning a draft', () => {
  const parsed = parseRecording(`
    await page.getByLabel('Password').fill('NOT_PUBLIC');
    await expect(page.getByRole('textbox', { name: 'API key' })).toHaveValue('NOT_PUBLIC');
    await page.getByTestId('login-name').fill('synthetic@example.test');
    await page.getByTestId('notes').fill('Bearer NOT_PUBLIC');
    await page.getByTestId('region').fill('North');
    await expect(page.getByRole('alert')).toBeVisible();
  `);
  assert.equal(parsed.steps[4].value, 'North');
  assert.ok(parsed.steps.slice(0, 4).every((step) => step.value === '[REDACTED]'));
  assert.doesNotMatch(JSON.stringify(parsed), /NOT_PUBLIC|synthetic@example/);
  assert.throws(() => compilePlan({ title: 'Example', url: '/demo', steps: parsed.steps }), /redacted/);
});

test('rejects credentialed, unsupported and malformed URLs without exposing them', () => {
  for (const url of [
    'https://reader:NOT_PUBLIC@example.test/',
    'https://example.test/token/NOT_PUBLIC',
    'https://example.test/reset-password/NOT_PUBLIC',
    'file:///NOT_PUBLIC',
    'javascript:NOT_PUBLIC',
    '/NOT_PUBLIC',
    'https:///NOT_PUBLIC',
    'https://NOT_PUBLIC%ZZ',
  ]) {
    assert.throws(
      () => parseRecording(`await page.goto('${url}');`),
      /** @param {Error} error */ (error) => /^Line 1:/.test(error.message) && !error.message.includes('NOT_PUBLIC'),
    );
  }
});

test('rejects rather than skips unsupported statements at their source line', () => {
  for (const statement of [
    "await page.goto('/demo');",
    "await page.locator('.card').click();",
    "await page.getByRole('button').first(1).click();",
    "await page.getByRole('fieldset').click();",
    'await page.getByText(/NOT_PUBLIC/).click();',
    "await page.getByText('Save').click({ force: true });",
    "await page.getByRole('button', {name:'Go', disabled:false}).click();",
    "await page.getByText('Save').dblclick({ force: true });",
    "await page.getByText('Save').hover(getOptions());",
    "await page.getByLabel('Name').fill(getSecret());",
    "await page.getByLabel('Name').press('Meta');",
    "await expect(page.getByRole('alert')).not.toBeVisible();",
    "await expect(page.getByRole('listitem')).toHaveCount(-1);",
    "await page.getByLabel('Name').fill(`a${getSecret()}`);",
    "if (true) { await page.getByText('Go').click(); }",
    "await page?.getByText('Go').click();",
    "await page.getByText('Go')?.click();",
    "await page.getByText('Go').click?.();",
    "await page.getByText('Go').constructor();",
    "await page.getByRole('button', { ...settings }).click();",
    'await page.waitForTimeout(3000);',
    'const p = page;',
    "await page.getByText('NOT_PUBLIC').click(;",
  ]) {
    assert.throws(
      () => parseRecording(`${click}\n${statement}`),
      /** @param {Error} error */ (error) => /^Line 2:/.test(error.message) && !error.message.includes('NOT_PUBLIC'),
      statement,
    );
  }
});

test('never invokes recording code and rejects multiple tests, stray logic and invalid wrappers', () => {
  for (const source of [
    `${wrapper}\n${wrapper}`,
    `${click}\n${wrapper}`,
    `${wrapper}\n${click}`,
    `import './other.js';\n${wrapper}`,
    wrapper.replace('{ page }', '{ page = getSecret() }'),
    wrapper.replace('async ({ page })', 'async ({ page, context })'),
    `globalThis.importerRanUntrustedInput = true;\n${click}`,
    '',
    '// nothing',
    Array(81).fill(click).join('\n'),
  ]) {
    assert.throws(() => parseRecording(source), /^Error: Line \d+:/);
  }
  assert.equal(globalThis.importerRanUntrustedInput, undefined);
});

test('provenance identifies repeated data targets without copying their names or contents', () => {
  const { steps } = parseRecording(`
    await page.goto('https://qa.example.test/account/123?key=private');
    await page.getByLabel('Password').fill('private');
    await expect(page.getByLabel('Password')).toHaveValue('private');
    await page.getByText('ghp_private').click();
    await expect(page.getByRole('alert')).toHaveText('Bearer private');
  `);
  const sources = steps.map(step => step.provenance);
  assert.deepEqual(sources.map(p => p.targetId), [1, 1, 2, 3]);
  assert.ok(sources.every(p => p.environment === 'https://qa.example.test'));
  assert.doesNotMatch(JSON.stringify(sources), /password|private|account|REDACTED/i);
  assert.equal(parseRecording(click).steps[0].provenance.environment, 'unknown');
  assert.equal(parseRecording("await page.goto('https://ghp_private.example.test');" + click)
    .steps[0].provenance.environment, 'unknown');
});

test('saved provenance is strictly validated before use', () => {
  const { warnings, ...plan } = parseRecording(wrapper);
  const source = plan.steps[0].provenance;
  for (const invalid of [
    { environment: 'https://example.test/path?secret=x' }, { environment: 'https://ghp_private.test' },
    { target: 'Bearer private' }, { targetId: 81 }, { action: 'eval' },
    { sessionId: 'ghp_private' }, { value: 'private' },
  ]) {
    plan.steps[0].provenance = { ...source, ...invalid };
    assert.throws(() => compilePlan(plan), /provenance/);
  }
});

test('reports unsupported lines in source order without executing or echoing the recording', () => {
  const source = `import './NOT_PUBLIC.js';
test('Review', async ({ page }) => {
  globalThis.importerRanUntrustedInput = true;
  ${click}

  await page.getByLabel('Password').fill(getSecret('NOT_PUBLIC'));
  await page.waitForTimeout(100);
});
customHelper();`;
  assert.throws(() => parseRecording(source), {
    message: [
      'Line 1: Only named test and expect imports from @playwright/test are supported.',
      'Line 3: Expected an awaited action or assertion. Remove custom logic.',
      'Line 6: Use a string literal without expressions.',
      'Line 7: Unsupported action or assertion.',
      'Line 9: Unexpected statement after test.',
    ].join('\n'),
  });
  assert.equal(globalThis.importerRanUntrustedInput, undefined);
});

test('combines syntax errors and unsupported raw statements once per line', () => {
  const source = `const a = ;\n${click}\nhelper(); other();\nconst b = ;`;
  assert.throws(() => parseRecording(source), {
    message: 'Line 1: Invalid TypeScript syntax.\n' +
      'Line 3: Expected an awaited action or assertion. Remove custom logic.\n' +
      'Line 4: Invalid TypeScript syntax.',
  });
});

test('reports unsupported actions inside rejected test wrappers', () => {
  const source = `test('Review', async ({ page, context }) => {
    await page.waitForTimeout(500);
    await page.locator('.card').click();
  });`;
  assert.throws(() => parseRecording(source), /^Error: Line 1:.*\nLine 2:.*\nLine 3:/);
});

test('hidden checks import and compile without a value', () => {
  const { steps } = parseRecording("await expect(page.getByTestId('spinner')).toBeHidden();");
  assert.equal(steps.length, 1);
  assert.equal(steps[0].action, 'hidden');
  assert.throws(() => validateStep({ ...steps[0], value: 'true' }));
  const spec = compilePlan({ title: 'Loading finished', url: '/demo', steps });
  assert.ok(spec.includes('await expect(page.getByTestId("spinner")).toBeHidden();'));
});

test('snapshot notes retain source positions without retaining page data', () => {
  const source = "await expect(page.locator('body')).toMatchAriaSnapshot('NOT_PUBLIC');";
  const parsed = parseRecording(source.repeat(2));
  assert.deepEqual(parsed.steps, []);
  assert.equal(parsed.warnings.length, 2);
  assert.match(parsed.warnings[0], /Line 1.*toMatchAriaSnapshot needs review/);
  assert.doesNotMatch(JSON.stringify(parsed), /NOT_PUBLIC/);
  assert.throws(() => parseRecording(source.repeat(81)), /80 steps/);
  assert.throws(() => parseRecording(source + "await page.goto('/demo');"), /initial/);
});

test('recorder assertions reject expressions, optional chains and extra arguments', () => {
  for (const assertion of [
    'toBeEmpty(getSecret())',
    'toBeHidden(getSecret())',
    'not.toBeChecked(true)',
    'not.toHaveCount("2")',
    'not.toHaveCount(-1)',
    'not.toHaveValue(getSecret())',
    'not.toHaveText("x", {})',
    'not.toContainText("x")',
    '?.not.toBeChecked()',
    'not.not.toBeChecked()',
    'toMatchAriaSnapshot(getSecret())',
    'toMatchAriaSnapshot(`Name: ${getSecret()}`)',
    'toMatchAriaSnapshot("Name", {})',
  ]) {
    const prefix = assertion.startsWith('?') ? '' : '.';
    assert.throws(() => parseRecording(`await expect(page.getByTestId('form'))${prefix}${assertion};`), /Line 1/);
  }
  assert.throws(() => parseRecording("await expect(page.locator(getSecret())).toMatchAriaSnapshot('x');"), /Line 1/);
});

test('recorded clicks and uploads replay with fixed options and in-memory files', async () => {
  const recording = parseRecording(`
    await page.getByTestId('item').click({ button: 'right' });
    await page.getByTestId('item').click({ modifiers: ['Shift'] });
    await page.getByTestId('item').setInputFiles(['/private/secret.txt', 'ghp_private']);
    await page.getByTestId('item').setInputFiles([]);
  `);
  assert.doesNotMatch(JSON.stringify(recording), /private|secret/);
  assert.match(recording.warnings.join(' '), /synthetic/);
  const calls = [];
  const page = /** @type {import('@playwright/test').Page} */ (/** @type {unknown} */ ({
    getByTestId: () => ({
      click: options => calls.push(options),
      setInputFiles: files => calls.push(files),
    }),
  }));
  for (const step of recording.steps) await performStep(page, null, step);
  assert.deepEqual(calls, [
    { button: 'right' },
    { modifiers: ['Shift'] },
    [1, 2].map(i => ({
      name: `sample-${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from('Synthetic test data'),
    })),
    [],
  ]);
  for (const value of ['/private/secret.txt', '-1', '81', '1.5'])
    assert.throws(() => validateStep({ ...recording.steps[2], value }), /file count/);
});

test('click and upload arguments cannot run expressions or add options', () => {
  for (const call of [
    'click({ button: "right", force: true })',
    'click({ modifiers: ["Shift", "Alt"] })',
    'click({ ...options })',
    'click({ button: (globalThis.recordingRan = true) })',
    'setInputFiles()',
    'setInputFiles(["file", (globalThis.recordingRan = true)])',
    'setInputFiles({ name: "file", buffer: data })',
    'setInputFiles("file", { timeout: 0 })',
  ]) {
    assert.throws(() => parseRecording(`await page.getByTestId('item').${call};`), /Line 1:/);
    assert.equal(globalThis.recordingRan, undefined);
  }
});

test('positions survive compilation and distinguish repeated targets', () => {
  const { steps } = parseRecording(`
    await page.getByTestId('item').nth(2).press('ControlOrMeta+a');
    await expect(page.getByTestId('item').first()).toBeVisible();
  `);
  assert.deepEqual(steps.map(step => step.provenance.targetId), [1, 2]);
  const spec = compilePlan({ title: 'Items', url: '/demo', steps });
  assert.match(spec, /\.nth\(2\)\.press\("ControlOrMeta\+a"\)/);
  assert.match(spec, /\.first\(\)\)\.toBeVisible\(\)/);
});

test('only literal positions and supported shortcuts are accepted', () => {
  for (const suffix of [
    'nth().click()', 'nth(-1).click()', 'nth(1.2).click()', 'nth(9007199254740992).click()',
    'nth(getIndex()).click()', 'nth(1, 2).click()', 'first().nth(0).click()',
    "press('ControlOrMeta+')", "press('Shift+Shift+a')", "press('Other+a')", 'press(getKey())',
  ]) {
    assert.throws(() => parseRecording(`await page.getByText('Item').${suffix};`), /^Error: Line 1:/);
  }
});

test('frame and popup notes retain locations without recording private data', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile('examples/recorder-frames-popups.txt', 'utf8');
  const parsed = parseRecording(source);
  assert.deepEqual(parsed.steps.map(step => step.action), ['click', 'text']);
  assert.deepEqual(parsed.warnings.map(note => note.split(',')[0]),
    ['Line 5', 'Line 6', 'Line 7', 'Line 10', 'Line 11']);
  assert.doesNotMatch(JSON.stringify(parsed), /NOT_PUBLIC|payment|iframe/);
  const frame = "await page.frameLocator('iframe').getByTestId('ok').click();";
  assert.deepEqual(parseRecording(frame).steps, []);
  assert.throws(() => parseRecording(frame.repeat(81)), /80 steps/);
});

test('review notes cannot hide custom expressions or unbound popup references', () => {
  for (const statement of [
    "await page.frameLocator(getSecret()).getByLabel('Code').click();",
    "await page.locator('iframe').contentFrame().getByLabel('Code').fill(getSecret());",
    "await page1.getByText('Go').click();",
    "const p = page.waitForEvent('download');",
    "const p = page.waitForEvent('popup'); const page1 = await other;",
    "const p = page.waitForEvent('popup'); const page1 = await p; await page1.close(getSecret());",
  ]) assert.throws(() => parseRecording(statement), /Line 1/);
});

test('replay accepts an empty Inspector test and rejects omitted or sensitive lines together', () => {
  const options = { insertion: true, start: '/demo' };
  assert.deepEqual(parseRecording("test('test', async ({ page }) => {});", options).steps, []);
  const source = [
    "await page.goto('/demo');",
    click,
    "await page.frameLocator('iframe').getByText('Apply').click();",
    "await page.getByLabel('Password').fill('private');",
    "await page.getByText('private@example.org').click();",
  ].join('\n');
  assert.throws(() => parseRecording(source, options), /** @param {Error} error */ error => {
    assert.deepEqual(error.message.match(/Line \d+/g), ['Line 1', 'Line 3', 'Line 4', 'Line 5']);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

test('negated checks retain literal arguments and compile with .not', () => {
  const { warnings, ...plan } = parseRecording(`
    await page.goto('/demo');
    await expect(page.getByRole('alert')).not.toHaveText('Failed');
    await expect(page.getByLabel('Item', { exact: true })).not.toHaveValue('');
    await expect(page.getByRole('listitem')).not.toHaveCount(0);
  `);
  assert.deepEqual(warnings, []);
  assert.deepEqual(plan.steps.map(({ action, value }) => [action, value]), [
    ['notText', 'Failed'], ['notValue', ''], ['notCount', '0'],
  ]);
  const code = compilePlan({ ...plan, title: 'Excluded results' });
  for (const check of ['.not.toHaveText("Failed")', '.not.toHaveValue("")', '.not.toHaveCount(0)'])
    assert.ok(code.includes(check));
  assert.equal(validateStep({ ...plan.steps[2], value: '003' }).value, '3');
  for (const value of ['-1', '1.5', '9007199254740992'])
    assert.throws(() => validateStep({ ...plan.steps[2], value }), /Count/);
  assert.throws(() => validateStep({ ...plan.steps[0], value: '' }));
  const masked = parseRecording("await expect(page.getByLabel('Password')).not.toHaveValue('private-input');");
  assert.equal(masked.steps[0].value, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(masked), /private-input/);
});

test('page URL checks import a literal path and export an exact pathname predicate', () => {
  const recording = arg => `await expect(page).toHaveURL(${arg});`;
  const { steps } = parseRecording(recording("'/orders/42'"));
  assert.equal(steps[0].provenance.target, 'page');
  assert.equal(steps[0].path, '/orders/42');
  assert.ok(compilePlan({ title: 'Orders', url: '/demo', steps })
    .includes('await expect(page).toHaveURL(url => url.pathname === "/orders/42");'));
  for (const path of ['orders', '//host', '/a?b', '/a#c', '/user:pass@host', '/token/abc',
    '/session/abc', '/a/../b', '/%73ecret', 'https://example.org/orders']) {
    assert.throws(() => validateStep({ action: 'url', path }));
    assert.throws(() => parseRecording(recording(JSON.stringify(path))), /Line 1/);
  }
  for (const arg of ['path', '/orders/', 'url => true', "'/orders', {}"])
    assert.throws(() => parseRecording(recording(arg)), /Line 1/);
});

test('literal containers round trip with a positioned descendant', () => {
  const container = { role: 'row', hasText: 'Order "B"' };
  const locator = { by: 'testId', name: 'edit', container, position: 1 };
  const spec = compilePlan({ title: 'Orders', url: '/demo', steps: [{ action: 'visible', locator }] });
  assert.ok(spec.includes('page.getByRole("row").filter({ hasText: "Order \\"B\\"" }).getByTestId("edit").nth(1)'));
  assert.deepEqual(parseRecording(spec).steps[0].locator, locator);
  for (const invalid of [null, { ...container, container }, { ...container, role: 'unknown' },
    ...['', ' ', 'x'.repeat(513), 'token=private', '[REDACTED]', 1].map(hasText => ({ role: 'row', hasText }))]) {
    assert.throws(() => validateStep({ action: 'click', locator: { ...locator, container: invalid } }));
  }
});

test('container imports reject dynamic, extra and nested filters', () => {
  for (const scope of [
    "getByRole(role).filter({ hasText: 'B' })",
    "getByRole('row').filter({ hasText: /B/ })",
    "getByRole('row').filter({ hasText: read() })",
    "getByRole('row').filter({ hasText: 'B', visible: true })",
    "getByRole('row').filter({ hasText: 'B' }).getByRole('cell').filter({ hasText: 'C' })",
  ]) assert.throws(() => parseRecording(`await page.${scope}.getByTestId('edit').click();`), /Line 1:/);
});

test('row exports report the unsupported suite line even for a single row', () => {
  const steps = [{ action: 'text', locator: { by: 'testId', name: 'city' }, value: 'Paris', parameter: 'City' }];
  const rows = ['Berlin', 'London'].map(name => ({ name, values: { City: name } }));
  for (const data of [rows.slice(0, 1), rows]) {
    const source = compilePlan({ title: 'Cities', url: '/demo', steps, rows: data });
    assert.throws(() => parseRecording(source), /^Error: Line 3: Unsupported test\.describe suite/);
  }
});

test('accessibility scans validate scope, compile once per step and report unsupported import lines', () => {
  const scan = { action: 'accessibility' };
  const locator = { by: 'role', role: 'dialog', name: 'Review "order"', position: 0 };
  const plan = { title: 'Review', url: '/demo', steps: [scan, { ...scan, locator }] };
  const code = compilePlan(plan);
  assert.equal(code.match(/import AxeBuilder from '@axe-core\/playwright'/g).length, 1);
  assert.equal(code.match(/\.violations\).toEqual\(\[\]\)/g).length, 2);
  assert.ok(code.includes('page.getByRole("dialog", { name: "Review \\"order\\"", exact: true }).nth(0)'));
  assert.ok(code.includes(".include('[' + marker + ']')"));
  assert.throws(() => parseRecording(code), /Line 1: Accessibility scans.*\nLine 6: .*\nLine 7:/);
  for (const extra of [{ value: 'ignore' }, { locator: null }, { locator: { by: 'css', name: '*' } },
    { locator: { by: 'text', name: 'token=abc123' } }, { exclude: '*' }]) {
    assert.throws(() => validateStep({ ...scan, ...extra }));
  }
  assert.doesNotMatch(compilePlan({ ...plan, steps: [{ action: 'visible', locator }] }), /AxeBuilder/);
});

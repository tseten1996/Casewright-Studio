import { sensitiveWorkflowValue, checkSecret, hasCredential, isFieldValueAction, sensitive, sensitiveSegment } from './sensitive.js';

// The compiler consumes JSON data only. Approval is checked by the caller.
export const roles = Object.freeze([
  'button',
  'link',
  'textbox',
  'combobox',
  'heading',
  'alert',
  'status',
  'checkbox',
  'radio',
  'option',
  'tab',
  'menuitem',
  'list',
  'listitem',
  'spinbutton',
  'switch',
  'dialog',
  'row',
  'cell',
  'region',
  'paragraph',
  'searchbox',
]);

export const requestTimeout = 4000;
const keys = ['Enter', 'Escape', 'Tab', 'Space', 'ArrowDown', 'ArrowUp'];
const modifiers = ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'];

export function supportedKey(value) {
  const parts = value.split('+');
  const key = parts.pop();
  if (!parts.length) return keys.includes(key);
  return (keys.includes(key) || /^[a-zA-Z0-9]$/.test(key)) &&
    parts.every(part => modifiers.includes(part)) && new Set(parts).size === parts.length;
}

const operations = {
  click: { method: 'click' },
  rightClick: { method: 'click', options: { button: 'right' } },
  shiftClick: { method: 'click', options: { modifiers: ['Shift'] } },
  setInputFiles: { method: 'setInputFiles', value: true },
  dblclick: { method: 'dblclick' },
  hover: { method: 'hover' },
  fill: { method: 'fill', value: true },
  press: { method: 'press', value: true },
  check: { method: 'check' },
  uncheck: { method: 'uncheck' },
  selectOption: { method: 'selectOption', value: true },
  request: { assertion: true },
  noRequest: { assertion: true },
  accessibility: { assertion: true },
  screenshot: { assertion: true, method: 'toHaveScreenshot', value: true },
  url: { assertion: true },
  visible: { method: 'toBeVisible', assertion: true },
  hidden: { method: 'toBeHidden', assertion: true },
  text: { method: 'toHaveText', assertion: true, value: true },
  value: { method: 'toHaveValue', assertion: true, value: true },
  count: { method: 'toHaveCount', assertion: true, value: true },
  notText: { method: 'toHaveText', assertion: true, value: true, negate: true },
  notValue: { method: 'toHaveValue', assertion: true, value: true, negate: true },
  notCount: { method: 'toHaveCount', assertion: true, value: true, negate: true },
  checked: { method: 'toBeChecked', assertion: true },
  unchecked: { method: 'toBeChecked', assertion: true, negate: true },
  empty: { method: 'toBeEmpty', assertion: true },
};

// Read discriminators and list entries without invoking property getters.
function ownValue(input, key) {
  return Object.getOwnPropertyDescriptor(input ?? {}, key)?.value;
}

function object(input, label, fields) {
  if (
    !input ||
    typeof input !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(input))
  ) {
    throw new Error(`${label} must be a JSON object.`);
  }
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!fields.includes(key) || !Object.hasOwn(descriptor, 'value')) {
      throw new Error(`${label} has an unsupported field. Allowed fields: ${fields.join(', ')}.`);
    }
  }
  for (const field of fields) {
    if (!Object.hasOwn(input, field)) throw new Error(`${label} requires ${field}.`);
  }
}

function string(input, label, { empty = false, max = 512, allowRedacted = false } = {}) {
  if (typeof input !== 'string' || (!empty && !input.trim())) {
    throw new Error(`${label} must be a ${empty ? 'string' : 'nonblank string'}.`);
  }
  if (input.length > max) throw new Error(`${label} exceeds ${max} characters.`);
  if (input.includes('\0') || !input.isWellFormed()) throw new Error(`${label} contains invalid text.`);
  if (!allowRedacted && /\[REDACTED\]/i.test(input)) {
    throw new Error(`${label} contains a redacted value. Replace it with synthetic test data.`);
  }
  return input;
}

export function validateUrl(input) {
  if (input === '/demo') return input;
  const url = string(input, 'URL');
  const authority = /^https?:\/\/([^/]+)/i.exec(url)?.[1];
  if (!authority || authority.includes('@') || /[\s\x00-\x1f\x7f\\?#]/.test(url) || !URL.canParse(url)) {
    throw new Error('Use /demo or an absolute HTTP(S) URL without credentials, query or fragment.');
  }
  if (/(?:%5b|\[)redacted(?:%5d|\])/i.test(url)) {
    throw new Error('Replace the redacted URL with a test URL.');
  }
  return url;
}

export function validateContainer(input) {
  object(input, 'Container', ['role', 'hasText']);
  const { role, hasText } = input;
  if (!roles.includes(role)) throw new Error('Choose a supported container role.');
  string(hasText, 'Container text');
  const secrets = [process.env.MODEL_API_KEY, process.env.CASEWRIGHT_GITHUB_TOKEN];
  if (sensitive('', hasText.trim()) || hasCredential(hasText) ||
      secrets.some(key => key?.trim() && hasText.includes(key.trim())))
    throw new Error('Use synthetic container text without secrets.');
  return { role, hasText };
}

export function validateLocator(input, allowRedacted = false) {
  const byRole = ownValue(input, 'by') === 'role';
  const fields = byRole ? ['by', 'role', 'name'] : ['by', 'name'];
  const scoped = Object.hasOwn(input ?? {}, 'container');
  if (scoped) fields.push('container');
  const positioned = Object.hasOwn(input ?? {}, 'position');
  if (positioned) fields.push('position');
  object(input, 'Locator', fields);
  const { by, name } = input;
  string(name, 'Locator name', { allowRedacted, empty: byRole && name === '' });
  const locator = byRole ? { by, role: input.role, name } : { by, name };
  if (scoped) locator.container = validateContainer(input.container);
  if (positioned) {
    const position = input.position;
    if (position !== 'first' && !(Number.isSafeInteger(position) && position >= 0))
      throw new Error('Locator position must be first or a nonnegative safe integer.');
    locator.position = position;
  }
  if (byRole) {
    if (!roles.includes(input.role)) throw new Error('Choose a supported accessibility role.');
  } else if (!['label', 'text', 'testId'].includes(by)) {
    throw new Error('Locate by role, label, text or testId.');
  }
  return locator;
}

export function recordingEnvironment(start) {
  if (start === '/demo') return start;
  const url = URL.parse(start);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return 'unknown';
  const key = process.env.MODEL_API_KEY?.trim().toLowerCase();
  if ((key && url.origin.includes(key)) ||
      url.hostname.split('.').some(part => sensitive(part, part)) ||
      /sk-[\w-]{12}|gh[pousr]_|github_pat_|eyj[\w-]+\.[\w-]+\./i.test(url.hostname))
    return 'unknown';
  return url.origin;
}

function validateProvenance(input) {
  object(input, 'Recording provenance', ['sessionId', 'environment', 'action', 'target', 'targetId']);
  const { sessionId, environment, action, target, targetId } = input;
  if (typeof sessionId !== 'string' ||
      !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(sessionId) ||
      typeof environment !== 'string' || environment.length > 512 ||
      environment !== recordingEnvironment(environment) ||
      typeof action !== 'string' || !Object.hasOwn(operations, action) || isRequestCheck(action) || action === 'accessibility' || action === 'screenshot' ||
      (action === 'url' ? target !== 'page' : ![...roles, 'label', 'text', 'testId'].includes(target)) ||
      !Number.isInteger(targetId) || targetId < 1 || targetId > 80)
    throw new Error('Invalid recording provenance.');
  return { sessionId, environment, action, target, targetId };
}

function validatePath(path) {
  string(path, 'Path');
  const keys = [process.env.MODEL_API_KEY?.trim(), process.env.CASEWRIGHT_GITHUB_TOKEN?.trim()];
  if (!/^\/(?!\/)[a-zA-Z0-9._~/-]*$/.test(path) ||
      path.split('/').some(part => part === '.' || part === '..' || sensitiveSegment(part)) ||
      keys.some(key => key && path.includes(key)))
    throw new Error('Use a plain path without credentials, sensitive segments, escapes, query or fragment.');
}

export function validateStep(input, { allowRedacted = false } = {}) {
  const action = ownValue(input, 'action');
  if (typeof action !== 'string' || !Object.hasOwn(operations, action)) {
    throw new Error('Choose a supported action or assertion.');
  }
  const recorded = Object.hasOwn(input, 'provenance');
  if (action === 'accessibility' || action === 'screenshot') {
    const scoped = Object.hasOwn(input, 'locator');
    const fields = action === 'screenshot' ? ['action', 'value'] : ['action'];
    if (scoped) fields.push('locator');
    object(input, action === 'screenshot' ? 'Screenshot' : 'Accessibility scan', fields);
    const step = { action };
    if (action === 'screenshot') {
      const name = dataText(input.value, 'Snapshot name', 100);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\.png$/.test(name) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name))
        throw new Error('Use a .png filename starting with a letter or digit. Only letters, digits, underscores and hyphens are allowed before .png.');
      step.value = name;
    }
    if (!scoped) return step;
    const locator = validateLocator(input.locator);
    checkSecret('Scan target', locator.name);
    if (sensitiveWorkflowValue(locator.name)) throw new Error('Use a synthetic scan target without secrets.');
    return { ...step, locator };
  }
  if (action === 'url') {
    object(input, 'Page URL check', recorded ? ['action', 'path', 'provenance'] : ['action', 'path']);
    validatePath(input.path);
    const step = { action, path: input.path };
    if (recorded) step.provenance = validateProvenance(input.provenance);
    return step;
  }
  if (isRequestCheck(action)) {
    const fields = ['action', 'method', 'path'];
    if (action === 'request') fields.push('status');
    object(input, 'Request check', fields);
    const { method, path, status } = input;
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method))
      throw new Error('Choose a supported HTTP method.');
    validatePath(path);
    if (action === 'noRequest') return { action, method, path };
    if (!Number.isInteger(status) || status < 100 || status > 599)
      throw new Error('Enter an HTTP status from 100 to 599.');
    return { action, method, path, status };
  }
  const needsValue = operations[action].value;
  const fields = needsValue ? ['action', 'locator', 'value'] : ['action', 'locator'];
  if (recorded) fields.push('provenance');
  const marked = Object.hasOwn(input, 'parameter') && needsValue &&
    (action === 'fill' || action === 'selectOption' || operations[action].assertion);
  if (marked) fields.push('parameter');
  object(input, 'Step', fields);
  const step = { action, locator: validateLocator(input.locator, allowRedacted) };
  if (recorded) step.provenance = validateProvenance(input.provenance);
  if (!needsValue) return step;

  const value = string(input.value, 'Value', { allowRedacted, empty: ['fill', 'value', 'notValue'].includes(action) });
  if (marked) {
    step.parameter = dataText(input.parameter, 'Parameter name', 64).trim();
    if (isFieldValueAction(action) && sensitive(step.locator.name, ''))
      throw new Error('Choose a non-sensitive field for synthetic data.');
    dataText(value, 'Default value', 512, true);
  }
  if (action === 'press' && !supportedKey(value)) {
    throw new Error(`Choose a supported key or a shortcut such as ControlOrMeta+a.`);
  }
  if (action === 'setInputFiles' && !/^(?:[0-9]|[1-7][0-9]|80)$/.test(value))
    throw new Error('Enter a synthetic file count from 0 to 80.');
  if (operations[action].method === 'toHaveCount') {
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error('Count must be a nonnegative safe integer written as decimal digits.');
    }
    step.value = String(Number(value));
  } else {
    step.value = value;
  }
  return step;
}

export function isAssertion(step) {
  return Boolean(operations[step.action].assertion);
}

export function expectedOutcome(plan) {
  return plan.steps.filter(isAssertion);
}

function dataText(input, label, max, empty = false) {
  const value = string(input, label, { max, empty });
  checkSecret(label, value);
  if (sensitiveWorkflowValue(value))
    throw new Error(label + ' contains sensitive data. Use synthetic data.');
  return value;
}

// Steps have already passed validateStep. Bind by name so reordering keeps each column intact.
export function validateRows(steps, rows) {
  const parameters = steps.filter(step => step.parameter);
  const names = parameters.map(step => step.parameter);
  if (new Set(names.map(name => name.toLowerCase())).size !== names.length)
    throw new Error('Use a unique name for each parameter.');
  if (!Array.isArray(rows) || rows.length > 100 || (rows.length && !names.length))
    throw new Error('Use up to 100 rows with at least one parameter.');
  const seen = new Set();
  const result = [];
  for (let i = 0; i < rows.length; i++) {
    try {
      const row = ownValue(rows, i);
      object(row, 'Row', ['name', 'values']);
      const name = dataText(row.name, 'Row name', 80).trim();
      if (seen.has(name.toLowerCase())) throw new Error('Use a unique row name.');
      seen.add(name.toLowerCase());
      object(row.values, 'Row values', names);
      const values = Object.fromEntries(parameters.map(step => {
        const value = validateStep({ ...step, value: row.values[step.parameter] }).value;
        return [step.parameter, value];
      }));
      result.push({ name, values });
    } catch (error) {
      throw new Error(`Row ${i + 1}: ${error.message}`);
    }
  }
  return result;
}

export function validatePlan(input, { allowRedacted = false } = {}) {
  const hasRows = Object.hasOwn(input ?? {}, 'rows');
  const hasLoginState = Object.hasOwn(input ?? {}, 'loginStatePath');
  const fields = ['title', 'url', 'steps'];
  if (hasRows) fields.push('rows');
  if (hasLoginState) fields.push('loginStatePath');
  object(input, 'Plan', fields);
  if (hasLoginState) {
    const path = string(input.loginStatePath, 'Login state path', { max: 160 });
    const name = /^playwright\/\.auth\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)$/.exec(path)?.[1];
    if (!name || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) || hasCredential(name))
      throw new Error('Use a filename like playwright/.auth/reviewer.json with only letters, numbers, dots, underscores or hyphens.');
    if (/\d{3}-\d{2}-\d{4}|(?:\d[.-]?){12}\d/.test(name))
      throw new Error('Login state filename may contain personal data. Use a synthetic name.');
    checkSecret('Login state filename', name);
  }
  const title = string(input.title, 'Title', { allowRedacted, max: 160 }).trim();
  const url = validateUrl(input.url);
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 80) {
    throw new Error('A plan needs 1 to 80 steps.');
  }
  const steps = [];
  const snapshots = new Set();
  for (let i = 0; i < input.steps.length; i++) {
    try {
      const step = validateStep(ownValue(input.steps, i), { allowRedacted });
      if (step.action === 'screenshot') {
        const name = step.value.toLowerCase();
        if (snapshots.has(name)) throw new Error('Use a unique snapshot name. Names ignore letter case.');
        snapshots.add(name);
      }
      steps.push(step);
    } catch (error) {
      throw new Error(`Step ${i + 1}: ${error.message}`);
    }
  }
  if (!isAssertion(steps.at(-1))) {
    throw new Error('End the plan with an assertion that checks the expected outcome.');
  }
  const rows = validateRows(steps, hasRows ? input.rows : []);
  const plan = { title, url, steps };
  if (rows.length) plan.rows = rows;
  if (hasLoginState) plan.loginStatePath = input.loginStatePath;
  return plan;
}

// Keep user text inside quoted TypeScript literals, even when it contains line separators.
function quote(value) {
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

function compileLocator({ by, role, name, container }) {
  const root = container
    ? `page.getByRole(${quote(container.role)}).filter({ hasText: ${quote(container.hasText)} })`
    : 'page';
  switch (by) {
    case 'role':
      return name === ''
        ? `${root}.getByRole(${quote(role)})`
        : `${root}.getByRole(${quote(role)}, { name: ${quote(name)}, exact: true })`;
    case 'label':
      return `${root}.getByLabel(${quote(name)}, { exact: true })`;
    case 'text':
      return `${root}.getByText(${quote(name)}, { exact: true })`;
    case 'testId':
      return `${root}.getByTestId(${quote(name)})`;
  }
}

function stepArguments(action, value) {
  const operation = operations[action];
  if (operation.options) return [operation.options];
  // A string passed directly to setInputFiles would read a local path.
  if (action === 'setInputFiles') {
    return [Array.from({ length: Number(value) }, (_, index) => ({
      name: `sample-${index + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.from('Synthetic test data'),
    }))];
  }
  return operation.value ? [operation.method === 'toHaveCount' ? Number(value) : value] : [];
}

function compileStep({ action, locator, value, path }, baselines) {
  if (action === 'url') return `  await expect(page).toHaveURL(url => url.pathname === ${quote(path)});`;
  if (action === 'accessibility' && !locator)
    return '  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);';
  const operation = operations[action];
  const position = locator?.position;
  const suffix = position === undefined ? '' : position === 'first' ? '.first()' : `.nth(${position})`;
  const target = locator ? compileLocator(locator) + suffix : 'page';
  if (action === 'screenshot' && baselines)
    return `  await compareScreenshot(${target}, ${quote(baselines[value] ?? '')}, body => test.info().attach('candidate', { body, contentType: 'image/png' }));`;
  // Axe accepts CSS scopes. Mark the strict Playwright match without using page text as CSS.
  if (action === 'accessibility') return `  {
    const target = await ${target}.elementHandle();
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
  const receiver = operation.assertion ? `expect(${target})` : target;
  const args = stepArguments(action, value);
  const argument = action === 'setInputFiles'
    ? '[' + args[0].map(({ name, mimeType, buffer }) =>
        `{ name: ${quote(name)}, mimeType: ${quote(mimeType)}, buffer: Buffer.from(${quote(buffer.toString())}) }`
      ).join(', ') + ']'
    : args.map(quote).join(', ');
  return `  await ${receiver}${operation.negate ? '.not' : ''}.${operation.method}(${argument});`;
}

function isRequestCheck(action) {
  return action === 'request' || action === 'noRequest';
}

// Arm each consecutive group before its trigger, including initial navigation.
export function* requestChecks(steps, start) {
  for (let i = start; isRequestCheck(steps[i]?.action); i++) yield i;
}

export function resolveRowSteps(steps, values) {
  return steps.map(step => step.parameter ? { ...step, value: values[step.parameter] } : step);
}

export function compilePlan(input, options) {
  const { title, url, steps, rows, loginStatePath } = validatePlan(input, options);
  const observe = options?.observeDemo && url === '/demo';
  const imports = [
    ...(observe && options.baselines ? ["import { compareScreenshot } from './screenshot';"] : []),
    ...(steps.some(step => step.action === 'accessibility') ? ["import AxeBuilder from '@axe-core/playwright';"] : []),
    ...(observe ? ["import { demoObserver } from './demo-changes';"] : []),
    steps.some(step => step.action === 'noRequest')
      ? "import { test, expect, type Request } from '@playwright/test';"
      : "import { test, expect } from '@playwright/test';",
    '',
  ];
  if (loginStatePath && !options?.studioRun)
    imports.push(`test.use({ storageState: ${quote(loginStatePath)} });`, '');
  if (!rows || options?.originalValues) {
    return [...imports, ...compileTest(title, url, steps, observe, observe && options.baselines), ''].join('\n');
  }
  const tests = rows.map(({ name, values }, index) => {
    // Named baselines share a directory across all tests in this spec.
    const resolved = resolveRowSteps(steps, values).map(step => step.action === 'screenshot'
      ? { ...step, value: `row-${index + 1}-${step.value}` }
      : step);
    return compileTest(name, url, resolved, observe).map(line => '  ' + line).join('\n');
  });
  return [...imports, `test.describe(${quote(title)}, () => {`, tests.join('\n\n'), '});', ''].join('\n');
}

function compileTest(title, url, steps, observe, baselines) {
  const lines = [];
  if (observe) lines.push('  const capture = demoObserver(page, test.info());');
  function emitStep(index, statement, ...cleanup) {
    if (!observe) return lines.push(statement, ...cleanup);
    if (index === -1) return lines.push(statement, ...cleanup, '  await capture(0);');
    // Preserve evidence from a failing step without swallowing its Playwright error.
    lines.push(`  test.info().annotations.push({ type: 'demo-step-start', description: '${index + 1}' });`,
      '  try {', '  ' + statement, ...cleanup.map(line => '  ' + line),
      '  } finally {', `    await capture(${index + 1});`, '  }');
  }
  const relative = url === '/demo' && steps.some(step => isRequestCheck(step.action));
  const origin = relative ? 'new URL(baseURL!).origin' : quote(URL.parse(url)?.origin ?? '');
  for (let i = -1; i < steps.length; i++) {
    if (isRequestCheck(steps[i]?.action)) {
      emitStep(i, steps[i].action === 'noRequest'
        ? `  expect(sent${i + 1}).toBe(false);`
        : `  expect(await status${i + 1}).toBe(${steps[i].status});`);
      continue;
    }
    const cleanup = [];
    for (const index of requestChecks(steps, i + 1)) {
      const { action, method, path } = steps[index];
      const match = `request.method() === ${quote(method)} && url.origin === ${origin} && url.pathname === ${quote(path)}`;
      if (action === 'noRequest') {
        const n = index + 1;
        lines.push(
          `  let sent${n} = false;`,
          `  const observe${n} = (request: Request) => {`,
          '    const url = new URL(request.url());',
          `    if (${match}) sent${n} = true;`,
          '  };',
          `  page.on('request', observe${n});`,
        );
        cleanup.push(`  page.off('request', observe${n});`);
        continue;
      }
      lines.push(
        `  const status${index + 1} = page.waitForRequest(request => {`,
        '    const url = new URL(request.url());',
        `    return ${match};`,
        `  }, { timeout: ${requestTimeout} })`,
        '    .then(async request => (await request.response())?.status())',
        '    .catch(() => null);',
      );
    }
    // A trigger can resolve before its request events arrive. A locator round
    // trip also retries if navigation replaces the execution context.
    if (cleanup.length) cleanup.unshift("  await page.locator(':root').waitFor({ state: 'attached' });");
    emitStep(i, i === -1 ? `  await page.goto(${quote(url)});` : compileStep(steps[i], baselines), ...cleanup);
  }
  return [
    `test(${quote(title)}, async ({ page${relative ? ', baseURL' : ''} }) => {`,
    ...lines,
    '});',
  ];
}

export class AccessibilityFailure extends Error {
  constructor(violations) {
    super('Accessibility violations: ' + violations.map(v => v.rule).join(', '));
    this.violations = violations;
  }
}

async function checkAccessibility(builder) {
  const { violations } = await builder.analyze();
  if (!violations.length) return;
  // Keep page markup, selectors and diagnostic text out of local reports.
  throw new AccessibilityFailure(violations.map(({ id, impact, nodes }) => ({
    rule: id,
    impact: impact ?? 'unknown',
    count: nodes.length,
  })));
}

// Execute only the same validated operations used by the TypeScript compiler.
export async function performStep(page, expect, input) {
  const { action, locator, value, path } = validateStep(input, { allowRedacted: true });
  if (action === 'url') return expect(page).toHaveURL(url => url.pathname === path);
  if (action === 'accessibility') {
    const { default: AxeBuilder } = await import('@axe-core/playwright');
    const builder = new AxeBuilder({ page });
    if (!locator) return checkAccessibility(builder);
    const target = await resolveLocator(page, locator).elementHandle();
    const marker = 'data-axe-' + crypto.randomUUID();
    try {
      await target.evaluate((el, attr) => el.setAttribute(attr, ''), marker);
      await checkAccessibility(builder.include('[' + marker + ']'));
    } finally {
      await target.evaluate((el, attr) => el.removeAttribute(attr), marker);
      await target.dispose();
    }
    return;
  }
  const target = locator ? resolveLocator(page, locator) : page;
  const operation = operations[action];
  const receiver = operation.assertion ? expect(target) : target;
  const args = stepArguments(action, value);
  await (operation.negate ? receiver.not : receiver)[operation.method](...args);
}

export function resolveLocator(page, locator) {
  const { by, role, name, container } = locator;
  const root = container ? page.getByRole(container.role).filter({ hasText: container.hasText }) : page;
  const base = by === 'role' ? root.getByRole(role, name ? { name, exact: true } : {})
    : by === 'testId' ? root.getByTestId(name)
    : by === 'label' ? root.getByLabel(name, { exact: true })
    : root.getByText(name, { exact: true });
  const { position } = locator;
  return position === undefined ? base : position === 'first' ? base.first() : base.nth(position);
}

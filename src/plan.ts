import type { Page, Locator, expect as playwrightExpect } from '@playwright/test';
import type AxeBuilder from '@axe-core/playwright';
import { configuredSecrets, sensitiveWorkflowValue, checkSecret, hasCredential, isFieldValueAction, sensitive, sensitiveSegment } from './sensitive.js';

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
] as const);

type Role = typeof roles[number];
type Container = { role: Role; hasText: string };
export type PlanLocator = {
  name: string;
  container?: Container;
  position?: 'first' | number;
} & ({ by: 'role'; role: Role } | { by: 'label' | 'text' | 'testId'; role?: never });

type Action = keyof typeof operations;
type Provenance = {
  sessionId: string;
  environment: string;
  action: Exclude<Action, 'request' | 'noRequest' | 'accessibility' | 'screenshot'>;
  target: Role | 'page' | 'label' | 'text' | 'testId';
  targetId: number;
};
type Located = { locator: PlanLocator; provenance?: Provenance };
type Parameterized = { value: string; parameter?: string };
const httpMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
type RequestCheck = { method: typeof httpMethods[number]; path: string } & (
  | { action: 'request'; status: number }
  | { action: 'noRequest' }
);
type Interaction = Located & (
  | { action: 'click' | 'rightClick' | 'shiftClick' | 'dblclick' | 'hover' | 'check' | 'uncheck' }
  | { action: 'press' | 'setInputFiles'; value: string }
  | ({ action: 'fill' | 'selectOption' } & Parameterized)
);
export type Assertion =
  | RequestCheck
  | { action: 'url'; path: string; provenance?: Provenance }
  | { action: 'accessibility'; locator?: PlanLocator }
  | { action: 'screenshot'; value: string; locator?: PlanLocator }
  | (Located & { action: 'visible' | 'hidden' | 'checked' | 'unchecked' | 'empty' })
  | (Located & Parameterized & { action: 'text' | 'value' | 'count' | 'notText' | 'notValue' | 'notCount' });

type Row = { name: string; values: Record<string, string> };
// Allow shared consumers to read absent fields while keeping them invalid on that action.
type StepFields = 'locator' | 'value' | 'parameter' | 'path' | 'method' | 'provenance' | 'status';
type WithAbsentFields<T> = T extends unknown ? T & Partial<Record<Exclude<StepFields, keyof T>, never>> : never;
export type Step = WithAbsentFields<Interaction | Assertion>;

export interface Plan {
  title: string;
  url: string;
  steps: Step[];
  rows?: Row[];
  loginStatePath?: string;
}
type Baselines = Record<string, string>;
export interface CompileOptions {
  allowRedacted?: boolean;
  observeDemo?: boolean;
  studioRun?: boolean;
  originalValues?: boolean;
  baselines?: Baselines;
}

interface Operation {
  method?: string;
  options?: { button: string } | { modifiers: string[] };
  value?: boolean;
  assertion?: boolean;
  negate?: boolean;
}

export const requestTimeout = 4000;
const keys = ['Enter', 'Escape', 'Tab', 'Space', 'ArrowDown', 'ArrowUp'];
const modifiers = ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'];

export function supportedKey(value: string) {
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
function hasField(input: unknown, key: string) {
  return Object.hasOwn((input ?? {}) as object, key);
}

function ownValue(input: unknown, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(input ?? {}, key)?.value;
}

function object(input: unknown, label: string, fields: string[]): asserts input is Record<string, unknown> {
  if (
    !input ||
    typeof input !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(input))
  ) {
    throw new Error(`${label} must be a JSON object.`);
  }
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !fields.includes(key) || !Object.hasOwn(descriptor, 'value')) {
      throw new Error(`${label} has an unsupported field. Allowed fields: ${fields.join(', ')}.`);
    }
  }
  for (const field of fields) {
    if (!Object.hasOwn(input, field)) throw new Error(`${label} requires ${field}.`);
  }
}

function string(input: unknown, label: string, { empty = false, max = 512, allowRedacted = false } = {}) {
  if (typeof input !== 'string' || (!empty && !input.trim())) {
    throw new Error(`${label} must be a ${empty ? 'string' : 'nonblank string'}.`);
  }
  if (input.length > max) throw new Error(`${label} exceeds ${max} characters.`);
  if (input.includes('\0') || !input.isWellFormed()) throw new Error(`${label} contains invalid text.`);
  if (configuredSecrets().some(key => input.includes(key)))
    throw new Error(`${label} contains a configured secret.`);
  if (!allowRedacted && /\[REDACTED\]/i.test(input)) {
    throw new Error(`${label} contains a redacted value. Replace it with synthetic test data.`);
  }
  return input;
}

export function validateUrl(input: unknown) {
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

function includes<T>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value);
}

function isAction(value: unknown): value is Action {
  return typeof value === 'string' && Object.hasOwn(operations, value);
}

export function validateContainer(input: unknown): Container {
  object(input, 'Container', ['role', 'hasText']);
  const { role } = input;
  if (!includes(roles, role)) throw new Error('Choose a supported container role.');
  const hasText = string(input.hasText, 'Container text');
  if (sensitive('', hasText.trim()) || hasCredential(hasText))
    throw new Error('Use synthetic container text without secrets.');
  return { role, hasText };
}

export function validateLocator(input: unknown, allowRedacted = false): PlanLocator {
  const byRole = ownValue(input, 'by') === 'role';
  const fields = byRole ? ['by', 'role', 'name'] : ['by', 'name'];
  const scoped = hasField(input, 'container');
  if (scoped) fields.push('container');
  const positioned = hasField(input, 'position');
  if (positioned) fields.push('position');
  object(input, 'Locator', fields);
  const { by, name } = input;
  string(name, 'Locator name', { allowRedacted, empty: byRole && name === '' });
  const locator: Record<string, unknown> = byRole ? { by, role: input.role, name } : { by, name };
  if (scoped) locator.container = validateContainer(input.container);
  if (positioned) {
    const position = input.position;
    if (position !== 'first' && !(Number.isSafeInteger(position) && typeof position === 'number' && position >= 0))
      throw new Error('Locator position must be first or a nonnegative safe integer.');
    locator.position = position;
  }
  if (byRole) {
    if (!includes(roles, input.role)) throw new Error('Choose a supported accessibility role.');
  } else if (!includes(['label', 'text', 'testId'], by)) {
    throw new Error('Locate by role, label, text or testId.');
  }
  return locator as PlanLocator;
}

export function recordingEnvironment(start: string) {
  if (start === '/demo') return start;
  const url = URL.parse(start);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return 'unknown';
  if (configuredSecrets().some(key => url.origin.includes(key.toLowerCase())) ||
      url.hostname.split('.').some(part => sensitive(part, part)) ||
      /sk-[\w-]{12}|gh[pousr]_|github_pat_|eyj[\w-]+\.[\w-]+\./i.test(url.hostname))
    return 'unknown';
  return url.origin;
}

function validateProvenance(input: unknown): Provenance {
  object(input, 'Recording provenance', ['sessionId', 'environment', 'action', 'target', 'targetId']);
  const { sessionId, environment, action, target, targetId } = input;
  if (typeof sessionId !== 'string' ||
      !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(sessionId) ||
      typeof environment !== 'string' || environment.length > 512 ||
      environment !== recordingEnvironment(environment) ||
      !isAction(action) || isRequestCheck(action) || action === 'accessibility' || action === 'screenshot' ||
      (action === 'url' ? target !== 'page' : !includes([...roles, 'label', 'text', 'testId'] as const, target)) ||
      typeof targetId !== 'number' || !Number.isInteger(targetId) || targetId < 1 || targetId > 80)
    throw new Error('Invalid recording provenance.');
  return { sessionId, environment, action, target: target as Provenance['target'], targetId };
}

function validatePath(path: unknown): asserts path is string {
  const value = string(path, 'Path');
  if (!/^\/(?!\/)[a-zA-Z0-9._~/-]*$/.test(value) ||
      value.split('/').some(part => part === '.' || part === '..' || sensitiveSegment(part)))
    throw new Error('Use a plain path without credentials, sensitive segments, escapes, query or fragment.');
}

export function validateStep(input: unknown, { allowRedacted = false } = {}): Step {
  const action = ownValue(input, 'action');
  if (!isAction(action)) {
    throw new Error('Choose a supported action or assertion.');
  }
  const recorded = hasField(input, 'provenance');
  if (action === 'accessibility' || action === 'screenshot') {
    const scoped = hasField(input, 'locator');
    const fields = action === 'screenshot' ? ['action', 'value'] : ['action'];
    if (scoped) fields.push('locator');
    object(input, action === 'screenshot' ? 'Screenshot' : 'Accessibility scan', fields);
    let step: Step;
    if (action === 'screenshot') {
      const name = dataText(input.value, 'Snapshot name', 100);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\.png$/.test(name) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name))
        throw new Error('Use a .png filename starting with a letter or digit. Only letters, digits, underscores and hyphens are allowed before .png.');
      step = { action, value: name };
    } else {
      step = { action };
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
    const step: Step = { action, path: input.path };
    if (recorded) step.provenance = validateProvenance(input.provenance);
    return step;
  }
  if (isRequestCheck(action)) {
    const fields = ['action', 'method', 'path'];
    if (action === 'request') fields.push('status');
    object(input, 'Request check', fields);
    const { method, path, status } = input;
    if (!includes(httpMethods, method))
      throw new Error('Choose a supported HTTP method.');
    validatePath(path);
    if (action === 'noRequest') return { action, method, path };
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)
      throw new Error('Enter an HTTP status from 100 to 599.');
    return { action, method, path, status };
  }
  const operation: Operation = operations[action];
  const needsValue = operation.value;
  const fields = needsValue ? ['action', 'locator', 'value'] : ['action', 'locator'];
  if (recorded) fields.push('provenance');
  const marked = hasField(input, 'parameter') && needsValue &&
    (action === 'fill' || action === 'selectOption' || operation.assertion);
  if (marked) fields.push('parameter');
  object(input, 'Step', fields);
  const step: Located & { action: typeof action; value?: string; parameter?: string } = { action, locator: validateLocator(input.locator, allowRedacted) };
  if (recorded) step.provenance = validateProvenance(input.provenance);
  if (!needsValue) return step as Step;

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
  if (operation.method === 'toHaveCount') {
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error('Count must be a nonnegative safe integer written as decimal digits.');
    }
    step.value = String(Number(value));
  } else {
    step.value = value;
  }
  return step as Step;
}

export function isAssertion(step: Step): step is Step & Assertion {
  return Boolean((operations[step.action] as Operation).assertion);
}

export function expectedOutcome(plan: Pick<Plan, 'steps'>) {
  return plan.steps.filter(isAssertion);
}

function dataText(input: unknown, label: string, max: number, empty = false) {
  const value = string(input, label, { max, empty });
  checkSecret(label, value);
  if (sensitiveWorkflowValue(value))
    throw new Error(label + ' contains sensitive data. Use synthetic data.');
  return value;
}

// Steps have already passed validateStep. Bind by name so reordering keeps each column intact.
export function validateRows(steps: Step[], rows: unknown): Row[] {
  const parameters = steps.filter(hasParameter);
  const names = parameters.map(step => step.parameter);
  if (new Set(names.map(name => name.toLowerCase())).size !== names.length)
    throw new Error('Use a unique name for each parameter.');
  if (!Array.isArray(rows) || rows.length > 100 || (rows.length && !names.length))
    throw new Error('Use up to 100 rows with at least one parameter.');
  const seen = new Set();
  const result: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    try {
      const row = ownValue(rows, i);
      object(row, 'Row', ['name', 'values']);
      const name = dataText(row.name, 'Row name', 80).trim();
      if (seen.has(name.toLowerCase())) throw new Error('Use a unique row name.');
      seen.add(name.toLowerCase());
      const cells = row.values;
      object(cells, 'Row values', names);
      const values = Object.fromEntries(parameters.map(step => {
        const value = validateStep({ ...step, value: cells[step.parameter] }).value;
        return [step.parameter, value];
      }));
      result.push({ name, values });
    } catch (error) {
      throw new Error(`Row ${i + 1}: ${error.message}`);
    }
  }
  return result;
}

export function validatePlan(input: unknown, { allowRedacted = false } = {}): Plan {
  const hasRows = hasField(input, 'rows');
  const hasLoginState = hasField(input, 'loginStatePath');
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
  const steps: Step[] = [];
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
  const plan: Plan = { title, url, steps };
  if (rows.length) plan.rows = rows;
  if (hasLoginState) plan.loginStatePath = input.loginStatePath as string;
  return plan;
}

// Keep user text inside quoted TypeScript literals, even when it contains line separators.
function quote(value: unknown) {
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

function compileLocator({ by, role, name, container }: PlanLocator) {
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

function stepArguments(action: Action, value?: string) {
  const operation: Operation = operations[action];
  if (operation.options) return [operation.options];
  // A string passed directly to setInputFiles would read a local path.
  if (action === 'setInputFiles') {
    return [Array.from({ length: Number(value) }, (_, index) => ({
      name: `sample-${index + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.from('Synthetic test data'),
    }))];
  }
  return operation.value ? [operation.method === 'toHaveCount' ? Number(value) : value] : [];
}

function compileStep({ action, locator, value, path }: Step, baselines?: Baselines) {
  if (action === 'url') return `  await expect(page).toHaveURL(url => url.pathname === ${quote(path)});`;
  if (action === 'accessibility' && !locator)
    return '  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);';
  const operation: Operation = operations[action];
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
    ? '[' + (args[0] as Array<{ name: string; mimeType: string; buffer: Buffer }>).map(({ name, mimeType, buffer }) =>
        `{ name: ${quote(name)}, mimeType: ${quote(mimeType)}, buffer: Buffer.from(${quote(buffer.toString())}) }`
      ).join(', ') + ']'
    : args.map(quote).join(', ');
  return `  await ${receiver}${operation.negate ? '.not' : ''}.${operation.method}(${argument});`;
}

function isRequestCheck(action: string): action is RequestCheck['action'] {
  return action === 'request' || action === 'noRequest';
}

// Arm each consecutive group before its trigger, including initial navigation.
export function* requestChecks(steps: Step[], start: number) {
  for (let i = start; isRequestCheck(steps[i]?.action); i++) yield i;
}

function hasParameter(step: Step): step is WithAbsentFields<Extract<Interaction | Assertion, Parameterized>> & { parameter: string } {
  return Boolean(step.parameter);
}

export function resolveRowSteps(steps: Step[], values: Row['values']): Step[] {
  return steps.map(step => hasParameter(step) ? { ...step, value: values[step.parameter] } : step);
}

// A chunk is one array entry of output. It can span several physical lines.
interface Chunk {
  text: string;
  step?: number;
}

function chunks(texts: string[], step?: number): Chunk[] {
  return texts.map(text => ({ text, step }));
}

function joinChunks(source: Chunk[], stepCount: number) {
  const stepLines: number[][] = Array.from({ length: stepCount }, () => []);
  let line = 1;
  for (const { text, step } of source) {
    for (const _ of text.split('\n')) {
      if (step !== undefined) stepLines[step].push(line);
      line++;
    }
  }
  return { code: source.map(({ text }) => text).join('\n'), stepLines };
}

export function compilePlan(input: unknown, options?: CompileOptions): string {
  return compilePlanWithLines(input, options).code;
}

export function compilePlanWithLines(input: unknown, options?: CompileOptions): { code: string; stepLines: number[][] } {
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
    const body = compileTest(title, url, steps, observe, observe && options.baselines);
    return joinChunks([...chunks(imports), ...body, ...chunks([''])], steps.length);
  }
  const tests = rows.flatMap(({ name, values }, index) => {
    // Named baselines share a directory across all tests in this spec.
    const resolved = resolveRowSteps(steps, values).map(step => step.action === 'screenshot'
      ? { ...step, value: `row-${index + 1}-${step.value}` }
      : step);
    const body = compileTest(name, url, resolved, observe).map(({ text, step }) => ({ text: '  ' + text, step }));
    return index ? [...chunks(['']), ...body] : body;
  });
  return joinChunks([
    ...chunks([...imports, `test.describe(${quote(title)}, () => {`]), ...tests, ...chunks(['});', '']),
  ], steps.length);
}

function compileTest(title: string, url: string, steps: Step[], observe: boolean, baselines?: Baselines): Chunk[] {
  const lines: Chunk[] = [];
  function emit(texts: string[], step?: number) {
    lines.push(...chunks(texts, step));
  }
  if (observe) emit(['  const capture = demoObserver(page, test.info());']);
  function emitStep(index: number, statement: string, cleanup: Chunk[] = []) {
    const body = [...chunks([statement], index === -1 ? undefined : index), ...cleanup];
    if (!observe) return lines.push(...body);
    if (index === -1) return lines.push(...body, ...chunks(['  await capture(0);']));
    // Preserve evidence from a failing step without swallowing its Playwright error.
    emit([`  test.info().annotations.push({ type: 'demo-step-start', description: '${index + 1}' });`, '  try {']);
    lines.push(...body.map(({ text, step }) => ({ text: '  ' + text, step })));
    emit(['  } finally {', `    await capture(${index + 1});`, '  }']);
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
    const cleanup: Chunk[] = [];
    for (const index of requestChecks(steps, i + 1)) {
      const { action, method, path } = steps[index];
      const match = `request.method() === ${quote(method)} && url.origin === ${origin} && url.pathname === ${quote(path)}`;
      if (action === 'noRequest') {
        const n = index + 1;
        emit([
          `  let sent${n} = false;`,
          `  const observe${n} = (request: Request) => {`,
          '    const url = new URL(request.url());',
          `    if (${match}) sent${n} = true;`,
          '  };',
          `  page.on('request', observe${n});`,
        ], index);
        cleanup.push(...chunks([`  page.off('request', observe${n});`], index));
        continue;
      }
      emit([
        `  const status${index + 1} = page.waitForRequest(request => {`,
        '    const url = new URL(request.url());',
        `    return ${match};`,
        `  }, { timeout: ${requestTimeout} })`,
        '    .then(async request => (await request.response())?.status())',
        '    .catch(() => null);',
      ], index);
    }
    // A trigger can resolve before its request events arrive. A locator round
    // trip also retries if navigation replaces the execution context.
    if (cleanup.length) cleanup.unshift(...chunks(["  await page.locator(':root').waitFor({ state: 'attached' });"]));
    emitStep(i, i === -1 ? `  await page.goto(${quote(url)});` : compileStep(steps[i], baselines), cleanup);
  }
  return [
    ...chunks([`test(${quote(title)}, async ({ page${relative ? ', baseURL' : ''} }) => {`]),
    ...lines,
    ...chunks(['});']),
  ];
}

export class AccessibilityFailure extends Error {
  violations: Array<{ rule: string; impact: string; count: number }>;

  constructor(violations: AccessibilityFailure['violations']) {
    super('Accessibility violations: ' + violations.map(v => v.rule).join(', '));
    this.violations = violations;
  }
}

async function checkAccessibility(builder: AxeBuilder) {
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
export async function performStep(page: Page, expect: typeof playwrightExpect, input: unknown) {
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
  const operation: Operation = operations[action];
  const receiver = operation.assertion ? expect(target) : target;
  const args = stepArguments(action, value);
  // Only the fixed operation table supplies method names and negation.
  type Methods = Record<string, (...args: unknown[]) => Promise<void>>;
  const methods = receiver as unknown as Methods & { not: Methods };
  await (operation.negate ? methods.not : methods)[operation.method](...args);
}

export function resolveLocator(page: Page, locator: PlanLocator): Locator {
  const { by, role, name, container } = locator;
  const root = container ? page.getByRole(container.role).filter({ hasText: container.hasText }) : page;
  const base = by === 'role' ? root.getByRole(role, name ? { name, exact: true } : {})
    : by === 'testId' ? root.getByTestId(name)
    : by === 'label' ? root.getByLabel(name, { exact: true })
    : root.getByText(name, { exact: true });
  const { position } = locator;
  return position === undefined ? base : position === 'first' ? base.first() : base.nth(position);
}

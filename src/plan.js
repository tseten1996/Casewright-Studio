import { sensitive } from './sensitive.js';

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
  visible: { method: 'toBeVisible', assertion: true },
  text: { method: 'toHaveText', assertion: true, value: true },
  value: { method: 'toHaveValue', assertion: true, value: true },
  count: { method: 'toHaveCount', assertion: true, value: true },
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

export function validateLocator(input, allowRedacted = false) {
  const byRole = ownValue(input, 'by') === 'role';
  const fields = byRole ? ['by', 'role', 'name'] : ['by', 'name'];
  const positioned = Object.hasOwn(input ?? {}, 'position');
  if (positioned) fields.push('position');
  object(input, 'Locator', fields);
  const { by, name } = input;
  string(name, 'Locator name', { allowRedacted, empty: byRole && name === '' });
  const locator = byRole ? { by, role: input.role, name } : { by, name };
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
      typeof action !== 'string' || !Object.hasOwn(operations, action) ||
      ![...roles, 'label', 'text', 'testId'].includes(target) ||
      !Number.isInteger(targetId) || targetId < 1 || targetId > 80)
    throw new Error('Invalid recording provenance.');
  return { sessionId, environment, action, target, targetId };
}

export function validateStep(input, { allowRedacted = false } = {}) {
  const action = ownValue(input, 'action');
  if (typeof action !== 'string' || !Object.hasOwn(operations, action)) {
    throw new Error('Choose a supported action or assertion.');
  }
  const needsValue = operations[action].value;
  const fields = needsValue ? ['action', 'locator', 'value'] : ['action', 'locator'];
  const recorded = Object.hasOwn(input, 'provenance');
  if (recorded) fields.push('provenance');
  object(input, 'Step', fields);
  const step = { action, locator: validateLocator(input.locator, allowRedacted) };
  if (recorded) step.provenance = validateProvenance(input.provenance);
  if (!needsValue) return step;

  const value = string(input.value, 'Value', { allowRedacted, empty: action === 'fill' || action === 'value' });
  if (action === 'press' && !supportedKey(value)) {
    throw new Error(`Choose a supported key or a shortcut such as ControlOrMeta+a.`);
  }
  if (action === 'setInputFiles' && !/^(?:[0-9]|[1-7][0-9]|80)$/.test(value))
    throw new Error('Enter a synthetic file count from 0 to 80.');
  if (action === 'count') {
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error('Count must be a nonnegative safe integer written as decimal digits.');
    }
    step.value = String(Number(value));
  } else {
    step.value = value;
  }
  return step;
}

export function expectedOutcome(plan) {
  return plan.steps.filter(step => operations[step.action].assertion);
}

export function validatePlan(input, { allowRedacted = false } = {}) {
  object(input, 'Plan', ['title', 'url', 'steps']);
  const title = string(input.title, 'Title', { allowRedacted, max: 160 }).trim();
  const url = validateUrl(input.url);
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 80) {
    throw new Error('A plan needs 1 to 80 steps.');
  }
  const steps = [];
  for (let i = 0; i < input.steps.length; i++) {
    try {
      steps.push(validateStep(ownValue(input.steps, i), { allowRedacted }));
    } catch (error) {
      throw new Error(`Step ${i + 1}: ${error.message}`);
    }
  }
  if (!operations[steps.at(-1).action].assertion) {
    throw new Error('End the plan with an assertion that checks the expected outcome.');
  }
  return { title, url, steps };
}

// Keep user text inside quoted TypeScript literals, even when it contains line separators.
function quote(value) {
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

function compileLocator({ by, role, name }) {
  switch (by) {
    case 'role':
      return name === ''
        ? `page.getByRole(${quote(role)})`
        : `page.getByRole(${quote(role)}, { name: ${quote(name)}, exact: true })`;
    case 'label':
      return `page.getByLabel(${quote(name)}, { exact: true })`;
    case 'text':
      return `page.getByText(${quote(name)}, { exact: true })`;
    case 'testId':
      return `page.getByTestId(${quote(name)})`;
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
  return operation.value ? [action === 'count' ? Number(value) : value] : [];
}

function compileStep({ action, locator, value }) {
  const operation = operations[action];
  const { position } = locator;
  const suffix = position === undefined ? '' : position === 'first' ? '.first()' : `.nth(${position})`;
  const target = compileLocator(locator) + suffix;
  const receiver = operation.assertion ? `expect(${target})` : target;
  const args = stepArguments(action, value);
  const argument = action === 'setInputFiles'
    ? '[' + args[0].map(({ name, mimeType, buffer }) =>
        `{ name: ${quote(name)}, mimeType: ${quote(mimeType)}, buffer: Buffer.from(${quote(buffer.toString())}) }`
      ).join(', ') + ']'
    : args.map(quote).join(', ');
  return `  await ${receiver}${operation.negate ? '.not' : ''}.${operation.method}(${argument});`;
}

export function compilePlan(input, options) {
  const { title, url, steps } = validatePlan(input, options);
  return [
    "import { test, expect } from '@playwright/test';",
    '',
    `test(${quote(title)}, async ({ page }) => {`,
    `  await page.goto(${quote(url)});`,
    ...steps.map(compileStep),
    '});',
    '',
  ].join('\n');
}

// Execute only the same validated operations used by the TypeScript compiler.
export async function performStep(page, expect, input) {
  const { action, locator, value } = validateStep(input, { allowRedacted: true });
  const { by, role, name } = locator;
  const base = by === 'role' ? page.getByRole(role, name ? { name, exact: true } : {})
    : by === 'testId' ? page.getByTestId(name)
    : by === 'label' ? page.getByLabel(name, { exact: true })
    : page.getByText(name, { exact: true });
  const { position } = locator;
  const target = position === undefined ? base : position === 'first' ? base.first() : base.nth(position);
  const operation = operations[action];
  const receiver = operation.assertion ? expect(target) : target;
  const args = stepArguments(action, value);
  await (operation.negate ? receiver.not : receiver)[operation.method](...args);
}

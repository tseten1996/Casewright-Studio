// Recording input is data. Never import, transpile or run it.
import ts from 'typescript';
import { randomUUID } from 'node:crypto';
import { sensitive } from './sensitive.js';
import { roles, validateUrl, recordingEnvironment } from './plan.js';

const targets = new Map([
  ['getByRole', 'role'],
  ['getByLabel', 'label'],
  ['getByText', 'text'],
  ['getByTestId', 'testId'],
]);
const actions = new Map([
  ['click', 'click'],
  ['setInputFiles', 'setInputFiles'],
  ['fill', 'fill'],
  ['press', 'press'],
  ['check', 'check'],
  ['uncheck', 'uncheck'],
  ['selectOption', 'selectOption'],
]);
const assertions = new Map([
  ['toBeVisible', 'visible'],
  ['toHaveText', 'text'],
  ['toContainText', 'text'],
  ['toHaveValue', 'value'],
  ['toHaveCount', 'count'],
  ['toBeChecked', 'checked'],
  ['toBeEmpty', 'empty'],
  ['not.toBeChecked', 'unchecked'],
]);
const pressKeys = ['Enter', 'Escape', 'Tab', 'Space', 'ArrowDown', 'ArrowUp'];
const hasValue = new Set(['fill', 'press', 'selectOption', 'value', 'text', 'count']);
const isId = (node, name) => ts.isIdentifier(node) && node.text === name;
const isCall = (node) => ts.isCallExpression(node) && !node.questionDotToken && !node.typeArguments;

function fail(node, message) {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
  throw new Error(`Line ${line + 1}: ${message}`);
}

function literal(node, max = 512) {
  if (!ts.isStringLiteralLike(node)) fail(node, 'Use a string literal without expressions.');
  if (node.text.length > max) fail(node, `Use at most ${max} characters.`);
  if (!node.text.isWellFormed() || node.text.includes('\0')) fail(node, 'Invalid text in recording.');
  return node.text;
}

function unpack(node) {
  if (
    !isCall(node) ||
    !ts.isPropertyAccessExpression(node.expression) ||
    node.expression.questionDotToken ||
    !ts.isIdentifier(node.expression.name)
  ) {
    fail(node, 'Expected a direct Playwright method call.');
  }
  return {
    receiver: node.expression.expression,
    method: node.expression.name.text,
    args: node.arguments,
  };
}

function startUrl(node, warnings) {
  const input = literal(node);
  const base = input.split(/[?#]/, 1)[0];
  if (input !== base)
    warnings.add('Removed the URL query or fragment. Check that the starting page is still correct.');
  if (base === '/demo') return base;
  let path;
  try {
    validateUrl(base);
    // Inspect the original path so URL normalization cannot hide a segment.
    path = decodeURIComponent(base.replace(/^https?:\/\/[^/]+/i, ''));
  } catch {
    fail(node, 'Use /demo or an absolute HTTP(S) URL with no credentials.');
  }
  if (
    /(?:^|\/)(?:access[-_]?token|token|secret|api[-_]?key|password|reset[-_]?password|magic[-_]?link)(?:[=/:]|$)/i.test(
      path,
    ) ||
    path.split('/').some((segment) => sensitive('', segment))
  ) {
    fail(node, 'Remove credentials and sensitive data from the URL.');
  }
  return base;
}

function locatorFrom(node, warnings) {
  const { receiver, method, args } = unpack(node);
  const by = targets.get(method);
  if (!by || !isId(receiver, 'page') || !args.length || args.length > (by === 'testId' ? 1 : 2)) {
    fail(node, 'Use one direct page locator by role, label, text or test ID.');
  }
  const first = literal(args[0]);
  if (by === 'role' && !roles.includes(first)) fail(node, 'Unsupported role.');
  let name = by === 'role' ? '' : first;
  let exact = false;
  const options = args[1];
  const keys = new Set();
  if (options) {
    if (!ts.isObjectLiteralExpression(options)) fail(options, 'Expected literal locator options.');
    for (const prop of options.properties) {
      if (
        !ts.isPropertyAssignment(prop) ||
        (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))
      ) {
        fail(prop, 'Use explicit name or exact options.');
      }
      const key = prop.name.text;
      if (keys.has(key)) fail(prop, 'Duplicate locator option.');
      keys.add(key);
      if (key === 'name' && by === 'role') {
        name = literal(prop.initializer);
      } else if (
        key === 'exact' &&
        [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(prop.initializer.kind)
      ) {
        exact = prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
      } else fail(prop, 'Unsupported locator option.');
    }
  }
  if (!name.trim() && (by !== 'role' || keys.has('name'))) fail(node, 'A locator name cannot be blank.');
  if (name && by !== 'testId' && !exact) {
    warnings.add(
      'Named locators without exact matching were upgraded to exact matches. Verify the full names.',
    );
  }
  return by === 'role' ? { by, role: first, name } : { by, name };
}

function clickAction(options) {
  if (!ts.isObjectLiteralExpression(options) || options.properties.length !== 1)
    fail(options, 'Expected one literal click option.');
  const [prop] = options.properties;
  if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)))
    fail(prop, 'Use an explicit button or modifiers option.');
  const value = prop.initializer;
  if (prop.name.text === 'button' && literal(value) === 'right') return 'rightClick';
  if (prop.name.text === 'modifiers' && ts.isArrayLiteralExpression(value) &&
      value.elements.length === 1 && literal(value.elements[0]) === 'Shift') return 'shiftClick';
  fail(prop, 'Only right-click and Shift-click options are supported.');
}

function stepFrom(call, warnings) {
  let { receiver, method, args } = call;
  if (method === 'toBeChecked' && ts.isPropertyAccessExpression(receiver) &&
      !receiver.questionDotToken && isId(receiver.name, 'not')) {
    receiver = receiver.expression;
    method = 'not.toBeChecked';
  }
  const asserting = isCall(receiver) && isId(receiver.expression, 'expect');
  if (asserting && method === 'toMatchAriaSnapshot') {
    if (receiver.arguments.length !== 1 || args.length !== 1 || !ts.isStringLiteralLike(args[0]))
      fail(receiver, 'Expected a target and a literal ARIA snapshot.');
    // Validate the target but retain neither its text nor the snapshot.
    const target = receiver.arguments[0];
    if (!isId(target, 'page')) {
      const locator = unpack(target);
      if (isId(locator.receiver, 'page') && locator.method === 'locator' && locator.args.length === 1)
        literal(locator.args[0]);
      else locatorFrom(target, new Set());
    }
    const file = receiver.getSourceFile();
    const { line, character } = file.getLineAndCharacterOfPosition(receiver.getStart(file));
    warnings.add(`Line ${line + 1}, column ${character + 1}: toMatchAriaSnapshot needs review. The snapshot was omitted. Add an equivalent check before approval.`);
    return null;
  }
  const action = (asserting ? assertions : actions).get(method);
  if (!action || (asserting && receiver.arguments.length !== 1))
    fail(receiver, 'Unsupported action or assertion.');
  const locator = locatorFrom(asserting ? receiver.arguments[0] : receiver, warnings);
  if (action === 'click' && args.length === 1) return { action: clickAction(args[0]), locator };
  if (action === 'setInputFiles') {
    if (args.length !== 1) fail(receiver, 'Expected one filename or array of filenames.');
    const files = ts.isArrayLiteralExpression(args[0]) ? args[0].elements : args;
    if (files.length > 80) fail(args[0], 'Use at most 80 files per upload.');
    for (const file of files) {
      if (!literal(file).trim()) fail(file, 'Expected a nonblank filename.');
    }
    if (files.length) warnings.add('Uploads use synthetic text files. Original names and contents are omitted.');
    return { action, locator, value: String(files.length) };
  }
  if (args.length !== Number(hasValue.has(action))) fail(receiver, 'Unsupported arguments or options.');
  if (!args.length) return { action, locator };
  if (method === 'toContainText') {
    warnings.add('Converted a substring check to a full text check. Verify the complete expected text.');
  }
  const arg = args[0];
  if (action === 'count') {
    if (!ts.isNumericLiteral(arg) || !/^\d+$/.test(arg.text) || !Number.isSafeInteger(Number(arg.text))) {
      fail(arg, 'Use a nonnegative whole number for a count.');
    }
    return { action, locator, value: arg.text };
  }
  let value = literal(arg);
  if (action === 'press' && !pressKeys.includes(value)) fail(arg, 'Unsupported key.');
  if (!value.trim() && !['fill', 'value'].includes(action)) fail(arg, 'Expected a nonblank value.');
  if (['fill', 'value'].includes(action) && value && sensitive(locator.name, value)) {
    value = '[REDACTED]';
    warnings.add('Replace masked values with synthetic test data before approval.');
  }
  return { action, locator, value };
}

function testBody(call) {
  const [title, fn] = call.arguments;
  if (
    call.arguments.length !== 2 ||
    !ts.isArrowFunction(fn) ||
    !ts.isBlock(fn.body) ||
    fn.modifiers?.length !== 1 ||
    fn.modifiers[0].kind !== ts.SyntaxKind.AsyncKeyword ||
    fn.parameters.length !== 1 ||
    fn.typeParameters ||
    fn.type
  ) {
    fail(call, 'Use one test with an async ({ page }) => { ... } callback.');
  }
  const param = fn.parameters[0];
  if (
    !ts.isObjectBindingPattern(param.name) ||
    param.name.elements.length !== 1 ||
    param.dotDotDotToken ||
    param.initializer ||
    param.type ||
    param.questionToken ||
    param.modifiers
  ) {
    fail(param, 'Only the page fixture is supported.');
  }
  const fixture = param.name.elements[0];
  if (
    !isId(fixture.name, 'page') ||
    fixture.propertyName ||
    fixture.initializer ||
    fixture.dotDotDotToken
  ) {
    fail(fixture, 'Use the page fixture without aliases or defaults.');
  }
  return { title: literal(title, 160), statements: fn.body.statements };
}

function checkImport(node) {
  const clause = node.importClause;
  const named = clause?.namedBindings;
  if (
    !ts.isStringLiteral(node.moduleSpecifier) ||
    node.moduleSpecifier.text !== '@playwright/test' ||
    node.attributes ||
    clause?.isTypeOnly ||
    clause?.name ||
    !named ||
    !ts.isNamedImports(named) ||
    !named.elements.length ||
    named.elements.some(
      (e) => e.isTypeOnly || e.propertyName || !['test', 'expect'].includes(e.name.text),
    )
  ) {
    fail(node, 'Only named test and expect imports from @playwright/test are supported.');
  }
}

export function parseRecording(source, { sessionId = randomUUID(), start = '' } = {}) {
  if (typeof source !== 'string' || source.length > 200_000) {
    throw new Error('Line 1: Provide at most 200,000 characters of recording source.');
  }
  let file;
  try {
    file = ts.createSourceFile('capture.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  } catch {
    throw new Error('Line 1: Cannot parse the recording. Simplify nested expressions.');
  }
  if (file.parseDiagnostics.length) {
    const { line } = file.getLineAndCharacterOfPosition(file.parseDiagnostics[0].start ?? 0);
    throw new Error(`Line ${line + 1}: Invalid TypeScript syntax.`);
  }
  const body = [];
  let wrapped;
  for (const node of file.statements) {
    if (ts.isImportDeclaration(node) && !body.length && !wrapped) {
      checkImport(node);
    } else if (
      ts.isExpressionStatement(node) &&
      isCall(node.expression) &&
      isId(node.expression.expression, 'test')
    ) {
      if (wrapped || body.length) fail(node, 'Import one test at a time without extra statements.');
      wrapped = testBody(node.expression);
    } else {
      if (wrapped) fail(node, 'Unexpected statement after test.');
      body.push(node);
    }
  }
  const warnings = new Set();
  const steps = [];
  let stepCount = 0;
  let url = '';
  for (const node of wrapped?.statements ?? body) {
    if (!ts.isExpressionStatement(node) || !ts.isAwaitExpression(node.expression)) {
      fail(node, 'Expected an awaited action or assertion. Remove custom logic.');
    }
    const call = unpack(node.expression.expression);
    if (isId(call.receiver, 'page') && call.method === 'goto') {
      if (url || stepCount || call.args.length !== 1)
        fail(node, 'Use one initial page.goto with a literal URL.');
      url = startUrl(call.args[0], warnings);
    } else {
      if (++stepCount > 80) fail(node, 'Split recordings longer than 80 steps.');
      const step = stepFrom(call, warnings);
      if (step) steps.push(step);
    }
  }
  if (!stepCount && !url) throw new Error('Line 1: Provide a recorded action or assertion.');
  // Identify repeated targets within this session without retaining any locator text or values.
  const environment = recordingEnvironment(start || url);
  const targetsSeen = new Map();
  for (const step of steps) {
    const key = JSON.stringify(step.locator);
    if (!targetsSeen.has(key)) targetsSeen.set(key, targetsSeen.size + 1);
    step.provenance = {
      sessionId, environment, action: step.action,
      target: step.locator.role ?? step.locator.by, targetId: targetsSeen.get(key),
    };
  }
  return { title: wrapped?.title ?? '', url, steps, warnings: [...warnings] };
}

// Recording input is data. Never import, transpile or run it.
import ts from 'typescript';
import { randomUUID } from 'node:crypto';
import { importOpenApi } from './openapi-import.js';
import { sensitive } from './sensitive.js';
import { roles, supportedKey, validateContainer, validateStep, validateUrl, recordingEnvironment } from './plan.js';

const targets = new Map([
  ['getByRole', 'role'],
  ['getByLabel', 'label'],
  ['getByText', 'text'],
  ['getByTestId', 'testId'],
]);
const actions = new Map([
  ['click', 'click'],
  ['setInputFiles', 'setInputFiles'],
  ['dblclick', 'dblclick'],
  ['hover', 'hover'],
  ['fill', 'fill'],
  ['press', 'press'],
  ['check', 'check'],
  ['uncheck', 'uncheck'],
  ['selectOption', 'selectOption'],
]);
const assertions = new Map([
  ['toBeVisible', 'visible'],
  ['toBeHidden', 'hidden'],
  ['toHaveText', 'text'],
  ['toContainText', 'text'],
  ['toHaveValue', 'value'],
  ['toHaveCount', 'count'],
  ['toBeChecked', 'checked'],
  ['toBeEmpty', 'empty'],
  ['not.toHaveText', 'notText'],
  ['not.toHaveValue', 'notValue'],
  ['not.toHaveCount', 'notCount'],
  ['not.toBeChecked', 'unchecked'],
]);
const hasValue = new Set(['fill', 'press', 'selectOption', 'value', 'text', 'count', 'notText', 'notValue', 'notCount']);
const isId = (node: ts.Node, name: string) => ts.isIdentifier(node) && node.text === name;
const isCall = (node: ts.Node): node is ts.CallExpression => ts.isCallExpression(node) && !node.questionDotToken && !node.typeArguments;

class RecordingError extends Error {
  declare readonly line: number;

  constructor(line: number, message: string) {
    super(message);
    this.line = line;
  }
}

function fail(node: ts.Node, message: string): never {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
  throw new RecordingError(line + 1, message);
}

function literal(node: ts.Node, max = 512) {
  if (!ts.isStringLiteralLike(node)) fail(node, 'Use a string literal without expressions.');
  if (node.text.length > max) fail(node, `Use at most ${max} characters.`);
  if (!node.text.isWellFormed() || node.text.includes('\0')) fail(node, 'Invalid text in recording.');
  return node.text;
}

function unpack(node: ts.Node) {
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

function startUrl(node: ts.Node, warnings: Set<string>) {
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

function locatorFrom(node: ts.Node, warnings: Set<string>, reviewOnly = false) {
  const { receiver, method, args } = unpack(node);
  if (method === 'first' || method === 'nth') {
    let position: 'first' | number = 'first';
    if (method === 'first') {
      if (args.length) fail(node, 'Use first() without arguments.');
    } else {
      if (args.length !== 1 || !ts.isNumericLiteral(args[0]) ||
          !/^\d+$/.test(args[0].getText()) || !Number.isSafeInteger(Number(args[0].text)))
        fail(node, 'Use nth() with one nonnegative integer literal.');
      position = Number(args[0].text);
    }
    return { ...directLocator(receiver, warnings, reviewOnly), position };
  }
  return directLocator(node, warnings, reviewOnly);
}

function containerFrom(node: ts.Node) {
  const filter = unpack(node);
  const options = filter.args[0];
  if (filter.method !== 'filter' || filter.args.length !== 1 ||
      !ts.isObjectLiteralExpression(options) || options.properties.length !== 1)
    fail(node, 'Use one container with filter({ hasText: "..." }).');
  const [prop] = options.properties;
  if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) ||
      prop.name.text !== 'hasText') fail(prop, 'Use a literal hasText option.');
  const parent = unpack(filter.receiver);
  if (!isId(parent.receiver, 'page') || parent.method !== 'getByRole' || parent.args.length !== 1)
    fail(node, 'Use one page.getByRole container.');
  const role = literal(parent.args[0]);
  const hasText = literal(prop.initializer);
  try {
    return validateContainer({ role, hasText });
  } catch (error) {
    fail(node, error.message);
  }
}

function directLocator(node: ts.Node, warnings: Set<string>, reviewOnly: boolean) {
  const { receiver, method, args } = unpack(node);
  const by = targets.get(method);
  if (!by || !args.length || args.length > (by === 'testId' ? 1 : 2)) {
    fail(node, 'Use one locator by role, label, text or test ID.');
  }
  const first = literal(args[0]);
  if (by === 'role' && !(roles as readonly string[]).includes(first)) fail(node, 'Unsupported role.');
  let name = by === 'role' ? '' : first;
  let exact = false;
  const options = args[1];
  const keys = new Set<string>();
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
  const locator: { by: string, role?: string, name: string, container?: ReturnType<typeof containerFrom> } = by === 'role' ? { by, role: first, name } : { by, name };
  if (!reviewOnly && !isId(receiver, 'page')) locator.container = containerFrom(receiver);
  return locator;
}

function clickAction(options: ts.Expression) {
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

function reviewNote(node: ts.Node, kind: string, warnings: Set<string>) {
  const file = node.getSourceFile();
  const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
  warnings.add(`Line ${line + 1}, column ${character + 1}: ${kind} step needs review. This operation was omitted. Review it before approval.`);
}

function popupDeclaration(node: ts.VariableStatement, promises: Set<string>, popups: Set<string>) {
  const list = node.declarationList;
  const [decl] = list.declarations;
  if (node.modifiers || list.flags & ts.NodeFlags.Using || !(list.flags & ts.NodeFlags.Const) ||
      list.declarations.length !== 1 || !ts.isIdentifier(decl.name) || decl.type ||
      decl.exclamationToken || !decl.initializer) fail(node, 'Expected a recorder popup declaration.');
  const name = decl.name.text;
  if (['page', 'expect', 'test'].includes(name) || promises.has(name) || popups.has(name))
    fail(node, 'Use a distinct popup variable.');
  const init = decl.initializer;
  let call = init;
  while (isCall(call) && ts.isPropertyAccessExpression(call.expression)) {
    if (isId(call.expression.expression, 'page') && isId(call.expression.name, 'waitForRequest'))
      fail(node, 'Request checks are unsupported in recordings. Import the saved JSON plan instead.');
    call = call.expression.expression;
  }
  if (ts.isAwaitExpression(init) && ts.isIdentifier(init.expression)) {
    if (!promises.has(init.expression.text)) fail(node, 'Expected a recorded popup promise.');
    popups.add(name);
    return false; // The wait already has a review note.
  }
  const awaited = ts.isAwaitExpression(init);
  const { receiver, method, args } = unpack(awaited ? init.expression : init);
  if (!ts.isIdentifier(receiver) || (receiver.text !== 'page' && !popups.has(receiver.text)) ||
      method !== 'waitForEvent' || args.length !== 1 || literal(args[0]) !== 'popup')
    fail(node, 'Expected a popup event.');
  if (awaited) popups.add(name);
  else promises.add(name);
  return true;
}

// Only walk the receiver chain. Arguments must never establish a frame or popup scope.
function reviewScope(target: ts.Expression, popups: Set<string>) {
  if (isCall(target) && ['first', 'nth'].includes(unpack(target).method)) {
    target = unpack(target).receiver;
  }
  let root = isCall(target) ? unpack(target).receiver : target;
  let frame = false;
  while (isCall(root)) {
    const { receiver, method, args } = unpack(root);
    if (method === 'frameLocator' && args.length === 1) {
      literal(args[0]);
      root = receiver;
    } else if (method === 'contentFrame' && !args.length) {
      const locator = unpack(receiver);
      if (locator.method === 'locator' && locator.args.length === 1) literal(locator.args[0]);
      else locatorFrom(receiver, new Set(), true);
      root = locator.receiver;
    } else return null;
    frame = true;
  }
  if (ts.isIdentifier(root) && popups.has(root.text)) return 'Popup';
  return frame && isId(root, 'page') ? 'Frame' : null;
}

function stepFrom(call: ReturnType<typeof unpack>, warnings: Set<string>, popups: Set<string>) {
  let { receiver, method, args } = call;
  if (assertions.has('not.' + method) && ts.isPropertyAccessExpression(receiver) &&
      !receiver.questionDotToken && isId(receiver.name, 'not')) {
    receiver = receiver.expression;
    method = 'not.' + method;
  }
  const assertion = receiver;
  const asserting = isCall(assertion) && isId(assertion.expression, 'expect');
  if (asserting && assertion.arguments.length !== 1) fail(receiver, 'Expected one assertion target.');
  const target = asserting ? assertion.arguments[0] : receiver;
  if (asserting && method === 'toHaveURL' && isId(target, 'page')) {
    if (args.length !== 1) fail(receiver, 'Expected one literal page path.');
    const path = literal(args[0]);
    try {
      return validateStep({ action: 'url', path });
    } catch {
      fail(receiver, 'Use a plain page path without secrets, queries or fragments.');
    }
  }
  const scope = reviewScope(target, popups);
  if (scope) {
    // Validate the same literal arguments, but never return a scoped step to the compiler.
    reviewNote(receiver, scope, warnings);
    const discarded = new Set<string>();
    if (!asserting && ts.isIdentifier(target)) {
      if (method === 'close' && !args.length) return null;
      if (method === 'goto' && args.length === 1) {
        startUrl(args[0], discarded);
        return null;
      }
      fail(target, 'Unsupported popup operation.');
    }
    checkedStep(receiver, method, args, asserting, target, discarded, true);
    return null;
  }
  return checkedStep(receiver, method, args, asserting, target, warnings, false);
}

function checkedStep(
  receiver: ts.Expression, method: string, args: readonly ts.Expression[], asserting: boolean,
  target: ts.Expression, warnings: Set<string>, reviewOnly: boolean,
) {
  if (asserting && method === 'toMatchAriaSnapshot') {
    if (args.length !== 1 || !ts.isStringLiteralLike(args[0]))
      fail(receiver, 'Expected a target and a literal ARIA snapshot.');
    // Validate the target but retain neither its text nor the snapshot.
    if (reviewOnly && ts.isIdentifier(target)) return null;
    if (!isId(target, 'page')) {
      const locator = unpack(target);
      if ((reviewOnly || isId(locator.receiver, 'page')) && locator.method === 'locator' && locator.args.length === 1)
        literal(locator.args[0]);
      else locatorFrom(target, new Set(), reviewOnly);
    }
    const file = receiver.getSourceFile();
    const { line, character } = file.getLineAndCharacterOfPosition(receiver.getStart(file));
    warnings.add(`Line ${line + 1}, column ${character + 1}: toMatchAriaSnapshot needs review. The snapshot was omitted. Add an equivalent check before approval.`);
    return null;
  }
  const action = (asserting ? assertions : actions).get(method);
  if (!action)
    fail(receiver, 'Unsupported action or assertion.');
  const locator = reviewOnly && isCall(target) && unpack(target).method === 'locator' &&
    target.arguments.length === 1
    ? { name: literal(target.arguments[0]) }
    : locatorFrom(target, warnings, reviewOnly);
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
  if (action === 'count' || action === 'notCount') {
    if (!ts.isNumericLiteral(arg) || !/^\d+$/.test(arg.text) || !Number.isSafeInteger(Number(arg.text))) {
      fail(arg, 'Use a nonnegative whole number for a count.');
    }
    return { action, locator, value: arg.text };
  }
  let value = literal(arg);
  if (action === 'press' && !supportedKey(value)) fail(arg, 'Unsupported key.');
  const fieldValue = ['fill', 'value', 'notValue'].includes(action);
  if (!value.trim() && !fieldValue) fail(arg, 'Expected a nonblank value.');
  if (fieldValue && value && sensitive(locator.name, value)) {
    value = '[REDACTED]';
    warnings.add('Replace masked values with synthetic test data before approval.');
  }
  return { action, locator, value };
}

function testTitle(call: ts.CallExpression) {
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
  return literal(title, 160);
}

function checkImport(node: ts.ImportDeclaration) {
  if (ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === '@axe-core/playwright')
    fail(node, 'Accessibility scans are unsupported on import. Add the scan in the step editor.');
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

type RecordingOptions = { sessionId?: string, start?: string, insertion?: boolean };

export function parseRecording(
  source: string, { sessionId = randomUUID(), start = '', insertion = false }: RecordingOptions = {},
) {
  if (typeof source !== 'string' || source.length > 200_000) {
    throw new Error('Line 1: Provide at most 200,000 characters of recording source.');
  }
  let file: ts.SourceFile;
  try {
    file = ts.createSourceFile('capture.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  } catch {
    throw new Error('Line 1: Cannot parse the recording. Simplify nested expressions.');
  }
  const errors = new Map<number, string>();
  for (const diagnostic of (file as typeof file & {parseDiagnostics: readonly import('typescript').Diagnostic[]}).parseDiagnostics) {
    const { line } = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    errors.set(line + 1, 'Invalid TypeScript syntax.');
  }

  // Recover only at statement boundaries. Never expose source text or unexpected errors.
  function validateStatements(statements: readonly ts.Statement[], validate: (node: ts.Statement) => void) {
    for (const node of statements) {
      try {
        validate(node);
      } catch (error) {
        if (!(error instanceof RecordingError)) throw error;
        if (!errors.has(error.line)) errors.set(error.line, error.message);
      }
    }
  }

  function readActions(statements: readonly ts.Statement[]) {
    const warnings = new Set<string>();
    const steps = [];
    const promises = new Set<string>();
    const popups = new Set<string>();
    let stepCount = 0;
    let url = '';
    validateStatements(statements, (node) => {
      if (ts.isVariableStatement(node)) {
        if (popupDeclaration(node, promises, popups)) {
          if (++stepCount > 80) fail(node, 'Split recordings longer than 80 steps.');
          reviewNote(node, 'Popup', warnings);
        }
        if (insertion) fail(node, 'Popup declarations cannot be inserted.');
        return;
      }
      if (ts.isExpressionStatement(node) && isCall(node.expression)) {
        const target = node.expression.expression;
        if (ts.isPropertyAccessExpression(target) && isId(target.expression, 'test') && isId(target.name, 'describe'))
          fail(node, 'Unsupported test.describe suite. Import one test or reopen the saved plan JSON for data rows.');
      }
      if (!ts.isExpressionStatement(node) || !ts.isAwaitExpression(node.expression)) {
        fail(node, 'Expected an awaited action or assertion. Remove custom logic.');
      }
      const call = unpack(node.expression.expression);
      if (isId(call.receiver, 'page') && call.method === 'goto') {
        if (insertion) fail(node, 'Navigation cannot be inserted into a plan.');
        if (url || stepCount || call.args.length !== 1)
          fail(node, 'Use one initial page.goto with a literal URL.');
        url = startUrl(call.args[0], warnings);
      } else {
        if (++stepCount > 80) fail(node, 'Split recordings longer than 80 steps.');
        const step = stepFrom(call, warnings, popups);
        if (insertion && !step) fail(node, 'This operation cannot be inserted into a plan.');
        if (insertion && step.locator && (sensitive('', step.locator.name.trim()) || step.value === '[REDACTED]'))
          fail(node, 'Use synthetic data for recorded steps.');
        if (step) steps.push(step);
      }
    });
    return { steps, url, warnings, stepCount };
  }

  const body: ts.Statement[] = [];
  let wrapped: ReturnType<typeof readActions> & {title: string};
  validateStatements(file.statements, (node) => {
    if (ts.isImportDeclaration(node) && !body.length && !wrapped) {
      checkImport(node);
    } else if (
      ts.isExpressionStatement(node) &&
      isCall(node.expression) &&
      isId(node.expression.expression, 'test')
    ) {
      // Inspect recognizable test bodies even if the wrapper itself is rejected.
      const callback = node.expression.arguments[1];
      const actions = callback && ts.isArrowFunction(callback) && ts.isBlock(callback.body)
        ? readActions(callback.body.statements)
        : undefined;
      if (wrapped || body.length) fail(node, 'Import one test at a time without extra statements.');
      wrapped = { title: testTitle(node.expression), ...actions };
    } else {
      if (wrapped) fail(node, 'Unexpected statement after test.');
      body.push(node);
    }
  });
  const { steps, url, warnings, stepCount } = wrapped ?? readActions(body);
  if (errors.size) {
    const lines = [...errors.keys()].sort((a, b) => a - b);
    throw new Error(lines.map((line) => `Line ${line}: ${errors.get(line)}`).join('\n'));
  }
  if (!insertion && !stepCount && !url) throw new Error('Line 1: Provide a recorded action or assertion.');
  // Identify repeated targets within this session without retaining any locator text or values.
  const environment = recordingEnvironment(start || url);
  const targetsSeen = new Map<string, number>();
  for (const step of steps) {
    const key = JSON.stringify(step.locator ?? 'page');
    if (!targetsSeen.has(key)) targetsSeen.set(key, targetsSeen.size + 1);
    step.provenance = {
      sessionId, environment, action: step.action,
      target: step.locator?.role ?? step.locator?.by ?? 'page', targetId: targetsSeen.get(key),
    };
  }
  return { title: wrapped?.title ?? '', url, steps, warnings: [...warnings] };
}

// Decide by the first line of content, because a recorded value can quote a specification.
function isSpecification(source: string) {
  if (typeof source !== 'string') return false;
  const lines = source.replace(/^\uFEFF/, '').split('\n').map(line => line.replace(/^---\s/, ''));
  const first = lines.find(line => line.trim() && !/^(?:\s*#|---$|%)/.test(line)) ?? '';
  if (first.trimStart().startsWith('{')) return /["'{,\s](?:openapi|swagger)["']?\s*:/.test(source);
  // A document can be indented as a whole, so its keys share the indentation of the first one.
  const [indent] = /^ */.exec(first);
  const keys = lines.filter(line => line.startsWith(indent)).map(line => line.slice(indent.length));
  return /^["']?[\w-]+["']?\s*:/.test(first.trimStart()) && keys.some(key => /^["']?(?:openapi|swagger)["']?\s*:/.test(key));
}

/** Import an OpenAPI specification or a Playwright recording as an unapproved draft. */
export function importSource(source: string) {
  return isSpecification(source)
    ? { kind: 'openapi' as const, ...importOpenApi(source) }
    : { kind: 'recording' as const, ...parseRecording(source) };
}

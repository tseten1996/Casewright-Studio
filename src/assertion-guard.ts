import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { diffArrays } from 'diff';
import ts from 'typescript';
import { copyJson, validateAssertions, type ScenarioAssertion } from './assertions.js';
import { isAssertion, validatePlan, type Plan, type Step } from './plan.js';
import { validateScenario, type Scenario } from './scenario.js';
import { sensitiveWorkflowValue } from './sensitive.js';

export type GuardKind =
  | 'removed-assertion' | 'changed-assertion' | 'removed-step' | 'changed-step' | 'removed-row'
  | 'added-skip' | 'added-retries' | 'added-mock' | 'soft-assertion' | 'removed-test'
  | 'removed-expect' | 'raised-timeout' | 'added-assertion';
export type GuardSide = { index: number; summary: string };
export type GuardFinding = { id: string; kind: GuardKind; severity: 'weakening' | 'notice'; baseline?: GuardSide; proposed?: GuardSide };
export type GuardRow = { kind: 'same' | 'added' | 'removed' | 'changed'; baseline?: GuardSide; proposed?: GuardSide };
export type GuardReport = { rows: GuardRow[]; findings: GuardFinding[]; weakening: boolean; digest: string };

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function report(baseline: unknown, proposed: unknown, rows: GuardRow[], findings: GuardFinding[]): GuardReport {
  const digest = hash([hash(baseline), hash(proposed), findings]);
  return { rows, findings, weakening: findings.some(f => f.severity === 'weakening'), digest };
}

function side({ action, locator }: Step, index: number): GuardSide {
  const name = locator && !sensitiveWorkflowValue(locator.name) ? locator.name : '';
  const summary = locator ? [action, locator.by, locator.role, name].filter(Boolean).join(' ') : action;
  return { index, summary: summary.slice(0, 120) };
}

function finding(findings: GuardFinding[], kind: GuardKind, sides: Pick<GuardRow, 'baseline' | 'proposed'>, severity: GuardFinding['severity'] = 'weakening') {
  findings.push({ id: String(findings.length + 1), kind, severity, ...sides });
}

function stepKey(step: Step) {
  return step.action + JSON.stringify(step.locator);
}

function checkedPlan(input: unknown): Plan {
  try {
    return validatePlan(input, { allowRedacted: true });
  } catch {
    throw new Error('Invalid plan');
  }
}

export function guardPlan(baseline: unknown, proposed: unknown): GuardReport {
  const before = checkedPlan(baseline);
  const after = checkedPlan(proposed);
  const rows: GuardRow[] = [];
  const findings: GuardFinding[] = [];
  let i = 0;
  let j = 0;
  const parts = diffArrays(before.steps.map(stepKey), after.steps.map(stepKey));
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const removed = part.removed ? part.count : 0;
    // diffArrays emits a replacement as adjacent removal and addition runs.
    let added = part.added ? part.count : 0;
    if (removed && parts[p + 1]?.added) added = parts[++p].count;
    for (let n = 0; n < Math.max(part.count, added); n++) {
      const left = before.steps[i];
      const right = after.steps[j];
      if ((!removed && !added) || (n < removed && n < added && left.action === right.action)) {
        const sides = { baseline: side(left, i++), proposed: side(right, j++) };
        const changed = JSON.stringify(left) !== JSON.stringify(right);
        rows.push({ kind: changed ? 'changed' : 'same', ...sides });
        if (changed) {
          if (isAssertion(left)) finding(findings, 'changed-assertion', sides);
          else finding(findings, 'changed-step', sides, 'notice');
        }
        continue;
      }
      if (n < removed) {
        const sides = { baseline: side(left, i++) };
        rows.push({ kind: 'removed', ...sides });
        finding(findings, isAssertion(left) ? 'removed-assertion' : 'removed-step', sides);
      }
      if (n < added) {
        const sides = { proposed: side(right, j++) };
        rows.push({ kind: 'added', ...sides });
        finding(findings, isAssertion(right) ? 'added-assertion' : 'changed-step', sides, 'notice');
      }
    }
  }
  const names = new Set(after.rows?.map(row => row.name));
  before.rows?.forEach((row, index) => {
    if (!names.has(row.name)) finding(findings, 'removed-row', { baseline: { index, summary: 'row' } });
  });
  return report(baseline, proposed, rows, findings);
}

type Check = { side: GuardSide; text: string; soft: boolean };
type Block = { side: GuardSide; text: string; expects: Check[] };

function callName(expression: ts.Expression) {
  const parts: string[] = [];
  while (ts.isPropertyAccessExpression(expression)) {
    parts.push(expression.name.text);
    expression = expression.expression;
  }
  return ts.isIdentifier(expression) ? [...parts, expression.text].reverse().join('.') : '';
}

function parse(source: string) {
  const file = ts.createSourceFile('guard.spec.ts', source, ts.ScriptTarget.Latest, true);
  // TypeScript exposes parseDiagnostics internally. Fail closed if an upgrade removes it.
  if ((file as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics?.length !== 0)
    throw new Error('Invalid syntax');
  const limits = new Map<string, { kind: GuardKind; side: GuardSide; value: number; text: string }>();
  const signals: { kind: GuardKind; text: string; side: GuardSide }[] = [];
  const blocks = new Map<string, Block>();
  const titles = new Map<string, number>();
  const counts = new Map<string, number>();
  function location(node: ts.Node, summary: string): GuardSide {
    return { index: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, summary };
  }

  function limit(scope: string, name: string, node: ts.Node, value: ts.Expression) {
    const key = JSON.stringify([scope, name]);
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    let numeric = ts.isNumericLiteral(value) ? Number(value.text) : NaN;
    if (name === 'timeout') {
      if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.MinusToken &&
          ts.isNumericLiteral(value.operand)) numeric = -Number(value.operand.text);
      // Disabling the timeout removes the upper bound.
      if (numeric <= 0) numeric = Infinity;
    }
    limits.set(key + index, {
      kind: name === 'retries' ? 'added-retries' : 'raised-timeout',
      side: location(node, name), value: numeric,
      text: value.getText(file),
    });
  }

  function visit(node: ts.Node, scope = '') {
    if (ts.isPropertyAssignment(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : '';
      if (name === 'retries' || name === 'timeout') limit(scope, name, node, node.initializer);
    }
    if (ts.isCallExpression(node)) {
      const name = callName(node.expression);
      if (name === 'test.setTimeout' && node.arguments[0]) limit(scope, 'timeout', node, node.arguments[0]);
      const title = node.arguments[0];
      const callback = node.arguments.at(-1);
      const declaration = name === 'test' || (title && ts.isStringLiteralLike(title)) ||
        (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)));
      if (/^test(?:\.(?:skip|only|fixme))?$/.test(name) && declaration && node.arguments.length >= 2) {
        const key = ts.isStringLiteralLike(title) ? title.text : title.getText(file);
        const count = titles.get(key) ?? 0;
        titles.set(key, count + 1);
        scope = hash([key, count]);
        const block = { side: location(node, 'test'), text: node.getText(file), expects: [] };
        blocks.set(scope, block);
      }
      const block = blocks.get(scope);
      if (/^test(?:\.describe(?:\.(?:parallel|serial))?)?\.(skip|fixme|only)$/.test(name))
        signals.push({ kind: 'added-skip', text: scope + name, side: location(node, name) });
      if (['page.route', 'context.route', 'vi.mock', 'jest.mock'].includes(name))
        signals.push({ kind: 'added-mock', text: scope + node.getText(file), side: location(node, name) });
      if (block && (name === 'expect' || name === 'expect.soft')) {
        let chain: ts.Node = node;
        while (ts.isPropertyAccessExpression(chain.parent) ||
               (ts.isCallExpression(chain.parent) && chain.parent.expression === chain))
          chain = chain.parent;
        block.expects.push({ side: location(node, 'expect'), text: chain.getText(file), soft: name === 'expect.soft' });
      }
    }
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(file);
  return { blocks, signals, limits };
}

// Cancel identical calls first so an inserted assertion cannot shift every comparison.
function unmatched<T extends { text: string }>(items: T[], other: T[]) {
  const counts = new Map<string, number>();
  for (const item of other) counts.set(item.text, (counts.get(item.text) ?? 0) + 1);
  return items.filter(item => {
    const count = counts.get(item.text);
    if (!count) return true;
    counts.set(item.text, count - 1);
    return false;
  });
}

export function guardSpec(baseline: unknown, proposed: unknown): GuardReport {
  if (typeof baseline !== 'string' || typeof proposed !== 'string' ||
      Buffer.byteLength(baseline) > 512 * 1024 || Buffer.byteLength(proposed) > 512 * 1024)
    throw new Error('Invalid spec');

  const rows: GuardRow[] = [];
  const findings: GuardFinding[] = [];
  try {
    const { blocks: before, signals: previous, limits: oldLimits } = parse(baseline);
    const { blocks: after, signals, limits } = parse(proposed);
    for (const [key, next] of limits) {
      const old = oldLimits.get(key);
      if (!old) finding(findings, next.kind, { proposed: next.side });
      // Treat changed dynamic limits conservatively. Never evaluate spec expressions.
      else if (old.text !== next.text && !(next.value <= old.value))
        finding(findings, next.kind, { baseline: old.side, proposed: next.side });
    }
    for (const signal of unmatched(signals, previous))
      finding(findings, signal.kind, { proposed: signal.side });
    for (const [key, left] of before) {
      const right = after.get(key);
      if (!right) {
        rows.push({ kind: 'removed', baseline: left.side });
        finding(findings, 'removed-test', { baseline: left.side });
        continue;
      }
      rows.push({ kind: left.text === right.text ? 'same' : 'changed', baseline: left.side, proposed: right.side });
      const replacements = unmatched(right.expects, left.expects);
      unmatched(left.expects, right.expects).forEach((old, index) => {
        const next = replacements[index];
        if (!next) finding(findings, 'removed-expect', { baseline: old.side });
        else finding(findings, next.soft && !old.soft ? 'soft-assertion' : 'changed-assertion',
          { baseline: old.side, proposed: next.side });
      });
    }
    for (const [key, right] of after) {
      if (!before.has(key)) rows.push({ kind: 'added', proposed: right.side });
    }
  } catch {
    return report(baseline, proposed, [], [{ id: '1', kind: 'removed-test', severity: 'weakening' }]);
  }
  return report(baseline, proposed, rows, findings);
}

export type GuardedScenario = Scenario & { assertions?: ScenarioAssertion[] };

// The scenario envelope has no assertions field, so check the two parts separately.
function checkedScenario(input: unknown) {
  try {
    const { assertions = [], ...scenario } = copyJson(input) as Record<string, unknown>;
    return { scenario: validateScenario(scenario), assertions: validateAssertions(assertions) };
  } catch {
    throw new Error('Invalid scenario');
  }
}

// Payload fields that state an expected result. The other fields are inputs, like the actions in a plan.
const exactFields = new Set(['status', 'rows', 'expected', 'rubric']);
const limitFields = new Map([['maxMs', '<='], ['minScore', '>='], ['users', '>='], ['seconds', '>=']]);

function limitSeverity(op: string, before: number, after: number): GuardFinding['severity'] {
  return (op.startsWith('<') ? after <= before : after >= before) ? 'notice' : 'weakening';
}

function comparePayloads(before: Scenario, after: Scenario, rows: GuardRow[], findings: GuardFinding[]) {
  const proposed = new Map(Object.entries(after.payload));
  Object.entries(before.payload).forEach(([field, left], index) => {
    const right = proposed.get(field);
    const summary = { index, summary: `${before.kind} ${field}` };
    const sides = { baseline: summary, proposed: summary };
    const changed = left !== right;
    rows.push({ kind: changed ? 'changed' : 'same', ...sides });
    if (!changed) return;
    const op = limitFields.get(field);
    if (op) finding(findings, 'changed-assertion', sides, limitSeverity(op, left, right));
    else if (exactFields.has(field)) finding(findings, 'changed-assertion', sides);
    else finding(findings, 'changed-step', sides, 'notice');
  });
}

function assertionSide({ check, path }: ScenarioAssertion, index: number): GuardSide {
  const summary = sensitiveWorkflowValue(path) ? check : `${check} ${path}`;
  return { index, summary: summary.slice(0, 120) };
}

// Only a tighter limit is provably stricter. Treat every other change as weakening, like a changed plan assertion.
function changeSeverity(before: ScenarioAssertion, after: ScenarioAssertion) {
  if (before.check !== 'threshold' || after.check !== 'threshold' || before.op !== after.op) return 'weakening';
  return limitSeverity(before.op, before.value, after.value);
}

// Lower ranks are stricter. Only limits on the same path and operator are ever compared.
function limitRank(assertion: ScenarioAssertion) {
  if (assertion.check !== 'threshold') return 0;
  return assertion.op.startsWith('<') ? assertion.value : -assertion.value;
}

function compareAssertions(before: ScenarioAssertion[], after: ScenarioAssertion[], rows: GuardRow[], findings: GuardFinding[]) {
  const removed = new Map(before.entries());
  const added = new Map(after.entries());

  function pair(kind: 'same' | 'changed', matches: (left: ScenarioAssertion, right: ScenarioAssertion) => boolean,
    baseline = [...removed]) {
    for (const [i, left] of baseline) {
      const match = [...added].find(([, right]) => matches(left, right));
      if (!match) continue;
      const [j, right] = match;
      removed.delete(i);
      added.delete(j);
      const sides = { baseline: assertionSide(left, i), proposed: assertionSide(right, j) };
      rows.push({ kind, ...sides });
      if (kind === 'changed') finding(findings, 'changed-assertion', sides, changeSeverity(left, right));
    }
  }
  // Pair identical assertions first so reordering or inserting one cannot look like a change.
  pair('same', isDeepStrictEqual);
  // Then tighter limits. The strictest baseline has the fewest valid matches, so it chooses first.
  pair('changed', (left, right) => left.path === right.path && changeSeverity(left, right) === 'notice',
    [...removed].sort(([, a], [, b]) => limitRank(a) - limitRank(b)));
  pair('changed', (left, right) => left.path === right.path);

  for (const [i, left] of removed) {
    const sides = { baseline: assertionSide(left, i) };
    rows.push({ kind: 'removed', ...sides });
    finding(findings, 'removed-assertion', sides);
  }
  for (const [j, right] of added) {
    const sides = { proposed: assertionSide(right, j) };
    rows.push({ kind: 'added', ...sides });
    finding(findings, 'added-assertion', sides, 'notice');
  }
}

export function guardScenario(before: unknown, after: unknown): GuardReport {
  const baseline = checkedScenario(before);
  const proposed = checkedScenario(after);
  const rows: GuardRow[] = [];
  const findings: GuardFinding[] = [];
  const { scenario: left } = baseline;
  const { scenario: right } = proposed;
  if (left.kind !== right.kind) {
    const sides = { baseline: { index: 0, summary: left.kind }, proposed: { index: 0, summary: right.kind } };
    rows.push({ kind: 'changed', ...sides });
    finding(findings, 'removed-test', sides);
  } else if (left.kind === 'browser') {
    const plan = guardPlan(left.payload, right.payload);
    rows.push(...plan.rows);
    findings.push(...plan.findings);
  } else comparePayloads(left, right, rows, findings);
  compareAssertions(baseline.assertions, proposed.assertions, rows, findings);
  return report(baseline, proposed, rows, findings);
}

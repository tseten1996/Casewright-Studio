import ts from 'typescript';
import { sensitive } from './sensitive.js';
import { isAssertion, validatePlan, validateRows, validateStep, type Plan } from './plan.js';

export type LintSeverity = 'blocker' | 'warning' | 'info';
const rules = {
  'spec/no-assertion': ['blocker', 'Add an expectation to the test body.'],
  'spec/tautological-assertion': ['blocker', 'Check an observable outcome with an independent expectation.'],
  'spec/wait-for-timeout': ['blocker', 'Wait for an observable condition instead of a fixed delay.'],
  'spec/focused-or-skipped': ['blocker', 'Remove test focus or skipping.'],
  'spec/css-chain': ['warning', 'Prefer a user-facing locator over a CSS selector.'],
  'spec/nth-selector': ['warning', 'Avoid selecting elements by index.'],
  'spec/xpath': ['warning', 'Prefer a user-facing locator over XPath.'],
  'spec/hardcoded-data': ['warning', 'Replace fixed fill data with reusable test data.'],
  'spec/unparsed': ['blocker', 'The spec could not be parsed.'],
  'plan/hardcoded-data': ['warning', 'Replace fixed data in the plan with reusable test data.'],
  'plan/empty-expectation': ['blocker', 'Provide a nonempty expected value.'],
  'plan/assert-own-input': ['warning', 'Check an outcome beyond the value just entered.'],
  'plan/only-negative-assertions': ['warning', 'Add a positive assertion.'],
  'plan/positional-locator': ['warning', 'Avoid depending on element order.'],
  'plan/text-locator': ['info', 'This locator depends on visible text.'],
  'plan/no-assertion': ['blocker', 'Add an assertion to the plan.'],
} as const satisfies Record<string, [LintSeverity, string]>;

export type LintRule = keyof typeof rules;
export type LintFinding = {
  id: string;
  rule: LintRule;
  severity: LintSeverity;
  message: string;
  step?: number;
  line?: number;
};

function finding(rule: LintRule, n: number): LintFinding {
  const [severity, message] = rules[rule];
  const location = rule.startsWith('plan/') ? 'step' : 'line';
  return { id: `${rule}@${location}:${n}`, rule, severity, message, [location]: n };
}

const rank = { blocker: 0, warning: 1, info: 2 };
function ranked(findings: LintFinding[]) {
  return findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

// Drafts may lack the final assertion required for compilation.
function validateDraft(input: unknown): Plan {
  const options = { allowRedacted: true };
  const empty = new Set<number>();
  while (true) {
    try {
      const plan = validatePlan(input, options);
      for (const i of empty) plan.steps[i].value = '';
      return plan;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const draft = input as Plan;
      // Validate the remaining fields with a temporary nonblank expectation.
      const match = /^Step (\d+): Value must be a nonblank string\.$/.exec(error.message);
      if (match) {
        const i = Number(match[1]) - 1;
        const step = draft.steps[i];
        if (!['text', 'notText'].includes(step.action) || step.value !== '') throw error;
        const steps = Array.from({ length: draft.steps.length }, (_, j) =>
          Object.getOwnPropertyDescriptor(draft.steps, j)?.value);
        steps[i] = { ...step, value: 'placeholder' };
        empty.add(i);
        input = { ...draft, steps };
        continue;
      }
      if (error.message !== 'End the plan with an assertion that checks the expected outcome.') throw error;
      const steps = Array.from({ length: draft.steps.length }, (_, i) => validateStep(draft.steps[i], options));
      if (steps.some(isAssertion)) throw error;
      validateRows(steps, Object.hasOwn(draft, 'rows') ? draft.rows : []);
      return { title: draft.title, url: draft.url, steps };
    }
  }
}

function hardcoded(value: string) {
  return /\d{6,}|\d{4}-\d\d-\d\d|\d{1,2}\/\d{1,2}\/\d{4}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i.test(value) ||
    sensitive('', value.trim()) || value.split(/[\s/]+/).some(part => sensitive('', part));
}

export function lintPlan(input: unknown): LintFinding[] {
  const { steps, url } = validateDraft(input);
  const findings: LintFinding[] = [];
  const assertions = steps.filter(isAssertion);
  if (!assertions.length) findings.push(finding('plan/no-assertion', 1));
  else if (assertions.every(({ action }) => action === 'hidden' || action.startsWith('not') || action === 'noRequest'))
    findings.push(finding('plan/only-negative-assertions', steps.findIndex(isAssertion) + 1));

  const startPath = new URL(url, 'http://localhost').pathname;
  steps.forEach(({ action, locator, value, parameter, path }, i) => {
    const report = (rule: LintRule) => findings.push(finding(rule, i + 1));
    if (['text', 'value', 'notText', 'notValue'].includes(action) && value === '') report('plan/empty-expectation');
    if ((i === 0 && hardcoded(startPath)) || (action === 'url' && hardcoded(path)) ||
        (!parameter && (action === 'fill' || action === 'selectOption') && hardcoded(value)))
      report('plan/hardcoded-data');
    const previous = steps[i - 1];
    if (action === 'value' && previous?.action === 'fill' && previous.value === value &&
        JSON.stringify(previous.locator) === JSON.stringify(locator)) report('plan/assert-own-input');
    if (locator?.position !== undefined) report('plan/positional-locator');
    if (locator?.by === 'text') report('plan/text-locator');
  });
  return ranked(findings);
}

function tautological(call: ts.CallExpression) {
  const actual = call.arguments[0];
  if (!actual) return false;
  if (ts.isLiteralExpression(actual) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword,
    ts.SyntaxKind.NullKeyword].includes(actual.kind)) return true;
  const property = call.parent;
  if (!ts.isIdentifier(actual) || !ts.isPropertyAccessExpression(property)) return false;
  const matcher = property.parent;
  if (!ts.isCallExpression(matcher) || matcher.expression !== property) return false;
  const expected = matcher.arguments[0];
  if (property.name.text === 'toBe') return expected && ts.isIdentifier(expected) && expected.text === actual.text;
  return actual.text === 'page' && ['toBeDefined', 'toBeTruthy'].includes(property.name.text);
}

export function lintSpec(source: unknown): LintFinding[] {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 512 * 1024)
    throw new Error('Spec must be a string of at most 512 KiB.');

  try {
    const file = ts.createSourceFile('spec.ts', source, ts.ScriptTarget.Latest, true);
    const line = (pos: number) => file.getLineAndCharacterOfPosition(pos).line + 1;
    const diagnostics = (file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
    if (diagnostics.length) return [finding('spec/unparsed', line(diagnostics[0].start ?? 0))];
    const findings = new Map<string, LintFinding>();
    const hasExpect = new WeakSet<ts.Node>();
    function visit(node: ts.Node) {
      ts.forEachChild(node, child => {
        visit(child);
        if (hasExpect.has(child)) hasExpect.add(node);
      });
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      const member = ts.isPropertyAccessExpression(callee) ? callee : undefined;
      const name = member?.name ?? callee;
      if (!ts.isIdentifier(name)) return;
      function report(rule: LintRule) {
        const item = finding(rule, line(name.getStart(file)));
        findings.set(item.id, item);
      }

      if (name.text === 'waitForTimeout') report('spec/wait-for-timeout');
      const receiver = member?.expression;
      const owner = receiver && ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver;
      if (owner && ts.isIdentifier(owner) &&
          ((owner.text === 'test' && ['only', 'skip', 'fixme'].includes(name.text)) ||
           (owner.text === 'describe' && ['only', 'skip'].includes(name.text))))
        report('spec/focused-or-skipped');

      const args = node.arguments;
      if (!member && name.text === 'expect') {
        hasExpect.add(node);
        if (tautological(node)) report('spec/tautological-assertion');
      }
      const callback = args.at(-1);
      if (!member && name.text === 'test' && callback &&
          (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        if (!hasExpect.has(callback.body)) report('spec/no-assertion');
        hasExpect.delete(node);
      }
      const first = args[0];
      if (['locator', '$', '$$'].includes(name.text) && first && ts.isStringLiteralLike(first)) {
        const selector = first.text.trim();
        if (/^(xpath=|\/\/)/.test(selector)) report('spec/xpath');
        else {
          if (/[>+~\s\[]|[.#][\w-]/.test(selector)) report('spec/css-chain');
          if (/:nth-(child|of-type)\b/i.test(selector)) report('spec/nth-selector');
        }
      }
      if (member && name.text === 'nth') report('spec/nth-selector');
      if (name.text === 'fill' && args.some(arg => ts.isStringLiteralLike(arg) && hardcoded(arg.text)))
        report('spec/hardcoded-data');
    }
    visit(file);
    return ranked([...findings.values()]);
  } catch {
    // Deeply nested input can exhaust the parser's stack.
    return [finding('spec/unparsed', 1)];
  }
}

export type LintWaiver = { id: string; reason: string };

export function unresolvedBlockers(findings: LintFinding[], waivers: unknown): LintFinding[] {
  const pending = new Set(findings.filter(f => f.severity === 'blocker').map(f => f.id));
  if (Array.isArray(waivers)) {
    for (const key of Object.keys(waivers)) {
      if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= waivers.length) continue;
      const item = Object.getOwnPropertyDescriptor(waivers, key)?.value;
      if (!item || typeof item !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(item)) ||
          Reflect.ownKeys(item).length !== 2) continue;
      const id = Object.getOwnPropertyDescriptor(item, 'id')?.value;
      const reason = Object.getOwnPropertyDescriptor(item, 'reason')?.value;
      if (typeof id !== 'string' || typeof reason !== 'string') continue;
      const length = reason.trim().length;
      if (length >= 10 && length <= 500) pending.delete(id);
    }
  }
  return findings.filter(f => f.severity === 'blocker' && pending.has(f.id));
}

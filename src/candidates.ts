import { roles, validateLocator } from './plan.js';
import { sensitive } from './sensitive.js';

export function roleOf(tag: string, attrs: Record<string, string>) {
  if (attrs.role) return attrs.role;
  if (tag === 'BUTTON') return 'button';
  if (tag === 'A' && Object.hasOwn(attrs, 'href')) return 'link';
  if (/^H[1-6]$/.test(tag)) return 'heading';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'INPUT') {
    if (['submit', 'button', 'reset'].includes(attrs.type)) return 'button';
    if (['radio', 'checkbox'].includes(attrs.type)) return attrs.type;
    if (!attrs.type || attrs.type === 'text') return 'textbox';
  }
}

// Approximate names from inert trace data. Never evaluate a selector or read
// form values. Bound expanded references independently of the trace zip size.
type SnapshotNode = string | { tag: string, attributes?: Record<string, string>, children: SnapshotNode[] };

export function locatorCandidates(root: SnapshotNode, selector = '') {
  const preferred = /^internal:role=(\w+)/.exec(selector)?.[1];
  const unique = new Map();
  let budget = 10000;

  function offer(locator) {
    const { name } = locator;
    if (!name || name.length > 512 || sensitive(name, name)) return;
    try {
      validateLocator(locator);
    } catch {
      return;
    }
    const key = JSON.stringify(locator);
    unique.set(key, unique.has(key) ? null : locator);
  }

  function visit(node: SnapshotNode, depth: number): string {
    if (--budget < 0 || depth > 64) return '';
    if (typeof node === 'string') return node.slice(0, 513);
    const { tag, attributes: attrs = {}, children } = node;
    if (['HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(tag) ||
        Object.hasOwn(attrs, 'hidden') || attrs['aria-hidden'] === 'true' ||
        attrs.type === 'hidden' || attrs.type === 'password') return '';
    let text = '';
    if (tag !== 'TEXTAREA') {
      for (const child of children) {
        if (budget <= 0) break;
        const part = visit(child, depth + 1);
        if (text.length <= 512) text += part;
      }
    }
    const role = roleOf(tag, attrs);
    const raw = attrs['aria-label'] || text;
    const name = raw.length <= 512 ? raw.trim().replace(/\s+/g, ' ') : '';
    if ((roles as readonly string[]).includes(role) && name) offer({ by: 'role', role, name });
    else if (tag === 'LABEL' || attrs['aria-label']) offer({ by: 'label', name });
    else if (name && children.every(child => typeof child === 'string')) offer({ by: 'text', name });
    if (attrs['data-testid']) offer({ by: 'testId', name: attrs['data-testid'] });
    return text;
  }

  visit(root, 0);
  function rank(locator) {
    if (locator.by === 'role') return locator.role === preferred ? 0 : 1;
    return locator.by === 'text' ? 3 : 2;
  }
  return [...unique.values()].filter(Boolean).sort((a, b) => rank(a) - rank(b)).slice(0, 5);
}

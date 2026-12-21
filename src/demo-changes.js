import { sensitive } from './sensitive.js';

// Runs in the demo page. Read only the properties needed for the demo, never list text or HTML.
function readDemo() {
  const visible = element => element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
  const elements = selector => Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, 20);
  const name = element => element.getAttribute('aria-label') ||
    document.getElementById(element.getAttribute('aria-labelledby'))?.innerText ||
    element.labels?.[0]?.innerText || element.name || '';
  const messages = role => elements('[role="' + role + '"]').map(element => ({
    name: name(element), value: element.innerText ?? '',
  }));
  return {
    alert: messages('alert'),
    status: messages('status'),
    listCount: elements('ul, ol, [role=list]').map(list => ({
      name: name(list),
      value: Array.from(list.children).filter(child => child.matches('li, [role=listitem]') && visible(child)).length,
    })),
    field: elements('input, textarea, select').map(field => ({
      name: name(field), hint: field.name, password: field.type === 'password',
      value: field.type === 'password' ? '[REDACTED]' : field.value,
    })),
  };
}

function mask(text, field = '') {
  if (typeof text !== 'string' || text.length > 512 || sensitive(field, text.trim()) ||
      text.split(/\s+/).some(word => sensitive('', word))) return '[REDACTED]';
  return text;
}

function safeValue(item) {
  if (!item) return null;
  if (typeof item.value === 'number') return item.value;
  if (item.password || sensitive(item.hint || '', '')) return '[REDACTED]';
  return mask(item.value, item.name);
}

export function demoObserver(page, info) {
  let previous;
  return async step => {
    const current = await page.evaluate(readDemo).catch(() => null);
    if (previous && current) {
      const changes = [];
      for (const kind of ['alert', 'status', 'listCount', 'field']) {
        const before = previous[kind], after = current[kind];
        for (let index = 0; index < Math.max(before.length, after.length); index++) {
          const from = before[index], to = after[index];
          if (from?.value === to?.value && from?.name === to?.name) continue;
          changes.push({ kind, index, name: mask((to ?? from).name),
            before: safeValue(from), after: safeValue(to) });
        }
      }
      // A rejected submission can leave the list empty. Keep that evidence separate.
      const listCounts = current.listCount.map(({ name, value }) => ({ name: mask(name), count: value }));
      info.annotations.push({ type: 'demo-step', description: JSON.stringify({ step, changes, listCounts }) });
    }
    previous = current;
  };
}

import type { LintFinding } from '../src/drift-lint.js';
import type { EvalReport } from '../src/eval.js';
import type { AdapterInfo } from '../src/agent-adapters.js';
import type { GuardReport, GuardRow } from '../src/assertion-guard.js';
import type { InboxItem, InboxSummary } from '../src/inbox.js';
import type { ProofScrubSummary, ProofVerdict } from '../src/proof.js';
import type { Plan, Step } from '../src/plan.js';
import { blueprintView } from './blueprint.js';
import { fileName } from './filename.js';
import { projectLibrary } from './projects.js';

declare global {
  /** Defined by web/theme.js, which runs before this module. */
  interface Window {
    casewrightTheme: { get(): string, set(theme: string): void };
  }
}

// Controls in index.html and the dialog templates below.
function $(id: 'active-scenario' | 'add' | 'add-row' | 'agent-history' | 'ai' | 'approve' | 'bad' | 'blueprint' | 'blueprint-approve'
    | 'blueprint-edit' | 'blueprint-example' | 'blueprint-export' | 'blueprint-import' | 'blueprint-new' | 'blueprint-save' | 'browse' | 'cancel'
    | 'cancel-local' | 'close' | 'compare' | 'connection' | 'copy' | 'copy-proof' | 'delete-baselines' | 'evaluate' | 'example'
    | 'export' | 'fetch-issue' | 'good' | 'guide' | 'inbox' | 'knowledge' | 'manage-recordings' | 'new' | 'open' | 'pick'
    | 'projects' | 'rail-toggle' | 'record' | 'redo' | 'replay' | 'request-proof' | 'review-summary' | 'deliver-summary' | 'run-local' | 'save' | 'save-knowledge'
    | 'save-revision' | 'save-spec' | 'save-suite' | 'scaffold-save' | 'send-request' | 'send-summary' | 'submit' | 'theme-toggle' | 'undo'): HTMLElementTagNameMap['button'];
function $(id: 'add-workflow' | 'blueprint-file' | 'blueprint-reviewed' | 'eval-k' | 'expected-status' | 'file' | 'folder' | 'save-copy' | 'init-git' | 'issue-ref' | 'loc' | 'login-state'
    | 'name' | 'parameter' | 'position' | 'record-url' | 'request' | 'request-path' | 'reviewed'
    | 'proof-reviewed' | 'scrub-env' | 'row-name' | 'target' | 'update-ignore' | 'value'): HTMLElementTagNameMap['input'];
function $(id: 'blueprint-source' | 'container-text' | 'goal' | 'source' | 'workflow-summary'): HTMLElementTagNameMap['textarea'];
function $(id: 'visit'): HTMLElementTagNameMap['a'];
function $(id: 'action' | 'before' | 'by' | 'container-role' | 'delivery-destination' | 'eval-target' | 'project-list' | 'revision-list' | 'request-method' | 'role' | 'run-browser'
    | 'run-screen' | 'scan-scope' | 'workflow' | 'workflow-version'): HTMLElementTagNameMap['select'];
function $(id: 'form' | 'request-form'): HTMLElementTagNameMap['form'];
function $(id: 'saved-requests' | 'scenario-details'): HTMLElementTagNameMap['details'];
function $(id: 'picker-template' | 'repair-template'): HTMLElementTagNameMap['template'];
function $(id: 'dialog' | 'send-dialog' | 'import-dialog' | 'element-picker'): HTMLElementTagNameMap['dialog'];
function $(id: 'picker-page'): HTMLElementTagNameMap['canvas'];
function $(id: 'project-browsers'): HTMLElementTagNameMap['fieldset'];
function $(id: 'inbox-count'): HTMLSpanElement;
function $(id: string): HTMLElement;
function $(id: string) { return document.getElementById(id); }
const icons = {
  book: 'M12 6c-3-2-6-2-10-1v14q5-2 10 0 5-2 10 0V5q-6-2-10 1v13',
  upload: 'M12 15V3m-5 5 5-5 5 5M4 14v6h16v-6',
  plus: 'M5 12h14M12 5v14',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  reset: 'M4 6v6h6M4 12a8 8 0 1 1 2 6',
  spark: 'm10 4 2.3 6.4 6.7 2.4-6.7 2.3L10 22l-2.4-6.9L1 12.8l6.6-2.4zM19 2v6m-3-3h6',
  check: 'm4 13 5 5L20 6',
  close: 'M5 5l14 14M5 19 19 5',
  record: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  copy: 'M9 9h12v12H9zM15 6V3H3v12h3',
  file: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
  external: 'M7 17 17 7M8 7h9v9',
  play: 'M7 4v16l13-8z',
  bug: 'M7 8h10v8a5 5 0 0 1-10 0zM9 8V6a3 3 0 1 1 6 0v2M7 13H2m20 0h-5M7 9 3 6m14 3 4-3M7 17l-4 3m14-3 4 3m-9-8v8',
  up: 'm6 14 6-6 6 6',
  down: 'm6 10 6 6 6-6',
  trash: 'M4 6h16M6 6l1 15h10l1-15M9 6V3h6v3M10 10v7m4-7v7',
  sidebar: 'M3 4h18v16H3zM9 4v16',
  inbox: 'M3 13h5l2 3h4l2-3h5M5 5h14l2 8v6H3v-6z',
  history: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  folder: 'M3 5h6l2 3h10v11H3z',
  map: 'M9 3h6v6H9zM3 15h6v6H3zM15 15h6v6h-6zM12 9v3M6 15v-3h12v3',
  cursor: 'm4 3 6 17 2-7 7-2zM14 14l6 6',
};
function icon(name) {
  return (
    '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="' +
    icons[name] +
    '"/></svg>'
  );
}
document
  .querySelectorAll('[data-icon]')
  .forEach((e) => e.insertAdjacentHTML('afterbegin', icon((e as HTMLElement).dataset.icon)));
function syncTheme() {
  $('theme-toggle').setAttribute('aria-pressed', String(window.casewrightTheme.get() === 'light'));
}
window.addEventListener('casewright-theme', syncTheme);
$('theme-toggle').onclick = () =>
  window.casewrightTheme.set(window.casewrightTheme.get() === 'light' ? 'dark' : 'light');
syncTheme();
function setRail(expanded: boolean) {
  const toggle = $('rail-toggle');
  // Collapsing hides this section, so check it before the focused entry disappears.
  if (!expanded && $('saved-workflows').contains(document.activeElement)) toggle.focus();
  toggle.setAttribute('aria-expanded', String(expanded));
  // The icon strip hides its labels, so show each one on hover.
  for (const button of $('rail').querySelectorAll<HTMLElement>(':scope > button, .rail-nav button'))
    button.title = expanded ? '' : button.querySelector('.rail-label').firstChild.textContent.trim();
}
// The rail stacks above the scenario at this width in style.css, so it starts collapsed there.
const narrow = matchMedia('(width < 800px)');
let wideRail = true;
$('rail-toggle').onclick = () => {
  const expanded = $('rail-toggle').getAttribute('aria-expanded') !== 'true';
  if (!narrow.matches) wideRail = expanded;
  setRail(expanded);
};
narrow.onchange = () => setRail(!narrow.matches && wideRail);
if (narrow.matches) setRail(false);
let blueprintOpen = false;
/** Shows one view. The other stays inert, so global Undo and focus cannot reach it. */
function showView(view: 'test' | 'blueprint') {
  blueprintOpen = view === 'blueprint';
  for (const element of document.querySelectorAll<HTMLElement>('[data-view]'))
    element.hidden = element.inert = element.dataset.view !== view;
  $('view-title').textContent = blueprintOpen ? 'Blueprint workspace' : 'Test workspace';
  $(blueprintOpen ? 'active-scenario' : 'blueprint').removeAttribute('aria-current');
  $(blueprintOpen ? 'blueprint' : 'active-scenario').setAttribute('aria-current', 'true');
}
$('active-scenario').onclick = () => {
  showView('test');
  $('name').focus();
};
$('blueprint').onclick = () => {
  showView('blueprint');
  $('blueprint-heading').focus();
};
const escapeHTML = (s: unknown) =>
  String(s).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
/** Sets a recorded value apart from the prose around it. */
function measured(value: string | number) {
  const span = document.createElement('span');
  span.className = 'measured';
  span.textContent = String(value);
  return span;
}
const seconds = (durationMs: number) => measured((durationMs / 1000).toFixed(1) + 's');
const timestamp = (date: string) => measured(new Date(date).toLocaleString());
const actions = {
  click: 'Click',
  rightClick: 'Right-click',
  shiftClick: 'Shift-click',
  setInputFiles: 'Upload synthetic files',
  dblclick: 'Double-click',
  hover: 'Hover',
  fill: 'Fill',
  press: 'Press',
  check: 'Check',
  uncheck: 'Uncheck',
  selectOption: 'Select option',
  request: 'Request status',
  accessibility: 'Accessibility scan',
  screenshot: 'Compare screenshot',
  url: 'Page URL path equals',
  noRequest: 'Request not sent',
  visible: 'Is visible',
  hidden: 'Is hidden',
  text: 'Has text',
  value: 'Has value',
  count: 'Has count',
  notText: 'Does not have text',
  notValue: 'Does not have value',
  notCount: 'Does not have count',
  checked: 'Is checked',
  unchecked: 'Is unchecked',
  empty: 'Is empty',
};
const requestActions = ['request', 'noRequest'];
const valueChecks = ['text', 'value', 'count', 'notText', 'notValue', 'notCount'];
const scopedChecks = ['accessibility', 'screenshot'];
const checks = [...requestActions, ...scopedChecks, 'url', 'visible', 'hidden', ...valueChecks, 'checked', 'unchecked', 'empty'];
const needsValue = ['screenshot', 'setInputFiles', 'fill', 'press', 'selectOption', ...valueChecks];
let info,
  sample: Plan,
  steps: Step[] = [],
  rows: Plan['rows'] = [],
  savedToken, workflowId, workflowSummary = '',
  token = '',
  baselineToken: string | null = '', // null means the server lost a previous approval.
  code = '',
  // One-based source lines for each step, from the response that supplied code.
  stepLines: number[][] = [],
  selected: Step,
  selectedIndex = 0,
  version = 0,
  busy = false,
  timer,
  toastTimer;
let applyDialog,
  submitting = false;
function plan(): Plan {
  const loginStatePath = $('login-state').value;
  return {
    title: $('name').value.trim(), url: $('target').value.trim(), steps,
    ...(rows.length ? { rows } : {}),
    ...(loginStatePath ? { loginStatePath } : {}),
  };
}
async function api(route: string, data?: unknown) {
  const response = await fetch(
    route,
    data
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Casewright': 'studio' },
          body: JSON.stringify(data),
        }
      : {},
  );
  const body = await response.json();
  if (!response.ok) {
    const error: Error & { revisionConsumed?: boolean; lint?: LintFinding[] } = new Error(body.error || 'The server could not complete the request.');
    if (response.status === 409 && Array.isArray(body.lint)) error.lint = body.lint;
    error.revisionConsumed = body.revisionConsumed === true;
    throw error;
  }
  return body;
}
const requestInput = $('request');
const requestStatus = $('request-status');
const requestMatches = $('request-matches');
const savedRequests = $('saved-requests');
const historyList = $('request-history');
let historyVersion = 0;
let displayedRequest;
function clearRequestResult() {
  displayedRequest = undefined;
  requestMatches.replaceChildren();
  requestStatus.textContent = '';
}
savedRequests.ontoggle = refreshRequests;
async function refreshRequests() {
  const version = ++historyVersion;
  if (!savedRequests.open) return;
  historyList.textContent = 'Loading requests…';
  try {
    const { requests } = await api('/api/requests/list', {});
    if (version !== historyVersion) return;
    historyList.textContent = requests.length ? '' : 'No saved requests.';
    for (const request of requests) {
      const row = document.createElement('div');
      row.className = 'row';
      const text = document.createElement('p');
      text.textContent = request.body;
      const date = document.createElement('small');
      date.append(timestamp(request.received));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Delete request';
      remove.setAttribute('aria-label', 'Delete request ' + request.id + ': ' + request.body);
      remove.onclick = async () => {
        if (!confirm('Delete this saved request? This cannot be undone.')) return;
        savedRequests.querySelector('summary').focus();
        remove.disabled = true;
        try {
          await api('/api/requests/delete', request);
          if (displayedRequest === request.body) clearRequestResult();
          refreshRequests();
        } catch (error) {
          remove.disabled = false;
          toast(error.message);
        }
      };
      row.append(text, date, remove);
      historyList.append(row);
    }
  } catch (error) {
    if (version === historyVersion) historyList.textContent = error.message;
  }
}
let importSession = 0;
function openImport() {
  const session = ++importSession;
  const modal = $('import-dialog');
  const ref = $('issue-ref');
  const fetchIssue = $('fetch-issue');
  const result = $('issue-result');
  const alert = $('issue-error');
  alert.textContent = '';
  ref.value = '';
  fetchIssue.disabled = ref.readOnly = false;
  result.hidden = true;
  ref.oninput = () => { result.hidden = true; };
  fetchIssue.onclick = async () => {
    result.hidden = true;
    alert.textContent = '';
    fetchIssue.disabled = ref.readOnly = true;
    try {
      const { source, text } = await api('/api/integrations/intake', { source: ref.value });
      if (session !== importSession || !modal.open) return;
      $('issue-source').textContent = source.ref;
      $('issue-text').textContent = text;
      result.hidden = false;
      $('use-issue').onclick = () => {
        clearRequestResult();
        requestInput.value = text;
        modal.close();
        requestInput.focus();
        requestStatus.textContent = 'Imported from ' + source.ref + '. Review, then submit.';
      };
    } catch (error) {
      if (session === importSession) alert.textContent = error.message;
    } finally {
      if (session === importSession) fetchIssue.disabled = ref.readOnly = false;
    }
  };
  modal.showModal();
}

requestInput.oninput = clearRequestResult;
$('request-form').onsubmit = async (event) => {
  event.preventDefault();
  if ($('send-request').disabled) return;
  clearRequestResult();
  const text = requestInput.value.trim();
  requestInput.focus();
  if (!text) {
    requestStatus.textContent = 'Enter a request before submitting.';
    return;
  }
  $('send-request').disabled = true;
  requestInput.readOnly = true;
  requestStatus.textContent = 'Saving request…';
  try {
    const { matches, skipped } = await api('/api/requests', { text });
    if (savedRequests.open) refreshRequests();
    requestInput.value = '';
    displayedRequest = text;
    requestStatus.textContent = 'Request received — ' + text;
    if (skipped) requestStatus.append(' · Skipped invalid workflow versions: ' + skipped);
    if (!matches.length) {
      requestMatches.textContent = 'No knowledge-base workflows matched.';
      return;
    }
    showMatches(text, matches);
  } catch (error) {
    requestStatus.textContent = error.message;
  } finally {
    requestInput.readOnly = false;
    $('send-request').disabled = false;
  }
};

function showMatches(text, matches) {
  const list = document.createElement('ul');
  const compose = document.createElement('button');
  compose.type = 'button';
  compose.textContent = 'Compose draft';
  compose.disabled = true;
  const error = document.createElement('div');
  const choices = matches.map(({ id, title, version }) => {
    const item = document.createElement('li');
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    label.append(input, title + ' · v' + version + ' · ' + id.slice(0, 6));
    item.append(label);
    list.append(item);
    return { input, source: { id, version } };
  });
  list.onchange = () => {
    error.textContent = '';
    compose.disabled = !choices.some(choice => choice.input.checked);
  };
  requestMatches.append('Matching workflows · Selected workflows run in the order shown.', list, compose, error);
  compose.onclick = async () => {
    const selected = choices.filter(choice => choice.input.checked).map(choice => choice.source);
    compose.disabled = true;
    for (const { input } of choices) input.disabled = true;
    try {
      const draft = await api('/api/requests/compose', { text, selected });
      if (!compose.isConnected) return;
      const openDraft = () => {
        const notes = draft.sources.map(({ id, version }) => 'Workflow ' + id + ' · v' + version);
        if (notes.length > 1)
          notes.push('These workflows run in sequence without resetting the page. Check the transitions.');
        if (draft.warning) notes.push(draft.warning);
        loadNewPlan(draft.plan, text, ['Composed from', ...notes]);
        library.markClean();
        requestMatches.replaceChildren();
        toast('Draft ready. Review the steps and assertions before approving.');
      };
      if (busy || blueprintOpen || $('dialog').open) {
        toast('Finish the current action, then choose Compose draft.');
      } else if (library.dirty()) {
        replace('Load the matching draft?', openDraft);
      } else {
        openDraft();
      }
    } catch (cause) {
      error.textContent = cause.message;
    } finally {
      compose.disabled = false;
      for (const { input } of choices) input.disabled = false;
    }
  };
}

function toast(text: string) {
  // The page's live region is inert until the modal closes.
  if ($('dialog').open) {
    $('dialog').addEventListener('close', () => toast(text), { once: true });
    return;
  }
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, 4300);
}
// Native modality keeps the background inert. Wrap Tab at the edges so
// browser chrome doesn't interrupt keyboard navigation, including in the picker.
function showModal(panel) {
  panel.onkeydown = (event) => {
    if (event.key !== 'Tab') return;
    const stops = [...panel.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]')]
      .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length);
    const first = stops[0], last = stops.at(-1);
    if (event.shiftKey ? event.target === first || !stops.includes(event.target) : event.target === last) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  };
  panel.showModal();
}

let returnFocus;
function dialog(title: string, content: string, submitText?: string, fn?: () => unknown) {
  $('dialog-title').textContent = title;
  $('content').innerHTML = content;
  $('error').textContent = '';
  $('submit').disabled = false;
  $('submit').textContent = submitText || 'Done';
  $('cancel').textContent = 'Cancel';
  $('cancel').hidden = !fn;
  applyDialog = fn;
  if (!$('dialog').open) {
    returnFocus = document.activeElement;
    showModal($('dialog'));
  } else {
    $('dialog-title').focus();
  }
}
$('form').onsubmit = async (e) => {
  e.preventDefault();
  if (submitting) return;
  try {
    submitting = true;
    syncApprovalButton();
    if (document.activeElement === $('submit')) $('dialog-title').focus();
    $('submit').disabled = true;
    $('error').textContent = '';
    if (applyDialog && (await applyDialog()) === false) return;
    $('dialog').close();
  } catch (error) {
    $('error').textContent = error.message;
  } finally {
    submitting = false;
    syncApprovalButton();
    syncWaivers();
  }
};
$('close').onclick = $('cancel').onclick = () => {
  if (!submitting) $('dialog').close();
};
$('dialog').oncancel = (e) => {
  if (submitting) e.preventDefault();
};
// Follow the actual CSS transition, including cancellation on reopen.
// With reduced motion there is no fade, so cleanup runs immediately.
function afterFade(element, cleanup) {
  const fade = element.getAnimations().find(animation => animation.transitionProperty === 'opacity');
  if (fade) fade.finished.then(cleanup, cleanup);
  else cleanup();
}

$('dialog').onclose = () => {
  // A queued close event can arrive after the next editor opens.
  if ($('dialog').open) return;
  afterFade($('dialog'), () => {
    if (!$('dialog').open) $('content').replaceChildren();
  });
  // Native focus restoration cannot reach a replaced or hidden opener.
  if (document.activeElement === document.body || $('dialog').contains(document.activeElement)) {
    returnFocus?.focus();
    if (document.activeElement === document.body) $('projects').focus();
  }
};
function download(source: string, ext: string, title = plan().title) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([source], { type: 'text/plain;charset=utf-8' }));
  a.download = fileName(title) + ext;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// Each group name is a token class in style.css. Order matters: comments and strings
// come first so their contents never match as code, and a key such as type: beats a keyword.
const syntax = new RegExp([
  String.raw`(?<com>\/\/.*|\/\*[^]*?\*\/)`,
  String.raw`(?<str>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`,
  String.raw`(?<lit>\d+(?:\.\d+)?|\b(?:true|false|null)\b)`,
  String.raw`(?<prop>(?<=\.)[\w$]+(?![\w$(])|(?<=[{,]\s*)[\w$]+(?=\s*:))`,
  String.raw`(?<kw>(?<!\.)\b(?:import|from|type|const|let|return|try|finally|new|if|async|await)\b)`,
  String.raw`(?<fn>[\w$]+(?=\())`,
  String.raw`(?<type>[A-Z][\w$]*)`,
  String.raw`(?<param>[\w$]+)`,
  String.raw`(?<op>=>|[=!<>&|?+*\/-]+)`,
  String.raw`(?<punc>[()[\]{}.,;:])`,
].join('|'), 'g');
// Returns one element per source line. Text only enters the page as text nodes.
function highlight(source: string) {
  const lines = [document.createElement('span')];
  function append(text: string, kind?: string) {
    for (const [i, part] of text.split('\n').entries()) {
      if (i) lines.push(document.createElement('span'));
      if (!part) continue;
      if (!kind) {
        lines.at(-1).append(part);
        continue;
      }
      const token = document.createElement('span');
      token.className = kind;
      token.textContent = part;
      lines.at(-1).append(token);
    }
  }
  let last = 0;
  for (const match of source.matchAll(syntax)) {
    append(source.slice(last, match.index));
    append(match[0], Object.keys(match.groups).find(kind => match.groups[kind] !== undefined));
    last = match.index + match[0].length;
  }
  append(source.slice(last));
  return lines;
}
function showCode() {
  $('preview').replaceChildren(...highlight(code.trimEnd()).map((text, i) => {
    const line = document.createElement('span'), number = document.createElement('span');
    line.className = 'line';
    number.className = 'num';
    number.textContent = String(i + 1);
    line.append(number, text);
    return line;
  }));
  markSelection();
  revealSelection();
}
// Code and its line map come from one response, so they always change together.
function setCode(source = '', lines: number[][] = []) {
  code = source;
  stepLines = lines;
  for (const [i, button] of $('steps').querySelectorAll<HTMLElement>('[data-select]').entries()) {
    const { label, ranges } = lineLabel(stepLines[i]);
    button.textContent = label;
    button.setAttribute('aria-label', label + (ranges ? ': ' + ranges : '') + ', for step ' + (i + 1));
  }
  if (code) showCode();
}
function lineLabel(lines: number[] = []) {
  if (!lines.length) return { label: 'Line unavailable' };
  const ranges: number[][] = [];
  for (const line of lines) {
    if (ranges.at(-1)?.at(-1) === line - 1) ranges.at(-1).push(line);
    else ranges.push([line]);
  }
  const names = ranges.map(range => range.length > 1 ? range[0] + '-' + range.at(-1) : String(range[0]));
  const more = lines.length - ranges[0].length;
  return {
    label: (ranges[0].length > 1 ? 'Lines ' : 'Line ') + names[0] + (more ? ' and ' + more + ' more' : '') + ' in spec',
    ranges: more ? names.join(', ') : '',
  };
}
function markSelection() {
  for (const [i, row] of Array.from($('steps').children).entries()) {
    if (steps[i] && i === selectedIndex) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
  }
  for (const line of $('preview').querySelectorAll('.active')) line.classList.remove('active');
  for (const number of stepLines[selectedIndex] ?? []) $('preview').children[number - 1]?.classList.add('active');
}
// Scroll the preview itself. scrollIntoView would also move the pane and the page.
// Scroll instantly so an earlier animation cannot carry the preview past a newer selection.
function revealSelection() {
  const line = $('preview').querySelector('.active');
  if (!line) return;
  const view = $('preview').getBoundingClientRect(), { top, bottom } = line.getBoundingClientRect();
  if (top >= view.top && bottom <= view.bottom) return;
  $('preview').scrollTo({ top: $('preview').scrollTop + top - view.top - view.height / 3 });
}
function selectStep(row: Element) {
  const index = Array.from($('steps').children).indexOf(row);
  if (!steps[index]) return;
  selected = steps[index];
  selectedIndex = index;
  markSelection();
  revealSelection();
}
let missingAssertion = false;
function syncApprovalButton() {
  // An async dialog submission can replace the draft before the modal closes.
  // Don't advertise the previous preview as ready for approval in that window.
  $('approve').disabled = submitting || (!code && !missingAssertion);
}
function sync() {
  const approved = Boolean(token),
    { title, url, loginStatePath } = plan(),
    demo = url === '/demo';
  $('active-name').textContent = title || 'Untitled test';
  $('scenario-summary').textContent = [
    url || 'No start URL',
    loginStatePath ? 'Login state set' : 'No login state',
    $('goal').value.trim() ? 'Requirement set' : 'No requirement',
  ].join(' · ');
  $('gate-state').textContent = approved
    ? 'This version is approved. Any plan edit returns it to Draft.'
    : 'Approval is required before export or running.';
  $('approve').hidden = approved;
  syncApprovalButton();
  $('save-knowledge').hidden = !approved || savedToken === token;
  $('save-spec').hidden = !approved;
  $('request-proof').hidden = !approved;
  $('request-proof').disabled = !approved || busy;
  $('export').hidden = !approved;
  $('save').disabled = !code;
  $('save-revision').disabled = !code || busy;
  $('record').disabled = $('blueprint').disabled = $('projects').disabled = $('knowledge').disabled = $('inbox').disabled = busy;
  $('workflow-list').inert = busy;
  $('copy').disabled = !approved;
  const state = approved ? 'Approved' : 'Draft';
  if ($('badge').textContent !== state) $('badge').textContent = state;
  $('badge').classList.toggle('ok', approved);
  $('filename').textContent = fileName(plan().title) + '.spec.ts';
  $('cases').hidden = $('visit').hidden = !demo;
  const local = info?.target && (plan().url === info.target || plan().url.startsWith(info.target + '/'));
  $('browser-choice').hidden = !demo && !local;
  $('screen-choice').hidden = !demo && !local;
  $('run-screen').disabled = busy;
  $('browser-limit').hidden = !local;
  if (local) $('run-browser').value = 'chromium';
  $('run-browser').disabled = busy || !demo;
  $('replay').hidden = !demo && !local;
  $('replay').disabled = !approved || busy;
  $('run-local').hidden = !local;
  const screenshots = steps.some(step => step.action === 'screenshot');
  const target = $('eval-target');
  target.replaceChildren();
  if (demo) target.add(new Option('Demo', 'demo'));
  if (local) target.add(new Option('Local app', 'local'));
  target.disabled = busy || !target.value;
  $('eval-k').disabled = busy;
  $('evaluate').disabled = !approved || busy || !target.value || rows.length > 0 || screenshots;
  $('delete-baselines').hidden = !approved || !screenshots;
  $('delete-baselines').disabled = busy;
  $('run-local').disabled = !approved || busy;
  $('how').textContent = screenshots && (demo || local)
    ? 'Use synthetic data only. Run ' + (demo ? 'Healthy' : 'the local app') + ' to review missing screenshot baselines.'
    : demo
    ? approved
      ? 'Run both builds. The example should pass on healthy and fail on faulty.'
      : 'Approve the test to run it against both versions of the sample form.'
    : local
      ? 'Local app · ' + info.target + ' · Review and approve before running. Redirects and other origins are blocked.'
      : 'For your own app, export the approved test or restart Studio with CASEWRIGHT_APP_ORIGIN set to your local test server (http://127.0.0.1:PORT).';
  $('compare').disabled = $('good').disabled = $('bad').disabled = !approved || busy;
}
function issueLabel(issue) {
  return issue
    ? issue.repo + '#' + issue.number + (issue.title ? ' · ' + issue.title : '')
    : 'No GitHub issue linked';
}

function confidenceLabel({ clean = 0, failures = 0, expectedFaultyFailures = 0 } = {}) {
  const expected = expectedFaultyFailures
    ? ` · ${expectedFaultyFailures} expected faulty-build failure${expectedFaultyFailures === 1 ? '' : 's'} excluded`
    : '';
  const total = clean + failures;
  return total
    ? `Confidence: ${Math.round(100 * clean / total)}% · ${clean} clean run${clean === 1 ? '' : 's'} · ${failures} failure${failures === 1 ? '' : 's'}${expected}`
    : 'Confidence: Not enough history';
}

type Issue = { repo: string, number: number };
type Details = { history?: { issue?: Issue }, issue?: Issue, runs?: object };
function showDetails({ history, issue = history?.issue, runs }: Details = {}) {
  const container = $('workflow-issue');

  if (issue && /^[\w-]+\/[\w.-]+$/.test(issue.repo) && Number.isSafeInteger(issue.number) && issue.number > 0) {
    const link = document.createElement('a');
    link.href = 'https://github.com/' + issue.repo + '/issues/' + issue.number;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = issueLabel(issue);
    container.replaceChildren(link);
  } else {
    container.textContent = issueLabel(issue);
  }
  $('workflow-confidence').textContent = confidenceLabel(runs);
}

// History snapshots share step objects. Keep each proposal linked until
// approval or until its step is unreachable from the editor and both stacks.
const draftRecords = new Map();
let decisions = Promise.resolve();

function decide(id, decision) {
  decisions = decisions.then(() => api('/api/agent-history/decision', { id, decision }))
    .catch(error => toast(error.message));
}

function addedDraft(id, step) {
  draftRecords.set(step, { id, inPlan: true });
  decide(id, 'added');
}

function confirmDraft(open: () => unknown) {
  dialog('Load the agent’s draft?',
    '<p>This replaces the current plan and resets approval.</p>' +
    '<label class="inline"><input type="checkbox" required> Discard my unsaved changes</label>',
    'Load draft', open);
}

const expiredWarning = '<p>Comparison baseline expired. Review the full draft before approving without a comparison.</p>';

async function compareDraft(plan: Plan): Promise<GuardReport | undefined> {
  const baseline = { token: baselineToken };
  try {
    return await api('/api/guard', { plan, baseline });
  } catch (error) {
    // api exposes the server message. Only the missing approval permits fresh review.
    if (error.message !== 'Approve the baseline version first.' || baselineToken !== baseline.token) throw error;
    baselineToken = null;
    token = '';
    sync();
  }
}

function guardTable(report: GuardReport) {
  const table = document.createElement('table');
  table.className = 'guard';
  const header = table.createTHead().insertRow();
  for (const title of ['Baseline', 'Proposed']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = title;
    header.append(th);
  }
  const body = table.createTBody();
  function addRow({ baseline, proposed }: GuardRow, finding?: GuardReport['findings'][number]) {
    const row = body.insertRow();
    for (const side of [baseline, proposed]) {
      const cell = row.insertCell();
      if (!side) cell.textContent = baseline ? 'Removed' : '—';
      else if (finding?.kind === 'removed-row') cell.textContent = 'Data row ' + (side.index + 1);
      else cell.textContent = (side.index + 1) + '. ' + side.summary;
    }
    if (!finding) return;
    const label = document.createElement('strong');
    if (finding.severity === 'weakening') {
      row.className = 'weakened';
      label.textContent = 'Weakened';
    } else {
      label.textContent = finding.kind === 'changed-step' ? 'Changed step' : 'Added assertion';
    }
    row.cells[1].prepend(label);
  }
  for (const row of report.rows) {
    addRow(row, report.findings.find(f => f.kind !== 'removed-row' &&
      f.baseline?.index === row.baseline?.index && f.proposed?.index === row.proposed?.index));
  }
  // Removed data rows have their own index space and no matching step.
  for (const finding of report.findings) {
    if (finding.kind === 'removed-row') addRow({ kind: 'removed', baseline: finding.baseline }, finding);
  }
  return table;
}

function reviewDraft(item: Pick<InboxItem, 'plan' | 'id'>, report?: GuardReport) {
  dialog(report ? 'Compare draft' : 'Load draft without comparison?', report ? '' : expiredWarning, 'Load draft', () => loadInboxDraft(item));
  const title = document.createElement('p');
  title.textContent = item.plan.title;
  $('content').append(title);
  if (report) $('content').append(guardTable(report));
}

function showPendingCount(pending: number) {
  const count = $('inbox-count');
  count.textContent = String(pending);
  count.classList.toggle('awaiting-review', pending > 0);
}

$('inbox').onclick = () => {
  dialog('Approval inbox', '');
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.textContent = 'Refresh';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const list = document.createElement('ul');
  list.className = 'inbox-list';
  $('content').append(refresh, status, list);

  async function openDraft(id: string) {
    status.textContent = 'Opening draft…';
    list.inert = true;
    refresh.disabled = true;
    try {
      const { item }: { item: InboxItem } = await api('/api/inbox/load', { id });
      const report = baselineToken ? await compareDraft(item.plan) : undefined;
      if (!status.isConnected || !$('dialog').open) return false;
      if (report || baselineToken === null) {
        reviewDraft(item, report);
        return false;
      }
      loadInboxDraft(item);
      toast('Opened as draft.');
    } catch (error) {
      status.textContent = error.message;
      return false;
    } finally {
      list.inert = false;
      refresh.disabled = false;
    }
  }

  async function update(discardId?: string) {
    status.textContent = discardId ? 'Discarding proposal…' : 'Refreshing inbox…';
    if (discardId) refresh.focus();
    list.inert = true;
    refresh.setAttribute('aria-disabled', 'true');
    try {
      if (discardId) await api('/api/inbox/discard', { id: discardId });
      const { items }: { items: InboxSummary[] } = await api('/api/inbox/list', {});
      if (!list.isConnected) return;
      const pending = items.filter(item => item.status === 'pending').length;
      showPendingCount(pending);
      status.textContent = (discardId ? 'Proposal discarded. ' : '') + pending + ' pending';
      list.replaceChildren();
      for (const item of items) {
        const row = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = item.title;
        const details = document.createElement('p');
        const state = document.createElement('span');
        state.textContent = item.status;
        state.classList.toggle('awaiting-review', item.status === 'pending');
        details.append(timestamp(item.created), ' · ' + item.source + ' · ', state);
        row.append(title, details);
        if (item.status === 'pending' || item.status === 'loaded') {
          const open = document.createElement('button');
          open.type = 'button';
          open.textContent = 'Open as draft';
          open.onclick = async () => {
            if (library.dirty()) {
              confirmDraft(() => openDraft(item.id));
              status.textContent = '';
              $('content').append(status);
            } else if (await openDraft(item.id) !== false) {
              $('dialog').close();
            }
          };
          const discard = document.createElement('button');
          discard.type = 'button';
          discard.textContent = 'Discard';
          discard.onclick = () => update(item.id);
          row.append(open, discard);
        }
        list.append(row);
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      list.inert = false;
      refresh.removeAttribute('aria-disabled');
    }
  }
  refresh.onclick = () => {
    if (!refresh.hasAttribute('aria-disabled')) void update();
  };
  void update();
};

$('agent-history').onclick = async () => {
  dialog('Agent history', '<p>Loading local proposals…</p>');
  const list = ($('content').firstChild as HTMLElement);
  try {
    await decisions;
    const { records } = await api('/api/agent-history', {});
    if (!list.isConnected) return;
    list.textContent = 'No local proposals.';
    list.hidden = records.length > 0;
    for (const record of records) {
      const item = document.createElement('section');
      const summary = document.createElement('p');
      summary.append(timestamp(record.created), ' · ' + [record.provider, record.kind,
        record.accepted ? 'Accepted' : 'Rejected', record.decision ?? 'No draft'].join(' · '));
      const proposal = document.createElement('pre');
      proposal.textContent = record.proposal ? JSON.stringify(record.proposal) : 'Invalid reply omitted';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Delete record';
      remove.onclick = async () => {
        try {
          await api('/api/agent-history/delete', { id: record.id });
          item.remove();
          if (list.isConnected) list.hidden = Boolean(list.nextElementSibling);
        } catch (error) {
          toast(error.message);
        }
      };
      item.append(summary, proposal, remove);
      $('content').append(item);
    }
  } catch (error) {
    list.textContent = error.message;
  }
};

function changed() {
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  for (const [step, record] of draftRecords) {
    const inPlan = steps.includes(step);
    if (inPlan !== record.inPlan) {
      record.inPlan = inPlan;
      decide(record.id, inPlan ? 'added' : 'discarded');
    }
    if (!inPlan && !undoStack.some(entry => entry.steps.includes(step)) &&
        !redoStack.some(entry => entry.steps.includes(step))) draftRecords.delete(step);
  }
  showDetails();
  const current = ++version;
  library.changed();
  missingAssertion = false;
  setCode();
  token = '';
  $('report').replaceChildren();
  $('comparison-actions').replaceChildren();
  sync();
  clearTimeout(timer);
  $('validation').textContent = '';
  $('preview').textContent = 'Checking plan…';
  timer = setTimeout(async () => {
    if (!steps.length) {
      $('validation').textContent = $('preview').textContent =
        'Add or import steps and finish with an assertion to see the Playwright test.';
      return;
    }
    try {
      const data = await api('/api/preview', { plan: plan() });
      if (current !== version) return;
      setCode(data.code, data.stepLines);
      $('validation').textContent = 'Preview ready for review.';
      sync();
    } catch (e) {
      if (current !== version) return;
      $('validation').textContent = $('preview').textContent = e.message;
      // Incomplete recordings need a step edit before review.
      if (!undoStack.length) return;
      const findings = await lintDraft().catch(() => []);
      if (current === version && findings.some(f => f.rule === 'plan/no-assertion')) {
        missingAssertion = true;
        syncApprovalButton();
      }
    }
  }, 140);
}
function requestLabel({ method, path, status }: Pick<Step, 'method' | 'path' | 'status'>) {
  return method + ' ' + path + (status === undefined ? ' · not sent' : ' → ' + status);
}
function parameters(list = steps) {
  return list.filter(step => step.parameter);
}

function updateColumns(old: Step, next?: Step) {
  const columns = parameters(steps.filter(step => step !== old));
  if (next?.parameter) columns.push(next);
  const updated = columns.length ? rows.map(({ name, values }) => {
    const cells = { ...values };
    if (old?.parameter) delete cells[old.parameter];
    if (next?.parameter) {
      const value = old?.parameter ? values[old.parameter] : next.value;
      return { name, values: { ...cells, [next.parameter]: value } };
    }
    return { name, values: cells };
  }) : [];
  return { parameters: columns, rows: updated };
}

function renderRows() {
  const columns = parameters();
  $('data').hidden = !columns.length;
  $('add-row').disabled = rows.length >= 100;
  $('data-rows').innerHTML = rows.map(({ name, values }, i) =>
    '<div class="row between"><button class="plain desc" title="Edit row" data-row="' + i + '">' +
    '<strong>' + escapeHTML(name) + '</strong>' +
    columns.map(({ parameter }) => '<small>' + escapeHTML(parameter) + ' = “' +
      escapeHTML(values[parameter]) + '”</small>').join('') +
    '</button><button class="plain" data-remove="' + i + '" aria-label="Delete row ' +
    escapeHTML(name) + '">' + icon('trash') + '</button></div>'
  ).join('');
}

function editRow(index) {
  const old = rows[index];
  const columns = parameters();
  dialog(old ? 'Edit data row' : 'Add data row',
    '<p>Use synthetic values only.</p><label>Row name<input id="row-name" required maxlength="80" autocomplete="off"></label>' +
    columns.map(({ parameter }, i) => '<label>' + escapeHTML(parameter) +
      '<textarea id="cell-' + i + '" rows="2" maxlength="512" autocomplete="off"></textarea></label>').join(''),
    old ? 'Save row' : 'Add row',
    async () => {
      const values = Object.fromEntries(columns.map(({ parameter }, i) => [parameter, ($('cell-' + i) as HTMLInputElement).value]));
      const candidate = rows.slice();
      candidate[index] = { name: $('row-name').value, values };
      const validated = await api('/api/rows', { parameters: columns, rows: candidate });
      rememberEdit();
      rows = validated.rows;
      renderRows();
      changed();
      returnFocus = $('data-rows').querySelector('[data-row="' + index + '"]');
    });
  $('row-name').value = old?.name ?? '';
  columns.forEach(({ parameter, value }, i) => {
    ($('cell-' + i) as HTMLInputElement).value = old ? old.values[parameter] : value;
  });
}

$('add-row').onclick = () => editRow(rows.length);
$('data-rows').onclick = event => {
  const button = (event.target as HTMLElement).closest('button');
  if (!button) return;
  if (button.hasAttribute('data-row')) return editRow(Number(button.dataset.row));
  rememberEdit();
  rows.splice(Number(button.dataset.remove), 1);
  renderRows();
  changed();
  $('add-row').focus();
};

// Step and row objects are replaced on edit. Copy the arrays so moves and
// deletions cannot change history, while preserving unchanged step identities.
const undoStack = [], redoStack = [];
function stepSnapshot() {
  return { steps: steps.slice(), rows: rows.slice(), selected };
}

function rememberEdit() {
  undoStack.push(stepSnapshot());
  if (undoStack.length > 100) undoStack.shift();
  redoStack.length = 0;
}

function restore(from, to) {
  if (!from.length) return;
  const undoing = from === undoStack;
  const moveFocus = from.length === 1 && document.activeElement === $(undoing ? 'undo' : 'redo');
  const inSteps = $('steps').contains(document.activeElement);
  to.push(stepSnapshot());
  ({ steps, rows, selected } = from.pop());
  renderSteps();
  if (moveFocus) $(undoing ? 'redo' : 'undo').focus();
  if (inSteps) ($('steps').querySelector<HTMLElement>('[aria-current] [data-edit]') || $('add')).focus();
  toast(undoing ? 'Change undone' : 'Change redone');
}

$('undo').onclick = () => restore(undoStack, redoStack);
$('redo').onclick = () => restore(redoStack, undoStack);
document.addEventListener('keydown', (event: KeyboardEvent & { target: HTMLElement }) => {
  if (event.defaultPrevented || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
  if (event.target.closest('input, textarea, select') || event.target.isContentEditable ||
      document.querySelector('dialog[open]') || $('undo').closest('[inert]')) return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && !(key === 'y' && event.ctrlKey && !event.shiftKey)) return;
  event.preventDefault();
  $(event.shiftKey || key === 'y' ? 'redo' : 'undo').click();
});

const maxSteps = 80;

function copyName(base, names, limit, extension = '') {
  const taken = new Set(names.map(name => name.toLowerCase()));
  for (let n = 2; ; n++) {
    const suffix = '-' + n + extension;
    const name = base.slice(0, limit - suffix.length) + suffix;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

function duplicateStep(index) {
  const copy = structuredClone(steps[index]);
  if (copy.parameter) {
    const source = copy.parameter;
    copy.parameter = copyName(source, parameters().map(step => step.parameter), 64);
    rows = rows.map(({ name, values }) => ({
      name, values: { ...values, [copy.parameter]: values[source] },
    }));
  }
  if (copy.action === 'screenshot') {
    const names = steps.filter(step => step.action === 'screenshot').map(step => step.value);
    copy.value = copyName(copy.value.slice(0, -4), names, 100, '.png');
  }
  steps.splice(index + 1, 0, copy);
}

function renderSteps() {
  // A moved step keeps its identity. An edited or deleted one leaves its place to the nearest step.
  const index = steps.indexOf(selected);
  selectedIndex = index < 0 ? Math.max(0, Math.min(selectedIndex, steps.length - 1)) : index;
  selected = steps[selectedIndex];
  renderRows();
  $('total').textContent = String(steps.length);
  $('steps').innerHTML =
    steps
      .map((step, i) => {
        const { action, locator, value, provenance } = step;
        const isCheck = checks.includes(action);
        const desc = actions[action] + (value !== undefined ? ' “' + value + '”' : '');
        const target = scopedChecks.includes(action) && !locator ? 'Whole page' : action === 'url' ? step.path : requestActions.includes(action) ? requestLabel(step)
          : [locator.role || locator.by, locator.name, containerLabel(locator), positionLabel(locator)].filter(Boolean).join(' · ');
        return (
          '<li><span class="idx">' +
          String(i + 1).padStart(2, '0') +
          '</span><span class="mark ' +
          (isCheck ? 'good' : '') +
          '">' +
          icon(isCheck ? 'check' : 'cursor') +
          '</span>' +
          '<div class="step"><span hidden id="edit-label-' + i + '">Edit step ' + (i + 1) + ':</span>' +
          '<button class="desc plain" title="Edit step" data-edit="' + i +
          '" id="edit-' + i + '" aria-labelledby="edit-label-' + i + ' edit-' + i + '">' +
          escapeHTML(desc) +
          (step.parameter ? '<small>Parameter · ' + escapeHTML(step.parameter) + '</small>' : '') +
          '<small>' +
          escapeHTML(target) +
          '</small>' +
          (provenance ? '<small class="provenance">' + escapeHTML(
            `Recorded · ${provenance.environment} · ${actions[provenance.action]} · ${provenance.target} #${provenance.targetId} · Session ${provenance.sessionId}`
          ) + '</small>' : '') +
          '</button><button type="button" class="lines plain" data-select="' + i + '"></button></div>' +
          '<div class="controls">' +
          ['up', 'down', 'copy', 'trash']
            .map(
              (key, j) =>
                '<button type="button" class="plain" aria-label="' +
                ['Move up', 'Move down', 'Duplicate', 'Delete'][j] +
                ' step ' +
                (i + 1) +
                '" data-' +
                key +
                '="' +
                i +
                '" ' +
                ((key === 'up' && i === 0) || (key === 'down' && i === steps.length - 1) ||
                  (key === 'copy' && steps.length >= maxSteps) ? 'disabled' : '') +
                '>' +
                icon(key) +
                '</button>',
            )
            .join('') +
          '</div></li>'
        );
      })
      .join('') || '<li><p>Record a workflow, add a step or draft from a requirement.</p></li>';
  $('add').disabled = steps.length >= maxSteps;
  markSelection();
  changed();
}
// Text retained for the exit fade no longer belongs to the current plan.
function currentNotes() {
  return $('notes').hidden ? '' : $('notes').textContent;
}

let inboxId = '';

function loadInboxDraft({ plan, id }: { plan: Plan, id: string }) {
  load(plan, '', ['Proposed by an agent. Review every step before approval.']);
  inboxId = id;
}

function loadNewPlan(data: Plan, requirement = '', notes = []) {
  baselineToken = '';
  load(data, requirement, notes);
}

function load(data: Plan, requirement = '', notes = [], keepProject = false) {
  // Only a person's choice reaches this from Blueprint, so show them what it replaced.
  showView('test');
  inboxId = '';
  if (!keepProject) {
    workflowId = undefined;
    workflowSummary = '';
    library.detach();
  }
  $('name').value = data.title;
  $('target').value = data.url;
  $('login-state').value = data.loginStatePath ?? '';
  $('goal').value = requirement;
  // Only ever open this. Closing it could hide a field someone is editing.
  if (!data.url) $('scenario-details').open = true;
  const panel = $('notes');
  panel.hidden = !notes.length;
  if (notes.length) panel.textContent = notes.join('\n');
  else afterFade(panel, () => {
    if (panel.hidden) panel.textContent = '';
  });
  undoStack.length = redoStack.length = 0;
  steps = structuredClone(data.steps);
  rows = structuredClone(data.rows ?? []);
  selected = steps[0];
  renderSteps();
}
function example() {
  loadNewPlan(
    sample,
    'Click Add driver with the license number blank. Show “Enter a license number” and keep the driver list empty.',
  );
  library.markClean();
}
function replace(title, fn) {
  dialog(
    title,
    '<p>This replaces the current plan. Save any work you want to keep first.</p>',
    'Continue',
    fn,
  );
}
$('new').onclick = () => replace('Start a new test?', () => loadNewPlan({ title: '', url: '', steps: [] }));
$('example').onclick = () => replace('Load the sample test?', example);
for (const id of ['name', 'target', 'login-state', 'goal']) $(id).addEventListener('input', changed);

function options(entries, selected) {
  return Object.entries(entries)
    .map(
      ([key, val]) =>
        '<option ' +
        (key === selected ? 'selected' : '') +
        ' value="' +
        escapeHTML(key) +
        '">' +
        escapeHTML(val) +
        '</option>',
    )
    .join('');
}
function containerLabel({ container }: Step['locator']) {
  return container ? `inside ${container.role} containing ${JSON.stringify(container.hasText)}` : '';
}
function positionLabel({ position }: Step['locator']) {
  return position === undefined ? '' : position === 'first' ? 'first()' : `nth(${position})`;
}

async function pickElement(apply) {
  // A rapid reopen can overlap the previous picker's exit and reuse its IDs.
  document.querySelector('#element-picker:not([open])')?.remove();
  const preview = ($('picker-template').content.firstElementChild.cloneNode(true) as HTMLDialogElement);
  document.body.append(preview);
  const status = $('picker-status');
  const canvas = $('picker-page');
  let id;
  showModal(preview);
  canvas.hidden = true;
  status.textContent = 'Opening page…';
  const cancel = () => api('/api/picker/finish', { id, cancel: true }).catch(() => {});
  preview.onclose = () => {
    if (id) void cancel();
    afterFade(preview, () => preview.remove());
  };
  try {
    const result = await api('/api/picker', { url: plan().url });
    id = result.id;
    if (!preview.open) return void cancel();
    const bytes = Uint8Array.from(atob(result.image), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    if (!preview.open) return bitmap.close();
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    canvas.hidden = false;
    status.textContent = 'Click an element in the preview to use its locator. For keyboard entry, cancel and enter the locator in the step editor.';
    canvas.onclick = async event => {
      if (!id) return;
      const rect = canvas.getBoundingClientRect();
      const request = api('/api/picker/finish', {
        id, x: Math.floor(event.offsetX * canvas.width / rect.width),
        y: Math.floor(event.offsetY * canvas.height / rect.height),
      });
      id = undefined;
      try {
        const { locator } = await request;
        if (!preview.open) return;
        if (locator) apply(locator);
        else $('error').textContent = 'No supported locator found for that element. Try another element.';
      } catch (error) {
        if (preview.open) $('error').textContent = error.message;
      }
      preview.close();
    };
  } catch (error) {
    if (preview.open) status.textContent = error.message;
  }
}

// Form values are still unvalidated until /api/step accepts them.
type DraftLocator = {
  by: string, name: string, role?: string, position?: 'first' | number,
  container?: { role: string, hasText: string },
};
type DraftStep = {
  action: string, locator?: DraftLocator, path?: string, method?: string, status?: number,
  provenance?: Step['provenance'], value?: string, parameter?: string,
};

function editStep(index: number) {
  const old = steps[index],
    loc = old?.locator || { by: 'role', role: 'button', name: '' };
  const names = { role: 'Accessible role', label: 'Field label', text: 'Exact text', testId: 'Test ID' };
  dialog(
    old ? 'Edit step ' + (index + 1) : 'Add step',
    '<label>Action or assertion<select id="action">' +
      options(actions, old?.action || 'click') +
      '</select></label>' +
      '<label>Method<select id="request-method">' +
      options(Object.fromEntries(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].map(m => [m, m])), old?.method) +
      '</select></label>' +
      '<label><span id="path-label">Request path</span><input id="request-path" maxlength="512" autocomplete="off" placeholder="/api/items"></label>' +
      '<label>Expected status<input id="expected-status" type="number" min="100" max="599" required></label>' +
      '<label>Scope<select id="scan-scope">' +
      options({ page: 'Whole page', locator: 'One element and its contents' }, old?.locator ? 'locator' : 'page') +
      '</select></label>' +
      '<button type="button" id="pick">Pick element</button>' +
      '<label>Find by<select id="by">' +
      options(names, loc.by) +
      '</select></label>' +
      '<label id="roleBox">Role<select id="role">' +
      options(Object.fromEntries(info.roles.map((x) => [x, x])), loc.role) +
      '</select></label>' +
      '<label>Target name<input id="loc" maxlength="512" autocomplete="off"></label>' +
      '<label>Inside<select id="container-role">' +
      options({ '': 'Whole page', ...Object.fromEntries(info.roles.map(x => [x, x])) }, loc.container?.role) +
      '</select></label>' +
      '<label>Container text includes<textarea id="container-text" rows="2" maxlength="512" autocomplete="off" required></textarea></label>' +
      '<label>Position<input id="position" placeholder="Optional · first or zero-based index" pattern="first|[0-9]+" maxlength="16"></label>' +
      '<label id="valueBox"><span id="value-label">Value</span><input id="value" maxlength="512" autocomplete="off"></label>' +
      '<label id="parameter-box">Parameter name<input id="parameter" maxlength="64" placeholder="Optional · leave blank for a fixed value" autocomplete="off"></label>' +
      '<p id="hint"></p>',
    old ? 'Save changes' : 'Add step',
    async () => {
      const locator: DraftLocator = { by: $('by').value, name: $('loc').value };
      if (locator.by === 'role') locator.role = $('role').value;
      if ($('container-role').value)
        locator.container = { role: $('container-role').value, hasText: $('container-text').value };
      const position = $('position').value;
      if (position) locator.position = position === 'first' ? position : Number(position);
      const action = $('action').value;
      const step: DraftStep = scopedChecks.includes(action) && $('scan-scope').value === 'page' ? { action }
        : action === 'url' ? { action, path: $('request-path').value } : requestActions.includes(action)
        ? { action, method: $('request-method').value, path: $('request-path').value }
        : { action, locator };
      if (action === 'request') step.status = Number($('expected-status').value);
      if (old?.provenance && !scopedChecks.includes(action) && !requestActions.includes(action)) step.provenance = old.provenance;
      if (needsValue.includes(step.action)) step.value = $('value').value;
      if (!$('parameter').disabled && $('parameter').value.trim()) step.parameter = $('parameter').value.trim();
      const data = await api('/api/step', { step });
      let nextRows = rows;
      if (old?.parameter || data.step.parameter) {
        nextRows = (await api('/api/rows', updateColumns(old, data.step))).rows;
      }
      rememberEdit();
      rows = nextRows;
      steps.splice(index, old ? 1 : 0, data.step);
      renderSteps();
      if (old || $('add').disabled) returnFocus = $('steps').querySelector('[data-edit="' + index + '"]');
    },
  );
  $('request-path').value = old?.path ?? '';
  $('expected-status').value = String(old?.status ?? 200);
  $('loc').value = loc.name;
  $('container-text').value = loc.container?.hasText ?? '';
  $('position').value = String(loc.position ?? '');
  $('value').value = old?.value ?? '';
  $('parameter').value = old?.parameter ?? '';
  function update() {
    const action = $('action').value,
      role = $('by').value === 'role';
    const request = requestActions.includes(action);
    const pagePath = action === 'url';
    $('parameter-box').hidden = $('parameter').disabled = !['fill', 'selectOption', ...valueChecks].includes(action);
    $('path-label').textContent = pagePath ? 'Expected page path' : 'Request path';
    const scan = scopedChecks.includes(action);
    const screenshot = action === 'screenshot';
    $('value-label').textContent = screenshot ? 'Snapshot name' : 'Value';
    $('value').placeholder = screenshot ? 'checkout.png' : '';
    $('value').required = screenshot;
    const screenshotHint = 'Use a synthetic .png name with letters, digits, hyphens or underscores. Review new baselines after an approved run.';
    $('scan-scope').parentElement.hidden = !scan;
    const hideLocator = request || pagePath || (scan && $('scan-scope').value === 'page');
    $('pick').hidden = hideLocator;
    for (const id of ['request-method', 'request-path', 'expected-status']) {
      const hidden = id === 'request-path' ? !request && !pagePath :
        !request || (id === 'expected-status' && action === 'noRequest');
      ($(id) as HTMLInputElement | HTMLSelectElement).disabled = hidden;
      $(id).parentElement.hidden = hidden;
    }
    for (const id of ['by', 'role', 'loc', 'container-role', 'container-text', 'position']) {
      ($(id) as HTMLInputElement | HTMLSelectElement).disabled = hideLocator;
      $(id).parentElement.hidden = hideLocator;
    }
    $('value').disabled = $('valueBox').hidden = !needsValue.includes(action);
    if (scan && hideLocator) {
      $('hint').textContent = screenshot ? screenshotHint : 'Expect no automatically detected axe violations on the page.';
      return;
    }
    if (pagePath) {
      $('hint').textContent = 'Enter a path such as /orders. Omit secrets, queries and fragments.';
      return;
    }
    if (request) {
      $('hint').textContent = 'Place directly after the triggering action, or first for navigation. Use a same-origin path without secrets, queries or fragments.';
      return;
    }
    $('container-text').disabled = $('container-text').parentElement.hidden = !$('container-role').value;
    $('roleBox').hidden = !role;
    $('loc').required = !role;
    $('loc').placeholder = role ? 'Optional accessible name' : 'Exact match';
    $('hint').textContent =
      screenshot ? screenshotHint :
      scan ? 'Choose one element. Expect no axe violations in its subtree.' :
      action === 'setInputFiles'
        ? 'Upload 1 to 80 synthetic text files, or enter 0 to clear the selection.'
        : action === 'press'
          ? 'Enter, Escape, Tab, Space, ArrowDown, ArrowUp or a shortcut such as ControlOrMeta+a.'
          : ['count', 'notCount'].includes(action)
            ? 'Enter a nonnegative whole number of matches.'
            : 'Use synthetic values. Do not enter passwords or personal information.';
  }
  $('pick').onclick = () => pickElement(locator => {
    $('error').textContent = '';
    $('by').value = locator.by;
    if (locator.role) $('role').value = locator.role;
    $('loc').value = locator.name;
    $('position').value = $('container-role').value = $('container-text').value = '';
    update();
  });
  $('scan-scope').onchange = $('action').onchange = $('by').onchange = $('container-role').onchange = update;
  update();
}
$('add').onclick = () => editStep(steps.length);
$('steps').addEventListener('focusin', event => selectStep((event.target as HTMLElement).closest('li')));
$('steps').onclick = (e) => {
  const target = e.target as HTMLElement;
  // Some browsers do not focus a clicked button.
  selectStep(target.closest('li'));
  const b = target.closest('button');
  if (!b || b.hasAttribute('data-select')) return;
  const [cmd, n] = Object.entries(b.dataset)[0],
    i = Number(n);
  if (cmd === 'edit') return editStep(i);
  if (cmd === 'copy' && steps.length >= maxSteps) return;
  rememberEdit();
  let pos = i;
  let message;
  if (cmd === 'copy') {
    duplicateStep(i);
    pos = i + 1;
    message = 'Duplicated step ' + (i + 1) + ' as step ' + (pos + 1);
  } else if (cmd === 'trash') {
    message = 'Deleted step ' + (i + 1);
    if (steps[i].parameter) rows = updateColumns(steps[i]).rows;
    steps.splice(i, 1);
  } else {
    pos = cmd === 'up' ? i - 1 : i + 1;
    message = 'Moved step ' + (i + 1) + ' to ' + (pos + 1);
    [steps[i], steps[pos]] = [steps[pos], steps[i]];
  }
  renderSteps();
  const row = $('steps').children[Math.min(pos, steps.length - 1)];
  (row?.querySelector<HTMLElement>('[data-' + cmd + ']:enabled') || row?.querySelector<HTMLElement>('[data-edit]') || $('add')).focus();
  toast(message);
};

$('open').onclick = () => {
  dialog(
    'Import a recording or plan',
    '<p>Open Playwright codegen output or a saved plan. Import replaces this tab’s scenario. Only use synthetic data.</p>' +
      '<label>Choose a local file<input type="file" id="file" accept=".ts,.js,.txt,.json"></label>' +
      '<label>Or paste TypeScript or JSON<textarea id="source" rows="7" spellcheck="false" placeholder="await page.getByRole(…)" maxlength="200000"></textarea></label>',
    'Import plan',
    async () => {
      const file = $('file').files[0];
      if (file?.size > 250000) throw new Error('Choose a file smaller than 250 KB.');
      const source = $('source').value || (await file?.text()) || '';
      const raw = source.trim();
      if (!raw) throw new Error('Select a file or paste a recording.');
      if (raw.startsWith('{')) {
        let data;
        try {
          data = JSON.parse(raw);
        } catch {
          throw new Error('Could not read plan JSON.');
        }
        const envelope = data.format === 'casewright/v1';
        const saved = envelope ? data.plan : data;
        const requirement = envelope ? data.requirement : '';
        const notes = envelope ? data.notes : '';
        if (
          typeof requirement !== 'string' ||
          requirement.length > 4000 ||
          typeof notes !== 'string' ||
          notes.length > 24000
        ) {
          throw new Error('Invalid requirement or notes in the saved plan.');
        }
        const { plan: validated } = await api('/api/preview', { plan: saved, importing: true });
        loadNewPlan(validated, requirement, notes ? [notes] : []);
      } else {
        loadRecording(await api('/api/import', { source }));
      }
      void summarizeImport();
    },
  );
};
function loadRecording(data) {
  if (data.url === info.studioOrigin + '/demo') data.url = '/demo';
  if (!data.title) data.title = 'Imported workflow';
  loadNewPlan(data, '', data.warnings);
}
$('record').onclick = () => recordingDialog(plan().url || '/demo');
$('replay').onclick = () => replayDialog();
function replayDialog(before = 1) {
  const current = plan();
  const destination = current.url === '/demo' ? info.studioOrigin + '/demo' : current.url;
  dialog('Replay to step',
    '<label>Stop before<select id="before"></select></label><code id="destination"></code>' +
    '<p>Earlier steps can change data. Use synthetic data. Close the browser to insert new actions before the selected step. Review and approve the updated draft.</p>' +
    '<label class="inline"><input type="checkbox" required> I authorize replay at this destination.</label>',
    'Start replay', () => recorderSession(current.url, {
      plan: current, token, destination, confirm: true, before: Number($('before').value),
    }));
  $('destination').textContent = destination;
  current.steps.forEach((step, i) => {
    const target = step.locator
      ? [step.locator.name || step.locator.role, containerLabel(step.locator)].filter(Boolean).join(' · ')
      : step.path || '';
    // The DOM converts numeric option values to strings.
    $('before').add(new Option(`${i + 1}. ${actions[step.action]} ${target}`, String(i + 1)));
  });
  $('before').value = String(before);
}

async function recorderSession(url: string, replay?: { plan: Plan, token: string, destination: string, confirm: boolean, before: number }) {
  const id = crypto.randomUUID();
  const confirmation = replay && await api('/api/replay-confirm', { ...replay, id });
  const status = $('record-status');
  const opener = $(replay ? 'replay' : 'record');
  $('dialog').close();
  // Keep the pending import from overwriting edits while the recorder is open.
  const controls = document.querySelectorAll<HTMLElement>('[data-recording-lock]');
  controls.forEach((element) => (element.inert = true));
  status.classList.add('active');
  status.textContent = replay
    ? 'Replaying before step ' + replay.before + '. Wait for Inspector to record, then close the browser to insert your actions.'
    : 'Recording in progress. Close Playwright to import your draft.';
  const cancel = document.createElement('button');
  cancel.className = 'plain';
  cancel.textContent = 'Cancel recording';
  let cancelRequested = false;
  cancel.onclick = async () => {
    cancelRequested = true;
    cancel.disabled = true;
    cancel.textContent = 'Cancelling…';
    try {
      await api('/api/record/cancel', { id });
    } catch (error) {
      if (!cancel.isConnected) return;
      cancel.disabled = false;
      cancel.textContent = 'Cancel recording';
      toast(error.message);
    }
  };
  status.append(' ', cancel);
  cancel.focus();
  status.scrollIntoView({ block: 'center' });
  try {
    const result = replay
      ? await api('/api/replay', { ...replay, id, ...confirmation })
      : await api('/api/record', { url, id });
    if (result.cancelled || cancelRequested) {
      toast('Recording cancelled. Your plan is unchanged.');
      return;
    }
    if (replay) {
      if (!result.passed) throw new Error(result.message);
      if (!result.steps.length) {
        toast('No actions recorded. Your plan is unchanged.');
        return;
      }
      rememberEdit();
      steps.splice(replay.before - 1, 0, ...result.steps);
      if (result.warnings.length) {
        $('notes').textContent = [currentNotes(), ...result.warnings].filter(Boolean).join('\n');
        $('notes').hidden = false;
      }
      renderSteps();
      toast('Recorded steps inserted. Review and approve the draft.');
      return;
    }
    loadRecording(result);
    void summarizeImport('Recording imported as a draft.');
  } catch (error) {
    if (replay) replayDialog(replay.before);
    else recordingDialog(url);
    throw error;
  } finally {
    controls.forEach((element) => (element.inert = false));
    status.classList.remove('active');
    status.textContent = 'Not recording';
    if ($('dialog').open) returnFocus = opener;
    else opener.focus();
  }
}

function recordingDialog(initialUrl) {
  dialog(
    'Record with Playwright',
    '<label>Recording URL<input id="record-url" required /></label>' +
      '<p>Use synthetic data. The raw file stays in recordings/ until you delete it.</p>' +
      '<button type="button" id="manage-recordings">Manage raw recordings</button>' +
      '<p>Close Playwright to replace this scenario with a draft. Save any changes first.</p>' +
      (library.dirty() ? '<label class="inline"><input type="checkbox" required> Discard my unsaved changes</label>' : ''),
    'Start recording',
    async () => {
      const url = $('record-url').value.trim();
      await recorderSession(url);
    },
  );
  $('record-url').value = initialUrl;
  $('manage-recordings').onclick = manageRecordings;
}

async function manageRecordings() {
  dialog('Raw recordings', '<p>Deleting a raw file leaves plans and saved projects unchanged.</p>' +
    '<div id="recordings" aria-live="polite">Loading…</div>', 'Done');
  const list = $('recordings');
  try {
    const names = await api('/api/recordings/list', {});
    list.textContent = names.length ? '' : 'No raw recordings.';
    for (const name of names) {
      const row = document.createElement('p');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Delete';
      remove.setAttribute('aria-label', 'Delete ' + name);
      remove.onclick = async () => {
        if (!window.confirm('Permanently delete ' + name + '? This cannot be undone.')) return;
        $('submit').focus();
        remove.disabled = true;
        try {
          await api('/api/recordings/delete', { name, confirm: true });
          row.remove();
          if (!list.childElementCount) list.textContent = 'No raw recordings.';
        } catch (error) {
          if (list.isConnected) $('error').textContent = error.message;
          remove.disabled = false;
        }
      };
      row.append(name + ' ', remove);
      list.append(row);
    }
  } catch (error) {
    list.textContent = error.message;
  }
}
$('guide').onclick = () =>
  dialog(
    'Try the sample',
    '<p><strong>1. Inspect the rule.</strong> The sample rejects a blank license. Check the test steps and the generated test beside them.</p>' +
      '<p><strong>2. Approve and run.</strong> Install Chromium first with <strong>npx playwright install chromium</strong>. Run both builds. The faulty form adds a driver despite showing the right error.</p>' +
      '<p><strong>3. Try removing the last assertion.</strong> Approve again and choose <strong>Compare both builds</strong>. If both pass, choose <strong>Review missing check</strong> to restore the assertion.</p>' +
      '<p><strong>4. Create your own.</strong> Import a recording or start a new test. Save the plan as JSON to reopen later. Export the approved TypeScript file to your repository.</p>',
  );
function finishRevision() {
  $('suggest-assertions')?.remove();
  $('mock-agent')?.remove();
  applyDialog = null;
  $('submit').textContent = 'Done';
}

function model(observation?: unknown) {
  const provider = info.provider;
  if (!provider.enabled)
    return dialog(
      'Connect a model',
      '<p>Optional AI planning is off. Set the provider and model in the server environment, then restart Studio. For a local OpenAI-compatible server, for example, use the following in a POSIX shell.</p>' +
        '<code>export MODEL_BASE_URL=http://127.0.0.1:11434/v1\nexport MODEL_NAME=your-installed-model\nnpm start</code>' +
        '<p>See docs/model.md for credentials and data handling. Manual editing, importing and running the sample work without a model.</p>',
    );
  const current = version;
  const input = { requirement: $('goal').value, url: plan().url, steps, consent: true };
  dialog(
    'Review model request',
    '<p>Send your requirement, page path, step values and locators to <strong>' +
      escapeHTML(provider.origin) +
      '</strong> using ' +
      escapeHTML(provider.model) +
      '? Review the data below. Your provider may log or charge for this request.</p>' +
      '<code id="payload" tabindex="0" role="region" aria-label="Model request"></code><p>' +
      (observation
        ? 'The model can only append assertions. Each comparison allows one request to the model, even if the provider fails.'
        : 'The model can add steps.') +
      ' Review the new draft before approval.</p>',
    'Send and draft',
    async () => {
      $('submit').textContent = 'Drafting…';
      try {
        const draft = observation
          ? await api('/api/revise', { plan: plan(), token, requirement: input.requirement, consent: true })
          : await api('/api/draft', input);
        if (current !== version) return;
        load(
          { ...draft.plan, rows, loginStatePath: plan().loginStatePath },
          input.requirement,
          [currentNotes(), ...draft.questions, ...draft.warnings].filter(Boolean),
          true,
        );
        toast('Draft ready. Verify all targets and expected results.');
      } catch (error) {
        if (observation && error.revisionConsumed) {
          finishRevision();
          throw new Error(error.message + ' Compare both builds again to request another revision.');
        }
        $('submit').textContent = 'Send and draft';
        throw error;
      }
    },
  );
  $('payload').textContent = JSON.stringify(
    {
      requirement: input.requirement,
      path: URL.parse(input.url, location.origin)?.pathname,
      steps: steps.map(({ provenance, ...step }) => step),
      observation,
    },
    null,
    2,
  );
}
$('ai').onclick = () => model();
$('connection').onclick = () =>
  info.provider.enabled
    ? dialog(
        'Model connection',
        '<p>Configured for ' +
          escapeHTML(info.provider.model) +
          ' at ' +
          escapeHTML(info.provider.origin) +
          '. Drafting and assertion suggestions each require your consent before sending.</p>',
      )
    : model();
function snapshot() {
  return {
    plan: plan(),
    requirement: $('goal').value,
    notes: currentNotes(),
  };
}
$('knowledge').onclick = () => knowledgeDialog(false);
$('save-knowledge').onclick = () => knowledgeDialog(true);

async function knowledgeDialog(saving, selectedId = workflowId) {
  const title = saving ? 'Save to knowledge base' : 'Knowledge base';
  dialog(title, '<p role="status" aria-label="Workflow list">Loading workflows…</p>');
  const marker = $('content').firstChild;
  let versions;
  try {
    versions = await api('/api/knowledge/list', {});
  } catch (error) {
    marker.textContent = error.message;
    return;
  }
  if (!marker.isConnected || !$('dialog').open) return;
  if (!saving && !versions.length) {
    marker.textContent = 'No workflows yet. Approve a test and choose Save to knowledge base.';
    return;
  }
  let selected;
  const chooser = '<label>Workflow<select id="workflow"></select></label>';
  if (saving) {
    dialog(title, chooser +
      '<label>Workflow summary (optional, 280 characters max)<textarea id="workflow-summary" maxlength="280" rows="3"></textarea></label>' +
      '<p>Review the summary before saving locally. Leave out secrets and personal data. Use synthetic data only.</p>',
      'Save workflow', async () => {
        const id = $('workflow').value || undefined;
        const summary = $('workflow-summary').value.trim();
        const saved = await api('/api/knowledge/save', { id, plan: plan(), token, summary });
        workflowSummary = summary;
        workflowId = saved.id;
        refreshWorkflows();
        returnFocus = $('knowledge');
        savedToken = token;
        sync();
        toast('Saved workflow v' + saved.version + ' locally.');
      });
  } else {
    dialog(title, chooser + '<label>Version<select id="workflow-version"></select></label>' +
      '<div id="workflow-detail"><p id="workflow-status" role="status" aria-label="Workflow review"></p><div id="workflow-preview"></div></div>' +
      '<p>Opening replaces the current plan and resets approval. Save unsaved changes first.</p>' +
      (library.dirty() ? '<label class="inline"><input type="checkbox" required> Discard my unsaved changes</label>' : ''),
      'Open as draft', () => {
        if (!selected) throw new Error('Choose a workflow version first.');
        loadNewPlan(selected.plan);
        workflowId = list.value;
        workflowSummary = selected.summary;
        showDetails(selected);
      });
  }
  const list = $('workflow');
  if (saving) list.add(new Option('New entry', ''));
  const seen = new Set();
  for (const { id, title, version } of versions) {
    if (seen.has(id)) continue;
    seen.add(id);
    list.add(new Option(title + ' · v' + version + ' · ' + id.slice(0, 6), id));
  }
  if (seen.has(selectedId)) list.value = selectedId;
  if (saving) {
    $('workflow-summary').value = workflowSummary;
    return;
  }

  const history = $('workflow-version');
  const detail = $('workflow-preview');
  let ticket = 0;
  let url;
  const release = () => URL.revokeObjectURL(url);
  $('dialog').addEventListener('close', release, { once: true });
  history.onchange = async () => {
    const current = ++ticket;
    release();
    selected = undefined;
    $('submit').disabled = true;
    detail.replaceChildren();
    $('workflow-status').textContent = 'Loading…';
    try {
      const entry = await api('/api/knowledge/read', { id: list.value, version: Number(history.value) });
      if (current !== ticket || !detail.isConnected || !$('dialog').open) return;
      const { plan, expectedOutcome, spec, runs } = entry;

      const describe = ({ action, locator, value, method, path, status }) =>
        scopedChecks.includes(action) && !locator ? [actions[action], 'Whole page', value].filter(Boolean).join(' · ') :
        action === 'url' ? actions.url + ' ' + path :
        requestActions.includes(action) ? requestLabel({ method, path, status }) :
        [actions[action], locator.role || locator.by, locator.name, containerLabel(locator), positionLabel(locator), JSON.stringify(value)]
          .filter(Boolean).join(' · ');
      const preview = document.createElement('code');
      preview.textContent = [plan.title, plan.url,
        ...(plan.loginStatePath ? ['Login state required for export · ' + plan.loginStatePath] : []),
        ...(entry.summary ? ['', 'Workflow summary', entry.summary] : []),
        '', 'Steps',
        ...plan.steps.map((step, i) => (i + 1) + '. ' + describe(step)),
        '', 'Expected outcome', ...expectedOutcome.map(describe),
        '', 'Spec revision (SHA-256)', spec.revision].join('\n');
      const link = document.createElement('a');
      url = URL.createObjectURL(new Blob([spec.code], { type: 'text/plain' }));
      link.href = url;
      link.download = spec.file;
      link.textContent = 'Download ' + spec.file;
      detail.replaceChildren(preview, link);
      $('workflow-status').textContent = 'Version ' + history.value + ' loaded. ' + confidenceLabel(runs);
      selected = entry;
      $('submit').disabled = false;
    } catch (error) {
      if (current === ticket && detail.isConnected) $('workflow-status').textContent = error.message;
    }
  };
  list.onchange = () => {
    history.replaceChildren();
    for (const row of versions.filter(row => row.id === list.value))
      history.add(new Option('v' + row.version + ' · ' + row.title, row.version));
    (history.onchange as () => void)();
  };
  (list.onchange as () => void)();
}

const projectControls = { $, api, dialog, toast, snapshot, load: loadNewPlan, approval: () => token, refreshWorkflows, showDetails, measured };
export type ProjectControls = typeof projectControls;
const library = projectLibrary(projectControls);

const folderPrompt = (label: string) => '<label>' + label + '<input id="folder" required autocomplete="off" placeholder="Absolute path to an existing folder"></label>' +
  '<button type="button" id="browse">Browse folders</button><div id="picker"></div>' +
  '<p>Choose a folder or enter its full path. Avoid symbolic links and <strong>..</strong> in the path.</p>';

const blueprintControls = { $, api, dialog, toast, escapeHTML, measured, icon, download, folderPrompt, setupFolderPicker,
  returnTo: (element: HTMLElement) => { returnFocus = element; } };
export type BlueprintControls = typeof blueprintControls;
blueprintView(blueprintControls);

let listRequest = 0;
async function refreshWorkflows() {
  const current = ++listRequest;
  const list = $('workflow-list');
  function replaceList(content) {
    // Check focus at render time so a delayed response cannot pull the user back.
    const active = document.activeElement;
    const focused = list.contains(active);
    const opener = list.contains(returnFocus);
    list.replaceChildren(content);
    function replacement(button) {
      return ([...list.children] as HTMLElement[]).find(row => row.dataset.workflow === button.dataset.workflow) || $('projects');
    }
    if (opener) returnFocus = replacement(returnFocus);
    if (focused) replacement(active).focus();
  }
  try {
    const [{ projects }, versions] = await Promise.all([
      api('/api/projects/list', {}), api('/api/knowledge/list', {}),
    ]);
    if (current !== listRequest) return;
    const rows = document.createDocumentFragment();
    function add(source, { id, title, issue }, status, version, review) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.workflow = source + ':' + id;
      button.onclick = review;
      const name = document.createElement('strong');
      name.textContent = title;
      const state = document.createElement('span');
      state.append(status, measured('v' + version));
      const link = document.createElement('small');
      link.textContent = issueLabel(issue);
      button.append(name, state, link);
      rows.append(button);
    }
    for (const project of projects)
      add('project', project, project.review + ' · ', project.revision, () => library.reviewProject(project.id));
    // The knowledge list is newest first, including older versions for the dialog.
    const seen = new Set();
    for (const entry of versions) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      add('knowledge', entry, 'Approved · Knowledge base ', entry.version, () => knowledgeDialog(false, entry.id));
    }
    replaceList(rows.childElementCount ? rows : 'No saved workflows yet.');
  } catch {
    if (current === listRequest) replaceList('Could not load saved workflows.');
  }
}
$('save').onclick = () => {
  const saved = { format: 'casewright/v1', ...snapshot() };
  const source = JSON.stringify(saved, null, 2) + '\n';
  if (new Blob([source]).size > 250000 || saved.notes.length > 24000)
    return toast('Plan too large to reopen. Split it into smaller scenarios.');
  download(source, '.json');
  library.markDownloaded();
};
$('export').onclick = () => {
  if (token) download(code, '.spec.ts');
};
function setupFolderPicker(selection: () => object, route = '/api/folders') {
  const input = $('folder');
  const browse = $('browse');
  const picker = $('picker');
  function closePicker() {
    picker.replaceChildren();
    browse.textContent = 'Browse folders';
    $('submit').disabled = false;
  }
  input.oninput = closePicker;
  browse.onclick = () => {
    if (picker.hasChildNodes()) closePicker();
    else openFolder(input.value || undefined);
  };

  async function openFolder(folder) {
    $('submit').disabled = true;
    input.focus();
    browse.disabled = true;
    browse.textContent = 'Close picker';
    input.readOnly = true;
    picker.replaceChildren('Loading folders…');
    $('error').textContent = '';
    try {
      const { directory, parent, children } = await api(route, { ...selection(), folder });
      const current = document.createElement('code');
      current.textContent = directory;
      const list = document.createElement('div');
      list.className = 'folder-list';
      function button(label, action) {
        const item = document.createElement('button');
        item.type = 'button';
        item.textContent = label;
        item.onclick = action;
        return item;
      }
      if (parent !== directory) list.append(button('Up one level', () => openFolder(parent)));
      for (const child of children) list.append(button(child.name, () => openFolder(child.path)));
      if (!children.length) list.append('No subfolders.');
      const choose = button('Use this folder', () => {
        input.value = directory;
        closePicker();
        input.focus();
      });
      picker.replaceChildren(current, list, choose);
      if (document.activeElement === input) choose.focus();
    } catch (error) {
      if (!picker.isConnected) return;
      closePicker();
      $('error').textContent = error.message;
    } finally {
      browse.disabled = false;
      input.readOnly = false;
    }
  }
}

$('save-spec').onclick = () => saveDialog();
$('save-suite').onclick = async () => {
  dialog('Save approved specs', '<p role="status" aria-label="Approved workflow list">Loading approved workflows…</p>');
  const marker = $('content').firstChild;
  try {
    const choices = await api('/api/save-choices', {});
    if (!marker.isConnected) return;
    if (!choices.length) {
      marker.textContent = 'Approve a workflow and save a local revision or knowledge base version first.';
      return;
    }
    dialog('Select approved workflows', '<p>Choose current approved versions to save together.</p>' +
      choices.map(({ title, source, version, id }, i) =>
        '<label class="inline"><input type="checkbox" name="workflow" value="' + i + '">' +
        escapeHTML(title) + ' · ' + (source === 'project' ? 'Project' : 'Knowledge base') +
        ' v' + version + ' · ' + escapeHTML(id.slice(0, 6)) + '</label>').join(''),
    'Choose folder', () => {
      const selected = Array.from($('content').querySelectorAll('input:checked'), input => choices[(input as HTMLInputElement).value]);
      if (!selected.length) throw new Error('Select at least one workflow.');
      saveDialog(selected);
      return false;
    });
  } catch (error) {
    if (marker.isConnected) marker.textContent = error.message;
  }
};

function saveDialog(workflows?: { source: string, id: string, version: number }[], initialFolder = '') {
  const selection = () => workflows ? { workflows } : { plan: plan(), token };
  const title = workflows ? 'Save approved specs (' + workflows.length + ')' : 'Save spec to folder';
  let pending, folder;
  const prompt = folderPrompt('Destination folder');
  dialog(title, prompt, 'Review path', async () => {
    if (!pending) {
      folder = $('folder').value;
      const review = await api('/api/spec-path', { ...selection(), folder });
      if (review.conflicts) {
        dialog('Files already exist', '<p>Nothing was written. Select one existing file to review an update separately.</p>' +
          review.paths.map((path, i) => (review.conflicts[i]
            ? '<label class="inline"><input type="radio" required name="conflict" value="' + i + '">Existing file<span class="sr-only"> ' + escapeHTML(path) + '</span></label>'
            : '') + '<code>' + escapeHTML(path) + '</code>').join(''),
        'Review update', () => {
          saveDialog([workflows[($('content').querySelector('input:checked') as HTMLInputElement).value]], folder);
          return false;
        });
        return false;
      }
      pending = review;
      $('dialog-title').textContent = pending.createProject ? 'Create a Playwright project and save?' : pending.paths.length > 1 ? 'Save these approved specs?' : 'Save this approved spec?';
      $('content').innerHTML = '<code id="destination"></code><p>Check that the test contains only synthetic data.</p>';
      $('destination').textContent = pending.paths.join('\n');
      if (pending.diff) {
        $('dialog-title').textContent = 'Replace the saved spec?';
        const changes = document.createElement('pre');
        changes.id = 'spec-diff';
        changes.tabIndex = 0;
        changes.textContent = pending.diff;
        $('content').append(changes);
      }
      if (pending.ignoreDiff) {
        $('content').insertAdjacentHTML('beforeend', '<pre id="ignore-diff" tabindex="0"></pre>');
        $('ignore-diff').textContent = pending.ignoreDiff;
        if (pending.updateIgnore) $('content').insertAdjacentHTML('beforeend',
          '<label class="inline"><input type="checkbox" id="update-ignore" required> Apply these changes to .gitignore</label>');
      }
      const additions = [...pending.files];
      if (pending.createTests) additions.push('tests/');
      if (additions.length) {
        const details = document.createElement('p');
        details.textContent = 'Studio will create ' + additions.join(', ') + ' in the selected folder before saving.';
        if (pending.createProject) details.textContent += ' No dependencies will be installed.';
        if (pending.createProject && !pending.files.includes('package.json'))
          details.textContent += ' Your package.json will stay unchanged. Add @playwright/test separately.';
        $('content').prepend(details);
      }
      if (pending.createProject) {
        $('content').insertAdjacentHTML('beforeend',
          '<fieldset id="project-browsers"><legend>Browsers for this project</legend>' +
          '<label class="inline"><input type="checkbox" value="chromium"> Chromium</label>' +
          '<label class="inline"><input type="checkbox" value="firefox"> Firefox</label>' +
          '<label class="inline"><input type="checkbox" value="webkit"> WebKit</label>' +
          '<p>Leave all unchecked to use Playwright’s default (Chromium).</p></fieldset>' +
          '<code>playwright.config.ts</code><pre id="config-preview" tabindex="0"></pre>');
        $('config-preview').textContent = pending.options[0].config;
        $('project-browsers').onchange = () => {
          const browsers = [...$('project-browsers').querySelectorAll(':checked')].map(input => (input as HTMLInputElement).value);
          const selected = pending.options.find(option => option.browsers.join() === browsers.join());
          pending.browsers = selected.browsers;
          $('config-preview').textContent = selected.config;
          if (selected.workflow) $('workflow-preview').textContent = selected.workflow.contents;
        };
      }
      if (pending.workflow) {
        $('content').insertAdjacentHTML('beforeend',
          '<label class="inline"><input id="add-workflow" type="checkbox"> Add a GitHub Actions workflow</label>' +
          '<code id="workflow-path"></code><pre id="workflow-preview" tabindex="0"></pre>' +
          '<p>Studio only saves this file. Make sure the app is reachable from GitHub Actions before you push.</p>');
        $('workflow-path').textContent = pending.workflow.path;
        $('workflow-preview').textContent = pending.workflow.contents;
      } else if (pending.createProject) {
        $('content').insertAdjacentHTML('beforeend', '<p>GitHub Actions workflow unavailable. The path is occupied or inaccessible.</p>');
      }
      if (pending.canInitGit) {
        $('content').insertAdjacentHTML('beforeend',
          '<label class="inline"><input id="init-git" type="checkbox"> Initialize a Git repository in this folder</label>' +
          '<p>You can review a local commit separately after saving.</p>');
      }
      $('submit').textContent = pending.createProject ? 'Create project and save' : pending.paths.length > 1 ? 'Save specs' : 'Save spec';
      $('dialog-title').focus();
      if (pending.diff) $('submit').textContent = pending.createProject ? 'Create project and replace spec' : 'Replace spec';
      return false;
    }
    try {
      const { commit } = await api('/api/save-spec', {
        ...selection(), confirmation: pending.confirmation, confirm: true,
        updateIgnore: Boolean(pending.updateIgnore && $('update-ignore').checked),
        addWorkflow: Boolean(pending.workflow && $('add-workflow').checked),
        initGit: pending.canInitGit && $('init-git').checked,
        createProject: pending.createProject, browsers: pending.browsers, replace: Boolean(pending.diff),
      });
      if (commit) {
        dialog('Files saved. Commit locally?',
          '<p>Only these files in ' + escapeHTML(folder) + ' will be committed. Cancel to leave them saved without committing.</p>' +
          commit.files.map(file => '<div><code>' + escapeHTML(file) + '</code></div>').join('') +
          (pending.updateIgnore ? '<p>Studio left the existing .gitignore out of this commit. Review and commit its changes separately to share the login state ignore rule.</p>' : '') +
          '<p>Commit message</p><code>' + escapeHTML(commit.message) + '</code>',
        'Commit locally', async () => {
          try {
            const { sha } = await api('/api/commit-specs', { confirmation: commit.confirmation, confirm: true });
            toast('Committed locally as ' + sha.slice(0, 8));
          } catch (error) {
            dialog('Files saved', '<p>' + escapeHTML(error.message) + '</p>');
            return false;
          }
        });
        $('cancel').focus();
        return false;
      }
      toast(pending.paths.length > 1 ? 'Saved ' + pending.paths.length + ' specs.' : 'Saved ' + pending.path);
    } catch (error) {
      pending = undefined;
      $('dialog-title').textContent = title;
      $('content').innerHTML = prompt;
      setupFolderPicker(selection);
      $('folder').value = folder;
      $('submit').textContent = 'Review path';
      throw error;
    }
  });
  setupFolderPicker(selection);
  $('folder').value = initialFolder;
}
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(code);
    toast('Test copied.');
  } catch {
    toast('Clipboard unavailable. Use Export test instead.');
  }
};
async function lintDraft(): Promise<LintFinding[]> {
  return (await api('/api/lint', { plan: plan() })).findings;
}

$('approve').onclick = async () => {
  const current = version;
  try {
    const [findings, report] = await Promise.all([lintDraft(), baselineToken ? compareDraft(plan()) : undefined]);
    if (current === version && !blueprintOpen && !$('dialog').open) reviewApproval(findings, report);
  } catch (error) {
    toast(error.message);
  }
};

async function summarizeImport(message = 'Imported as a draft.') {
  const current = version;
  try {
    const findings = await lintDraft();
    if (current !== version) return;
    const counts = ['blocker', 'warning', 'info'].map(severity => {
      const n = findings.filter(f => f.severity === severity).length;
      return n + ' ' + severity + (n === 1 || severity === 'info' ? '' : 's');
    });
    toast(message + ' ' + counts.join(', '));
  } catch {
    if (current === version) toast(message + ' Lint unavailable.');
  }
}

function reviewApproval(findings: LintFinding[], report?: GuardReport) {
  const weakened = report?.findings.filter(f => f.severity === 'weakening') ?? [];
  const blockers = findings.filter(f => f.severity === 'blocker');
  function group(title: string, items: LintFinding[]) {
    if (!items.length) return '';
    return `<h3>${title}</h3><ul class="findings">` + items.map(f => {
      const location = f.step ? 'Step ' + f.step : 'Line ' + f.line;
      const waiver = f.severity === 'blocker' ? `
        <label class="inline"><input type="checkbox" required> Waive ${escapeHTML(f.id)}</label>
        <label>Waiver reason for ${escapeHTML(f.id)} (10–500 characters)
          <input type="text" required maxlength="500" autocomplete="off">
        </label>` : '';
      return `<li tabindex="0" aria-label="${escapeHTML(f.rule)} · ${escapeHTML(location)}"><strong>${escapeHTML(f.rule)}</strong> · ${escapeHTML(location)}
        <p>${escapeHTML(f.message)}</p>${waiver}</li>`;
    }).join('') + '</ul>';
  }
  dialog(
    'Approve this version?',
    (baselineToken === null ? expiredWarning : '') +
    (/\[REDACTED\]/i.test(code)
      ? '<p>This test will use [REDACTED] literally. Studio will skip trace capture.</p>'
      : '') +
    (plan().loginStatePath ? '<p>Login state required for export · ' + escapeHTML(plan().loginStatePath) + '</p>' : '') +
    (group('Blockers', blockers) || '<p>No blockers</p>') +
    group('Warnings', findings.filter(f => f.severity === 'warning')) +
    group('Info', findings.filter(f => f.severity === 'info')) +
    '<p>Confirm that the final assertions reflect your requirement. Editing the plan later will reset approval.</p>' +
      '<label class="inline"><input id="reviewed" type="checkbox" required><span>I reviewed the steps, expected results and any open questions.</span></label>',
    'Approve version',
    async () => {
      await decisions;
      const proposal = steps.find(step => draftRecords.has(step));
      const waivers = blockers.map(({ id }, i) => ({ id, reason: reasons[i].value.trim() }));
      let data;
      try {
        data = await api('/api/approve', {
          baseline: report ? { token: baselineToken } : undefined,
          acceptWeakening: report?.weakening && $('reviewed').checked ? report.digest : undefined,
          waivers, plan: plan(), inboxId: inboxId || undefined,
          reviewed: $('reviewed').checked, recordId: draftRecords.get(proposal)?.id,
        });
      } catch (error) {
        if (!error.lint) throw error;
        reviewApproval(error.lint, report);
        $('error').textContent = 'Review the updated findings before approving.';
        return false;
      }
      draftRecords.delete(proposal);
      returnFocus = $('export');
      baselineToken = token = data.token;
      setCode(data.code, data.stepLines);
      if (missingAssertion) $('validation').textContent = 'Approved with a missing assertion waiver.';
      sync();
      toast('Approved. Your Playwright test is ready to export.');
    },
  );
  if (report) {
    $('content').prepend(guardTable(report));
    if (report.weakening) {
      const reviewed = $('reviewed');
      reviewed.className = 'accept-weakening';
      const signOff = document.createElement('strong');
      signOff.textContent = 'I accept ' + weakened.length + ' weakened or removed assertions';
      reviewed.nextElementSibling.prepend(signOff, document.createElement('br'));
    }
  }
  const reasons = $('content').querySelectorAll<HTMLInputElement>('.findings input[type=text]');
  $('content').querySelectorAll('input').forEach(input => input.addEventListener('input', syncWaivers));
  syncWaivers();
}

function syncWaivers() {
  const reasons = $('content').querySelectorAll<HTMLInputElement>('.findings input[type=text]');
  $('submit').disabled = submitting || !!$('content').querySelector('.findings input:invalid, .accept-weakening:invalid') ||
    Array.from(reasons).some(input => input.value.trim().length < 10);
}

function showHistory(result, history) {
  if (!history) return;
  if (history.issue) refreshWorkflows();
  const { repo, path, pull, issue, status } = history;
  result.append('\nGitHub · ');
  if (status === 'unconfigured') {
    result.append('No matching pull request or issue found. History is not configured for this target.');
    return;
  }
  function link(repository, type, id, label) {
    const anchor = document.createElement('a');
    anchor.href = 'https://github.com/' + repository + '/' + type + '/' + id;
    anchor.textContent = label + ' #' + id;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    result.append(anchor);
  }
  result.append(repo + ' · ' + path + ' · ');
  if (!pull) {
    result.append(status === 'unavailable' ? 'History unavailable.' : 'No matching pull request or issue found.');
    return;
  }
  link(repo, 'pull', pull, 'Pull request');
  result.append(' · ');
  if (issue) link(issue.repo, 'issues', issue.number, issue.repo === repo ? 'Issue' : issue.repo + ' issue');
  else result.append(status === 'unavailable' ? 'Issue lookup unavailable.' : 'No matching issue found.');
}

function showTrace(result, run, label = '') {
  if (!run.trace) {
    if (run.traceSkipReason) result.append('\n' + label + run.traceSkipReason);
    else if (run.trace === null) result.append('\n' + label + 'Trace unavailable.');
    return;
  }
  const link = document.createElement('a');
  link.href = '/api/traces/' + encodeURIComponent(run.trace);
  link.download = '';
  link.textContent = label + 'Download trace';
  result.append('\n', link);
  if (!run.passed) showSnapshots(result, link.href, label, run);
}

async function showSnapshots(result, trace, label, run) {
  const section = document.createElement('div');
  section.className = 'snapshots';
  section.textContent = label + 'Loading page snapshots…';
  result.append(section);
  try {
    const response = await fetch(trace + '/snapshots');
    if (!response.ok) throw new Error();
    const { before, after, candidates } = await response.json();
    section.replaceChildren();
    if (run.cause === 'target not found' && candidates?.length) {
      const heading = document.createElement('strong');
      heading.textContent = label + 'Candidate locators for review';
      const list = document.createElement('ol');
      for (const locator of candidates) {
        const item = document.createElement('li');
        item.textContent = JSON.stringify(locator);
        list.append(item);
      }
      section.append(heading, list);
      if (run.failedStep) {
        const request = document.createElement('button');
        request.type = 'button';
        const remote = info.agentProvider === 'openai';
        request.textContent = remote ? 'Ask OpenAI for a repair' : 'Ask mock agent for a repair';
        const controls = $('repair-template').content.cloneNode(true) as DocumentFragment;
        const select = controls.querySelector('select');
        const suggest = controls.querySelector('button');
        const available = (info.adapters as AdapterInfo[]).filter(adapter => adapter.available);
        for (const adapter of available) select.add(new Option(adapter.label, adapter.id));
        request.onclick = () => reviewRepair(request);
        suggest.onclick = () => reviewRepair(suggest, available[select.selectedIndex]);
        section.append(request, controls);

        async function reviewRepair(button: HTMLButtonElement, adapter?: AdapterInfo) {
          if (busy) return toast('Finish the current action first.');
          const consent = adapter?.remote ?? remote;
          if (consent && !window.confirm('Send the action and ranked candidate indexes, locator types and roles to ' +
              (adapter?.label ?? 'OpenAI') + ' for one repair proposal? API charges may apply.')) return;
          const approved = token;
          button.disabled = true;
          try {
            const input = { plan: plan(), token, trace: run.trace, consent };
            const draft = adapter
              ? await api('/api/heal', { ...input, adapter: adapter.id })
              : await api('/api/repair', { ...input, agentProvider: info.agentProvider });
            if (draft.status === 'unavailable') return toast('No repair available.');
            if (!request.isConnected || token !== approved || busy || blueprintOpen || $('dialog').open)
              return decide(draft.recordId, 'discarded');
            if (draft.status === 'refused') return toast('The agent declined to suggest a locator.');
            const locator = candidates[draft.index];
            if (!locator || draft.stepIndex !== run.failedStep - 1 ||
                (adapter && (draft.status !== 'draft' || draft.diff?.stepIndex !== draft.stepIndex ||
                  JSON.stringify(draft.diff.after) !== JSON.stringify(locator))) ||
                JSON.stringify(locator) !== JSON.stringify(draft.plan.steps[draft.stepIndex].locator))
              throw new Error('The proposed locator does not match the listed candidate.');
            let added = false;
            $('dialog').addEventListener('close', () => {
              if (!added) decide(draft.recordId, 'discarded');
            }, { once: true });
            dialog('Replace the locator for step ' + run.failedStep + '?',
              '<p>Review the proposed change. Loading this draft resets approval.</p><pre></pre>',
              'Load repair as draft', () => {
                if (token !== approved || busy) throw new Error('Review the run again.');
                rememberEdit();
                steps[draft.stepIndex] = { ...steps[draft.stepIndex], locator } as Step;
                renderSteps();
                added = true;
                addedDraft(draft.recordId, steps[draft.stepIndex]);
              });
            const diff = $('content').querySelector('pre');
            if (adapter) {
              $('cancel').textContent = 'Dismiss';
              diff.setAttribute('role', 'status');
              diff.textContent = 'Before ' + JSON.stringify(steps[draft.stepIndex].locator) +
                '\nAfter ' + JSON.stringify(draft.diff.after);
            } else diff.textContent = 'From ' + JSON.stringify(steps[draft.stepIndex].locator) +
              '\nTo candidate ' + (draft.index + 1) + ' · ' + JSON.stringify(locator);
          } catch (error) {
            toast(error.message);
          } finally {
            button.disabled = false;
          }
        }
      }
    }
    for (const [title, content] of [['Before', before], ['After', after]]) {
      const heading = document.createElement('strong');
      heading.textContent = label + title + ' failed step';
      const view = document.createElement('pre');
      view.textContent = content;
      section.append(heading, view);
    }
  } catch {
    section.textContent = label + 'Page snapshots unavailable.';
  }
}

function runMessage(run) {
  return run.passed ? run.message : run.message + ' · Cause: ' + (run.cause || 'unknown');
}

function offerChecks(suggestions) {
  $('review-checks')?.remove();
  $('rank-checks')?.remove();
  if (!suggestions?.length) return;
  const current = version;
  const button = document.createElement('button');
  button.id = 'review-checks';
  button.textContent = suggestions.length === 1 ? 'Review missing check' : 'Review missing checks';
  function review(suggestions, fallback = false) {
    if (busy) return toast('Finish the current action first.');
    const choices = suggestions.map(({ afterStep, assertion }) => {
      const label = assertion.action === 'count' ? 'List item count' : 'Alert text';
      return '<label class="inline"><input type="checkbox"> After step ' + afterStep +
        ' · ' + label + ' equals “' + escapeHTML(assertion.value) + '”</label>';
    });
    dialog('Review missing checks',
      (fallback ? '<p>Ranking was unavailable. Showing all observed checks in their original order.</p>' : '') +
      '<p>Choose checks from the healthy run. Adding them resets approval.</p>' + choices.join(''),
      'Add to draft', () => {
        if (busy || version !== current || !token) throw new Error('Review the run again.');
        const inputs = $('content').querySelectorAll('input');
        const selected = suggestions.filter((_, i) => inputs[i].checked);
        if (!selected.length) throw new Error('Choose at least one check.');
        if (steps.length + selected.length > maxSteps) throw new Error('A plan can have at most 80 steps.');
        rememberEdit();
        // Insert backwards so each position still refers to the approved version.
        for (const { afterStep, assertion } of selected.sort((a, b) => a.afterStep - b.afterStep).reverse())
          steps.splice(afterStep, 0, assertion);
        renderSteps();
      });
  }
  button.onclick = () => review(suggestions);
  $('comparison-actions').append(button);
  const { enabled, origin, model } = info.provider;
  const requirement = $('goal').value;
  if (!enabled || !requirement.trim()) return;
  const rank = document.createElement('button');
  rank.id = 'rank-checks';
  rank.textContent = 'Rank checks with model';
  rank.onclick = () => {
    if (busy) return toast('Finish the current action first.');
    const payload = { requirement, suggestions };
    dialog('Review model request',
      '<p>Send only this requirement and these observed checks to ' + escapeHTML(origin) +
      ' using ' + escapeHTML(model) + '? Your provider may log or charge for this request. ' +
      'The model can reorder or omit checks. The full list stays available.</p><code>' +
      escapeHTML(JSON.stringify(payload, null, 2)) + '</code>',
      'Send and rank', async () => {
        if (busy || version !== current || !token) throw new Error('Review the run again.');
        $('submit').textContent = 'Ranking…';
        let result;
        try {
          result = await api('/api/rank', { plan: plan(), token, ...payload, consent: true });
        } catch (error) {
          $('submit').textContent = 'Send and rank';
          throw error;
        }
        if (version !== current) return;
        if (!result.suggestions.length) {
          toast('No checks ranked as relevant. You can still review all checks.');
          return;
        }
        review(result.suggestions, !result.ranked);
        return false;
      });
  };
  $('comparison-actions').append(rank);
}

function runEnvironment({ browser, viewport, screenSize }) {
  if (!viewport) return browser;
  const label = screenSize === 'mobile' ? 'Mobile' : 'Desktop';
  return browser + ' · ' + label + ' (' + viewport.width + ' × ' + viewport.height + ')';
}

function showComparison(result, data) {
  result.className = 'result ' + (data.outcome === 'difference' ? 'ok' : 'fail');
  const describe = (label, run) => [label + (run.passed ? ' · Passed · ' : ' · Failed · '),
    seconds(run.durationMs), ' · ' + runMessage(run) + '\n'];
  result.replaceChildren(
    runEnvironment(data) + '\n',
    ...describe('Healthy', data.healthy),
    ...describe('Faulty', data.faulty),
    data.advice,
  );
  for (const [label, run] of [['Healthy', data.healthy], ['Faulty', data.faulty]]) {
    if (run.review) showScreenshotReview(result, run, data, label);
  }
  showTrace(result, data.healthy, 'Healthy · ');
  showTrace(result, data.faulty, 'Faulty · ');
  showHistory(result, data.history);
  function offer(label, action) {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = action;
    $('comparison-actions').append(button);
    return button;
  }
  offerChecks(data.suggestions);
  if (data.mockAvailable) {
    const current = version;
    const remote = info.agentProvider === 'openai';
    offer(remote ? 'Try OpenAI agent' : 'Try mock agent', () => dialog(
      remote ? 'Request a draft from OpenAI?' : 'Request a draft from the mock agent?',
      (remote ? '<p>Send only this observation to OpenAI. API charges may apply.</p>'
        : '<p>The local mock receives only this observation. No network request or API key is needed.</p>') +
        '<code>' + escapeHTML(data.advice) + '</code>' +
        '<p>This uses the comparison’s one revision request. A new draft resets approval.</p>',
      'Request draft',
      async () => {
        let draft;
        try {
          draft = await api('/api/agent', { plan: plan(), token, consent: true, agentProvider: info.agentProvider });
        } catch (error) {
          if (error.revisionConsumed) finishRevision();
          throw error;
        }
        if (version !== current) return decide(draft.recordId, 'discarded');
        finishRevision();
        if (draft.status === 'refused') return toast('The agent declined to suggest a check.');
        rememberEdit();
        steps = draft.plan.steps;
        renderSteps();
        addedDraft(draft.recordId, steps.at(-1));
        toast('Review the new driver count assertion before approving.');
      },
    )).id = 'mock-agent';
  }
  if (data.outcome === 'missed' && info.provider.enabled)
    offer('Suggest assertions with AI', () => model(data.advice)).id = 'suggest-assertions';
}

$('evaluate').onclick = () => {
  if (!token || busy || $('evaluate').disabled) return;
  if (!$('eval-k').reportValidity()) return;
  const k = $('eval-k').valueAsNumber;
  const target = $('eval-target').value;
  if (target === 'local') confirmLocalRun(k);
  if (target === 'demo') void runApplication({ plan: plan(), token, k, target });
};

function showEvalReport(result: HTMLElement, report: EvalReport) {
  const duration = report.durationMs;
  const lines: (string | Node)[][] = [
    [(report.cancelled ? 'Evaluation cancelled · ' : '') + report.attempts.length +
      (report.attempts.length === 1 ? ' attempt' : ' attempts')],
    [report.passes + (report.passes === 1 ? ' pass' : ' passes') + ' · ' + report.failures +
      (report.failures === 1 ? ' failure' : ' failures') + ' · Pass rate: ' + Math.round(report.passRate * 100) + '%'],
    ['pass@k: ' + (report.passAtK ? 'yes' : 'no') + ' · Flaky: ' + (report.flaky ? 'yes' : 'no')],
    duration ? ['Duration (ms): min ', measured(duration.min), ' · median ', measured(duration.median),
      ' · max ', measured(duration.max), ' · mean ', measured(duration.mean)] : ['Duration unavailable'],
    ['Slow attempts: ', ...(report.slowAttempts.length
      ? report.slowAttempts.flatMap((attempt, i) => i ? [', ', measured(attempt)] : [measured(attempt)])
      : ['none'])],
    ['HTTP errors: ' + report.httpErrors.responses + ' · Page errors: ' + report.pageErrors.total],
    ...report.attempts.map(a => ['Attempt ', measured(a.attempt), ': ' + (a.passed ? 'pass' :
      'fail · Failed step: ' + (a.failedStep ?? 'unknown') + ' · Cause: ' + (a.cause ?? 'unknown'))]),
  ];
  result.replaceChildren(...lines.map(line => {
    const entry = document.createElement('div');
    entry.append(...line);
    return entry;
  }));
}

let deliverySession = 0;
function openDelivery(proofId: string, destinations: string[]) {
  const session = ++deliverySession;
  const modal = $('send-dialog');
  const select = $('delivery-destination');
  const review = $('review-summary');
  const preview = $('delivery-text');
  const send = $('deliver-summary');
  const status = $('delivery-status');
  const alert = $('delivery-error');
  select.replaceChildren(...destinations.map(ref => new Option(ref, ref)));
  review.disabled = !destinations.length;
  select.disabled = false;
  function reset() {
    preview.hidden = send.hidden = true;
    send.onclick = null;
    preview.textContent = status.textContent = alert.textContent = '';
  }
  reset();
  select.onchange = reset;
  async function run(action: () => Promise<void>) {
    review.disabled = select.disabled = send.disabled = true;
    try {
      await action();
    } catch (error) {
      if (session === deliverySession) alert.textContent = error.message;
    } finally {
      if (session === deliverySession) {
        review.disabled = select.disabled = send.disabled = false;
        send.hidden = !send.onclick;
      }
    }
  }
  review.onclick = () => run(async () => {
    reset();
    const destination = select.value;
    const { confirmation, text } = await api('/api/integrations/deliver-confirm', { proofId, destination });
    if (session !== deliverySession || !modal.open) return;
    preview.textContent = text;
    preview.hidden = false;
    send.textContent = 'Send to ' + destination;
    send.onclick = () => run(async () => {
      send.onclick = null;
      await api('/api/integrations/deliver', { confirmation, proofId, destination, confirm: true });
      if (session === deliverySession) status.textContent = 'Sent to ' + destination + '.';
    });
  });
  modal.showModal();
}

function showProof({ id, verdict, markdown, scrub }: {
  id: string; verdict: ProofVerdict; markdown: string; scrub: ProofScrubSummary;
}) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('Invalid proof ID.');
  dialog('Proof pack',
    '<strong id="proof-status"></strong><p id="proof-counts"></p>' +
    '<h3>Bundle downloads</h3><div id="proof-files"></div>' +
    '<h3>Flagged screenshots</h3><p>Check images in the trace too. Text scrubbing cannot hide sensitive pixels.</p>' +
    '<ul id="proof-flags"></ul>' +
    '<h3>PR summary</h3><pre tabindex="0" id="proof-summary"></pre>' +
    '<label class="inline"><input type="checkbox" id="proof-reviewed"> I reviewed every flagged screenshot</label>' +
    '<button type="button" id="copy-proof" disabled>Copy PR summary</button>' +
    '<button type="button" id="send-summary" hidden disabled>Send summary…</button>' +
    '<p role="status" id="proof-message"></p>');
  $('proof-status').textContent = verdict.verdict.charAt(0).toUpperCase() + verdict.verdict.slice(1);
  $('proof-counts').textContent = 'Redactions: ' +
    (Object.entries(verdict.redactions).map(([kind, count]) => kind + ': ' + count).join(', ') || '0');
  const bundle = $('proof-files');
  const flags = $('proof-flags');
  const screenshot = /^screenshots\/\d{2}\.(png|jpeg)$/;
  for (const file of verdict.files) {
    if (!['trace.zip', 'summary.md', 'verdict.json', 'scrub-report.json'].includes(file) && !screenshot.test(file)) continue;
    const link = document.createElement('a');
    link.href = '/api/proof/' + id + '/' + file;
    link.download = '';
    link.textContent = file;
    if (screenshot.test(file)) {
      const image = document.createElement('img');
      image.src = link.pathname;
      image.alt = 'Preview of ' + file;
      link.prepend(image);
    }
    bundle.append(link);
  }
  for (const flag of scrub.flagged) {
    if (flag.reason !== 'screenshot') continue;
    const item = document.createElement('li');
    item.textContent = (screenshot.test(flag.path) ? '' : 'trace.zip · ') + flag.path;
    flags.append(item);
  }
  if (!flags.childElementCount) flags.replaceWith('None');
  $('proof-summary').textContent = markdown;
  const review = $('proof-reviewed');
  const copy = $('copy-proof');
  const send = $('send-summary');
  review.onchange = () => { copy.disabled = send.disabled = !review.checked; };
  if (info.integration) {
    send.hidden = false;
    send.onclick = () => {
      if (!review.checked) return;
      openDelivery(id, info.integration.destinations);
    };
  }
  const message = $('proof-message');
  copy.onclick = async () => {
    if (!review.checked) return;
    try {
      await navigator.clipboard.writeText(markdown);
      message.textContent = 'PR summary copied.';
    } catch {
      message.textContent = 'Clipboard unavailable. Select the summary and copy it manually.';
    }
  };
}

$('request-proof').onclick = async () => {
  if (!token || busy) return;
  const input = { plan: plan(), token };
  busy = true;
  sync();
  try {
    const offer = await api('/api/proof-confirm', input);
    if (token !== input.token || $('dialog').open) return;
    dialog('Request proof?',
      '<p>Run <strong id="proof-title"></strong> once in desktop Chromium against <code>' +
      escapeHTML(offer.target) + '</code> (plan <code>' + escapeHTML(offer.planDigest.slice(0, 12)) +
      '</code>). This can change application data.</p>' +
      '<p>Write to <code>~/.casewright/proof/&lt;id&gt;/</code> including ' + escapeHTML(offer.files.join(', ')) + '.</p>' +
      '<label>Environment variable names to scrub (optional, comma separated)' +
      '<input id="scrub-env" autocomplete="off" placeholder="API_KEY, TEST_PASSWORD"></label>' +
      '<p>Enter names only. Never paste secret values.</p>',
      'Run proof', async () => {
        if (busy || token !== input.token) throw new Error('Review the plan again.');
        const scrubEnv = $('scrub-env').value.split(',').map(name => name.trim()).filter(Boolean);
        if (scrubEnv.length > 32 || scrubEnv.some(name => !/^[A-Z][A-Z0-9_]{1,63}$/.test(name)))
          throw new Error('Use up to 32 names of 2–64 uppercase letters, digits or underscores starting with a letter.');
        busy = true;
        sync();
        try {
          showProof(await api('/api/proof', { ...input, confirmation: offer.confirmation, scrubEnv }));
          return false;
        } finally {
          busy = false;
          sync();
        }
      });
    $('proof-title').textContent = input.plan.title;
  } catch (error) {
    toast(error.message);
  } finally {
    busy = false;
    sync();
  }
};

$('run-local').onclick = () => confirmLocalRun();

function confirmLocalRun(k?: number) {
  const input = { plan: plan(), token, confirm: true };
  const options = k === undefined
    ? { browser: $('run-browser').value, screenSize: $('run-screen').value }
    : { k, target: 'local' };
  dialog(
    'Run against this local app?',
    '<code id="run-target"></code><p>This can change application data. Use a disposable test environment. Cancelling cannot undo actions already taken.</p>' +
      '<label class="inline"><input type="checkbox" required> I control this test app and authorize this run.</label>',
    'Start run',
    async () => {
      const { confirmation } = await api('/api/local-confirm', input);
      if (busy || token !== input.token) throw new Error('Review the run again.');
      returnFocus = $('cancel-local');
      void runApplication({ ...input, ...options, confirmation });
    },
  );
  $('run-target').textContent = input.plan.url +
    (k ? ' · Attempts: ' + k : '') +
    (input.plan.rows?.length ? ' · All ' + input.plan.rows.length + ' data rows' : '');
}

$('delete-baselines').onclick = () => {
  dialog('Delete local baselines?', '<p>Remove every saved screenshot for this exact plan across all browsers, screen sizes and rows?</p>',
    'Delete baselines', async () => {
      await api('/api/baseline', { plan: plan(), token, action: 'delete', confirm: true });
      $('report').replaceChildren();
      toast('Local baselines deleted.');
    });
};

function screenshotDifference(before, after) {
  const canvas = document.createElement('canvas');
  const width = Math.max(before.naturalWidth, after.naturalWidth);
  const height = Math.max(before.naturalHeight, after.naturalHeight);
  if (width * height > 16_000_000) throw new Error('Comparison too large.');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  function pixels(image) {
    context.clearRect(0, 0, width, height);
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, height);
  }
  const old = pixels(before).data;
  const output = pixels(after);
  const next = output.data;
  for (let i = 0; i < next.length; i += 4) {
    const changed = old[i] !== next[i] || old[i + 1] !== next[i + 1] ||
      old[i + 2] !== next[i + 2] || old[i + 3] !== next[i + 3];
    const shade = 180 + (next[i] + next[i + 1] + next[i + 2]) / 12;
    next[i] = changed ? 225 : shade;
    next[i + 1] = changed ? 0 : shade;
    next[i + 2] = changed ? 80 : shade;
    next[i + 3] = 255;
  }
  context.putImageData(output, 0, 0);
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Difference');
  return canvas;
}

function showScreenshotReview(parent, data, environment, label = data.name) {
  const result = document.createElement('div');
  parent.append(result);
  const { id, image, name, baseline } = data.review;
  const input = { plan: plan(), token, id };
  result.className = baseline ? 'result fail' : 'result';
  const heading = (label ? label + ' · ' : '') + 'Step ' + data.failedStep + ' · ' +
    name + ' · ' + runEnvironment(environment);
  result.textContent = heading + (baseline ? '\nFailed · Screenshot differs from baseline.' :
    '\nReview this screenshot before saving it locally.');
  const images = document.createElement('div');
  if (baseline) images.className = 'screenshot-comparison';
  function capture(title, source) {
    const img = new Image();
    img.alt = title + ' for ' + name;
    img.src = 'data:image/png;base64,' + source;
    const panel = document.createElement('div');
    panel.append(title, img);
    images.append(panel);
    return img;
  }
  const before = baseline && capture('Baseline', baseline);
  const after = capture('New image', image);
  const save = document.createElement('button');
  save.textContent = baseline ? 'Replace baseline…' : 'Save baseline';
  save.disabled = true;
  Promise.all([before?.decode(), after.decode()]).then(() => {
    if (before) {
      const diff = document.createElement('div');
      diff.append('Difference · Changed pixels in pink', screenshotDifference(before, after));
      images.append(diff);
    }
    save.disabled = false;
  }).catch(() => images.append('Unable to display the complete review. Run again.'));
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  async function decide(action) {
    if (busy || token !== input.token) return;
    save.disabled = cancel.disabled = true;
    try {
      await api('/api/baseline', { ...input, action, confirm: action !== 'cancel' });
      if (baseline) {
        result.textContent = heading + '\nFailed · ' + (action === 'replace'
          ? 'Baseline replaced locally. Run again to compare.'
          : 'Review cancelled. Baseline unchanged.');
      } else {
        result.textContent = action === 'save'
          ? 'Baseline saved locally for ' + name + '. Run again to compare.'
          : 'Review cancelled. No baseline saved.';
      }
    } catch (error) {
      result.textContent = error.message;
    }
  }
  save.onclick = () => baseline
    ? dialog('Replace saved baseline?', '<p>Use the new image for ' + escapeHTML(name) +
        ' in future runs of this configuration? The previous image will be overwritten.</p>',
      'Confirm replacement', () => decide('replace'))
    : decide('save');
  cancel.onclick = () => decide('cancel');
  result.append(images, save, cancel);
}

function showLocalReport(result, data, environment) {
  if (data.review && !data.review.baseline) return showScreenshotReview(result, data, environment);
  result.className = 'result ' + (data.passed ? 'ok' : 'fail');
  result.replaceChildren(
    (data.name ?? 'Local app') + ' · ' + (data.passed ? 'Passed' : 'Failed'),
    ...(data.durationMs == null ? [] : [' · ', seconds(data.durationMs)]),
    ' · ' + runEnvironment(environment) + '\n' + runMessage(data),
  );
  for (const { rule, impact, count } of data.violations ?? []) {
    result.append('\n' + rule + ' · ' + impact + ' · ' + count + (count === 1 ? ' element' : ' elements'));
  }
  if (data.requests.length) {
    const lines = data.requests.map(({ method, path, status, step }) =>
      (step === null ? 'Navigation' : 'Step ' + step) + ' · ' +
      method + ' ' + path + ' · ' + (status ?? 'No response'));
    if (data.omitted) lines.push(data.omitted + ' more requests omitted.');
    result.append('\n\nLocal requests\n' + lines.join('\n'));
  }
  if (data.review) showScreenshotReview(result, data, environment);
  showTrace(result, data);
}

async function runApplication(input) {
  const current = version;
  const cancel = $('cancel-local');
  const result = document.createElement('div');
  busy = true;
  sync();
  result.className = 'result';
  result.textContent = input.k !== undefined ? 'Evaluating…' : 'Local app · Launching Chromium…';
  $('report').append(result);
  cancel.hidden = false;
  cancel.disabled = false;
  cancel.onclick = async () => {
    cancel.disabled = true;
    try {
      await api('/api/cancel', { token: input.token });
    } catch (error) {
      toast(error.message);
      cancel.disabled = false;
    }
  };
  try {
    if (input.k !== undefined) {
      const { report } = await api('/api/eval', input);
      if (current === version) showEvalReport(result, report);
      return;
    }
    const data = await api('/api/local', input);
    if (current !== version) return;
    showDetails(data);
    if (data.rows) {
      result.textContent = (data.cancelled ? 'Run cancelled' : 'Local app') +
        ' · ' + data.rows.length + ' of ' + input.plan.rows.length + ' rows completed';
      for (const row of data.rows) {
        const entry = document.createElement('div');
        result.append(entry);
        showLocalReport(entry, row, data);
      }
    } else {
      result.replaceChildren();
      showLocalReport(result, data, data);
    }
    showHistory(result, data.history);
  } catch (error) {
    result.className = 'result fail';
    result.textContent = error.message;
  } finally {
    if (document.activeElement === cancel || document.activeElement === document.body) $('report').focus();
    cancel.hidden = true;
    busy = false;
    sync();
  }
}

async function run(faulty, compare = false) {
  if (!token || busy) return;
  const current = version,
    browser = $('run-browser').value,
    screenSize = $('run-screen').value,
    target = compare ? 'Both builds' : faulty ? 'Faulty' : 'Healthy',
    button = $(compare ? 'compare' : faulty ? 'bad' : 'good'),
    original = button.innerHTML;
  busy = true;
  sync();
  button.textContent = 'Running…';
  const result = document.createElement('div');
  result.className = 'result';
  result.textContent = target + ' · Launching ' + $('run-browser').selectedOptions[0].text + '…';
  if (compare) {
    $('report').replaceChildren();
    $('comparison-actions').replaceChildren();
  }
  if (!compare && !faulty) offerChecks([]);
  $('report').append(result);
  $('report').focus();
  try {
    const data = compare
      ? await api('/api/compare', { plan: plan(), token, browser, screenSize })
      : await api('/api/run', { plan: plan(), token, faulty, browser, screenSize });
    if (current !== version) return;
    showDetails(data);
    if (data.review && !data.review.baseline) {
      result.replaceChildren();
      return showScreenshotReview(result, data, data, target);
    }
    if (compare) return showComparison(result, data);
    result.className = 'result ' + (data.passed ? 'ok' : 'fail');
    result.replaceChildren(
      target + ' · ' + (data.passed ? 'Passed' : 'Failed') + ' · ',
      seconds(data.durationMs),
      ' · ' + runEnvironment(data) + '\n' + runMessage(data),
    );
    if (data.review) showScreenshotReview(result, data, data, target);
    if (!faulty) offerChecks(data.suggestions);
    showTrace(result, data);
    showHistory(result, data.history);
  } catch (e) {
    result.className = 'result fail';
    result.textContent = e.message;
  } finally {
    busy = false;
    button.innerHTML = original;
    sync();
  }
}

// Keep a claimed proposal in this tab if a dialog or run started during the request.
let pendingProposal: { plan: Plan, id: string } | undefined;
function editorAvailable() {
  return !document.hidden && !busy && !submitting && !blueprintOpen && !$('dialog').open &&
    !$('record-status').classList.contains('active');
}

async function checkProposals() {
  try {
    if (!editorAvailable()) return;
    if (!pendingProposal) {
      const { plan, id, pending } = await api('/api/proposals/take', {});
      showPendingCount(pending);
      if (plan) pendingProposal = { plan, id };
    }
    if (!pendingProposal || !editorAvailable()) return;
    const draft = pendingProposal;
    // Preserve automatic delivery for title-only proposals.
    const current = version;
    const changed = JSON.stringify([steps, rows]) !== JSON.stringify([draft.plan.steps, draft.plan.rows ?? []]);
    const report = baselineToken && changed ? await compareDraft(draft.plan) : undefined;
    if (!editorAvailable() || current !== version) return;
    pendingProposal = undefined;
    const open = () => {
      if (!report && baselineToken !== null) return loadInboxDraft(draft);
      reviewDraft(draft, report);
      return false;
    };
    if (library.dirty()) confirmDraft(open);
    else open();
  } catch {
    // Studio may be temporarily offline. Retry without interrupting editing.
  } finally {
    setTimeout(checkProposals, 2000);
  }
}

$('compare').onclick = () => run(false, true);
$('bad').onclick = () => run(true);
$('good').onclick = () => run(false);
try {
  [info, sample] = await Promise.all([api('/api/info'), api('/sample.json')]);
  if (info.integration) {
    $('import-issue').hidden = false;
    $('import-issue').onclick = openImport;
  }
  // Studio always listens on loopback. A trusted origin means this page came through the private proxy.
  $('access').append(location.origin === info.studioOrigin ? 'Loopback' : 'Private HTTPS');
  $('access').hidden = false;
  $('mode').textContent = info.agentProvider === 'openai' ? 'OpenAI agent enabled' : info.provider.enabled ? 'Model configured' : 'Local mode';
  $('connection').setAttribute('aria-label', $('mode').textContent + ' · Model settings');
  example();
  refreshWorkflows();
  checkProposals();
} catch {
  $('preview').textContent = 'Start the local server with npm start and refresh this page.';
}

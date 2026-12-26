import type { Blueprint, BlueprintFinding } from '../src/blueprint.js';
import type { ScaffoldFile } from '../src/scaffold.js';
import type { Checks, CheckResult } from '../src/scaffold-checks.js';
import type { BlueprintControls } from './app.js';

type Review = { blueprint: Blueprint, findings: BlueprintFinding[], digest: string, questions?: string[], warnings?: string[] };
type Choice = { source: string, id: string, version: number, title: string };
type Item = { id: string, [key: string]: any };
/** Finds an item's list in any copy of the blueprint. */
type ListOf = (blueprint: Blueprint) => Item[];

const references = ['components', 'tools', 'skills', 'guardrails'] as const;
type Field = { key: string, label: string } & (
  | { type: 'id' } | { type: 'inputs' } | { type: 'covers' }
  | { type: 'line' | 'text' | 'lines', max: number }
  | { type: 'choice', options: string[] }
  | { type: 'references', from: typeof references[number] });
type Kind = { noun: string, fields: Field[], detail: (item: Item) => string };

const idField: Field = { key: 'id', label: 'ID', type: 'id' };
const summary: Field = { key: 'summary', label: 'Summary', type: 'text', max: 500 };
const kindOf = (...options: string[]): Field => ({ key: 'kind', label: 'Kind', type: 'choice', options });
const about: Field[] = [
  { key: 'title', label: 'Title', type: 'line', max: 160 },
  { key: 'target', label: 'Target', type: 'text', max: 1000 },
];
const kinds = {
  components: {
    noun: 'component', detail: item => item.id + ' · ' + item.kind,
    fields: [idField, { key: 'name', label: 'Name', type: 'line', max: 160 },
      kindOf('interface', 'service', 'data', 'workflow', 'integration'), summary],
  },
  agents: {
    noun: 'agent', detail: item => item.role,
    fields: [idField, { key: 'role', label: 'Role', type: 'text', max: 500 },
      ...references.map(from => ({ key: from, label: from[0].toUpperCase() + from.slice(1), type: 'references', from }) as const)],
  },
  servers: { noun: 'server', detail: item => item.kind, fields: [idField, kindOf('scaffold', 'existing')] },
  tools: {
    noun: 'tool', detail: item => item.effect + ' · ' + item.summary,
    fields: [idField, summary, { key: 'effect', label: 'Effect', type: 'choice', options: ['read', 'write'] },
      { key: 'inputs', label: 'Inputs', type: 'inputs' }],
  },
  skills: {
    noun: 'skill', detail: item => item.description,
    fields: [idField, { key: 'description', label: 'Description', type: 'text', max: 1024 },
      { key: 'instructions', label: 'Instructions', type: 'lines', max: 20_000 }],
  },
  guardrails: {
    noun: 'guardrail', detail: item => item.kind + ' · ' + item.rule,
    fields: [idField, kindOf('human-approval', 'input-validation', 'data-handling', 'scope'),
      { key: 'rule', label: 'Rule', type: 'text', max: 1000 }],
  },
  seams: {
    noun: 'seam', detail: item => item.kind + ' · covers ' + item.covers,
    fields: [idField, { key: 'covers', label: 'Covers', type: 'covers' }, kindOf('contract', 'behavior'),
      ...['Given', 'When', 'Then'].map(label => ({ key: label.toLowerCase(), label, type: 'text', max: 1000 }) as const)],
  },
} satisfies Record<string, Kind>;

const headings = {
  components: 'Components', agents: 'Agents', servers: 'Servers and tools',
  skills: 'Skills', guardrails: 'Guardrails', seams: 'Seams',
};
type Section = keyof typeof headings;

const idsOf = (items: { id: string }[]) => items.map(item => item.id);
const toolsOf = (blueprint: Blueprint) => blueprint.servers.flatMap(server => server.tools);
const coverable = (blueprint: Blueprint) => idsOf([blueprint.components, blueprint.agents, toolsOf(blueprint),
  blueprint.skills, blueprint.guardrails].flat());
const allIds = (blueprint: Blueprint) => [...coverable(blueprint), ...idsOf(blueprint.servers), ...idsOf(blueprint.seams)];
const plural = (count: number, noun: string) => count + ' ' + noun + (count === 1 ? '' : 's');

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function parseInputs(source: string) {
  return source.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const match = /^([a-z0-9-]+)\s*:\s*(string|number|boolean)$/.exec(line);
    if (!match) throw new Error('Write each input as name: string, number or boolean. Check “' + line + '”.');
    return { id: match[1], type: match[2] };
  });
}

/** Builds one labelled control and a function that reads its value. */
function control(field: Field, value: any, blueprint?: Blueprint): { node: HTMLElement, read: () => unknown } {
  if (field.type === 'references') {
    const node = element('fieldset', '', 'references');
    const ids: string[] = idsOf(field.from === 'tools' ? toolsOf(blueprint) : blueprint[field.from]);
    const boxes = ids.map(id => {
      const label = element('label', '', 'inline'), box = element('input');
      box.type = 'checkbox';
      box.value = id;
      box.checked = Boolean(value?.includes(id));
      label.append(box, id);
      return { box, label };
    });
    node.append(element('legend', field.label),
      ...(boxes.length ? boxes.map(({ label }) => label) : [element('p', 'No ' + field.from + ' yet.')]));
    // Keep the existing order, because it is part of the approved version.
    const read = () => {
      const checked = boxes.filter(({ box }) => box.checked).map(({ box }) => box.value);
      const kept = (value ?? []).filter((id: string) => checked.includes(id));
      return [...kept, ...checked.filter(id => !kept.includes(id))];
    };
    return { node, read };
  }

  const node = element('label', field.label);
  if (field.type === 'choice' || field.type === 'covers') {
    const select = element('select');
    if (field.type === 'covers') select.add(new Option('Choose an item', ''));
    for (const option of field.type === 'covers' ? coverable(blueprint) : field.options) select.add(new Option(option, option));
    select.required = true;
    if (value) select.value = value;
    node.append(select);
    return { node, read: () => select.value };
  }

  const input = field.type === 'id' || field.type === 'line' ? element('input') : element('textarea');
  input.autocomplete = 'off';
  node.append(input);
  if (field.type === 'inputs') {
    input.value = (value ?? []).map(({ id, type }) => id + ': ' + type).join('\n');
    input.placeholder = 'license-number: string';
    input.setAttribute('aria-description', 'Optional. One input per line, as name: string, number or boolean.');
    return { node, read: () => parseInputs(input.value) };
  }
  input.value = value ?? '';
  input.required = true;
  if (field.type === 'id') {
    input.maxLength = 64;
    (input as HTMLInputElement).pattern = '[a-z0-9]+(-[a-z0-9]+)*';
    input.title = 'Use lowercase letters, digits and single hyphens.';
  } else {
    input.maxLength = field.max;
  }
  if (field.type === 'lines') (input as HTMLTextAreaElement).rows = 8;
  return { node, read: () => {
    const text = input.value.trim();
    if (!text) throw new Error(field.label + ' must not be blank.');
    // Only skill instructions can hold newlines.
    return field.type === 'lines' ? text : text.replace(/\s*\n\s*/g, ' ');
  } };
}

const checkGroups = { contract: 'Contract checks', protocol: 'Protocol checks', behavior: 'Behavior tests' };
const checkTitles: Record<string, string> = {
  'matches-blueprint': 'The contract matches the blueprint',
  'rejects-invalid-calls': 'Unknown tools, invalid inputs and unauthorized writes are rejected',
  protocol: 'The server lists its tools and rejects invalid calls',
};
const outcomes = { passed: 'Passed', failed: 'Failed', 'not-run': 'Not run', todo: 'To implement' };

const notRun = ({ contract, protocol, behavior }: Checks): CheckResult => ({
  passed: false,
  contract: contract.map(id => ({ id, outcome: 'not-run' })),
  protocol: protocol.map(id => ({ id, outcome: 'not-run' })),
  behavior: behavior.map(id => ({ id, outcome: 'todo' })),
});

function contractSummary(contract: CheckResult['contract']) {
  if (!contract.length) return 'No contract checks to run.';
  const failed = contract.filter(({ outcome }) => outcome === 'failed').length;
  if (failed) return failed + ' of ' + plural(contract.length, 'contract check') + ' failed.';
  return plural(contract.length, 'contract check') + ' passed.';
}

const summarize = ({ contract, protocol, behavior }: CheckResult) => contractSummary(contract) + ' ' +
  (protocol.length ? plural(protocol.length, 'protocol check') + ' not run. ' : '') + plural(behavior.length, 'behavior test') + ' to implement.';

const discard = '<label class="inline"><input type="checkbox" required> Discard my unsaved blueprint changes</label>';

export function blueprintView({ $, api, dialog, toast, escapeHTML, measured, icon, download, folderPrompt, setupFolderPicker, returnTo }: BlueprintControls) {
  let draft: Blueprint;
  // The server's reply for the current draft. Without one, nothing can be saved or approved.
  let review: Review, problem = '';
  let token = '', saved: string, version = 0;
  let description = '';
  // The previewed files and the approval they came from.
  let scaffold: { token: string, digest: string, files: ScaffoldFile[], checks: Checks, running?: boolean, cancelled?: boolean, passed?: boolean };
  const dirty = () => Boolean(draft) && JSON.stringify(draft) !== saved;

  function warnBeforeLeaving(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = true;
  }

  // Rewriting the same text would make a screen reader repeat it.
  function setText(id: string, text: string) {
    if ($(id).textContent !== text) $(id).textContent = text;
  }

  function gateState() {
    if (!draft) return 'Create, import or load a blueprint to review it.';
    if (token) return 'This version is approved. Any edit returns it to Draft.';
    if (review?.findings.length) return 'Resolve ' + plural(review.findings.length, 'finding') + ' before approval.';
    return 'Approval is required before export.';
  }

  function sync() {
    if (dirty()) window.addEventListener('beforeunload', warnBeforeLeaving);
    else window.removeEventListener('beforeunload', warnBeforeLeaving);
    const state = dirty() ? ' · Unsaved changes' : '', title = draft?.title ?? 'No blueprint open';
    // A long title truncates on its own, so the save state stays visible.
    if ($('blueprint-status').textContent !== title + state)
      $('blueprint-status').replaceChildren(element('span', title, 'project-title'), state);
    setText('blueprint-badge', token ? 'Approved' : 'Draft');
    $('blueprint-badge').classList.toggle('ok', Boolean(token));
    $('blueprint-save').disabled = !review;
    $('blueprint-approve').hidden = Boolean(token);
    $('blueprint-approve').disabled = !review || review.findings.length > 0;
    $('blueprint-export').hidden = !token;
    $('scaffold-open').hidden = !token;
    if (scaffold && scaffold.token !== token) closeScaffold();
    $('blueprint-gate-state').textContent = gateState();
  }

  function renderReview() {
    const { findings, digest } = review ?? {};
    const waiting = draft ? problem || 'Checking blueprint…' : 'No blueprint open.';
    $('blueprint-preview').textContent = review ? JSON.stringify(review.blueprint, null, 2) : waiting;
    $('blueprint-version').replaceChildren(...(digest ? ['Version ', measured(digest.slice(0, 12))] : []));
    setText('blueprint-validation', !review ? problem
      : findings.length ? plural(findings.length, 'finding') + ' to resolve.' : 'No findings. Ready for review.');
    if (findings?.length) {
      const list = element('ul', '', 'findings');
      list.append(...findings.map(({ rule, item, message }) => {
        const row = element('li');
        row.append(element('strong', item), ' · ' + rule, element('p', message));
        return row;
      }));
      $('blueprint-findings').replaceChildren(list);
    } else {
      $('blueprint-findings').replaceChildren(element('p', review ? 'No findings.' : waiting));
    }
    sync();
  }

  function mapAgent(agent: Blueprint['agents'][number], component?: string) {
    const row = element('li');
    const covered = new Set([component, agent.id, ...agent.tools, ...agent.skills, ...agent.guardrails]);
    const parts = {
      Tools: agent.tools, Skills: agent.skills, Guardrails: agent.guardrails,
      Seams: idsOf(draft.seams.filter(seam => covered.has(seam.covers))),
    };
    const list = element('dl');
    for (const [term, ids] of Object.entries(parts))
      list.append(element('dt', term), element('dd', ids.join(', ') || 'None'));
    row.append(element('strong', agent.id), list);
    return row;
  }

  function mapRow(title: string, detail: string, agents: HTMLElement[]) {
    const row = element('li');
    row.append(element('strong', title), element('small', detail));
    if (!agents.length) {
      row.append(element('p', 'No agent.'));
      return row;
    }
    const list = element('ul');
    list.append(...agents);
    row.append(list);
    return row;
  }

  function renderMapping() {
    if (!draft) return $('blueprint-mapping').replaceChildren(element('p', 'No blueprint open.'));
    const list = element('ul');
    list.append(...draft.components.map(({ id, name }) => mapRow(name, id,
      draft.agents.filter(agent => agent.components.includes(id)).map(agent => mapAgent(agent, id)))));
    const unassigned = draft.agents.filter(agent => !agent.components.length);
    if (unassigned.length) list.append(mapRow('No component', 'Agents without a component', unassigned.map(agent => mapAgent(agent))));
    $('blueprint-mapping').replaceChildren(list);
  }

  function rowFor(key: keyof typeof kinds, listOf: ListOf, index: number) {
    const { noun, detail }: Kind = kinds[key];
    const item = listOf(draft)[index];
    const row = element('li'), edit = element('button', '', 'desc plain'), controls = element('div', '', 'controls');
    edit.dataset.edit = item.id;
    edit.append(element('span', 'Edit ' + noun + ': ', 'sr-only'), item.name ?? item.id, ' ', element('small', detail(item)));
    edit.onclick = () => editItem(key, listOf, index);
    if (key === 'servers') {
      const add = element('button', 'Add tool', 'link');
      add.setAttribute('aria-label', 'Add tool to ' + item.id);
      add.onclick = () => editItem('tools', blueprint => blueprint.servers[index].tools);
      controls.append(add);
    }
    const remove = element('button', '', 'plain');
    remove.setAttribute('aria-label', 'Delete ' + noun + ' ' + item.id);
    remove.innerHTML = icon('trash');
    remove.onclick = () => removeItem(key, listOf, index);
    controls.append(remove);
    row.append(edit, controls);
    return row;
  }

  const sections = (Object.keys(headings) as Section[]).map(key => {
    const section = element('section'), header = element('div', '', 'row between');
    const heading = element('h2', headings[key]), count = element('span', '', 'count');
    const add = element('button', 'Add ' + kinds[key].noun, 'link');
    const list = element('ul', '', 'blueprint-list');
    const listOf: ListOf = blueprint => blueprint[key];
    heading.id = 'blueprint-' + key;
    section.setAttribute('aria-labelledby', heading.id);
    heading.append(' ', count);
    add.onclick = () => editItem(key, listOf);
    header.append(heading, add);
    section.append(header, list);
    return { key, section, count, add, list, listOf };
  });
  const modelNotes = element('section'), notesHeading = element('h2', 'Model notes');
  notesHeading.id = 'blueprint-notes';
  modelNotes.setAttribute('aria-labelledby', notesHeading.id);
  $('blueprint-summary').after(modelNotes, ...sections.map(({ section }) => section));

  /** Shows what the model asked or assumed. These notes never become part of the blueprint. */
  function renderNotes(questions: string[] = [], warnings: string[] = []) {
    modelNotes.hidden = !questions.length && !warnings.length;
    modelNotes.replaceChildren(notesHeading, element('p', 'Resolve these before approval. They are not part of the blueprint.'));
    for (const [title, notes] of Object.entries({ Questions: questions, Warnings: warnings })) {
      if (!notes.length) continue;
      const list = element('ul', '', 'findings');
      list.append(...notes.map(note => element('li', note)));
      modelNotes.append(element('h3', title), list);
    }
  }

  function render() {
    $('blueprint-edit').hidden = !draft;
    $('blueprint-target').textContent = draft?.target ?? 'Map an application to its agents, tools, skills and guardrails.';
    for (const { key, section, count, list, listOf } of sections) {
      section.hidden = !draft;
      if (!draft) continue;
      count.textContent = String(listOf(draft).length);
      list.replaceChildren(...listOf(draft).map((item, i) => {
        const row = rowFor(key, listOf, i);
        if (key === 'servers' && item.tools.length) {
          const tools = element('ul', '', 'blueprint-list');
          tools.append(...item.tools.map((_, j) => rowFor('tools', blueprint => blueprint.servers[i].tools, j)));
          row.append(tools);
        }
        return row;
      }));
    }
    renderMapping();
    renderReview();
  }

  // Withdraw approval first. The review that follows can be slow or fail.
  async function commit(next: Blueprint) {
    const current = ++version;
    draft = next;
    token = problem = '';
    review = undefined;
    render();
    try {
      const reply = await api('/api/blueprint/review', { blueprint: next });
      if (current !== version) return;
      review = reply;
    } catch (error) {
      if (current !== version) return;
      problem = error.message;
    }
    renderReview();
  }

  const reviewed = (blueprint: unknown): Promise<Review> => api('/api/blueprint/review', { blueprint });

  /** Opens a reviewed blueprint as a clean draft, or leaves the current one alone if the server rejects it. */
  async function open(load: () => Promise<Review>, unsaved = false) {
    const current = version, inDialog = $('dialog').open;
    const reply = await load();
    // Never replace a draft that was edited, or is being edited, during the wait.
    if (current !== version || $('dialog').open !== inDialog) return;
    version++;
    review = reply;
    draft = reply.blueprint;
    saved = unsaved ? undefined : JSON.stringify(draft);
    token = problem = '';
    renderNotes(reply.questions, reply.warnings);
    render();
    toast('Opened as a draft.');
  }

  function openFields(title: string, submit: string, fields: Field[], values: Record<string, any>, apply: (values: Item) => void) {
    dialog(title, '', submit, () =>
      apply(Object.fromEntries(controls.map(({ key, read }) => [key, read()])) as Item));
    const controls = fields.map(field => ({ key: field.key, ...control(field, values?.[field.key], draft) }));
    $('content').append(...controls.map(({ node }) => node));
  }

  const editButton = (id: string) => $('blueprint-view').querySelector<HTMLElement>('[data-edit="' + id + '"]');

  function editItem(key: keyof typeof kinds, listOf: ListOf, index = listOf(draft).length) {
    const { noun, fields }: Kind = kinds[key];
    const item = listOf(draft)[index];
    openFields((item ? 'Edit ' : 'Add ') + noun, 'Save ' + noun, fields, item, values => {
      if (values.id !== item?.id && allIds(draft).includes(values.id)) throw new Error('Another item already uses this ID.');
      const next = structuredClone(draft);
      const items = listOf(next);
      items[index] = { ...(item ? items[index] : key === 'servers' && { tools: [] }), ...values };
      if (item) {
        const rename = (id: string) => id === item.id ? values.id : id;
        for (const agent of next.agents) for (const from of references) agent[from] = agent[from].map(rename);
        for (const seam of next.seams) seam.covers = rename(seam.covers);
      }
      void commit(next);
      returnTo(editButton(values.id));
    });
  }

  function removeItem(key: keyof typeof kinds, listOf: ListOf, index: number) {
    const item = listOf(draft)[index];
    const tools: string[] = key === 'servers' ? idsOf(item.tools) : [];
    const gone = new Set([item.id, ...tools]);
    const seams = draft.seams.filter(seam => gone.has(seam.covers)).length;
    const also = [tools.length && plural(tools.length, 'tool'), seams && plural(seams, 'seam')].filter(Boolean).join(' and ');
    dialog('Delete ' + kinds[key].noun + '?',
      '<p>Delete <strong>' + escapeHTML(item.id) + '</strong>' + (also ? ' with ' + also : '') +
      ' and remove it from every agent. This cannot be undone.</p>',
      'Delete ' + kinds[key].noun, () => {
        const next = structuredClone(draft);
        listOf(next).splice(index, 1);
        for (const agent of next.agents) for (const from of references) agent[from] = agent[from].filter(id => !gone.has(id));
        next.seams = next.seams.filter(seam => !gone.has(seam.covers));
        void commit(next);
        const nearest = listOf(draft)[index] ?? listOf(draft).at(-1);
        const { add } = sections.find(section => section.key === (key === 'tools' ? 'servers' : key));
        returnTo(nearest ? editButton(nearest.id) : add);
      });
  }

  $('blueprint-new').onclick = () => {
    openFields('New blueprint', 'Create blueprint', about, {}, values => {
      saved = undefined;
      renderNotes();
      void commit({
        format: 'casewright-blueprint/v1', title: values.title, target: values.target,
        components: [], agents: [], servers: [], skills: [], guardrails: [], seams: [],
      });
    });
    if (dirty()) $('content').insertAdjacentHTML('beforeend', discard);
  };

  $('blueprint-edit').onclick = () => openFields('Edit title and target', 'Save', about, draft, values =>
    void commit({ ...draft, title: values.title, target: values.target }));

  $('blueprint-import').onclick = () => dialog('Import blueprint',
    '<p>Open a blueprint JSON file. It always opens as a draft. Only use synthetic data.</p>' +
      '<label>Choose a local file<input type="file" id="blueprint-file" accept=".json"></label>' +
      '<label>Or paste JSON<textarea id="blueprint-source" rows="7" spellcheck="false" maxlength="1000000"></textarea></label>' +
      (dirty() ? discard : ''),
    'Import', async () => {
      const file = $('blueprint-file').files[0];
      // An indented file can be several times the server's 256 KiB limit for the compact document.
      if (file?.size > 1_000_000) throw new Error('Choose a file smaller than 1 MB.');
      const source = $('blueprint-source').value.trim() || (await file?.text())?.trim();
      if (!source) throw new Error('Select a file or paste a blueprint.');
      let data: unknown;
      try {
        data = JSON.parse(source);
      } catch {
        throw new Error('Could not read blueprint JSON.');
      }
      await open(() => reviewed(data));
    });

  /** Shows a dialog while a request loads, then continues unless the person closed it. */
  async function loadInto(title: string, request: () => Promise<any>, ready: (reply: any) => void) {
    dialog(title, '<p role="status">Loading…</p>');
    const status = $('content').firstElementChild;
    const waiting = () => $('dialog').open && status.isConnected;
    try {
      const reply = await request();
      if (waiting()) ready(reply);
    } catch (error) {
      if (waiting()) status.textContent = error.message;
    }
  }

  function chooseWorkflow(choices: Choice[]) {
    if (!choices.length) return dialog('No approved workflow',
      '<p>Approve a test, then save a local revision or a knowledge base version of it.</p>');
    dialog('Start from a saved workflow',
      '<p>Studio creates one component and one seam for each check, without a model. ' +
        'It leaves out field values and data rows. Add the agents and tools yourself.</p>' +
        '<label>Approved workflow<select id="blueprint-workflow" required>' +
        choices.map(({ title, source, version, id }, i) => '<option value="' + i + '">' + escapeHTML(title) + ' · ' +
          (source === 'project' ? 'Project' : 'Knowledge base') + ' v' + version + ' · ' + escapeHTML(id.slice(0, 6)) + '</option>').join('') +
        '</select></label>' + (dirty() ? discard : ''),
      'Create draft', () => {
        const { source, id, version } = choices[Number(($('blueprint-workflow') as HTMLSelectElement).value)];
        return open(() => api('/api/blueprint/from-workflow', { workflow: { source, id, version } }));
      });
  }

  type Provider = { enabled: boolean, model: string, origin: string };
  function describe(provider: Provider) {
    if (!provider.enabled) return dialog('Connect a model',
      '<p>Model drafting is off. Set the provider and model in the server environment, then restart Studio.</p>' +
        '<code>MODEL_BASE_URL\nMODEL_NAME</code>' +
        '<p>See docs/model.md for examples, credentials and data handling. Every other starting point works without a model.</p>');
    dialog('Draft with AI',
      '<p>Describe the application, its users and what needs a person’s approval. Only use synthetic data. Nothing is sent until you review the request.</p>' +
        '<label>Description<textarea id="blueprint-description" rows="8" maxlength="4000" required></textarea></label>',
      'Review request', () => {
        description = input.value.trim();
        if (!description) throw new Error('Description must not be blank.');
        confirmDraft(provider);
        return false;
      });
    const input = $('blueprint-description') as HTMLTextAreaElement;
    input.value = description;
  }

  function confirmDraft({ origin, model }: Provider) {
    dialog('Review model request',
      '<p>Send this description to <strong>' + escapeHTML(origin) + '</strong> using ' + escapeHTML(model) +
        '? Studio adds only its fixed drafting instructions. Your provider may log or charge for this request.</p>' +
        '<code id="blueprint-payload" tabindex="0" role="region" aria-label="Model request"></code>' +
        '<p>The reply opens as a draft. Review it before approval.</p>' + (dirty() ? discard : ''),
      'Send and draft', async () => {
        $('submit').textContent = 'Drafting…';
        try {
          await open(() => api('/api/blueprint/draft', { description, consent: true }), true);
        } finally {
          $('submit').textContent = 'Send and draft';
        }
      });
    $('blueprint-payload').textContent = description;
  }

  function addStart(text: string, name: string, start: () => unknown) {
    const button = element('button');
    button.innerHTML = icon(name);
    button.append(text);
    button.onclick = start;
    return button;
  }
  $('blueprint-import').after(
    addStart('From saved workflow', 'book', () =>
      loadInto('Start from a saved workflow', () => api('/api/save-choices', {}), chooseWorkflow)),
    addStart('Draft with AI', 'spark', () =>
      loadInto('Draft with AI', () => api('/api/info'), info => describe(info.provider))),
  );

  $('blueprint-example').onclick = () => {
    const load = () => open(async () => reviewed(await api('/blueprint-sample.json')));
    if (dirty()) dialog('Load the example blueprint?', '<p>This replaces the current blueprint.</p>' + discard, 'Continue', load);
    else load().catch(error => toast(error.message));
  };

  $('blueprint-save').onclick = () => {
    download(JSON.stringify(draft, null, 2) + '\n', '.draft.json', draft.title);
    saved = JSON.stringify(draft);
    sync();
  };

  $('blueprint-approve').onclick = () => {
    const { digest } = review;
    dialog('Approve this blueprint?',
      '<p>Approve <strong>' + escapeHTML(draft.title) + '</strong>, version <code>' + escapeHTML(digest.slice(0, 12)) +
        '</code></p><p>Any later edit resets approval.</p>' +
        '<label class="inline"><input id="blueprint-reviewed" type="checkbox" required><span>I reviewed the mapping, every section and the preview.</span></label>',
      'Approve version', async () => {
        const current = version;
        const reply = await api('/api/blueprint/approve', { blueprint: draft, digest, reviewed: $('blueprint-reviewed').checked });
        if (current !== version) return;
        token = reply.token;
        sync();
        returnTo($('blueprint-export'));
        toast('Approved. Your blueprint is ready to export.');
      });
  };

  /** Handles a refused request. A restarted server forgets its approvals, so offer approval again. */
  function withdraw(error: Error, current: number) {
    toast(error.message);
    if (current !== version) return;
    token = '';
    sync();
    if (document.activeElement === document.body) $('blueprint-approve').focus();
  }

  $('blueprint-export').onclick = async () => {
    const current = version;
    try {
      const { blueprint } = await api('/api/blueprint/export', { blueprint: draft, token });
      if (current !== version) return;
      download(JSON.stringify(blueprint, null, 2) + '\n', '.blueprint.json', blueprint.title);
      saved = JSON.stringify(draft);
      sync();
    } catch (error) {
      withdraw(error, current);
    }
  };

  $('scaffold-open').onclick = async () => {
    const current = version;
    try {
      if (!scaffold) {
        const { files, digest, checks } = await api('/api/blueprint/scaffold', { blueprint: draft, token });
        if (current !== version || scaffold) return;
        scaffold = { token, files, digest, checks };
        renderScaffold();
      }
      $('scaffold-heading').focus();
    } catch (error) {
      withdraw(error, current);
    }
  };

  function renderScaffold() {
    const { files, digest, checks } = scaffold;
    const buttons = files.map(file => {
      const button = element('button', file.path, 'plain');
      button.onclick = () => show(file, button);
      return button;
    });
    function show({ path, content }: ScaffoldFile, button: HTMLElement) {
      for (const other of buttons) other.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'true');
      $('scaffold-file').textContent = content;
      $('scaffold-file').setAttribute('aria-label', path);
      $('scaffold-file').scrollTop = 0;
    }
    $('scaffold-files').replaceChildren(...buttons.map(button => {
      const row = element('li');
      row.append(button);
      return row;
    }));
    show(files[0], buttons[0]);
    $('scaffold-version').replaceChildren('Files ', measured(digest.slice(0, 12)));
    renderChecks(notRun(checks));
    $('blueprint-scaffold').hidden = false;
  }

  function closeScaffold() {
    // The run can end first, and its result belongs to a version that is no longer open.
    if (scaffold.running) api('/api/cancel', { token: scaffold.token }).catch(() => {});
    scaffold = undefined;
    $('blueprint-scaffold').hidden = true;
  }

  function renderChecks(result: CheckResult, message = '', state = '') {
    $('scaffold-check').textContent = scaffold.running ? 'Cancel checks' : 'Run contract checks';
    $('scaffold-save').disabled = !scaffold.passed;
    $('scaffold-status').className = message && 'result ' + state;
    setText('scaffold-status', message);
    $('scaffold-results').replaceChildren(...Object.entries(checkGroups).flatMap(([group, title]) => {
      const checks = result[group as keyof Checks];
      if (!checks.length) return [];
      const heading = element('h3', title), list = element('ul', '', 'findings');
      list.setAttribute('aria-label', title);
      list.append(...checks.map(({ id, outcome }) => {
        const row = element('li'), [name, check] = id.split('/');
        row.append(element('strong', name), ' · ' + (check ? checkTitles[check] + ' · ' : '') + outcomes[outcome]);
        return row;
      }));
      const note = group === 'protocol' ? [element('p', 'Studio does not run these because they need installed packages.')] : [];
      return [heading, ...note, list];
    }));
  }

  async function runChecks(confirmation: string) {
    const run = scaffold;
    run.running = true;
    run.cancelled = run.passed = false;
    renderChecks(notRun(run.checks), 'Running contract checks…');
    let result = notRun(run.checks), message: string, state: string;
    try {
      result = await api('/api/blueprint/check', { blueprint: draft, token, confirmation, confirm: true });
      message = summarize(result);
      if (!result.passed) state = 'fail';
      else state = result.contract.length ? 'ok' : '';
    } catch (error) {
      message = error.message;
      state = run.cancelled ? '' : 'fail';
    }
    run.running = false;
    run.passed = result.passed;
    if (run === scaffold) renderChecks(result, message, state);
  }

  $('scaffold-check').onclick = () => {
    const { running, digest, files, checks } = scaffold;
    if (running) {
      scaffold.cancelled = true;
      return api('/api/cancel', { token }).catch(error => toast(error.message));
    }
    dialog('Run contract checks?',
      '<p>Run the ' + files.length + ' previewed files in a temporary folder on this computer. Studio removes the folder afterwards.</p>' +
        '<p>Files version <code>' + escapeHTML(digest.slice(0, 12)) + '</code></p>' +
        '<p>This runs ' + plural(checks.contract.length, 'contract check') + '. It does not run protocol checks or test behavior.</p>' +
        '<p>Node limits the run to reading that folder. It does not block network access.</p>' +
        '<label class="inline"><input type="checkbox" required> I reviewed these files and authorize this run.</label>',
      'Run checks', async () => {
        const { confirmation } = await api('/api/blueprint/check-confirm', { blueprint: draft, token, manifest: digest });
        void runChecks(confirmation);
      });
  };

  function chooseSaveFolder(folder = '') {
    const { digest } = scaffold;
    const selection = () => ({ blueprint: draft, token });
    dialog('Save scaffold', '<p>Studio creates one new folder inside the parent folder you choose.</p>' + folderPrompt('Parent folder'),
      'Review destination', async () => {
        const parent = $('folder').value;
        reviewSave(parent, await api('/api/blueprint/save-path', { ...selection(), manifest: digest, folder: parent }));
        return false;
      });
    setupFolderPicker(selection, '/api/blueprint/folders');
    $('folder').value = folder;
  }

  function reviewSave(parent: string, { path, files, confirmation }: { path: string, files: string[], confirmation: string }) {
    dialog('Save this scaffold?',
      '<p>Studio will create this folder:</p><code id="destination">' + escapeHTML(path) + '</code>' +
        '<p>It will hold these ' + files.length + ' files, version <strong>' + escapeHTML(scaffold.digest.slice(0, 12)) + '</strong>:</p>' +
        '<pre id="save-files" role="region" tabindex="0" aria-label="Files to save">' + escapeHTML(files.join('\n')) + '</pre>' +
        '<p>Studio will not install packages or run the project.</p>' +
        '<label class="inline"><input type="checkbox" required> I reviewed the destination and every file.</label>',
      'Save scaffold', async () => {
        try {
          await api('/api/blueprint/save', { blueprint: draft, token, confirmation, confirm: true });
        } catch (error) {
          // The confirmation works once, so review the folder again.
          chooseSaveFolder(parent);
          throw error;
        }
        dialog('Scaffold saved',
          '<p>Studio created this folder:</p><code>' + escapeHTML(path) + '</code>' +
            '<p>To install its packages and run its tests, open a terminal in that folder and run:</p>' +
            '<code id="save-commands">npm install\nnpm test</code>');
        return false;
      });
  }

  $('scaffold-save').onclick = () => chooseSaveFolder();

  renderNotes();
  render();
}

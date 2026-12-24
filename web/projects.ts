import type { ProjectControls } from './app.js';

type Snapshot = ReturnType<ProjectControls['snapshot']>;
type Revision = Snapshot & { id: string, revision: number, review: string };

// Compare data, never executable code. Include the full value of each changed field.
function difference(before: Snapshot, after: Snapshot) {
  const lines: Node[] = [];
  function add(text: string, className = '') {
    if (lines.length) lines.push(new Text('\n'));
    const line = document.createElement('span');
    line.className = className;
    line.textContent = text;
    lines.push(line);
  }
  function field(label: string, a: unknown, b: unknown) {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    add(label);
    if (a !== undefined) add('− ' + JSON.stringify(a), 'diff-removed');
    if (b !== undefined) add('+ ' + JSON.stringify(b), 'diff-added');
  }
  field('Name', before.plan.title, after.plan.title);
  field('URL', before.plan.url, after.plan.url);
  field('Login state path', before.plan.loginStatePath, after.plan.loginStatePath);
  field('Data rows', before.plan.rows, after.plan.rows);
  field('Requirement', before.requirement, after.requirement);
  field('Notes', before.notes, after.notes);
  const a = before.plan.steps, b = after.plan.steps;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    field('Step ' + (i + 1), a[i], b[i]);
  if (!lines.length) add('No scenario changes.');
  return lines;
}

export function projectLibrary({ $, api, dialog, toast, snapshot, load, approval, refreshWorkflows, showDetails, measured }: ProjectControls) {
  const request = (action, body = {}) => api('/api/projects/' + action, body);
  let active: { id: string, revision: number, title: string };
  let clean: string, downloaded: string;
  const dirty = () => clean !== JSON.stringify(snapshot());
  function warnBeforeLeaving(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = true;
  }
  // A downloaded plan protects the edits without updating the local revision.
  function markDownloaded() {
    downloaded = JSON.stringify(snapshot());
    changed();
  }
  function markClean() {
    downloaded = undefined;
    clean = JSON.stringify(snapshot());
    changed();
  }
  function changed() {
    const current = JSON.stringify(snapshot());
    const edited = current !== clean;
    if (edited && current !== downloaded) window.addEventListener('beforeunload', warnBeforeLeaving);
    else window.removeEventListener('beforeunload', warnBeforeLeaving);
    const next = document.createDocumentFragment();
    if (active) {
      // A long title truncates on its own, so the revision and save state stay visible.
      const title = document.createElement('span');
      title.className = 'project-title';
      title.textContent = active.title;
      next.append(title, ' · ', measured('v' + active.revision), edited ? ' · Unsaved changes' : ' · Saved');
    } else {
      next.append('Unsaved scenario');
    }
    // Rewriting the same text would make a screen reader repeat it on every edit.
    if ($('project-status').textContent !== next.textContent) $('project-status').replaceChildren(next);
  }
  function detach() {
    active = null;
    downloaded = undefined;
    clean = undefined;
    changed();
  }
  function attach({ id, revision, plan, issue, runs }) {
    showDetails({ issue, runs });
    active = { id, revision, title: plan.title };
    markClean();
    refreshWorkflows();
  }

  $('save-revision').onclick = () => {
    dialog(
      active ? 'Save a revision' : 'Create a local project',
      '<p>Save the plan, requirement, notes and current review status on this computer. Use synthetic data only.</p>' +
        (active ? '<label class="inline"><input type="checkbox" id="save-copy"> Save as a separate project</label>' : ''),
      active ? 'Save revision' : 'Create project',
      async () => {
        const target = active && !$('save-copy').checked ? { id: active.id, base: active.revision } : {};
        const saved = await request('save', { ...target, ...snapshot(), token: approval() });
        attach(saved);
        toast('Saved revision ' + saved.revision + ' locally.');
      },
    );
  };

  $('projects').onclick = () => reviewProject();
  async function reviewProject(id?: string) {
    dialog('Local projects', '<p role="status" aria-label="Project list">Loading projects…</p>');
    const container = $('content');
    const marker = container.firstChild;
    let projects;
    try {
      ({ projects } = await request('list'));
    } catch (error) {
      if (marker.isConnected) marker.textContent = error.message;
      return;
    }
    if (!marker.isConnected) return;
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'link small';
    clear.textContent = 'Delete all local baselines…';
    clear.onclick = () => dialog(
      'Delete all local baselines?',
      '<label class="inline"><input type="checkbox" required> Permanently delete screenshot baselines for every project and unsaved plan, including earlier edits.</label>',
      'Delete all baselines',
      async () => {
        await request('delete-baselines', { confirm: true });
        $('report').replaceChildren();
        toast('All local baselines deleted.');
      },
    );
    if (!projects.length) {
      container.append(clear);
      marker.textContent = 'No projects yet. Choose Save revision to keep this scenario on this computer.';
      return;
    }

    let selected: Revision, head: Revision, pending = 0;
    dialog(
      'Local projects',
      '<label>Project<select id="project-list"></select></label>' +
      '<label>Revision<select id="revision-list"></select></label>' +
      '<p id="project-info" role="status" aria-label="Project revision"></p><code id="project-preview" tabindex="0" role="region" aria-label="Project preview"></code>' +
      '<p>Opening or restoring replaces this tab’s work and resets approval. Save unsaved changes first.</p>' +
      (dirty() ? '<label class="inline"><input type="checkbox" id="discard-edits" required> Discard my unsaved changes</label>' : '') +
      '<button type="button" class="link small" id="project-delete">Delete project…</button>',
      'Open project',
      async () => {
        if (!selected) throw new Error('Choose a revision first.');
        const { id, revision } = selected;
        const action = revision === head.revision ? 'open' : 'restore';
        const saved = await request(action, { id, revision, base: head.revision, token: approval() });
        load(saved.plan, saved.requirement, saved.notes ? [saved.notes] : []);
        attach(saved);
        toast('Opened v' + saved.revision + ' as a draft.');
      },
    );
    container.append(clear);
    const list = $('project-list'), history = $('revision-list');
    for (const p of projects)
      list.add(new Option(p.title + ' · ' + p.id.slice(0, 6), p.id));
    const preferred = id ?? active?.id;
    if (projects.some(p => p.id === preferred)) list.value = preferred;
    else if (id) {
      $('project-info').textContent = 'Project removed. Reopen Projects.';
      $('submit').disabled = true;
      refreshWorkflows();
      return;
    }

    // Ignore late responses after a selection change or a closed dialog.
    async function refresh(projectChanged: boolean) {
      const ticket = ++pending;
      const current = () => list.isConnected && ticket === pending;
      selected = null;
      $('submit').disabled = true;
      $('error').textContent = '';
      $('project-info').textContent = 'Loading…';
      $('project-preview').textContent = '';
      const id = list.value;
      try {
        if (projectChanged) {
          history.replaceChildren();
          const { revisions } = await request('history', { id });
          if (!current()) return;
          if (!revisions.length) throw new Error('Project removed. Reopen Projects.');
          head = revisions[0];
          for (const r of revisions) {
            const label = 'v' + r.revision + (r.restoredFrom ? ' from v' + r.restoredFrom : '') +
              ' · ' + new Date(r.saved).toLocaleString() + ' · ' + r.review;
            history.add(new Option(label, r.revision));
          }
        }
        const revision = Number(history.value);
        const restore = revision !== head.revision;
        const read = (revision: number) => request('read', { id, revision });
        const [target, before] = await Promise.all([
          read(revision), restore ? read(head.revision) : revision > 1 ? read(revision - 1) : null,
        ]);
        if (!current()) return;
        selected = target;
        $('project-info').textContent = restore
          ? 'Changes from v' + head.revision + ' to v' + revision + '. Restoring creates v' + (head.revision + 1) + '.'
          : (before ? 'Changes since v' + before.revision : 'First revision') + ' · ' + target.review;
        $('project-preview').replaceChildren(...(before ? difference(before, target)
          : [JSON.stringify({ requirement: target.requirement, plan: target.plan, notes: target.notes }, null, 2)]));
        $('submit').textContent = restore ? 'Restore as new revision' : 'Open project';
        $('submit').disabled = false;
      } catch (error) {
        if (current()) $('project-info').textContent = error.message;
      }
    }
    list.onchange = () => refresh(true);
    history.onchange = () => refresh(false);
    $('project-delete').onclick = () => {
      const project = projects.find(p => p.id === list.value);
      dialog(
        'Delete local project?',
        '<p id="delete-name"></p><label class="inline"><input type="checkbox" required> Permanently delete all revisions and their local screenshot baselines</label>',
        'Delete project',
        async () => {
          await request('delete', { id: project.id, base: project.revision });
          if (active?.id === project.id) detach();
          refreshWorkflows();
          toast('Project deleted. The editor contents are unchanged.');
        },
      );
      $('delete-name').textContent = project.title + ' · ' + project.revision + ' revisions';
    };
    await refresh(true);
  }
  return { changed, detach, dirty, markClean, markDownloaded, reviewProject };
}

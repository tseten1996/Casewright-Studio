import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { approve, contrast } from './helpers.js';

test.use({ contextOptions: { reducedMotion: 'reduce' }, viewport: { width: 1440, height: 900 } });

const button = (role, name) => ({ by: 'role', role, name });
const click = { action: 'click', locator: button('button', 'Add driver') };
const scan = { action: 'accessibility', locator: button('heading', 'Drivers') };
const message = { action: 'text', locator: button('alert', ''), value: 'One', parameter: 'Message' };
const saved = { action: 'request', method: 'POST', path: '/save', status: 201 };
const absent = { action: 'noRequest', method: 'POST', path: '/save' };

const selected = page => page.locator('#steps [aria-current="true"]');
const row = (page, step) => page.locator('#steps li').nth(step - 1);
const lineButton = (page, step) => row(page, step).locator('[data-select]');
const source = page => page.locator('.line > span:last-child').allTextContents();

/** Highlighted line numbers and their source. */
const active = page => page.locator('.line.active').evaluateAll(lines =>
  lines.map(line => ({ number: Number(line.firstElementChild.textContent), text: line.lastElementChild.textContent })));

async function open(page) {
  await page.goto('/');
  await expect(page.locator('#preview')).toContainText('toHaveCount');
}

/** Imports a plan and returns the preview response that the page shows for it. */
async function load(page, plan) {
  const response = page.waitForResponse(response => response.url().endsWith('/api/preview') &&
    !response.request().postDataJSON().importing);
  await page.locator('#open').click();
  await page.locator('#source').fill(JSON.stringify(plan));
  await page.locator('#submit').click();
  const data = await (await response).json();
  await expect(page.locator('.line').first()).toBeVisible();
  return data;
}

async function expectSelected(page, step, text) {
  await expect(selected(page)).toHaveCount(1);
  await expect(row(page, step)).toHaveAttribute('aria-current', 'true');
  if (text) await expect(row(page, step)).toContainText(text);
}

async function expectMapped(page, { code, stepLines }) {
  const lines = code.split('\n');
  for (const [i, numbers] of stepLines.entries()) {
    expect(numbers.length).toBeGreaterThan(0);
    await lineButton(page, i + 1).click();
    await expectSelected(page, i + 1);
    expect(await active(page)).toEqual(numbers.map(number => ({ number, text: lines[number - 1] })));
  }
}

test.describe('line mapping', () => {
  test('each sample step highlights the line it generates', async ({ page }) => {
    const response = page.waitForResponse('**/api/preview');
    await open(page);
    const data = await (await response).json();
    await expectSelected(page, 1);
    expect(await active(page)).toEqual([{ number: 5, text: expect.stringContaining('.click()') }]);
    await expectMapped(page, data);
    for (const [i, text] of ['Add driver', 'toBeVisible', 'Enter a license number', '"Drivers"', 'toHaveCount(0)'].entries()) {
      await expect(lineButton(page, i + 1)).toHaveText('Line ' + (i + 5) + ' in spec');
      await lineButton(page, i + 1).click();
      await expect(page.locator('.line.active')).toContainText(text);
    }
    await expect(page.locator('#dialog')).toBeHidden();
  });

  test('a multi-line accessibility check highlights one range', async ({ page }) => {
    await open(page);
    const data = await load(page, { title: 'Scan', url: '/demo', steps: [click, scan] });
    await expectMapped(page, data);
    await expect(lineButton(page, 2)).toHaveText('Lines 7-18 in spec');
    await expect(lineButton(page, 2)).toHaveAccessibleName('Lines 7-18 in spec, for step 2');
  });

  test('separated request-check lines name every range', async ({ page }) => {
    await open(page);
    await expectMapped(page, await load(page, { title: 'Save', url: '/demo', steps: [click, absent, saved] }));
    await expect(lineButton(page, 2)).toHaveText('Lines 5-10 and 2 more in spec');
    await expect(lineButton(page, 2)).toHaveAccessibleName('Lines 5-10 and 2 more in spec: 5-10, 19-20, for step 2');
  });

  test('data rows highlight the step in every generated test', async ({ page }) => {
    await open(page);
    await expectMapped(page, await load(page, {
      title: 'Rows', url: '/demo', steps: [click, scan, message],
      rows: ['A', 'B'].map(name => ({ name, values: { Message: name } })),
    }));
    await expect(lineButton(page, 1)).toHaveText('Line 7 and 1 more in spec');
    await expect(lineButton(page, 1)).toHaveAccessibleName(/^Line 7 and 1 more in spec: 7, \d+, for step 1$/);
  });

  test('a preview without a map still shows the code', async ({ page }) => {
    await page.route('**/api/preview', async route => {
      const response = await route.fetch();
      const { code } = await response.json();
      await route.fulfill({ response, json: { code } });
    });
    await open(page);
    await expect(page.locator('.line.active')).toHaveCount(0);
    await lineButton(page, 2).click();
    await expectSelected(page, 2);
    await expect(lineButton(page, 2)).toHaveText('Line unavailable');
    await expect(page.locator('#approve')).toBeEnabled();
  });

  test('an older preview response never replaces the current code or map', async ({ page }) => {
    await open(page);
    const { promise: held, resolve: release } = Promise.withResolvers();
    const { promise: fulfilled, resolve: done } = Promise.withResolvers();
    await page.route('**/api/preview', async route => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
      done(undefined);
    }, { times: 1 });
    const older = page.waitForRequest('**/api/preview');
    await page.locator('#name').fill('Older title');
    await older;
    await expect(page.locator('.line')).toHaveCount(0);
    await expect(lineButton(page, 1)).toHaveText('Line unavailable');
    await page.getByRole('button', { name: 'Delete step 1' }).click();
    await expect(lineButton(page, 1)).toHaveText('Line 5 in spec');
    const current = await source(page);
    release(undefined);
    await fulfilled;
    // A later round trip proves the page has handled the older response.
    await page.evaluate(() => fetch('/sample.json').then(response => response.text()));
    expect(await source(page)).toEqual(current);
    expect(await active(page)).toEqual([{ number: 5, text: expect.stringContaining('toBeVisible') }]);
    await expect(page.locator('#steps [data-select]')).toHaveCount(4);
  });

  test('approval refreshes the code and map, including after a waiver', async ({ page }) => {
    await open(page);
    await page.route('**/api/approve', async route => {
      const response = await route.fetch();
      const { code, stepLines, ...rest } = await response.json();
      await route.fulfill({ response, json: {
        ...rest, code: '// Approved\n' + code, stepLines: stepLines.map(lines => lines.map(line => line + 1)),
      } });
    });
    await approve(page);
    await expect(lineButton(page, 1)).toHaveText('Line 6 in spec');
    expect(await active(page)).toEqual([{ number: 6, text: expect.stringContaining('.click()') }]);
    for (let step = 5; step >= 2; step--) await page.getByRole('button', { name: 'Delete step ' + step }).click();
    await expect(lineButton(page, 1)).toHaveText('Line unavailable');
    await page.locator('#approve').click();
    await page.getByRole('checkbox', { name: /^Waive/ }).check();
    await page.getByRole('textbox', { name: /^Waiver reason/ }).fill('Synthetic smoke test');
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await expect(page.locator('#badge')).toHaveText('Approved');
    expect(await active(page)).toEqual([{ number: 6, text: expect.stringContaining('.click()') }]);
  });

  test('a missing-assertion waiver reveals the lines of a late step', async ({ page }) => {
    await open(page);
    await load(page, { title: 'Long', url: '/demo', steps: [...Array(40).fill(click), scan] });
    await page.getByRole('button', { name: 'Delete step 41' }).click();
    await expectSelected(page, 40);
    await page.locator('#approve').click();
    await page.getByRole('checkbox', { name: /^Waive/ }).check();
    await page.getByRole('textbox', { name: /^Waiver reason/ }).fill('Synthetic smoke test');
    await page.locator('#reviewed').check();
    await page.locator('#submit').click();
    await expect(page.locator('#badge')).toHaveText('Approved');
    await expect(page.locator('.line.active')).toBeInViewport({ ratio: 1 });
  });

  test('rapid selections with motion enabled end on the latest line', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await open(page);
    await load(page, { title: 'Long', url: '/demo', steps: [...Array(40).fill(click), scan] });
    const settled = await page.evaluate(async () => {
      const buttons = document.querySelectorAll('#steps [data-select]');
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      buttons[40].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await wait(40);
      buttons[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      // Longer than Chromium's smooth scroll, so an animation left running would finish.
      await wait(1500);
      const [view, line] = ['#preview', '.line.active'].map(selector =>
        document.querySelector(selector).getBoundingClientRect());
      return { above: line.top < view.top, below: line.bottom > view.bottom };
    });
    await expectSelected(page, 1);
    expect(settled).toEqual({ above: false, below: false });
  });

  test('selection scrolls only the preview, and only when the line is out of view', async ({ page }) => {
    await open(page);
    await load(page, { title: 'Long', url: '/demo', steps: [...Array(40).fill(click), scan] });
    const scrolls = () => page.evaluate(() => ['.scenario', '.code', '#preview', 'html']
      .map(selector => document.querySelector(selector).scrollTop));
    // Dispatched clicks avoid Playwright scrolling the step list itself.
    await lineButton(page, 2).dispatchEvent('click');
    expect(await scrolls()).toEqual([0, 0, 0, 0]);
    await lineButton(page, 41).dispatchEvent('click');
    const [scenario, code, preview, html] = await scrolls();
    expect([scenario, code, html]).toEqual([0, 0, 0]);
    expect(preview).toBeGreaterThan(0);
    await expect(page.locator('.line.active').first()).toBeInViewport({ ratio: 1 });
    await lineButton(page, 40).dispatchEvent('click');
    expect((await scrolls())[2]).toBe(preview);
  });
});

test.describe('selection', () => {
  test('focus and clicks select a row, and only the description opens the editor', async ({ page }) => {
    await open(page);
    await row(page, 3).locator('.mark').click();
    await expectSelected(page, 3);
    await row(page, 3).locator('[data-edit]').focus();
    await page.keyboard.press('Tab');
    await expect(lineButton(page, 3)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#dialog')).toBeHidden();
    await page.getByRole('button', { name: 'Delete step 3' }).focus();
    await page.keyboard.press('Tab');
    await expect(row(page, 4).locator('[data-edit]')).toBeFocused();
    await expectSelected(page, 4);
    await expect(page.locator('.line.active .num')).toHaveText('8');
    await page.keyboard.press('Enter');
    await expect(page.locator('#dialog-title')).toHaveText('Edit step 4');
    await page.keyboard.press('Escape');
    await expect(row(page, 4).locator('[data-edit]')).toBeFocused();
    await expectSelected(page, 4);
    await expect(page.locator('#steps').locator('xpath=ancestor-or-self::*[@aria-live or @role="status"]')).toHaveCount(0);
  });

  test('moves, copies, edits, deletions and history keep the expected step selected', async ({ page }) => {
    await open(page);
    const control = name => page.getByRole('button', { name, exact: true });
    const press = async (name, step, text) => {
      await control(name).focus();
      await page.keyboard.press('Enter');
      await expectSelected(page, step, text);
      await expect(row(page, step).locator(':focus-visible')).toHaveCount(1);
    };
    await press('Move down step 1', 2, 'Add driver');
    await press('Duplicate step 2', 3, 'Add driver');
    // The shortcut replaces the focused row, so focus follows the restored selection.
    await page.keyboard.press('ControlOrMeta+z');
    await expectSelected(page, 2, 'Add driver');
    await expect(row(page, 2).locator('[data-edit]')).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expectSelected(page, 3, 'Add driver');
    await press('Delete step 3', 3, 'Enter a license number');
    await press('Delete step 5', 4, 'Drivers');
    await control('Undo').click();
    await expectSelected(page, 5, 'Has count');
    await control('Redo').click();
    await expectSelected(page, 4, 'Drivers');

    await row(page, 2).locator('[data-edit]').click();
    await page.getByLabel('Target name').fill('New driver');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expectSelected(page, 2, 'New driver');
    await expect(row(page, 2).locator('[data-edit]')).toBeFocused();
    await expect(page.locator('.line.active')).toContainText('New driver');
    await control('Undo').click();
    await expectSelected(page, 2, 'Add driver');
    await control('Redo').click();
    await expectSelected(page, 2, 'New driver');

    await page.locator('#example').click();
    await page.locator('#submit').click();
    await expectSelected(page, 1, 'Add driver');
  });

  test('undoing the first step of a new test moves focus to Add step', async ({ page }) => {
    await open(page);
    await page.locator('#new').click();
    await page.locator('#submit').click();
    await expect(selected(page)).toHaveCount(0);
    await page.locator('#add').click();
    await page.getByLabel('Target name').fill('Save');
    await page.locator('#submit').click();
    await expectSelected(page, 1, 'Save');
    await row(page, 1).locator('[data-edit]').focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.locator('#add')).toBeFocused();
    await expect(selected(page)).toHaveCount(0);
  });
});

test.describe('code', () => {
  /** Joined token text for a line, as [kind, text] pairs. */
  const tokens = (page, text) => page.locator('.line > span:last-child').filter({ hasText: text }).first()
    .evaluate(line => Array.from(line.children, token => [token.className, token.textContent]));

  test('generated TypeScript separates every kind of token', async ({ page }) => {
    await open(page);
    const upload = { action: 'setInputFiles', locator: { by: 'label', name: 'File' }, value: '1' };
    const third = { ...click, locator: { ...click.locator, position: 2 } };
    const { code } = await load(page, { title: 'Save', url: '/demo', steps: [third, upload, absent, saved, scan] });
    expect(await source(page)).toEqual(code.trimEnd().split('\n'));
    for (const [line, expected] of /** @type {[string, [string, string][]][]} */ ([
      ['import AxeBuilder', [['kw', 'import'], ['type', 'AxeBuilder'], ['kw', 'from'], ['str', "'@axe-core/playwright'"]]],
      ['type Request', [['kw', 'type'], ['type', 'Request'], ['param', 'expect']]],
      ['test("Save"', [['fn', 'test'], ['str', '"Save"'], ['kw', 'async'], ['param', 'page'], ['op', '=>'], ['punc', '{']]],
      ['.nth(2)', [['kw', 'await'], ['param', 'page'], ['fn', 'getByRole'], ['prop', 'name'], ['prop', 'exact'], ['lit', 'true'],
        ['lit', '2'], ['fn', 'click'], ['punc', ';']]],
      ['Buffer.from', [['prop', 'mimeType'], ['type', 'Buffer'], ['fn', 'from'], ['str', '"Synthetic test data"']]],
      ['let sent3', [['kw', 'let'], ['param', 'sent3'], ['op', '='], ['lit', 'false']]],
      ['const observe3', [['kw', 'const'], ['param', 'observe3'], ['param', 'request'], ['type', 'Request']]],
      ['new URL(request', [['kw', 'const'], ['param', 'url'], ['kw', 'new'], ['fn', 'URL'], ['fn', 'url']]],
      ['return request', [['kw', 'return'], ['fn', 'method'], ['op', '==='], ['op', '&&'], ['prop', 'origin'], ['prop', 'pathname']]],
      ['timeout:', [['prop', 'timeout'], ['lit', '4000']]],
      ['toBe(201)', [['fn', 'expect'], ['param', 'status4'], ['fn', 'toBe'], ['lit', '201']]],
      ['    try {', [['kw', 'try'], ['punc', '{']]],
      ['} finally {', [['punc', '}'], ['kw', 'finally'], ['punc', '{']]],
      ['violations', [['param', 'results'], ['prop', 'violations'], ['fn', 'toEqual']]],
    ])) expect(await tokens(page, line), line).toEqual(expect.arrayContaining(expected));
  });

  test('strings win over words and comment markers, and comments span lines', async ({ page }) => {
    const code = 'const a = "await // 7 \\" /* x */"; // new "note" 1\n/* return\n  true */ let b = \'/* no\';\n';
    await page.route('**/api/preview', route => route.fulfill({ json: { code, stepLines: [[1], [2, 3], [], [], []] } }));
    await page.goto('/');
    await expect(page.locator('.line')).toHaveCount(3);
    expect(await source(page)).toEqual(code.trimEnd().split('\n'));
    expect(await tokens(page, 'const a')).toEqual([['kw', 'const'], ['param', 'a'], ['op', '='],
      ['str', '"await // 7 \\" /* x */"'], ['punc', ';'], ['com', '// new "note" 1']]);
    expect(await tokens(page, 'return')).toEqual([['com', '/* return']]);
    expect(await tokens(page, 'let b')).toEqual([['com', '  true */'], ['kw', 'let'], ['param', 'b'], ['op', '='],
      ['str', "'/* no'"], ['punc', ';']]);
  });

  const kinds = ['keyword', 'function', 'string', 'literal', 'variable', 'property', 'type', 'comment', 'operator', 'punctuation'];
  test('syntax colors stay readable, distinct and apart from outcomes in both themes', async ({ page }) => {
    await open(page);
    await lineButton(page, 3).click();
    const before = await active(page);
    const painted = {};
    for (const theme of ['dark', 'light']) {
      const toggle = page.locator('#theme-toggle');
      if (theme === 'light') await toggle.click();
      const colors = await page.evaluate(kinds => {
        const style = getComputedStyle(document.documentElement);
        const get = name => style.getPropertyValue(name).trim();
        return { syntax: kinds.map(kind => get('--syntax-' + kind)), outcomes: ['--ok', '--bad'].map(get) };
      }, kinds);
      expect(colors.syntax).not.toContain('');
      expect(new Set([...colors.syntax, ...colors.outcomes]).size).toBe(kinds.length + 2);
      const surfaces = await page.evaluate(() => ['#preview', '.line.active'].map(selector =>
        getComputedStyle(document.querySelector(selector)).backgroundColor));
      expect(surfaces[0]).not.toBe(surfaces[1]);
      for (const [i, color] of colors.syntax.entries()) for (const surface of surfaces)
        expect(await contrast(page, color, surface), `${theme} ${kinds[i]} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      painted[theme] = await Promise.all(['fn', 'kw', 'str', 'lit', 'param', 'prop', 'op', 'punc'].map(kind =>
        page.locator('#preview .' + kind).first().evaluate(token => getComputedStyle(token).color)));
      expect(new Set(painted[theme]).size).toBe(8);
      await expectSelected(page, 3);
      expect(await active(page)).toEqual(before);
    }
    expect(painted['dark'].every((color, i) => color !== painted['light'][i])).toBe(true);
  });

  test('the selected line has a gutter mark that never joins the code', async ({ page }) => {
    await open(page);
    const gutter = page.locator('.line.active .num');
    const mark = locator => locator.evaluate(element => getComputedStyle(element, '::before').content);
    expect(await mark(gutter)).toContain('›');
    expect(await mark(page.locator('.line:not(.active) .num').first())).toBe('none');
    const weight = locator => locator.evaluate(element => Number(getComputedStyle(element).fontWeight));
    expect(await weight(gutter)).toBeGreaterThan(await weight(page.locator('.line:not(.active) .num').first()));
    const [line, preview] = await Promise.all(['.line.active', '#preview'].map(selector => page.locator(selector).boundingBox()));
    expect(line.width).toBeCloseTo(preview.width, 0);
    const copied = await page.evaluate(() => {
      getSelection().selectAllChildren(document.querySelector('.line.active'));
      return getSelection().toString();
    });
    expect(copied.trim()).toBe((await active(page))[0].text.trim());
  });

  test('titles, locators and values stay literal in the steps and the code', async ({ page }) => {
    await open(page);
    const markup = '<img src=x onerror=alert(1)>"\'; // </span>';
    const data = await load(page, { title: markup, url: '/demo', steps: [
      { action: 'fill', locator: { by: 'label', name: markup }, value: markup },
      { action: 'text', locator: { by: 'text', name: markup }, value: markup },
    ] });
    expect(await source(page)).toEqual(data.code.trimEnd().split('\n'));
    await expectMapped(page, data);
    await expect(row(page, 1)).toContainText(markup);
    await expect(page.locator('#steps img, #preview img, #gate img')).toHaveCount(0);
  });
});

test.describe('approval gate and Test Runs', () => {
  const gate = page => page.getByRole('region', { name: 'Human approval gate' });
  const dock = page => page.getByRole('region', { name: 'Test runs' });
  const runs = ['good', 'bad', 'compare', 'replay', 'evaluate'];

  test('the gate joins the code to Test Runs across the whole pane', async ({ page }) => {
    await open(page);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const [pane, editor, bar, runs] = await Promise.all(
        [page.locator('.code'), page.locator('.editor'), gate(page), dock(page)].map(locator => locator.evaluate(element => {
          const { left, right, top, bottom } = element.getBoundingClientRect();
          return { left, right, top, bottom };
        })));
      // The pane keeps one hairline on its leading edge.
      expect(bar.left - pane.left).toBeLessThanOrEqual(1);
      expect(bar.right).toBe(pane.right);
      expect(bar.top).toBeCloseTo(editor.bottom, 0);
      expect(runs.top).toBeCloseTo(bar.bottom, 0);
    }
  });

  test('approval opens export and runs, and any edit closes them again', async ({ page }) => {
    await open(page);
    const expectDraft = async () => {
      await expect(gate(page)).toContainText('Approval is required before export or running.');
      await expect(gate(page).getByRole('button', { name: 'Approve test' })).toBeVisible();
      await expect(page.locator('#export')).toBeHidden();
      for (const id of runs) await expect(page.locator('#' + id)).toBeDisabled();
    };
    const accent = await page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = 'var(--accent-soft)';
      const { color } = getComputedStyle(probe);
      probe.remove();
      return color;
    });
    await expectDraft();
    await expect(gate(page)).toHaveCSS('background-color', accent);
    await lineButton(page, 2).click();
    await approve(page);
    await expectSelected(page, 2);
    await expect(gate(page)).toContainText('This version is approved.');
    await expect(gate(page).getByRole('button', { name: 'Export test' })).toBeFocused();
    for (const id of runs) await expect(page.locator('#' + id)).toBeEnabled();
    // Selection is not an edit.
    await lineButton(page, 3).click();
    await expect(page.locator('#badge')).toHaveText('Approved');
    await page.getByRole('button', { name: 'Move up step 3' }).click();
    await expectDraft();
  });

  test('Test Runs starts with Chromium on Desktop and groups the secondary actions', async ({ page }) => {
    await open(page);
    await approve(page);
    await expect(page.getByLabel('Run browser')).toHaveValue('chromium');
    await expect(page.getByLabel('Screen size')).toHaveValue('desktop');
    for (const name of ['Run healthy build', 'Run faulty build', 'Compare both builds'])
      await expect(dock(page).getByRole('button', { name })).toBeVisible();
    const more = dock(page).getByRole('group', { name: 'Other runs and evidence' });
    await expect(more).not.toHaveAttribute('open');
    await expect(page.locator('#evaluate')).toBeHidden();
    // The keyboard opens the disclosure, and its summary stays in view with the results outside it.
    await more.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(more).toHaveAttribute('open');
    for (const name of ['Replay to step', 'Request proof', 'Evaluate'])
      await expect(more.getByRole('button', { name })).toBeVisible();
    await expect(more.locator('#delete-baselines')).toHaveCount(1);
    // A local app run is a main run, and Cancel run and the results must never be folded away.
    for (const id of ['run-local', 'cancel-local', 'report']) {
      await expect(dock(page).locator('#' + id)).toHaveCount(1);
      await expect(more.locator('#' + id)).toHaveCount(0);
    }
    await expect(page.locator('details').locator('#gate, #badge, #record-status, #approve')).toHaveCount(0);
    await expect(dock(page)).toHaveCSS('border-radius', '0px');
  });

  for (const width of [1440, 390]) for (const theme of ['dark', 'light']) {
    test(`the ${theme} step, code and gate states have no axe violations at ${width}px`, async ({ page }) => {
      await page.addInitScript(theme => localStorage.setItem('casewright-theme', theme), theme);
      await page.setViewportSize({ width, height: 900 });
      await open(page);
      const expectAccessible = async () => {
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
      };
      await lineButton(page, 3).click();
      await expectAccessible();
      await approve(page);
      await expectAccessible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }
});

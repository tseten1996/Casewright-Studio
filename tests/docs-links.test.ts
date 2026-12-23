import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

type BrokenLink = { source: string; target: string; resolved: string };

function brokenLinks(source: string, markdown: string): BrokenLink[] {
  const prose = markdown.replace(/^ *(`{3,}).*\n[\s\S]*?^ *\1`* *$/gm, '');
  return [...prose.matchAll(/\]\(\s*([^)\s]+)[^)]*\)/g)].flatMap(([, target]) => {
    if (/^(?:https?:|mailto:|data:|#)/i.test(target)) return [];
    const resolved = resolve(dirname(source), target.replace(/[?#].*$/, ''));
    return existsSync(resolved) ? [] : [{ source, target, resolved }];
  });
}

test('a stale relative link reports its source, target and resolved path', () => {
  assert.deepEqual(brokenLinks('docs/plan.md', 'See [plan](../src/plan.js#fields) and ![shot](screenshots/missing.png).'), [
    { source: 'docs/plan.md', target: '../src/plan.js#fields', resolved: resolve('src/plan.js') },
    { source: 'docs/plan.md', target: 'screenshots/missing.png', resolved: resolve('docs/screenshots/missing.png') },
  ]);
});

test('existing files and directories pass, with fragments and queries stripped', () => {
  assert.deepEqual(brokenLinks('docs/plan.md', [
    '[plan](../src/plan.ts) [fields](plan.md#fields) [raw](plan.md?plain=1#fields) [folder](screenshots/)',
    '![studio](studio.png) ![titled](studio.png "Studio")',
  ].join('\n')), []);
});

test('external URLs and same-file anchors are ignored', () => {
  assert.deepEqual(brokenLinks('docs/plan.md', [
    '[a](http://example.com/a.js) [b](https://example.com/b.js) [c](mailto:qa@example.com)',
    '![d](data:image/png;base64,AAAA) [e](#missing-section)',
  ].join('\n')), []);
});

test('links inside fenced code blocks are ignored, and links after them are checked', () => {
  assert.deepEqual(brokenLinks('docs/plan.md', [
    '```md', '[sample](missing-in-fence.md)', '```',
    '1. Step', '   ````', '   ```', '   [nested](missing-in-list.md)', '   ````',
    '[after](missing-after.md)',
  ].join('\n')).map(link => link.target), ['missing-after.md']);
});

test('every relative link in docs/*.md resolves to an existing file or directory', () => {
  const docs = readdirSync('docs').filter(name => name.endsWith('.md'));
  assert.ok(docs.length);
  assert.deepEqual(docs.flatMap(name => brokenLinks('docs/' + name, readFileSync('docs/' + name, 'utf8'))), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

type BrokenLink = { source: string; target: string; resolved: string };

// Only tracked files and their folders reach readers; ignored build output does not.
const tracked = new Set([resolve('.')]);
for (const file of execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean))
  for (let path = resolve(file); !tracked.has(path); path = dirname(path)) tracked.add(path);

function brokenLinks(source: string, markdown: string): BrokenLink[] {
  const prose = markdown.replace(/^ *(`{3,}).*\n[\s\S]*?^ *\1`* *$/gm, '');
  return [...prose.matchAll(/\]\(\s*([^)\s]+)[^)]*\)/g)].flatMap(([, target]) => {
    if (/^(?:https?:|mailto:|data:|#)/i.test(target)) return [];
    const resolved = resolve(dirname(source), target.replace(/[?#].*$/, ''));
    return tracked.has(resolved) && existsSync(resolved) ? [] : [{ source, target, resolved }];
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

test('paths outside the repository and untracked build output are broken', () => {
  assert.deepEqual(brokenLinks('docs/plan.md', '[outside](../../) [plan](../dist/build/src/plan.js) [root](../)'), [
    { source: 'docs/plan.md', target: '../../', resolved: resolve('..') },
    { source: 'docs/plan.md', target: '../dist/build/src/plan.js', resolved: resolve('dist/build/src/plan.js') },
  ]);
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

test('every relative link in docs/*.md resolves to a tracked file or directory', () => {
  const docs = readdirSync('docs').filter(name => name.endsWith('.md'));
  assert.ok(docs.length);
  assert.deepEqual(docs.flatMap(name => brokenLinks('docs/' + name, readFileSync('docs/' + name, 'utf8'))), []);
});

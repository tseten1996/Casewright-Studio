import test from 'node:test';
import assert from 'node:assert/strict';
import { githubHistory } from '../src/github.js';

const repo = 'acme/store';
const path = 'tests/cart.spec.ts';
const sha = 'a'.repeat(40);
const env = {
  CASEWRIGHT_GITHUB_REPO: repo, CASEWRIGHT_GITHUB_PATH: path,
  CASEWRIGHT_GITHUB_REF: 'release/2', CASEWRIGHT_GITHUB_TOKEN: 'private-value',
};
const pr = { number: 42, merged_at: '2026-01-01', base: { repo: { full_name: repo } } };

test('latest file commit leads to a merged PR and verified closing issue using GET only', async () => {
  const calls = [];
  const replies = [[{ sha }], [{ ...pr, body: 'Closes #13', html_url: 'javascript:bad' }], { number: 13, title: 'Cart <fix>' }];
  const result = await githubHistory(false, env, async (url, options) => {
    calls.push([url, options.method, options.redirect, options.headers.Authorization]);
    return Response.json(replies.shift());
  });
  assert.deepEqual(calls, [
    '/commits?path=tests%2Fcart.spec.ts&per_page=1&sha=release%2F2',
    '/commits/' + sha + '/pulls?per_page=100', '/issues/13',
  ].map(endpoint => ['https://api.github.com/repos/acme/store' + endpoint, 'GET', 'error', 'Bearer private-value']));
  assert.deepEqual(result, { repo, path, pull: 42, issue: { repo, number: 13, title: 'Cart <fix>' } });
});

test('ignore code, missing references and PRs before a cross-repository issue', async () => {
  const replies = [[{ sha }], [{ ...pr, title: 'See `#1` #2, #3 and https://github.com/org/api/issues/4' }],
    null, { number: 3, pull_request: {} }, { number: 4 }];
  const result = await githubHistory(false, env, async () => {
    const data = replies.shift();
    return data ? Response.json(data) : new Response(null, { status: 404 });
  });
  assert.deepEqual(result.issue, { repo: 'org/api', number: 4 });
});

test('no guesses on missing history, unmerged changes or unavailable GitHub', async () => {
  const lookup = (...responses) => githubHistory(false, env, async () => Response.json(responses.shift()));
  assert.deepEqual(await lookup([]), { repo, path });
  assert.deepEqual(await lookup([{ sha }], [{ ...pr, merged_at: null }]), { repo, path });
  assert.deepEqual(await lookup([{ sha }], [pr]), { repo, path, pull: 42 });
  assert.deepEqual(await lookup([{ sha }], [{ ...pr, body: 'Refs acme/store#5' }]),
    { repo, path, pull: 42, status: 'unavailable' });
  assert.deepEqual(await githubHistory(true, env), { status: 'unconfigured' });
  assert.deepEqual(await githubHistory(false, {}), { status: 'unconfigured' });
});

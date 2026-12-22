import assert from 'node:assert/strict';
import test from 'node:test';
import { buildProof, proofMarker } from '../src/proof.js';

const input = {
  title: 'Checkout', planDigest: 'a'.repeat(64), target: 'http://127.0.0.1:4387/demo',
  createdAt: '2026-01-01T00:00:00.000Z',
  run: { passed: true, browser: 'Chromium', durationMs: 250, message: 'private diagnostic' },
  scrub: { redactions: { cookie: 2 }, flagged: [] }, files: ['verdict.json', 'images/step_1.png'],
  guardSignOff: 1, lintWaivers: 2,
};

test('approved proof is deterministic and projects only public run fields', () => {
  const { verdict, markdown } = buildProof(input);
  assert.deepEqual(verdict, {
    schema: 'casewright.proof/v1', verdict: 'passed', independentlyRun: true, humanApproved: true,
    planDigest: input.planDigest, target: input.target, createdAt: input.createdAt,
    browser: 'Chromium', durationMs: 250, redactions: { cookie: 2 },
    screenshotsNeedingReview: 0, reviewRequired: false, lintWaivers: 2,
    weakenedAssertionsSignedOff: 1, files: input.files,
  });
  assert.equal(markdown.split(proofMarker).length, 2);
  assert.ok(markdown.includes('**Independently run by Casewright from an approved plan.**'));
  assert.match(markdown, /^## Checkout/m);
  assert.match(markdown, /cookie: 2/);
  assert.match(markdown, /images\/step_1.png/);
  assert.doesNotMatch(markdown, /private diagnostic/);
  assert.ok(markdown.endsWith('Generated locally. Nothing was posted to GitHub. Review and attach files manually.'));
  assert.deepEqual(buildProof(input), { verdict, markdown });
});

test('result table reports failed steps and only known failure causes', () => {
  const run = { passed: false, failedStep: 3, cause: 'target not found', browser: 'chromium' };
  const proof = buildProof({ ...input, run });
  assert.match(proof.markdown, /\| failed \| chromium \| — \| 3 \| target not found \|/);
  const other = buildProof({ ...input, run: { ...run, cause: 'private diagnostic' } });
  assert.equal(other.verdict.cause, 'unknown');
  assert.doesNotMatch(other.markdown, /private diagnostic/);
  assert.equal(buildProof({ ...input, run: { ...run, cancelled: true } }).verdict.verdict, 'cancelled');
});

test('heading strips controls, limits length and prevents links, HTML and mentions', () => {
  const title = 'Check\nout [x](http://evil) <script> www.example.org @user';
  const { markdown } = buildProof({ ...input, title });
  assert.match(markdown, /^## Checkout /);
  assert.doesNotMatch(markdown, /\]\(|<script>|http:|www\.|@user/);
  assert.equal(buildProof({ ...input, title: 'x'.repeat(200) }).markdown.split('\n')[0], '## ' + 'x'.repeat(120));
});

test('credentials and configured secrets are rejected even beyond the displayed title', t => {
  const previous = process.env.MODEL_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = previous;
  });
  process.env.MODEL_API_KEY = 'private-value';
  for (const title of ['token=abcd1234efgh', 'to\nken=abcd', 'x'.repeat(130) + 'private-value'])
    assert.throws(() => buildProof({ ...input, title }), { message: 'Remove sensitive data from the title.' });
});

test('accepts only a local runner origin or its exact demo path', () => {
  const origin = 'http://127.0.0.1:3000';
  assert.equal(buildProof({ ...input, target: origin }).verdict.target, origin);
  for (const target of ['http://localhost:3000', 'https://127.0.0.1:3000', 'http://127.0.0.1:80',
    'http://10.0.0.1:3000', origin + '/demo/', origin + '?query', origin + '/demo/demo'])
    assert.throws(() => buildProof({ ...input, target }));
});

test('bundle entries are safe relative paths without configured secrets', t => {
  const previous = process.env.MODEL_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = previous;
  });
  process.env.MODEL_API_KEY = 'private-value';
  for (const path of ['../x', '/etc/passwd', 'x..png', 'a](x)', 'x'.repeat(82), 'private-value.png'])
    assert.throws(() => buildProof({ ...input, files: [path] }));
});

test('counts screenshots while retaining review for other flags and omitting private paths', () => {
  const screenshot = { path: 'private.png', reason: 'screenshot' };
  const video = { path: 'private.webm', reason: 'video' };
  const scrub = { redactions: {}, flagged: [screenshot, screenshot, video] };
  const { verdict, markdown } = buildProof({ ...input, scrub });
  assert.equal(verdict.screenshotsNeedingReview, 2);
  assert.equal(verdict.reviewRequired, true);
  assert.match(markdown, /2 screenshots need human review before sharing/);
  assert.doesNotMatch(JSON.stringify({ verdict, markdown }), /private/);
  assert.ok(buildProof({ ...input, scrub: { ...scrub, flagged: [video] } }).verdict.reviewRequired);
});

test('rejects malformed metadata, run fields, scrub categories and counts', () => {
  for (const change of [
    { planDigest: 'g'.repeat(64) }, { planDigest: 'a'.repeat(63) }, { createdAt: '2026-02-30T00:00:00Z' },
    { createdAt: 'yesterday' }, { guardSignOff: true }, { lintWaivers: -1 }, { title: '\n' },
    { scrub: { redactions: { '[bad](url)': 1 }, flagged: [] } },
    { scrub: { redactions: { token: -1 }, flagged: [] } },
    { scrub: { redactions: {}, flagged: [{}] } },
  ]) assert.throws(() => buildProof({ ...input, ...change }));
  for (const change of [
    { browser: '<script>' }, { passed: 'yes' }, { cancelled: 1 }, { durationMs: 0.5 },
    { failedStep: 0 }, { cause: {} },
  ]) assert.throws(() => buildProof({ ...input, run: { ...input.run, ...change } }));
});

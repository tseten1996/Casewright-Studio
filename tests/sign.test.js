import assert from 'node:assert/strict';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signAndNotarize, signingTools, takeSigningConfig } from '../desktop/sign.js';

const config = { identity: 'test identity', profile: 'test profile' };

test('release tools are executable on macOS', { skip: process.platform !== 'darwin' }, () => {
  for (const path of Object.values(signingTools)) accessSync(path, constants.X_OK);
});

test('only an absent signing configuration selects an unsigned build', () => {
  assert.equal(takeSigningConfig({}), null);
  const env = { CASEWRIGHT_SIGN_IDENTITY: config.identity, CASEWRIGHT_NOTARY_PROFILE: config.profile };
  assert.throws(() => takeSigningConfig({ CASEWRIGHT_SIGN_IDENTITY: config.identity }));
  assert.throws(() => takeSigningConfig({ ...env, CASEWRIGHT_SIGN_IDENTITY: '-' }));
  assert.throws(() => takeSigningConfig({ ...env, CASEWRIGHT_NOTARY_PROFILE: ' ' }));
  assert.deepEqual(takeSigningConfig(env), config);
  assert.deepEqual(env, {});
});

test('signs inside out and only staples accepted submissions', t => {
  const app = mkdtempSync(join(tmpdir(), 'studio-test-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const helper = join(app, 'Contents/Resources/Chromium Helper (GPU).app');
  mkdirSync(helper, { recursive: true });
  const library = join(helper, 'lib.dylib');
  writeFileSync(library, '');
  const calls = [];
  let accepted = false;
  let archive;
  function execute(tool, args) {
    if (tool === 'file') return 'Mach-O library';
    if (tool === 'codesign' && args.includes('--sign')) {
      assert.ok(args.includes(config.identity) && args.includes('--timestamp') && args.includes('runtime'));
      assert.equal(args.includes('--entitlements'), args.at(-1) === helper);
      calls.push(args.at(-1));
      return;
    }
    calls.push(tool === 'xcrun' ? args.slice(0, 2).join(' ') : tool);
    if (args[0] === 'notarytool') {
      assert.ok(args.includes('--wait') && args.includes(config.profile));
      archive = args[2];
      assert.ok(existsSync(join(archive, '..')));
      return JSON.stringify({ status: accepted ? 'Accepted' : 'Invalid' });
    }
  }
  assert.throws(() => signAndNotarize(app, config, execute), /did not accept/);
  assert.equal(existsSync(join(archive, '..')), false);
  assert.equal(calls.at(-1), 'notarytool submit');
  calls.length = 0;
  accepted = true;
  signAndNotarize(app, config, execute);
  assert.deepEqual(calls.slice(1), [library, helper, app, 'codesign', 'ditto', 'notarytool submit',
    'stapler staple', 'stapler validate', 'codesign', 'spctl']);
  assert.equal(existsSync(join(archive, '..')), false);
});

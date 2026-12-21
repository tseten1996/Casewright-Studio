import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function takeSigningConfig(env) {
  const identity = env.CASEWRIGHT_SIGN_IDENTITY?.trim();
  const profile = env.CASEWRIGHT_NOTARY_PROFILE?.trim();
  delete env.CASEWRIGHT_SIGN_IDENTITY;
  delete env.CASEWRIGHT_NOTARY_PROFILE;
  if (identity === undefined && profile === undefined) return null;
  if (!identity || identity.startsWith('-') || !profile) {
    throw new Error('Set both CASEWRIGHT_SIGN_IDENTITY and CASEWRIGHT_NOTARY_PROFILE or unset both.');
  }
  return { identity, profile };
}

export const signingTools = Object.freeze({
  codesign: '/usr/bin/codesign',
  ditto: '/usr/bin/ditto',
  file: '/usr/bin/file',
  spctl: '/usr/sbin/spctl',
  xcrun: '/usr/bin/xcrun',
});

// Child errors and tool output can contain the command line or Keychain details.
function run(tool, args) {
  const result = spawnSync(signingTools[tool], args, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error('Release step failed: ' + (tool === 'xcrun' ? args[0] : tool));
  }
  return result.stdout;
}

export function signAndNotarize(app, { identity, profile }, execute = run) {
  function sign(path) {
    const jit = /\/(node|chrome-headless-shell|[^/]+Helper \((?:GPU|Renderer)\)\.app)$/.test(path);
    execute('codesign', ['--force', '--timestamp', '--options', 'runtime', '--sign', identity,
      ...(jit ? ['--entitlements', 'desktop/jit.plist'] : []), path]);
  }

  // Seal nested code before its enclosing bundle. Never follow framework symlinks.
  function signContents(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        signContents(path);
        if (/\.(app|framework|xpc)$/.test(path)) sign(path);
      } else if (entry.isFile() && (statSync(path).mode & 0o111 || /\.(node|dylib)$/.test(path))) {
        if (execute('file', ['-b', path]).startsWith('Mach-O')) sign(path);
      }
    }
  }

  execute('xcrun', ['clang', 'desktop/launcher.c', '-o', join(app, 'Contents/MacOS/studio')]);
  signContents(join(app, 'Contents/Resources'));
  sign(app);
  const verify = () => execute('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);
  verify();

  const temp = mkdtempSync(join(tmpdir(), 'casewright-notary-'));
  try {
    const zip = join(temp, 'Studio.zip');
    execute('ditto', ['-c', '-k', '--keepParent', app, zip]);
    const response = execute('xcrun', ['notarytool', 'submit', zip, '--keychain-profile', profile,
      '--wait', '--output-format', 'json']);
    let status;
    try {
      status = JSON.parse(response).status;
    } catch {
      throw new Error('Unreadable notarytool response.');
    }
    if (status !== 'Accepted') throw new Error('Apple did not accept the submission.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  execute('xcrun', ['stapler', 'staple', app]);
  execute('xcrun', ['stapler', 'validate', app]);
  verify();
  execute('spctl', ['--assess', '--type', 'execute', '--verbose=4', app]);
}

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import example from '../examples/blueprint.json' with { type: 'json' };
import { buildScaffold } from '../src/scaffold.js';
import { reviewDestination, saveScaffold } from '../src/scaffold-save.js';

const { files } = buildScaffold(example);
const changed = { status: 409, message: 'The destination changed. Review the folder again.' };
const occupied = { status: 409, message: 'This folder already exists. Nothing was overwritten.' };
const failed = { message: 'Could not save. Check the folder and its permissions.' };

function temporary(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'casewright-save-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, 'parent');
  mkdirSync(parent);
  writeFileSync(join(parent, 'unrelated.txt'), 'keep');
  return { root, parent };
}

function assertUntouched(parent: string) {
  assert.deepEqual(readdirSync(parent), ['unrelated.txt']);
  assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
}

const listFiles = (folder: string) => readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name)).sort();

test('the review proposes a new folder named from the title and writes nothing', async t => {
  const { parent } = temporary(t);
  const target = await reviewDestination(parent, '../../Driver assistant');
  const { dev, ino } = statSync(parent, { bigint: true });
  assert.deepEqual(target, {
    directory: parent, name: 'driver-assistant', path: join(parent, 'driver-assistant'), dev: String(dev), ino: String(ino),
  });
  assertUntouched(parent);
});

test('the review refuses traversal, links, files, missing parents and existing destinations', async t => {
  const { root, parent } = temporary(t);
  symlinkSync(parent, join(root, 'link'));
  for (const folder of ['relative', parent + '/../parent', join(root, 'link'), join(root, 'missing'),
    join(parent, 'unrelated.txt'), parent + '\n', undefined, [parent]])
    await assert.rejects(reviewDestination(folder, 'New'), String(folder));
  mkdirSync(join(root, 'folder'));
  writeFileSync(join(root, 'file'), '');
  symlinkSync(join(root, 'missing'), join(root, 'dangling'));
  for (const title of ['folder', 'file', 'dangling']) await assert.rejects(reviewDestination(root, title), occupied);
});

test('the saved folder holds exactly the previewed bytes', async t => {
  const { parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  await saveScaffold(target, files);
  assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
  assert.deepEqual(listFiles(target.path), files.map(({ path }) => join(target.path, path)).sort());
  for (const { path, content } of files) assert.deepEqual(readFileSync(join(target.path, path)), Buffer.from(content), path);
});

test('a destination that appears after the review is never changed', async t => {
  const { root, parent } = temporary(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const target = await reviewDestination(parent, 'New');
  for (const occupy of [
    () => mkdirSync(target.path), () => writeFileSync(target.path, 'mine'),
    () => symlinkSync(outside, target.path), () => symlinkSync(join(root, 'missing'), target.path),
  ]) {
    occupy();
    await assert.rejects(saveScaffold(target, files), occupied);
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    rmSync(target.path, { recursive: true });
  }
  assert.deepEqual(readdirSync(outside), []);
});

test('a parent replaced after the review is refused', async t => {
  const { root, parent } = temporary(t);
  const outside = join(root, 'outside');
  const target = await reviewDestination(parent, 'New');
  renameSync(parent, join(root, 'original'));
  await assert.rejects(saveScaffold(target, files), failed);
  mkdirSync(parent);
  await assert.rejects(saveScaffold(target, files), changed);
  assert.deepEqual(readdirSync(parent), []);
  rmSync(parent, { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, parent);
  await assert.rejects(saveScaffold(target, files), changed);
  assert.deepEqual(readdirSync(outside), []);
  assertUntouched(join(root, 'original'));
});

test('a failure or an unsafe path partway through leaves no folder behind', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // package.json is already a file when the last entry needs it as a folder.
  for (const path of ['package.json/child', '../escape.txt', 'lib/../../escape.txt', '/escape.txt', 'lib//escape.txt', '..']) {
    await assert.rejects(saveScaffold(target, [...files, { path, content: 'x' }]), path);
    assertUntouched(parent);
  }
  await assert.rejects(saveScaffold({ ...target, name: '../escape' }, files), failed);
  assert.deepEqual(readdirSync(root), ['parent']);
});

/** Runs the real writer after a preload that interferes with one of its file system calls. */
async function interfere(root: string, target: Awaited<ReturnType<typeof reviewDestination>>, source: string) {
  const preload = join(root, 'preload.cjs');
  writeFileSync(preload, `const fs = require('node:fs');\nconst { directory, path } = ${JSON.stringify(target)};\n${source}`);
  const child = fork(new URL('../src/scaffold-writer.cjs', import.meta.url), [], {
    cwd: target.directory, env: {}, execArgv: ['--require', preload],
  });
  child.send({ ...target, files });
  const [status] = await once(child, 'exit');
  return status;
}

test('a full disk partway through leaves no final or temporary folder', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    const { writeFileSync } = fs;
    let writes = 0;
    fs.writeFileSync = (...args) => {
      if (++writes === 6) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      writeFileSync(...args);
    };`), 1);
  assertUntouched(parent);
});

test('a parent replaced during the write is refused and the original is cleaned', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    const { writeFileSync } = fs;
    let writes = 0;
    fs.writeFileSync = (...args) => {
      if (++writes === 6) {
        fs.renameSync(directory, directory + '-original');
        fs.mkdirSync(directory);
      }
      writeFileSync(...args);
    };`), 3);
  assert.deepEqual(readdirSync(parent), []);
  assertUntouched(parent + '-original');
});

test('a folder linked in place of a new one during the write receives nothing', async t => {
  const { root, parent } = temporary(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    const { mkdirSync } = fs;
    fs.mkdirSync = (name, ...rest) => {
      if (name === 'lib') fs.symlinkSync(${JSON.stringify(outside)}, name);
      else mkdirSync(name, ...rest);
    };`), 3);
  assert.deepEqual(readdirSync(outside), []);
  assertUntouched(parent);
});

test('a destination created just before the final rename keeps its identity', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // An empty folder is the case that a plain rename would replace.
  for (const create of ['mkdirSync(path)', "writeFileSync(path, 'mine')"]) {
    const status = await interfere(root, target, `
      const processes = require('node:child_process');
      const { execFileSync } = processes;
      processes.execFileSync = (...args) => {
        fs.${create};
        fs.writeFileSync(${JSON.stringify(join(root, 'inode'))}, String(fs.lstatSync(path, { bigint: true }).ino));
        return execFileSync(...args);
      };`);
    assert.equal(status, 2, create);
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    assert.equal(String(statSync(target.path, { bigint: true }).ino), readFileSync(join(root, 'inode'), 'utf8'));
    if (statSync(target.path).isDirectory()) assert.deepEqual(readdirSync(target.path), []);
    else assert.equal(readFileSync(target.path, 'utf8'), 'mine');
    rmSync(target.path, { recursive: true });
  }
});

test('a system without an atomic rename saves nothing', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    require('node:child_process').execFileSync = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };`), 4);
  assertUntouched(parent);
});

// Each case runs both before the rename helper starts and after it has finished.
for (const moment of ['before', 'after']) {
  const during = (change: string) => `
    const processes = require('node:child_process');
    const { execFileSync } = processes;
    const change = name => { ${change} };
    processes.execFileSync = (...args) => {
      const temp = fs.readdirSync('.').find(name => name.endsWith('.tmp'));
      if (${moment === 'before'}) change(temp);
      execFileSync(...args);
      if (${moment === 'after'}) change('new');
    };`;

  test(`a parent replaced just ${moment} the final rename is refused and the original is cleaned`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, during(`
      fs.renameSync(directory, directory + '-original');
      fs.mkdirSync(path, { recursive: true });
      fs.writeFileSync(path + '/theirs.txt', 'keep');`)), 3);
    assert.deepEqual(listFiles(parent), [join(target.path, 'theirs.txt')]);
    assertUntouched(parent + '-original');
  });

  test(`a scaffold swapped just ${moment} the final rename is refused and the replacement stays in place`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, during(`
      fs.renameSync(name, '../aside');
      fs.mkdirSync(name);
      fs.writeFileSync(name + '/theirs.txt', 'keep');
      fs.writeFileSync('../swapped', name);`)), 3);
    const swapped = readFileSync(join(root, 'swapped'), 'utf8');
    if (moment === 'before') assert.match(swapped, /^\.casewright-.+\.tmp$/);
    else assert.equal(swapped, 'new');
    // Before the rename, the replacement must stay under its own name and the reviewed name must stay free.
    assert.deepEqual(readdirSync(parent).sort(), [swapped, 'unrelated.txt'].sort());
    assert.deepEqual(readdirSync(join(parent, swapped)), ['theirs.txt']);
    assert.equal(readFileSync(join(parent, swapped, 'theirs.txt'), 'utf8'), 'keep');
    assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
    // The writer no longer controls the folder that was moved away.
    assert.equal(listFiles(join(root, 'aside')).length, files.length);
  });
}

/** Changes the published folder, then replaces the parent so that the writer has to roll back. */
const afterPublishing = (change: string) => `
  const processes = require('node:child_process');
  const { execFileSync } = processes;
  processes.execFileSync = (...args) => {
    execFileSync(...args);
    ${change}
    fs.renameSync(directory, directory + '-original');
    fs.mkdirSync(directory);
  };`;

test('a rollback after the final rename keeps added and changed files', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, afterPublishing(`
    fs.writeFileSync('new/unrelated.txt', 'added');
    fs.writeFileSync('new/lib/unrelated.txt', 'added below');
    fs.mkdirSync('new/theirs');
    fs.writeFileSync('new/package.json', 'edited');
    fs.renameSync('new/README.md', '../moved');
    fs.writeFileSync('new/README.md', 'replaced');`)), 3);
  assert.deepEqual(readdirSync(parent), []);
  const saved = join(parent + '-original', 'new');
  const kept = {
    'README.md': 'replaced', 'lib/unrelated.txt': 'added below', 'package.json': 'edited', 'unrelated.txt': 'added',
  };
  // Everything that the request wrote and nobody changed is gone, including its empty folders.
  assert.deepEqual(readdirSync(saved).sort(), ['README.md', 'lib', 'package.json', 'theirs', 'unrelated.txt']);
  assert.deepEqual(listFiles(saved), Object.keys(kept).map(path => join(saved, path)).sort());
  for (const [path, content] of Object.entries(kept)) assert.equal(readFileSync(join(saved, path), 'utf8'), content, path);
  assert.equal(readFileSync(join(parent + '-original', 'unrelated.txt'), 'utf8'), 'keep');
});

test('a rollback after the final rename does not follow a link out of the folder', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // The link leads to the very files that the request wrote, so only the path tells them apart.
  assert.equal(await interfere(root, target, afterPublishing(`
    fs.renameSync('new/lib', '../outside');
    fs.symlinkSync('../../outside', 'new/lib');`)), 3);
  const lib = files.filter(({ path }) => path.startsWith('lib/'));
  assert.ok(lib.length);
  assert.deepEqual(listFiles(join(root, 'outside')), lib.map(({ path }) => join(root, 'outside', path.slice(4))).sort());
  assert.deepEqual(readdirSync(join(parent + '-original', 'new')), ['lib']);
});

const stagedFolder = (parent: string) => join(parent, readdirSync(parent).find(name => name.endsWith('.tmp')) ?? 'missing');

// Each change leaves the folder itself in place, so only its contents reveal it.
const tampering: [string, string, Record<string, string>][] = [
  ['an edited file', "fs.appendFileSync(root + '/package.json', 'changed');",
    { 'package.json': files.find(({ path }) => path === 'package.json')!.content + 'changed' }],
  ['an added file', "fs.writeFileSync(root + '/lib/theirs.txt', 'keep');", { 'lib/theirs.txt': 'keep' }],
  ['a link to the same bytes', `
    fs.renameSync(root + '/package.json', '../moved.json');
    fs.symlinkSync(directory + '/../moved.json', root + '/package.json');`,
  { 'package.json': files.find(({ path }) => path === 'package.json')!.content }],
];
for (const [change, source, kept] of tampering) {
  const assertKept = (folder: string) => {
    assert.deepEqual(listFiles(folder), Object.keys(kept).map(path => join(folder, path)));
    for (const [path, content] of Object.entries(kept)) assert.equal(readFileSync(join(folder, path), 'utf8'), content);
  };

  test(`${change} in the staged folder is refused before publication`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    // Changes the tree straight after the last write, and records whether the rename helper ever started.
    assert.equal(await interfere(root, target, `
      const processes = require('node:child_process');
      processes.execFileSync = () => fs.writeFileSync(directory + '/../started', '');
      const { writeFileSync } = fs;
      let writes = 0;
      fs.writeFileSync = (...args) => {
        writeFileSync(...args);
        if (++writes !== ${files.length}) return;
        const here = process.cwd();
        process.chdir(directory);
        const packaged = fs.readdirSync('.', { recursive: true }).find(name => /\\.tmp.*package\\.json$/.test(name));
        const root = require('node:path').dirname(packaged);
        ${source}
        process.chdir(here);
      };`), 3);
    assert.equal(readdirSync(root).includes('started'), false);
    assert.equal(readdirSync(parent).includes('new'), false);
    const staged = stagedFolder(parent);
    assertKept(join(staged, readdirSync(staged)[0]));
    assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
  });

  test(`${change} just before the final rename is never reported as saved`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, `
      const processes = require('node:child_process');
      const { execFileSync } = processes;
      processes.execFileSync = (...args) => {
        const packaged = fs.readdirSync('.', { recursive: true }).find(name => /\\.tmp.*package\\.json$/.test(name));
        const root = require('node:path').dirname(packaged);
        ${source}
        return execFileSync(...args);
      };`), 3);
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    assertKept(target.path);
  });
}

test('a published folder moved back to its temporary name keeps added files', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // The rename can land on the temporary folder itself or on the name that the scaffold had inside it.
  for (const inside of [false, true]) {
    assert.equal(await interfere(root, target, `
      const processes = require('node:child_process');
      const { execFileSync } = processes;
      processes.execFileSync = (...args) => {
        const temp = fs.readdirSync('.').find(name => name.endsWith('.tmp'));
        const inner = temp + '/' + fs.readdirSync(temp)[0];
        execFileSync(...args);
        fs.writeFileSync('new/unrelated.txt', 'added');
        fs.writeFileSync('new/package.json', 'edited');
        fs.renameSync('new', ${inside ? 'inner' : 'temp'});
      };`), 3);
    const staged = stagedFolder(parent);
    assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
    const kept = inside ? join(staged, readdirSync(staged)[0]) : staged;
    assert.deepEqual(readdirSync(kept).sort(), ['package.json', 'unrelated.txt']);
    assert.equal(readFileSync(join(kept, 'unrelated.txt'), 'utf8'), 'added');
    assert.equal(readFileSync(join(kept, 'package.json'), 'utf8'), 'edited');
    rmSync(staged, { recursive: true });
  }
});

/** Runs Perl inside the real rename helper, on either side of its system call. */
const insideHelper = (moment: 'before' | 'after', change: string) => `
  const processes = require('node:child_process');
  const { execFileSync } = processes;
  processes.execFileSync = (file, [flag, script, ...rest], options) => {
    const patched = script.replace(/^.*\\bsyscall\\(.*$/m, line => ${moment === 'before' ? 'change + line' : 'line + change'});
    if (patched === script) throw new Error('The helper no longer has a system call to patch.');
    return execFileSync(file, [flag, patched, ...rest], options);
  };
  const change = ${JSON.stringify(`
    sub put { mkdir $_[0]; open(my $file, '>', "$_[0]/theirs.txt"); print $file 'keep'; close $file }
    my ($path) = glob("$directory/.casewright-*.tmp"); my ($inner) = glob("$path/*");
    ${change}
  `)};`;
const helperOnly = { skip: process.platform === 'win32' && 'Windows renames an open handle instead' };

test('a temporary folder swapped between the identity check and the system call is never published', helperOnly, async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // The helper works inside the original folder, so the swap cannot redirect it and the checked files are saved.
  assert.equal(await interfere(root, target, insideHelper('before', `
    rename($path, "$directory/../aside"); put($path);`)), 0);
  assert.deepEqual(listFiles(target.path), files.map(({ path }) => join(target.path, path)).sort());
  assert.deepEqual(listFiles(stagedFolder(parent)), [join(stagedFolder(parent), 'theirs.txt')]);
});

for (const [place, aside] of [['out of', '$directory/../aside'], ['within', '$path/aside']])
  test(`a scaffold moved ${place} the temporary folder at the system call never publishes its replacement`, helperOnly, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, insideHelper('before', `
      rename($inner, "${aside}"); put($inner);`)), 3);
    const staged = stagedFolder(parent);
    assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
    const [theirs] = listFiles(staged).filter(path => path.endsWith('theirs.txt'));
    assert.equal(readFileSync(theirs, 'utf8'), 'keep');
  });

test('a folder placed at the destination straight after the system call stays there', helperOnly, async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, insideHelper('after', `
    rename("$directory/new", "$directory/../aside"); put("$directory/new");`)), 3);
  assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
  assert.deepEqual(listFiles(target.path), [join(target.path, 'theirs.txt')]);
  assert.equal(listFiles(join(root, 'aside')).length, files.length);
});

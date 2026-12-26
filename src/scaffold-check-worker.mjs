import { run } from 'node:test';
import { fileURLToPath } from 'node:url';

const titles = {
  'the contract matches the blueprint': 'matches-blueprint',
  'unknown tools, invalid inputs and unauthorized writes never reach a handler': 'rejects-invalid-calls',
};

/**
 * The generated test names a contract check "server: title" and a behavior "seam (covers): text".
 * @param {string} name
 */
function checkId(name) {
  const [, id, title] = /^([a-z0-9-]+)(?:: (.+)| \(.*)$/s.exec(name) ?? [];
  return title ? id + '/' + titles[title] : id;
}

const report = [];
// Without isolation the tests run in this process, which cannot start another one.
const events = run({
  files: [fileURLToPath(new URL('scaffold/tests/contract.test.mjs', import.meta.url))], isolation: 'none',
});
for await (const { type, data } of events) {
  if (type !== 'test:pass' && type !== 'test:fail') continue;
  const { name, todo, skip } = data;
  const outcome = todo !== undefined ? 'todo' : skip !== undefined ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed';
  report.push({ id: checkId(name), outcome });
}
process.send(report, () => process.disconnect());

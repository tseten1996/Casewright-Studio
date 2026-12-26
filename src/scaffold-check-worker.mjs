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

function outcomeOf({ type, data: { todo, skip } }) {
  if (todo !== undefined) return 'todo';
  if (skip !== undefined) return 'skipped';
  return type === 'test:pass' ? 'passed' : 'failed';
}

const report = [];
// Without isolation the tests run in this process, which cannot start another one.
const events = run({
  files: [fileURLToPath(new URL('scaffold/tests/contract.test.mjs', import.meta.url))], isolation: 'none',
});
for await (const event of events) {
  if (event.type === 'test:pass' || event.type === 'test:fail')
    report.push({ id: checkId(event.data.name), outcome: outcomeOf(event) });
}
process.send(report, () => process.disconnect());

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ContractError, callTool } from '../lib/contracts.mjs';

const read = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const { servers, seams } = read('blueprint.json');
const samples = { string: 'sample', number: 1, boolean: true };

for (const { id, kind, tools } of servers) {
  if (kind !== 'scaffold') continue;
  const contract = read(`servers/${id}/contract.json`);

  test(`${id}: the contract matches the blueprint`, () => {
    assert.deepEqual(contract, { id, tools });
  });

  test(`${id}: unknown tools, invalid inputs and unauthorized writes never reach a handler`, async () => {
    const handle = () => assert.fail('The handler ran.');
    // Ids cannot contain spaces, so these names are never declared.
    await assert.rejects(callTool(contract, 'unknown tool', {}, { handle }), ContractError);
    for (const tool of contract.tools) {
      const input = Object.fromEntries(tool.inputs.map(({ id, type }) => [id, samples[type]]));
      const invalid = [null, { ...input, 'unknown input': 1 }, ...tool.inputs.map(({ id }) => ({ ...input, [id]: null }))];
      for (const value of invalid) await assert.rejects(callTool(contract, tool.id, value, { handle }), ContractError);
      if (tool.effect === 'write') await assert.rejects(callTool(contract, tool.id, input, { handle }), ContractError);
    }
  });
}

// Replace each todo with a test once the behavior exists.
for (const { id, covers, given, when, then } of seams)
  test.todo(`${id} (${covers}): Given: ${given} When: ${when} Then: ${then}`);

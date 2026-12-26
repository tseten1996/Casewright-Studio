import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const { servers } = JSON.parse(readFileSync(new URL('../blueprint.json', import.meta.url), 'utf8'));
const samples = { string: 'sample', number: 1, boolean: true };

for (const { id, kind, tools } of servers) {
  if (kind !== 'scaffold') continue;

  test(`${id}: the server lists only its declared tools and rejects invalid calls`, async t => {
    const client = new Client({ name: 'protocol-test', version: '0.1.0' });
    t.after(() => client.close());
    const server = fileURLToPath(new URL(`../servers/${id}/server.mjs`, import.meta.url));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server] }));

    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(tool => tool.name), tools.map(tool => tool.id));
    // Match each message so that an unimplemented handler cannot pass for a rejected call.
    const assertRejected = async (name, input, text) => {
      const { isError, content } = await client.callTool({ name, arguments: input });
      assert.deepEqual({ isError, content }, { isError: true, content: [{ type: 'text', text }] });
    };
    // Ids cannot contain spaces, so these names are never declared and no handler runs.
    await assertRejected('unknown tool', {}, 'Unknown tool.');
    for (const tool of tools) {
      const input = Object.fromEntries(tool.inputs.map(({ id, type }) => [id, samples[type]]));
      await assertRejected(tool.id, { ...input, 'unknown input': 1 }, 'Tool input has an undeclared field.');
    }
  });
}

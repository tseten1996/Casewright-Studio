import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ContractError, callTool, inputSchema } from '../../lib/contracts.mjs';
import { authorize, handle } from './handlers.mjs';

/** @type {import('../../lib/contracts.mjs').Contract} */
const contract = JSON.parse(readFileSync(new URL('contract.json', import.meta.url), 'utf8'));

/** @param {string} text */
const failure = text => ({ isError: true, content: [{ type: /** @type {const} */ ('text'), text }] });

serveStdio(() => {
  const mcp = new McpServer({ name: contract.id, version: '0.1.0' }, { capabilities: { tools: {} } });
  // registerTool rejects some valid ids, such as "constructor", so answer from the contract directly.
  mcp.server.setRequestHandler('tools/list', () => ({
    tools: contract.tools.map(tool => ({
      name: tool.id,
      description: tool.summary,
      inputSchema: inputSchema(tool),
      annotations: { readOnlyHint: tool.effect === 'read' },
    })),
  }));
  mcp.server.setRequestHandler('tools/call', async ({ params }) => {
    try {
      const result = await callTool(contract, params.name, params.arguments ?? {}, { handle, authorize });
      return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] };
    } catch (error) {
      if (error instanceof ContractError) return failure(error.message);
      // Other errors can hold private data, and MCP hosts can keep stderr, so report only the tool id.
      console.error(`Tool "${params.name}" failed.`);
      return failure('The tool failed.');
    }
  });
  return mcp;
});

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import studio from '../package.json' with { type: 'json' };
import { validateBlueprint, type Blueprint } from './blueprint.js';

export type ScaffoldFile = { path: string; content: string };
export type Scaffold = { files: ScaffoldFile[]; digest: string };

const template = (path: string) =>
  readFileSync(new URL('scaffold-templates/' + path, import.meta.url), 'utf8');

// Templates are copied as they are. Blueprint text must never reach a source file.
const templates = {
  contracts: template('lib/contracts.mjs'),
  handlers: template('servers/template/handlers.mjs'),
  server: template('servers/template/server.mjs'),
  contractTest: template('tests/contract.test.mjs'),
  protocolTest: template('tests/protocol.test.mjs'),
};

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

// A JSON string is a valid YAML string, except for two characters that YAML forbids unescaped.
const quoted = (value: string) => JSON.stringify(value)
  .replace(/[\uFFFE\uFFFF]/g, character => '\\u' + character.charCodeAt(0).toString(16));

const frontmatter = (name: string, description: string) =>
  `---\nname: ${quoted(name)}\ndescription: ${quoted(description)}\n---\n\n`;

// Callers put this after other text on a line, so only inline Markdown and HTML need escapes.
const inline = (value: string) => value.trim().replace(/[\\`*_[\]<>&~|]/g, '\\$&');

const list = (items: string[]) => items.map(item => '- ' + item).join('\n') || 'None.';

const packageJson = (title: string) => json({
  name: 'agent-scaffold',
  version: '0.1.0',
  description: title,
  private: true,
  type: 'module',
  engines: studio.engines,
  scripts: {
    test: 'node --test tests/contract.test.mjs tests/protocol.test.mjs',
    'test:contract': 'node --test tests/contract.test.mjs',
  },
  dependencies: { '@modelcontextprotocol/server': studio.dependencies['@modelcontextprotocol/server'] },
  devDependencies: { '@modelcontextprotocol/client': studio.devDependencies['@modelcontextprotocol/client'] },
});

function readme(servers: Blueprint['servers']) {
  const describe = (kind: Blueprint['servers'][number]['kind']) => list(servers.filter(server => server.kind === kind)
    .map(({ id, tools }) => `\`${id}\`: ` + tools.map(tool => `\`${tool.id}\` (${tool.effect})`).join(', ')));
  return `# Agent scaffold

Starter files generated from \`blueprint.json\`. This project is not finished:

- Dependencies are not installed. Run \`npm install\` before you start a server or run the protocol tests.
- Handlers need implementation. Every tool reports "not implemented" until you add its function to \`servers/<id>/handlers.mjs\`.
- Write tools are denied until you replace \`authorize\` in \`servers/<id>/handlers.mjs\` with a function that returns \`true\` for an approved call.
- The other guardrails are instructions in \`agents/\`. No generated code enforces them.

## Generated servers

Start a server with \`node servers/<id>/server.mjs\`. It uses stdio.

${describe('scaffold')}

## Existing servers

No code is generated for these servers. Set up each one yourself and connect it to the agents that use its tools.

${describe('existing')}

## Tests

- \`npm run test:contract\` checks the contracts and needs no installed packages.
- \`npm test\` also starts each generated server and checks it with an MCP client.

Each blueprint seam is a todo in \`tests/contract.test.mjs\`. A todo is not a passing result. Replace it with a test once the behavior exists.
`;
}

function agentFile(agent: Blueprint['agents'][number], { components, servers, guardrails }: Blueprint) {
  const pick = <T extends { id: string }>(ids: string[], items: T[]) =>
    ids.map(id => items.find(item => item.id === id)!);
  const tools = servers.flatMap(server => server.tools.map(tool => ({ ...tool, server: server.id })));
  return frontmatter(agent.id, agent.role) + `Role: ${inline(agent.role)}

## Components

${list(pick(agent.components, components).map(({ id, kind, name, summary }) =>
    `\`${id}\` (${kind}): ${inline(name)}. ${inline(summary)}`))}

## Tools

${list(pick(agent.tools, tools).map(({ id, server, effect, summary }) =>
    `\`${id}\` on \`${server}\` (${effect}): ${inline(summary)}`))}

## Skills

${list(agent.skills.map(id => `[\`${id}\`](../skills/${id}/SKILL.md)`))}

## Guardrails

${list(pick(agent.guardrails, guardrails).map(({ id, kind, rule }) => `\`${id}\` (${kind}): ${inline(rule)}`))}
`;
}

export function buildScaffold(input: unknown): Scaffold {
  const blueprint = validateBlueprint(input);
  const { title, agents, servers, skills } = blueprint;
  const files = [
    { path: 'package.json', content: packageJson(title) },
    { path: 'README.md', content: readme(servers) },
    { path: 'blueprint.json', content: json(blueprint) },
    ...agents.map(agent => ({ path: `agents/${agent.id}.md`, content: agentFile(agent, blueprint) })),
    ...skills.map(({ id, description, instructions }) =>
      ({ path: `skills/${id}/SKILL.md`, content: frontmatter(id, description) + instructions.trimEnd() + '\n' })),
    { path: 'lib/contracts.mjs', content: templates.contracts },
    ...servers.filter(({ kind }) => kind === 'scaffold').flatMap(({ id, tools }) => [
      { path: `servers/${id}/contract.json`, content: json({ id, tools }) },
      { path: `servers/${id}/handlers.mjs`, content: templates.handlers },
      { path: `servers/${id}/server.mjs`, content: templates.server },
    ]),
    { path: 'tests/contract.test.mjs', content: templates.contractTest },
    { path: 'tests/protocol.test.mjs', content: templates.protocolTest },
  ];
  return { files, digest: createHash('sha256').update(JSON.stringify(files)).digest('hex') };
}

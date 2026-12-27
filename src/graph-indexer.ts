import { createHash } from 'node:crypto';
import { constants, open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { parse as parseYaml } from 'yaml';
import { blueprintDigest, validateBlueprint } from './blueprint.js';
import { nodesInput, type GraphConfidence, type GraphEntity } from './memory-store.js';
import type { WorkflowHead } from './projects.js';
import { checkSecret } from './sensitive.js';
import { checkedDirectory } from './spec-save.js';
import { fileSource, type GraphFacts, type GraphIndexStore, type IndexedFile } from './sqlite-graph-store.js';

export type IndexReport = {
  indexed: number; unchanged: number; removed: number; rejected: { path: string; reason: string }[];
};

// Change this when the same file should produce different facts.
const indexerVersion = 1;
const codeFile = /\.[cm]?[jt]sx?$/;
const dataFile = /\.(?:json|ya?ml)$/;
// Most data files are neither format, so look for a marker before parsing one.
const dataMarker = /\b(?:openapi|swagger)["']?\s*:|casewright-blueprint\/v1/;
const maxBytes = 2 * 1024 * 1024;
// A small file can multiply many servers by many paths.
const maxEndpoints = 10_000;
const skippedFolders = ['node_modules', 'dist', 'build', 'coverage'];
const linked = 'Symbolic links are not followed.';
const unreadable = 'The file could not be read.';

const resolution: ts.CompilerOptions = {
  allowJs: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
};

type Import = [specifier: string, target: string | null];

function relativeImports(text: string): string[] {
  const specifiers = ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName)
    .filter(specifier => /^\.\.?(?:\/|$)/.test(specifier));
  for (const specifier of specifiers) checkSecret('Import', specifier);
  return [...new Set(specifiers)].sort();
}

// Resolve against the scanned paths only, so an import can never probe the disk.
function resolveImports(directory: string, path: string, specifiers: string[], paths: ReadonlySet<string>): Import[] {
  const found = (file: string) => relative(directory, file).replaceAll('\\', '/');
  const host = { fileExists: (file: string) => paths.has(found(file)), readFile: (): undefined => undefined };
  const from = join(directory, path).replaceAll('\\', '/');
  return specifiers.map(specifier => {
    const { resolvedModule } = ts.resolveModuleName(specifier, from, resolution, host);
    return [specifier, resolvedModule ? found(resolvedModule.resolvedFileName) : null];
  });
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap(element => ts.isBindingElement(element) ? boundNames(element.name) : []);
}

function exportedNames(statement: ts.Statement): string[] {
  if (ts.isExportAssignment(statement)) return statement.isExportEquals ? [] : ['default'];
  if (ts.isExportDeclaration(statement)) {
    const { exportClause } = statement;
    if (!exportClause) return [];
    return ts.isNamedExports(exportClause) ? exportClause.elements.map(({ name }) => name.text) : [exportClause.name.text];
  }
  const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : [];
  const has = (kind: ts.SyntaxKind) => modifiers.some(modifier => modifier.kind === kind);
  if (!has(ts.SyntaxKind.ExportKeyword)) return [];
  if (has(ts.SyntaxKind.DefaultKeyword)) return ['default'];
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap(({ name }) => boundNames(name));
  const { name } = statement as ts.DeclarationStatement;
  return name ? [name.text] : [];
}

const httpMethods = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'];
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// A registration such as app.get('/orders/:id', handler). The receiver is matched by name, so the edge is a guess.
function serverRoutes(source: ts.SourceFile): GraphEntity[] {
  const routes: GraphEntity[] = [], nodes: ts.Node[] = [source];
  // A loop instead of recursion, because imported code can nest deeply.
  for (const node of nodes) {
    ts.forEachChild(node, child => { nodes.push(child); });
    if (!ts.isCallExpression(node) || node.arguments.length < 2 || !ts.isPropertyAccessExpression(node.expression)) continue;
    const { expression: receiver, name: { text: method } } = node.expression;
    const [route] = node.arguments;
    if (!ts.isIdentifier(receiver) || !/^(?:app|server|fastify)$|router$/i.test(receiver.text) ||
        !httpMethods.includes(method) || !ts.isStringLiteralLike(route) || !route.text.startsWith('/')) continue;
    routes.push({ kind: 'api_endpoint', key: `${method.toUpperCase()} ${route.text.replace(/:(\w+)/g, '{$1}')}` });
  }
  return routes;
}

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Every fact about a file depends on that file, which is how a change reaches the rest of the graph.
function factsAbout(path: string, declared: GraphEntity[]): GraphFacts {
  const file: GraphEntity = { kind: 'file', key: path };
  return { nodes: [file, ...declared], edges: declared.map(from => ({ from, to: file, confidence: 'verified' })) };
}

function indexCode(path: string, text: string, imports: Import[]): GraphFacts {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  if ((source as typeof source & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length)
    throw new Error('The code has a syntax error.');
  const names = new Set(source.statements.flatMap(exportedNames));
  const facts = factsAbout(path, [...names].map(name => ({ kind: 'symbol', key: `${path}#${name}` })));
  for (const endpoint of serverRoutes(source)) {
    facts.nodes.push(endpoint);
    facts.edges.push({ from: endpoint, to: facts.nodes[0], confidence: 'inferred' });
  }
  for (const key of new Set(imports.map(([, target]) => target))) {
    if (key === null) continue;
    const imported: GraphEntity = { kind: 'file', key };
    facts.nodes.push(imported);
    facts.edges.push({ from: facts.nodes[0], to: imported, confidence: 'verified' });
  }
  return facts;
}

// Swagger 2 has one base path. OpenAPI 3 can list several servers, and only their paths matter here.
function basePaths({ basePath = '', servers = [] }: Record<string, unknown>): string[] {
  if (!Array.isArray(servers)) throw new Error('The OpenAPI server list is not valid.');
  const urls: unknown[] = servers.length ? servers.map(server => isObject(server) ? server.url : undefined) : [basePath];
  return [...new Set(urls.map(url => {
    if (typeof url !== 'string') throw new Error('The OpenAPI server list is not valid.');
    const path = url.replace(/^(?:[^/]*:)?\/\/[^/]*/, '');
    return path.split('/').filter(part => part && part !== '.').map(part => '/' + part).join('');
  }))];
}

export function indexOpenApi(path: string, input: unknown): GraphFacts {
  if (!isObject(input)) throw new Error('The OpenAPI file is not valid.');
  // Paths may be missing, but not null.
  const { paths = {} } = input;
  if (!isObject(paths)) throw new Error('The OpenAPI paths are not valid.');
  const bases = basePaths(input);
  const routes = Object.entries(paths).filter(([route]) => route.startsWith('/'));
  if (routes.length * bases.length > maxEndpoints) throw new Error('The OpenAPI file has too many endpoints.');
  const endpoints = routes.flatMap(([route, item]) => {
    if (!isObject(item)) throw new Error('The OpenAPI paths are not valid.');
    const methods = httpMethods.filter(method => method in item);
    if (!methods.every(method => isObject(item[method]))) throw new Error('An OpenAPI operation is not valid.');
    return methods.flatMap(method => bases.map((base): GraphEntity => ({ kind: 'api_endpoint', key: `${method.toUpperCase()} ${base}${route}` })));
  });
  return factsAbout(path, endpoints);
}

export function indexBlueprint(path: string, input: unknown): GraphFacts {
  const { agents, servers } = validateBlueprint(input);
  // Ids are unique within one blueprint only.
  const entity = (kind: 'agent' | 'mcp_tool', id: string): GraphEntity => ({ kind, key: `${path}#${id}` });
  const facts = factsAbout(path, [
    ...agents.map(({ id }) => entity('agent', id)),
    ...servers.flatMap(({ tools }) => tools.map(({ id }) => entity('mcp_tool', id))),
  ]);
  for (const { id, tools } of agents)
    for (const tool of tools)
      facts.edges.push({ from: entity('agent', id), to: entity('mcp_tool', tool), confidence: 'verified' });
  return facts;
}

function indexData(path: string, text: string): { facts: GraphFacts; blueprint?: string } | undefined {
  // Aliases stay within the parser's expansion limit, and warnings would print file contents.
  const data: unknown = path.endsWith('.json') ? JSON.parse(text) : parseYaml(text, { merge: true, logLevel: 'error' });
  if (!isObject(data)) return;
  if (data.format === 'casewright-blueprint/v1') return { facts: indexBlueprint(path, data), blueprint: blueprintDigest(data) };
  if ((data.openapi ?? data.swagger) !== undefined) return { facts: indexOpenApi(path, data) };
}

async function readWorkspaceFile(directory: string, path: string) {
  const file = resolve(directory, path);
  if (isAbsolute(path) || path.startsWith('..') || relative(directory, file).replaceAll('\\', '/') !== path)
    throw new Error('The path is outside the workspace.');
  // NONBLOCK keeps a pipe from stopping the scan.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(file, flags).catch(() => { throw new Error(unreadable); });
  try {
    // A folder can become a link after the scan lists it, so check the file that is already open.
    const opened = await handle.stat({ bigint: true });
    const current = await stat(file, { bigint: true });
    if (await realpath(file) !== file || opened.ino !== current.ino || opened.dev !== current.dev) throw new Error(linked);
    if (!opened.isFile()) throw new Error(unreadable);
    if (opened.size > maxBytes) throw new Error('The file is larger than 2 MiB.');
    return await handle.readFile();
  } catch (error) {
    // System errors name the full path.
    throw error.code ? new Error(unreadable) : error;
  } finally {
    await handle.close();
  }
}

// The saved entry, and whether its imports were resolved against the same paths.
type Known = { file: IndexedFile; samePaths: boolean };

/**
 * Read one workspace file. The facts are left out when nothing changed, and other formats return nothing.
 * Errors never quote the file.
 */
export async function indexFile(
  directory: string, path: string, paths: ReadonlySet<string> = new Set([path]), known?: Known,
): Promise<IndexedFile & { facts?: GraphFacts } | undefined> {
  const bytes = await readWorkspaceFile(directory, path);
  try {
    return parseFile(directory, path, new TextDecoder('utf-8', { fatal: true }).decode(bytes), paths, known);
  } catch {
    throw new Error('The file is malformed or contains a possible secret.');
  }
}

function parseFile(directory: string, path: string, text: string, paths: ReadonlySet<string>, known?: Known) {
  const code = codeFile.test(path);
  if (!code && !(dataFile.test(path) && dataMarker.test(text))) return;
  const hash = sha256([indexerVersion, text]);
  const saved = known?.file.hash === hash ? known.file : undefined;
  if (saved && (!code || known.samePaths)) return saved;
  if (!code) return withCheckedNames({ path, hash, ...indexData(path, text) });

  // Another file can appear or disappear and change where an unchanged import leads.
  const specifiers = saved ? (JSON.parse(saved.imports) as Import[]).map(([specifier]) => specifier) : relativeImports(text);
  const resolved = resolveImports(directory, path, specifiers, paths);
  const imports = JSON.stringify(resolved);
  if (saved?.imports === imports) return saved;
  return withCheckedNames({ path, hash, imports, facts: indexCode(path, text, resolved) });
}

// Check the names here, so one bad file cannot fail the transaction that saves the others.
function withCheckedNames(file: IndexedFile & { facts?: GraphFacts }) {
  if (!file.facts) return;
  nodesInput.parse(file.facts.nodes.map(node => ({ ...node, source: fileSource(file.path), version: 1 })));
  return file;
}

type Target = { method?: string; url: string };

// The requests a scenario names. Opening a page counts as a GET of its path.
function targets({ plan, scenario }: WorkflowHead): Target[] {
  if (scenario && scenario.kind !== 'browser') {
    const { payload } = scenario;
    return 'url' in payload ? [{ method: 'method' in payload ? payload.method : undefined, url: payload.url }] : [];
  }
  return [{ method: 'GET', url: plan.url }, ...plan.steps.flatMap(({ path, method = 'GET' }) => path ? [{ method, url: path }] : [])];
}

// Without the application's own address only the method and path can match, so these links stay inferred.
function reaches({ method, url }: Target, endpoint: string) {
  const space = endpoint.indexOf(' ');
  if (method && method !== endpoint.slice(0, space)) return false;
  // The base only resolves paths.
  const actual = URL.parse(url, 'http://127.0.0.1')?.pathname.split('/') ?? [];
  const expected = endpoint.slice(space + 1).split('/');
  return actual.length === expected.length &&
    expected.every((part, i) => part === actual[i] || (/\{.+\}/.test(part) && actual[i] !== ''));
}

function scenarioLinks(store: GraphIndexStore): GraphFacts {
  const endpoints = [...new Set(store.declared('api_endpoint').map(({ key }) => key))];
  const agents = store.declared('agent');
  const blueprints = store.indexedFiles().filter(file => file.blueprint);
  const facts: GraphFacts = { nodes: [], edges: [] };
  for (const workflow of store.workflows()) {
    const from: GraphEntity = { kind: 'scenario', key: `${workflow.source}/${workflow.id}` };
    const link = (to: GraphEntity, confidence: GraphConfidence) => {
      facts.nodes.push(from, to);
      facts.edges.push({ from, to, confidence });
    };
    const requests = targets(workflow);
    for (const key of endpoints)
      if (requests.some(request => reaches(request, key))) link({ kind: 'api_endpoint', key }, 'inferred');
    const digest = workflow.scenario?.blueprint?.digest;
    for (const { path, blueprint } of blueprints) {
      if (blueprint !== digest) continue;
      link({ kind: 'file', key: path }, 'verified');
      // The scenario names the blueprint, not the agent it exercises.
      for (const agent of agents) if (agent.path === path) link({ kind: 'agent', key: agent.key }, 'inferred');
    }
  }
  return facts;
}

async function workspaceFiles(directory: string) {
  const files: string[] = [], folders = [''], rejected: IndexReport['rejected'] = [];
  for (const folder of folders) {
    const entries = await readdir(join(directory, folder), { withFileTypes: true }).catch(() => {
      rejected.push({ path: folder, reason: 'The folder could not be read.' });
      return [];
    });
    for (const entry of entries) {
      const path = folder + entry.name;
      if (entry.name.startsWith('.') || skippedFolders.includes(entry.name)) continue;
      if (entry.isSymbolicLink()) rejected.push({ path, reason: linked });
      else if (entry.isDirectory()) folders.push(path + '/');
      else if (codeFile.test(path) || dataFile.test(path)) files.push(path);
    }
  }
  return { files: files.sort(), rejected };
}

// A file name is untrusted too, and a report can end up in a log.
function reportedPath(path: string) {
  try {
    checkSecret('Path', path);
    return path;
  } catch {
    return '[path withheld]';
  }
}

/** Bring the graph up to date with one folder. The graph describes one workspace at a time. */
export async function indexWorkspace(root: string, store: GraphIndexStore): Promise<IndexReport> {
  const { directory } = await checkedDirectory(root);
  const { files, rejected } = await workspaceFiles(directory);
  const paths = new Set(files);
  // A relative import can leave the folder and come back by name, so the folder decides where it leads too.
  const scan = sha256([directory, files]);
  const known = new Map(store.indexedFiles().map(({ scan: resolved, ...file }): [string, Known] =>
    [file.path, { file, samePaths: resolved === scan }]));
  const changed: (IndexedFile & { facts: GraphFacts })[] = [];
  let unchanged = 0;
  for (const path of files) {
    try {
      const file = await indexFile(directory, path, paths, known.get(path));
      if (!file) continue;
      known.delete(path);
      const { facts } = file;
      if (facts) changed.push({ ...file, facts });
      else unchanged++;
    } catch (error) {
      rejected.push({ path, reason: error.message });
    }
  }
  // A rejected file loses its old facts and has no saved hash, so the next run reads it again.
  store.saveFiles(changed, [...known.keys()], scan);
  store.saveScenarioLinks(scenarioLinks(store));
  rejected.sort((a, b) => a.path < b.path ? -1 : 1);
  return {
    indexed: changed.length, unchanged, removed: known.size,
    rejected: rejected.map(({ path, reason }) => ({ path: reportedPath(path), reason })),
  };
}

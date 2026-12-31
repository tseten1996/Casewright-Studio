import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { evaluateAssertions, type ScenarioAssertion, validateAssertions } from './assertions.js';
import { type Blueprint, blueprintDigest, checkSecrets, reviewBlueprint, validateBlueprint } from './blueprint.js';
import type { CassetteSession } from './cassette.js';
import { type ApprovedFaults, InjectedFault, type InjectedRecord, withFaultInjection } from './resilience.js';
import { validateScenario } from './scenario.js';
import { sensitiveSegment } from './sensitive.js';
import { checkIdempotency, evaluateSupportPolicy, idempotencyKeysSchema, policyChecksSchema } from './support-eval.js';

type SchemaCheck = Extract<ScenarioAssertion, { check: 'schema' }>;

const cap = (max: number) => z.int().min(1).max(max);
const id = z.string().min(1).max(64);
const text = z.string().max(20_000);

const specSchema = z.strictObject({
  format: z.literal('casewright-agent-eval/v1'),
  // validateBlueprint and validateAssertions check these after the rest parses.
  blueprint: z.custom<Blueprint>(),
  // The agent that receives the scenario prompt.
  agent: id,
  // Every tool call the run must make, in order.
  expectedTools: z.array(id).max(1000),
  contracts: z.array(z.strictObject({ tool: id, schema: z.custom<SchemaCheck['schema']>() })).max(1000),
  // What the human reviewer grants when an agent asks. Each entry allows one call.
  approvals: z.array(z.strictObject({
    agent: id, tool: id, arguments: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  })).max(100),
  limits: z.strictObject({ maxSteps: cap(1000), maxHops: z.int().min(0).max(50), maxTokens: cap(1_000_000_000) }),
  // The arguments that identify one side effect of a tool, which must happen at most once.
  idempotencyKeys: idempotencyKeysSchema.optional(),
  policyChecks: policyChecksSchema.optional(),
});
export type AgentScenarioSpec = z.infer<typeof specSchema>;

const toolRequest = { tool: id, arguments: z.record(z.string(), z.json()) };
const count = z.int().min(0);
const turnSchema = z.strictObject({
  decision: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('tool'), ...toolRequest }),
    z.strictObject({ action: z.literal('approval'), ...toolRequest }),
    z.strictObject({ action: z.literal('delegate'), agent: id, prompt: text }),
    z.strictObject({ action: z.literal('finish'), output: text }),
  ]),
  usage: z.strictObject({ input: count, output: count }),
});
export type AgentTurn = z.infer<typeof turnSchema>;
type Decision = AgentTurn['decision'];
type ToolRequest = { tool: string; arguments: Record<string, unknown> };
type Usage = AgentTurn['usage'];
type TurnResult = { output: unknown } | { error: string } | { granted: boolean };

export type AgentRequest = { agent: string; prompt: string; history: { decision: Decision; result: TurnResult }[] };

// Replay needs only the session. Without one, the mocks answer directly.
export type AgentSource = {
  decide?: (request: AgentRequest, signal?: AbortSignal) => Promise<unknown>;
  tools?: Record<string, (args: Record<string, unknown>, signal?: AbortSignal) => unknown>;
  session?: CassetteSession & { finish?(): void };
  // The state that the mocked tools leave behind. Read once, after the last decision.
  state?: () => unknown;
  // Faults to apply to the mocks. A recording keeps their effects, so a replay takes none.
  faults?: ApprovedFaults;
  // Decides instead of the agent when an injected fault stops its AI provider.
  fallback?: (request: AgentRequest, fault: InjectedFault, signal?: AbortSignal) => Promise<unknown>;
};

// Holds agent and tool output as received, so scrub it before showing or saving it.
export type TrajectoryGraph = {
  agents: { run: number; agent: string; parent: number | null; hop: number; prompt: string; output?: string; usage: Usage }[];
  decisions: { step: number; run: number; action: Decision['action']; target?: string; granted?: boolean; usage: Usage }[];
  toolCalls: {
    step: number; run: number; tool: string; effect?: 'read' | 'write'; arguments: Record<string, unknown>;
    status: 'refused' | 'failed' | 'completed'; output?: unknown; error?: string;
  }[];
  usage: Usage;
  // Present only when a policy checks the final state.
  state?: unknown;
};

export type AgentRule =
  | 'agent-error' | 'invalid-turn' | 'forbidden-tool' | 'input-contract' | 'missing-approval' | 'missing-mock' | 'output-contract'
  | 'unknown-agent' | 'delegation-cycle' | 'max-hops' | 'max-steps' | 'max-tokens' | 'tool-selection' | 'duplicate-action' | 'policy' | 'cassette' | 'cancelled';
export type AgentViolation = { rule: AgentRule; message: string };
export type AgentScenarioResult = { passed: boolean; violation?: AgentViolation; graph: TrajectoryGraph; faults?: InjectedRecord[] };

class Violation extends Error {
  constructor(readonly rule: AgentRule, message: string) {
    super(message);
  }
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

// Names the first mismatch without quoting the payload.
function contractProblem(payload: unknown, schema: SchemaCheck['schema']): string | undefined {
  const [{ diff: [first] }] = evaluateAssertions(payload, [{ check: 'schema', path: '', schema }]);
  return first && `${first.path || 'value'}: ${first.expected}`;
}

function survivesJson(value: unknown) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value !== 'object') return ['string', 'boolean', 'object'].includes(typeof value);
  return Array.isArray(value) || [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

// Reads the input once, so what is validated is also what is used. An undefined member is only a missing value.
function snapshot(input: unknown, problem: Error): unknown {
  function check(this: unknown, key: string, value: unknown) {
    const missing = value === undefined && key !== '' && !Array.isArray(this);
    // Zod drops __proto__, which would hide it from a strict contract.
    if (key === '__proto__' || !(missing || survivesJson(value))) throw problem;
    return value;
  }
  try {
    return JSON.parse(JSON.stringify(input, check));
  } catch {
    // Unsupported, cyclic or too deep.
    throw problem;
  }
}

function checkPolicyReferences({ blueprint, idempotencyKeys = [], policyChecks = [] }: AgentScenarioSpec) {
  const inputs = new Map(blueprint.servers.flatMap(server => server.tools).map(tool => [tool.id, tool.inputs.map(input => input.id)]));
  const uses: [tool: string, names: string[]][] = idempotencyKeys.map(key => [key.tool, key.arguments]);
  for (const check of policyChecks) {
    if (check.check === 'final-state') continue;
    uses.push([check.tool, check.check === 'requires' ? check.same : []]);
    if (check.check === 'requires') uses.push([check.after.tool, check.same]);
    if (check.check === 'escalates') uses.push(...check.when.map(({ tool }): [string, string[]] => [tool, []]));
  }
  if (uses.some(([tool, names]) => !inputs.has(tool) || names.some(name => !inputs.get(tool).includes(name))))
    throw new Error('Agent specification policy names an unknown tool or argument.');
  if (new Set(idempotencyKeys.map(key => key.tool)).size !== idempotencyKeys.length)
    throw new Error('Give each tool one idempotency key.');
}

export function validateAgentSpec(input: unknown): AgentScenarioSpec {
  const approvals = snapshot((input as AgentScenarioSpec)?.approvals, new Error('Agent specification approvals must be JSON data.'));
  const result = specSchema.safeParse({ ...(input as AgentScenarioSpec), approvals });
  if (!result.success) {
    // Zod can quote unknown keys, so name only the known path.
    const field = ['Agent specification', result.error.issues[0].path.join('.')].filter(Boolean).join(' ');
    throw new Error(`${field} is missing, unsupported or has an unknown field.`);
  }
  const spec = result.data;
  spec.blueprint = validateBlueprint(spec.blueprint);
  spec.contracts = spec.contracts.map(({ tool, schema }) => {
    const [check] = validateAssertions([{ check: 'schema', path: '', schema }]);
    return { tool, schema: (check as SchemaCheck).schema };
  });
  checkSecrets(spec.approvals, ['approvals']);
  // An ordinary-looking password has no pattern to detect, so judge it by its name, as assertions do.
  const stated = spec.approvals.flatMap(approval => Object.entries(approval.arguments))
    .some(([name, value]) => sensitiveSegment(name) && value !== '' && typeof value !== 'boolean');
  if (stated) throw new Error('Agent specification approvals cannot state the value of a sensitive argument.');

  const agents = new Set(spec.blueprint.agents.map(agent => agent.id));
  const tools = new Set(spec.blueprint.servers.flatMap(server => server.tools.map(tool => tool.id)));
  const contracted = spec.contracts.map(contract => contract.tool);
  const unknown = [spec.agent, ...spec.approvals.map(approval => approval.agent)].some(name => !agents.has(name)) ||
    [...spec.expectedTools, ...contracted, ...spec.approvals.map(approval => approval.tool)].some(name => !tools.has(name));
  if (unknown) throw new Error('Agent specification names an unknown agent or tool.');
  if (new Set(contracted).size !== contracted.length) throw new Error('Give each tool one output contract.');
  checkPolicyReferences(spec);
  return spec;
}

export function agentSpecDigest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(validateAgentSpec(input))).digest('hex');
}

export async function runAgentScenario(
  scenarioInput: unknown, specInput: unknown, { decide, tools = {}, session, state, faults: approvedFaults, fallback }: AgentSource, signal?: AbortSignal,
): Promise<AgentScenarioResult> {
  const scenario = validateScenario(scenarioInput);
  if (scenario.kind !== 'agent') throw new Error('Only an agent scenario has a trajectory to evaluate.');
  const { blueprint, agent: entry, expectedTools, contracts, approvals, limits, idempotencyKeys = [], policyChecks = [] } =
    validateAgentSpec(specInput);
  if (scenario.blueprint?.digest !== blueprintDigest(blueprint))
    throw new Error('Link the scenario to the exact blueprint in its agent specification.');
  if (!decide && !session?.replaying) throw new Error('Provide a mocked agent or a replay cassette.');
  if (approvedFaults && session?.replaying) throw new Error('A replay cannot inject faults. Record the run with its fault profile instead.');

  const agentsById = new Map(blueprint.agents.map(agent => [agent.id, agent]));
  const toolsById = new Map(blueprint.servers.flatMap(server => server.tools).map(tool => [tool.id, tool]));
  const faults = approvedFaults &&
    withFaultInjection(approvedFaults, { targets: { tool: [...toolsById.keys()], llm: [...agentsById.keys()] } }, signal);
  const injected = faults && { faults: faults.injected };
  const outputs = new Map(contracts.map(({ tool, schema }) => [tool, schema]));
  // These agents have a write tool but no human-approval guardrail, so none of their writes can be allowed.
  const ungated = new Set(reviewBlueprint(blueprint)
    .filter(finding => finding.rule === 'agent/unapproved-write').map(finding => finding.item));
  const available = [...approvals];
  const granted: (ToolRequest & { run: number })[] = [];
  const graph: TrajectoryGraph = { agents: [], decisions: [], toolCalls: [], usage: { input: 0, output: 0 } };

  function checkCancelled() {
    if (signal?.aborted) throw new Violation('cancelled', 'The run was cancelled.');
  }

  async function call(
    kind: 'llm' | 'tool', name: string, request: unknown, live: (markRepeat: () => void) => Promise<unknown>, checkRepeat?: () => void,
  ): Promise<unknown> {
    return session ? session.call(kind, name, request, live, checkRepeat) : live(() => {});
  }

  async function askAgent(request: AgentRequest) {
    const ask = () => decide(structuredClone(request), signal);
    if (!faults) return ask();
    try {
      return await faults.call('llm', request.agent, ask);
    } catch (error) {
      if (!fallback || !(error instanceof InjectedFault)) throw error;
      return fallback(structuredClone(request), error, signal);
    }
  }

  async function nextTurn(request: AgentRequest): Promise<AgentTurn> {
    checkCancelled();
    // Parser messages can quote the turn, so do not repeat them.
    const invalid = new Violation('invalid-turn', `${request.agent} returned an unsupported decision or no token counts.`);
    let turn: unknown;
    try {
      turn = await call('llm', request.agent, request, async () => snapshot(await askAgent(request), invalid));
    } catch (error) {
      checkCancelled();
      if (error === invalid) throw invalid;
      throw new Violation('agent-error', errorText(error));
    }
    // A decision that arrives after cancellation must not take effect.
    checkCancelled();
    try {
      return turnSchema.parse(turn);
    } catch {
      throw invalid;
    }
  }

  function authorize(agent: string, { tool, arguments: args }: ToolRequest) {
    const definition = toolsById.get(tool);
    if (!agentsById.get(agent).tools.includes(tool)) throw new Violation('forbidden-tool', `${agent} may not call ${tool}.`);
    if (definition.effect === 'write' && ungated.has(agent))
      throw new Violation('forbidden-tool', `${agent} may not call the write tool ${tool} without a human-approval guardrail.`);
    const problem = contractProblem(args, {
      type: 'object', properties: Object.fromEntries(definition.inputs.map(input => [input.id, { type: input.type }])),
      required: definition.inputs.map(input => input.id), additionalProperties: false,
    });
    if (problem) throw new Violation('input-contract', `${tool} arguments do not match their contract (${problem}).`);
  }

  // Removes the match, so each approval allows one call.
  function take<T extends ToolRequest>(list: T[], request: ToolRequest, matches: (item: T) => boolean) {
    const index = list.findIndex(item =>
      matches(item) && item.tool === request.tool && isDeepStrictEqual(item.arguments, request.arguments));
    if (index >= 0) list.splice(index, 1);
    return index >= 0;
  }

  function requestApproval(run: number, agent: string, request: ToolRequest) {
    authorize(agent, request);
    const allowed = take(available, request, item => item.agent === agent);
    if (allowed) granted.push({ ...request, run });
    return allowed;
  }

  async function callTool(run: number, agent: string, request: ToolRequest): Promise<TurnResult> {
    const { tool, arguments: args } = request;
    const node: TrajectoryGraph['toolCalls'][number] = {
      step: graph.decisions.length, run, tool, effect: toolsById.get(tool)?.effect, arguments: args, status: 'refused',
    };
    graph.toolCalls.push(node);
    authorize(agent, request);
    if (!outputs.has(tool)) throw new Violation('output-contract', `${tool} has no output contract.`);
    if (!session?.replaying && !Object.hasOwn(tools, tool)) throw new Violation('missing-mock', `${tool} has no mock.`);
    const duplicate = checkIdempotency(idempotencyKeys, graph.toolCalls, request);
    if (duplicate) throw new Violation('duplicate-action', duplicate);
    if (node.effect === 'write' && !take(granted, request, item => item.run === run))
      throw new Violation('missing-approval', `${agent} called the write tool ${tool} without human approval.`);

    // A repeated delivery reaches the tool again, so it meets the same rules as another call. A replay runs this too,
    // because a cassette can say that a repeat happened but not that it was allowed.
    function checkRepeat() {
      const repeated = checkIdempotency(idempotencyKeys, graph.toolCalls, request);
      if (repeated) throw new Violation('duplicate-action', repeated);
      if (node.effect === 'write' && !take(available, request, item => item.agent === agent))
        throw new Violation('missing-approval', `A repeated delivery of the write tool ${tool} has no human approval of its own.`);
    }

    node.status = 'failed';
    const invalid = new Violation('output-contract', `${tool} returned a result that is not JSON data.`);
    let output: unknown, toolError: unknown;
    try {
      output = await call('tool', tool, args, async markRepeat => {
        // Copied at once, so a repeated delivery cannot change the first result.
        const mock = async () => snapshot(await tools[tool](structuredClone(args), signal), invalid);
        const repeatLive = () => {
          // Marked before the check, so a replay also repeats a refusal.
          markRepeat();
          checkRepeat();
        };
        try {
          return await (faults ? faults.call('tool', tool, mock, repeatLive) : mock());
        } catch (error) {
          toolError = error;
          throw error;
        }
      }, checkRepeat);
    } catch (error) {
      if (error instanceof Violation) throw error;
      node.error = errorText(error);
      // Anything else came from the recorder, whose cassette is now incomplete.
      if (!session?.replaying && error !== toolError) throw new Violation('cassette', node.error);
      // An agent may recover from a tool error, so this alone does not fail the run.
      return { error: node.error };
    }
    const problem = contractProblem(output, outputs.get(tool));
    if (problem) throw new Violation('output-contract', `${tool} returned a result that does not match its contract (${problem}).`);
    Object.assign(node, { status: 'completed', output });
    return { output };
  }

  async function delegate(run: number, path: string[], { agent, prompt }: Extract<Decision, { action: 'delegate' }>) {
    if (!agentsById.has(agent)) throw new Violation('unknown-agent', `${path.at(-1)} delegated to an agent outside the blueprint.`);
    if (path.includes(agent)) throw new Violation('delegation-cycle', `Delegation cycle: ${[...path, agent].join(' -> ')}.`);
    if (path.length > limits.maxHops) throw new Violation('max-hops', `Delegation exceeded ${limits.maxHops} hops.`);
    return runAgent([...path, agent], prompt, run);
  }

  // The path lists the agents from the entry agent to this one.
  async function runAgent(path: string[], prompt: string, parent: number | null): Promise<string> {
    const run = graph.agents.length + 1;
    const agent = path.at(-1);
    const node: TrajectoryGraph['agents'][number] = { run, agent, parent, hop: path.length - 1, prompt, usage: { input: 0, output: 0 } };
    graph.agents.push(node);
    const history: AgentRequest['history'] = [];
    while (true) {
      if (graph.decisions.length >= limits.maxSteps) throw new Violation('max-steps', `The run exceeded ${limits.maxSteps} steps.`);
      const { decision, usage } = await nextTurn({ agent, prompt, history });
      const target = 'tool' in decision ? decision.tool : 'agent' in decision ? decision.agent : undefined;
      const record: TrajectoryGraph['decisions'][number] = {
        step: graph.decisions.length + 1, run, action: decision.action, ...(target !== undefined && { target }), usage,
      };
      graph.decisions.push(record);
      for (const total of [node.usage, graph.usage]) {
        total.input += usage.input;
        total.output += usage.output;
      }
      const spent = graph.usage.input + graph.usage.output;
      if (spent > limits.maxTokens) throw new Violation('max-tokens', `The run used ${spent} of ${limits.maxTokens} tokens.`);

      if (decision.action === 'finish') return node.output = decision.output;
      let result: TurnResult;
      if (decision.action === 'tool') result = await callTool(run, agent, decision);
      else if (decision.action === 'delegate') result = { output: await delegate(run, path, decision) };
      else result = { granted: record.granted = requestApproval(run, agent, decision) };
      history.push({ decision, result });
    }
  }

  async function readState() {
    if (!session?.replaying && !state) throw new Violation('missing-mock', 'The final-state policy has no mocked state.');
    const invalid = new Violation('output-contract', 'The mocked state is not JSON data.');
    try {
      // No tool id has a space, so this cannot stand in for a recorded tool call.
      graph.state = await call('tool', 'final state', {}, async () => snapshot(await state(), invalid));
    } catch (error) {
      if (error === invalid) throw invalid;
      throw new Violation(session ? 'cassette' : 'missing-mock', errorText(error));
    }
    checkCancelled();
  }

  try {
    await runAgent([entry], scenario.payload.prompt, null);
    if (policyChecks.some(({ check }) => check === 'final-state')) await readState();
    try {
      session?.finish?.();
    } catch (error) {
      throw new Violation('cassette', errorText(error));
    }
    const problem = evaluateSupportPolicy(policyChecks, graph.toolCalls, graph.state);
    if (problem) throw new Violation('policy', problem);
    const used = graph.toolCalls.map(node => node.tool);
    if (used.join() !== expectedTools.join())
      throw new Violation('tool-selection', `Expected tools ${expectedTools.join(', ') || 'none'}, but the run used ${used.join(', ') || 'none'}.`);
  } catch (error) {
    if (!(error instanceof Violation)) throw error;
    return { passed: false, violation: { rule: error.rule, message: error.message }, graph, ...injected };
  }
  return { passed: true, graph, ...injected };
}

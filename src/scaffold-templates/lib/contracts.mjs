/**
 * @typedef {{ id: string, type: string }} Input
 * @typedef {{ id: string, summary: string, effect: string, inputs: Input[] }} Tool
 * @typedef {{ id: string, tools: Tool[] }} Contract
 * @typedef {(id: string, input: Record<string, unknown>) => unknown} ToolFunction
 */

// The server sends only these messages to clients, so never put private data in one.
export class ContractError extends Error {}

/** @param {Tool} tool */
export function inputSchema({ inputs }) {
  return {
    type: /** @type {const} */ ('object'),
    properties: Object.fromEntries(inputs.map(({ id, type }) => [id, { type }])),
    required: inputs.map(({ id }) => id),
    additionalProperties: false,
  };
}

/** @param {Tool} tool @param {unknown} input */
function checkInput({ inputs }, input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new ContractError('Tool input must be an object.');
  // Copy and freeze the input so the authorization function and the handler see the same values.
  const checked = Object.freeze({ ...input });
  for (const { id, type } of inputs) {
    if (!Object.hasOwn(checked, id)) throw new ContractError(`Input "${id}" is missing.`);
    if (typeof checked[id] !== type || (type === 'number' && !Number.isFinite(checked[id])))
      throw new ContractError(`Input "${id}" must be a ${type}.`);
  }
  if (Object.keys(checked).length !== inputs.length) throw new ContractError('Tool input has an undeclared field.');
  return checked;
}

/**
 * Checks a call against the contract, then runs the handler.
 *
 * @param {Contract} contract
 * @param {string} id
 * @param {unknown} input
 * @param {{ handle: ToolFunction, authorize?: ToolFunction }} functions
 */
export async function callTool(contract, id, input, { handle, authorize }) {
  const tool = contract.tools.find(tool => tool.id === id);
  if (!tool) throw new ContractError('Unknown tool.');
  const checked = checkInput(tool, input);
  if (tool.effect !== 'read' && await authorize?.(id, checked) !== true)
    throw new ContractError(`Write tool "${id}" is not authorized.`);
  return handle(id, checked);
}

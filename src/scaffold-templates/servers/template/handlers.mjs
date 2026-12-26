import { ContractError } from '../../lib/contracts.mjs';

/** @typedef {import('../../lib/contracts.mjs').ToolFunction} ToolFunction */

// Add one function for each tool id in contract.json. Return a value that JSON can represent.
/** @type {Record<string, (input: Record<string, unknown>) => unknown>} */
const handlers = {};

/** @type {ToolFunction} */
export function handle(id, input) {
  if (!Object.hasOwn(handlers, id)) throw new ContractError(`Tool "${id}" is not implemented.`);
  return handlers[id](input);
}

// Every write tool is denied until this is a function that returns true for an approved call.
/** @type {ToolFunction | undefined} */
export const authorize = undefined;

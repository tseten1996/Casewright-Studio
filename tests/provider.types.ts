import type { ProposalProvider } from '../src/proposal.js';

type RequireProvider<T extends ProposalProvider> = T;
// @ts-expect-error A boolean is not a repair choice.
type InvalidProvider = RequireProvider<{ propose(): Promise<{ choice: boolean }> }>;
// @ts-expect-error A provider must return an operation or a choice.
type EmptyProvider = RequireProvider<{ propose(): Promise<{}> }>;

import type { CommandName, CommandResult } from './registry'

/** The one call from the Worker into an account's object. The RPC stub's type drops `execute`'s type parameter, so the cast lives here and not at a call site. */
export const runCommand = <N extends CommandName>(env: Env, account: string, name: N, params: unknown): Promise<CommandResult<N>> =>
	env.ACCOUNT.getByName(account).execute(name, params) as Promise<CommandResult<N>>

import type { Caller } from '../scopes'
import type { CommandName, CommandResult } from './registry'

/** The one call from the Worker into an account's object, made as whoever asked: their scopes and, for a generated key, its id. The RPC stub's type drops `execute`'s type parameter, so the cast lives here and not at a call site. */
export const runCommand = <N extends CommandName>(env: Env, account: string, name: N, params: unknown, caller: Caller): Promise<CommandResult<N>> =>
	env.ACCOUNT.getByName(account).execute(name, params, caller) as Promise<CommandResult<N>>

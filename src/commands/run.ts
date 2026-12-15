import type { Scope } from '../scopes'
import type { CommandName, CommandResult } from './registry'

/** The one call from the Worker into an account's object, made with the scopes of whoever asked. The RPC stub's type drops `execute`'s type parameter, so the cast lives here and not at a call site. */
export const runCommand = <N extends CommandName>(env: Env, account: string, name: N, params: unknown, scopes: readonly Scope[]): Promise<CommandResult<N>> =>
	env.ACCOUNT.getByName(account).execute(name, params, scopes) as Promise<CommandResult<N>>

import type * as v from 'valibot'
import { accountCommands } from './account'
import { authCommands } from './auth'
import { chatCommands } from './chats'
import { contactCommands } from './contacts'
import { keyCommands } from './key'
import { mediaCommands } from './media'
import { messageCommands } from './messages'
import { modeCommands } from './mode'
import { pagesCommands } from './pages'
import { sendCommands } from './send'
import { syncCommands } from './sync'
import { CommandError } from './define'
import type { Command, CommandFailure } from './define'

const defined = { ...authCommands, ...keyCommands, ...pagesCommands, ...modeCommands, ...accountCommands, ...syncCommands, ...chatCommands, ...messageCommands, ...sendCommands, ...contactCommands, ...mediaCommands } satisfies Record<string, Command>

type Defined = typeof defined
export type CommandName = keyof Defined
type KeysOfUnion<T> = T extends unknown ? keyof T : never
/** Every parameter name the command's schema accepts, across the branches of a variant. */
export type CommandParamKey<N extends CommandName> = KeysOfUnion<v.InferInput<Defined[N]['params']>> & string
export type CommandOutput<N extends CommandName> = Awaited<ReturnType<Defined[N]['execute']>>
export type CommandResult<N extends CommandName> = { ok: true; value: CommandOutput<N> } | CommandFailure

const commands: { [N in CommandName]: Command<Defined[N]['params'], CommandOutput<N>> } = defined // the mapped type keeps a name's output tied to that name

/** Every command, for what derives from the registry (the MCP tools) instead of naming commands. */
export const commandEntries: readonly (readonly [CommandName, Command])[] = Object.entries(defined) as (readonly [CommandName, Command])[]

const isCommandName = (name: string): name is CommandName => Object.hasOwn(commands, name)

export function commandNamed<N extends CommandName>(name: N): Command<Defined[N]['params'], CommandOutput<N>> {
	if (!isCommandName(name)) throw new CommandError('params', `there is no command named ${JSON.stringify(name)}`) // RPC does not check the name, and an object still on the previous version after a deploy lacks a new command
	return commands[name]
}

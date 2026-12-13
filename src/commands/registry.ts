import { authCommands } from './auth'
import type { Command, CommandFailure } from './define'

const defined = { ...authCommands } satisfies Record<string, Command>

type Defined = typeof defined
export type CommandName = keyof Defined
export type CommandOutput<N extends CommandName> = Awaited<ReturnType<Defined[N]['execute']>>
export type CommandResult<N extends CommandName> = { ok: true; value: CommandOutput<N> } | CommandFailure

const commands: { [N in CommandName]: Command<Defined[N]['params'], CommandOutput<N>> } = defined // the mapped type keeps a name's output tied to that name

export const isCommandName = (name: string): name is CommandName => Object.hasOwn(commands, name)

export const commandNamed = <N extends CommandName>(name: N): Command<Defined[N]['params'], CommandOutput<N>> => commands[name]

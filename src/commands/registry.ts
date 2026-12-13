import { authCommands } from './auth'
import type { Command } from './define'

const commands = { ...authCommands } satisfies Record<string, Command>

export type CommandName = keyof typeof commands

export const isCommandName = (name: string): name is CommandName => Object.hasOwn(commands, name)

export const commandNamed = (name: CommandName): Command => commands[name]

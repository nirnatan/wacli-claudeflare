import { authCommands } from './auth'
import type { Command } from './define'

const commands: Readonly<Record<string, Command>> = {
	...authCommands,
}

export function findCommand(name: string): Command | undefined {
	return Object.hasOwn(commands, name) ? commands[name] : undefined
}

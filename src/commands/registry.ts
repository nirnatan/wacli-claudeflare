import type { Session } from '../wa/session'
import { authCommands } from './auth'

export class ParseError extends Error {}

export interface CommandContext {
	readonly session: Session
}

export interface CommandSpec<Params, Result> {
	parse(params: unknown): Params
	run(account: CommandContext, params: Params): Promise<Result>
}

export interface Command {
	execute(account: CommandContext, rawParams: unknown): Promise<unknown>
}

export function defineCommand<Params, Result>(spec: CommandSpec<Params, Result>): Command {
	return { execute: (account, rawParams) => spec.run(account, spec.parse(rawParams)) }
}

export const commands: Readonly<Record<string, Command>> = {
	...authCommands,
}

export function findCommand(name: string): Command | undefined {
	return Object.hasOwn(commands, name) ? commands[name] : undefined
}

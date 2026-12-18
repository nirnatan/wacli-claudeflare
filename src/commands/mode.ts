import * as v from 'valibot'
import { SERVICE_MODES } from '../mode-store'
import { defineCommand, paramsOf } from './define'

/** Switches sending on or off. Only the pages run it, and it has no route, tool or CLI subcommand, so an agent cannot switch sending on ("Service mode" in AGENTS.md). */
export const modeCommands = {
	'mode.set': defineCommand({
		effect: 'local', // allowed in read-only mode: that is where it is used
		params: paramsOf({ mode: v.picklist(SERVICE_MODES, `mode must be one of ${SERVICE_MODES.join(', ')}`) }),
		run: ({ modes }, { mode }) => {
			modes.set(mode, Date.now())
			return { mode: modes.mode }
		},
	}),
}

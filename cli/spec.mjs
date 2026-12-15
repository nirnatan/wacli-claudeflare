import { readFileSync } from 'node:fs'

/** `spec.json`, generated from the service's registry: the commands, their routes and the account-name rule. */
export const SPEC = JSON.parse(readFileSync(new URL('./spec.json', import.meta.url), 'utf8'))

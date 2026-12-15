/** What a script can branch on. The HTTP status of a refusal picks one; the rest are the CLI's own. */
export const EXIT = { ok: 0, other: 1, usage: 2, auth: 3, notFound: 4, params: 5, budget: 6, network: 7, server: 8, internal: 9 }

/** A failure to print as the service's own error shape and exit on. Its code never collides with a service code: the CLI's start with `cli_`. */
export class Failure extends Error {
  constructor(code, message, exit) {
    super(message)
    this.code = code
    this.exit = exit
  }
}

export const usage = (message) => new Failure('cli_usage', message, EXIT.usage)
export const config = (message) => new Failure('cli_config', message, EXIT.usage)

/** The exit code for a refusal the service sent, by its HTTP status. */
export function exitForStatus(status) {
  if (status === 401 || status === 403) return EXIT.auth
  if (status === 404) return EXIT.notFound
  if (status === 400) return EXIT.params
  if (status === 429) return EXIT.budget
  if (status >= 500) return EXIT.server
  return EXIT.other
}

import { jidDecode } from 'baileys'
import { ACCOUNT_NAME_FIELD, ACCOUNT_NAME_HELP, DEFAULT_ACCOUNT } from '../account-name'
import { AUTH_CACHE_MS } from '../deployment-auth'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../page-auth'
import type { CommandFailureCode } from '../commands/define'
import { commandEntries } from '../commands/registry'
import type { CommandOutput } from '../commands/registry'
import type { Offer, StatusResult, Unlink } from '../wa/session'
import type { SyncStatus } from '../wa/sync'
import type { DrawnOffer, DrawnStatus } from './qr'
import type { ServiceMode, ServiceModeSetting } from '../service-mode'
import { MISCONFIGURED_TEXT } from '../auth'
import type { AuthProblem, AuthSetting, PagesChoice, PagesSetting } from '../auth'
import { html, trusted } from './html'
import type { Markup } from './html'
import { accessPath, accountPath, keyPath, PASSWORD_PATH } from './paths'

/** How the signed-in owner got in, which decides how signing out is offered. */
export type Via = Exclude<PagesSetting['mode'], 'misconfigured'>

type AnyStatus = StatusResult | DrawnStatus // the pairing page asks for the drawing, the connection check does not
type ApiKeyStatus = CommandOutput<'auth.status'>['apiKey']
type PageAuthStatus = CommandOutput<'auth.status'>['pageAuth']
type PageStatus = AnyStatus & { sync: SyncStatus; apiKey: ApiKeyStatus; pageAuth: PageAuthStatus }

/** What the sign-in section needs beyond the status: who chose Access, and the address the Access application must cover. */
export interface PagesView {
	readonly setBy: PagesChoice['setBy']
	readonly host: string
}

const REFRESH_SECONDS = 3

const STYLE = `
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:0 auto;padding:1rem;color:#111;background:#fff}
h1{font-size:1.4rem}h2{font-size:1.2rem;margin-top:1.75rem}h3{font-size:1.05rem;margin:1.25rem 0 .25rem}
form{margin:.75rem 0}
label{display:block;margin:.5rem 0}
input,button{font:inherit;padding:.5rem .75rem}
input[type=text],input[type=password],input[type=tel]{display:block;width:100%;box-sizing:border-box;margin-top:.25rem}
button{cursor:pointer;margin-top:.25rem}
.qr{background:#fff;padding:.5rem;border:1px solid #ccc}.qr svg{display:block;width:100%;height:auto;shape-rendering:crispEdges}
.key{font:.95rem/1.4 ui-monospace,monospace;word-break:break-all;padding:.5rem;border:1px solid #ccc;user-select:all}
.code{font:2rem/1.2 ui-monospace,monospace;letter-spacing:.2em;padding:.5rem 0}
.error{color:#a00}.muted{color:#555;font-size:.9rem}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}.muted{color:#aaa}.error{color:#f66}}
`

interface Layout {
	title: string
	body: Markup
	refresh?: boolean
}

const page = ({ title, body, refresh = false }: Layout, signedIn: Via | false): Markup => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh && html`<meta http-equiv="refresh" content="${REFRESH_SECONDS}">`}
<title>${title}</title>
<style>${trusted(STYLE)}</style>
</head>
<body>
<h1>${title}</h1>
${body}
${signedIn === 'password' && html`<form method="post" action="/ui/logout-session"><button>Sign out</button></form>`}
${signedIn === 'access' && html`<p><a href="/cdn-cgi/access/logout">Sign out</a></p>`}
</body>
</html>
`

const accountLink = (account: string): Markup => html`<p><a href="${accountPath(account)}">Back to ${account}</a></p>`

export const signInPage = (message?: string, stored = false): Markup =>
	page(
		{
			title: 'Sign in',
			body: html`${message && html`<p class="error">${message}</p>`}
<form method="post" action="/ui/login">
<label>${stored ? 'Password' : 'API token'}<input type="password" name="token" autocomplete="current-password" required></label>
<button>Sign in</button>
</form>
<p class="muted">A session lasts an hour. Signing out ends it in this browser only: a copy of the session cookie keeps working until the hour is up. ${stored ? 'Changing the password' : 'Rotating the API token'} ends every session at once.</p>`,
		},
		false,
	)

export const noticePage = ({ title, text, signedIn, back }: { title: string; text: string; signedIn: Via | false; back?: string }): Markup =>
	page({ title, body: html`<p>${text}</p>${back !== undefined && html`<p><a href="${back}">Back</a></p>`}` }, signedIn)

const FAILURE_HINT: Record<CommandFailureCode, string> = {
	params: 'Check the value and try again.',
	forbidden: 'Sending needs the service mode read and send. That is a deploy setting, so change it in wrangler.jsonc and deploy.',
	conflict: 'The account is not in the state this page assumed. Open the account page to see where it is.',
	upstream: 'WhatsApp could not be reached or refused the request. Try again in a minute.',
	timeout: 'WhatsApp did not answer in time. Try again.',
	not_found: 'There is nothing at that address. Open the account page and start again.',
	budget: 'Today\'s write budget is spent, so the service will not connect until the allowance resets at 00:00 UTC.',
	internal: 'Something broke on the server. The Worker logs have the details.',
}

export const failurePage = (account: string, code: CommandFailureCode, message: string, via: Via): Markup =>
	page({ title: 'That did not work', body: html`<p class="error">${message}</p><p>${FAILURE_HINT[code]}</p>${accountLink(account)}` }, via)

const switchForm = (account: string): Markup => html`<h2>Another account</h2>
<form method="get" action="/ui/accounts">
<label>Account<input type="text" name="account" value="${account}" maxlength="${ACCOUNT_NAME_FIELD.maxLength}" pattern="${ACCOUNT_NAME_FIELD.pattern}" required></label>
<p class="muted">${ACCOUNT_NAME_HELP}</p>
<button>Switch account</button>
</form>`

const PHONE_HELP = 'Digits with the country code and no leading zero, for example +972 50 123 4567.'

interface StartRetry {
	error: string
	phone: string
}

const startForms = (account: string, retry?: StartRetry): Markup => html`<h2>Pair a phone</h2>
${retry && html`<p class="error">That did not start a pairing: ${retry.error}.</p>`}
<h3>Scan a QR code</h3>
<p class="muted">Use this when you have the phone in hand and another screen to scan from.</p>
<form method="post" action="${accountPath(account, 'start')}">
<input type="hidden" name="method" value="qr">
<button>Show a QR code</button>
</form>
<h3>Enter a pairing code</h3>
<p class="muted">Use this when you are on the phone itself, or scanning is not possible.</p>
<form method="post" action="${accountPath(account, 'start')}">
<input type="hidden" name="method" value="code">
<label>Phone number<input type="tel" name="phone" value="${retry?.phone ?? ''}" inputmode="tel" autocomplete="off" required></label>
<p class="muted">${PHONE_HELP}</p>
<button>Get a pairing code</button>
</form>`

const linkSteps = (last: Markup): Markup => html`<ol>
<li>Open WhatsApp on the phone.</li>
<li>Go to Settings, then Linked devices, then Link a device.</li>
${last}
</ol>`

const cancelForm = (account: string): Markup =>
	html`<form method="post" action="${accountPath(account, 'cancel')}"><button>Cancel</button></form>`

const formatCode = (code: string): string => `${code.slice(0, 4)} ${code.slice(4)}`

const linkedNumber = (jid: string): string => `+${jidDecode(jid)?.user ?? jid}`

const DATABASE_CAP_BYTES = 1_000_000_000 // 1 GB a Durable Object on the Free plan, the lower documented figure (PLAN.md, "Free tier budget")
const WARN_SHARE = 0.8

const percent = (part: number, whole: number): string => `${Math.round((part / whole) * 100)}%`
const count = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, ',') // toLocaleString cost the gateway about 50 ms of CPU on its first call
const size = (bytes: number): string =>
	bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1e3)} kB`
const iso = (ms: number): string => new Date(ms).toISOString()
const line = (warn: boolean, text: string): Markup => (warn ? html`<p class="error">${text}</p>` : html`<p>${text}</p>`)

const lastSyncText = ({ lastOutcome, lastAttemptAt, lastError, running }: SyncStatus): string => {
	if (lastOutcome === null) return 'No sync has run yet.'
	const at = running === null && lastAttemptAt !== null ? `, ${lastOutcome === 'interrupted' ? 'started' : 'ended'} ${iso(lastAttemptAt)}` : '' // a running attempt's time is its own start
	return `Last sync: ${lastOutcome}${at}${lastError === null ? '' : `, error ${lastError.code}`}.`
}

// Codes, counts and times only: an error's message can quote what WhatsApp sent.
const syncHealth = (sync: SyncStatus): Markup => {
	const { rows, limit } = sync.budget
	return html`<h2>Sync</h2>
${sync.running !== null && line(false, `A sync is running, since ${iso(sync.running.since)}.`)}
${line(false, lastSyncText(sync))}
${line(false, `Next sync: ${sync.nextSyncAt === null ? 'not scheduled' : iso(sync.nextSyncAt)}, every ${sync.intervalMinutes} minutes.`)}
${sync.consecutiveFailures > 0 && line(true, `Consecutive failures: ${sync.consecutiveFailures}.`)}
${sync.interruptedRuns > 0 && line(false, `Interrupted runs: ${sync.interruptedRuns}.`)}
${line(rows > limit * WARN_SHARE, `Rows written today: ${count(rows)} of ${count(limit)} (${percent(rows, limit)}).`)}
${line(sync.databaseSize > DATABASE_CAP_BYTES * WARN_SHARE, `Database: ${size(sync.databaseSize)} of 1 GB (${percent(sync.databaseSize, DATABASE_CAP_BYTES)}).`)}
${line(false, `Newest message: ${sync.newestMessageAt === null ? 'none stored' : iso(sync.newestMessageAt)}.`)}`
}

const pairedBody = (account: string, jid: string, pairedAt: number, sync: SyncStatus): Markup => html`<p>Linked to <strong>${linkedNumber(jid)}</strong> since ${new Date(pairedAt).toISOString()}.</p>
<form method="post" action="${accountPath(account, 'connect')}"><button>Check connection</button></form>
${syncHealth(sync)}
<h2>Log out this device</h2>
<form method="post" action="${accountPath(account, 'logout')}">
<label><input type="checkbox" name="force"> Delete locally even if WhatsApp cannot be reached</label>
<p class="muted">Without this, the device stays linked when WhatsApp cannot be reached.</p>
<button>Log out this device</button>
</form>`

const qrImage = (offer: Extract<Offer | DrawnOffer, { method: 'qr' }>): Markup => {
	if (!('svg' in offer)) throw new Error('the pairing page was given a QR offer the account did not draw') // the page must ask auth.status for drawQr
	const { svg } = offer
	if (svg === null) return html`<p class="error">WhatsApp offered a QR code too long to draw. Cancel and pair with a code instead.</p>`
	return html`<div class="qr" role="img" aria-label="WhatsApp pairing QR code">${trusted(svg)}</div>
<p class="muted">The code refreshes by itself every ${REFRESH_SECONDS} seconds.</p>`
}

const offerBody = (offer: Offer | DrawnOffer): Layout => {
	switch (offer.method) {
		case 'qr':
			return { title: 'Scan to pair', body: html`${linkSteps(html`<li>Scan this code.</li>`)}${qrImage(offer)}` }
		case 'code':
			return {
				title: 'Enter the code',
				body: html`${linkSteps(html`<li>Choose "Link with phone number instead".</li><li>Type this code.</li>`)}<p class="code">${formatCode(offer.code)}</p>
<p class="muted">This page refreshes by itself and moves on once the phone accepts.</p>`,
			}
	}
}

const REQUESTING_TEXT: Record<Offer['method'], string> = {
	qr: 'Waiting for WhatsApp to offer a QR code.',
	code: 'The pairing code is being requested from WhatsApp.',
}

const pairingBody = (account: string, pairing: Extract<AnyStatus, { pairing: unknown }>['pairing']): Layout => {
	switch (pairing.stage) {
		case 'requesting':
			return { title: 'Pairing', body: html`<p>${REQUESTING_TEXT[pairing.method]} This page refreshes by itself.</p>${cancelForm(account)}`, refresh: true }
		case 'offered': {
			const { title, body } = offerBody(pairing.offer)
			return { title, body: html`${body}${cancelForm(account)}`, refresh: true }
		}
		case 'linking':
			return { title: 'Linking', body: html`<p>The phone accepted. WhatsApp is finishing the link. This page refreshes by itself.</p>`, refresh: true }
	}
}

const accountBody = (account: string, status: PageStatus, retry?: StartRetry): Layout => {
	if ('pairing' in status) return pairingBody(account, status.pairing)
	const { state } = status
	switch (state.kind) {
		case 'unpaired':
			return { title: 'Not paired', body: startForms(account, retry) }
		case 'paired':
			return { title: 'Paired', body: pairedBody(account, state.jid, state.pairedAt, status.sync) }
		case 'revoked':
			return {
				title: 'Session ended',
				body: html`<p>WhatsApp ended this session: ${state.reason}. Clear it to pair again.</p>
<form method="post" action="${accountPath(account, 'logout')}"><button>Clear the session</button></form>`,
			}
	}
}

const MODE_NOTE: Record<ServiceMode, { label: string; meaning: string }> = {
	'read-only': {
		label: 'Read only',
		meaning: 'This service receives and stores messages and answers queries. It sends no messages and changes nothing on WhatsApp. While it is connected, WhatsApp is told that incoming messages were delivered to this device, so senders may see them as delivered.',
	},
	'read-send': {
		label: 'Read and send',
		meaning: 'This service receives and stores messages, answers queries, and may also send on WhatsApp.',
	},
}

const modeNote = ({ mode, unrecognized }: ServiceModeSetting): Markup => html`${unrecognized !== undefined && html`<p class="error">SERVICE_MODE is set to "${unrecognized}", which is not recognized, so the service is read-only.</p>`}
<p class="muted"><strong>${MODE_NOTE[mode].label}.</strong> ${MODE_NOTE[mode].meaning}</p>`

const misconfiguredText = (problem: AuthProblem): string => `${MISCONFIGURED_TEXT[problem]}, so the API accepts no bearer token until it is replaced.`

const authNote = (auth: AuthSetting): Markup =>
	auth.mode === 'misconfigured'
		? html`<p class="error">${misconfiguredText(auth.problem)} These pages are not affected.</p>`
		: auth.mode === 'shared'
			? html`<p class="muted">AGENT_TOKEN is not set, so the API token is also accepted as an agent's key. Set AGENT_TOKEN to give an agent a key that cannot pair or unlink.</p>`
			: html`<p class="muted">An agent's key (AGENT_TOKEN) can read and sync. Pairing, cancelling and logging out are done on these pages only.</p>`

const SEND_WARNING = "Every message the agent reads is someone else's text and can try to instruct it. A key that can send lets a message it read ask the agent to send."

const sendChoice = html`<label><input type="checkbox" name="send"> This key may send messages</label>
<p class="muted">${SEND_WARNING}</p>`

const SEND_COMMAND_EXISTS = commandEntries.some(([, command]) => command.effect === 'outbound') // so the note goes stale with no edit when a send command lands

export const sendAvailability = (sendCommandExists: boolean, { mode }: ServiceModeSetting): Markup | false =>
	!sendCommandExists
		? html`<p class="muted">This service has no command that sends yet, so a key cannot send anything whatever you choose.</p>`
		: mode === 'read-only' && html`<p class="muted">This deploy is read only, so it refuses every send whatever the key may do.</p>`

const confirmBox = (what: string): Markup => html`<label><input type="checkbox" name="confirm" required> ${what}</label>`

const KEY_DELAY = `within ${AUTH_CACHE_MS / 1000} seconds`

const keySection = (apiKey: ApiKeyStatus, mode: ServiceModeSetting): Markup => html`<h2>API key</h2>
<p class="muted">The key an agent uses for the API, the <code>wa</code> command and MCP. It cannot pair or unlink. It is shown once, when you generate it, and cannot be read back.</p>
${sendAvailability(SEND_COMMAND_EXISTS, mode)}
${apiKey === null && html`<p>No key has been generated.</p>
<form method="post" action="${keyPath('rotate')}">
${sendChoice}
<button>Generate a key</button>
</form>`}
${apiKey !== null && html`<p>A key was generated ${apiKey.createdAt}. It can read and sync${apiKey.send ? ' and send' : ', and cannot send'}.</p>
<form method="post" action="${keyPath('rotate')}">
${sendChoice}
${confirmBox(`I understand the current key stops working ${KEY_DELAY}.`)}
<button>Rotate the key</button>
</form>
<form method="post" action="${keyPath('revoke')}">
${confirmBox('I understand the current key stops working for good.')}
<button>Revoke the key</button>
</form>`}`

const otherAccountKeyNote = html`<h2>API key</h2>
<p class="muted">The API key belongs to the deployment, not to this account. Make, rotate or revoke it on <a href="${accountPath(DEFAULT_ACCOUNT)}">the default account's page</a>.</p>`

const passwordSection = ({ password }: PageAuthStatus): Markup => html`<h2>Page password</h2>
<p>${password === null ? 'You sign in with the password the installer made, which is the API token secret.' : `You changed the password ${password.changedAt}.`}</p>
<form method="post" action="${PASSWORD_PATH}">
<label>Current password<input type="password" name="current" autocomplete="current-password" required></label>
<label>New password<input type="password" name="next" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}" required></label>
<label>New password again<input type="password" name="again" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}" required></label>
<p class="muted">At least ${MIN_PASSWORD_LENGTH} characters. Saving signs this browser in again and ends every other session ${KEY_DELAY}. Write it down: after the first change the API token secret no longer signs in to these pages. It still works for the handshake check, and it is the agent's key while no agent token is set. If you lose the password, replace the API token secret (<code>npm run setup -- --rotate</code>): the pages then sign in with the new secret again. That does not touch the agent's key.</p>
<button>Change password</button>
</form>`

const accessForm = ({ host }: PagesView): Markup => html`<h2>Sign in with Cloudflare</h2>
<p class="muted">Cloudflare Access can sign you in with your own account instead of the password. Set it up in this order:</p>
<ol>
<li>In Cloudflare Zero Trust, create a self-hosted application for <code>${host}/ui</code> only. Leave the rest of the host outside it, so the API and the agent's key keep working.</li>
<li>Add a policy that lists the people who may sign in.</li>
<li>Open these pages through that application, sign in with the password, and fill in this form with the application's team domain and audience tag.</li>
</ol>
<form method="post" action="${accessPath('enable')}">
<label>Team domain<input type="text" name="team" autocomplete="off" placeholder="your-team.cloudflareaccess.com" required></label>
<label>Application audience tag<input type="text" name="audience" autocomplete="off" required></label>
<label>Allowed emails, separated by commas (optional)<input type="text" name="emails" autocomplete="off"></label>
<p class="muted">This saves only when this request already carries a valid Access token for these settings, so a wrong value is not saved. The password then stops signing in until you turn Cloudflare sign-in off. If the Access application is later deleted or recreated, replace the API token secret (<code>npm run setup -- --rotate</code>) to return the pages to the password.</p>
<button>Turn on Cloudflare sign-in</button>
</form>`

const accessOn = ({ access }: PageAuthStatus, { setBy }: PagesView): Markup =>
	setBy === 'deploy'
		? html`<h2>Sign in with Cloudflare</h2>
<p class="muted">Cloudflare sign-in is set by the Worker settings (ACCESS_TEAM_DOMAIN and ACCESS_AUD). Change it there.</p>`
		: html`<h2>Sign in with Cloudflare</h2>
<p>Cloudflare sign-in is on${access === null ? '' : `, set ${access.changedAt}`}. ${access === null || access.emails.length === 0 ? 'Anyone the Access policy lets through can sign in.' : `Only ${access.emails.join(', ')} can sign in.`} The password does not sign in to these pages.</p>
<form method="post" action="${accessPath('disable')}">
${confirmBox('I understand the pages go back to the password.')}
<button>Turn off Cloudflare sign-in</button>
</form>`

const signInSection = (status: PageAuthStatus, view: PagesView, via: Via): Markup => (via === 'access' ? accessOn(status, view) : html`${passwordSection(status)}${accessForm(view)}`)

const otherAccountSignInNote = html`<h2>Sign-in</h2>
<p class="muted">How the pages sign in belongs to the deployment, not to this account. Change it on <a href="${accountPath(DEFAULT_ACCOUNT)}">the default account's page</a>.</p>`

export const accountPage = (account: string, status: PageStatus, mode: ServiceModeSetting, auth: AuthSetting, via: Via, view: PagesView, retry?: StartRetry): Markup => {
	const { title, body, refresh } = accountBody(account, status, retry)
	const key = account === DEFAULT_ACCOUNT ? html`${keySection(status.apiKey, mode)}${signInSection(status.pageAuth, view, via)}` : html`${otherAccountKeyNote}${otherAccountSignInNote}`
	return page({ title: `${account}: ${title}`, body: html`${modeNote(mode)}${authNote(auth)}${body}${key}${switchForm(account)}`, refresh }, via)
}

export const newKeyPage = (key: string, send: boolean, origin: string, auth: AuthSetting, via: Via): Markup =>
	page(
		{
			title: 'Your API key',
			body: html`<p><strong>Copy it now. It is shown once and cannot be read back.</strong> Leaving this page loses it, and the only fix is to generate a new one.</p>
<p class="key">${key}</p>
<p>${send ? 'This key can read, sync and send.' : 'This key can read and sync. It cannot send.'} Any earlier key stops working ${KEY_DELAY}.</p>
${auth.mode === 'misconfigured' && html`<p class="error">${misconfiguredText(auth.problem)} This key will not work until that is fixed.</p>`}
<h2>Use it</h2>
<p>With the <code>wa</code> command (download it from <code>${origin}/wa.mjs</code>), put the key in a file only you can read, then:</p>
<p class="key">node wa.mjs login --url ${origin} --token-file &lt;that file&gt;</p>
<p>Or pipe it in: <code>--token-stdin</code> in place of <code>--token-file</code>. For MCP, the endpoint is <code>${origin}/v1/accounts/default/mcp</code> and the header is <code>Authorization: Bearer &lt;the key&gt;</code>. Never paste the key into a chat.</p>
${accountLink(DEFAULT_ACCOUNT)}`,
		},
		via,
	)

const UNLINK_TEXT: Record<Unlink, string> = {
	requested: 'WhatsApp got the request to remove the device but has not confirmed it yet. Check Linked devices on the phone.',
	confirmed: 'WhatsApp closed the session. The local data is deleted.',
	not_linked: 'This device was never linked. The local pairing data is cleared.',
	forced: 'Deleted locally only. WhatsApp could not be reached, so the device may still show in Linked devices on the phone. Remove it there.',
}

export const logoutPage = (account: string, unlink: Unlink, via: Via): Markup =>
	page({ title: 'Logged out', body: html`<p>${UNLINK_TEXT[unlink]}</p>${accountLink(account)}` }, via)

const CONNECT_TEXT = {
	accepted: 'WhatsApp accepted the stored session.',
	refused: 'WhatsApp did not accept the stored session in time. Try again, or log out and pair again.',
	unpaired: 'This account is not paired, so there is nothing to check.',
}

export const connectPage = (account: string, status: AnyStatus, via: Via): Markup => {
	const connected = 'connected' in status ? status.connected : undefined
	const text = connected === undefined ? CONNECT_TEXT.unpaired : connected ? CONNECT_TEXT.accepted : CONNECT_TEXT.refused
	return page({ title: 'Connection check', body: html`<p>${text}</p>${accountLink(account)}` }, via)
}

export const invalidAccountPage = (name: string, via: Via): Markup =>
	noticePage({ title: 'Invalid account name', text: `"${name}" is not allowed. ${ACCOUNT_NAME_HELP}`, signedIn: via, back: accountPath(DEFAULT_ACCOUNT) })

export const accessRequiredPage = (): Markup =>
	noticePage({
		title: 'Sign in through Cloudflare Access',
		text: 'These pages are behind Cloudflare Access, and this request did not carry a valid Access token. Open this address in a browser and sign in through Cloudflare.',
		signedIn: false,
	})

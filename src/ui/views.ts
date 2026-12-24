import { jidDecode } from 'baileys'
import { ACCOUNT_NAME_FIELD, ACCOUNT_NAME_HELP, DEFAULT_ACCOUNT } from '../account-name'
import { AUTH_CACHE_MS } from '../deployment-auth'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../page-auth'
import type { CommandFailureCode } from '../commands/define'
import type { CommandOutput } from '../commands/registry'
import type { Offer, StatusResult, Unlink } from '../wa/session'
import type { SyncStatus } from '../wa/sync'
import type { SyncOutcome } from '../wa/sync-state'
import { MAX_INTERVAL_MINUTES } from '../wa/sync-interval'
import type { DrawnOffer, DrawnStatus } from './qr'
import type { ServiceMode } from '../mode-store'
import { MAX_API_KEYS, MAX_KEY_NAME } from '../api-key'
import type { ApiKeyStatus } from '../api-key'
import { SEND_MODES } from '../scopes'
import type { SendMode } from '../scopes'
import { MISCONFIGURED_TEXT } from '../auth'
import type { AuthProblem, AuthSetting, PagesChoice, PagesSetting } from '../auth'
import { html, trusted } from './html'
import { PAGE_SCRIPT } from './page-script'
import type { Hole, Markup } from './html'
import { accessPath, accountPath, keyPath, MODE_PATH, PASSWORD_PATH } from './paths'

/** How the signed-in owner got in, which decides how signing out is offered. */
export type Via = Exclude<PagesSetting['mode'], 'misconfigured'>

type AnyStatus = StatusResult | DrawnStatus // the pairing page asks for the drawing, the connection check does not
type PageAuthStatus = CommandOutput<'auth.status'>['pageAuth']
type PickableChat = CommandOutput<'auth.status'>['pickableChats'][number]
type PageStatus = AnyStatus & { sync: SyncStatus; apiKeys: ApiKeyStatus[]; pickableChats: PickableChat[]; pageAuth: PageAuthStatus }

/** What the sign-in section needs beyond the status: who chose Access, and the address the Access application must cover. */
export interface PagesView {
	readonly setBy: PagesChoice['setBy']
	readonly host: string
}

const REFRESH_SECONDS = 3

const STYLE = `
:root{--bg:#f4f5f7;--card:#fff;--ink:#16181d;--mute:#5d6470;--line:#e3e6ea;--accent:#128c5e;--soft:#e3f4ec;--warn:#b4530a;--warn-soft:#fdf0e3;--bad:#b42318;--bad-soft:#fdecea;--field:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#0f1114;--card:#181b20;--ink:#e9ebee;--mute:#9aa1ab;--line:#2a2f36;--accent:#3ccf8e;--soft:#13291f;--warn:#f0a35b;--warn-soft:#2c1f12;--bad:#f2766b;--bad-soft:#2d1614;--field:#101216}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:44rem;margin:0 auto;padding:1.5rem 1rem 3rem}
.top{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:1.25rem}
.brand{display:flex;align-items:center;gap:.6rem;font-weight:600}
.logo{width:28px;height:28px;border-radius:8px;background:var(--accent);color:#fff;display:grid;place-items:center;font-size:.85rem}
.top form,.top a{margin:0;color:var(--mute);font-size:.9rem}
.top button{background:none;border:0;padding:0;color:var(--mute);text-decoration:underline;font-weight:400}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:1.25rem;margin-bottom:1rem}
.card.danger{border-color:color-mix(in srgb,var(--bad) 40%,var(--line))}.card.danger h2{color:var(--bad)}
h1{font-size:1.35rem;margin:.15rem 0 .5rem}h1.num{font-size:1.6rem;letter-spacing:.01em}
h2{font-size:1rem;margin:0}h3{font-size:1rem;margin:.25rem 0}
p{margin:.5rem 0}
.row{display:flex;justify-content:space-between;align-items:center;gap:.75rem;flex-wrap:wrap}
.key-row{border-top:1px solid var(--line);margin-top:.75rem;padding-top:.5rem}
.pill{display:inline-flex;align-items:center;gap:.4rem;font-size:.8rem;font-weight:600;padding:.2rem .6rem;border-radius:999px;background:var(--bg);color:var(--mute)}
.pill::before{content:"";width:.5rem;height:.5rem;border-radius:50%;background:currentColor}
.pill.ok{background:var(--soft);color:var(--accent)}.pill.wait{background:var(--warn-soft);color:var(--warn)}.pill.bad{background:var(--bad-soft);color:var(--bad)}
.pill.wait::before{animation:pulse 1.4s ease-in-out infinite}
@keyframes pulse{50%{opacity:.25}}
.deploy{margin-top:1rem;padding-top:.75rem;border-top:1px solid var(--line)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(11rem,1fr));gap:.75rem;margin-top:.75rem}
.stat{border:1px solid var(--line);border-radius:10px;padding:.7rem .85rem;display:flex;flex-direction:column}
.stat.warn{border-color:var(--bad)}
.k{font-size:.75rem;color:var(--mute);text-transform:uppercase;letter-spacing:.04em}
.v{font-size:1.1rem;font-weight:600;margin:.15rem 0}
.s{font-size:.82rem;color:var(--mute)}
.meter{height:6px;border-radius:3px;background:var(--line);overflow:hidden;margin-top:.45rem}
.meter i{display:block;height:100%;background:var(--accent)}.stat.warn .meter i{background:var(--bad)}
form{margin:.75rem 0 0}
label{display:block;margin:.6rem 0;font-size:.9rem;font-weight:550}
label:has(input[type=checkbox]){display:flex;gap:.5rem;align-items:flex-start;font-weight:400}
input[type=checkbox]{margin-top:.3rem;accent-color:var(--accent)}
input[type=text],input[type=password],input[type=tel],input[type=number],input[type=time]{display:block;width:100%;margin-top:.3rem;font:inherit;font-weight:400;padding:.55rem .7rem;border-radius:8px;border:1px solid var(--line);background:var(--field);color:var(--ink)}
button{font:inherit;font-weight:550;padding:.5rem .9rem;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
form.inline{display:inline;margin-left:.5rem}
button.danger{background:var(--bad);border-color:var(--bad);color:#fff}
details{border-top:1px solid var(--line);margin-top:.75rem;padding-top:.75rem}
summary{cursor:pointer;font-weight:600;list-style:none;display:flex;justify-content:space-between}
summary::-webkit-details-marker{display:none}
summary::after{content:"+";color:var(--mute)}details[open]>summary::after{content:"\\2212"}
.choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr));gap:1rem;margin-top:1rem}
.choice{border:1px solid var(--line);border-radius:12px;padding:1rem;margin:0;display:flex;flex-direction:column}
.choice p{flex:1}
.pair{display:grid;grid-template-columns:1fr 15rem;gap:1.5rem;align-items:center}
.steps{counter-reset:s;list-style:none;padding:0;margin:.75rem 0}
.steps li{counter-increment:s;display:flex;gap:.65rem;align-items:flex-start;margin:.5rem 0}
.steps li::before{content:counter(s);flex:none;width:1.5rem;height:1.5rem;border-radius:50%;background:var(--soft);color:var(--accent);font-weight:700;font-size:.8rem;display:grid;place-items:center}
.foot{display:flex;justify-content:space-between;align-items:center;gap:1rem;margin-top:1rem;padding-top:.75rem;border-top:1px solid var(--line)}
.foot form{margin:0}
.spin{width:44px;height:44px;border-radius:50%;border:4px solid var(--soft);border-top-color:var(--accent);animation:spin 1s linear infinite;margin:.5rem auto 1rem}
@keyframes spin{to{transform:rotate(1turn)}}
.center{text-align:center}
.qr{background:#fff;padding:.6rem;border-radius:12px;border:1px solid var(--line)}.qr svg{display:block;width:100%;height:auto;shape-rendering:crispEdges}
[hidden]{display:none!important}
.keybox{border:1px solid var(--line);border-radius:8px;background:var(--bg);overflow:hidden}
.keybox .key{border:0;border-radius:0;background:none}
.keybar{display:flex;justify-content:space-between;align-items:center;padding:.3rem .5rem .3rem .75rem;border-bottom:1px solid var(--line);color:var(--mute);font-size:.88rem}
button.pill{padding:.15rem .75rem;border-radius:999px;font-size:.85rem}
.key{font:.95rem/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all;padding:.6rem .75rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);user-select:all}
.code{font:700 2rem/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.2em;text-align:center;padding:.6rem;border:1px dashed var(--line);border-radius:10px}
code{font:.85em ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);padding:.1rem .3rem;border-radius:4px}
a{color:var(--accent)}
ol{padding-left:1.25rem}
.error{color:var(--bad)}.muted{color:var(--mute);font-size:.88rem}
footer{margin-top:1.5rem;color:var(--mute);font-size:.88rem}
footer form{display:flex;gap:.5rem;align-items:flex-end;flex-wrap:wrap}footer label{margin:0;font-weight:400}footer input[type=text]{width:12rem}
@media (max-width:600px){.pair{grid-template-columns:1fr}.qr{max-width:16rem;margin:0 auto}}
`

interface Layout {
	title: string
	body: Markup
	refresh?: boolean
	brand?: string
	cards?: boolean // the body brings its own cards and headings
}

const page = ({ title, body, refresh = false, brand = 'WhatsApp service', cards = false }: Layout, signedIn: Via | false): Markup => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh && html`<meta http-equiv="refresh" content="${REFRESH_SECONDS}">`}
<title>${title}</title>
<style>${trusted(STYLE)}</style>
</head>
<body>
<div class="wrap">
<header class="top"><span class="brand"><span class="logo">wa</span> ${brand}</span>
${signedIn === 'password' && html`<form method="post" action="/ui/logout-session"><button>Sign out</button></form>`}
${signedIn === 'access' && html`<a href="/cdn-cgi/access/logout">Sign out</a>`}
</header>
${cards ? body : html`<section class="card"><h1>${title}</h1>${body}</section>`}
</div>
<script>${trusted(PAGE_SCRIPT)}</script>
</body>
</html>
`

type Tone = 'ok' | 'wait' | 'bad' | 'plain'
const pill = (tone: Tone, text: string): Markup => html`<span class="pill ${tone}">${text}</span>`
const card = (body: Markup, kind = 'card'): Markup => html`<section class="${kind}">${body}</section>`
const primary = (label: string): Markup => html`<button class="primary">${label}</button>`
const danger = (label: string): Markup => html`<button class="danger">${label}</button>`
const fold = (summary: string, body: Markup): Markup => html`<details><summary>${summary}</summary>${body}</details>`
const when = (ms: number): Markup => { // the server writes UTC in a fixed form (toLocaleString's first call cost the gateway about 50 ms of CPU); PAGE_SCRIPT shows the viewer's own time
	const iso = new Date(ms).toISOString()
	return html`<time datetime="${iso}">${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC</time>`
}
const whenIso = (iso: string): Markup => when(Date.parse(iso))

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
	forbidden: 'Sending is off. Turn it on from the Sending card on the default account\'s page.',
	conflict: 'The account is not in the state this page assumed. Open the account page to see where it is.',
	upstream: 'WhatsApp could not be reached or refused the request. Try again in a minute.',
	timeout: 'WhatsApp did not answer in time. Try again.',
	not_found: 'There is nothing at that address. Open the account page and start again.',
	budget: 'Today\'s write budget is spent, so the service will not connect until the allowance resets at 00:00 UTC.',
	internal: 'Something broke on the server. The Worker logs have the details.',
}

export const failurePage = (account: string, code: CommandFailureCode, message: string, via: Via): Markup =>
	page({ title: 'That did not work', body: html`<p class="error">${message}</p><p>${FAILURE_HINT[code]}</p>${accountLink(account)}` }, via)

const switchForm = (account: string): Markup => html`<footer>
<form method="get" action="/ui/accounts">
<label>Another account<input type="text" name="account" value="${account}" maxlength="${ACCOUNT_NAME_FIELD.maxLength}" pattern="${ACCOUNT_NAME_FIELD.pattern}" required></label>
<button>Switch account</button>
</form>
<p class="muted">${ACCOUNT_NAME_HELP}</p>
</footer>`

const PHONE_HELP = 'Digits with the country code and no leading zero, for example +972 50 123 4567.'

interface StartRetry {
	error: string
	phone: string
}

/** The first card of the account page: where the account stands, and what to do there. The rest of the page follows it. */
interface Hero {
	title: string // the page's <title>, after the account name
	pill: Markup
	heading: Markup
	body: Markup
	refresh?: boolean
	after?: Markup
}

const startForms = (account: string, retry?: StartRetry): Markup => html`<p class="muted">This service works as a linked device, like WhatsApp Web. Pick how to link it.</p>
${retry && html`<p class="error">That did not start a pairing: ${retry.error}.</p>`}
<div class="choices">
<form class="choice" method="post" action="${accountPath(account, 'start')}">
<input type="hidden" name="method" value="qr">
<h3>Scan a QR code</h3>
<p class="muted">Use this when you have the phone in hand and another screen to scan from.</p>
${primary('Show a QR code')}
</form>
<form class="choice" method="post" action="${accountPath(account, 'start')}">
<input type="hidden" name="method" value="code">
<h3>Enter a pairing code</h3>
<p class="muted">Use this when you are on the phone itself, or scanning is not possible.</p>
<label>Phone number<input type="tel" name="phone" value="${retry?.phone ?? ''}" inputmode="tel" autocomplete="off" required></label>
<p class="muted">${PHONE_HELP}</p>
${primary('Get a pairing code')}
</form>
</div>`

const linkSteps = (last: Markup): Markup => html`<ol class="steps">
<li>Open WhatsApp on the phone.</li>
<li>Go to Settings, then Linked devices, then Link a device.</li>
${last}
</ol>`

const cancelFoot = (account: string, note: string): Markup =>
	html`<div class="foot"><span class="muted">${note}</span><form method="post" action="${accountPath(account, 'cancel')}"><button>Cancel</button></form></div>`

const formatCode = (code: string): string => `${code.slice(0, 4)} ${code.slice(4)}`

const linkedNumber = (jid: string): string => `+${jidDecode(jid)?.user ?? jid}`

const DATABASE_CAP_BYTES = 1_000_000_000 // 1 GB a Durable Object on the Free plan, the lower documented figure (PLAN.md, "Free tier budget")
const WARN_SHARE = 0.8

const share = (part: number, whole: number): number => Math.round((part / whole) * 100)
const count = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, ',') // toLocaleString cost the gateway about 50 ms of CPU on its first call
const size = (bytes: number): string =>
	bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1e3)} kB`
const line = (warn: boolean, text: Hole): Markup => (warn ? html`<p class="error">${text}</p>` : html`<p>${text}</p>`)

interface Tile {
	label: string
	value: Hole
	sub: string
	warn?: boolean
	fill?: number // a percentage, drawn as a bar
}

const tile = ({ label, value, sub, warn = false, fill }: Tile): Markup => html`<div class="stat${warn ? ' warn' : ''}"><span class="k">${label}</span><span class="v">${value}</span><span class="s">${sub}</span>${fill !== undefined && html`<span class="meter"><i style="width:${Math.min(fill, 100)}%"></i></span>`}</div>`

const OUTCOME_TONE: Record<SyncOutcome, Tone> = { ok: 'ok', partial: 'wait', failed: 'bad', cancelled: 'plain', skipped: 'plain', interrupted: 'wait' }

const syncPill = ({ running, lastOutcome }: SyncStatus): Markup =>
	running !== null ? pill('wait', 'Syncing') : lastOutcome === null ? pill('plain', 'No sync yet') : pill(OUTCOME_TONE[lastOutcome], `Last run ${lastOutcome}`)

const lastSyncText = ({ lastOutcome, lastAttemptAt, lastError, running }: SyncStatus): Markup => {
	if (lastOutcome === null) return html`No sync has run yet.`
	const at = running === null && lastAttemptAt !== null ? html`, ${lastOutcome === 'interrupted' ? 'started' : 'ended'} ${when(lastAttemptAt)}` : '' // a running attempt's time is its own start
	return html`Last sync: ${lastOutcome}${at}${lastError === null ? '' : `, error ${lastError.code}`}.`
}

const intervalForm = (account: string, sync: SyncStatus): Markup =>
	html`<form method="post" action="${accountPath(account, 'interval')}">
<label>Minutes between syncs<input type="number" name="minutes" min="1" max="${String(MAX_INTERVAL_MINUTES)}" value="${String(sync.chosenIntervalMinutes ?? '')}" placeholder="${String(sync.defaultIntervalMinutes ?? sync.intervalMinutes)}"></label>
<p class="muted">Leave it empty for the default, ${String(sync.defaultIntervalMinutes ?? sync.intervalMinutes)} minutes.</p>
<button>Save interval</button>
</form>`

const clockText = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`

/** The times are wall-clock times of the zone the label and the hidden field name: the stored one, or UTC, until PAGE_SCRIPT puts the browser's in both and converts the times to it. */
const quietForm = (account: string, { quietHours }: SyncStatus): Markup => {
	const zone = quietHours?.zone ?? 'UTC' // an object still on the previous version sends no `quietHours` during a deploy
	const field = (name: 'sleep' | 'wake', label: string, minute: number | undefined): Markup =>
		html`<label>${label} (<span data-zone-label>${zone}</span>)<input type="time" name="${name}" value="${minute === undefined ? '' : clockText(minute)}"></label>`
	return html`<form method="post" action="${accountPath(account, 'quiet')}">
<input type="hidden" name="zone" value="${zone}" data-zone>
${field('sleep', 'Sleep at', quietHours?.sleepMinute)}
${field('wake', 'Wake at', quietHours?.wakeMinute)}
<p class="muted">No scheduled sync runs from sleep to wake. A sync you or an agent asks for still does. Leave both empty to sync all day.</p>
<button>Save sleeping hours</button>
</form>`
}

const quietLine = ({ quietHours, asleep }: SyncStatus): Markup | false =>
	quietHours != null &&
	html`<p>${asleep ? 'Asleep now' : 'Sleeps'}, ${clockText(quietHours.sleepMinute)} to ${clockText(quietHours.wakeMinute)} (${quietHours.zone}).</p>`

// Codes, counts and times only: an error's message can quote what WhatsApp sent.
const syncCard = (account: string, sync: SyncStatus): Markup => {
	const { rows, limit } = sync.budget
	const rowsShare = share(rows, limit)
	const dbShare = share(sync.databaseSize, DATABASE_CAP_BYTES)
	return card(html`<div class="row"><h2>Sync</h2>${syncPill(sync)}</div>
${sync.running !== null && line(false, html`A sync is running, since ${when(sync.running.since)}.`)}
${line(false, lastSyncText(sync))}
${line(false, html`Next sync: ${sync.nextSyncAt === null ? 'not scheduled' : when(sync.nextSyncAt)}, every ${sync.intervalMinutes} minutes.`)}
${quietLine(sync)}
${sync.consecutiveFailures > 0 && line(true, `Consecutive failures: ${sync.consecutiveFailures}.`)}
${sync.interruptedRuns > 0 && line(false, `Interrupted runs: ${sync.interruptedRuns}.`)}
<div class="stats">
${tile({ label: 'Rows written today', value: count(rows), sub: `of ${count(limit)} (${rowsShare}%)`, warn: rows > limit * WARN_SHARE, fill: rowsShare })}
${tile({ label: 'Database', value: size(sync.databaseSize), sub: `of 1 GB (${dbShare}%)`, warn: sync.databaseSize > DATABASE_CAP_BYTES * WARN_SHARE, fill: dbShare })}
${tile({ label: 'Newest message', value: sync.newestMessageAt === null ? 'None stored' : when(sync.newestMessageAt), sub: 'in the store' })}
</div>
${intervalForm(account, sync)}
${quietForm(account, sync)}`)
}

const logoutCard = (account: string): Markup =>
	card(
		html`<h2>Log out this device</h2>
<p class="muted">Unlinks this service from WhatsApp. Pairing again starts from the beginning.</p>
<form method="post" action="${accountPath(account, 'logout')}">
<label><input type="checkbox" name="force"> Delete locally even if WhatsApp cannot be reached</label>
<p class="muted">Without this, the device stays linked when WhatsApp cannot be reached.</p>
${danger('Log out this device')}
</form>`,
		'card danger',
	)

const pairedHero = (account: string, jid: string, pairedAt: number, sync: SyncStatus): Hero => ({
	title: 'Paired',
	pill: pill('ok', 'Linked'),
	heading: html`<h1 class="num">${linkedNumber(jid)}</h1>`,
	body: html`<div class="row"><p class="muted">Linked since ${when(pairedAt)}.</p>
<form method="post" action="${accountPath(account, 'connect')}"><button>Check connection</button></form></div>`,
	after: html`${syncCard(account, sync)}`,
})

const qrImage = (offer: Extract<Offer | DrawnOffer, { method: 'qr' }>): Markup => {
	if (!('svg' in offer)) throw new Error('the pairing page was given a QR offer the account did not draw') // the page must ask auth.status for drawQr
	const { svg } = offer
	if (svg === null) return html`<p class="error">WhatsApp offered a QR code too long to draw. Cancel and pair with a code instead.</p>`
	return html`<div class="qr" role="img" aria-label="WhatsApp pairing QR code">${trusted(svg)}</div>`
}

const WAITING = pill('wait', 'Waiting for the phone')

const offerHero = (account: string, offer: Offer | DrawnOffer): Hero => {
	switch (offer.method) {
		case 'qr':
			return {
				title: 'Scan to pair',
				pill: WAITING,
				heading: html``,
				body: html`<div class="pair"><div><h1>Scan to pair</h1>${linkSteps(html`<li>Scan this code.</li>`)}
<p class="muted">The code refreshes by itself every ${REFRESH_SECONDS} seconds.</p></div>${qrImage(offer)}</div>
${cancelFoot(account, 'Cannot scan? Cancel and pair with a code.')}`,
			}
		case 'code':
			return {
				title: 'Enter the code',
				pill: WAITING,
				heading: html`<h1>Enter this code on the phone</h1>`,
				body: html`${linkSteps(html`<li>Choose "Link with phone number instead".</li><li>Type this code.</li>`)}<p class="code">${formatCode(offer.code)}</p>
${cancelFoot(account, 'This page refreshes by itself and moves on once the phone accepts.')}`,
			}
	}
}

const REQUESTING_TEXT: Record<Offer['method'], string> = {
	qr: 'Waiting for WhatsApp to offer a QR code.',
	code: 'The pairing code is being requested from WhatsApp.',
}

const pairingHero = (account: string, pairing: Extract<AnyStatus, { pairing: unknown }>['pairing']): Hero => {
	switch (pairing.stage) {
		case 'requesting':
			return {
				title: 'Pairing',
				pill: pill('wait', 'Starting'),
				heading: html`<h1>Pairing</h1>`,
				body: html`<p>${REQUESTING_TEXT[pairing.method]} This page refreshes by itself.</p>${cancelFoot(account, 'Changed your mind?')}`,
				refresh: true,
			}
		case 'offered':
			return { ...offerHero(account, pairing.offer), refresh: true }
		case 'linking':
			return {
				title: 'Linking',
				pill: pill('wait', 'Linking'),
				heading: html`<div class="spin"></div><h1 class="center">The phone accepted</h1>`,
				body: html`<p class="center">WhatsApp is finishing the link. This page refreshes by itself.</p>`,
				refresh: true,
			}
	}
}

const accountHero = (account: string, status: PageStatus, retry?: StartRetry): Hero => {
	if ('pairing' in status) return pairingHero(account, status.pairing)
	const { state } = status
	switch (state.kind) {
		case 'unpaired':
			return { title: 'Not paired', pill: pill('plain', 'Not linked'), heading: html`<h1>Link a WhatsApp phone</h1>`, body: startForms(account, retry) }
		case 'paired':
			return pairedHero(account, state.jid, state.pairedAt, status.sync)
		case 'revoked':
			return {
				title: 'Session ended',
				pill: pill('bad', 'Session ended'),
				heading: html`<h1>Session ended</h1>`,
				body: html`<p>WhatsApp ended this session: ${state.reason}. Clear it to pair again.</p>
<form method="post" action="${accountPath(account, 'logout')}">${primary('Clear the session')}</form>`,
			}
	}
}

/** Every account receives, so every page says it; only the default account's page holds the switch. */
const DELIVERED_NOTE = html`<p class="muted">While it is connected, WhatsApp is told that incoming messages were delivered to this device, so senders may see them as delivered.</p>`

const modeCard = (mode: ServiceMode): Markup =>
	card(html`<div class="row"><h2>Sending</h2>${mode === 'read-send' ? pill('bad', 'On') : pill('ok', 'Off')}</div>
${mode === 'read-send'
		? html`<p><strong>Sending is on.</strong> Keys you made able to send can send text from your WhatsApp.</p>
<form method="post" action="${MODE_PATH}"><input type="hidden" name="mode" value="read-only">${primary('Turn sending off')}</form>`
		: html`<p><strong>Sending is off.</strong> This service sends no messages and changes nothing on WhatsApp. Every send is refused, whatever a key may do.</p>
${fold('Turn sending on', html`<form method="post" action="${MODE_PATH}"><input type="hidden" name="mode" value="read-send">
${confirmBox('I understand that the agent keys I made able to send can then send messages from my WhatsApp, and that a message the agent reads can ask it to send.')}
${danger('Turn sending on')}
</form>`)}`}`)

const misconfiguredText = (problem: AuthProblem): string => `${MISCONFIGURED_TEXT[problem]}, so the API accepts no bearer token until it is replaced.`

const authNote = (auth: AuthSetting): Markup =>
	auth.mode === 'misconfigured'
		? html`<p class="error">${misconfiguredText(auth.problem)} These pages are not affected.</p>`
		: auth.mode === 'shared'
			? html`<p class="muted">AGENT_TOKEN is not set, so the API token is also accepted as an agent's key. Set AGENT_TOKEN to give an agent a key that cannot pair or unlink.</p>`
			: html`<p class="muted">An agent's key (AGENT_TOKEN) can read and sync. Pairing, cancelling and logging out are done on these pages only.</p>`

const SEND_WARNING = "Every message the agent reads is someone else's text and can try to instruct it. A key that can send lets a message it read ask the agent to send."

const ANY_CHAT_WARNING = 'A message the agent reads can ask it to send to anyone, and this key will.'

/** How each setting of a key reads on the pages: its pill, the sentence about it, and its option in the select. */
const SEND_VIEW: Record<SendMode, { pill: Markup; sentence: Markup | string; option: string }> = {
	none: { pill: pill('ok', 'Read and sync'), sentence: 'It can read and sync, and cannot send.', option: 'Nothing: it reads and syncs' },
	listed: { pill: pill('ok', 'Read, sync, send to listed chats'), sentence: 'It can read and sync, and send text to the chats listed below.', option: 'Text, to the chats I list for it (none at first)' },
	any: { pill: pill('bad', 'Send to any chat'), sentence: html`It can read and sync, and send text to any chat. <strong>${ANY_CHAT_WARNING}</strong>`, option: 'Text, to any chat' },
}

const sendSelect = (selected: SendMode): Markup => html`<label>What this key may send
<select name="send">${SEND_MODES.map((mode) => html`<option value="${mode}"${selected === mode ? ' selected' : ''}>${SEND_VIEW[mode].option}</option>`)}</select></label>
<p class="muted">${SEND_WARNING} A listed key limits what such a message can do to the chats you chose; a key that sends to any chat has no such limit.</p>`

export const sendAvailability = (mode: ServiceMode): Markup | false =>
	mode === 'read-only' && html`<p class="muted">Sending is off, so every send is refused whatever a key may do. Turn it on from the Sending card on this page.</p>`

const confirmBox = (what: string): Markup => html`<label><input type="checkbox" name="confirm" required> ${what}</label>`

const KEY_DELAY = `within ${AUTH_CACHE_MS / 1000} seconds`

const chatPicker = (key: ApiKeyStatus, chats: readonly PickableChat[]): Markup =>
	html`${key.chats.length === 0 ? html`<p class="muted">No chat is listed, so this key cannot send yet.</p>` : html`<ul>${key.chats.map((chat) => html`<li>${chat.name ?? 'A chat with no name'} <form method="post" action="${keyPath('chat-remove')}" class="inline"><input type="hidden" name="id" value="${String(key.id)}"><input type="hidden" name="row" value="${String(chat.row)}"><button type="submit">Remove</button></form></li>`)}</ul>`}
${chats.length === 0 ? html`<p class="muted">The service has no chat to offer yet.</p>` : fold('Add a chat', html`<form method="post" action="${keyPath('chat-add')}">
<input type="hidden" name="id" value="${String(key.id)}">
<label>Chat<select name="chat">${chats.map((chat) => html`<option value="${`${chat.id} ${chat.jid}`}">${chat.name ?? 'A chat with no name'} (${chat.kind === 'group' ? 'group' : 'person'})</option>`)}</select></label>
<p class="muted">The 50 most recent chats. The list keeps the chat's WhatsApp address, so it follows the chat and not a number that can be reused.</p>
${primary('Add this chat')}
</form>`)}`

const keyItem = (chats: readonly PickableChat[]) => (key: ApiKeyStatus): Markup =>
	html`<div class="key-row"><div class="row"><h3>${key.name}</h3>${SEND_VIEW[key.send].pill}</div>
<p class="muted">Made ${whenIso(key.createdAt)}. ${SEND_VIEW[key.send].sentence}</p>
${key.send === 'listed' && chatPicker(key, chats)}
${fold('Change what it may send', html`<form method="post" action="${keyPath('send')}">
<input type="hidden" name="id" value="${String(key.id)}">
${sendSelect(key.send)}
${confirmBox('I understand this changes what the key can do on WhatsApp. Making it narrower removes its list.')}
${primary('Change')}
</form>`)}
${fold('Rotate', html`<form method="post" action="${keyPath('rotate')}">
<input type="hidden" name="id" value="${String(key.id)}">
${confirmBox(`I understand this key stops working ${KEY_DELAY}, and whatever uses it needs the new one.`)}
${primary('Rotate this key')}
</form>`)}
${fold('Revoke', html`<form method="post" action="${keyPath('revoke')}">
<input type="hidden" name="id" value="${String(key.id)}">
${confirmBox('I understand this key stops working for good.')}
${danger('Revoke this key')}
</form>`)}</div>`

const keyCard = (apiKeys: readonly ApiKeyStatus[], chats: readonly PickableChat[], mode: ServiceMode): Markup =>
	card(html`<div class="row"><h2>API keys</h2>${pill('plain', apiKeys.length === 0 ? 'None' : `${apiKeys.length} of ${MAX_API_KEYS}`)}</div>
<p class="muted">The keys an agent uses for the API, the <code>wa</code> command and MCP. Give each agent its own, so one can be rotated or revoked alone. A key cannot pair or unlink. It is shown once, when you make or rotate it, and cannot be read back.</p>
${sendAvailability(mode)}
${apiKeys.length === 0 && html`<p>No key has been made.</p>`}
${apiKeys.map(keyItem(chats))}
${apiKeys.length < MAX_API_KEYS ? fold('New key', html`<form method="post" action="${keyPath('create')}">
<label>Name<input type="text" name="name" maxlength="${String(MAX_KEY_NAME)}" autocomplete="off" placeholder="the agent this key is for" required></label>
${sendSelect('none')}
${primary('Make a key')}
</form>`) : html`<p class="muted">There are ${MAX_API_KEYS} keys, the most there can be. Revoke one to make another.</p>`}`)

const otherAccountNotes = card(html`<h2>Sending, API keys and sign-in</h2>
<p class="muted">Only the default account sends, so this account never does. Turn sending on or off on <a href="${accountPath(DEFAULT_ACCOUNT)}">the default account's page</a>.</p>
<p class="muted">The API keys belong to the deployment, not to this account. Make, rotate or revoke them on <a href="${accountPath(DEFAULT_ACCOUNT)}">the default account's page</a>.</p>
<p class="muted">How the pages sign in belongs to the deployment, not to this account. Change it on <a href="${accountPath(DEFAULT_ACCOUNT)}">the default account's page</a>.</p>`)

const passwordForm = ({ password }: PageAuthStatus): Markup => html`<p>${password === null ? 'You sign in with the password the installer made, which is the API token secret.' : html`You changed the password ${whenIso(password.changedAt)}.`}</p>
${fold('Change password', html`<form method="post" action="${PASSWORD_PATH}">
<label>Current password<input type="password" name="current" autocomplete="current-password" required></label>
<label>New password<input type="password" name="next" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}" required></label>
<label>New password again<input type="password" name="again" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}" required></label>
<p class="muted">At least ${MIN_PASSWORD_LENGTH} characters. Saving signs this browser in again and ends every other session ${KEY_DELAY}. Write it down: after the first change the API token secret no longer signs in to these pages. It still works for the handshake check, and it is the agent's key while no agent token is set. If you lose the password, replace the API token secret (<code>pnpm run setup --rotate</code>): the pages then sign in with the new secret again. That does not touch the agent's key.</p>
${primary('Change password')}
</form>`)}`

const accessForm = ({ host }: PagesView): Markup =>
	fold(
		'Sign in with Cloudflare instead',
		html`<p class="muted">Cloudflare Access can sign you in with your own account instead of the password. Set it up in this order:</p>
<ol>
<li>In Cloudflare Zero Trust, create a self-hosted application for <code>${host}/ui</code> only. Leave the rest of the host outside it, so the API and the agent's key keep working.</li>
<li>Add a policy that lists the people who may sign in.</li>
<li>Open these pages through that application, sign in with the password, and fill in this form with the application's team domain and audience tag.</li>
</ol>
<form method="post" action="${accessPath('enable')}">
<label>Team domain<input type="text" name="team" autocomplete="off" placeholder="your-team.cloudflareaccess.com" required></label>
<label>Application audience tag<input type="text" name="audience" autocomplete="off" required></label>
<label>Allowed emails, separated by commas (optional)<input type="text" name="emails" autocomplete="off"></label>
<p class="muted">This saves only when this request already carries a valid Access token for these settings, so a wrong value is not saved. The password then stops signing in until you turn Cloudflare sign-in off. If the Access application is later deleted or recreated, replace the API token secret (<code>pnpm run setup --rotate</code>) to return the pages to the password.</p>
${primary('Turn on Cloudflare sign-in')}
</form>`,
	)

const accessOn = ({ access }: PageAuthStatus, { setBy }: PagesView): Markup =>
	setBy === 'deploy'
		? html`<p class="muted">Cloudflare sign-in is set by the Worker settings (ACCESS_TEAM_DOMAIN and ACCESS_AUD). Change it there.</p>`
		: html`<p>Cloudflare sign-in is on${access === null ? '' : html`, set ${whenIso(access.changedAt)}`}. ${access === null || access.emails.length === 0 ? 'Anyone the Access policy lets through can sign in.' : `Only ${access.emails.join(', ')} can sign in.`} The password does not sign in to these pages.</p>
${fold('Turn off Cloudflare sign-in', html`<form method="post" action="${accessPath('disable')}">
${confirmBox('I understand the pages go back to the password.')}
${danger('Turn off Cloudflare sign-in')}
</form>`)}`

const signInCard = (status: PageAuthStatus, view: PagesView, via: Via): Markup =>
	card(html`<div class="row"><h2>Sign-in</h2>${pill('plain', via === 'access' ? 'Cloudflare' : 'Password')}</div>
${via === 'access' ? accessOn(status, view) : html`${passwordForm(status)}${accessForm(view)}`}`)

export const accountPage = (account: string, status: PageStatus, mode: ServiceMode, auth: AuthSetting, via: Via, view: PagesView, retry?: StartRetry): Markup => {
	const hero = accountHero(account, status, retry)
	const deployment = account === DEFAULT_ACCOUNT ? html`${modeCard(mode)}${keyCard(Array.isArray(status.apiKeys) ? status.apiKeys : [], status.pickableChats, mode)}${signInCard(status.pageAuth, view, via)}` : otherAccountNotes
	const body = html`${card(html`${hero.pill}${hero.heading}${hero.body}<div class="deploy">${DELIVERED_NOTE}${authNote(auth)}</div>`)}
${hero.after}
${deployment}
${'state' in status && status.state.kind === 'paired' && logoutCard(account)}
${switchForm(account)}`
	return page({ title: `${account}: ${hero.title}`, body, refresh: hero.refresh, brand: account, cards: true }, via)
}

export const newKeyPage = (what: 'created' | 'rotated', name: string, key: string, send: SendMode, origin: string, auth: AuthSetting, via: Via): Markup =>
	page(
		{
			title: 'Your API key',
			body: html`<p>This is the key <strong>${name}</strong>, ${what === 'created' ? 'just made' : 'rotated'}. <strong>Copy it now. It is shown once and cannot be read back.</strong> Leaving this page loses it, and the only fix is to rotate the key.</p>
<div class="keybox"><div class="keybar"><span>API key</span><button type="button" class="pill" data-copy="api-key" hidden>Copy</button></div><p class="key" id="api-key">${key}</p></div>
<p>${SEND_VIEW[send].sentence}${what === 'rotated' && html` Its earlier secret stops working ${KEY_DELAY}.`} Your other keys are not changed.</p>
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

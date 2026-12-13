import { renderSVG } from 'uqr'
import type { CommandFailureCode } from '../commands/define'
import type { StatusResult, Unlink } from '../wa/session'
import { html, trusted } from './html'
import type { Markup } from './html'

export const REFRESH_SECONDS = 3

const STYLE = `
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:0 auto;padding:1rem;color:#111;background:#fff}
h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:1.5rem}
input,button{font:inherit;padding:.5rem .75rem;margin:.25rem 0}
input[type=text],input[type=password]{width:100%;box-sizing:border-box}
button{cursor:pointer}
.qr{background:#fff;padding:.5rem;border:1px solid #ccc}.qr svg{display:block;width:100%;height:auto;shape-rendering:crispEdges}
.code{font:2rem/1.2 ui-monospace,monospace;letter-spacing:.2em;padding:.5rem 0}
.error{color:#a00}.muted{color:#555;font-size:.9rem}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}.muted{color:#aaa}.error{color:#f66}}
`

interface Layout {
	title: string
	body: Markup
	refresh?: boolean
	signedIn?: boolean
}

const page = ({ title, body, refresh = false, signedIn = false }: Layout): Markup => html`<!doctype html>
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
${signedIn && html`<form method="post" action="/ui/logout-session"><button>Sign out</button></form>`}
</body>
</html>
`

const accountLink = (account: string): Markup => html`<p><a href="/ui/accounts/${account}">Back to ${account}</a></p>`

export const signInPage = (message?: string): Markup =>
	page({
		title: 'Sign in',
		body: html`${message && html`<p class="error">${message}</p>`}
<form method="post" action="/ui/login">
<label>API token<input type="password" name="token" autocomplete="current-password" required></label>
<button>Sign in</button>
</form>`,
	})

export const noticePage = (title: string, text: string, back?: string): Markup =>
	page({
		title,
		body: html`<p>${text}</p>${back !== undefined && html`<p><a href="${back}">Back</a></p>`}`,
		signedIn: back !== undefined,
	})

const FAILURE_HINT: Record<CommandFailureCode, string> = {
	params: 'Check the value and try again.',
	conflict: 'The account is not in the state this page assumed. Open the account page to see where it is.',
	upstream: 'WhatsApp could not be reached or refused the request. Try again in a minute.',
	timeout: 'WhatsApp did not answer in time. Try again.',
	internal: 'Something broke on the server. The Worker logs have the details.',
}

export const failurePage = (account: string, code: CommandFailureCode, message: string): Markup =>
	page({
		title: 'That did not work',
		body: html`<p class="error">${message}</p><p>${FAILURE_HINT[code]}</p>${accountLink(account)}`,
		signedIn: true,
	})

const switchForm = (account: string): Markup => html`<form method="get" action="/ui/accounts">
<label>Account<input type="text" name="account" value="${account}" maxlength="32" pattern="[a-z0-9][a-z0-9\\-]*" required></label>
<button>Switch account</button>
</form>`

const PHONE_HELP = 'Digits with the country code and no leading zero, for example +972 50 123 4567.'

const startForms = (account: string, error?: string, phone = ''): Markup => html`<h2>Pair a phone</h2>
<h2>Scan a QR code</h2>
<p class="muted">Use this when you have the phone in hand and another screen to scan from.</p>
<form method="post" action="/ui/accounts/${account}/start">
<input type="hidden" name="method" value="qr">
<button>Show a QR code</button>
</form>
<h2>Enter a pairing code</h2>
<p class="muted">Use this when you are on the phone itself, or scanning is not possible.</p>
<form method="post" action="/ui/accounts/${account}/start">
<input type="hidden" name="method" value="code">
${error && html`<p class="error">${error}</p>`}
<label>Phone number<input type="tel" name="phone" value="${phone}" inputmode="tel" autocomplete="off" required></label>
<p class="muted">${PHONE_HELP}</p>
<button>Get a pairing code</button>
</form>`

const linkSteps = (last: Markup): Markup => html`<ol>
<li>Open WhatsApp on the phone.</li>
<li>Go to Settings, then Linked devices, then Link a device.</li>
${last}
</ol>`

const formatCode = (code: string): string => `${code.slice(0, 4)} ${code.slice(4)}`

const linkedNumber = (jid: string): string => `+${jid.split(/[:@]/)[0]}`

const pairedBody = (account: string, jid: string, pairedAt: number): Markup => html`<p>Linked to <strong>${linkedNumber(jid)}</strong> since ${new Date(pairedAt).toISOString()}.</p>
<form method="post" action="/ui/accounts/${account}/connect"><button>Check connection</button></form>
<h2>Log out this device</h2>
<form method="post" action="/ui/accounts/${account}/logout">
<label><input type="checkbox" name="force"> Delete locally even if WhatsApp cannot be reached</label>
<p class="muted">Without this, the device stays linked when WhatsApp cannot be reached.</p>
<button>Log out this device</button>
</form>`

const accountBody = (account: string, { state, qr, code, linking }: StatusResult): Layout => {
	switch (state.kind) {
		case 'unpaired':
			return { title: 'Not paired', body: startForms(account) }
		case 'pairing':
			if (linking) {
				return { title: 'Linking', body: html`<p>The phone accepted. WhatsApp is finishing the link. This page refreshes by itself.</p>`, refresh: true }
			}
			if (qr !== undefined) {
				return {
					title: 'Scan to pair',
					body: html`${linkSteps(html`<li>Scan this code.</li>`)}<div class="qr" role="img" aria-label="WhatsApp pairing QR code">${trusted(renderSVG(qr, { border: 4, pixelSize: 1 }))}</div>
<p class="muted">The code refreshes by itself every ${REFRESH_SECONDS} seconds.</p>`,
					refresh: true,
				}
			}
			if (code !== undefined) {
				return {
					title: 'Enter the code',
					body: html`${linkSteps(html`<li>Choose "Link with phone number instead".</li><li>Type this code.</li>`)}<p class="code">${formatCode(code)}</p>
<p class="muted">This page refreshes by itself and moves on once the phone accepts.</p>`,
					refresh: true,
				}
			}
			const requesting = state.method === 'code' ? 'The pairing code is being requested from WhatsApp.' : 'Waiting for WhatsApp to offer a QR code.'
			return { title: 'Pairing', body: html`<p>${requesting} This page refreshes by itself.</p>`, refresh: true }
		case 'paired':
			return { title: 'Paired', body: pairedBody(account, state.jid, state.pairedAt) }
		case 'revoked':
			return {
				title: 'Session ended',
				body: html`<p>WhatsApp ended this session: ${state.reason}. Clear it to pair again.</p>
<form method="post" action="/ui/accounts/${account}/logout"><button>Clear the session</button></form>`,
			}
	}
}

export const accountPage = (account: string, status: StatusResult): Markup => {
	const { title, body, refresh } = accountBody(account, status)
	return page({ title: `${account}: ${title}`, body: html`${body}<h2>Another account</h2>${switchForm(account)}`, refresh, signedIn: true })
}

export const invalidPhonePage = (account: string, phone: string): Markup =>
	page({ title: `${account}: Not paired`, body: html`${startForms(account, `That does not look like a phone number. ${PHONE_HELP}`, phone)}<h2>Another account</h2>${switchForm(account)}`, signedIn: true })

const UNLINK_TEXT: Record<Unlink, string> = {
	requested: 'WhatsApp got the request to remove the device but has not confirmed it yet. Check Linked devices on the phone.',
	confirmed: 'WhatsApp closed the session. The local data is deleted.',
	not_linked: 'This device was never linked. The local pairing data is cleared.',
	forced: 'Deleted locally only. WhatsApp could not be reached, so the device may still show in Linked devices on the phone. Remove it there.',
}

export const logoutPage = (account: string, unlink: Unlink): Markup =>
	page({ title: 'Logged out', body: html`<p>${UNLINK_TEXT[unlink]}</p>${accountLink(account)}`, signedIn: true })

const CONNECT_TEXT = {
	accepted: 'WhatsApp accepted the stored session.',
	refused: 'WhatsApp did not accept the stored session in time. Try again, or log out and pair again.',
	unpaired: 'This account is not paired, so there is nothing to check.',
}

export const connectPage = (account: string, { connected }: StatusResult): Markup => {
	const text = connected === undefined ? CONNECT_TEXT.unpaired : connected ? CONNECT_TEXT.accepted : CONNECT_TEXT.refused
	return page({ title: 'Connection check', body: html`<p>${text}</p>${accountLink(account)}`, signedIn: true })
}

export const invalidAccountPage = (name: string): Markup =>
	noticePage('Invalid account name', `"${name}" is not allowed. Use 1 to 32 lowercase letters, digits or hyphens, starting with a letter or digit.`, '/ui/accounts/default')

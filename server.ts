import http from 'node:http'
import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import P from 'pino'
import makeWASocket, {
	type CacheStore,
	DEFAULT_CONNECTION_CONFIG,
	DisconnectReason,
	fetchLatestBaileysVersion,
	makeCacheableSignalKeyStore,
	useMultiFileAuthState,
	type WASocket,
} from './src/index.ts'

const PORT = 3000
const HOST = '0.0.0.0'

const logger = P({ level: 'info' })
const msgRetryCounterCache = new NodeCache() as CacheStore

interface AppState {
	connection: 'idle' | 'connecting' | 'open' | 'close'
	qr: string | null
	pairingCode: string | null
	lastError: string | null
	waVersion: string | null
	user: { id?: string; name?: string } | null
	events: Array<{ time: string; type: string; detail: string }>
}

const state: AppState = {
	connection: 'idle',
	qr: null,
	pairingCode: null,
	lastError: null,
	waVersion: null,
	user: null,
	events: [],
}

let activeSocket: WASocket | null = null
let manualDisconnect = false

function pushEvent(type: string, detail: string) {
	state.events.unshift({
		time: new Date().toISOString(),
		type,
		detail,
	})
	if (state.events.length > 50) {
		state.events.length = 50
	}
}

async function startSocket() {
	if (activeSocket) {
		return
	}

	manualDisconnect = false
	state.connection = 'connecting'
	state.lastError = null
	state.qr = null
	state.pairingCode = null

	try {
		const { state: authState, saveCreds } = await useMultiFileAuthState('baileys_auth_info')
		if (process.env.ADV_SECRET_KEY) {
			authState.creds.advSecretKey = process.env.ADV_SECRET_KEY
		}

		const { version, isLatest } = await fetchLatestBaileysVersion()
		state.waVersion = `${version.join('.')} (latest: ${String(isLatest)})`
		pushEvent('version', `Using WA Web v${state.waVersion}`)

		const sock = makeWASocket({
			version,
			logger,
			waWebSocketUrl: process.env.SOCKET_URL ?? DEFAULT_CONNECTION_CONFIG.waWebSocketUrl,
			auth: {
				creds: authState.creds,
				keys: makeCacheableSignalKeyStore(authState.keys, logger),
			},
			msgRetryCounterCache,
			generateHighQualityLinkPreview: true,
		})

		activeSocket = sock

		sock.ev.process(async (events) => {
			if (events['connection.update']) {
				const update = events['connection.update']
				const { connection, lastDisconnect, qr } = update

				if (qr) {
					state.qr = qr
					pushEvent('qr', 'QR code generated (scan via WhatsApp Linked Devices)')
				}

				if (connection === 'open') {
					state.connection = 'open'
					state.qr = null
					state.user = sock.user ? { id: sock.user.id, name: sock.user.name } : null
					pushEvent('connection', `Connected as ${sock.user?.id ?? 'unknown'}`)
				} else if (connection === 'close') {
					state.connection = 'close'
					const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode
					const errMsg = lastDisconnect?.error?.message ?? 'Connection closed'
					state.lastError = errMsg
					pushEvent('connection', `Closed (${String(statusCode ?? 'unknown')}): ${errMsg}`)
					activeSocket = null

					if (!manualDisconnect && statusCode !== DisconnectReason.loggedOut) {
						setTimeout(() => {
							void startSocket()
						}, 3000)
					}
				} else if (connection === 'connecting') {
					state.connection = 'connecting'
					pushEvent('connection', 'Connecting to WhatsApp Web...')
				}
			}

			if (events['creds.update']) {
				await saveCreds()
			}

			if (events['messages.upsert']) {
				const upsert = events['messages.upsert']
				pushEvent('messages.upsert', `${upsert.type}: ${upsert.messages.length} message(s)`)
			}
		})
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		state.connection = 'close'
		state.lastError = message
		activeSocket = null
		pushEvent('error', message)
	}
}

function stopSocket() {
	manualDisconnect = true
	if (activeSocket) {
		activeSocket.end(undefined)
		activeSocket = null
	}
	state.connection = 'idle'
	state.qr = null
	state.pairingCode = null
	pushEvent('connection', 'Disconnected by user')
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		req.on('data', (chunk: Buffer) => chunks.push(chunk))
		req.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8').trim()
			if (!raw) {
				resolve({})
				return
			}
			try {
				resolve(JSON.parse(raw) as Record<string, unknown>)
			} catch (err) {
				reject(err)
			}
		})
		req.on('error', reject)
	})
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
	res.end(JSON.stringify(data))
}

const htmlPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Baileys WhatsApp Web Server</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 780px; margin: 2rem auto; padding: 0 1rem; color: #111; line-height: 1.5; }
    h1 { margin-bottom: 0.25rem; }
    .meta { color: #555; margin-bottom: 1.5rem; }
    .card { border: 1px solid #ddd; border-radius: 6px; padding: 1rem; margin-bottom: 1rem; }
    .row { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; margin-top: 0.75rem; }
    button { padding: 0.45rem 0.9rem; cursor: pointer; border: 1px solid #ccc; background: #f7f7f7; border-radius: 4px; }
    button.primary { background: #111; color: #fff; border-color: #111; }
    input { padding: 0.45rem 0.6rem; border: 1px solid #ccc; border-radius: 4px; width: 220px; }
    pre { background: #f5f5f5; padding: 0.75rem; border-radius: 4px; overflow-x: auto; font-size: 0.85rem; }
    code { background: #f0f0f0; padding: 0.1rem 0.3rem; border-radius: 3px; }
  </style>
</head>
<body>
  <h1>Baileys</h1>
  <div class="meta">WhatsApp WebSocket Client (Port 3000)</div>

  <div class="card">
    <div><strong>Connection State:</strong> <span id="conn">idle</span></div>
    <div><strong>WA Version:</strong> <span id="ver">-</span></div>
    <div><strong>User:</strong> <span id="user">-</span></div>
    <div><strong>Last Error:</strong> <span id="err">-</span></div>
    <div class="row">
      <button class="primary" onclick="post('/api/connect')">Connect Socket</button>
      <button onclick="post('/api/disconnect')">Disconnect</button>
      <button onclick="refresh()">Refresh</button>
    </div>
    <div class="row">
      <input id="phone" placeholder="Phone digits (e.g. 15551234567)" />
      <button onclick="requestPairing()">Request Pairing Code</button>
    </div>
  </div>

  <div class="card" id="authBox" style="display:none">
    <strong>Authentication Data</strong>
    <pre id="authOut"></pre>
  </div>

  <div class="card">
    <strong>Events</strong>
    <pre id="events">[]</pre>
  </div>

  <script>
    async function refresh() {
      const r = await fetch('/api/status');
      const d = await r.json();
      document.getElementById('conn').textContent = d.connection;
      document.getElementById('ver').textContent = d.waVersion || '-';
      document.getElementById('user').textContent = d.user ? (d.user.id + (d.user.name ? ' (' + d.user.name + ')' : '')) : '-';
      document.getElementById('err').textContent = d.lastError || '-';
      const authBox = document.getElementById('authBox');
      const authOut = document.getElementById('authOut');
      if (d.qr || d.pairingCode) {
        authBox.style.display = 'block';
        authOut.textContent = d.pairingCode ? ('Pairing Code: ' + d.pairingCode) : ('QR Payload:\\n' + d.qr);
      } else {
        authBox.style.display = 'none';
      }
      document.getElementById('events').textContent = JSON.stringify(d.events, null, 2);
    }
    async function post(url, body) {
      await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : '{}' });
      setTimeout(refresh, 400);
    }
    async function requestPairing() {
      const phone = document.getElementById('phone').value.trim();
      if (!phone) return;
      await post('/api/pairing-code', { phoneNumber: phone });
    }
    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

	if (req.method === 'GET' && url.pathname === '/health') {
		sendJson(res, 200, { status: 'ok', library: 'baileys', connection: state.connection })
		return
	}

	if (req.method === 'GET' && url.pathname === '/api/status') {
		sendJson(res, 200, state)
		return
	}

	if (req.method === 'POST' && url.pathname === '/api/connect') {
		void startSocket()
		sendJson(res, 202, { ok: true, connection: state.connection })
		return
	}

	if (req.method === 'POST' && url.pathname === '/api/disconnect') {
		stopSocket()
		sendJson(res, 200, { ok: true, connection: state.connection })
		return
	}

	if (req.method === 'POST' && url.pathname === '/api/pairing-code') {
		void readJsonBody(req)
			.then(async (body) => {
				const phoneNumber = typeof body.phoneNumber === 'string' ? body.phoneNumber.replace(/\D/g, '') : ''
				if (!phoneNumber) {
					sendJson(res, 400, { error: 'phoneNumber is required' })
					return
				}
				if (!activeSocket) {
					await startSocket()
				}
				if (!activeSocket) {
					sendJson(res, 503, { error: 'Socket not initialized' })
					return
				}
				const code = await activeSocket.requestPairingCode(phoneNumber)
				state.pairingCode = code
				pushEvent('pairing', `Pairing code issued: ${code}`)
				sendJson(res, 200, { code })
			})
			.catch((err) => {
				const message = err instanceof Error ? err.message : String(err)
				sendJson(res, 500, { error: message })
			})
		return
	}

	if (req.method === 'GET' && url.pathname === '/') {
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
		res.end(htmlPage)
		return
	}

	sendJson(res, 404, { error: 'Not found' })
})

server.listen(PORT, HOST, () => {
	logger.info(`Baileys server listening on http://${HOST}:${PORT}`)
})

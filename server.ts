import http from 'node:http'
import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import P from 'pino'
import makeWASocket, {
	type AntiBanConfig,
	type AntiBanStatus,
	Browsers,
	type CacheStore,
	computeReconnectDecision,
	DEFAULT_ANTI_BAN_CONFIG,
	DEFAULT_CONNECTION_CONFIG,
	fetchLatestBaileysVersion,
	fetchLatestWaWebVersion,
	makeCacheableSignalKeyStore,
	normalizeCustomPairingCode,
	type PerformanceMode,
	SAFE_ANTI_BAN_CONFIG,
	sanitizePairingPhoneNumber,
	useMultiFileAuthState,
	type WAVersion,
	type WASocket
} from './src/index.ts'

const PORT = 3000
const HOST = '0.0.0.0'

const logger = P({ level: 'info' })
const msgRetryCounterCache = new NodeCache({
	stdTTL: 300,
	checkperiod: 120,
	maxKeys: 1000,
	deleteOnExpire: true
}) as CacheStore

type AntiBanPreset = 'safe' | 'balanced' | 'off'

interface AppState {
	library: string
	brand: string
	author: string
	connection: 'idle' | 'connecting' | 'open' | 'close'
	qr: string | null
	pairingCode: string | null
	lastError: string | null
	waVersion: string | null
	reconnectAttempt: number
	maxReconnectAttempts: number
	performanceMode: PerformanceMode
	antiBanPreset: AntiBanPreset
	antiBan: AntiBanStatus
	user: { id?: string; name?: string } | null
	events: Array<{ time: string; type: string; detail: string }>
}

const PRESET_TO_CONFIG: Record<AntiBanPreset, AntiBanConfig> = {
	safe: SAFE_ANTI_BAN_CONFIG,
	balanced: DEFAULT_ANTI_BAN_CONFIG,
	off: { ...DEFAULT_ANTI_BAN_CONFIG, enabled: false }
}

const initialAntiBanStatus = (preset: AntiBanPreset): AntiBanStatus => ({
	enabled: preset !== 'off',
	paused: false,
	timelockedUntil: null,
	remainingTimelockMs: 0,
	messagesInLastMinute: 0,
	maxMessagesPerMinute: PRESET_TO_CONFIG[preset].maxMessagesPerMinute,
	consecutiveBursts: 0,
	totalThrottled: 0,
	totalDelayedMs: 0
})

const state: AppState = {
	library: 'lakiya-md',
	brand: 'Lakiya MD',
	author: 'Mr lakiya',
	connection: 'idle',
	qr: null,
	pairingCode: null,
	lastError: null,
	waVersion: null,
	reconnectAttempt: 0,
	maxReconnectAttempts: 10,
	performanceMode: 'balanced',
	antiBanPreset: 'safe',
	antiBan: initialAntiBanStatus('safe'),
	user: null,
	events: []
}

let activeSocket: WASocket | null = null
let connectPromise: Promise<void> | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let manualDisconnect = false
let cachedWaVersion: { version: WAVersion; isLatest: boolean; fetchedAt: number } | null = null

function pushEvent(type: string, detail: string) {
	state.events.unshift({
		time: new Date().toISOString(),
		type,
		detail
	})
	if (state.events.length > 50) {
		state.events.length = 50
	}
}

function clearReconnectTimer() {
	if (reconnectTimer) {
		clearTimeout(reconnectTimer)
		reconnectTimer = null
	}
}

async function resolveWaVersion(forceRefresh = false): Promise<{ version: WAVersion; isLatest: boolean }> {
	const TEN_MINUTES = 10 * 60 * 1000
	if (!forceRefresh && cachedWaVersion && Date.now() - cachedWaVersion.fetchedAt < TEN_MINUTES) {
		return { version: cachedWaVersion.version, isLatest: cachedWaVersion.isLatest }
	}

	const webResult = await fetchLatestWaWebVersion().catch(() => null)
	if (webResult && Array.isArray(webResult.version) && webResult.version.length === 3 && !webResult.error) {
		cachedWaVersion = {
			version: webResult.version,
			isLatest: webResult.isLatest,
			fetchedAt: Date.now()
		}
		return { version: webResult.version, isLatest: webResult.isLatest }
	}

	const fallback = await fetchLatestBaileysVersion()
	cachedWaVersion = {
		version: fallback.version,
		isLatest: fallback.isLatest,
		fetchedAt: Date.now()
	}
	return fallback
}

function syncAntiBanStatus() {
	if (activeSocket) {
		state.antiBan = activeSocket.getAntiBanStatus()
	} else {
		state.antiBan = initialAntiBanStatus(state.antiBanPreset)
	}
}

async function startSocket(forceVersionRefresh = false): Promise<void> {
	if (activeSocket) {
		return
	}

	if (connectPromise) {
		return connectPromise
	}

	clearReconnectTimer()
	manualDisconnect = false
	state.connection = 'connecting'
	state.lastError = null
	state.qr = null
	state.pairingCode = null

	connectPromise = (async () => {
		try {
			const { state: authState, saveCreds } = await useMultiFileAuthState('baileys_auth_info')
			if (process.env.ADV_SECRET_KEY) {
				authState.creds.advSecretKey = process.env.ADV_SECRET_KEY
			}

			const { version, isLatest } = await resolveWaVersion(forceVersionRefresh)
			state.waVersion = `${version.join('.')} (latest: ${String(isLatest)})`
			pushEvent('version', `Using WA Web v${state.waVersion}`)

			const sock = makeWASocket({
				version,
				browser: Browsers.android('Lakiya-MD'),
				logger,
				waWebSocketUrl: process.env.SOCKET_URL ?? DEFAULT_CONNECTION_CONFIG.waWebSocketUrl,
				performanceMode: state.performanceMode,
				antiBan: PRESET_TO_CONFIG[state.antiBanPreset],
				auth: {
					creds: authState.creds,
					keys: makeCacheableSignalKeyStore(authState.keys, logger)
				},
				msgRetryCounterCache,
				generateHighQualityLinkPreview: true
			})

			activeSocket = sock
			syncAntiBanStatus()

			sock.ev.process(async events => {
				if (events['connection.update']) {
					const update = events['connection.update']
					const { connection, lastDisconnect, qr } = update

					if (qr) {
						state.qr = qr
						pushEvent('qr', 'QR payload generated — scan in WhatsApp Linked Devices')
					}

					if (connection === 'open') {
						state.connection = 'open'
						state.qr = null
						state.pairingCode = null
						state.lastError = null
						state.reconnectAttempt = 0
						state.user = sock.user ? { id: sock.user.id, name: sock.user.name } : null
						pushEvent('credit', 'lakiya md 📥 Mr lakiya')
						pushEvent('connection', `Connected as ${sock.user?.id ?? 'unknown'}`)
					} else if (connection === 'close') {
						state.connection = 'close'
						const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode
						const errMsg = lastDisconnect?.error?.message ?? 'Connection closed'
						state.lastError = `${errMsg}${statusCode ? ` (code: ${String(statusCode)})` : ''}`
						activeSocket = null

						if (manualDisconnect) {
							pushEvent('connection', 'Connection closed cleanly')
							return
						}

						const decision = computeReconnectDecision({
							statusCode,
							attempt: state.reconnectAttempt,
							maxAttempts: state.maxReconnectAttempts
						})

						if (!decision.shouldReconnect) {
							state.reconnectAttempt = 0
							pushEvent(
								'connection',
								`Closed (${String(statusCode ?? 'unknown')}): ${decision.fatalReason ?? errMsg}`
							)
							return
						}

						state.reconnectAttempt = decision.nextAttempt
						pushEvent(
							'reconnect',
							`Closed (${String(statusCode ?? 'unknown')}). Retry ${decision.nextAttempt}/${state.maxReconnectAttempts} in ${decision.delayMs}ms${decision.refreshWaVersion ? ' (refreshing WA version)' : ''}`
						)

						clearReconnectTimer()
						reconnectTimer = setTimeout(() => {
							reconnectTimer = null
							void startSocket(decision.refreshWaVersion)
						}, decision.delayMs)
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
		} finally {
			connectPromise = null
		}
	})()

	return connectPromise
}

function stopSocket() {
	manualDisconnect = true
	clearReconnectTimer()
	if (activeSocket) {
		activeSocket.end(undefined)
		activeSocket = null
	}
	state.connection = 'idle'
	state.qr = null
	state.pairingCode = null
	state.reconnectAttempt = 0
	syncAntiBanStatus()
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
  <title>Lakiya MD — WhatsApp Socket Console</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg-canvas: #F8FAFC;
      --bg-surface: #FFFFFF;
      --bg-muted: #F1F5F9;
      --border: #E2E8F0;
      --text-primary: #0F172A;
      --text-secondary: #475569;
      --text-muted: #64748B;
      --accent: #0F172A;
      --accent-hover: #1E293B;
      --ok: #15803D;
      --warn: #B45309;
      --err: #B91C1C;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
      background: var(--bg-canvas);
      color: var(--text-primary);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .mono {
      font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
      font-variant-numeric: tabular-nums;
    }
    header {
      background: var(--bg-surface);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .topbar {
      max-width: 1120px;
      margin: 0 auto;
      padding: 0.75rem 1.25rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: baseline;
      gap: 0.5rem;
    }
    .brand-title {
      font-weight: 700;
      font-size: 1rem;
      letter-spacing: -0.02em;
      color: var(--text-primary);
    }
    .brand-sub {
      font-size: 0.75rem;
      color: var(--text-muted);
    }
    nav {
      display: flex;
      align-items: center;
      gap: 1.25rem;
      flex-wrap: wrap;
    }
    nav a {
      text-decoration: none;
      color: var(--text-secondary);
      font-size: 0.875rem;
      font-weight: 500;
    }
    nav a:hover { color: var(--text-primary); }
    main {
      max-width: 1120px;
      margin: 0 auto;
      padding: 1.5rem 1.25rem 3rem;
      display: grid;
      gap: 1.25rem;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 1rem;
    }
    .two-col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1.25rem;
    }
    .card {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1.125rem 1.25rem;
      min-width: 0;
    }
    .card-title {
      font-size: 0.875rem;
      font-weight: 600;
      color: var(--text-primary);
      margin: 0 0 0.875rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }
    .kpi-label {
      font-size: 0.75rem;
      font-weight: 500;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 0.35rem;
    }
    .kpi-value {
      font-size: 1.25rem;
      font-weight: 700;
      color: var(--text-primary);
      overflow-wrap: anywhere;
    }
    .kpi-sub {
      font-size: 0.75rem;
      color: var(--text-secondary);
      margin-top: 0.25rem;
      overflow-wrap: anywhere;
    }
    .state-open { color: var(--ok); }
    .state-connecting { color: var(--warn); }
    .state-close { color: var(--err); }
    .state-idle { color: var(--text-secondary); }
    .form-grid {
      display: grid;
      gap: 0.75rem;
    }
    .field-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.75rem;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      min-width: 0;
    }
    label {
      font-size: 0.8125rem;
      font-weight: 500;
      color: var(--text-secondary);
    }
    input, select {
      width: 100%;
      padding: 0.5rem 0.75rem;
      font-size: 0.875rem;
      font-family: inherit;
      color: var(--text-primary);
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      outline: none;
    }
    input:focus, select:focus {
      border-color: var(--text-primary);
    }
    .btn-row {
      display: flex;
      gap: 0.5rem;
      flex-wrap: wrap;
      align-items: center;
    }
    button {
      font-family: inherit;
      font-size: 0.875rem;
      font-weight: 500;
      padding: 0.5rem 0.9rem;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg-surface);
      color: var(--text-primary);
      cursor: pointer;
    }
    button:hover { background: var(--bg-muted); }
    button.primary {
      background: var(--accent);
      color: #FFFFFF;
      border-color: var(--accent);
    }
    button.primary:hover { background: var(--accent-hover); }
    .alert {
      font-size: 0.8125rem;
      padding: 0.5rem 0.75rem;
      border-radius: 6px;
      border: 1px solid #FECACA;
      background: #FEF2F2;
      color: var(--err);
      display: none;
    }
    .alert.visible { display: block; }
    .ok-box {
      margin-top: 0.75rem;
      padding: 0.75rem;
      border: 1px solid #BBF7D0;
      background: #F0FDF4;
      border-radius: 6px;
      font-size: 0.875rem;
      color: var(--ok);
      overflow-wrap: anywhere;
    }
    .metrics-list {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.75rem 1rem;
      margin: 0;
    }
    .metric-item dt {
      font-size: 0.75rem;
      color: var(--text-muted);
    }
    .metric-item dd {
      margin: 0.15rem 0 0;
      font-size: 0.875rem;
      font-weight: 600;
      color: var(--text-primary);
      overflow-wrap: anywhere;
    }
    .events-table-wrap {
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.8125rem;
    }
    th, td {
      text-align: left;
      padding: 0.55rem 0.65rem;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      font-size: 0.75rem;
      font-weight: 600;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    td.detail-cell {
      word-break: break-word;
      color: var(--text-secondary);
    }
    pre {
      margin: 0.5rem 0 0;
      background: var(--bg-muted);
      padding: 0.75rem;
      border-radius: 6px;
      overflow-x: auto;
      font-size: 0.75rem;
      white-space: pre-wrap;
      word-break: break-all;
    }
    @media (max-width: 900px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .two-col { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 560px) {
      .kpi-grid { grid-template-columns: minmax(0, 1fr); }
      .field-row { grid-template-columns: minmax(0, 1fr); }
      .metrics-list { grid-template-columns: minmax(0, 1fr); }
    }
  </style>
</head>
<body>
  <header>
    <div class="topbar">
      <div class="brand">
        <span class="brand-title">Lakiya MD</span>
        <span class="brand-sub">by Mr lakiya</span>
      </div>
      <nav aria-label="Primary navigation">
        <a href="#overview">Overview</a>
        <a href="#pairing">Pairing</a>
        <a href="#protection">Protection &amp; Tuning</a>
        <a href="#events">Events</a>
      </nav>
      <div class="btn-row">
        <button id="connectBtn" class="primary" type="button" onclick="toggleConnection()">Connect Socket</button>
      </div>
    </div>
  </header>

  <main>
    <section id="overview" class="kpi-grid" aria-label="Socket status overview">
      <div class="card">
        <div class="kpi-label">Socket State</div>
        <div id="conn" class="kpi-value state-idle">idle</div>
        <div id="user" class="kpi-sub">No active session</div>
      </div>
      <div class="card">
        <div class="kpi-label">WA Web Version</div>
        <div id="ver" class="kpi-value mono">-</div>
        <div id="reconnectStat" class="kpi-sub mono">Attempts: 0/10</div>
      </div>
      <div class="card">
        <div class="kpi-label">Anti-Ban Shield</div>
        <div id="abState" class="kpi-value state-open">Active</div>
        <div id="abRate" class="kpi-sub mono">0 / 50 msgs per min</div>
      </div>
      <div class="card">
        <div class="kpi-label">Performance Profile</div>
        <div id="perfLabel" class="kpi-value">balanced</div>
        <div id="lastErrSub" class="kpi-sub">No errors reported</div>
      </div>
    </section>

    <section class="two-col">
      <div id="pairing" class="card">
        <h2 class="card-title">Device Linking &amp; Pairing Code</h2>
        <form class="form-grid" onsubmit="event.preventDefault(); requestPairing();">
          <div class="field-row">
            <div class="field">
              <label for="phone">Phone Number (with country code)</label>
              <input id="phone" name="phone" type="text" inputmode="numeric" placeholder="94771470396" autocomplete="tel" />
            </div>
            <div class="field">
              <label for="customCode">Custom Code (8 chars, optional)</label>
              <input id="customCode" name="customCode" type="text" maxlength="8" placeholder="LAKIYA01" />
            </div>
          </div>
          <div id="pairingError" class="alert" role="alert"></div>
          <div class="btn-row">
            <button type="submit" class="primary">Request Pairing Code</button>
            <button type="button" onclick="post('/api/disconnect')">Disconnect</button>
            <button type="button" onclick="refresh()">Refresh</button>
          </div>
        </form>
        <div id="authBox" class="ok-box" style="display:none">
          <div id="authLabel" style="font-weight:600">Authentication Payload</div>
          <pre id="authOut" class="mono"></pre>
        </div>
      </div>

      <div id="protection" class="card">
        <h2 class="card-title">Anti-Ban &amp; Performance Controls</h2>
        <div class="form-grid">
          <div class="field-row">
            <div class="field">
              <label for="perfMode">Performance Mode</label>
              <select id="perfMode" name="perfMode">
                <option value="balanced">Balanced (Default)</option>
                <option value="high">High Speed</option>
                <option value="low-memory">Low Memory (VPS)</option>
              </select>
            </div>
            <div class="field">
              <label for="antiBanPreset">Anti-Ban Pacing Preset</label>
              <select id="antiBanPreset" name="antiBanPreset">
                <option value="safe">Safe (Anti-Ban: 50/min, 2–4.5s)</option>
                <option value="balanced">Balanced (20/min, 1–2.5s)</option>
                <option value="off">Off</option>
              </select>
            </div>
          </div>
          <div class="btn-row">
            <button type="button" onclick="applyConfig()">Apply Runtime Profile</button>
          </div>
          <dl class="metrics-list">
            <div class="metric-item">
              <dt>Throttled Sends</dt>
              <dd id="abThrottled" class="mono">0</dd>
            </div>
            <div class="metric-item">
              <dt>Total Delay Applied</dt>
              <dd id="abDelay" class="mono">0 ms</dd>
            </div>
            <div class="metric-item">
              <dt>Consecutive Bursts</dt>
              <dd id="abBursts" class="mono">0</dd>
            </div>
            <div class="metric-item">
              <dt>Last Restriction</dt>
              <dd id="abRestrict" class="mono">None</dd>
            </div>
          </dl>
        </div>
      </div>
    </section>

    <section id="events" class="card">
      <h2 class="card-title">
        <span>Recent Socket &amp; Reconnect Events</span>
        <span class="mono" style="font-size:0.75rem; color:var(--text-muted); font-weight:400">Latest 50</span>
      </h2>
      <div class="events-table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Type</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody id="eventsBody">
            <tr><td colspan="3" style="color:var(--text-muted)">Waiting for events...</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </main>

  <script>
    let currentConn = 'idle';
    let userEditedSelectors = false;

    document.getElementById('perfMode').addEventListener('change', () => { userEditedSelectors = true; });
    document.getElementById('antiBanPreset').addEventListener('change', () => { userEditedSelectors = true; });
    document.getElementById('phone').addEventListener('input', () => { showPairingError(''); });
    document.getElementById('customCode').addEventListener('input', () => { showPairingError(''); });

    function showPairingError(msg) {
      const box = document.getElementById('pairingError');
      if (msg) {
        box.textContent = msg;
        box.classList.add('visible');
      } else {
        box.textContent = '';
        box.classList.remove('visible');
      }
    }

    async function refresh() {
      try {
        const r = await fetch('/api/status');
        const d = await r.json();
        currentConn = d.connection;

        const connEl = document.getElementById('conn');
        connEl.textContent = d.connection;
        connEl.className = 'kpi-value state-' + (d.connection || 'idle');

        const btn = document.getElementById('connectBtn');
        btn.textContent = d.connection === 'open' || d.connection === 'connecting' ? 'Disconnect' : 'Connect Socket';

        document.getElementById('ver').textContent = d.waVersion || '-';
        document.getElementById('reconnectStat').textContent = 'Attempts: ' + (d.reconnectAttempt || 0) + '/' + (d.maxReconnectAttempts || 10);
        document.getElementById('user').textContent = d.user ? (d.user.id + (d.user.name ? ' (' + d.user.name + ')' : '')) : 'No active session';
        document.getElementById('perfLabel').textContent = d.performanceMode || 'balanced';
        document.getElementById('lastErrSub').textContent = d.lastError || 'No errors reported';

        const ab = d.antiBan || {};
        const abState = document.getElementById('abState');
        if (!ab.enabled) {
          abState.textContent = 'Disabled';
          abState.className = 'kpi-value state-idle';
        } else if (ab.paused) {
          abState.textContent = 'Paused (Timelock)';
          abState.className = 'kpi-value state-close';
        } else {
          abState.textContent = 'Active';
          abState.className = 'kpi-value state-open';
        }
        document.getElementById('abRate').textContent = ab.maxMessagesPerMinute > 0
          ? ((ab.messagesInLastMinute || 0) + ' / ' + ab.maxMessagesPerMinute + ' msgs per min')
          : ('No per-min limit (' + (ab.messagesInLastMinute || 0) + ' sent/min)');
        document.getElementById('abThrottled').textContent = String(ab.totalThrottled || 0);
        document.getElementById('abDelay').textContent = String(ab.totalDelayedMs || 0) + ' ms';
        document.getElementById('abBursts').textContent = String(ab.consecutiveBursts || 0);
        document.getElementById('abRestrict').textContent = ab.lastRestrictionCode || 'None';

        if (!userEditedSelectors) {
          document.getElementById('perfMode').value = d.performanceMode || 'balanced';
          document.getElementById('antiBanPreset').value = d.antiBanPreset || 'safe';
        }

        const authBox = document.getElementById('authBox');
        const authOut = document.getElementById('authOut');
        const authLabel = document.getElementById('authLabel');
        if (d.qr || d.pairingCode) {
          authBox.style.display = 'block';
          if (d.pairingCode) {
            authLabel.textContent = 'Pairing Code';
            authOut.textContent = d.pairingCode;
          } else {
            authLabel.textContent = 'QR Payload';
            authOut.textContent = d.qr;
          }
        } else {
          authBox.style.display = 'none';
        }

        const tbody = document.getElementById('eventsBody');
        tbody.innerHTML = '';
        if (!d.events || d.events.length === 0) {
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          td.colSpan = 3;
          td.style.color = 'var(--text-muted)';
          td.textContent = 'No events recorded yet.';
          tr.appendChild(td);
          tbody.appendChild(tr);
        } else {
          for (const ev of d.events) {
            const tr = document.createElement('tr');
            const tdTime = document.createElement('td');
            tdTime.className = 'mono';
            tdTime.textContent = (ev.time || '').slice(11, 19);
            const tdType = document.createElement('td');
            tdType.className = 'mono';
            tdType.textContent = ev.type || '';
            const tdDetail = document.createElement('td');
            tdDetail.className = 'detail-cell';
            tdDetail.textContent = ev.detail || '';
            tr.appendChild(tdTime);
            tr.appendChild(tdType);
            tr.appendChild(tdDetail);
            tbody.appendChild(tr);
          }
        }
      } catch (e) {
        // Ignore transient polling errors
      }
    }

    async function post(url, body) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : '{}'
      });
      const data = await res.json().catch(() => ({}));
      setTimeout(refresh, 250);
      return { ok: res.ok, status: res.status, data };
    }

    async function toggleConnection() {
      if (currentConn === 'open' || currentConn === 'connecting') {
        await post('/api/disconnect');
      } else {
        await post('/api/connect');
      }
    }

    async function applyConfig() {
      const performanceMode = document.getElementById('perfMode').value;
      const antiBanPreset = document.getElementById('antiBanPreset').value;
      userEditedSelectors = false;
      await post('/api/config', { performanceMode, antiBanPreset });
    }

    async function requestPairing() {
      const rawPhone = document.getElementById('phone').value.trim();
      const digits = rawPhone.replace(/\\D/g, '');
      const customCode = document.getElementById('customCode').value.trim();

      if (digits.length < 7 || digits.length > 15) {
        showPairingError('Enter a valid phone number with country code (7 to 15 digits, without + or spaces).');
        return;
      }
      if (customCode && customCode.replace(/[^A-Za-z0-9]/g, '').length !== 8) {
        showPairingError('Custom pairing code must be exactly 8 alphanumeric characters.');
        return;
      }

      showPairingError('');
      const result = await post('/api/pairing-code', {
        phoneNumber: digits,
        customCode: customCode || undefined
      });
      if (!result.ok) {
        showPairingError(result.data?.error || 'Could not request pairing code.');
      }
    }

    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

	if (req.method === 'GET' && url.pathname === '/health') {
		syncAntiBanStatus()
		sendJson(res, 200, {
			status: 'ok',
			library: state.library,
			brand: state.brand,
			author: state.author,
			connection: state.connection,
			performanceMode: state.performanceMode,
			antiBan: state.antiBan
		})
		return
	}

	if (req.method === 'GET' && url.pathname === '/api/status') {
		syncAntiBanStatus()
		sendJson(res, 200, state)
		return
	}

	if (req.method === 'POST' && url.pathname === '/api/config') {
		void readJsonBody(req)
			.then(body => {
				const perf = body.performanceMode
				if (perf === 'balanced' || perf === 'high' || perf === 'low-memory') {
					state.performanceMode = perf
				} else if (perf !== undefined) {
					sendJson(res, 400, { error: 'Invalid performanceMode. Use balanced, high, or low-memory.' })
					return
				}

				const preset = body.antiBanPreset
				if (preset === 'safe' || preset === 'balanced' || preset === 'off') {
					state.antiBanPreset = preset
				} else if (preset !== undefined) {
					sendJson(res, 400, { error: 'Invalid antiBanPreset. Use safe, balanced, or off.' })
					return
				}

				if (activeSocket) {
					activeSocket.antiBanLimiter.updateConfig(PRESET_TO_CONFIG[state.antiBanPreset])
				}

				syncAntiBanStatus()
				pushEvent(
					'config',
					`Runtime profile updated: performanceMode=${state.performanceMode}, antiBanPreset=${state.antiBanPreset}`
				)
				sendJson(res, 200, {
					ok: true,
					performanceMode: state.performanceMode,
					antiBanPreset: state.antiBanPreset,
					antiBan: state.antiBan
				})
			})
			.catch(err => {
				const message = err instanceof Error ? err.message : String(err)
				sendJson(res, 400, { error: message })
			})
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
			.then(async body => {
				let phoneNumber: string
				let customCode: string | undefined
				try {
					const rawPhone = typeof body.phoneNumber === 'string' ? body.phoneNumber : ''
					phoneNumber = sanitizePairingPhoneNumber(rawPhone)
					const rawCode = typeof body.customCode === 'string' ? body.customCode : undefined
					customCode = normalizeCustomPairingCode(rawCode)
				} catch (validationErr) {
					const message = validationErr instanceof Error ? validationErr.message : String(validationErr)
					sendJson(res, 400, { error: message })
					return
				}

				if (!activeSocket) {
					await startSocket()
				}
				if (!activeSocket) {
					sendJson(res, 503, { error: state.lastError ?? 'Socket not initialized' })
					return
				}

				const code = await activeSocket.requestPairingCode(phoneNumber, customCode)
				state.pairingCode = code
				pushEvent('pairing', `Pairing code issued: ${code}`)
				sendJson(res, 200, { code })
			})
			.catch(err => {
				const message = err instanceof Error ? err.message : String(err)
				const status = message.toLowerCase().includes('already') ? 400 : 502
				sendJson(res, status, { error: message })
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
	logger.info(`Lakiya MD server listening on http://${HOST}:${PORT}`)
})

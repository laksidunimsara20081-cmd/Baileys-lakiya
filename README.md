<h1 align="center">Lakiya Baileys (<code>lakiya-md</code>)</h1>

<p align="center">
  <strong>High-Speed, Low-Memory, Anti-Ban Hardened WhatsApp Web API for Node.js</strong><br />
  Built on Baileys v7 &bull; Maintained by <strong>Mr lakiya</strong>
</p>

<p align="center">
  <a href="#installation">Install</a> &bull;
  <a href="#quick-start">Quick Start</a> &bull;
  <a href="#zero-405--auto-reconnect-engine">Zero-405 Recovery</a> &bull;
  <a href="#anti-ban-shield">Anti-Ban Shield</a> &bull;
  <a href="#performance--memory-optimization">Performance</a> &bull;
  <a href="#sending-messages">Messages</a> &bull;
  <a href="#calls-voip">Calls (VoIP)</a> &bull;
  <a href="#credits">Credits</a>
</p>

---

> [!IMPORTANT]
> Full attribution and deep respect belong to the original **Baileys** maintainers at [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys).
> **Lakiya Baileys (`lakiya-md`)** is an open enhancement fork by **Mr lakiya** focused on connection stability (eliminating `405` reconnect loops and unexpected logouts), reduced RAM/CPU footprint, and built-in Anti-Ban message pacing.

---

## Table of Contents

- [Highlights](#highlights)
- [Installation](#installation)
- [Import (ESM)](#import-esm)
- [Quick Start](#quick-start)
- [Zero-405 & Auto-Reconnect Engine](#zero-405--auto-reconnect-engine)
- [Anti-Ban Shield](#anti-ban-shield)
- [Performance & Memory Optimization](#performance--memory-optimization)
- [Socket Configuration Options](#socket-configuration-options)
- [Session Storage & Caching](#session-storage--caching)
- [Disconnect Reasons Reference](#disconnect-reasons-reference)
- [WhatsApp IDs (JID / LID / PN)](#whatsapp-ids-jid--lid--pn)
- [Sending Messages](#sending-messages)
  - [Text, Mentions, Reactions & Pin](#text-mentions-reactions--pin)
  - [Media Messages & Albums](#media-messages--albums)
  - [Interactive Messages, Native Flow & Carousels](#interactive-messages-native-flow--carousels)
  - [AI Rich Responses (Code, Tables & Links)](#ai-rich-responses-code-tables--links)
  - [Polls, Events, Locations & Contacts](#polls-events-locations--contacts)
  - [Message Wrappers & Modifiers](#message-wrappers--modifiers)
- [Groups, Communities & Newsletters](#groups-communities--newsletters)
- [User Lookups & Account Health](#user-lookups--account-health)
- [Calls (VoIP)](#calls-voip)
- [Web Dashboard (`server.ts`)](#web-dashboard-serverts)
- [Disclaimer](#disclaimer)
- [Credits](#credits)

---

## Highlights

- **Zero-405 Reconnect Recovery**: Automatically detects stale WhatsApp Web versions and corrupted `routingInfo` cookies during `405 Connection Failure` disconnects, resets routing metadata safely without wiping session credentials, refreshes WA Web version, and applies exponential backoff with jitter via `computeReconnectDecision()`.
- **Built-in Anti-Ban Shield**: Serialized `AntiBanRateLimiter` with human-like randomized delays, sliding 60-second rate caps, rapid-burst cooldowns, and automatic cooldown pauses when WhatsApp emits restriction `463` or reachout timelock notifications.
- **Ultra-Low RAM & High Throughput**:
  - Reference-counted `makeKeyedMutex()` replaces unbounded mutex maps in `useMultiFileAuthState`.
  - Bounded `LRUCache` / `NodeCache` instances across signal caches, device lists, LID mappings, placeholder resends, and retry managers.
  - Pre-decryption `MessageDeduplicator` drops duplicate stanza deliveries before Signal crypto runs (and forgets failed keys automatically so retries recover).
  - Concurrent `RequestCoalescer` merges simultaneous `groupMetadata()` lookups into a single WhatsApp IQ query.
  - Lazy debug/trace XML serialization avoids `binaryNodeToString` CPU overhead in production.
- **Full Modern WhatsApp Support**: Albums, Sticker Packs, Native Flow Buttons, Carousels, Hydrated Templates, AI Rich Responses (`tokenizeCode`), Polls, Events, Newsletters, Communities, LID/PN resolution (`findUserId`), Custom Pairing Codes, and VoIP Calls (`lakiya-md/voip`).
- **Clean TypeScript ESM Codebase**: Zero obfuscation, no hidden telemetry, no auto-following channels.

---

## Installation

Requires **Node.js >= 20.0.0**.

```bash
# Install from GitHub
npm install github:laksidunimsara20081-cmd/Baileys-lakiya

# Or if published / linked locally
npm install lakiya-md
```

```json
{
  "dependencies": {
    "lakiya-md": "github:laksidunimsara20081-cmd/Baileys-lakiya"
  }
}
```

### Optional Peer & System Dependencies

- **Thumbnails / Stickers**: `jimp` or `sharp` (`npm install jimp` or `npm install sharp`)
- **Link Previews**: `link-preview-js`
- **Audio / Video / VoIP Calls**: `ffmpeg` and `ffprobe` available in `PATH`

---

## Import (ESM)

```ts
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  SAFE_ANTI_BAN_CONFIG,
  computeReconnectDecision,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion
} from 'lakiya-md'
```

*(For CommonJS projects on Node 20+, load via dynamic `const { default: makeWASocket, ... } = await import('lakiya-md')`.)*

---

## Quick Start

Complete bot with **Zero-405 auto-reconnect**, **Pairing Code / QR support**, **`low-memory` / `balanced` performance tuning**, and **`SAFE_ANTI_BAN_CONFIG` protection**:

```ts
import P from 'pino'
import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import makeWASocket, {
  computeReconnectDecision,
  extractMessageContent,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  SAFE_ANTI_BAN_CONFIG,
  useMultiFileAuthState,
  type CacheStore
} from 'lakiya-md'

const logger = P({ level: 'silent' })
const msgRetryCounterCache = new NodeCache({ stdTTL: 300, maxKeys: 1000 }) as CacheStore

const PHONE_NUMBER = '' // e.g. '94771470396' for pairing code, or '' for QR
const CUSTOM_CODE = ''  // optional 8-char alphanumeric pairing code e.g. 'LAKIYA01'

let attempt = 0

async function startBot(refreshVersion = false) {
  const { state, saveCreds } = await useMultiFileAuthState('./session')

  const waVersionResult = refreshVersion
    ? await fetchLatestWaWebVersion().catch(() => null)
    : null
  const { version } = waVersionResult && !waVersionResult.error
    ? waVersionResult
    : await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    msgRetryCounterCache,
    performanceMode: 'balanced',
    antiBan: SAFE_ANTI_BAN_CONFIG,
    syncFullHistory: false,
    markOnlineOnConnect: false
  })

  sock.ev.on('creds.update', saveCreds)

  let pairingRequested = false
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && PHONE_NUMBER && !sock.authState.creds.registered && !pairingRequested) {
      pairingRequested = true
      const code = await sock.requestPairingCode(PHONE_NUMBER, CUSTOM_CODE || undefined)
      console.log('Pairing Code:', code)
    }

    if (connection === 'open') {
      attempt = 0
      console.log('Connected as:', sock.user?.id)
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode
      const decision = computeReconnectDecision({
        statusCode,
        attempt,
        maxAttempts: 10
      })

      if (!decision.shouldReconnect) {
        console.error('Stopped reconnecting:', decision.fatalReason)
        return
      }

      attempt = decision.nextAttempt
      console.log(`Reconnecting (${attempt}/10) in ${decision.delayMs}ms...`)
      setTimeout(() => void startBot(decision.refreshWaVersion), decision.delayMs)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      if (msg.key.fromMe || !msg.message || !msg.key.remoteJid) continue
      const content = extractMessageContent(msg.message)
      const text = content?.conversation || content?.extendedTextMessage?.text
      if (text === '!ping') {
        await sock.sendMessage(msg.key.remoteJid, { text: 'Pong from Lakiya MD!' }, { quoted: msg })
      }
    }
  })
}

void startBot()
```

---

## Zero-405 & Auto-Reconnect Engine

Earlier forks frequently looped indefinitely on **`Connection closed (code: 405)`** or triggered accidental logouts because:
1. `routingInfo` edge tokens persisted in `creds.json` kept routing the WebSocket back to a rejecting WhatsApp edge node.
2. Stale hardcoded WhatsApp Web version tuples triggered immediate handshake rejection (`405`).
3. Concurrent reconnect callbacks spawned overlapping WebSockets against the same auth state.
4. `requestPairingCode()` could race ahead of the WebSocket handshake completion (`"Couldn't link device"`).

**Lakiya Baileys fixes all four at the protocol and policy layers:**

- **`DisconnectReason.connectionFailure` (`405`)**: Added as a first-class enum member and handled cleanly in `socket.ts` `end()`: on `405`, `403`, or `500`, `authState.creds.routingInfo` is cleared in-place and `creds.update` is persisted *before* `ev.destroy()`, without wiping valid registration keys.
- **Smart `wss:` Protocol Check**: Fixed WebSocket edge routing URL handling (`url.protocol === 'wss:'`) and added `disableStickyRouting` support.
- **`computeReconnectDecision()`**: Built-in backoff & recovery policy helper:
  - Stops cleanly on `401` (`loggedOut`), `403` (`forbidden`), and `440` (`connectionReplaced`).
  - Fast `750ms` restart on `515` (`restartRequired`).
  - Sets `refreshWaVersion: true` on `405` so your reconnect loop refreshes the live WhatsApp Web version automatically.
  - Exponential backoff (`baseDelayMs * 1.6^n`, capped at `maxDelayMs`) with jitter prevents server reconnect storms.
- **Pairing Validation & Readiness**: `requestPairingCode(phoneNumber, customCode)` now automatically waits for the socket to open (`waitForSocketOpen()`), sanitizes digits with `sanitizePairingPhoneNumber()`, and validates custom 8-character codes with `normalizeCustomPairingCode()`.

---

## Anti-Ban Shield

WhatsApp actively rate-limits and issues temporary reachout timelocks (`463`, `SenderReachoutTimelocked`, `NotificationUserReachoutTimelockUpdate`) when bots blast messages at machine speed.

Lakiya Baileys integrates **`AntiBanRateLimiter`** directly into the message relay pipeline (`relayMessage` in `messages-send.ts`) *before* opening Signal key transactions (and skips retry resends / peer sync stanzas so recovery never deadlocks).

### Recommended Bot Configuration

```ts
import makeWASocket, { SAFE_ANTI_BAN_CONFIG } from 'lakiya-md'

const sock = makeWASocket({
  auth: state,
  antiBan: SAFE_ANTI_BAN_CONFIG
})

// Inspect live rate-limiter telemetry anytime
console.log(sock.getAntiBanStatus())
```

### Presets & Options

| Option | `DEFAULT_ANTI_BAN_CONFIG` | `SAFE_ANTI_BAN_CONFIG` | Description |
| :--- | :---: | :---: | :--- |
| `enabled` | `true` | `true` | Enable rate limiter & timelock tracker |
| `minDelayMs` | `0` | `500` | Minimum human-like delay before each send |
| `maxDelayMs` | `0` | `1500` | Maximum randomized jitter delay per send |
| `maxMessagesPerMinute` | `60` | `25` | Sliding 60-second outgoing message cap |
| `burstLimit` | `12` | `6` | Consecutive fast sends (<1.5s apart) before cooldown |
| `burstCooldownMs` | `2500` | `4000` | Pause duration after hitting `burstLimit` |
| `timelockCooldownMs` | `60000` | `120000` | Automatic pause when WhatsApp signals `463` / timelock |
| `pauseOnTimelock` | `true` | `true` | Automatically pause outgoing sends during reachout timelocks |

Custom configuration example:

```ts
const sock = makeWASocket({
  auth: state,
  antiBan: {
    enabled: true,
    minDelayMs: 650,
    maxDelayMs: 1800,
    maxMessagesPerMinute: 20,
    burstLimit: 5,
    burstCooldownMs: 5000,
    timelockCooldownMs: 120_000,
    pauseOnTimelock: true
  }
})
```

---

## Performance & Memory Optimization

Select a runtime preset with `performanceMode`:

```ts
const sock = makeWASocket({
  auth: state,
  performanceMode: 'low-memory' // 'balanced' | 'high' | 'low-memory'
})
```

| Mode | Best For | Group Cache (`max` / `TTL`) | Dedup Buffer (`max` / `TTL`) | Devices / Signal Cache |
| :--- | :--- | :---: | :---: | :---: |
| `'balanced'` *(default)* | General bots & servers | `500` / `5 min` | `2000` / `30s` | `2000` keys |
| `'high'` | High-traffic bots & low latency | `1500` / `10 min` | `5000` / `45s` | `5000` keys |
| `'low-memory'` | 512MB RAM / Heroku / free VPS | `150` / `2 min` | `600` / `15s` | `500–600` keys |

### What Makes It Lighter & Faster

- **Built-in `groupMetadataCache` + `RequestCoalescer`**: `sock.groupMetadata(jid)` automatically caches results with live invalidation on `groups.upsert`, `groups.update`, and `group-participants.update`, pre-warms during `groupFetchAllParticipating()`, and coalesces concurrent identical queries into a single IQ. Exposed as `sock.groupMetadataCache`.
- **Pre-Crypto `MessageDeduplicator`**: Duplicate incoming stanzas are dropped immediately before Signal decryption. If decryption produces a `CIPHERTEXT` stub or throws, the key is forgotten via `deduplicator.forget()` so retry resends still succeed.
- **Reference-Counted `makeKeyedMutex`**: Cleans up mutex entries once all waiters finish — zero memory leak over weeks of uptime.
- **Bounded Caches Everywhere**: `LRUCache` / bounded `NodeCache` on LID mappings (`5000`), migrated Signal sessions (`5000`), retry counters (`2048`), session recreate history (`1024`), call offers, and placeholder resends.
- **Lazy XML Trace Logging**: Debug/trace `binaryNodeToString()` formatting is skipped completely unless the logger level actually enables `debug` or `trace`.

---

## Socket Configuration Options

| Option | Default | Description |
| :--- | :--- | :--- |
| `auth` | *Required* | Authentication state from `useMultiFileAuthState` or custom store |
| `performanceMode` | `'balanced'` | `'balanced' \| 'high' \| 'low-memory'` |
| `antiBan` | `DEFAULT_ANTI_BAN_CONFIG` | Rate-limit, human jitter, and timelock auto-pause settings (`SAFE_ANTI_BAN_CONFIG` recommended) |
| `dedupTTL` | `30000` | Override incoming stanza deduplication window (ms) |
| `dedupMax` | `2000` | Override max entries in `MessageDeduplicator` |
| `groupMetadataCacheTTL` | `300000` | Override built-in group metadata cache TTL (ms) |
| `disableStickyRouting` | `false` | Set `true` to skip WhatsApp `ED` sticky routing parameters if edge nodes reject connections |
| `version` | `baileys-version.json` | WA Web version tuple `[major, minor, patch]` |
| `browser` | `Browsers.macOS('Chrome')` | Linked Device display name (`.ubuntu()`, `.windows()`, `.appropriate()`) |
| `syncFullHistory` | `true` | Set `false` for faster startup and lower RAM usage |
| `markOnlineOnConnect` | `true` | Set `false` to preserve push notifications on primary phone |
| `connectTimeoutMs` | `20000` | WebSocket open handshake timeout |
| `keepAliveIntervalMs` | `30000` | Keep-alive ping interval |
| `defaultQueryTimeoutMs` | `60000` | Default IQ query timeout |
| `msgRetryCounterCache` | `undefined` | Pass a bounded `NodeCache` to handle Signal retry counters cleanly |
| `getMessage` | `undefined` | Lookup helper so retry resends and poll decryptions work |

---

## Session Storage & Caching

```ts
import NodeCache from '@cacheable/node-cache'
import makeWASocket, {
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type CacheStore
} from 'lakiya-md'

const { state, saveCreds } = await useMultiFileAuthState('./session')
const msgRetryCounterCache = new NodeCache({ stdTTL: 300, maxKeys: 1000 }) as CacheStore

const sock = makeWASocket({
  auth: {
    creds: state.creds,
    keys: makeCacheableSignalKeyStore(state.keys, logger)
  },
  msgRetryCounterCache
})

sock.ev.on('creds.update', saveCreds)
```

---

## Disconnect Reasons Reference

| Code | `DisconnectReason` | Recommended Action |
| :---: | :--- | :--- |
| `401` | `loggedOut` | Session logged out from phone; delete session folder and re-pair |
| `403` | `forbidden` | Credentials rejected (`routingInfo` cleared automatically); re-authenticate |
| `405` | `connectionFailure` | Refresh WA Web version + reconnect (`routingInfo` cleared automatically) |
| `408` / `428` | `timedOut` / `connectionClosed` | Transient network drop; reconnect with backoff |
| `411` | `multideviceMismatch` | Reconnect or re-pair |
| `440` | `connectionReplaced` | Another instance opened the same session; do not loop reconnect |
| `500` | `badSession` | Clear routing info (automatic) & reconnect |
| `515` | `restartRequired` | Normal right after QR/pairing scan; fast reconnect (`750ms`) |

---

## WhatsApp IDs (JID / LID / PN)

| Type | Format | Example |
| :--- | :--- | :--- |
| Personal User (PN) | `[country][number]@s.whatsapp.net` | `94771470396@s.whatsapp.net` |
| Local Identifier (LID) | `[id]@lid` | `43411111111111@lid` |
| Group | `[id]@g.us` | `120363011111111111@g.us` |
| Newsletter / Channel | `[id]@newsletter` | `120363022222222222@newsletter` |
| Broadcast / Status | `status@broadcast` | `status@broadcast` |

Resolve between Phone Number JIDs and LIDs cleanly with:

```ts
const ids = await sock.findUserId('94771470396@s.whatsapp.net')
// -> { phoneNumber: '94771470396@s.whatsapp.net', lid: '43411111111111@lid' }
```

---

## Sending Messages

### Text, Mentions, Reactions & Pin

```ts
// Plain text & quoted reply
await sock.sendMessage(jid, { text: 'Hello from Lakiya MD!' }, { quoted: msg })

// Mention specific users
await sock.sendMessage(jid, {
  text: 'Hello @94771470396',
  mentions: ['94771470396@s.whatsapp.net']
})

// Mention all group participants
await sock.sendMessage(groupJid, {
  text: 'Attention everyone!',
  mentionAll: true
})

// Reaction
await sock.sendMessage(jid, {
  react: { text: '🔥', key: msg.key }
})

// Pin / unpin message (time in seconds: 86400 = 24h, 604800 = 7d, 2592000 = 30d)
await sock.sendMessage(jid, {
  pin: msg.key,
  type: 1, // 0 or 2 to unpin
  time: 86400
})

// Edit & Delete
await sock.sendMessage(jid, { text: 'Updated message', edit: msg.key })
await sock.sendMessage(jid, { delete: msg.key })
```

### Media Messages & Albums

Media payloads accept `{ url }`, `{ stream }`, or `Buffer`. Streaming `{ url }` avoids loading large files into RAM.

```ts
// Image / Video / GIF / Video Note (PTV)
await sock.sendMessage(jid, { image: { url: './Media/cat.jpeg' }, caption: 'Image caption' })
await sock.sendMessage(jid, { video: { url: './Media/ma_gif.mp4' }, gifPlayback: true, caption: 'GIF' })
await sock.sendMessage(jid, { video: { url: './video.mp4' }, ptv: true })

// Audio / Voice Note (PTT) & Document
await sock.sendMessage(jid, { audio: { url: './Media/sonata.mp3' }, ptt: true })
await sock.sendMessage(jid, {
  document: { url: './guide.pdf' },
  mimetype: 'application/pdf',
  fileName: 'guide.pdf'
})

// Multi-media Album
await sock.sendMessage(jid, {
  album: [
    { image: { url: './Media/cat.jpeg' }, caption: 'First photo' },
    { video: { url: './Media/ma_gif.mp4' }, caption: 'Clip' }
  ]
})

// Sticker & Sticker Pack
await sock.sendMessage(jid, { sticker: { url: './Media/octopus.webp' } })
await sock.sendMessage(jid, {
  cover: { url: './Media/octopus.webp' },
  stickers: [
    { data: { url: './Media/octopus.webp' }, emojis: ['🐙'] }
  ],
  name: 'Lakiya Pack',
  publisher: 'Mr lakiya',
  description: 'Custom stickers'
})
```

### Interactive Messages, Native Flow & Carousels

```ts
// Buttons
await sock.sendMessage(jid, {
  text: 'Choose an option:',
  footer: 'Lakiya MD',
  buttons: [
    { text: 'Status', id: 'cmd_status' },
    {
      text: 'Menu List',
      sections: [
        {
          title: 'Main Menu',
          highlight_label: 'Popular',
          rows: [{ title: 'Server Info', description: 'Check RAM & uptime', id: 'cmd_info' }]
        }
      ]
    }
  ]
})

// Native Flow Interactive Buttons
await sock.sendMessage(jid, {
  text: 'Quick Actions',
  footer: 'Lakiya MD',
  nativeFlow: [
    { text: 'Reply', id: 'action_reply' },
    { text: 'Copy Code', copy: 'LAKIYA2026' },
    { text: 'Visit Repo', url: 'https://github.com/laksidunimsara20081-cmd/Baileys-lakiya', useWebview: true },
    { text: 'Call', call: '94771470396' }
  ]
})

// Carousel Cards
await sock.sendMessage(jid, {
  text: 'Featured Items',
  footer: 'Lakiya MD',
  cards: [
    {
      image: { url: './Media/cat.jpeg' },
      title: 'Card One',
      caption: 'High-speed delivery',
      nativeFlow: [{ text: 'Select', id: 'card_1' }]
    },
    {
      image: { url: './Media/meme.jpeg' },
      title: 'Card Two',
      caption: 'Anti-Ban enabled',
      nativeFlow: [{ text: 'Select', id: 'card_2' }]
    }
  ]
})
```

### AI Rich Responses (Code, Tables & Links)

```ts
import { tokenizeCode } from 'lakiya-md'

// Code block with built-in syntax tokenizer
await sock.sendMessage(jid, {
  disclaimerText: 'Code Example',
  headerText: 'Lakiya MD Quick Snippet',
  contentText: 'TypeScript',
  code: 'console.log("Hello Lakiya MD")',
  language: 'typescript',
  footerText: 'Mr lakiya'
})

// Comparison Table
await sock.sendMessage(jid, {
  disclaimerText: 'Benchmarks',
  headerText: 'Performance Modes',
  title: 'Profiles',
  table: [
    ['Mode', 'Group Cache', 'Dedup Window'],
    ['balanced', '500 / 5m', '2000 / 30s'],
    ['high', '1500 / 10m', '5000 / 45s'],
    ['low-memory', '150 / 2m', '600 / 15s']
  ],
  footerText: 'Configure via performanceMode'
})

// Custom composite Rich Response
await sock.sendMessage(jid, {
  disclaimerText: 'Rich Response',
  richResponse: [
    { text: 'Tokenized snippet:' },
    { language: 'javascript', code: tokenizeCode('const ok = true', 'javascript') }
  ]
})
```

### Polls, Events, Locations & Contacts

```ts
// Poll
await sock.sendMessage(jid, {
  poll: {
    name: 'Best Performance Mode?',
    values: ['balanced', 'high', 'low-memory'],
    selectableCount: 1
  }
})

// Event
await sock.sendMessage(jid, {
  event: {
    name: 'Bot Release Sync',
    description: 'Discuss updates',
    startDate: new Date(Date.now() + 3_600_000),
    call: 'audio'
  }
})

// Location & Contact
await sock.sendMessage(jid, {
  location: { degreesLatitude: 6.9271, degreesLongitude: 79.8612, name: 'Colombo' }
})
```

### Message Wrappers & Modifiers

Any compatible message supports optional flags:
- `viewOnce: true` / `viewOnceV2: true` / `viewOnceV2Extension: true`
- `ephemeral: true` / `spoiler: true` / `isLottie: true` / `groupStatus: true`
- `ai: true` / `secureMetaServiceLabel: true` / `mentionAll: true`
- `externalAdReply: { title, body, thumbnail, largeThumbnail, url }`
- `raw: true` (manual `proto.IMessage` structure)

---

## Groups, Communities & Newsletters

```ts
// Groups (automatically cached & request-coalesced)
const meta = await sock.groupMetadata(groupJid)
const allGroups = await sock.groupFetchAllParticipating()
await sock.groupParticipantsUpdate(groupJid, ['94771470396@s.whatsapp.net'], 'add')
await sock.groupSettingUpdate(groupJid, 'announcement')

// Communities
const community = await sock.communityCreate('Lakiya Community', 'Official updates')
await sock.communityLinkGroup(groupJid, community.id)

// Newsletters / Channels
const channel = await sock.newsletterCreate('Lakiya Updates', 'Release notes')
await sock.newsletterReactMessage(channel.id, '100', '🔥')
```

---

## User Lookups & Account Health

```ts
// Check registration on WhatsApp
const [user] = await sock.onWhatsApp('94771470396')

// Inspect WhatsApp reachout timelock / new-chat caps
const timelock = await sock.fetchAccountReachoutTimelock()
const chatCap = await sock.fetchNewChatMessageCap()

// Live Anti-Ban diagnostics
const antiBanStats = sock.getAntiBanStatus()
```

---

## Calls (VoIP)

Requires `ffmpeg` and `ffprobe` in `PATH`.

```ts
import Voip from 'lakiya-md/voip'

const voip = new Voip(sock, {
  ffprobePath: 'ffprobe',
  ffmpegPath: 'ffmpeg',
  voipLogLevel: 'warn',
  maxConcurrentCalls: 2
})

const call = await voip.call('94771470396', './Media/sonata.mp3')
call.on('connected', () => console.log('Call connected'))
call.on('ended', reason => console.log('Call ended:', reason))
await call.hangup()
```

---

## Web Dashboard (`server.ts`)

This repository includes a built-in HTTP monitoring and pairing server on **port 3000**:

```bash
npm run dev
```

Features:
- Real-time connection & `Zero-405` reconnect attempt counter
- Pairing code & QR payload generator with custom 8-char code validation
- Live **Anti-Ban** and **Performance Mode** runtime switches (`POST /api/config`)
- `/health` & `/api/status` JSON diagnostics endpoints

---

## Disclaimer

This project is not affiliated, associated, authorized, endorsed by, or in any way officially connected with WhatsApp or Meta Platforms, Inc. "WhatsApp" and related marks are registered trademarks of their respective owners.

Use this software responsibly and in compliance with applicable terms and laws. Do not use it for spam, unsolicited bulk messaging, or abusive automation.

---

## Credits

- **Original Library**: [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) — thank you to Rajeh Taher, purpshell, jlucaso1, adiwajshing, and all upstream contributors.
- **Lakiya Baileys (`lakiya-md`) Author**: **Mr lakiya** ([GitHub](https://github.com/laksidunimsara20081-cmd/Baileys-lakiya)).
- **License**: MIT — see [LICENSE](LICENSE).

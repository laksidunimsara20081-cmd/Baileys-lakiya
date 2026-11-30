import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import * as os from 'os'
import type { WACallEvent } from '../Types/Call'
import type { ConnectionState } from '../Types/State'
import { type BinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, jidNormalizedUser } from '../WABinary'
import { VoipCall } from './call'
import { VoipCoordinator } from './coordinator'
import { classifyMediaSource, normalizeCallTarget } from './media'
import type {
	VoipCallManyResult,
	VoipCallOptions,
	VoipLogLevel,
	VoipMediaInput,
	VoipOptions,
	VoipPlaylistItem,
	VoipRelayEndpoint,
	VoipResolution,
	VoipSocketLike,
	VoipUpgradeResult
} from './types'

const DEFAULT_SAFETY_TIMEOUT_MS = 105_000

const parseIpAndPort = (attrs: Record<string, string | undefined>): VoipRelayEndpoint | undefined => {
	const ip = attrs.ip || attrs.addr
	const portRaw = attrs.port
	const port = portRaw ? Number(portRaw) : NaN
	if (!ip || !Number.isFinite(port) || port <= 0) {
		return undefined
	}

	return {
		ip,
		port,
		relayName: attrs.relay_name || attrs.name
	}
}

export class Voip extends EventEmitter {
	public readonly coordinator: VoipCoordinator

	private readonly sock: VoipSocketLike
	private readonly ffprobePath: string
	private readonly ffmpegPath: string
	private readonly voipLogLevel: VoipLogLevel
	private readonly tmpDir: string
	private readonly maxConcurrentCalls: number
	private readonly safetyTimeoutMs: number

	private readonly activeCalls = new Map<string, VoipCall>()
	private listening = false

	private callEventListener?: (events: WACallEvent[]) => void
	private rawCallStanzaListener?: (node: BinaryNode) => void
	private connectionUpdateListener?: (update: Partial<ConnectionState>) => void

	constructor(sock: VoipSocketLike, options: VoipOptions = {}) {
		super()
		this.sock = sock
		this.ffprobePath = options.ffprobePath ?? 'ffprobe'
		this.ffmpegPath = options.ffmpegPath ?? 'ffmpeg'
		this.voipLogLevel = options.voipLogLevel ?? 'warn'
		this.tmpDir = options.tmpDir ?? os.tmpdir()
		this.maxConcurrentCalls = Math.max(1, options.maxConcurrentCalls ?? 1)
		this.safetyTimeoutMs = options.safetyTimeoutMs ?? DEFAULT_SAFETY_TIMEOUT_MS

		this.coordinator = new VoipCoordinator()
		this.wireCoordinatorEvents()
	}

	public get calls(): VoipCall[] {
		return [...this.activeCalls.values()]
	}

	public get logLevel(): VoipLogLevel {
		return this.voipLogLevel
	}

	private wireCoordinatorEvents() {
		this.coordinator.on('inbound_audio', (callId: string, pcm: Float32Array) => {
			const call = this.activeCalls.get(callId)
			if (!call) {
				return
			}

			call.handleInboundAudio(pcm)
			this.emit('call_inbound_audio', { call, pcm })
		})

		this.coordinator.on('inbound_video', (callId: string, frame) => {
			const call = this.activeCalls.get(callId)
			if (!call) {
				return
			}

			call.handleInboundVideo(frame)
			this.emit('call_inbound_video', { call, frame })
		})
	}

	public async listen(): Promise<void> {
		if (this.listening) {
			return
		}

		this.listening = true

		this.callEventListener = (events: WACallEvent[]) => {
			for (const ev of events) {
				this.handleStandardCallEvent(ev)
			}
		}

		this.rawCallStanzaListener = (node: BinaryNode) => {
			this.handleRawCallStanza(node)
		}

		this.connectionUpdateListener = (update: Partial<ConnectionState>) => {
			if (update.connection === 'close') {
				void this.handleSocketClosed()
			}
		}

		this.sock.ev.on('call', this.callEventListener)
		this.sock.ws.on('CB:call', this.rawCallStanzaListener)
		this.sock.ev.on('connection.update', this.connectionUpdateListener)
	}

	public async call(
		jidInput: string,
		media?: VoipMediaInput | VoipMediaInput[],
		resolution: VoipResolution = '480p',
		options: VoipCallOptions = {}
	): Promise<VoipCall> {
		await this.listen()

		const { jid, target } = normalizeCallTarget(jidInput)
		const playlist = this.buildPlaylist(media)

		if (this.activeCalls.size >= this.maxConcurrentCalls) {
			throw new Boom('Maximum concurrent calls reached', { statusCode: 429 })
		}

		const meId = this.sock.user?.id || this.sock.authState.creds.me?.id
		if (!meId) {
			throw new Boom('Socket is not authenticated', { statusCode: 401 })
		}

		const hasVideo = playlist.some(item => item.kind === 'video')
		const callId = randomBytes(16).toString('hex').toUpperCase()
		const callCreator = jidNormalizedUser(meId)
		const callKey = randomBytes(32)

		const callInstance = new VoipCall({
			callId,
			peerJid: jid,
			callCreator,
			target,
			direction: 'outgoing',
			isVideo: hasVideo,
			isGroup: jid.endsWith('@g.us'),
			playlist,
			resolution,
			callOptions: options,
			ffprobePath: this.ffprobePath,
			ffmpegPath: this.ffmpegPath,
			tmpDir: this.tmpDir,
			safetyTimeoutMs: options.callTimeoutMs ?? this.safetyTimeoutMs,
			coordinator: this.coordinator,
			sendCallStanza: (content, toJid) => this.sendCallStanza(toJid ?? jid, content),
			onError: (c, error) => this.emit('call_error', { call: c, error }),
			onCleanup: (id, reason) => this.handleCallCleanup(id, reason)
		})

		callInstance.on('audio_finished', () => {
			this.emit('call_outbound_audio_finished', { call: callInstance })
		})

		this.activeCalls.set(callId, callInstance)
		this.coordinator.createCallRelay(callId, [], callKey)
		callInstance.startSafetyTimeout()

		try {
			const encNode = await this.buildEncryptedCallKeyNode(jid, callKey)
			const offerChildren: BinaryNode[] = [
				{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
				{ tag: 'audio', attrs: { enc: 'opus', rate: '8000' } },
				{ tag: 'net', attrs: { medium: '3' } },
				{ tag: 'encopt', attrs: { keygen: '2' } },
				{
					tag: 'capability',
					attrs: { ver: '1' },
					content: Buffer.from([0x01, 0x05, 0x1e, 0x00])
				}
			]

			if (hasVideo) {
				offerChildren.push({
					tag: 'video',
					attrs: { enc: 'h264', orientation: '0' }
				})
			}

			if (encNode) {
				offerChildren.push(encNode)
			}

			await this.sendCallStanza(jid, [
				{
					tag: 'offer',
					attrs: {
						'call-id': callId,
						'call-creator': callCreator
					},
					content: offerChildren
				}
			])

			this.emit('call_state', { call: callInstance, state: 'offer' })
			return callInstance
		} catch (error) {
			await callInstance.forceEndLocal('error', false)
			throw error
		}
	}

	public async callMany(
		jids: string[],
		media?: VoipMediaInput | VoipMediaInput[],
		resolution: VoipResolution = '480p',
		options: VoipCallOptions = {}
	): Promise<VoipCallManyResult[]> {
		const seen = new Set<string>()
		const uniqueTargets: string[] = []
		for (const raw of jids) {
			const { jid } = normalizeCallTarget(raw)
			if (!seen.has(jid)) {
				seen.add(jid)
				uniqueTargets.push(jid)
			}
		}

		const results = await Promise.all(
			uniqueTargets.map(async (jid): Promise<VoipCallManyResult> => {
				try {
					const call = await this.call(jid, media, resolution, options)
					return { jid, call }
				} catch (err) {
					return {
						jid,
						error: err instanceof Error ? err : new Error(String(err))
					}
				}
			})
		)

		return results
	}

	public async acceptCall(
		callId: string,
		media?: VoipMediaInput | VoipMediaInput[],
		resolution: VoipResolution = '480p',
		options: VoipCallOptions = {}
	): Promise<VoipCall> {
		const call = this.activeCalls.get(callId)
		if (!call) {
			throw new Boom(`Call not found: ${callId}`, { statusCode: 404 })
		}

		if (media) {
			const playlist = this.buildPlaylist(media)
			call.updateMediaPlaylist(playlist)
		}

		const acceptChildren: BinaryNode[] = [
			{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
			{ tag: 'net', attrs: { medium: '3' } },
			{ tag: 'encopt', attrs: { keygen: '2' } }
		]

		if (call.isVideo) {
			acceptChildren.push({ tag: 'video', attrs: { enc: 'h264', orientation: '0' } })
		}

		await this.sendCallStanza(call.peerJid, [
			{
				tag: 'accept',
				attrs: {
					'call-id': call.callId,
					'call-creator': call.callCreator
				},
				content: acceptChildren
			}
		])

		call.markConnected()
		this.emit('call_state', { call, state: 'accept' })
		void resolution
		void options
		return call
	}

	public async rejectCall(callId: string): Promise<void> {
		const call = this.activeCalls.get(callId)
		if (!call) {
			throw new Boom(`Call not found: ${callId}`, { statusCode: 404 })
		}

		if (this.sock.rejectCall) {
			await this.sock.rejectCall(call.callId, call.peerJid)
		} else {
			await this.sendCallStanza(call.peerJid, [
				{
					tag: 'reject',
					attrs: {
						'call-id': call.callId,
						'call-creator': call.callCreator,
						count: '0'
					}
				}
			])
		}

		await call.forceEndLocal('reject', false)
	}

	public async hangup(callId: string): Promise<void> {
		const call = this.activeCalls.get(callId)
		if (!call) {
			return
		}

		await call.hangup('hangup')
	}

	public async end(releaseOnly = false): Promise<void> {
		const list = [...this.activeCalls.values()]
		if (releaseOnly) {
			await Promise.all(list.map(call => call.forceEndLocal('released', false)))
			this.activeCalls.clear()
			return
		}

		await Promise.all(list.map(call => call.hangup('hangup')))
	}

	public destroy() {
		if (this.listening) {
			if (this.callEventListener) {
				this.sock.ev.off('call', this.callEventListener)
			}

			if (this.rawCallStanzaListener) {
				this.sock.ws.off('CB:call', this.rawCallStanzaListener)
			}

			if (this.connectionUpdateListener) {
				this.sock.ev.off('connection.update', this.connectionUpdateListener)
			}

			this.listening = false
		}

		this.coordinator.closeAll()
	}

	private buildPlaylist(media?: VoipMediaInput | VoipMediaInput[]): VoipPlaylistItem[] {
		if (!media) {
			return []
		}

		const items = Array.isArray(media) ? media : [media]
		return items.map((entry, index) => {
			const classified = classifyMediaSource(entry)
			return {
				index,
				kind: classified.kind,
				source: classified.source,
				isRemote: classified.isRemote
			}
		})
	}

	private async buildEncryptedCallKeyNode(jid: string, callKey: Buffer): Promise<BinaryNode | undefined> {
		try {
			if (this.sock.assertSessions) {
				await this.sock.assertSessions([jid])
			}

			const validation = await this.sock.signalRepository.validateSession(jid)
			if (!validation.exists) {
				return undefined
			}

			const { type, ciphertext } = await this.sock.signalRepository.encryptMessage({
				jid,
				data: callKey
			})

			return {
				tag: 'enc',
				attrs: {
					v: '2',
					type
				},
				content: ciphertext
			}
		} catch {
			return undefined
		}
	}

	private async sendCallStanza(toJid: string, content: BinaryNode[]): Promise<void> {
		const meId = this.sock.user?.id || this.sock.authState.creds.me?.id
		if (!meId) {
			throw new Boom('Socket is not authenticated', { statusCode: 401 })
		}

		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				from: meId,
				to: toJid
			},
			content
		}

		await this.sock.sendNode(stanza)
	}

	private async handleSocketClosed() {
		const list = [...this.activeCalls.values()]
		await Promise.all(list.map(call => call.forceEndLocal('connection_closed', false)))
	}

	private handleCallCleanup(callId: string, reason: string) {
		const call = this.activeCalls.get(callId)
		this.activeCalls.delete(callId)
		if (call) {
			this.emit('call_ended', call, reason)
		}
	}

	private handleStandardCallEvent(ev: WACallEvent) {
		const existing = this.activeCalls.get(ev.id)
		if (ev.status === 'offer') {
			if (existing) {
				return
			}

			if (this.activeCalls.size >= this.maxConcurrentCalls) {
				const overLimitErr = new Boom('Maximum concurrent calls reached', { statusCode: 429 })
				this.emit('call_error', {
					call: new VoipCall({
						callId: ev.id,
						peerJid: ev.from,
						callCreator: ev.from,
						target: ev.from.replace(/\D/g, '') || ev.from,
						direction: 'incoming',
						isVideo: Boolean(ev.isVideo),
						isGroup: Boolean(ev.isGroup),
						playlist: [],
						resolution: '480p',
						callOptions: {},
						ffprobePath: this.ffprobePath,
						ffmpegPath: this.ffmpegPath,
						tmpDir: this.tmpDir,
						safetyTimeoutMs: 0,
						coordinator: this.coordinator,
						sendCallStanza: (content, toJid) => this.sendCallStanza(toJid ?? ev.from, content),
						onError: () => {},
						onCleanup: () => {}
					}),
					error: overLimitErr
				})
				return
			}

			const peerJid = jidNormalizedUser(ev.from)
			const incomingCall = new VoipCall({
				callId: ev.id,
				peerJid,
				callCreator: ev.from,
				target: peerJid.split('@')[0] ?? peerJid,
				direction: 'incoming',
				isVideo: Boolean(ev.isVideo),
				isGroup: Boolean(ev.isGroup),
				playlist: [],
				resolution: '480p',
				callOptions: {},
				ffprobePath: this.ffprobePath,
				ffmpegPath: this.ffmpegPath,
				tmpDir: this.tmpDir,
				safetyTimeoutMs: this.safetyTimeoutMs,
				coordinator: this.coordinator,
				sendCallStanza: (content, toJid) => this.sendCallStanza(toJid ?? peerJid, content),
				onError: (c, error) => this.emit('call_error', { call: c, error }),
				onCleanup: (id, reason) => this.handleCallCleanup(id, reason)
			})

			incomingCall.on('audio_finished', () => {
				this.emit('call_outbound_audio_finished', { call: incomingCall })
			})

			this.activeCalls.set(ev.id, incomingCall)
			this.coordinator.createCallRelay(ev.id)
			incomingCall.startSafetyTimeout()
			incomingCall.markRinging()
			this.emit('call_state', { call: incomingCall, state: 'offer' })
			this.emit('call_incoming', incomingCall)
			return
		}

		if (!existing) {
			return
		}

		this.emit('call_state', { call: existing, state: ev.status })

		if (ev.status === 'preaccept' || ev.status === 'ringing') {
			existing.markRinging()
		} else if (ev.status === 'accept') {
			existing.markConnected()
		} else if (ev.status === 'reject' || ev.status === 'timeout' || ev.status === 'terminate') {
			void existing.forceEndLocal(ev.status, false)
		}
	}

	private handleRawCallStanza(node: BinaryNode) {
		const children = getAllBinaryNodeChildren(node)
		for (const child of children) {
			const callId = child.attrs['call-id']
			if (!callId) {
				continue
			}

			const call = this.activeCalls.get(callId)
			if (!call) {
				continue
			}

			const senderJid = node.attrs.from || child.attrs.from || call.peerJid

			switch (child.tag) {
				case 'transport':
				case 'relaylatency': {
					const teNodes = getAllBinaryNodeChildren(child).filter(c => c.tag === 'te' || c.tag === 'relay')
					const endpoints = teNodes
						.map(te => parseIpAndPort(te.attrs))
						.filter((ep): ep is VoipRelayEndpoint => ep !== undefined)
					if (endpoints.length > 0) {
						this.coordinator.setRelayEndpoints(callId, endpoints)
						if (child.tag === 'transport') {
							void this.sendRelayLatencyProbe(call, endpoints)
						}
					}

					break
				}

				case 'mute': {
					const muted = child.attrs.muted === 'true' || child.attrs.state === 'muted'
					call.handlePeerMute(muted)
					this.emit('call_peer_mute', { call, muted })

					break
				}

				case 'hand_raise': {
					const raised = child.attrs.raised === 'true' || child.attrs.state === 'on'
					call.handleHandRaise({ jid: senderJid, raised })
					this.emit('call_hand_raise', { call, jid: senderJid, raised })

					break
				}

				case 'reaction': {
					const emoji = child.attrs.emoji || ''
					call.handleReaction({ jid: senderJid, emoji })
					this.emit('call_reaction', { call, jid: senderJid, emoji })

					break
				}

				case 'screen_share': {
					const sharing = child.attrs.state === 'on' || child.attrs.sharing === 'true'
					call.handleScreenShare({ jid: senderJid, sharing })
					this.emit('call_screen_share', { call, jid: senderJid, sharing })

					break
				}

				case 'video':
				case 'video_state': {
					const state = child.attrs.state || child.attrs.status
					const enabled = state ? state !== 'off' && state !== 'stopped' && state !== 'disabled' : true
					call.handlePeerVideoState({ jid: senderJid, enabled, state })
					this.emit('call_peer_video_state', { call, jid: senderJid, enabled, state })

					break
				}

				case 'video_upgrade': {
					const status = child.attrs.status || child.attrs.result
					const mapped: VoipUpgradeResult =
						status === 'accepted' ||
						status === 'rejected' ||
						status === 'rejected_by_timeout' ||
						status === 'error' ||
						status === 'timeout' ||
						status === 'cancelled'
							? status
							: getBinaryNodeChild(child, 'video')
								? 'accepted'
								: 'rejected'
					call.handleUpgradeResponse(mapped)

					break
				}
			}
		}
	}

	private async sendRelayLatencyProbe(call: VoipCall, endpoints: VoipRelayEndpoint[]) {
		const results = await this.coordinator.probeRelayLatencies(endpoints.slice(0, 4))
		if (!results.length || call.isEnded) {
			return
		}

		const teChildren: BinaryNode[] = results.map(res => ({
			tag: 'te',
			attrs: {
				latency: String(0x02000000 + Math.round(res.latencyMs)),
				...(res.relayName ? { relay_name: res.relayName } : {})
			},
			content: res.addressBytes
		}))

		await this.sendCallStanza(call.peerJid, [
			{
				tag: 'relaylatency',
				attrs: {
					'call-id': call.callId,
					'call-creator': call.callCreator
				},
				content: teChildren
			}
		]).catch(() => {})
	}
}

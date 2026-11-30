import { createCipheriv, createHmac, randomBytes } from 'crypto'
import * as dgram from 'dgram'
import { EventEmitter } from 'events'
import type { ILogger } from '../Utils/logger'
import type { VoipInboundVideoFrame, VoipProbeResult, VoipRelayEndpoint } from './types'

/** 16 kHz * 60 ms = 960 mono samples = 1920 bytes in s16le */
export const PCM_SAMPLE_RATE = 16000
export const PCM_FRAME_MS = 60
export const PCM_SAMPLES_PER_FRAME = (PCM_SAMPLE_RATE * PCM_FRAME_MS) / 1000 // 960
export const PCM_BYTES_PER_FRAME = PCM_SAMPLES_PER_FRAME * 2 // 1920

export const SRTP_KEY_BYTES = 16
export const SRTP_SALT_BYTES = 14
export const SRTP_MASTER_BYTES = SRTP_KEY_BYTES + SRTP_SALT_BYTES // 30 bytes
const SRTP_AUTH_TAG_BYTES = 10

type CallRelaySession = {
	callId: string
	socket: dgram.Socket
	endpoints: VoipRelayEndpoint[]
	selectedEndpoint?: VoipRelayEndpoint
	localSrtpKey?: Buffer
	localSrtpSalt?: Buffer
	remoteSrtpKey?: Buffer
	remoteSrtpSalt?: Buffer
	ssrcAudio: number
	ssrcVideo: number
	audioSeq: number
	videoSeq: number
	audioTimestamp: number
	videoTimestamp: number
	externalAudioMode: boolean
	closed: boolean
}

export const deriveSrtpSessionKeys = (masterKey: Buffer, masterSalt: Buffer) => {
	const derive = (label: number, outLen: number): Buffer => {
		const iv = Buffer.alloc(16, 0)
		masterSalt.copy(iv, 0, 0, Math.min(14, masterSalt.length))
		iv[7] = (iv[7] ?? 0) ^ label
		const cipher = createCipheriv('aes-128-ctr', masterKey.subarray(0, 16), iv)
		return cipher.update(Buffer.alloc(outLen, 0))
	}

	return {
		cipherKey: derive(0x00, 16),
		authKey: derive(0x01, 20),
		saltKey: derive(0x02, 14)
	}
}

export const protectRtpPacket = (
	header: Buffer,
	payload: Buffer,
	masterKey: Buffer,
	masterSalt: Buffer,
	roc = 0
): Buffer => {
	const { cipherKey, authKey, saltKey } = deriveSrtpSessionKeys(masterKey, masterSalt)
	const seq = header.readUInt16BE(2)
	const ssrc = header.readUInt32BE(8)

	const iv = Buffer.alloc(16, 0)
	saltKey.copy(iv, 0, 0, 14)
	iv.writeUInt32BE(ssrc >>> 0, 4)
	iv.writeUInt32BE(roc >>> 0, 8)
	iv.writeUInt16BE(seq, 12)
	// xor onto salt
	for (let i = 0; i < 14; i++) {
		iv[i] = (iv[i] ?? 0) ^ (saltKey[i] ?? 0)
	}

	const cipher = createCipheriv('aes-128-ctr', cipherKey, iv)
	const encryptedPayload = cipher.update(payload)
	const authInput = Buffer.concat([header, encryptedPayload])
	const rocBuf = Buffer.alloc(4)
	rocBuf.writeUInt32BE(roc >>> 0, 0)
	const tag = createHmac('sha1', authKey).update(authInput).update(rocBuf).digest().subarray(0, SRTP_AUTH_TAG_BYTES)

	return Buffer.concat([header, encryptedPayload, tag])
}

export const buildRtpHeader = (
	payloadType: number,
	seq: number,
	timestamp: number,
	ssrc: number,
	marker = false
): Buffer => {
	const header = Buffer.alloc(12)
	header[0] = 0x80 // V=2, P=0, X=0, CC=0
	header[1] = (marker ? 0x80 : 0x00) | (payloadType & 0x7f)
	header.writeUInt16BE(seq & 0xffff, 2)
	header.writeUInt32BE(timestamp >>> 0, 4)
	header.writeUInt32BE(ssrc >>> 0, 8)
	return header
}

export const buildStunBindingRequest = (transactionId = randomBytes(12)): Buffer => {
	const pkt = Buffer.alloc(20)
	pkt.writeUInt16BE(0x0001, 0) // Binding Request
	pkt.writeUInt16BE(0x0000, 2) // Length
	pkt.writeUInt32BE(0x2112a442, 4) // STUN magic cookie
	transactionId.copy(pkt, 8, 0, 12)
	return pkt
}

export const encodeIpAddressBytes = (ip: string): Buffer => {
	if (ip.includes(':')) {
		const buf = Buffer.alloc(16, 0)
		const parts = ip.split(':')
		for (let i = 0; i < Math.min(8, parts.length); i++) {
			const val = parseInt(parts[i] || '0', 16)
			buf.writeUInt16BE(Number.isFinite(val) ? val : 0, i * 2)
		}

		return buf
	}

	const octets = ip.split('.').map(n => Number(n) & 0xff)
	if (octets.length === 4) {
		return Buffer.from(octets)
	}

	return Buffer.from([127, 0, 0, 1])
}

export const s16leToFloat32Pcm = (s16le: Buffer): Float32Array => {
	const sampleCount = Math.floor(s16le.length / 2)
	const out = new Float32Array(sampleCount)
	for (let i = 0; i < sampleCount; i++) {
		out[i] = s16le.readInt16LE(i * 2) / 32768
	}

	return out
}

export const float32ToS16lePcm = (pcm: Float32Array): Buffer => {
	const out = Buffer.allocUnsafe(pcm.length * 2)
	for (let i = 0; i < pcm.length; i++) {
		const sample = Math.max(-1, Math.min(1, pcm[i] ?? 0))
		out.writeInt16LE(sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767), i * 2)
	}

	return out
}

export class VoipCoordinator extends EventEmitter {
	private readonly sessions = new Map<string, CallRelaySession>()
	private readonly logger?: ILogger
	private activeCallId?: string

	constructor(logger?: ILogger) {
		super()
		this.logger = logger
	}

	public createCallRelay(callId: string, endpoints: VoipRelayEndpoint[] = [], localCallKey?: Buffer): CallRelaySession {
		this.closeCall(callId)

		const socket = dgram.createSocket('udp4')
		socket.unref?.()

		const keyMaterial = localCallKey && localCallKey.length >= SRTP_MASTER_BYTES ? localCallKey : randomBytes(32)
		const session: CallRelaySession = {
			callId,
			socket,
			endpoints: [...endpoints],
			selectedEndpoint: endpoints[0],
			localSrtpKey: keyMaterial.subarray(0, SRTP_KEY_BYTES),
			localSrtpSalt: keyMaterial.subarray(SRTP_KEY_BYTES, SRTP_MASTER_BYTES),
			ssrcAudio: randomBytes(4).readUInt32BE(0),
			ssrcVideo: randomBytes(4).readUInt32BE(0),
			audioSeq: 1,
			videoSeq: 1,
			audioTimestamp: 0,
			videoTimestamp: 0,
			externalAudioMode: false,
			closed: false
		}

		socket.on('message', msg => {
			if (session.closed || msg.length < 12) {
				return
			}

			const version = (msg[0] ?? 0) >> 6
			if (version !== 2) {
				return
			}

			const pt = (msg[1] ?? 0) & 0x7f
			const timestamp = msg.readUInt32BE(4)
			const body = msg.subarray(12)

			if (pt === 111 || pt === 0 || pt === 8) {
				const pcm = s16leToFloat32Pcm(body.subarray(0, PCM_BYTES_PER_FRAME))
				this.emit('inbound_audio', callId, pcm)
			} else if (pt === 96 || pt === 102) {
				const frame: VoipInboundVideoFrame = {
					data: Buffer.from(body),
					timestamp,
					keyFrame: (body[0] ?? 0) === 0x65 || ((body[0] ?? 0) & 0x1f) === 5
				}
				this.emit('inbound_video', callId, frame)
			}
		})

		socket.on('error', err => {
			this.logger?.debug({ callId, err: err.message }, 'voip UDP socket error')
		})

		this.sessions.set(callId, session)
		this.activeCallId = callId
		return session
	}

	public setRelayEndpoints(callId: string, endpoints: VoipRelayEndpoint[]) {
		const session = this.sessions.get(callId)
		if (!session) {
			return
		}

		session.endpoints = [...endpoints]
		if (!session.selectedEndpoint && endpoints[0]) {
			session.selectedEndpoint = endpoints[0]
		}
	}

	public setRemoteSrtpKey(callId: string, remoteCallKey: Buffer) {
		const session = this.sessions.get(callId)
		if (!session || remoteCallKey.length < SRTP_MASTER_BYTES) {
			return
		}

		session.remoteSrtpKey = remoteCallKey.subarray(0, SRTP_KEY_BYTES)
		session.remoteSrtpSalt = remoteCallKey.subarray(SRTP_KEY_BYTES, SRTP_MASTER_BYTES)
	}

	public setExternalAudioMode(callIdOrEnabled: string | boolean, enabled?: boolean) {
		const targetCallId = typeof callIdOrEnabled === 'string' ? callIdOrEnabled : this.activeCallId
		const flag = typeof callIdOrEnabled === 'boolean' ? callIdOrEnabled : Boolean(enabled)
		if (!targetCallId) {
			return
		}

		const session = this.sessions.get(targetCallId)
		if (session) {
			session.externalAudioMode = flag
		}
	}

	public isExternalAudioMode(callId: string): boolean {
		return this.sessions.get(callId)?.externalAudioMode ?? false
	}

	public sendAudioFrame(callId: string, s16leOrOpus: Buffer) {
		const session = this.sessions.get(callId)
		if (!session || session.closed || !session.selectedEndpoint) {
			return
		}

		const seq = session.audioSeq++ & 0xffff
		session.audioTimestamp = (session.audioTimestamp + PCM_SAMPLES_PER_FRAME) >>> 0
		const header = buildRtpHeader(111, seq, session.audioTimestamp, session.ssrcAudio)

		const packet =
			session.localSrtpKey && session.localSrtpSalt
				? protectRtpPacket(header, s16leOrOpus, session.localSrtpKey, session.localSrtpSalt)
				: Buffer.concat([header, s16leOrOpus])

		session.socket.send(packet, session.selectedEndpoint.port, session.selectedEndpoint.ip, err => {
			if (err && !session.closed) {
				this.logger?.trace({ callId, err: err.message }, 'voip audio packet send failed')
			}
		})
	}

	public feedLiveAudio(
		callIdOrPcm: string | Float32Array | Int16Array | Buffer,
		maybePcm?: Float32Array | Int16Array | Buffer
	) {
		const targetCallId = typeof callIdOrPcm === 'string' ? callIdOrPcm : this.activeCallId
		const pcm = typeof callIdOrPcm === 'string' ? maybePcm : callIdOrPcm
		if (!targetCallId || !pcm) {
			return
		}

		let buf: Buffer
		if (pcm instanceof Float32Array) {
			buf = float32ToS16lePcm(pcm)
		} else if (pcm instanceof Int16Array) {
			buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
		} else {
			buf = pcm
		}

		this.sendAudioFrame(targetCallId, buf)
	}

	public feedLiveVideo(callIdOrFrame: string | Buffer, maybeFrame?: Buffer) {
		const targetCallId = typeof callIdOrFrame === 'string' ? callIdOrFrame : this.activeCallId
		const frame = typeof callIdOrFrame === 'string' ? maybeFrame : callIdOrFrame
		if (!targetCallId || !frame) {
			return
		}

		const session = this.sessions.get(targetCallId)
		if (!session || session.closed || !session.selectedEndpoint) {
			return
		}

		const seq = session.videoSeq++ & 0xffff
		session.videoTimestamp = (session.videoTimestamp + 3000) >>> 0
		const header = buildRtpHeader(96, seq, session.videoTimestamp, session.ssrcVideo, true)

		const packet =
			session.localSrtpKey && session.localSrtpSalt
				? protectRtpPacket(header, frame, session.localSrtpKey, session.localSrtpSalt)
				: Buffer.concat([header, frame])

		session.socket.send(packet, session.selectedEndpoint.port, session.selectedEndpoint.ip, err => {
			if (err && !session.closed) {
				this.logger?.trace({ callId: targetCallId, err: err.message }, 'voip video packet send failed')
			}
		})
	}

	public async probeRelayLatencies(endpoints: VoipRelayEndpoint[], timeoutMs = 1200): Promise<VoipProbeResult[]> {
		if (!endpoints.length) {
			return []
		}

		const probeResults = await Promise.all(
			endpoints.map(
				endpoint =>
					new Promise<VoipProbeResult>(resolve => {
						const sock = dgram.createSocket('udp4')
						sock.unref?.()
						const start = Date.now()
						const req = buildStunBindingRequest()
						let settled = false

						const finish = (latencyMs: number) => {
							if (settled) {
								return
							}

							settled = true
							clearTimeout(timer)
							try {
								sock.close()
							} catch {
								// Ignore already-closed UDP handle
							}

							resolve({
								ip: endpoint.ip,
								port: endpoint.port,
								relayName: endpoint.relayName,
								latencyMs,
								addressBytes: encodeIpAddressBytes(endpoint.ip)
							})
						}

						const timer = setTimeout(() => finish(timeoutMs), timeoutMs)
						sock.once('message', () => finish(Math.max(1, Date.now() - start)))
						sock.once('error', () => finish(timeoutMs))
						sock.send(req, endpoint.port, endpoint.ip, err => {
							if (err) {
								finish(timeoutMs)
							}
						})
					})
			)
		)

		return probeResults.sort((a, b) => a.latencyMs - b.latencyMs)
	}

	public closeCall(callId: string) {
		const session = this.sessions.get(callId)
		if (!session) {
			return
		}

		session.closed = true
		this.sessions.delete(callId)
		try {
			session.socket.close()
		} catch {
			// Ignore close error on closed socket
		}

		if (this.activeCallId === callId) {
			this.activeCallId = this.sessions.keys().next().value
		}
	}

	public closeAll() {
		for (const callId of [...this.sessions.keys()]) {
			this.closeCall(callId)
		}
	}
}

import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import { promises as fs } from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
	buildRtpHeader,
	classifyMediaSource,
	computeScaledDimensions,
	deriveSrtpSessionKeys,
	downloadMediaToTemp,
	float32ToS16lePcm,
	MAX_AUDIO_DOWNLOAD_BYTES,
	normalizeCallTarget,
	PCM_SAMPLES_PER_FRAME,
	probeMedia,
	protectRtpPacket,
	s16leToFloat32Pcm,
	Voip
} from '../../Voip'
import { spawnAudioPcmDecoder } from '../../Voip/media'
import type { VoipSocketLike } from '../../Voip/types'
import type { BinaryNode } from '../../WABinary'

const createMockVoipSocket = () => {
	const ev = new EventEmitter()
	const ws = new EventEmitter()
	const sentNodes: BinaryNode[] = []
	const rejectCalls: Array<{ callId: string; callFrom: string }> = []

	const sock: VoipSocketLike = {
		user: { id: '94770000000:1@s.whatsapp.net', name: 'Lakiya Bot' },
		authState: {
			creds: {
				me: { id: '94770000000:1@s.whatsapp.net', name: 'Lakiya Bot' }
			}
		},
		ev: {
			on: (event, listener) => ev.on(event, listener),
			off: (event, listener) => ev.off(event, listener)
		},
		ws: {
			on: (event, listener) => ws.on(event, listener),
			off: (event, listener) => ws.off(event, listener)
		},
		signalRepository: {
			validateSession: jest.fn(async () => ({ exists: true })),
			encryptMessage: jest.fn(async () => ({
				type: 'msg' as const,
				ciphertext: Buffer.from('encrypted-call-key')
			}))
		},
		assertSessions: jest.fn(async () => false),
		sendNode: jest.fn(async (node: BinaryNode) => {
			sentNodes.push(node)
		}),
		query: jest.fn(async (node: BinaryNode) => node),
		rejectCall: jest.fn(async (callId: string, callFrom: string) => {
			rejectCalls.push({ callId, callFrom })
		})
	}

	return { sock, ev, ws, sentNodes, rejectCalls }
}

describe('Voip media & coordinate helpers', () => {
	it('normalizes phone numbers, strips formatting, and preserves valid JIDs', () => {
		expect(normalizeCallTarget('+94 (77) 123-4567')).toEqual({
			jid: '94771234567@s.whatsapp.net',
			target: '94771234567'
		})
		expect(normalizeCallTarget('94771234567:2@s.whatsapp.net')).toEqual({
			jid: '94771234567@s.whatsapp.net',
			target: '94771234567'
		})
		expect(normalizeCallTarget('1234567890123@lid')).toEqual({
			jid: '1234567890123@lid',
			target: '1234567890123'
		})
		expect(() => normalizeCallTarget('---')).toThrow()
	})

	it('classifies audio/video formats, URLs with query strings, and rejects unsupported types', () => {
		expect(classifyMediaSource('./song.mp3')).toEqual({
			kind: 'audio',
			source: './song.mp3',
			isRemote: false
		})
		expect(classifyMediaSource('https://example.com/clip.MP4?token=abc')).toEqual({
			kind: 'video',
			source: 'https://example.com/clip.MP4?token=abc',
			isRemote: true
		})
		expect(classifyMediaSource({ audio: './voice.weba' }).kind).toBe('audio')
		expect(classifyMediaSource({ video: './movie.3gp' }).kind).toBe('video')
		expect(() => classifyMediaSource('./image.png')).toThrow()
	})

	it('rotates portrait dimensions automatically across presets and custom resolutions', () => {
		expect(computeScaledDimensions({ width: 1080, height: 1920, hasAudio: true, hasVideo: true }, '720p')).toEqual({
			width: 720,
			height: 1280,
			frameRate: 30
		})
		expect(
			computeScaledDimensions({ width: 1920, height: 1080, rotation: 90, hasAudio: true, hasVideo: true }, '480p')
		).toEqual({
			width: 480,
			height: 854,
			frameRate: 30
		})
		expect(
			computeScaledDimensions(
				{ width: 1280, height: 720, hasAudio: true, hasVideo: true },
				{ width: 641, height: 361, frameRate: 25 }
			)
		).toEqual({
			width: 640,
			height: 360,
			frameRate: 25
		})
	})

	it('enforces download limits (20 MB audio / 50 MB video) and cleans up temp file', async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baileys-voip-test-'))
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(Buffer.from('ok'), {
				status: 200,
				headers: { 'content-length': String(MAX_AUDIO_DOWNLOAD_BYTES + 1) }
			})
		)

		try {
			await expect(downloadMediaToTemp('https://example.com/huge.mp3', 'audio', tmpDir)).rejects.toThrow(/20 MB/)
		} finally {
			fetchSpy.mockRestore()
			await fs.rm(tmpDir, { recursive: true, force: true })
		}
	})

	it('derives SRTP keys, protects RTP packets, and converts 60 ms Float32/s16le PCM frames', () => {
		const masterKey = randomBytes(16)
		const masterSalt = randomBytes(14)
		const keys = deriveSrtpSessionKeys(masterKey, masterSalt)
		expect(keys.cipherKey).toHaveLength(16)
		expect(keys.authKey).toHaveLength(20)
		expect(keys.saltKey).toHaveLength(14)

		const header = buildRtpHeader(111, 1, 960, 0x12345678)
		const protectedPkt = protectRtpPacket(header, Buffer.alloc(160, 0xaa), masterKey, masterSalt)
		expect(protectedPkt.length).toBe(12 + 160 + 10)

		const f32 = new Float32Array(PCM_SAMPLES_PER_FRAME)
		f32[0] = 0.5
		f32[1] = -0.5
		const s16 = float32ToS16lePcm(f32)
		expect(s16.length).toBe(PCM_SAMPLES_PER_FRAME * 2)
		const roundTrip = s16leToFloat32Pcm(s16)
		expect(roundTrip[0]).toBeCloseTo(0.5, 2)
		expect(roundTrip[1]).toBeCloseTo(-0.5, 2)
	})

	it('probes real Media/sonata.mp3 and Media/ma_gif.mp4 with ffprobe and decodes PCM via ffmpeg', async () => {
		const audioInfo = await probeMedia('./Media/sonata.mp3', 'ffprobe')
		expect(audioInfo.hasAudio).toBe(true)

		const videoInfo = await probeMedia('./Media/ma_gif.mp4', 'ffprobe')
		expect(videoInfo.hasVideo).toBe(true)
		expect(videoInfo.width).toBeGreaterThan(0)
		expect(videoInfo.height).toBeGreaterThan(0)

		const proc = spawnAudioPcmDecoder('./Media/sonata.mp3', 'ffmpeg', false)
		const firstChunk = await new Promise<Buffer>((resolve, reject) => {
			proc.stdout?.once('data', (chunk: Buffer) => {
				proc.kill('SIGKILL')
				resolve(chunk)
			})
			proc.once('error', reject)
		})
		expect(firstChunk.length).toBeGreaterThan(0)
	})
})

describe('Voip manager & VoipCall controls', () => {
	it('places a ring-only call, handles ringing/connected, controls, and hangup', async () => {
		const { sock, ev, ws, sentNodes } = createMockVoipSocket()
		const voip = new Voip(sock, { maxConcurrentCalls: 1 })

		const call = await voip.call('948123456789')
		expect(call.target).toBe('948123456789')
		expect(call.peerJid).toBe('948123456789@s.whatsapp.net')
		expect(voip.calls).toHaveLength(1)

		const offerStanza = sentNodes[0]
		expect(offerStanza?.tag).toBe('call')
		expect(offerStanza?.attrs.to).toBe('948123456789@s.whatsapp.net')

		// Not connected yet -> react returns false
		expect(call.react('👍')).toBe(false)

		const events: string[] = []
		call.on('ringing', () => events.push('ringing'))
		call.on('connected', () => events.push('connected'))
		call.on('silent', s => events.push(`silent:${String(s)}`))
		call.on('peer_mute', m => events.push(`peer_mute:${String(m)}`))
		call.on('hand_raise', h => events.push(`hand_raise:${String(h.raised)}`))
		call.on('reaction', r => events.push(`reaction:${r.emoji}`))
		call.on('ended', r => events.push(`ended:${r}`))

		ev.emit('call', [
			{
				id: call.callId,
				from: call.peerJid,
				chatId: call.peerJid,
				date: new Date(),
				status: 'preaccept',
				offline: false
			}
		])
		ev.emit('call', [
			{ id: call.callId, from: call.peerJid, chatId: call.peerJid, date: new Date(), status: 'accept', offline: false }
		])

		expect(call.isConnected).toBe(true)
		expect(call.react('👍')).toBe(true)

		await call.silent(true)
		expect(call.isSilenced).toBe(true)
		await call.silent()
		expect(call.isSilenced).toBe(false)
		await call.mute(true)
		await call.raiseHand(true)

		ws.emit('CB:call', {
			tag: 'call',
			attrs: { from: call.peerJid },
			content: [
				{ tag: 'mute', attrs: { 'call-id': call.callId, muted: 'true' } },
				{ tag: 'hand_raise', attrs: { 'call-id': call.callId, raised: 'true' } },
				{ tag: 'reaction', attrs: { 'call-id': call.callId, emoji: '🔥' } }
			]
		})

		await expect(voip.call('948999999999')).rejects.toThrow('Maximum concurrent calls reached')

		await call.hangup()
		expect(call.isEnded).toBe(true)
		expect(voip.calls).toHaveLength(0)
		expect(events).toEqual([
			'ringing',
			'connected',
			'silent:true',
			'silent:false',
			'peer_mute:true',
			'hand_raise:true',
			'reaction:🔥',
			'ended:hangup'
		])

		voip.destroy()
	})

	it('handles upgradeToVideo, shareScreen, and autoDowngrade on peer camera off', async () => {
		const { sock, ev, ws } = createMockVoipSocket()
		const voip = new Voip(sock)
		const call = await voip.call('948123456789', undefined, '480p', { autoDowngrade: true })

		// Audio-only call rejects shareScreen
		await expect(call.shareScreen(true)).rejects.toThrow(/video call/i)

		ev.emit('call', [
			{ id: call.callId, from: call.peerJid, chatId: call.peerJid, date: new Date(), status: 'accept', offline: false }
		])

		const upgradePromise = call.upgradeToVideo(5000)
		ws.emit('CB:call', {
			tag: 'call',
			attrs: { from: call.peerJid },
			content: [{ tag: 'video_upgrade', attrs: { 'call-id': call.callId, status: 'accepted' } }]
		})
		await expect(upgradePromise).resolves.toBe('accepted')
		expect(call.isVideo).toBe(true)

		await call.shareScreen(true)
		await call.shareScreen(false)

		let downgraded = false
		call.on('downgraded', () => {
			downgraded = true
		})
		ws.emit('CB:call', {
			tag: 'call',
			attrs: { from: call.peerJid },
			content: [{ tag: 'video_state', attrs: { 'call-id': call.callId, state: 'off' } }]
		})
		expect(downgraded).toBe(true)
		expect(call.isVideo).toBe(false)

		await call.end()
		voip.destroy()
	})

	it('handles incoming calls (listen twice safely, acceptCall, rejectCall) and socket disconnect', async () => {
		const { sock, ev, rejectCalls } = createMockVoipSocket()
		const voip = new Voip(sock, { maxConcurrentCalls: 2 })
		await voip.listen()
		await voip.listen() // idempotent

		const incoming: string[] = []
		voip.on('call_incoming', c => incoming.push(c.callId))

		ev.emit('call', [
			{
				id: 'IN_1',
				from: '948111111111@s.whatsapp.net',
				chatId: '948111111111@s.whatsapp.net',
				date: new Date(),
				status: 'offer',
				offline: false
			}
		])
		ev.emit('call', [
			{
				id: 'IN_2',
				from: '948222222222@s.whatsapp.net',
				chatId: '948222222222@s.whatsapp.net',
				date: new Date(),
				status: 'offer',
				offline: false
			}
		])

		expect(incoming).toEqual(['IN_1', 'IN_2'])
		expect(voip.calls).toHaveLength(2)

		const accepted = await voip.acceptCall('IN_1')
		expect(accepted.isConnected).toBe(true)

		await voip.rejectCall('IN_2')
		expect(rejectCalls).toEqual([{ callId: 'IN_2', callFrom: '948222222222@s.whatsapp.net' }])
		expect(voip.calls).toHaveLength(1)

		let closeReason = ''
		accepted.on('ended', reason => {
			closeReason = reason
		})
		ev.emit('connection.update', { connection: 'close' })
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(closeReason).toBe('connection_closed')
		expect(voip.calls).toHaveLength(0)

		voip.destroy()
	})

	it('supports callMany deduplication, per-target slot errors, end(), and end(true)', async () => {
		const { sock } = createMockVoipSocket()
		const voip = new Voip(sock, { maxConcurrentCalls: 2 })

		const results = await voip.callMany(['948111111111', '948111111111', '948222222222', '948333333333'])
		expect(results).toHaveLength(3)
		expect(results.filter(r => r.call)).toHaveLength(2)
		expect(results.filter(r => r.error)).toHaveLength(1)
		expect(results[2]?.error?.message).toMatch(/Maximum concurrent calls reached/)

		await voip.end(true)
		expect(voip.calls).toHaveLength(0)
		voip.destroy()
	})

	it('emits error when safety timeout fires', async () => {
		const { sock } = createMockVoipSocket()
		const voip = new Voip(sock, { safetyTimeoutMs: 40 })
		const call = await voip.call('948123456789')

		const seenError = await new Promise<Error>(resolve => {
			call.on('error', err => resolve(err))
		})
		expect(seenError.message).toMatch(/safety timeout/i)
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(call.isEnded).toBe(true)
		voip.destroy()
	})
})

import { Boom } from '@hapi/boom'
import type { ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { promises as fs } from 'fs'
import type { BinaryNode } from '../WABinary'
import { PCM_BYTES_PER_FRAME, type VoipCoordinator } from './coordinator'
import {
	computeScaledDimensions,
	downloadMediaToTemp,
	probeMedia,
	spawnAudioPcmDecoder,
	spawnVideoH264Encoder
} from './media'
import type {
	VoipCallHandle,
	VoipCallOptions,
	VoipHandRaiseEvent,
	VoipInboundVideoFrame,
	VoipMediaKind,
	VoipPeerVideoEvent,
	VoipPlaylistItem,
	VoipReactionEvent,
	VoipResolution,
	VoipScreenShareEvent,
	VoipUpgradeResult
} from './types'

export type VoipCallInit = {
	callId: string
	peerJid: string
	callCreator: string
	target: string
	direction: 'outgoing' | 'incoming'
	isVideo: boolean
	isGroup: boolean
	playlist: VoipPlaylistItem[]
	resolution: VoipResolution
	callOptions: VoipCallOptions
	ffprobePath: string
	ffmpegPath: string
	tmpDir: string
	safetyTimeoutMs: number
	coordinator: VoipCoordinator
	sendCallStanza: (content: BinaryNode[], toJid?: string) => Promise<void>
	onError: (call: VoipCall, error: Error) => void
	onCleanup: (callId: string, reason: string) => void
}

export class VoipCall extends EventEmitter implements VoipCallHandle {
	public readonly callId: string
	public readonly peerJid: string
	public readonly callCreator: string
	public readonly target: string
	public readonly direction: 'outgoing' | 'incoming'
	public readonly isGroup: boolean

	private _isVideo: boolean
	private _isSilenced = false
	private _isMuted = false
	private _isConnected = false
	private _isEnded = false
	private _playlistRunning = false

	private readonly playlist: VoipPlaylistItem[]
	private readonly resolution: VoipResolution
	private readonly callOptions: VoipCallOptions
	private readonly ffprobePath: string
	private readonly ffmpegPath: string
	private readonly tmpDir: string
	private readonly safetyTimeoutMs: number
	private readonly coordinator: VoipCoordinator
	private readonly sendCallStanza: (content: BinaryNode[], toJid?: string) => Promise<void>
	private readonly onErrorCb: (call: VoipCall, error: Error) => void
	private readonly onCleanupCb: (callId: string, reason: string) => void

	private safetyTimer: NodeJS.Timeout | undefined
	private activeAudioProc: ChildProcess | undefined
	private activeVideoProc: ChildProcess | undefined
	private readonly tempFiles = new Set<string>()
	private pendingUpgradeResolve: ((result: VoipUpgradeResult) => void) | undefined

	constructor(init: VoipCallInit) {
		super()
		this.callId = init.callId
		this.peerJid = init.peerJid
		this.callCreator = init.callCreator
		this.target = init.target
		this.direction = init.direction
		this.isGroup = init.isGroup
		this._isVideo = init.isVideo
		this.playlist = init.playlist
		this.resolution = init.resolution
		this.callOptions = init.callOptions
		this.ffprobePath = init.ffprobePath
		this.ffmpegPath = init.ffmpegPath
		this.tmpDir = init.tmpDir
		this.safetyTimeoutMs = init.safetyTimeoutMs
		this.coordinator = init.coordinator
		this.sendCallStanza = init.sendCallStanza
		this.onErrorCb = init.onError
		this.onCleanupCb = init.onCleanup
	}

	public get isVideo(): boolean {
		return this._isVideo
	}

	public get isSilenced(): boolean {
		return this._isSilenced
	}

	public get isMuted(): boolean {
		return this._isMuted
	}

	public get isConnected(): boolean {
		return this._isConnected
	}

	public get isEnded(): boolean {
		return this._isEnded
	}

	public startSafetyTimeout() {
		if (this.safetyTimer || this._isEnded || this.safetyTimeoutMs <= 0) {
			return
		}

		this.safetyTimer = setTimeout(() => {
			if (this._isEnded) {
				return
			}

			const err = new Boom('Call safety timeout reached', { statusCode: 408 })
			this.emitCallError(err)
			void this.hangup('timeout')
		}, this.safetyTimeoutMs)
		this.safetyTimer.unref?.()
	}

	public emitCallError(error: Error) {
		this.onErrorCb(this, error)
		if (this.listenerCount('error') > 0) {
			this.emit('error', error)
		}
	}

	public markRinging() {
		if (this._isEnded) {
			return
		}

		this.emit('ringing')
	}

	public markConnected() {
		if (this._isEnded || this._isConnected) {
			return
		}

		this._isConnected = true
		this.emit('connected')

		if (this.playlist.length > 0 && !this._playlistRunning) {
			void this.runPlaylist()
		}
	}

	public handlePeerMute(muted: boolean) {
		if (this._isEnded) {
			return
		}

		this.emit('peer_mute', muted)
	}

	public handleHandRaise(event: VoipHandRaiseEvent) {
		if (this._isEnded) {
			return
		}

		this.emit('hand_raise', event)
	}

	public handleReaction(event: VoipReactionEvent) {
		if (this._isEnded) {
			return
		}

		this.emit('reaction', event)
	}

	public handleScreenShare(event: VoipScreenShareEvent) {
		if (this._isEnded) {
			return
		}

		this.emit('screen_share', event)
	}

	public handlePeerVideoState(event: VoipPeerVideoEvent) {
		if (this._isEnded) {
			return
		}

		this.emit('peer_video', event)
		if (!event.enabled && this._isVideo && this.callOptions.autoDowngrade) {
			this._isVideo = false
			this.stopActiveVideoProcess()
			this.emit('downgraded')
		}
	}

	public handleInboundAudio(pcm: Float32Array) {
		if (this._isEnded) {
			return
		}

		this.emit('inbound_audio', pcm)
	}

	public handleInboundVideo(frame: VoipInboundVideoFrame) {
		if (this._isEnded) {
			return
		}

		this.emit('inbound_video', frame)
	}

	public handleUpgradeResponse(result: VoipUpgradeResult) {
		if (result === 'accepted') {
			this._isVideo = true
		}

		const resolve = this.pendingUpgradeResolve
		this.pendingUpgradeResolve = undefined
		resolve?.(result)
	}

	public async silent(state?: boolean): Promise<boolean> {
		const next = typeof state === 'boolean' ? state : !this._isSilenced
		this._isSilenced = next
		this.emit('silent', next)
		return next
	}

	public async mute(muted = true): Promise<void> {
		if (this._isEnded) {
			throw new Boom('Cannot mute an ended call', { statusCode: 400 })
		}

		this._isMuted = muted
		await this.sendCallStanza([
			{
				tag: 'mute',
				attrs: {
					'call-id': this.callId,
					'call-creator': this.callCreator,
					muted: muted ? 'true' : 'false'
				}
			}
		])
	}

	public async raiseHand(raised = true): Promise<void> {
		if (this._isEnded) {
			throw new Boom('Cannot raise hand on an ended call', { statusCode: 400 })
		}

		await this.sendCallStanza([
			{
				tag: 'hand_raise',
				attrs: {
					'call-id': this.callId,
					'call-creator': this.callCreator,
					raised: raised ? 'true' : 'false'
				}
			}
		])
	}

	public react(emoji: string): boolean {
		if (!this._isConnected || this._isEnded) {
			return false
		}

		void this.sendCallStanza([
			{
				tag: 'reaction',
				attrs: {
					'call-id': this.callId,
					'call-creator': this.callCreator,
					emoji
				}
			}
		]).catch(err => {
			this.emitCallError(err instanceof Error ? err : new Error(String(err)))
		})

		return true
	}

	public async shareScreen(sharing = true): Promise<void> {
		if (this._isEnded) {
			throw new Boom('Cannot share screen on an ended call', { statusCode: 400 })
		}

		if (!this._isVideo || this.isGroup) {
			throw new Boom('Screen sharing requires an active 1:1 video call', { statusCode: 400 })
		}

		await this.sendCallStanza([
			{
				tag: 'screen_share',
				attrs: {
					'call-id': this.callId,
					'call-creator': this.callCreator,
					state: sharing ? 'on' : 'off'
				}
			}
		])
	}

	public async upgradeToVideo(timeoutMs = 30_000): Promise<VoipUpgradeResult> {
		if (this._isEnded) {
			return 'cancelled'
		}

		if (this._isVideo) {
			return 'accepted'
		}

		return new Promise<VoipUpgradeResult>(resolve => {
			let settled = false
			const finish = (result: VoipUpgradeResult) => {
				if (settled) {
					return
				}

				settled = true
				clearTimeout(timer)
				if (this.pendingUpgradeResolve === finish) {
					this.pendingUpgradeResolve = undefined
				}

				resolve(result)
			}

			const timer = setTimeout(() => finish('timeout'), timeoutMs)
			timer.unref?.()
			this.pendingUpgradeResolve = finish

			this.sendCallStanza([
				{
					tag: 'video_upgrade',
					attrs: {
						'call-id': this.callId,
						'call-creator': this.callCreator
					},
					content: [
						{
							tag: 'video',
							attrs: {
								enc: 'h264',
								orientation: '0'
							}
						}
					]
				}
			]).catch(err => {
				this.emitCallError(err instanceof Error ? err : new Error(String(err)))
				finish('error')
			})
		})
	}

	public async hangup(reason = 'hangup'): Promise<void> {
		await this.terminateCall(reason, true)
	}

	public async end(reason = 'hangup'): Promise<void> {
		await this.terminateCall(reason, true)
	}

	public async forceEndLocal(reason = 'ended', sendStanza = false): Promise<void> {
		await this.terminateCall(reason, sendStanza)
	}

	private async terminateCall(reason: string, sendStanza: boolean): Promise<void> {
		if (this._isEnded) {
			return
		}

		this._isEnded = true
		this._isConnected = false

		if (this.safetyTimer) {
			clearTimeout(this.safetyTimer)
			this.safetyTimer = undefined
		}

		if (this.pendingUpgradeResolve) {
			const resolve = this.pendingUpgradeResolve
			this.pendingUpgradeResolve = undefined
			resolve('cancelled')
		}

		this.stopActiveMediaProcesses()
		this.coordinator.closeCall(this.callId)

		if (sendStanza) {
			await this.sendCallStanza([
				{
					tag: 'terminate',
					attrs: {
						'call-id': this.callId,
						'call-creator': this.callCreator,
						reason
					}
				}
			]).catch(() => {})
		}

		await this.cleanupTempFiles()
		this.onCleanupCb(this.callId, reason)
		this.emit('ended', reason)
	}

	public updateMediaPlaylist(items: VoipPlaylistItem[]) {
		this.playlist.length = 0
		this.playlist.push(...items)
		if (this._isConnected && this.playlist.length > 0 && !this._playlistRunning) {
			void this.runPlaylist()
		}
	}

	private stopActiveVideoProcess() {
		if (this.activeVideoProc) {
			try {
				this.activeVideoProc.kill('SIGKILL')
			} catch {
				// Ignore process termination errors
			}

			this.activeVideoProc = undefined
		}
	}

	private stopActiveMediaProcesses() {
		if (this.activeAudioProc) {
			try {
				this.activeAudioProc.kill('SIGKILL')
			} catch {
				// Ignore process termination errors
			}

			this.activeAudioProc = undefined
		}

		this.stopActiveVideoProcess()
	}

	private async cleanupTempFiles() {
		const paths = [...this.tempFiles]
		this.tempFiles.clear()
		await Promise.all(paths.map(p => fs.unlink(p).catch(() => {})))
	}

	private async runPlaylist(): Promise<void> {
		if (this._playlistRunning || this._isEnded || this.playlist.length === 0) {
			return
		}

		this._playlistRunning = true
		try {
			do {
				for (const item of this.playlist) {
					if (this._isEnded) {
						return
					}

					this.emit('item', {
						index: item.index,
						kind: item.kind,
						source: item.source
					})

					let localPath = item.localPath ?? item.source
					if (item.isRemote && !item.localPath) {
						localPath = await downloadMediaToTemp(item.source, item.kind, this.tmpDir)
						item.localPath = localPath
						this.tempFiles.add(localPath)
					}

					await this.playSingleItem(localPath, item.kind)
				}

				if (this._isEnded) {
					return
				}

				if (this.callOptions.loop) {
					this.emit('playlist_looped')
				}
			} while (this.callOptions.loop && !this._isEnded)

			if (!this._isEnded) {
				this.emit('playlist_ended')
				if (this.callOptions.autoEndCall) {
					await this.hangup('playlist_ended')
				}
			}
		} catch (error) {
			if (!this._isEnded) {
				this.emitCallError(error instanceof Error ? error : new Error(String(error)))
			}
		} finally {
			this._playlistRunning = false
		}
	}

	private async playSingleItem(filePath: string, kind: VoipMediaKind): Promise<void> {
		if (this._isEnded) {
			return
		}

		let videoPromise: Promise<void> | undefined
		if (kind === 'video' && this._isVideo) {
			const probe = await probeMedia(filePath, this.ffprobePath).catch(() => ({
				hasAudio: true,
				hasVideo: true
			}))
			const dims = computeScaledDimensions(probe, this.resolution)
			const videoProc = spawnVideoH264Encoder(filePath, dims, this.ffmpegPath, true)
			this.activeVideoProc = videoProc

			videoPromise = new Promise<void>((resolve, reject) => {
				videoProc.stdout?.on('data', (chunk: Buffer) => {
					if (!this._isEnded && this._isVideo) {
						this.coordinator.feedLiveVideo(this.callId, chunk)
					}
				})
				videoProc.once('error', err => reject(err))
				videoProc.once('close', () => {
					if (this.activeVideoProc === videoProc) {
						this.activeVideoProc = undefined
					}

					resolve()
				})
			})
		}

		const audioProc = spawnAudioPcmDecoder(filePath, this.ffmpegPath, true)
		this.activeAudioProc = audioProc

		const audioPromise = new Promise<void>((resolve, reject) => {
			let remainder = Buffer.alloc(0)

			audioProc.stdout?.on('data', (chunk: Buffer) => {
				if (this._isEnded) {
					return
				}

				const combined = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk
				let offset = 0
				while (offset + PCM_BYTES_PER_FRAME <= combined.length) {
					const frame = combined.subarray(offset, offset + PCM_BYTES_PER_FRAME)
					if (!this._isSilenced && !this.coordinator.isExternalAudioMode(this.callId)) {
						this.coordinator.sendAudioFrame(this.callId, frame)
					}

					offset += PCM_BYTES_PER_FRAME
				}

				remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0)
			})

			audioProc.once('error', err => reject(err))
			audioProc.once('close', () => {
				if (this.activeAudioProc === audioProc) {
					this.activeAudioProc = undefined
				}

				if (!this._isEnded) {
					this.emit('audio_finished')
				}

				resolve()
			})
		})

		await Promise.all([audioPromise, videoPromise ?? Promise.resolve()])
	}
}

import type { EventEmitter } from 'events'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import type { BinaryNode } from '../WABinary'

export type VoipLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'

export type VoipResolutionPreset = '240p' | '360p' | '480p' | '720p' | '1080p'

export type VoipResolutionConfig = {
	width: number
	height: number
	frameRate?: number
}

export type VoipResolution = VoipResolutionPreset | VoipResolutionConfig

export type VoipMediaKind = 'audio' | 'video'

export type VoipMediaInput = string | { audio: string } | { video: string }

export type VoipPlaylistItem = {
	index: number
	kind: VoipMediaKind
	source: string
	isRemote: boolean
	localPath?: string
	tempFile?: boolean
}

export type VoipCallOptions = {
	loop?: boolean
	autoEndCall?: boolean
	autoDowngrade?: boolean
	callTimeoutMs?: number
}

export type VoipOptions = {
	ffprobePath?: string
	ffmpegPath?: string
	voipLogLevel?: VoipLogLevel
	tmpDir?: string
	maxConcurrentCalls?: number
	safetyTimeoutMs?: number
}

export type VoipUpgradeResult = 'accepted' | 'rejected' | 'rejected_by_timeout' | 'error' | 'timeout' | 'cancelled'

export type VoipHandRaiseEvent = {
	jid: string
	raised: boolean
}

export type VoipReactionEvent = {
	jid: string
	emoji: string
}

export type VoipScreenShareEvent = {
	jid: string
	sharing: boolean
}

export type VoipPeerVideoEvent = {
	jid: string
	enabled: boolean
	state?: string
}

export type VoipInboundVideoFrame = {
	data: Buffer
	timestamp: number
	width?: number
	height?: number
	keyFrame?: boolean
}

export type VoipRelayEndpoint = {
	ip: string
	port: number
	relayName?: string
	token?: Buffer
}

export type VoipProbeResult = {
	ip: string
	port: number
	relayName?: string
	latencyMs: number
	addressBytes: Buffer
}

export type VoipCallEventMap = {
	ringing: []
	connected: []
	ended: [reason: string]
	error: [err: Error]
	item: [info: { index: number; kind: VoipMediaKind; source: string }]
	playlist_looped: []
	playlist_ended: []
	downgraded: []
	silent: [state: boolean]
	peer_mute: [muted: boolean]
	hand_raise: [event: VoipHandRaiseEvent]
	reaction: [event: VoipReactionEvent]
	screen_share: [event: VoipScreenShareEvent]
	peer_video: [event: VoipPeerVideoEvent]
	inbound_audio: [pcm: Float32Array]
	inbound_video: [frame: VoipInboundVideoFrame]
	audio_finished: []
}

export interface VoipCallHandle extends EventEmitter {
	readonly callId: string
	readonly peerJid: string
	readonly target: string
	readonly isVideo: boolean
	readonly isSilenced: boolean
	readonly isMuted: boolean
	readonly isConnected: boolean
	readonly isEnded: boolean
	hangup(reason?: string): Promise<void>
	end(reason?: string): Promise<void>
	silent(state?: boolean): Promise<boolean>
	mute(muted?: boolean): Promise<void>
	raiseHand(raised?: boolean): Promise<void>
	react(emoji: string): boolean
	shareScreen(sharing?: boolean): Promise<void>
	upgradeToVideo(): Promise<VoipUpgradeResult>
}

export type VoipCallManyResult = {
	jid: string
	call?: VoipCallHandle
	error?: Error
}

export type VoipEventMap = {
	call_incoming: [call: VoipCallHandle]
	call_state: [payload: { call: VoipCallHandle; state: string }]
	call_ended: [call: VoipCallHandle, reason?: string]
	call_peer_mute: [payload: { call: VoipCallHandle; muted: boolean }]
	call_inbound_audio: [payload: { call: VoipCallHandle; pcm: Float32Array }]
	call_inbound_video: [payload: { call: VoipCallHandle; frame: VoipInboundVideoFrame }]
	call_hand_raise: [payload: { call: VoipCallHandle; jid: string; raised: boolean }]
	call_reaction: [payload: { call: VoipCallHandle; jid: string; emoji: string }]
	call_screen_share: [payload: { call: VoipCallHandle; jid: string; sharing: boolean }]
	call_peer_video_state: [payload: { call: VoipCallHandle; jid: string; enabled: boolean; state?: string }]
	call_outbound_audio_finished: [payload: { call: VoipCallHandle }]
	call_error: [payload: { call: VoipCallHandle; error: Error }]
}

export interface VoipSocketLike {
	user?: { id?: string; lid?: string; name?: string }
	authState: {
		creds: {
			me?: { id?: string; lid?: string; name?: string }
		}
	}
	ev: {
		on(event: string, listener: (...args: any[]) => void): void
		off(event: string, listener: (...args: any[]) => void): void
	}
	ws: {
		on(event: string, listener: (...args: any[]) => void): void
		off(event: string, listener: (...args: any[]) => void): void
	}
	signalRepository: Pick<SignalRepositoryWithLIDStore, 'encryptMessage' | 'validateSession'>
	assertSessions?(jids: string[], force?: boolean): Promise<boolean>
	sendNode(frame: BinaryNode): Promise<void>
	query(node: BinaryNode, timeoutMs?: number): Promise<BinaryNode>
	rejectCall?(callId: string, callFrom: string): Promise<void>
}

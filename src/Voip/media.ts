import { Boom } from '@hapi/boom'
import { type ChildProcess, execFile, spawn } from 'child_process'
import { randomBytes } from 'crypto'
import { createWriteStream, promises as fs } from 'fs'
import * as path from 'path'
import { promisify } from 'util'
import { jidDecode, jidNormalizedUser } from '../WABinary'
import type { VoipMediaInput, VoipMediaKind, VoipResolution, VoipResolutionConfig } from './types'

const execFileAsync = promisify(execFile)

export const SUPPORTED_AUDIO_FORMATS = new Set(['mp3', 'ogg', 'opus', 'wav', 'm4a', 'aac', 'flac', 'weba'])
export const SUPPORTED_VIDEO_FORMATS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', '3gp'])

export const MAX_AUDIO_DOWNLOAD_BYTES = 20 * 1024 * 1024 // 20 MB
export const MAX_VIDEO_DOWNLOAD_BYTES = 50 * 1024 * 1024 // 50 MB

export const RESOLUTION_PRESETS: Record<'240p' | '360p' | '480p' | '720p' | '1080p', VoipResolutionConfig> = {
	'240p': { width: 426, height: 240, frameRate: 24 },
	'360p': { width: 640, height: 360, frameRate: 24 },
	'480p': { width: 854, height: 480, frameRate: 30 },
	'720p': { width: 1280, height: 720, frameRate: 30 },
	'1080p': { width: 1920, height: 1080, frameRate: 30 }
}

export type MediaProbeInfo = {
	width?: number
	height?: number
	rotation?: number
	hasAudio: boolean
	hasVideo: boolean
	durationSec?: number
}

export const normalizeCallTarget = (input: string): { jid: string; target: string } => {
	const trimmed = input.trim()
	if (!trimmed) {
		throw new Boom('Invalid call target', { statusCode: 400 })
	}

	if (trimmed.includes('@')) {
		const decoded = jidDecode(trimmed)
		if (!decoded?.user) {
			throw new Boom(`Invalid JID for call: ${input}`, { statusCode: 400 })
		}

		const normalized = jidNormalizedUser(trimmed)
		return {
			jid: normalized,
			target: decoded.user.replace(/\D/g, '') || decoded.user
		}
	}

	const digits = trimmed.replace(/\D/g, '')
	if (!digits) {
		throw new Boom(`Invalid phone number for call: ${input}`, { statusCode: 400 })
	}

	return {
		jid: `${digits}@s.whatsapp.net`,
		target: digits
	}
}

export const extractMediaExtension = (source: string): string => {
	let clean = source.trim()
	try {
		if (/^https?:\/\//i.test(clean)) {
			clean = new URL(clean).pathname
		}
	} catch {
		// Fallback to raw path stripping if URL parsing fails
		clean = clean.split('?')[0]?.split('#')[0] ?? clean
	}

	const ext = path.extname(clean).replace(/^\./, '').toLowerCase()
	return ext
}

export const classifyMediaSource = (
	item: VoipMediaInput
): { kind: VoipMediaKind; source: string; isRemote: boolean } => {
	let kind: VoipMediaKind | undefined
	let source: string

	if (typeof item === 'string') {
		source = item
	} else if ('audio' in item) {
		kind = 'audio'
		source = item.audio
	} else {
		kind = 'video'
		source = item.video
	}

	if (!source?.trim()) {
		throw new Boom('Media source path or URL cannot be empty', { statusCode: 400 })
	}

	const ext = extractMediaExtension(source)
	if (!kind) {
		if (SUPPORTED_VIDEO_FORMATS.has(ext)) {
			kind = 'video'
		} else if (SUPPORTED_AUDIO_FORMATS.has(ext)) {
			kind = 'audio'
		} else {
			throw new Boom(`Unsupported media format: .${ext || 'unknown'}`, { statusCode: 400 })
		}
	} else {
		const validSet = kind === 'audio' ? SUPPORTED_AUDIO_FORMATS : SUPPORTED_VIDEO_FORMATS
		if (ext && !validSet.has(ext)) {
			throw new Boom(`Unsupported ${kind} format: .${ext}`, { statusCode: 400 })
		}
	}

	return {
		kind,
		source,
		isRemote: /^https?:\/\//i.test(source)
	}
}

export const resolveResolution = (resolution: VoipResolution = '480p'): Required<VoipResolutionConfig> => {
	if (typeof resolution === 'string') {
		const preset = RESOLUTION_PRESETS[resolution] ?? RESOLUTION_PRESETS['480p']
		return {
			width: preset.width,
			height: preset.height,
			frameRate: preset.frameRate ?? 30
		}
	}

	return {
		width: Math.max(16, Math.round(resolution.width) & ~1),
		height: Math.max(16, Math.round(resolution.height) & ~1),
		frameRate: resolution.frameRate ?? 30
	}
}

export const computeScaledDimensions = (
	probe: MediaProbeInfo,
	resolution: VoipResolution = '480p'
): Required<VoipResolutionConfig> => {
	const base = resolveResolution(resolution)
	const srcW = probe.width ?? base.width
	const srcH = probe.height ?? base.height
	const rot = Math.abs(probe.rotation ?? 0) % 180
	const isPortrait = rot === 90 ? srcW > srcH : srcH > srcW

	if (isPortrait && base.width > base.height) {
		return {
			width: base.height & ~1,
			height: base.width & ~1,
			frameRate: base.frameRate
		}
	}

	return {
		width: base.width & ~1,
		height: base.height & ~1,
		frameRate: base.frameRate
	}
}

export const downloadMediaToTemp = async (url: string, kind: VoipMediaKind, tmpDir: string): Promise<string> => {
	const maxBytes = kind === 'audio' ? MAX_AUDIO_DOWNLOAD_BYTES : MAX_VIDEO_DOWNLOAD_BYTES
	await fs.mkdir(tmpDir, { recursive: true })

	const ext = extractMediaExtension(url) || (kind === 'audio' ? 'mp3' : 'mp4')
	const tempPath = path.join(tmpDir, `voip_${Date.now()}_${randomBytes(4).toString('hex')}.${ext}`)

	const response = await fetch(url)
	if (!response.ok) {
		throw new Boom(`Failed to download ${kind} media (${response.status})`, {
			statusCode: response.status >= 400 ? response.status : 502
		})
	}

	const contentLengthHeader = response.headers.get('content-length')
	if (contentLengthHeader) {
		const contentLength = Number(contentLengthHeader)
		if (Number.isFinite(contentLength) && contentLength > maxBytes) {
			throw new Boom(`${kind} download exceeds limit of ${Math.round(maxBytes / (1024 * 1024))} MB`, {
				statusCode: 413
			})
		}
	}

	if (!response.body) {
		throw new Boom(`Empty response body while downloading ${url}`, { statusCode: 502 })
	}

	const writeStream = createWriteStream(tempPath)
	let totalBytes = 0

	try {
		const reader = response.body.getReader()
		while (true) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}

			totalBytes += value.byteLength
			if (totalBytes > maxBytes) {
				await reader.cancel().catch(() => {})
				throw new Boom(`${kind} download exceeds limit of ${Math.round(maxBytes / (1024 * 1024))} MB`, {
					statusCode: 413
				})
			}

			if (!writeStream.write(value)) {
				await new Promise<void>((resolve, reject) => {
					writeStream.once('drain', resolve)
					writeStream.once('error', reject)
				})
			}
		}

		await new Promise<void>((resolve, reject) => {
			writeStream.end(resolve)
			writeStream.once('error', reject)
		})

		return tempPath
	} catch (error) {
		writeStream.destroy()
		await fs.unlink(tempPath).catch(() => {})
		throw error
	}
}

export const probeMedia = async (filePath: string, ffprobePath = 'ffprobe'): Promise<MediaProbeInfo> => {
	const { stdout } = await execFileAsync(ffprobePath, [
		'-v',
		'quiet',
		'-print_format',
		'json',
		'-show_streams',
		'-show_format',
		filePath
	])

	const parsed = JSON.parse(stdout) as {
		streams?: Array<{
			codec_type?: string
			width?: number
			height?: number
			tags?: { rotate?: string }
			side_data_list?: Array<{ rotation?: number }>
		}>
		format?: { duration?: string }
	}

	const streams = parsed.streams ?? []
	const videoStream = streams.find(s => s.codec_type === 'video')
	const audioStream = streams.find(s => s.codec_type === 'audio')

	const sideDataRotation = videoStream?.side_data_list?.find(d => typeof d.rotation === 'number')?.rotation
	const tagRotation = videoStream?.tags?.rotate ? Number(videoStream.tags.rotate) : undefined
	const rotation = sideDataRotation ?? (Number.isFinite(tagRotation) ? tagRotation : undefined)

	const durationRaw = parsed.format?.duration ? Number(parsed.format.duration) : undefined

	return {
		width: videoStream?.width,
		height: videoStream?.height,
		rotation,
		hasAudio: Boolean(audioStream),
		hasVideo: Boolean(videoStream),
		durationSec: Number.isFinite(durationRaw) ? durationRaw : undefined
	}
}

export const spawnAudioPcmDecoder = (filePath: string, ffmpegPath = 'ffmpeg', realtime = true): ChildProcess => {
	const args = [
		...(realtime ? ['-re'] : []),
		'-v',
		'error',
		'-i',
		filePath,
		'-vn',
		'-ac',
		'1',
		'-ar',
		'16000',
		'-f',
		's16le',
		'pipe:1'
	]

	return spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
}

export const spawnVideoH264Encoder = (
	filePath: string,
	dims: Required<VoipResolutionConfig>,
	ffmpegPath = 'ffmpeg',
	realtime = true
): ChildProcess => {
	const args = [
		...(realtime ? ['-re'] : []),
		'-v',
		'error',
		'-i',
		filePath,
		'-an',
		'-vf',
		`scale=${dims.width}:${dims.height}:force_original_aspect_ratio=decrease,pad=${dims.width}:${dims.height}:(ow-iw)/2:(oh-ih)/2`,
		'-r',
		String(dims.frameRate),
		'-c:v',
		'libx264',
		'-profile:v',
		'baseline',
		'-tune',
		'zerolatency',
		'-pix_fmt',
		'yuv420p',
		'-f',
		'h264',
		'pipe:1'
	]

	return spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
}

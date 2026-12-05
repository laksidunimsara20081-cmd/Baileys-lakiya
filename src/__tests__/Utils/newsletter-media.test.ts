import NodeCache from '@cacheable/node-cache'
import { proto } from '../../../WAProto/index.js'
import { NEWSLETTER_MEDIA_PATH_MAP } from '../../Defaults'
import type { CacheStore } from '../../Types'
import {
	ensureAudioStickerProtoSupport,
	getAudioStickerInnerMessage,
	getStickerAttachedAudio,
	type MessageWithAudioSticker,
	type StickerMessageWithAudio
} from '../../Utils/audio-sticker'
import type { ILogger } from '../../Utils/logger'
import {
	extractMessageContent,
	generateForwardMessageContent,
	getContentType,
	normalizeMessageContent,
	prepareWAMessageMedia
} from '../../Utils/messages'
import { downloadContentFromMessage } from '../../Utils/messages-media'

const createLogger = (): ILogger => {
	const logger: ILogger = {
		level: 'silent',
		child: () => logger,
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {}
	}
	return logger
}

describe('prepareWAMessageMedia for newsletters', () => {
	it('passes newsletter: true to upload, omits encryption keys, and separates mediaCache keys', async () => {
		const uploadCalls: Array<{ newsletter?: boolean; mediaType: string }> = []
		const mediaCache = new NodeCache() as CacheStore

		const originalFetch = globalThis.fetch
		globalThis.fetch = (async () =>
			new Response(Buffer.from('fake-jpeg-bytes'), {
				status: 200
			})) as typeof fetch

		try {
			const msg = await prepareWAMessageMedia(
				{ image: { url: 'https://example.com/photo.jpg' }, caption: 'channel post', jpegThumbnail: '' },
				{
					jid: '120363000000000000@newsletter',
					logger: createLogger(),
					mediaCache,
					upload: async (_filePath, opts) => {
						uploadCalls.push({ newsletter: opts.newsletter, mediaType: opts.mediaType })
						return {
							mediaUrl: 'https://mmg.whatsapp.net/m1/v/t24/test',
							directPath: '/m1/v/t24/test'
						}
					}
				}
			)

			expect(uploadCalls).toEqual([{ newsletter: true, mediaType: 'image' }])
			expect(msg.imageMessage?.url).toBe('https://mmg.whatsapp.net/m1/v/t24/test')
			expect(msg.imageMessage?.directPath).toBe('/m1/v/t24/test')
			expect(msg.imageMessage?.mediaKey).toBeFalsy()
			expect(msg.imageMessage?.fileEncSha256).toBeFalsy()
			expect(await mediaCache.get('image:newsletter:https://example.com/photo.jpg')).toBeDefined()

			const encoded = proto.Message.encode(msg).finish()
			expect(encoded.byteLength).toBeGreaterThan(0)
		} finally {
			globalThis.fetch = originalFetch
		}
	})

	it('maps ptt and gif in NEWSLETTER_MEDIA_PATH_MAP alongside sticker and audio', () => {
		expect(NEWSLETTER_MEDIA_PATH_MAP.sticker).toBe('/newsletter/newsletter-image')
		expect(NEWSLETTER_MEDIA_PATH_MAP.audio).toBe('/newsletter/newsletter-audio')
		expect(NEWSLETTER_MEDIA_PATH_MAP.ptt).toBe('/newsletter/newsletter-audio')
		expect(NEWSLETTER_MEDIA_PATH_MAP.gif).toBe('/newsletter/newsletter-video')
	})

	it('uploads sticker and audio as unencrypted plaintext media for newsletter JIDs', async () => {
		const uploadCalls: Array<{ newsletter?: boolean; mediaType: string }> = []
		const newsletterJid = '120363000000000000@newsletter'
		const upload = async (_filePath: string, opts: { newsletter?: boolean; mediaType: string }) => {
			uploadCalls.push({ newsletter: opts.newsletter, mediaType: opts.mediaType })
			return {
				mediaUrl: `https://mmg.whatsapp.net/m1/v/t24/${opts.mediaType}`,
				directPath: `/m1/v/t24/${opts.mediaType}`
			}
		}

		const stickerPrepared = await prepareWAMessageMedia(
			{ sticker: Buffer.from('fake-webp-sticker'), isAnimated: true },
			{ jid: newsletterJid, logger: createLogger(), upload }
		)
		const audioPrepared = await prepareWAMessageMedia(
			{ audio: Buffer.from('fake-ogg-opus'), mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 4 },
			{ jid: newsletterJid, logger: createLogger(), upload }
		)

		expect(uploadCalls).toEqual([
			{ newsletter: true, mediaType: 'sticker' },
			{ newsletter: true, mediaType: 'audio' }
		])
		expect(stickerPrepared.stickerMessage?.mediaKey).toBeFalsy()
		expect(stickerPrepared.stickerMessage?.directPath).toBe('/m1/v/t24/sticker')
		expect(audioPrepared.audioMessage?.mediaKey).toBeFalsy()
		expect(audioPrepared.audioMessage?.directPath).toBe('/m1/v/t24/audio')
	})

	it('downloads unencrypted plaintext newsletter media without a mediaKey, while still rejecting .enc without mediaKey', async () => {
		const rawBytes = Buffer.from('plaintext-newsletter-webp')
		const originalFetch = globalThis.fetch
		globalThis.fetch = async () => new Response(rawBytes, { status: 200 })

		try {
			const stream = await downloadContentFromMessage({ directPath: '/m1/v/t24/raw-sticker-123' }, 'sticker')
			const chunks: Buffer[] = []
			for await (const chunk of stream) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
			}

			expect(Buffer.concat(chunks)).toEqual(rawBytes)

			await expect(
				downloadContentFromMessage({ directPath: '/v/t62.15575-24/encrypted.enc' }, 'sticker')
			).rejects.toThrow('Cannot derive from empty media key')
		} finally {
			globalThis.fetch = originalFetch
		}
	})
})

describe('audioStickerMessage wire-level support', () => {
	it('round-trips Message.audioStickerMessage (field 134) and StickerMessage.audioMessage (field 26)', () => {
		ensureAudioStickerProtoSupport()

		const stickerWithAudio: StickerMessageWithAudio = {
			url: 'https://mmg.whatsapp.net/m1/v/t24/sticker',
			directPath: '/m1/v/t24/sticker',
			mimetype: 'image/webp',
			isAnimated: true,
			width: 512,
			height: 512,
			audioMessage: {
				url: 'https://mmg.whatsapp.net/m1/v/t24/audio',
				directPath: '/m1/v/t24/audio',
				mimetype: 'audio/ogg; codecs=opus',
				ptt: true,
				seconds: 6
			}
		}

		const input: MessageWithAudioSticker = {
			audioStickerMessage: {
				message: {
					stickerMessage: stickerWithAudio
				}
			}
		}

		const encoded = proto.Message.encode(input).finish()
		expect(input.audioStickerMessage).toBeDefined()
		expect(stickerWithAudio.audioMessage).toBeDefined()

		const decoded = proto.Message.decode(encoded)
		const inner = getAudioStickerInnerMessage(decoded)
		expect(inner?.message?.stickerMessage?.directPath).toBe('/m1/v/t24/sticker')
		expect(getStickerAttachedAudio(inner?.message?.stickerMessage)?.directPath).toBe('/m1/v/t24/audio')
		expect(getStickerAttachedAudio(inner?.message?.stickerMessage)?.seconds).toBe(6)

		const normalized = normalizeMessageContent(decoded)
		expect(getContentType(normalized)).toBe('stickerMessage')
		expect(extractMessageContent(decoded)?.stickerMessage?.isAnimated).toBe(true)

		const forwarded = generateForwardMessageContent({
			key: { remoteJid: '12345@s.whatsapp.net', id: 'MSG1', fromMe: false },
			message: decoded
		})
		const fwdInner = getAudioStickerInnerMessage(forwarded)
		expect(fwdInner?.message?.stickerMessage?.contextInfo?.isForwarded).toBe(true)
		expect(getStickerAttachedAudio(fwdInner?.message?.stickerMessage)?.directPath).toBe('/m1/v/t24/audio')
	})
})

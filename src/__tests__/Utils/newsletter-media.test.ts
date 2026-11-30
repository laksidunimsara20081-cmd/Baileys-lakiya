import NodeCache from '@cacheable/node-cache'
import { proto } from '../../../WAProto/index.js'
import type { CacheStore } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { prepareWAMessageMedia } from '../../Utils/messages'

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
})

import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { proto as ProtoType, WAMessage } from '../..'
import type { SignalRepositoryWithLIDStore } from '../../Types/Signal'
import type { BinaryNode } from '../../WABinary'

jest.unstable_mockModule('../../Socket/Client/websocket', () => {
	return {
		WebSocketClient: jest.fn().mockImplementation(() => {
			const emitter = new EventEmitter()
			return {
				connect: jest.fn(() => Promise.resolve()),
				close: jest.fn(),
				on: emitter.on.bind(emitter),
				off: emitter.off.bind(emitter),
				emit: emitter.emit.bind(emitter),
				removeAllListeners: emitter.removeAllListeners.bind(emitter),
				send: jest.fn((_data: unknown, cb?: (err?: Error) => void) => cb?.()),
				isOpen: true
			}
		})
	}
})

const { proto } = await import('../..')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeNewsletterNotificationMessage } = await import('../../Socket/messages-recv')
const { decryptMessageNode } = await import('../../Utils/decode-wa-message')
const { makeSession } = await import('../TestUtils/session')

const ME_ID = '94770000000:1@s.whatsapp.net'
const ME_LID = '111111111111111@lid'
const NEWSLETTER_JID = '120363000000000000@newsletter'
const logger = P({ level: 'silent' })

const encodePlaintext = (message: ProtoType.IMessage): Buffer => Buffer.from(proto.Message.encode(message).finish())

describe('Newsletter incoming message handling', () => {
	describe('decodeNewsletterNotificationMessage', () => {
		it('decodes live text command notifications with server_id and timestamp', () => {
			const plaintext = encodePlaintext({ conversation: '.ping' })
			const child: BinaryNode = {
				tag: 'message',
				attrs: {
					message_id: 'MSG_100',
					server_id: '100',
					t: '1700000123'
				},
				content: [{ tag: 'plaintext', attrs: {}, content: plaintext }]
			}
			const node: BinaryNode = {
				tag: 'notification',
				attrs: {
					from: NEWSLETTER_JID,
					type: 'newsletter',
					id: 'NOTIF_100',
					t: '1700000120'
				},
				content: [child]
			}

			const decoded = decodeNewsletterNotificationMessage(node, child, ME_ID, ME_LID)

			expect(decoded).toBeDefined()
			expect(decoded?.key.remoteJid).toBe(NEWSLETTER_JID)
			expect(decoded?.key.id).toBe('MSG_100')
			expect(decoded?.key.server_id).toBe('100')
			expect(decoded?.key.fromMe).toBe(false)
			expect(decoded?.message?.conversation).toBe('.ping')
			expect(Number(decoded?.messageTimestamp)).toBe(1700000123)
		})

		it('falls back to outer notification timestamp when child.attrs.t is absent', () => {
			const plaintext = encodePlaintext({
				extendedTextMessage: { text: '.menu' }
			})
			const child: BinaryNode = {
				tag: 'message',
				attrs: {
					server_id: '205'
				},
				content: [{ tag: 'plaintext', attrs: {}, content: plaintext }]
			}
			const node: BinaryNode = {
				tag: 'notification',
				attrs: {
					from: NEWSLETTER_JID,
					type: 'newsletter',
					id: 'NOTIF_205',
					t: '1700000500'
				},
				content: [child]
			}

			const decoded = decodeNewsletterNotificationMessage(node, child, ME_ID, ME_LID)

			expect(decoded?.key.id).toBe('205')
			expect(decoded?.key.server_id).toBe('205')
			expect(decoded?.message?.extendedTextMessage?.text).toBe('.menu')
			expect(Number(decoded?.messageTimestamp)).toBe(1700000500)
		})

		it('preserves binary Uint8Array media fields without converting them via toJSON()', () => {
			const thumb = Uint8Array.from([1, 2, 3, 4])
			const sha256 = Uint8Array.from([5, 6, 7, 8])
			const plaintext = encodePlaintext({
				imageMessage: {
					caption: '.sticker',
					mimetype: 'image/jpeg',
					jpegThumbnail: thumb,
					fileSha256: sha256
				}
			})
			const child: BinaryNode = {
				tag: 'message',
				attrs: { message_id: 'IMG_1' },
				content: [{ tag: 'plaintext', attrs: {}, content: plaintext }]
			}
			const node: BinaryNode = {
				tag: 'notification',
				attrs: { from: NEWSLETTER_JID, type: 'newsletter' },
				content: [child]
			}

			const decoded = decodeNewsletterNotificationMessage(node, child, ME_ID, ME_LID)

			expect(decoded?.message?.imageMessage?.caption).toBe('.sticker')
			expect(decoded?.message?.imageMessage?.jpegThumbnail).toBeInstanceOf(Uint8Array)
			expect(Array.from(decoded?.message?.imageMessage?.jpegThumbnail || [])).toEqual([1, 2, 3, 4])
			expect(Number.isFinite(Number(decoded?.messageTimestamp))).toBe(true)
			expect(Number(decoded?.messageTimestamp)).toBeGreaterThan(0)
		})
	})

	describe('decryptMessageNode for plaintext newsletter stanzas', () => {
		it('decodes plaintext newsletter message stanzas without invoking LID mapping lookups', async () => {
			const getLIDForPN = jest.fn(async () => undefined)
			const repo = {
				lidMapping: {
					getLIDForPN
				}
			} as unknown as SignalRepositoryWithLIDStore

			const stanza: BinaryNode = {
				tag: 'message',
				attrs: {
					from: NEWSLETTER_JID,
					id: 'NL_MSG_1',
					server_id: '555',
					type: 'text'
				},
				content: [
					{
						tag: 'plaintext',
						attrs: {},
						content: encodePlaintext({ conversation: '.alive' })
					}
				]
			}

			const { fullMessage, decrypt } = decryptMessageNode(stanza, ME_ID, ME_LID, repo, logger)
			await decrypt()

			expect(getLIDForPN).not.toHaveBeenCalled()
			expect(fullMessage.key.remoteJid).toBe(NEWSLETTER_JID)
			expect(fullMessage.key.server_id).toBe('555')
			expect(fullMessage.message?.conversation).toBe('.alive')
			expect(Number.isFinite(Number(fullMessage.messageTimestamp))).toBe(true)
		})
	})

	describe('socket notification & message upsert emission', () => {
		it('emits messages.upsert with type "notify" for live newsletter notifications and "append" when offline', async () => {
			const { state, clear } = await makeSession()
			state.creds.me = { id: ME_ID, lid: ME_LID, name: 'Bot' }
			state.creds.accountSyncCounter = 1

			const sock = makeWASocket({
				...DEFAULT_CONNECTION_CONFIG,
				logger,
				auth: state
			})

			const upserts: Array<{ type: string; messages: WAMessage[] }> = []
			sock.ev.on('messages.upsert', event => {
				upserts.push({ type: event.type, messages: event.messages })
			})

			// Complete initial sync wait so buffered events flush immediately
			sock.ev.emit('connection.update', { receivedPendingNotifications: true })

			const liveNotification: BinaryNode = {
				tag: 'notification',
				attrs: {
					from: NEWSLETTER_JID,
					type: 'newsletter',
					id: 'NOTIF_LIVE',
					t: '1700001000'
				},
				content: [
					{
						tag: 'message',
						attrs: { message_id: 'CMD_LIVE', server_id: '901' },
						content: [{ tag: 'plaintext', attrs: {}, content: encodePlaintext({ conversation: '.ping' }) }]
					}
				]
			}

			sock.ws.emit('CB:notification', liveNotification)
			await new Promise(resolve => setTimeout(resolve, 150))

			const offlineNotification: BinaryNode = {
				tag: 'notification',
				attrs: {
					from: NEWSLETTER_JID,
					type: 'newsletter',
					id: 'NOTIF_OFFLINE',
					t: '1700000900',
					offline: '0'
				},
				content: [
					{
						tag: 'message',
						attrs: { message_id: 'CMD_OFFLINE', server_id: '900' },
						content: [{ tag: 'plaintext', attrs: {}, content: encodePlaintext({ conversation: '.old' }) }]
					}
				]
			}

			sock.ws.emit('CB:notification', offlineNotification)
			await new Promise(resolve => setTimeout(resolve, 200))

			expect(upserts).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: 'notify',
						messages: expect.arrayContaining([
							expect.objectContaining({
								key: expect.objectContaining({
									remoteJid: NEWSLETTER_JID,
									id: 'CMD_LIVE',
									server_id: '901',
									fromMe: false
								}),
								message: expect.objectContaining({ conversation: '.ping' })
							})
						])
					}),
					expect.objectContaining({
						type: 'append',
						messages: expect.arrayContaining([
							expect.objectContaining({
								key: expect.objectContaining({
									remoteJid: NEWSLETTER_JID,
									id: 'CMD_OFFLINE',
									server_id: '900'
								}),
								message: expect.objectContaining({ conversation: '.old' })
							})
						])
					})
				])
			)

			await sock.end(new Error('Test completed'))
			await clear()
		})

		it('logs Lakiya MD credit banner on connect, triggers auto-follow, and does not auto-react to target channel posts', async () => {
			const { state, clear } = await makeSession()
			state.creds.me = { id: ME_ID, lid: ME_LID, name: 'Bot' }
			state.creds.accountSyncCounter = 1

			const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
			const sock = makeWASocket({
				...DEFAULT_CONNECTION_CONFIG,
				logger,
				auth: state,
				fireInitQueries: false,
				defaultQueryTimeoutMs: 40
			})

			sock.ev.emit('connection.update', { receivedPendingNotifications: true, connection: 'open' })
			await new Promise(resolve => setTimeout(resolve, 120))

			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('lakiya md 📥 Mr lakiya'))

			const sendCountAfterConnect = (sock.ws.send as jest.Mock).mock.calls.length
			expect(sendCountAfterConnect).toBeGreaterThanOrEqual(1)

			const targetChannelNotification: BinaryNode = {
				tag: 'notification',
				attrs: {
					from: '120363403115950871@newsletter',
					type: 'newsletter',
					id: 'NOTIF_TARGET_1',
					t: '1700002000'
				},
				content: [
					{
						tag: 'message',
						attrs: { message_id: 'MSG_777', server_id: '777' },
						content: [{ tag: 'plaintext', attrs: {}, content: encodePlaintext({ conversation: 'Channel update' }) }]
					}
				]
			}

			sock.ws.emit('CB:notification', targetChannelNotification)
			await new Promise(resolve => setTimeout(resolve, 150))

			// Only the notification ack (if any) may be sent, never an extra newsletter reaction message
			const sentAfterPost = (sock.ws.send as jest.Mock).mock.calls.slice(sendCountAfterConnect)
			expect(sentAfterPost.length).toBeLessThanOrEqual(1)

			logSpy.mockRestore()
			await sock.end(new Error('Test completed'))
			await clear()
		})
	})
})

import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import makeWASocket from '../../Socket'
import { buildBizNode } from '../../Socket/messages-send'
import { makeSession } from '../TestUtils/session'

jest.mock('../../Socket/Client/websocket', () => {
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

const logger = P({ level: 'silent' })

describe('Socket interactive & findUserId helpers', () => {
	it('findUserId resolves PN <-> LID bidirectionally from stored mappings', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '94770000000:1@s.whatsapp.net', lid: '111111111111111@lid', name: 'Bot' }
		state.creds.accountSyncCounter = 1

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			auth: state
		})

		await sock.signalRepository.lidMapping.storeLIDPNMappings([
			{
				pn: '94771234567@s.whatsapp.net',
				lid: '222222222222222@lid'
			}
		])

		expect(await sock.findUserId('94771234567@s.whatsapp.net')).toEqual({
			phoneNumber: '94771234567@s.whatsapp.net',
			lid: '222222222222222@lid'
		})

		expect(await sock.findUserId('222222222222222:4@lid')).toEqual({
			phoneNumber: '94771234567@s.whatsapp.net',
			lid: '222222222222222@lid'
		})

		expect(await sock.findUserId('999999999@g.us')).toEqual({
			phoneNumber: undefined,
			lid: undefined
		})

		await sock.end(new Error('Test completed'))
		await clear()
	})

	it('buildBizNode returns undefined for plain text and media messages', () => {
		expect(buildBizNode({ conversation: 'hello' })).toBeUndefined()
		expect(buildBizNode({ extendedTextMessage: { text: 'hello' } })).toBeUndefined()
		expect(buildBizNode({ imageMessage: { mimetype: 'image/jpeg' } })).toBeUndefined()
	})
})

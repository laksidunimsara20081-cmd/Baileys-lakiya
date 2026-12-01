import { jest } from '@jest/globals'
import P from 'pino'
import type { SocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })

const sentNodes: BinaryNode[] = []
const queryCalls: BinaryNode[] = []
let mockPrivacyResponse: BinaryNode = {
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs: { name: 'readreceipts', value: 'all' } }] }
	]
}
let mockQueryHandler: (node: BinaryNode) => Promise<BinaryNode> = async node => {
	if (node.attrs.xmlns === 'privacy') {
		return mockPrivacyResponse
	}

	return { tag: 'iq', attrs: { type: 'result' }, content: [] }
}

jest.unstable_mockModule('../../Socket/newsletter', () => {
	return {
		makeNewsletterSocket: jest.fn((config: SocketConfig) => {
			const { makeSignalRepository } = config
			const keys = addTransactionCapability(config.auth.keys, logger, config.transactionOpts)
			const authState = { creds: config.auth.creds, keys }
			const signalRepository = makeSignalRepository(authState, logger)
			const ev = {
				emit: jest.fn(),
				on: jest.fn(),
				off: jest.fn(),
				process: jest.fn(),
				createBufferedFunction: (fn: unknown) => fn
			}
			return {
				ev,
				authState,
				signalRepository,
				messageMutex: { mutex: async <T>(fn: () => Promise<T>) => fn() },
				upsertMessage: jest.fn(async () => {}),
				groupMetadata: jest.fn(async () => undefined),
				groupToggleEphemeral: jest.fn(async () => {}),
				registerSocketEndHandler: jest.fn(),
				fetchPrivacySettings: async () => {
					const res = await mockQueryHandler({
						tag: 'iq',
						attrs: { xmlns: 'privacy', to: 's.whatsapp.net', type: 'get' },
						content: [{ tag: 'privacy', attrs: {} }]
					})
					const privacyNode = Array.isArray(res.content) ? res.content[0] : undefined
					const categories = Array.isArray(privacyNode?.content) ? privacyNode.content : []
					const dict: Record<string, string> = {}
					for (const cat of categories) {
						if (cat.attrs.name && cat.attrs.value) {
							dict[cat.attrs.name] = cat.attrs.value
						}
					}

					return dict
				},
				sendNode: jest.fn(async (node: BinaryNode) => {
					sentNodes.push(node)
				}),
				query: jest.fn(async (node: BinaryNode) => {
					queryCalls.push(node)
					return mockQueryHandler(node)
				}),
				executeUSyncQuery: jest.fn(async () => ({ list: [], sideList: [] })),
				profilePictureUrl: jest.fn(async () => undefined),
				createCallLink: jest.fn(async () => ''),
				user: config.auth.creds.me
			}
		})
	}
})

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { addTransactionCapability } = await import('../../Utils/auth-utils')
const { STORIES_JID } = await import('../../WABinary')
const { makeMessagesSocket } = await import('../../Socket/messages-send')
const { Curve, signedKeyPair } = await import('../../Utils/crypto')
const { makeSession } = await import('../TestUtils/session')

describe('status@broadcast read & react handling', () => {
	beforeEach(() => {
		sentNodes.length = 0
		queryCalls.length = 0
		mockPrivacyResponse = {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs: { name: 'readreceipts', value: 'all' } }] }
			]
		}
		mockQueryHandler = async node => {
			if (node.attrs.xmlns === 'privacy') {
				return mockPrivacyResponse
			}

			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		}
	})

	it('readMessages sends a normalized read receipt for status@broadcast even with device suffix', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '94770000000:1@s.whatsapp.net', lid: '111111111111111:1@lid', name: 'Bot' }

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			auth: state
		})

		await sock.readMessages([
			{
				remoteJid: STORIES_JID,
				id: 'STATUS_MSG_1',
				fromMe: false,
				participant: '222222222222222:0@lid'
			}
		])

		expect(sentNodes).toHaveLength(1)
		expect(sentNodes[0]?.tag).toBe('receipt')
		expect(sentNodes[0]?.attrs.to).toBe(STORIES_JID)
		expect(sentNodes[0]?.attrs.participant).toBe('222222222222222@lid')
		expect(sentNodes[0]?.attrs.id).toBe('STATUS_MSG_1')
		expect(sentNodes[0]?.attrs.type).toBe('read')

		await clear()
	})

	it('readMessages defaults to read when privacy readreceipts is absent or fetch fails', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '94770000000:1@s.whatsapp.net', lid: '111111111111111:1@lid', name: 'Bot' }
		mockQueryHandler = async () => {
			throw new Error('privacy IQ timeout')
		}

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			auth: state
		})

		await sock.readMessages([
			{
				remoteJid: STORIES_JID,
				id: 'STATUS_MSG_2',
				fromMe: false,
				participant: '94771234567@s.whatsapp.net'
			}
		])

		expect(sentNodes).toHaveLength(1)
		expect(sentNodes[0]?.attrs.type).toBe('read')
		expect(sentNodes[0]?.attrs.participant).toBe('94771234567@s.whatsapp.net')

		await clear()
	})

	it('sendMessage status reaction sets addressing_mode="lid" and targets LID participant devices', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '94770000000:1@s.whatsapp.net', lid: '111111111111111:1@lid', name: 'Bot' }

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			auth: state
		})

		const targetLid = '222222222222222@lid'
		const identity = Curve.generateKeyPair()
		const preKey = Curve.generateKeyPair()
		const signed = signedKeyPair(identity, 1)

		await sock.signalRepository.injectE2ESession({
			jid: targetLid,
			session: {
				registrationId: 12345,
				identityKey: Buffer.concat([Buffer.from([5]), Buffer.from(identity.public)]),
				signedPreKey: {
					keyId: 1,
					publicKey: Buffer.concat([Buffer.from([5]), Buffer.from(signed.keyPair.public)]),
					signature: signed.signature
				},
				preKey: {
					keyId: 1,
					publicKey: Buffer.concat([Buffer.from([5]), Buffer.from(preKey.public)])
				}
			}
		})

		await sock.sendMessage(
			STORIES_JID,
			{
				react: {
					text: '❤️',
					key: {
						remoteJid: STORIES_JID,
						id: 'STATUS_MSG_LID',
						fromMe: false,
						participant: targetLid
					}
				}
			},
			{ statusJidList: [targetLid] }
		)

		const msgStanza = sentNodes.find(n => n.tag === 'message')
		expect(msgStanza).toBeDefined()
		expect(msgStanza?.attrs.to).toBe(STORIES_JID)
		expect(msgStanza?.attrs.type).toBe('reaction')
		expect(msgStanza?.attrs.addressing_mode).toBe('lid')

		const participantsNode = Array.isArray(msgStanza?.content)
			? msgStanza.content.find(c => c.tag === 'participants')
			: undefined
		expect(participantsNode).toBeDefined()
		const toNodes = Array.isArray(participantsNode?.content) ? participantsNode.content : []
		expect(toNodes.some(n => n.tag === 'to' && n.attrs.jid === targetLid)).toBe(true)

		// Sender key must have been created under meLid to match addressing_mode="lid"
		expect(await sock.signalRepository.hasSenderKey({ group: STORIES_JID, meId: '111111111111111:1@lid' })).toBe(true)

		await clear()
	})

	it('sendMessage status reaction with PN participant uses PN addressing and assertSessions falls back to PN', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '94770000000:1@s.whatsapp.net', lid: '111111111111111:1@lid', name: 'Bot' }

		const targetPn = '94771234567@s.whatsapp.net'
		const identity = Curve.generateKeyPair()
		const preKey = Curve.generateKeyPair()
		const signed = signedKeyPair(identity, 1)

		mockQueryHandler = async node => {
			if (node.attrs.xmlns === 'encrypt' && node.attrs.type === 'get') {
				const keyNode = Array.isArray(node.content) ? node.content.find(c => c.tag === 'key') : undefined
				const userNodes = Array.isArray(keyNode?.content) ? keyNode.content : []
				// Must NOT send an empty <key/> IQ; should fall back to PN when LID mapping is absent
				expect(userNodes.length).toBeGreaterThan(0)
				expect(userNodes[0]?.attrs.jid).toBe(targetPn)

				return {
					tag: 'iq',
					attrs: { type: 'result' },
					content: [
						{
							tag: 'list',
							attrs: {},
							content: [
								{
									tag: 'user',
									attrs: { jid: targetPn },
									content: [
										{ tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0x30, 0x39]) },
										{ tag: 'identity', attrs: {}, content: Buffer.from(identity.public) },
										{
											tag: 'skey',
											attrs: {},
											content: [
												{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
												{ tag: 'value', attrs: {}, content: Buffer.from(signed.keyPair.public) },
												{ tag: 'signature', attrs: {}, content: Buffer.from(signed.signature) }
											]
										},
										{
											tag: 'key',
											attrs: {},
											content: [
												{ tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
												{ tag: 'value', attrs: {}, content: Buffer.from(preKey.public) }
											]
										}
									]
								}
							]
						}
					]
				}
			}

			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		}

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			auth: state
		})

		await sock.sendMessage(
			STORIES_JID,
			{
				react: {
					text: '🔥',
					key: {
						remoteJid: STORIES_JID,
						id: 'STATUS_MSG_PN',
						fromMe: false,
						participant: targetPn
					}
				}
			},
			{ statusJidList: [targetPn] }
		)

		const msgStanza = sentNodes.find(n => n.tag === 'message')
		expect(msgStanza).toBeDefined()
		expect(msgStanza?.attrs.to).toBe(STORIES_JID)
		expect(msgStanza?.attrs.type).toBe('reaction')
		expect(msgStanza?.attrs.addressing_mode).toBeUndefined()

		// Sender key must match PN addressing (meId) when addressing_mode is PN
		expect(await sock.signalRepository.hasSenderKey({ group: STORIES_JID, meId: '94770000000:1@s.whatsapp.net' })).toBe(
			true
		)

		await clear()
	})
})

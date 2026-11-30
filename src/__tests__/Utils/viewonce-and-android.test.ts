import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { SignalCreds } from '../../Types'
import { Browsers, getPlatformId } from '../../Utils/browser-utils'
import { getCompanionPlatformId } from '../../Utils/companion-reg-client-utils'
import { Curve, signedKeyPair } from '../../Utils/crypto'
import {
	downloadMediaMessage,
	extractMessageContent,
	getContentType,
	normalizeMessageContent
} from '../../Utils/messages'
import { generateRegistrationNode } from '../../Utils/validate-connection'

describe('Android companion browser support', () => {
	const createCreds = (): SignalCreds => {
		const identityKey = Curve.generateKeyPair()
		return {
			registrationId: 12345,
			signedIdentityKey: identityKey,
			signedPreKey: signedKeyPair(identityKey, 1)
		}
	}

	it('maps Android platform in getPlatformId to ANDROID_PHONE (16) and pairing id to 1', () => {
		expect(getPlatformId('Android')).toBe(String(proto.DeviceProps.PlatformType.ANDROID_PHONE))
		expect(getPlatformId('Chrome')).toBe(String(proto.DeviceProps.PlatformType.CHROME))
		expect(getCompanionPlatformId(Browsers.android('Lakiya-MD'))).toBe('1')
	})

	it('configures WEB UserAgent with webInfo and ANDROID_PHONE DeviceProps for Browsers.android', () => {
		const config = {
			...DEFAULT_CONNECTION_CONFIG,
			browser: Browsers.android('Lakiya-MD')
		}
		const payload = generateRegistrationNode(createCreds(), config)

		expect(payload.userAgent?.platform).toBe(proto.ClientPayload.UserAgent.Platform.WEB)
		expect(payload.webInfo).toBeTruthy()

		const deviceProps = proto.DeviceProps.decode(payload.devicePairingData!.deviceProps!)
		expect(deviceProps.os).toBe('Lakiya-MD')
		expect(deviceProps.platformType).toBe(proto.DeviceProps.PlatformType.ANDROID_PHONE)
	})

	it('also detects Android when passed as browser[0]', () => {
		const config = {
			...DEFAULT_CONNECTION_CONFIG,
			browser: ['Android', 'Lakiya-MD', '14'] as [string, string, string]
		}
		const payload = generateRegistrationNode(createCreds(), config)

		expect(payload.userAgent?.platform).toBe(proto.ClientPayload.UserAgent.Platform.WEB)
		expect(payload.webInfo).toBeTruthy()

		const deviceProps = proto.DeviceProps.decode(payload.devicePairingData!.deviceProps!)
		expect(deviceProps.platformType).toBe(proto.DeviceProps.PlatformType.ANDROID_PHONE)
	})
})

describe('ViewOnce normalization and media extraction', () => {
	it('unwraps nested ephemeral, viewOnceV2, and deviceSentMessage wrappers', () => {
		const wrapped: proto.IMessage = {
			deviceSentMessage: {
				destinationJid: '12345@s.whatsapp.net',
				message: {
					ephemeralMessage: {
						message: {
							viewOnceMessageV2: {
								message: {
									messageContextInfo: { deviceListMetadataVersion: 2 },
									imageMessage: {
										directPath: '/v/t62.15575-24/test.enc',
										mediaKey: randomBytes(32),
										mimetype: 'image/jpeg',
										viewOnce: true
									}
								}
							}
						}
					}
				}
			}
		}

		const normalized = normalizeMessageContent(wrapped)
		expect(getContentType(normalized)).toBe('imageMessage')
		expect(normalized?.imageMessage?.directPath).toBe('/v/t62.15575-24/test.enc')

		const extracted = extractMessageContent(wrapped)
		expect(extracted?.imageMessage?.viewOnce).toBe(true)
	})

	it('downloadMediaMessage accepts directPath without url', async () => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('stop-after-url'))
		try {
			await expect(
				downloadMediaMessage(
					{
						key: { id: 'msg1', remoteJid: '12345@s.whatsapp.net' },
						message: {
							viewOnceMessageV2: {
								message: {
									imageMessage: {
										directPath: '/v/t62.15575-24/direct-only.enc',
										mediaKey: randomBytes(32),
										mimetype: 'image/jpeg'
									}
								}
							}
						}
					},
					'buffer',
					{}
				)
			).rejects.toThrow('stop-after-url')

			expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('https://mmg.whatsapp.net/v/t62.15575-24/direct-only.enc')
		} finally {
			fetchSpy.mockRestore()
		}
	})
})

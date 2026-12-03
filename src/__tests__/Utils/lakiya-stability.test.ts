import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntiBanRateLimiter, DEFAULT_ANTI_BAN_CONFIG, SAFE_ANTI_BAN_CONFIG } from '../../Utils/anti-ban'
import { DEFAULT_AUTO_REACT_DELAY_MS, resolveAutoReactDelayMs } from '../../Utils/lakiya-connect'
import { makeKeyedMutex } from '../../Utils/make-mutex'
import { MessageDeduplicator, RequestCoalescer, resolvePerformanceProfile } from '../../Utils/performance'
import {
	computeReconnectDecision,
	normalizeCustomPairingCode,
	sanitizePairingPhoneNumber
} from '../../Utils/reconnect-policy'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'

describe('Lakiya Baileys stability, performance & anti-ban', () => {
	it('computes proper Zero-405 recovery decisions without wiping valid sessions', () => {
		const err405 = computeReconnectDecision({
			statusCode: 405,
			attempt: 0,
			maxAttempts: 10,
			randomFn: () => 0.5
		})
		expect(err405).toEqual({
			shouldReconnect: true,
			delayMs: 2000,
			nextAttempt: 1,
			clearRoutingInfo: true,
			refreshWaVersion: true
		})

		const loggedOut = computeReconnectDecision({ statusCode: 401, attempt: 0 })
		expect(loggedOut.shouldReconnect).toBe(false)
		expect(loggedOut.fatalReason).toContain('401')

		const restart = computeReconnectDecision({ statusCode: 515, attempt: 0 })
		expect(restart.shouldReconnect).toBe(true)
		expect(restart.delayMs).toBe(750)
	})

	it('sanitizes pairing numbers and validates custom 8-char codes', () => {
		expect(sanitizePairingPhoneNumber('+94 77 147 0396')).toBe('94771470396')
		expect(() => sanitizePairingPhoneNumber('123')).toThrow()
		expect(normalizeCustomPairingCode('la-kiya01')).toBe('LAKIYA01')
		expect(() => normalizeCustomPairingCode('short')).toThrow()
	})

	it('serializes concurrent operations per key in makeKeyedMutex without throwing', async () => {
		const keyed = makeKeyedMutex()
		let active = 0
		let peak = 0

		await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				keyed.mutex(i % 2 === 0 ? 'even' : 'odd', async () => {
					if (i % 2 === 0) {
						active++
						peak = Math.max(peak, active)
						await new Promise(resolve => setTimeout(resolve, 2))
						active--
					}
				})
			)
		)

		expect(peak).toBe(1)
	})

	it('reads and writes multi-file auth state concurrently cleanly', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'lakiya-auth-'))
		try {
			const { state, saveCreds } = await useMultiFileAuthState(dir)
			await saveCreds()
			await state.keys.set({
				session: {
					'user1@s.whatsapp.net': new Uint8Array([1, 2, 3])
				}
			})
			const loaded = await state.keys.get('session', ['user1@s.whatsapp.net'])
			expect(loaded['user1@s.whatsapp.net']).toBeDefined()
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('supports MessageDeduplicator forget-on-failure and RequestCoalescer', async () => {
		const dedup = new MessageDeduplicator(50, 10_000)
		expect(dedup.hasOrMark('a:1')).toBe(false)
		expect(dedup.hasOrMark('a:1')).toBe(true)
		dedup.forget('a:1')
		expect(dedup.hasOrMark('a:1')).toBe(false)
		dedup.destroy()

		const coalescer = new RequestCoalescer<number>()
		let invocations = 0
		const values = await Promise.all(
			Array.from({ length: 10 }, () =>
				coalescer.run('same-key', async () => {
					invocations++
					return 42
				})
			)
		)
		expect(invocations).toBe(1)
		expect(values).toEqual(Array(10).fill(42))
		expect(resolvePerformanceProfile('low-memory').dedupMax).toBe(600)
	})

	it('tracks AntiBanRateLimiter delays, burst cooldowns, and restriction pauses', async () => {
		const limiter = new AntiBanRateLimiter({
			enabled: true,
			minDelayMs: 5,
			maxDelayMs: 5,
			maxMessagesPerMinute: 100,
			burstLimit: 2,
			burstCooldownMs: 25,
			timelockCooldownMs: 5000,
			pauseOnTimelock: true
		})

		await limiter.beforeSend('a@s.whatsapp.net')
		await limiter.beforeSend('a@s.whatsapp.net')
		await limiter.beforeSend('b@s.whatsapp.net')

		const status = limiter.getStatus()
		expect(status.messagesInLastMinute).toBe(3)
		expect(status.totalThrottled).toBe(1)
		expect(status.totalDelayedMs).toBeGreaterThanOrEqual(40)

		limiter.notifyRestriction('SenderReachoutTimelocked', Date.now() + 3000)
		expect(limiter.getStatus().paused).toBe(true)
		limiter.clearRestriction()
		expect(limiter.getStatus().paused).toBe(false)

		expect(DEFAULT_ANTI_BAN_CONFIG.maxMessagesPerMinute).toBe(20)
		expect(SAFE_ANTI_BAN_CONFIG.maxMessagesPerMinute).toBe(12)
		expect(SAFE_ANTI_BAN_CONFIG.minDelayMs).toBe(2000)
		expect(DEFAULT_AUTO_REACT_DELAY_MS).toBe(8000)
		expect(resolveAutoReactDelayMs(5000, () => 0)).toBe(3500)
		expect(resolveAutoReactDelayMs(5000, () => 0.999999)).toBe(6500)
		expect(resolveAutoReactDelayMs(0)).toBe(0)
	})
})

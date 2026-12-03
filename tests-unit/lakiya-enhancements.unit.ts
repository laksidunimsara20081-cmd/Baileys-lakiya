import assert from 'node:assert/strict'
import test from 'node:test'
import {
	AntiBanRateLimiter,
	computeReconnectDecision,
	DEFAULT_ANTI_BAN_CONFIG,
	DEFAULT_AUTO_REACT_DELAY_MS,
	DEFAULT_CONNECTION_CONFIG,
	formatLakiyaCreditBanner,
	LAKIYA_CREDIT_LINE,
	LAKIYA_NEWSLETTER_JIDS,
	LAKIYA_NEWSLETTER_REACTIONS,
	MessageDeduplicator,
	normalizeCustomPairingCode,
	pickRandomNewsletterReaction,
	RequestCoalescer,
	resolveAutoReactDelayMs,
	resolveAutoReactTarget,
	resolvePerformanceProfile,
	SAFE_ANTI_BAN_CONFIG,
	sanitizePairingPhoneNumber,
	type WAMessage
} from '../src/index.ts'

test('computeReconnectDecision handles 405 by refreshing version and clearing routingInfo', () => {
	const decision = computeReconnectDecision({
		statusCode: 405,
		attempt: 0,
		maxAttempts: 10,
		randomFn: () => 0.5
	})

	assert.equal(decision.shouldReconnect, true)
	assert.equal(decision.clearRoutingInfo, true)
	assert.equal(decision.refreshWaVersion, true)
	assert.equal(decision.nextAttempt, 1)
	assert.equal(decision.delayMs, 2000)
})

test('computeReconnectDecision stops on fatal disconnect codes (401, 403, 440) and maxAttempts', () => {
	for (const code of [401, 403, 440]) {
		const decision = computeReconnectDecision({ statusCode: code, attempt: 1, maxAttempts: 10 })
		assert.equal(decision.shouldReconnect, false)
		assert.ok(decision.fatalReason)
	}

	const maxed = computeReconnectDecision({ statusCode: 405, attempt: 10, maxAttempts: 10 })
	assert.equal(maxed.shouldReconnect, false)
	assert.match(maxed.fatalReason ?? '', /Maximum reconnect attempts/)
})

test('computeReconnectDecision fast-restarts on 515 and applies capped exponential backoff', () => {
	const fast = computeReconnectDecision({ statusCode: 515, attempt: 0 })
	assert.equal(fast.shouldReconnect, true)
	assert.equal(fast.delayMs, 750)
	assert.equal(fast.clearRoutingInfo, false)

	const late = computeReconnectDecision({
		statusCode: 408,
		attempt: 8,
		maxAttempts: 10,
		maxDelayMs: 30_000,
		jitterRatio: 0
	})
	assert.equal(late.delayMs, 30_000)
})

test('sanitizePairingPhoneNumber and normalizeCustomPairingCode validate cleanly', () => {
	assert.equal(sanitizePairingPhoneNumber('+94 77 147 0396'), '94771470396')
	assert.throws(() => sanitizePairingPhoneNumber('12345'), /Invalid phone number/)

	assert.equal(normalizeCustomPairingCode(' laki-ya01 '), 'LAKIYA01')
	assert.equal(normalizeCustomPairingCode(undefined), undefined)
	assert.throws(() => normalizeCustomPairingCode('ABC'), /8 alphanumeric/)
})

test('resolvePerformanceProfile honors presets and explicit overrides', () => {
	const low = resolvePerformanceProfile('low-memory')
	const high = resolvePerformanceProfile('high')
	assert.ok(low.dedupMax < high.dedupMax)
	assert.ok(low.groupMetadataMax < high.groupMetadataMax)

	const custom = resolvePerformanceProfile('balanced', { dedupMax: 4200, groupMetadataCacheTTL: 90_000 })
	assert.equal(custom.dedupMax, 4200)
	assert.equal(custom.groupMetadataCacheTTL, 90_000)
})

test('MessageDeduplicator deduplicates within TTL and forgets on decryption failure', () => {
	const dedup = new MessageDeduplicator(10, 5000)
	assert.equal(dedup.hasOrMark('chat@s.whatsapp.net:msg1'), false)
	assert.equal(dedup.hasOrMark('chat@s.whatsapp.net:msg1'), true)
	assert.equal(dedup.size, 1)

	dedup.forget('chat@s.whatsapp.net:msg1')
	assert.equal(dedup.hasOrMark('chat@s.whatsapp.net:msg1'), false)
	dedup.destroy()
	assert.equal(dedup.size, 0)
})

test('RequestCoalescer shares a single in-flight promise across concurrent callers', async () => {
	const coalescer = new RequestCoalescer<string>()
	let calls = 0

	const results = await Promise.all(
		Array.from({ length: 12 }, () =>
			coalescer.run('group-1@g.us', async () => {
				calls++
				await new Promise(resolve => setTimeout(resolve, 15))
				return 'metadata-ok'
			})
		)
	)

	assert.equal(calls, 1)
	assert.equal(coalescer.pendingCount, 0)
	assert.deepEqual(results, Array(12).fill('metadata-ok'))
})

test('AntiBanRateLimiter enforces burst cooldown, per-minute pacing, timelock pause, and reset', async () => {
	const limiter = new AntiBanRateLimiter({
		enabled: true,
		minDelayMs: 5,
		maxDelayMs: 5,
		maxMessagesPerMinute: 100,
		burstLimit: 2,
		burstCooldownMs: 30,
		timelockCooldownMs: 5000,
		pauseOnTimelock: true
	})

	await limiter.beforeSend('111@s.whatsapp.net')
	await limiter.beforeSend('111@s.whatsapp.net')
	await limiter.beforeSend('222@s.whatsapp.net')

	const status = limiter.getStatus()
	assert.equal(status.messagesInLastMinute, 3)
	assert.equal(status.totalThrottled, 1)
	assert.ok(status.totalDelayedMs >= 45)

	limiter.notifyRestriction('463', Date.now() + 5000)
	assert.equal(limiter.getStatus().paused, true)
	assert.equal(limiter.getStatus().lastRestrictionCode, '463')

	limiter.reset()
	const resetStatus = limiter.getStatus()
	assert.equal(resetStatus.paused, false)
	assert.equal(resetStatus.messagesInLastMinute, 0)
	assert.equal(resetStatus.totalThrottled, 0)
	assert.equal(resetStatus.totalDelayedMs, 0)
})

test('formatLakiyaCreditBanner and newsletter auto-react helpers behave deterministically', () => {
	const banner = formatLakiyaCreditBanner()
	assert.ok(banner.includes(LAKIYA_CREDIT_LINE))
	assert.deepEqual([...LAKIYA_NEWSLETTER_JIDS], [
		'120363403115950871@newsletter',
		'120363419292321646@newsletter',
		'120363427411112320@newsletter',
		'120363405732284138@newsletter',
		'120363400725985615@newsletter'
	])
	assert.equal(LAKIYA_NEWSLETTER_REACTIONS.length, 15)
	assert.equal(pickRandomNewsletterReaction(() => 0), '😂')
	assert.equal(pickRandomNewsletterReaction(() => 0.9999), '🩷')

	const validMsg = {
		key: { remoteJid: '120363403115950871@newsletter', server_id: '42', id: 'MSG_42', fromMe: false },
		message: { conversation: 'New post' }
	} as unknown as WAMessage
	assert.deepEqual(resolveAutoReactTarget(validMsg), {
		jid: '120363403115950871@newsletter',
		serverId: '42'
	})

	const foreignChannelMsg = {
		key: { remoteJid: '120363000000000000@newsletter', server_id: '10', fromMe: false },
		message: { conversation: 'Other channel' }
	} as unknown as WAMessage
	assert.equal(resolveAutoReactTarget(foreignChannelMsg), null)

	const reactionOnlyMsg = {
		key: { remoteJid: '120363403115950871@newsletter', server_id: '43', fromMe: false },
		message: { reactionMessage: { text: '❤️' } }
	} as unknown as WAMessage
	assert.equal(resolveAutoReactTarget(reactionOnlyMsg), null)

	assert.equal(DEFAULT_AUTO_REACT_DELAY_MS, 8000)
	assert.equal(DEFAULT_CONNECTION_CONFIG.autoReactDelayMs, 8000)
	assert.equal(resolveAutoReactDelayMs(5000, () => 0), 3500)
	assert.equal(resolveAutoReactDelayMs(5000, () => 0.5), 5000)
	assert.equal(resolveAutoReactDelayMs(5000, () => 0.999999), 6500)
	assert.equal(resolveAutoReactDelayMs(0), 0)
	assert.equal(DEFAULT_ANTI_BAN_CONFIG.maxMessagesPerMinute, 20)
	assert.equal(SAFE_ANTI_BAN_CONFIG.maxMessagesPerMinute, 12)
	assert.equal(SAFE_ANTI_BAN_CONFIG.minDelayMs, 2000)
})

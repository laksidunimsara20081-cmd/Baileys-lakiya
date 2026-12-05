export interface AntiBanConfig {
	enabled: boolean
	minDelayMs: number
	maxDelayMs: number
	maxMessagesPerMinute: number
	burstLimit: number
	burstCooldownMs: number
	timelockCooldownMs: number
	pauseOnTimelock: boolean
}

export interface AntiBanStatus {
	enabled: boolean
	paused: boolean
	timelockedUntil: number | null
	remainingTimelockMs: number
	messagesInLastMinute: number
	maxMessagesPerMinute: number
	consecutiveBursts: number
	totalThrottled: number
	totalDelayedMs: number
	lastRestrictionCode?: string
}

/**
 * Default socket config applies moderate human pacing, per-minute capping,
 * burst cooldowns, and automatic timelock tracking to reduce WhatsApp ban risk.
 */
export const DEFAULT_ANTI_BAN_CONFIG: AntiBanConfig = {
	enabled: true,
	minDelayMs: 1000,
	maxDelayMs: 2500,
	maxMessagesPerMinute: 20,
	burstLimit: 5,
	burstCooldownMs: 6000,
	timelockCooldownMs: 120_000,
	pauseOnTimelock: true
}

/**
 * Recommended production preset for bots to mimic slow human pacing and minimize ban risk.
 */
export const SAFE_ANTI_BAN_CONFIG: AntiBanConfig = {
	enabled: true,
	minDelayMs: 2000,
	maxDelayMs: 4500,
	maxMessagesPerMinute: 50,
	burstLimit: 3,
	burstCooldownMs: 10_000,
	timelockCooldownMs: 180_000,
	pauseOnTimelock: true
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export class AntiBanRateLimiter {
	private config: AntiBanConfig
	private sendTimestamps: number[] = []
	private timelockedUntil: number | null = null
	private lastRestrictionCode?: string
	private consecutiveBursts = 0
	private lastSendAt = 0
	private lastRecipient?: string
	private totalThrottled = 0
	private totalDelayedMs = 0
	private queue: Promise<void> = Promise.resolve()

	constructor(config?: Partial<AntiBanConfig>) {
		this.config = {
			...DEFAULT_ANTI_BAN_CONFIG,
			...config
		}
	}

	updateConfig(config: Partial<AntiBanConfig>): void {
		this.config = {
			...this.config,
			...config
		}
	}

	/**
	 * Marks the account as temporarily restricted/timelocked (e.g. error 463 or reachout timelock).
	 */
	notifyRestriction(code: string, expiresAtMs?: number): void {
		this.lastRestrictionCode = code
		const now = Date.now()
		const target = expiresAtMs && expiresAtMs > now ? expiresAtMs : now + Math.max(5000, this.config.timelockCooldownMs)
		this.timelockedUntil = this.timelockedUntil ? Math.max(this.timelockedUntil, target) : target
	}

	clearRestriction(): void {
		this.timelockedUntil = null
		this.lastRestrictionCode = undefined
	}

	/**
	 * Applies human-like jitter delay, per-minute sliding-window pacing, burst cooldown,
	 * and timelock pause before sending an outgoing message.
	 */
	async beforeSend(jid?: string): Promise<void> {
		if (!this.config.enabled) {
			return
		}

		const run = async () => {
			let now = Date.now()
			const isNewRecipient = Boolean(jid && this.lastRecipient && jid !== this.lastRecipient)
			if (jid) {
				this.lastRecipient = jid
			}

			if (this.config.pauseOnTimelock && this.timelockedUntil && this.timelockedUntil > now) {
				const waitMs = Math.min(this.timelockedUntil - now, this.config.timelockCooldownMs)
				if (waitMs > 0) {
					this.totalThrottled++
					this.totalDelayedMs += waitMs
					await delay(waitMs)
					now = Date.now()
				}

				if (this.timelockedUntil && now >= this.timelockedUntil) {
					this.timelockedUntil = null
				}
			}

			// Prune timestamps older than 60s
			const windowStart = now - 60_000
			while (this.sendTimestamps.length > 0 && this.sendTimestamps[0]! <= windowStart) {
				this.sendTimestamps.shift()
			}

			if (this.config.maxMessagesPerMinute > 0 && this.sendTimestamps.length >= this.config.maxMessagesPerMinute) {
				const oldest = this.sendTimestamps[0]!
				const waitMs = Math.max(50, oldest + 60_000 - now)
				this.totalThrottled++
				this.totalDelayedMs += waitMs
				await delay(waitMs)
				now = Date.now()
				const updatedWindowStart = now - 60_000
				while (this.sendTimestamps.length > 0 && this.sendTimestamps[0]! <= updatedWindowStart) {
					this.sendTimestamps.shift()
				}
			}

			// Track consecutive back-to-back sends relative to the configured pacing delay
			const burstWindowMs = Math.max(1500, this.config.maxDelayMs + 1500)
			if (this.lastSendAt > 0 && now - this.lastSendAt < burstWindowMs) {
				this.consecutiveBursts++
			} else {
				this.consecutiveBursts = 1
			}

			if (
				this.config.burstLimit > 0 &&
				this.consecutiveBursts > this.config.burstLimit &&
				this.config.burstCooldownMs > 0
			) {
				this.totalThrottled++
				this.totalDelayedMs += this.config.burstCooldownMs
				await delay(this.config.burstCooldownMs)
				now = Date.now()
				this.consecutiveBursts = 1
			}

			if (this.config.maxDelayMs > 0 || this.config.minDelayMs > 0) {
				const min = Math.max(0, this.config.minDelayMs)
				const max = Math.max(min, this.config.maxDelayMs)
				const recipientExtra = isNewRecipient ? Math.round(min * 0.25) : 0
				const jitterMs = (min === max ? min : Math.floor(min + Math.random() * (max - min + 1))) + recipientExtra
				if (jitterMs > 0) {
					this.totalDelayedMs += jitterMs
					await delay(jitterMs)
					now = Date.now()
				}
			}

			this.lastSendAt = now
			this.sendTimestamps.push(now)
		}

		// Serialize pacing gate across concurrent sends so burst & per-minute counters are exact
		const next = this.queue.then(run, run)
		this.queue = next.catch(() => {})
		return next
	}

	getStatus(): AntiBanStatus {
		const now = Date.now()
		const windowStart = now - 60_000
		while (this.sendTimestamps.length > 0 && this.sendTimestamps[0]! <= windowStart) {
			this.sendTimestamps.shift()
		}

		const remainingTimelockMs = this.timelockedUntil && this.timelockedUntil > now ? this.timelockedUntil - now : 0

		return {
			enabled: this.config.enabled,
			paused: this.config.pauseOnTimelock && remainingTimelockMs > 0,
			timelockedUntil: remainingTimelockMs > 0 ? this.timelockedUntil : null,
			remainingTimelockMs,
			messagesInLastMinute: this.sendTimestamps.length,
			maxMessagesPerMinute: this.config.maxMessagesPerMinute,
			consecutiveBursts: this.consecutiveBursts,
			totalThrottled: this.totalThrottled,
			totalDelayedMs: this.totalDelayedMs,
			lastRestrictionCode: this.lastRestrictionCode
		}
	}

	reset(): void {
		this.sendTimestamps = []
		this.timelockedUntil = null
		this.lastRestrictionCode = undefined
		this.consecutiveBursts = 0
		this.lastSendAt = 0
		this.lastRecipient = undefined
		this.totalThrottled = 0
		this.totalDelayedMs = 0
	}
}

import { LRUCache } from 'lru-cache'

export type PerformanceMode = 'balanced' | 'high' | 'low-memory'

export interface PerformanceProfile {
	mode: PerformanceMode
	dedupMax: number
	dedupTTL: number
	groupMetadataMax: number
	groupMetadataCacheTTL: number
	userDevicesMaxKeys: number
	placeholderMaxKeys: number
	signalKeyCacheMaxKeys: number
	msgRetryMaxKeys: number
	callOfferMaxKeys: number
}

const PROFILES: Record<PerformanceMode, PerformanceProfile> = {
	balanced: {
		mode: 'balanced',
		dedupMax: 2000,
		dedupTTL: 30_000,
		groupMetadataMax: 500,
		groupMetadataCacheTTL: 300_000,
		userDevicesMaxKeys: 2000,
		placeholderMaxKeys: 1000,
		signalKeyCacheMaxKeys: 2000,
		msgRetryMaxKeys: 1000,
		callOfferMaxKeys: 500
	},
	high: {
		mode: 'high',
		dedupMax: 5000,
		dedupTTL: 45_000,
		groupMetadataMax: 1500,
		groupMetadataCacheTTL: 600_000,
		userDevicesMaxKeys: 5000,
		placeholderMaxKeys: 2500,
		signalKeyCacheMaxKeys: 5000,
		msgRetryMaxKeys: 2500,
		callOfferMaxKeys: 1000
	},
	'low-memory': {
		mode: 'low-memory',
		dedupMax: 600,
		dedupTTL: 15_000,
		groupMetadataMax: 150,
		groupMetadataCacheTTL: 120_000,
		userDevicesMaxKeys: 500,
		placeholderMaxKeys: 250,
		signalKeyCacheMaxKeys: 600,
		msgRetryMaxKeys: 300,
		callOfferMaxKeys: 150
	}
}

export const resolvePerformanceProfile = (
	mode: PerformanceMode = 'balanced',
	overrides?: Partial<Pick<PerformanceProfile, 'dedupMax' | 'dedupTTL' | 'groupMetadataCacheTTL'>>
): PerformanceProfile => {
	const base = PROFILES[mode] || PROFILES.balanced
	return {
		...base,
		dedupMax: overrides?.dedupMax && overrides.dedupMax > 0 ? overrides.dedupMax : base.dedupMax,
		dedupTTL: overrides?.dedupTTL && overrides.dedupTTL > 0 ? overrides.dedupTTL : base.dedupTTL,
		groupMetadataCacheTTL:
			overrides?.groupMetadataCacheTTL && overrides.groupMetadataCacheTTL > 0
				? overrides.groupMetadataCacheTTL
				: base.groupMetadataCacheTTL
	}
}

export class MessageDeduplicator {
	private cache: LRUCache<string, number>

	constructor(max = 2000, ttlMs = 30_000) {
		this.cache = new LRUCache<string, number>({
			max: Math.max(1, max),
			ttl: Math.max(1000, ttlMs),
			ttlAutopurge: true
		})
	}

	/**
	 * Returns true if the stanza key has already been seen inside the TTL window.
	 * Otherwise marks it seen and returns false.
	 */
	hasOrMark(key: string): boolean {
		if (!key) {
			return false
		}

		if (this.cache.has(key)) {
			return true
		}

		this.cache.set(key, Date.now())
		return false
	}

	forget(key: string): void {
		if (key) {
			this.cache.delete(key)
		}
	}

	get size(): number {
		return this.cache.size
	}

	clear(): void {
		this.cache.clear()
	}

	destroy(): void {
		this.cache.clear()
	}
}

/**
 * Coalesces concurrent async calls with the same key into a single in-flight promise
 * so redundant network IQs (such as simultaneous groupMetadata calls) only execute once.
 */
export class RequestCoalescer<T> {
	private inFlight = new Map<string, Promise<T>>()

	run(key: string, fn: () => Promise<T>): Promise<T> {
		const existing = this.inFlight.get(key)
		if (existing) {
			return existing
		}

		const promise = Promise.resolve()
			.then(fn)
			.finally(() => {
				if (this.inFlight.get(key) === promise) {
					this.inFlight.delete(key)
				}
			})

		this.inFlight.set(key, promise)
		return promise
	}

	get pendingCount(): number {
		return this.inFlight.size
	}

	clear(): void {
		this.inFlight.clear()
	}
}

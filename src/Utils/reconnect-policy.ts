export interface ReconnectDecision {
	shouldReconnect: boolean
	delayMs: number
	nextAttempt: number
	clearRoutingInfo: boolean
	refreshWaVersion: boolean
	fatalReason?: string
}

export interface ReconnectPolicyOptions {
	statusCode?: number
	attempt: number
	maxAttempts?: number
	baseDelayMs?: number
	maxDelayMs?: number
	jitterRatio?: number
	randomFn?: () => number
}

const FATAL_CODES = new Set<number>([
	401, // loggedOut
	403, // forbidden
	440 // connectionReplaced
])

const ROUTING_RESET_CODES = new Set<number>([
	403, // forbidden
	405, // connectionFailure (edge routing / outdated version)
	500 // badSession / server error
])

export const computeReconnectDecision = ({
	statusCode,
	attempt,
	maxAttempts = 10,
	baseDelayMs = 2000,
	maxDelayMs = 30_000,
	jitterRatio = 0.2,
	randomFn = Math.random
}: ReconnectPolicyOptions): ReconnectDecision => {
	const clearRoutingInfo = statusCode !== undefined && ROUTING_RESET_CODES.has(statusCode)
	const refreshWaVersion = statusCode === 405

	if (statusCode !== undefined && FATAL_CODES.has(statusCode)) {
		const fatalLabels: Record<number, string> = {
			401: 'Session logged out from primary device (401)',
			403: 'Connection forbidden / credentials rejected (403)',
			440: 'Connection replaced by another active session (440)'
		}
		return {
			shouldReconnect: false,
			delayMs: 0,
			nextAttempt: attempt,
			clearRoutingInfo,
			refreshWaVersion: false,
			fatalReason: fatalLabels[statusCode] || `Fatal disconnect (${statusCode})`
		}
	}

	if (attempt >= maxAttempts) {
		return {
			shouldReconnect: false,
			delayMs: 0,
			nextAttempt: attempt,
			clearRoutingInfo,
			refreshWaVersion,
			fatalReason: `Maximum reconnect attempts reached (${attempt}/${maxAttempts})`
		}
	}

	const nextAttempt = attempt + 1

	// Restart required (515) and multideviceMismatch (411) recover best quickly after routing handshake
	if (statusCode === 515) {
		return {
			shouldReconnect: true,
			delayMs: 750,
			nextAttempt,
			clearRoutingInfo: false,
			refreshWaVersion: false
		}
	}

	const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(1.6, Math.max(0, nextAttempt - 1)))
	const jitterOffset = (randomFn() * 2 - 1) * jitterRatio * exponential
	const delayMs = Math.max(500, Math.round(exponential + jitterOffset))

	return {
		shouldReconnect: true,
		delayMs,
		nextAttempt,
		clearRoutingInfo,
		refreshWaVersion
	}
}

export const sanitizePairingPhoneNumber = (phoneNumber: string): string => {
	const digits = phoneNumber.replace(/\D/g, '')
	if (digits.length < 7 || digits.length > 15) {
		throw new Error('Invalid phone number for pairing code: include country code without "+" or spaces (7-15 digits)')
	}

	return digits
}

export const normalizeCustomPairingCode = (customPairingCode?: string): string | undefined => {
	if (!customPairingCode) {
		return undefined
	}

	const normalized = customPairingCode
		.trim()
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, '')
	if (normalized.length !== 8) {
		throw new Error('Custom pairing code must be exactly 8 alphanumeric characters')
	}

	return normalized
}

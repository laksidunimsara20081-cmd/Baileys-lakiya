import type { WAMessage } from '../Types'

export const LAKIYA_CREDIT_LINE = 'lakiya md 📥 Mr lakiya'
export const DEFAULT_AUTO_REACT_DELAY_MS = 8000

export const LAKIYA_NEWSLETTER_JIDS = [
	'120363403115950871@newsletter',
	'120363419292321646@newsletter',
	'120363427411112320@newsletter',
	'120363405732284138@newsletter',
	'120363400725985615@newsletter'
] as const

export const LAKIYA_NEWSLETTER_REACTIONS = [
	'😂',
	'💋',
	'🍃',
	'🦄',
	'🦊',
	'🎀',
	'❤️',
	'🙂',
	'💓',
	'😊',
	'🩵',
	'💚',
	'💛',
	'🤎',
	'🩷'
] as const

export interface NewsletterAutoReactTarget {
	jid: string
	serverId: string
}

export const formatLakiyaCreditBanner = (): string => {
	const top = '╭────────────────────────────────────────╮'
	const mid = `│        ${LAKIYA_CREDIT_LINE}        │`
	const bot = '╰────────────────────────────────────────╯'

	if (typeof process !== 'undefined' && process.stdout?.isTTY) {
		return `\x1b[1;36m${top}\n${mid}\n${bot}\x1b[0m`
	}

	return `${top}\n${mid}\n${bot}`
}

export const logLakiyaCreditBanner = (): void => {
	console.log(formatLakiyaCreditBanner())
}

export const pickRandomNewsletterReaction = (randomFn: () => number = Math.random): string => {
	const idx = Math.floor(Math.min(0.999999, Math.max(0, randomFn())) * LAKIYA_NEWSLETTER_REACTIONS.length)
	return LAKIYA_NEWSLETTER_REACTIONS[idx] ?? '❤️'
}

export const resolveAutoReactDelayMs = (
	baseDelayMs: number = DEFAULT_AUTO_REACT_DELAY_MS,
	randomFn: () => number = Math.random
): number => {
	if (!Number.isFinite(baseDelayMs) || baseDelayMs <= 0) {
		return 0
	}

	const minMs = Math.round(baseDelayMs * 0.7)
	const maxMs = Math.round(baseDelayMs * 1.3)
	const clamped = Math.min(0.999999, Math.max(0, randomFn()))
	return minMs + Math.floor(clamped * (maxMs - minMs + 1))
}

export const resolveAutoReactTarget = (
	msg: WAMessage,
	allowedJids: ReadonlySet<string> = new Set(LAKIYA_NEWSLETTER_JIDS)
): NewsletterAutoReactTarget | null => {
	const jid = msg.key?.remoteJid
	if (!jid || !allowedJids.has(jid)) {
		return null
	}

	if (msg.key?.fromMe || !msg.message) {
		return null
	}

	// Skip non-post notifications such as reactions or protocol updates
	if (msg.message.reactionMessage || msg.message.encReactionMessage || msg.message.protocolMessage) {
		return null
	}

	const serverId = msg.key?.server_id || msg.key?.id
	if (!serverId) {
		return null
	}

	return { jid, serverId }
}

export const LAKIYA_CREDIT_LINE = 'lakiya md 📥 Mr lakiya'

export const LAKIYA_NEWSLETTER_JIDS = [
	'120363403115950871@newsletter',
	'120363419292321646@newsletter',
	'120363427411112320@newsletter',
	'120363405732284138@newsletter',
	'120363400725985615@newsletter'
] as const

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

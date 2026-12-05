import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { type Transform } from 'stream'
import { proto } from '../../WAProto/index.js'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	DownloadableMessage,
	ExternalAdReplyOptions,
	HydratedTemplateButtonOption,
	InteractiveCard,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MessageWithContextInfo,
	NativeFlowButton,
	RegularButton,
	RichResponseInlineLink,
	RichResponseSubMessageInput,
	WAMediaUpload,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WASendableProduct,
	WATextMessage
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary'
import {
	ensureAudioStickerProtoSupport,
	getAudioStickerInnerMessage,
	type MessageWithAudioSticker
} from './audio-sticker'
import { sha256 } from './crypto'
import { generateMessageIDV2, getKeyAuthor, unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'
import {
	downloadContentFromMessage,
	encryptedStream,
	generateThumbnail,
	getAudioDuration,
	getAudioWaveform,
	getRawMediaUploadData,
	type MediaDownloadOptions
} from './messages-media'
import { shouldIncludeReportingToken } from './reporting-utils'

type ExtractByKey<T, K extends PropertyKey> = T extends Record<K, any> ? T : never
type RequireKey<T, K extends keyof T> = T & {
	[P in K]-?: Exclude<T[P], null | undefined>
}

type WithKey<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? RequireKey<T, K> : never) : never

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	fileName?: string
	jpegThumbnail?: string
	mimetype?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
}

const MIMETYPE_MAP: { [T in MediaType]?: string } = {
	image: 'image/jpeg',
	video: 'video/mp4',
	document: 'application/pdf',
	audio: 'audio/ogg; codecs=opus',
	sticker: 'image/webp',
	'product-catalog-image': 'image/jpeg'
}

const MessageTypeProto = {
	image: WAProto.Message.ImageMessage,
	video: WAProto.Message.VideoMessage,
	audio: WAProto.Message.AudioMessage,
	sticker: WAProto.Message.StickerMessage,
	document: WAProto.Message.DocumentMessage
} as const

/**
 * Uses a regex to test whether the string contains a URL, and returns the URL if it does.
 * @param text eg. hello https://google.com
 * @returns the URL, eg. https://google.com
 */
export const extractUrlFromText = (text: string) => text.match(URL_REGEX)?.[0]

export const generateLinkPreviewIfRequired = async (
	text: string,
	getUrlInfo: MessageGenerationOptions['getUrlInfo'],
	logger: MessageGenerationOptions['logger']
) => {
	const url = extractUrlFromText(text)
	if (!!getUrlInfo && url) {
		try {
			const urlInfo = await getUrlInfo(url)
			return urlInfo
		} catch (error: any) {
			// ignore if fails
			logger?.warn({ trace: error.stack }, 'url generation failed')
		}
	}
}

const assertColor = async (color: any) => {
	let assertedColor
	if (typeof color === 'number') {
		assertedColor = color > 0 ? color : 0xffffffff + Number(color) + 1
	} else {
		let hex = color.trim().replace('#', '')
		if (hex.length <= 6) {
			hex = 'FF' + hex.padStart(6, '0')
		}

		assertedColor = parseInt(hex, 16)
		return assertedColor
	}
}

const populateNewsletterMediaMetadata = async (
	filePath: string,
	mediaType: (typeof MEDIA_KEYS)[number],
	uploadData: MediaUploadData,
	options: MessageContentGenerationOptions
) => {
	try {
		if ((mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined') {
			const { thumbnail, originalImageDimensions } = await generateThumbnail(filePath, mediaType, options)
			uploadData.jpegThumbnail = thumbnail
			if (!uploadData.width && originalImageDimensions) {
				uploadData.width = originalImageDimensions.width
				uploadData.height = originalImageDimensions.height
			}
		} else if (mediaType === 'audio' && typeof uploadData.seconds === 'undefined') {
			uploadData.seconds = await getAudioDuration(filePath)
		}

		if (mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined') {
			uploadData.waveform = await getAudioWaveform(filePath, options.logger)
		}
	} catch (error) {
		options.logger?.warn(
			{ trace: error instanceof Error ? error.stack : undefined },
			'failed to obtain extra newsletter media info'
		)
	}
}

export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
	options: MessageContentGenerationOptions
) => {
	const logger = options.logger

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	for (const key of MEDIA_KEYS) {
		if (key in message) {
			mediaType = key
		}
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const uploadData: MediaUploadData = {
		...message,
		media: (message as any)[mediaType]
	}
	delete (uploadData as any)[mediaType]
	const isNewsletter = !!options.jid && isJidNewsletter(options.jid)

	// check if cacheable + generate cache key
	const cacheableKey =
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		mediaType + ':' + (isNewsletter ? 'newsletter:' : 'normal:') + uploadData.media.url.toString()

	if (mediaType === 'document' && !uploadData.fileName) {
		uploadData.fileName = 'file'
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			const key = `${mediaType}Message`

			Object.assign(obj[key as keyof proto.Message]!, { ...uploadData, media: undefined })

			return obj
		}
	}

	if (isNewsletter) {
		logger?.info({ key: cacheableKey }, 'Preparing raw media for newsletter')
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(
			uploadData.media,
			options.mediaTypeOverride || mediaType,
			logger
		)

		let mediaUrl: string
		let directPath: string
		try {
			const fileSha256B64 = fileSha256.toString('base64')
			const uploadResult = await options.upload(filePath, {
				fileEncSha256B64: fileSha256B64,
				mediaType: options.mediaTypeOverride || mediaType,
				timeoutMs: options.mediaUploadTimeoutMs,
				newsletter: true
			})
			mediaUrl = uploadResult.mediaUrl
			directPath = uploadResult.directPath

			await populateNewsletterMediaMetadata(filePath, mediaType, uploadData, options)
		} finally {
			await fs.unlink(filePath).catch(() => {})
		}

		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: (MessageTypeProto as any)[mediaType].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				...uploadData,
				media: undefined
			})
		})

		if (uploadData.ptv) {
			obj.ptvMessage = obj.videoMessage
			delete obj.videoMessage
		}

		if (obj.stickerMessage) {
			obj.stickerMessage.stickerSentTs = Date.now()
		}

		if (cacheableKey) {
			logger?.debug({ cacheableKey }, 'set cache')
			await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
		}

		return obj
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	const requiresThumbnailComputation =
		(mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined'
	const requiresWaveformProcessing =
		mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined'
	const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true
	const requiresOriginalForSomeProcessing = requiresDurationComputation || requiresThumbnailComputation
	const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength } = await encryptedStream(
		uploadData.media,
		options.mediaTypeOverride || mediaType,
		{
			logger,
			saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
			opts: options.options
		}
	)

	const fileEncSha256B64 = fileEncSha256.toString('base64')
	const [{ mediaUrl, directPath }] = await Promise.all([
		(async () => {
			const result = await options.upload(encFilePath, {
				fileEncSha256B64,
				mediaType,
				timeoutMs: options.mediaUploadTimeoutMs
			})
			logger?.debug({ mediaType, cacheableKey }, 'uploaded media')
			return result
		})(),
		(async () => {
			try {
				if (requiresThumbnailComputation) {
					const { thumbnail, originalImageDimensions } = await generateThumbnail(
						originalFilePath!,
						mediaType as 'image' | 'video',
						options
					)
					uploadData.jpegThumbnail = thumbnail
					if (!uploadData.width && originalImageDimensions) {
						uploadData.width = originalImageDimensions.width
						uploadData.height = originalImageDimensions.height
						logger?.debug('set dimensions')
					}

					logger?.debug('generated thumbnail')
				}

				if (requiresDurationComputation) {
					uploadData.seconds = await getAudioDuration(originalFilePath!)
					logger?.debug('computed audio duration')
				}

				if (requiresWaveformProcessing) {
					uploadData.waveform = await getAudioWaveform(originalFilePath!, logger)
					logger?.debug('processed waveform')
				}

				if (requiresAudioBackground) {
					uploadData.backgroundArgb = await assertColor(options.backgroundColor)
					logger?.debug('computed backgroundColor audio status')
				}
			} catch (error) {
				logger?.warn({ trace: (error as any).stack }, 'failed to obtain extra info')
			}
		})()
	]).finally(async () => {
		try {
			await fs.unlink(encFilePath)
			if (originalFilePath) {
				await fs.unlink(originalFilePath)
			}

			logger?.debug('removed tmp files')
		} catch (error) {
			logger?.warn('failed to remove tmp file')
		}
	})

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: mediaUrl,
			directPath,
			mediaKey,
			fileEncSha256,
			fileSha256,
			fileLength,
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			media: undefined
		} as any)
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number) => {
	ephemeralExpiration = ephemeralExpiration || 0
	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/**
 * Generate forwarded message content like WA does
 * @param message the message to forward
 * @param options.forceForward will show the message as forwarded even if it is from you
 */
export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	const hasAudioStickerWrapper = (msg: WAMessageContent | null | undefined): boolean => {
		let cur = msg
		for (let i = 0; i < 5 && cur; i++) {
			if (getAudioStickerInnerMessage(cur)) {
				return true
			}

			const inner =
				cur.ephemeralMessage ||
				cur.viewOnceMessage ||
				cur.documentWithCaptionMessage ||
				cur.viewOnceMessageV2 ||
				cur.viewOnceMessageV2Extension ||
				cur.editedMessage ||
				cur.associatedChildMessage ||
				cur.groupStatusMessage ||
				cur.groupStatusMessageV2 ||
				cur.deviceSentMessage
			if (!inner) {
				break
			}

			cur = inner.message
		}

		return false
	}

	const isAudioSticker = hasAudioStickerWrapper(content)
	ensureAudioStickerProtoSupport()

	// hacky copy
	content = normalizeMessageContent(content)
	content = proto.Message.decode(proto.Message.encode(content!).finish())

	let key = Object.keys(content)[0] as keyof proto.IMessage

	let score = (content?.[key] as { contextInfo: proto.IContextInfo })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1
	if (key === 'conversation') {
		content.extendedTextMessage = { text: content[key] }
		delete content.conversation

		key = 'extendedTextMessage'
	}

	const key_ = content?.[key] as { contextInfo: proto.IContextInfo }
	if (score > 0) {
		key_.contextInfo = { forwardingScore: score, isForwarded: true }
	} else {
		key_.contextInfo = {}
	}

	if (isAudioSticker) {
		const wrapped: MessageWithAudioSticker = {
			audioStickerMessage: { message: content }
		}
		return wrapped
	}

	return content
}

export const hasNonNullishProperty = <K extends PropertyKey>(
	message: AnyMessageContent,
	key: K
): message is ExtractByKey<AnyMessageContent, K> => {
	return (
		typeof message === 'object' &&
		message !== null &&
		key in message &&
		(message as any)[key] !== null &&
		(message as any)[key] !== undefined
	)
}

function hasOptionalProperty<T, K extends PropertyKey>(obj: T, key: K): obj is WithKey<T, K> {
	return typeof obj === 'object' && obj !== null && key in obj && (obj as any)[key] !== null
}

const CODE_KEYWORDS = new Set([
	'const',
	'let',
	'var',
	'function',
	'return',
	'if',
	'else',
	'for',
	'while',
	'do',
	'switch',
	'case',
	'break',
	'continue',
	'default',
	'import',
	'export',
	'from',
	'as',
	'async',
	'await',
	'try',
	'catch',
	'finally',
	'throw',
	'new',
	'class',
	'extends',
	'implements',
	'interface',
	'type',
	'enum',
	'public',
	'private',
	'protected',
	'readonly',
	'static',
	'def',
	'lambda',
	'pass',
	'None',
	'True',
	'False',
	'true',
	'false',
	'null',
	'undefined',
	'fn',
	'mut',
	'pub',
	'struct',
	'impl',
	'match',
	'func',
	'package',
	'go',
	'defer',
	'void',
	'int',
	'string',
	'bool',
	'boolean',
	'number',
	'this',
	'super',
	'in',
	'of'
])

const CODE_TOKEN_REGEX =
	/(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b(?=\s*\()|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g

export const tokenizeCode = (
	code: string,
	language?: string
): proto.AIRichResponseCodeMetadata.IAIRichResponseCodeBlock[] => {
	void language
	const Highlight = proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType
	const blocks: proto.AIRichResponseCodeMetadata.IAIRichResponseCodeBlock[] = []
	let lastIndex = 0

	CODE_TOKEN_REGEX.lastIndex = 0
	for (const match of code.matchAll(CODE_TOKEN_REGEX)) {
		const token = match[0]
		const index = match.index ?? 0
		if (index > lastIndex) {
			blocks.push({
				highlightType: Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT,
				codeContent: code.slice(lastIndex, index)
			})
		}

		let highlightType = Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT
		if (token.startsWith('//') || token.startsWith('/*') || token.startsWith('#')) {
			highlightType = Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT
		} else if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) {
			highlightType = Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING
		} else if (/^\d/.test(token)) {
			highlightType = Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_NUMBER
		} else if (CODE_KEYWORDS.has(token)) {
			highlightType = Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD
		} else if (
			code[index + token.length] === '(' ||
			/^\s*\(/.test(code.slice(index + token.length, index + token.length + 8))
		) {
			highlightType = Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_METHOD
		}

		blocks.push({ highlightType, codeContent: token })
		lastIndex = index + token.length
	}

	if (lastIndex < code.length) {
		blocks.push({
			highlightType: Highlight.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT,
			codeContent: code.slice(lastIndex)
		})
	}

	return blocks
}

const buildNativeFlowButtons = (
	buttons: NativeFlowButton[]
): proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton[] => {
	return buttons.map(button => {
		if (!('text' in button)) {
			return button
		}

		if ('sections' in button) {
			return {
				name: 'single_select',
				buttonParamsJson: JSON.stringify({
					title: button.text,
					sections: button.sections,
					...(button.icon ? { icon: button.icon } : {})
				})
			}
		}

		if ('call' in button) {
			return {
				name: 'cta_call',
				buttonParamsJson: JSON.stringify({
					display_text: button.text,
					phone_number: button.call,
					...(button.icon ? { icon: button.icon } : {})
				})
			}
		}

		if ('copy' in button) {
			return {
				name: 'cta_copy',
				buttonParamsJson: JSON.stringify({
					display_text: button.text,
					copy_code: button.copy,
					...(button.id ? { id: button.id } : {}),
					...(button.icon ? { icon: button.icon } : {})
				})
			}
		}

		if ('url' in button) {
			return {
				name: 'cta_url',
				buttonParamsJson: JSON.stringify({
					display_text: button.text,
					url: button.url,
					merchant_url: button.merchantUrl ?? button.url,
					...(button.useWebview ? { webview_interaction: true } : {}),
					...(button.icon ? { icon: button.icon } : {})
				})
			}
		}

		return {
			name: 'quick_reply',
			buttonParamsJson: JSON.stringify({
				display_text: button.text,
				id: button.id,
				...(button.icon ? { icon: button.icon } : {})
			})
		}
	})
}

const buildNativeFlowParamsJson = (opts: {
	optionText?: string
	optionTitle?: string
	offerText?: string
	offerCode?: string
	offerUrl?: string
	offerExpiration?: number | Date
}): string | undefined => {
	const params: Record<string, unknown> = {}

	if (opts.optionText) {
		params.bottom_sheet = {
			in_thread_buttons_limit: 0,
			list_title: opts.optionTitle ?? opts.optionText,
			button_title: opts.optionText
		}
	}

	if (opts.offerText) {
		const exp = opts.offerExpiration instanceof Date ? opts.offerExpiration.getTime() : opts.offerExpiration
		params.limited_time_offer = {
			text: opts.offerText,
			...(opts.offerCode ? { copy_code: opts.offerCode } : {}),
			...(opts.offerUrl ? { url: opts.offerUrl } : {}),
			...(typeof exp === 'number' ? { expiration_time: exp } : {})
		}
	}

	return Object.keys(params).length ? JSON.stringify(params) : undefined
}

type InteractiveMediaInput = {
	title?: string
	subtitle?: string
	image?: WAMediaUpload
	video?: WAMediaUpload
	document?: WAMediaUpload
	mimetype?: string
	fileName?: string
	gifPlayback?: boolean
	location?: proto.Message.ILocationMessage
	product?: WASendableProduct
	businessOwnerJid?: string
}

const buildInteractiveHeader = async (
	input: InteractiveMediaInput,
	options: MessageContentGenerationOptions
): Promise<proto.Message.InteractiveMessage.IHeader> => {
	const header: proto.Message.InteractiveMessage.IHeader = {
		hasMediaAttachment: false
	}
	if (input.title) {
		header.title = input.title
	}

	if (input.subtitle) {
		header.subtitle = input.subtitle
	}

	if (input.image) {
		const { imageMessage } = await prepareWAMessageMedia({ image: input.image }, options)
		header.imageMessage = imageMessage
		header.hasMediaAttachment = true
	} else if (input.video) {
		const { videoMessage } = await prepareWAMessageMedia(
			{ video: input.video, gifPlayback: input.gifPlayback },
			options
		)
		header.videoMessage = videoMessage
		header.hasMediaAttachment = true
	} else if (input.document) {
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: input.document,
				mimetype: input.mimetype || MIMETYPE_MAP.document!,
				fileName: input.fileName
			},
			options
		)
		header.documentMessage = documentMessage
		header.hasMediaAttachment = true
	} else if (input.location) {
		header.locationMessage = WAProto.Message.LocationMessage.create(input.location)
		header.hasMediaAttachment = true
	} else if (input.product) {
		const { imageMessage } = await prepareWAMessageMedia({ image: input.product.productImage }, options)
		header.productMessage = WAProto.Message.ProductMessage.create({
			businessOwnerJid: input.businessOwnerJid,
			product: {
				...input.product,
				productImage: imageMessage
			}
		})
		header.hasMediaAttachment = true
	}

	return header
}

const buildInteractiveFooter = async (
	footerText: string | undefined,
	audioFooter: WAMediaUpload | undefined,
	options: MessageContentGenerationOptions
): Promise<proto.Message.InteractiveMessage.IFooter | undefined> => {
	if (!footerText && !audioFooter) {
		return undefined
	}

	const footer: proto.Message.InteractiveMessage.IFooter = {
		hasMediaAttachment: false
	}
	if (footerText) {
		footer.text = footerText
	}

	if (audioFooter) {
		const { audioMessage } = await prepareWAMessageMedia({ audio: audioFooter, ptt: false }, options)
		footer.audioMessage = audioMessage
		footer.hasMediaAttachment = true
	}

	return footer
}

const buildSingleInteractiveMessage = async (
	input:
		| InteractiveCard
		| (InteractiveMediaInput & {
				caption?: string
				text?: string
				body?: string
				footer?: string
				audioFooter?: WAMediaUpload
				optionText?: string
				optionTitle?: string
				offerText?: string
				offerCode?: string
				offerUrl?: string
				offerExpiration?: number | Date
				nativeFlow: NativeFlowButton[]
		  }),
	options: MessageContentGenerationOptions
): Promise<proto.Message.IInteractiveMessage> => {
	const [header, footer] = await Promise.all([
		buildInteractiveHeader(input, options),
		buildInteractiveFooter(input.footer, input.audioFooter, options)
	])

	const bodyText = input.caption ?? input.text ?? input.body
	const messageParamsJson = buildNativeFlowParamsJson(input)
	const interactive: proto.Message.IInteractiveMessage = {
		header,
		nativeFlowMessage: {
			buttons: buildNativeFlowButtons(input.nativeFlow),
			messageVersion: 1,
			...(messageParamsJson ? { messageParamsJson } : {})
		}
	}

	if (bodyText !== undefined) {
		interactive.body = { text: bodyText }
	}

	if (footer) {
		interactive.footer = footer
	}

	return interactive
}

const buildButtonsMessage = async (
	input: {
		buttons: RegularButton[]
		text?: string
		caption?: string
		title?: string
		footer?: string
		headerType?: proto.Message.ButtonsMessage.HeaderType
		image?: WAMediaUpload
		video?: WAMediaUpload
		document?: WAMediaUpload
		mimetype?: string
		fileName?: string
		gifPlayback?: boolean
		location?: proto.Message.ILocationMessage
	},
	options: MessageContentGenerationOptions
): Promise<proto.Message.IButtonsMessage> => {
	const HeaderType = proto.Message.ButtonsMessage.HeaderType
	const ButtonType = proto.Message.ButtonsMessage.Button.Type
	const mappedButtons: proto.Message.ButtonsMessage.IButton[] = input.buttons.map(btn => {
		if (!('text' in btn)) {
			return btn
		}

		if ('sections' in btn) {
			return {
				buttonId: btn.text,
				buttonText: { displayText: btn.text },
				type: ButtonType.NATIVE_FLOW,
				nativeFlowInfo: {
					name: 'single_select',
					paramsJson: JSON.stringify({
						title: btn.text,
						sections: btn.sections
					})
				}
			}
		}

		return {
			buttonId: btn.id,
			buttonText: { displayText: btn.text },
			type: ButtonType.RESPONSE
		}
	})

	const buttonsMessage: proto.Message.IButtonsMessage = {
		contentText: input.caption ?? input.text ?? '',
		footerText: input.footer,
		buttons: mappedButtons,
		headerType: input.headerType ?? HeaderType.EMPTY
	}

	if (input.image) {
		const { imageMessage } = await prepareWAMessageMedia({ image: input.image }, options)
		buttonsMessage.imageMessage = imageMessage
		buttonsMessage.headerType = input.headerType ?? HeaderType.IMAGE
	} else if (input.video) {
		const { videoMessage } = await prepareWAMessageMedia(
			{ video: input.video, gifPlayback: input.gifPlayback },
			options
		)
		buttonsMessage.videoMessage = videoMessage
		buttonsMessage.headerType = input.headerType ?? HeaderType.VIDEO
	} else if (input.document) {
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: input.document,
				mimetype: input.mimetype || MIMETYPE_MAP.document!,
				fileName: input.fileName
			},
			options
		)
		buttonsMessage.documentMessage = documentMessage
		buttonsMessage.headerType = input.headerType ?? HeaderType.DOCUMENT
	} else if (input.location) {
		buttonsMessage.locationMessage = WAProto.Message.LocationMessage.create(input.location)
		buttonsMessage.headerType = input.headerType ?? HeaderType.LOCATION
	} else if (input.title) {
		buttonsMessage.text = input.title
		buttonsMessage.headerType = input.headerType ?? HeaderType.TEXT
	}

	return buttonsMessage
}

const buildHydratedTemplateMessage = async (
	input: {
		templateButtons: HydratedTemplateButtonOption[]
		title?: string
		text?: string
		caption?: string
		footer?: string
		templateId?: string
		image?: WAMediaUpload
		video?: WAMediaUpload
		document?: WAMediaUpload
		mimetype?: string
		fileName?: string
		gifPlayback?: boolean
		location?: proto.Message.ILocationMessage
	},
	options: MessageContentGenerationOptions
): Promise<proto.Message.ITemplateMessage> => {
	const hydratedButtons: proto.IHydratedTemplateButton[] = input.templateButtons.map((btn, idx) => {
		if (!('text' in btn)) {
			return { index: btn.index ?? idx + 1, ...btn }
		}

		const index = btn.index ?? idx + 1
		if ('url' in btn) {
			return {
				index,
				urlButton: {
					displayText: btn.text,
					url: btn.url,
					...(btn.webviewPresentation ? { webviewPresentation: btn.webviewPresentation } : {})
				}
			}
		}

		if ('call' in btn) {
			return {
				index,
				callButton: {
					displayText: btn.text,
					phoneNumber: btn.call
				}
			}
		}

		return {
			index,
			quickReplyButton: {
				displayText: btn.text,
				id: btn.id
			}
		}
	})

	const hydrated: proto.Message.TemplateMessage.IHydratedFourRowTemplate = {
		hydratedContentText: input.caption ?? input.text ?? '',
		hydratedFooterText: input.footer,
		hydratedButtons,
		templateId: input.templateId
	}

	if (input.image) {
		const { imageMessage } = await prepareWAMessageMedia({ image: input.image }, options)
		hydrated.imageMessage = imageMessage
	} else if (input.video) {
		const { videoMessage } = await prepareWAMessageMedia(
			{ video: input.video, gifPlayback: input.gifPlayback },
			options
		)
		hydrated.videoMessage = videoMessage
	} else if (input.document) {
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: input.document,
				mimetype: input.mimetype || MIMETYPE_MAP.document!,
				fileName: input.fileName
			},
			options
		)
		hydrated.documentMessage = documentMessage
	} else if (input.location) {
		hydrated.locationMessage = WAProto.Message.LocationMessage.create(input.location)
	} else if (input.title) {
		hydrated.hydratedTitleText = input.title
	}

	return {
		hydratedTemplate: hydrated,
		hydratedFourRowTemplate: hydrated,
		templateId: input.templateId
	}
}

const buildRichResponseSubmessages = (items: RichResponseSubMessageInput[]): proto.IAIRichResponseSubMessage[] => {
	const SubType = proto.AIRichResponseSubMessageType
	return items.map(item => {
		if ('code' in item) {
			return {
				messageType: SubType.AI_RICH_RESPONSE_CODE,
				codeMetadata: {
					codeLanguage: item.language,
					codeBlocks: item.code
				}
			}
		}

		if ('table' in item) {
			return {
				messageType: SubType.AI_RICH_RESPONSE_TABLE,
				tableMetadata: {
					title: item.title,
					rows: item.table
				}
			}
		}

		if ('text' in item) {
			return {
				messageType: SubType.AI_RICH_RESPONSE_TEXT,
				messageText: item.text
			}
		}

		return item
	})
}

const buildExternalAdReply = (ext: ExternalAdReplyOptions): proto.ContextInfo.IExternalAdReplyInfo => ({
	title: ext.title,
	body: ext.body,
	mediaType: ext.mediaType ?? proto.ContextInfo.ExternalAdReplyInfo.MediaType.IMAGE,
	thumbnail: ext.thumbnail,
	thumbnailUrl: ext.thumbnailUrl ?? ext.url,
	mediaUrl: ext.mediaUrl ?? ext.url,
	sourceUrl: ext.sourceUrl ?? ext.url,
	renderLargerThumbnail: ext.largeThumbnail ?? ext.renderLargerThumbnail ?? false,
	showAdAttribution: ext.showAdAttribution ?? true,
	containsAutoReply: ext.containsAutoReply,
	sourceApp: ext.sourceApp
})

const getFirstMessageContentKey = (
	m: WAMessageContent
): Extract<keyof proto.IMessage, MessageWithContextInfo> | undefined => {
	for (const k of Object.keys(m)) {
		if (k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage') {
			return k as Extract<keyof proto.IMessage, MessageWithContextInfo>
		}
	}

	return undefined
}

const mergeContextInfo = (m: WAMessageContent, patch: Partial<proto.IContextInfo>) => {
	const messageType = getFirstMessageContentKey(m)
	if (!messageType) {
		return
	}

	const target = m[messageType] as { contextInfo?: proto.IContextInfo } | undefined
	if (target && typeof target === 'object') {
		target.contextInfo = { ...(target.contextInfo || {}), ...patch }
	}
}

const wrapMessageWithFutureProof = (
	m: WAMessageContent,
	wrapperKey:
		| 'viewOnceMessage'
		| 'viewOnceMessageV2'
		| 'viewOnceMessageV2Extension'
		| 'ephemeralMessage'
		| 'lottieStickerMessage'
		| 'groupStatusMessageV2'
): WAMessageContent => {
	const { messageContextInfo, ...inner } = m
	const wrapped: WAMessageContent = {
		[wrapperKey]: { message: inner }
	}
	if (messageContextInfo) {
		wrapped.messageContextInfo = messageContextInfo
	}

	return wrapped
}

const WRAPPER_FLAG_KEYS = [
	'raw',
	'ephemeral',
	'viewOnce',
	'viewOnceV2',
	'viewOnceV2Extension',
	'isLottie',
	'groupStatus',
	'ai',
	'secureMetaServiceLabel',
	'externalAdReply'
] as const

const stripWrapperFlags = <T extends Record<string, unknown>>(obj: T): proto.IMessage => {
	const clone: Record<string, unknown> = { ...obj }
	for (const key of WRAPPER_FLAG_KEYS) {
		delete clone[key]
	}

	return clone as unknown as proto.IMessage
}

export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	let m: WAMessageContent = {}
	if (hasNonNullishProperty(message, 'raw')) {
		m = stripWrapperFlags(message as unknown as Record<string, unknown>)
	} else if (hasNonNullishProperty(message, 'cards')) {
		const [header, footer, builtCards] = await Promise.all([
			buildInteractiveHeader({ title: message.title, subtitle: message.subtitle }, options),
			buildInteractiveFooter(message.footer, message.audioFooter, options),
			Promise.all(message.cards.map(card => buildSingleInteractiveMessage(card, options)))
		])

		const bodyText = message.caption ?? message.text ?? message.body
		const interactive: proto.Message.IInteractiveMessage = {
			header,
			carouselMessage: {
				cards: builtCards,
				messageVersion: 1,
				carouselCardType:
					message.carouselCardType ?? proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType.HSCROLL_CARDS
			}
		}

		if (bodyText !== undefined) {
			interactive.body = { text: bodyText }
		}

		if (footer) {
			interactive.footer = footer
		}

		if (message.interactiveAsTemplate) {
			m.templateMessage = { interactiveMessageTemplate: interactive }
		} else {
			m.interactiveMessage = interactive
		}
	} else if (hasNonNullishProperty(message, 'nativeFlow')) {
		const interactive = await buildSingleInteractiveMessage(message, options)
		if (message.interactiveAsTemplate) {
			m.templateMessage = { interactiveMessageTemplate: interactive }
		} else {
			m.interactiveMessage = interactive
		}
	} else if (hasNonNullishProperty(message, 'buttons')) {
		m.buttonsMessage = await buildButtonsMessage(message, options)
	} else if (hasNonNullishProperty(message, 'templateButtons')) {
		m.templateMessage = await buildHydratedTemplateMessage(message, options)
	} else if (hasNonNullishProperty(message, 'sections')) {
		m.listMessage = {
			title: message.title,
			description: message.text ?? message.description ?? '',
			buttonText: message.buttonText ?? 'Menu',
			footerText: message.footer,
			listType: message.listType ?? proto.Message.ListMessage.ListType.SINGLE_SELECT,
			sections: message.sections.map(section => ({
				title: section.title,
				rows: section.rows.map(row => ({
					title: row.title,
					description: row.description,
					rowId: row.rowId ?? row.id ?? ''
				}))
			}))
		}
	} else if (hasNonNullishProperty(message, 'flowReply')) {
		m.interactiveResponseMessage = {
			body: {
				text: message.flowReply.text,
				format: message.flowReply.format ?? proto.Message.InteractiveResponseMessage.Body.Format.DEFAULT
			},
			nativeFlowResponseMessage: {
				name: message.flowReply.name,
				paramsJson: message.flowReply.paramsJson,
				version: message.flowReply.version ?? 3
			}
		}
	} else if (hasNonNullishProperty(message, 'richResponse')) {
		m.richResponseMessage = {
			messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
			submessages: message.submessages ?? buildRichResponseSubmessages(message.richResponse)
		}
		if (message.disclaimerText) {
			m.messageContextInfo = {
				botMetadata: { messageDisclaimerText: message.disclaimerText }
			}
		}
	} else if (hasNonNullishProperty(message, 'code')) {
		const SubType = proto.AIRichResponseSubMessageType
		const submessages: proto.IAIRichResponseSubMessage[] = []
		if (message.headerText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.headerText })
		}

		if (message.contentText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.contentText })
		}

		submessages.push({
			messageType: SubType.AI_RICH_RESPONSE_CODE,
			codeMetadata: {
				codeLanguage: message.language,
				codeBlocks: tokenizeCode(message.code, message.language)
			}
		})
		if (message.footerText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.footerText })
		}

		m.richResponseMessage = {
			messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
			submessages
		}
		if (message.disclaimerText) {
			m.messageContextInfo = {
				botMetadata: { messageDisclaimerText: message.disclaimerText }
			}
		}
	} else if (hasNonNullishProperty(message, 'table')) {
		const SubType = proto.AIRichResponseSubMessageType
		const submessages: proto.IAIRichResponseSubMessage[] = []
		if (message.headerText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.headerText })
		}

		if (message.contentText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.contentText })
		}

		submessages.push({
			messageType: SubType.AI_RICH_RESPONSE_TABLE,
			tableMetadata: {
				title: message.title,
				rows: message.table.map((items, idx) => ({
					isHeading: !message.noHeading && idx === 0,
					items
				}))
			}
		})
		if (message.footerText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.footerText })
		}

		m.richResponseMessage = {
			messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
			submessages
		}
		if (message.disclaimerText) {
			m.messageContextInfo = {
				botMetadata: { messageDisclaimerText: message.disclaimerText }
			}
		}
	} else if (hasNonNullishProperty(message, 'links')) {
		const SubType = proto.AIRichResponseSubMessageType
		const submessages: proto.IAIRichResponseSubMessage[] = []
		if (message.headerText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.headerText })
		}

		if (message.contentText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.contentText })
		}

		const linksText = (message.links as RichResponseInlineLink[])
			.map(link => (link.title ? `${link.text} — ${link.title}\n${link.url}` : `${link.text}\n${link.url}`))
			.join('\n')
		submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: linksText })
		if (message.footerText) {
			submessages.push({ messageType: SubType.AI_RICH_RESPONSE_TEXT, messageText: message.footerText })
		}

		m.richResponseMessage = {
			messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
			submessages
		}
		if (message.disclaimerText) {
			m.messageContextInfo = {
				botMetadata: { messageDisclaimerText: message.disclaimerText }
			}
		}
	} else if (hasNonNullishProperty(message, 'paymentInviteServiceType')) {
		m.paymentInviteMessage = {
			serviceType: message.paymentInviteServiceType,
			expiryTimestamp: message.expiryTimestamp
		}
	} else if (hasNonNullishProperty(message, 'requestPaymentFrom')) {
		m.requestPaymentMessage = {
			requestFrom: message.requestPaymentFrom,
			amount1000: message.amount1000,
			currencyCodeIso4217: message.currencyCode || 'USD',
			expiryTimestamp: message.expiryTimestamp,
			noteMessage: message.text ? { extendedTextMessage: { text: message.text } } : undefined
		}
	} else if (hasNonNullishProperty(message, 'orderText')) {
		m.orderMessage = {
			message: message.orderText,
			thumbnail: message.thumbnail,
			orderTitle: message.orderTitle,
			itemCount: message.itemCount ?? 1,
			sellerJid: message.sellerJid,
			token: message.token,
			totalAmount1000: message.totalAmount1000,
			totalCurrencyCode: message.totalCurrencyCode
		}
	} else if (hasNonNullishProperty(message, 'invoiceNote')) {
		const invoice: proto.Message.IInvoiceMessage = { note: message.invoiceNote }
		if (message.image) {
			const { imageMessage } = await prepareWAMessageMedia({ image: message.image }, options)
			invoice.attachmentType = proto.Message.InvoiceMessage.AttachmentType.IMAGE
			invoice.attachmentMimetype = imageMessage?.mimetype
			invoice.attachmentDirectPath = imageMessage?.directPath
			invoice.attachmentMediaKey = imageMessage?.mediaKey
			invoice.attachmentMediaKeyTimestamp = imageMessage?.mediaKeyTimestamp
			invoice.attachmentFileSha256 = imageMessage?.fileSha256
			invoice.attachmentFileEncSha256 = imageMessage?.fileEncSha256
			invoice.attachmentJpegThumbnail = imageMessage?.jpegThumbnail
		}

		m.invoiceMessage = invoice
	} else if (hasNonNullishProperty(message, 'text')) {
		const extContent = { text: message.text } as WATextMessage

		let urlInfo = message.linkPreview
		if (typeof urlInfo === 'undefined') {
			urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
		}

		if (urlInfo) {
			extContent.matchedText = urlInfo['matched-text']
			extContent.jpegThumbnail = urlInfo.jpegThumbnail
			extContent.description = urlInfo.description
			extContent.title = urlInfo.title
			extContent.previewType = 0

			const img = urlInfo.highQualityThumbnail
			if (img) {
				extContent.thumbnailDirectPath = img.directPath
				extContent.mediaKey = img.mediaKey
				extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
				extContent.thumbnailWidth = img.width
				extContent.thumbnailHeight = img.height
				extContent.thumbnailSha256 = img.fileSha256
				extContent.thumbnailEncSha256 = img.fileEncSha256
			}
		}

		if (options.backgroundColor) {
			extContent.backgroundArgb = await assertColor(options.backgroundColor)
		}

		if (options.font) {
			extContent.font = options.font
		}

		m.extendedTextMessage = extContent
	} else if (hasNonNullishProperty(message, 'contacts')) {
		const contactLen = message.contacts.contacts.length
		if (!contactLen) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contactLen === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(message.contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(message.contacts)
		}
	} else if (hasNonNullishProperty(message, 'location')) {
		m.locationMessage = WAProto.Message.LocationMessage.create(message.location)
	} else if (hasNonNullishProperty(message, 'react')) {
		if (!message.react.senderTimestampMs) {
			message.react.senderTimestampMs = Date.now()
		}

		m.reactionMessage = WAProto.Message.ReactionMessage.create(message.react)
	} else if (hasNonNullishProperty(message, 'delete')) {
		m.protocolMessage = {
			key: message.delete,
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if (hasNonNullishProperty(message, 'forward')) {
		m = generateForwardMessageContent(message.forward, message.force)
	} else if (hasNonNullishProperty(message, 'disappearingMessagesInChat')) {
		const exp =
			typeof message.disappearingMessagesInChat === 'boolean'
				? message.disappearingMessagesInChat
					? WA_DEFAULT_EPHEMERAL
					: 0
				: message.disappearingMessagesInChat
		m = prepareDisappearingMessageSettingContent(exp)
	} else if (hasNonNullishProperty(message, 'groupInvite')) {
		m.groupInviteMessage = {}
		m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode
		m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration
		m.groupInviteMessage.caption = message.groupInvite.text

		m.groupInviteMessage.groupJid = message.groupInvite.jid
		m.groupInviteMessage.groupName = message.groupInvite.subject
		if (options.getProfilePicUrl) {
			const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
			if (pfpUrl) {
				const resp = await fetch(pfpUrl, { method: 'GET', dispatcher: options?.options?.dispatcher })
				if (resp.ok) {
					const buf = Buffer.from(await resp.arrayBuffer())
					m.groupInviteMessage.jpegThumbnail = buf
				}
			}
		}
	} else if (hasNonNullishProperty(message, 'pin')) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		m.messageContextInfo.messageAddOnDurationInSecs = message.type === 1 ? message.time || 86400 : 0
	} else if (hasNonNullishProperty(message, 'buttonReply')) {
		switch (message.type) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: message.buttonReply.displayText,
					selectedId: message.buttonReply.id,
					selectedIndex: message.buttonReply.index
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: message.buttonReply.id,
					selectedDisplayText: message.buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	} else if (hasOptionalProperty(message, 'ptv') && message.ptv) {
		const { videoMessage } = await prepareWAMessageMedia({ video: message.video }, options)
		m.ptvMessage = videoMessage
	} else if (hasNonNullishProperty(message, 'product')) {
		const { imageMessage } = await prepareWAMessageMedia({ image: message.product.productImage }, options)
		m.productMessage = WAProto.Message.ProductMessage.create({
			...message,
			product: {
				...message.product,
				productImage: imageMessage
			}
		})
	} else if (hasNonNullishProperty(message, 'listReply')) {
		m.listResponseMessage = { ...message.listReply }
	} else if (hasNonNullishProperty(message, 'event')) {
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)

		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}

		m.messageContextInfo = {
			messageSecret: message.event.messageSecret || randomBytes(32)
		}

		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = message.event.endDate ? message.event.endDate.getTime() / 1000 : undefined
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location
	} else if (hasNonNullishProperty(message, 'poll')) {
		message.poll.selectableCount ||= 0
		message.poll.toAnnouncementGroup ||= false

		if (!Array.isArray(message.poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
				statusCode: 400
			})
		}

		m.messageContextInfo = {
			messageSecret: message.poll.messageSecret || randomBytes(32)
		}

		const pollCreationMessage = {
			name: message.poll.name,
			selectableOptionsCount: message.poll.selectableCount,
			options: message.poll.values.map(optionName => ({ optionName }))
		}

		if (message.poll.toAnnouncementGroup) {
			m.pollCreationMessageV2 = pollCreationMessage
		} else {
			if (message.poll.selectableCount === 1) {
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				m.pollCreationMessage = pollCreationMessage
			}
		}
	} else if (hasNonNullishProperty(message, 'album')) {
		m.albumMessage = {
			expectedImageCount: message.album.expectedImageCount,
			expectedVideoCount: message.album.expectedVideoCount
		}
	} else if (hasNonNullishProperty(message, 'sharePhoneNumber')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if (hasNonNullishProperty(message, 'requestPhoneNumber')) {
		m.requestPhoneNumberMessage = {}
	} else if (hasNonNullishProperty(message, 'limitSharing')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: {
				sharingLimited: message.limitSharing === true,
				trigger: 1,
				limitSharingSettingTimestamp: Date.now(),
				initiatedByMe: true
			}
		}
	} else {
		m = await prepareWAMessageMedia(message, options)
	}

	if (
		(hasOptionalProperty(message, 'mentions') && message.mentions?.length) ||
		(hasOptionalProperty(message, 'mentionAll') && message.mentionAll)
	) {
		mergeContextInfo(m, {
			...(message.mentions?.length ? { mentionedJid: message.mentions } : {}),
			...(message.mentionAll ? { nonJidMentions: 1 } : {})
		})
	}

	if (hasOptionalProperty(message, 'externalAdReply') && message.externalAdReply) {
		mergeContextInfo(m, {
			externalAdReply: buildExternalAdReply(message.externalAdReply)
		})
	}

	if (hasOptionalProperty(message, 'secureMetaServiceLabel') && message.secureMetaServiceLabel) {
		mergeContextInfo(m, {
			dataSharingContext: { showMmDisclosure: true }
		})
	}

	if (hasOptionalProperty(message, 'contextInfo') && message.contextInfo) {
		mergeContextInfo(m, message.contextInfo)
	}

	if (hasOptionalProperty(message, 'ai') && message.ai) {
		m.messageContextInfo = {
			...m.messageContextInfo,
			botMetadata: {
				...m.messageContextInfo?.botMetadata,
				botMessageOriginMetadata: {
					origins: [
						{
							type: proto.BotMessageOrigin.BotMessageOriginType.BOT_MESSAGE_ORIGIN_TYPE_AI_INITIATED
						}
					]
				}
			}
		}
	}

	if (hasOptionalProperty(message, 'edit') && !!message.edit) {
		m = {
			protocolMessage: {
				key: message.edit,
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	if (hasOptionalProperty(message, 'isLottie') && message.isLottie) {
		if (m.stickerMessage) {
			m.stickerMessage.isLottie = true
		}

		m = wrapMessageWithFutureProof(m, 'lottieStickerMessage')
	}

	const markInnerMediaViewOnce = (target: WAMessageContent) => {
		if (target.imageMessage) {
			target.imageMessage.viewOnce = true
		}

		if (target.videoMessage) {
			target.videoMessage.viewOnce = true
		}

		if (target.audioMessage) {
			target.audioMessage.viewOnce = true
		}

		if (target.ptvMessage) {
			target.ptvMessage.viewOnce = true
		}
	}

	if (hasOptionalProperty(message, 'viewOnce') && message.viewOnce) {
		markInnerMediaViewOnce(m)
		const wrapperKey = m.audioMessage
			? 'viewOnceMessageV2Extension'
			: m.imageMessage || m.videoMessage || m.ptvMessage
				? 'viewOnceMessageV2'
				: 'viewOnceMessage'
		m = wrapMessageWithFutureProof(m, wrapperKey)
	}

	if (hasOptionalProperty(message, 'viewOnceV2') && message.viewOnceV2) {
		markInnerMediaViewOnce(m)
		m = wrapMessageWithFutureProof(m, 'viewOnceMessageV2')
	}

	if (hasOptionalProperty(message, 'viewOnceV2Extension') && message.viewOnceV2Extension) {
		markInnerMediaViewOnce(m)
		m = wrapMessageWithFutureProof(m, 'viewOnceMessageV2Extension')
	}

	if (hasOptionalProperty(message, 'groupStatus') && message.groupStatus) {
		mergeContextInfo(m, { isGroupStatus: true })
		m = wrapMessageWithFutureProof(m, 'groupStatusMessageV2')
	}

	if (hasOptionalProperty(message, 'ephemeral') && message.ephemeral) {
		m = wrapMessageWithFutureProof(m, 'ephemeralMessage')
	}

	if (hasOptionalProperty(message, 'albumParentKey') && !!message.albumParentKey) {
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
				parentMessageKey: message.albumParentKey
			}
		}
	}

	if (shouldIncludeReportingToken(m)) {
		m.messageContextInfo = m.messageContextInfo || {}
		if (!m.messageContextInfo.messageSecret) {
			m.messageContextInfo.messageSecret = randomBytes(32)
		}
	}

	return WAProto.Message.create(m)
}

export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	options: MessageGenerationOptionsFromContent
) => {
	// set timestamp to now
	// if not specified
	if (!options.timestamp) {
		options.timestamp = new Date()
	}

	const innerMessage = normalizeMessageContent(message)!
	const key = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options

	if (quoted && !isJidNewsletter(jid)) {
		const participant = quoted.key.fromMe
			? userJid // TODO: Add support for LIDs
			: quoted.participant || quoted.key.participant || quoted.key.remoteJid

		let quotedMsg = normalizeMessageContent(quoted.message)!
		const msgType = getContentType(quotedMsg)!
		const rawQuotedContent = quotedMsg[msgType]
		let sanitizedQuotedContent = rawQuotedContent
		if (typeof rawQuotedContent === 'object' && rawQuotedContent !== null && 'contextInfo' in rawQuotedContent) {
			const clone = { ...(rawQuotedContent as Record<string, unknown>) }
			delete clone.contextInfo
			sanitizedQuotedContent = clone as typeof rawQuotedContent
		}

		quotedMsg = proto.Message.create({ [msgType]: sanitizedQuotedContent })

		const contextInfo: proto.IContextInfo =
			('contextInfo' in innerMessage[key]! && innerMessage[key]?.contextInfo) || {}
		contextInfo.participant = jidNormalizedUser(participant!)
		contextInfo.stanzaId = quoted.key.id
		contextInfo.quotedMessage = quotedMsg

		// if a participant is quoted, then it must be a group
		// hence, remoteJid of group must also be entered
		if (jid !== quoted.key.remoteJid) {
			contextInfo.remoteJid = quoted.key.remoteJid
		}

		if (contextInfo && innerMessage[key]) {
			/* @ts-ignore */
			innerMessage[key].contextInfo = contextInfo
		}
	}

	if (
		// if we want to send a disappearing message
		!!options?.ephemeralExpiration &&
		// and it's not a protocol message -- delete, toggle disappear message
		key !== 'protocolMessage' &&
		// already not converted to disappearing message
		key !== 'ephemeralMessage' &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid)
	) {
		/* @ts-ignore */
		innerMessage[key].contextInfo = {
			...((innerMessage[key] as any).contextInfo || {}),
			expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
			//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
		}
	}

	message = WAProto.Message.create(message)

	const messageJSON = {
		key: {
			remoteJid: jid,
			fromMe: true,
			id: options?.messageId || generateMessageIDV2()
		},
		message: message,
		messageTimestamp: timestamp,
		messageStubParameters: [],
		participant: isJidGroup(jid) || isJidStatusBroadcast(jid) ? userJid : undefined, // TODO: Add support for LIDs
		status: WAMessageStatus.PENDING
	}
	return WAProto.WebMessageInfo.fromObject(messageJSON) as WAMessage
}

export const generateWAMessage = async (jid: string, content: AnyMessageContent, options: MessageGenerationOptions) => {
	// ensure msg ID is with every log
	options.logger = options?.logger?.child({ msgId: options.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, jid }), options)
}

/** Get the key to access the true type of content */
export const getContentType = (content: proto.IMessage | undefined) => {
	if (content) {
		const keys = Object.keys(content)
		const key = keys.find(k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage')
		return key as keyof typeof content
	}
}

/**
 * Normalizes ephemeral, view once messages to regular message content
 * Eg. image messages in ephemeral messages, in view once messages etc.
 * @param content
 * @returns
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// set max iterations to prevent an infinite loop
	for (let i = 0; i < 5; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content!

	function getFutureProofMessage(message: typeof content) {
		return (
			message?.ephemeralMessage ||
			message?.viewOnceMessage ||
			message?.documentWithCaptionMessage ||
			message?.viewOnceMessageV2 ||
			message?.viewOnceMessageV2Extension ||
			message?.editedMessage ||
			message?.associatedChildMessage ||
			message?.groupStatusMessage ||
			message?.groupStatusMessageV2 ||
			message?.lottieStickerMessage ||
			getAudioStickerInnerMessage(message) ||
			message?.deviceSentMessage
		)
	}
}

/** Returns true when a message is wrapped in a View Once container or carries an inner viewOnce media flag */
export const isViewOnceMessage = (content: WAMessageContent | null | undefined): boolean => {
	let current = content
	for (let i = 0; i < 6 && current; i++) {
		if (current.viewOnceMessage || current.viewOnceMessageV2 || current.viewOnceMessageV2Extension) {
			return true
		}

		if (
			current.imageMessage?.viewOnce ||
			current.videoMessage?.viewOnce ||
			current.audioMessage?.viewOnce ||
			current.ptvMessage?.viewOnce ||
			current.extendedTextMessage?.viewOnce
		) {
			return true
		}

		const inner =
			current.ephemeralMessage ||
			current.documentWithCaptionMessage ||
			current.editedMessage ||
			current.associatedChildMessage ||
			current.groupStatusMessage ||
			current.groupStatusMessageV2 ||
			current.deviceSentMessage
		if (!inner) {
			break
		}

		current = inner.message
	}

	return false
}

/**
 * Extract the true message content from a message
 * Eg. extracts the inner message from a disappearing message/view once message
 */
export const extractMessageContent = (content: WAMessageContent | undefined | null): WAMessageContent | undefined => {
	const extractFromTemplateMessage = (
		msg: proto.Message.TemplateMessage.IHydratedFourRowTemplate | proto.Message.IButtonsMessage
	) => {
		if (msg.imageMessage) {
			return { imageMessage: msg.imageMessage }
		} else if (msg.documentMessage) {
			return { documentMessage: msg.documentMessage }
		} else if (msg.videoMessage) {
			return { videoMessage: msg.videoMessage }
		} else if (msg.locationMessage) {
			return { locationMessage: msg.locationMessage }
		} else {
			return {
				conversation:
					'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
			}
		}
	}

	content = normalizeMessageContent(content)

	if (content?.buttonsMessage) {
		return extractFromTemplateMessage(content.buttonsMessage)
	}

	if (content?.templateMessage?.hydratedFourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate)
	}

	if (content?.templateMessage?.hydratedTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate)
	}

	if (content?.templateMessage?.fourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate)
	}

	const interactiveHeader =
		content?.interactiveMessage?.header || content?.templateMessage?.interactiveMessageTemplate?.header
	if (interactiveHeader) {
		if (interactiveHeader.imageMessage) {
			return { imageMessage: interactiveHeader.imageMessage }
		}

		if (interactiveHeader.videoMessage) {
			return { videoMessage: interactiveHeader.videoMessage }
		}

		if (interactiveHeader.documentMessage) {
			return { documentMessage: interactiveHeader.documentMessage }
		}

		if (interactiveHeader.locationMessage) {
			return { locationMessage: interactiveHeader.locationMessage }
		}
	}

	return content
}

/**
 * Returns the device predicted by message ID
 */
export const getDevice = (id: string) =>
	/^3A.{18}$/.test(id)
		? 'ios'
		: /^3E.{20}$/.test(id)
			? 'web'
			: /^(.{21}|.{32})$/.test(id)
				? 'android'
				: /^(3F|.{18}$)/.test(id)
					? 'desktop'
					: 'unknown'

/** Upserts a receipt in the message */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt) => {
	msg.userReceipt = msg.userReceipt || []
	const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)
	if (recp) {
		Object.assign(recp, receipt)
	} else {
		msg.userReceipt.push(receipt)
	}
}

/** Update the message with a new reaction */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction) => {
	const authorID = getKeyAuthor(reaction.key)

	const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

/** Update the message with a new poll update */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate) => {
	const authorID = getKeyAuthor(update.pollUpdateMessageKey)

	const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID)
	if (update.vote?.selectedOptions?.length) {
		reactions.push(update)
	}

	msg.pollUpdates = reactions
}

/** Update the message with a new event response */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
) => {
	const authorID = getKeyAuthor(update.eventResponseMessageKey)

	const responses = (msg.eventResponses || []).filter(r => getKeyAuthor(r.eventResponseMessageKey) !== authorID)
	responses.push(update)

	msg.eventResponses = responses
}

type VoteAggregation = {
	name: string
	voters: string[]
}

/**
 * Aggregates all poll updates in a poll.
 * @param msg the poll creation message
 * @param meId your jid
 * @returns A list of options & their voters
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string
) {
	const opts =
		message?.pollCreationMessage?.options ||
		message?.pollCreationMessageV2?.options ||
		message?.pollCreationMessageV3?.options ||
		[]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			const hash = sha256(Buffer.from(opt.optionName || '')).toString()
			acc[hash] = {
				name: opt.optionName || '',
				voters: []
			}
			return acc
		},
		{} as { [_: string]: VoteAggregation }
	)

	for (const update of pollUpdates || []) {
		const { vote } = update
		if (!vote) {
			continue
		}

		for (const option of vote.selectedOptions || []) {
			const hash = option.toString()
			let data = voteHashMap[hash]
			if (!data) {
				voteHashMap[hash] = {
					name: 'Unknown',
					voters: []
				}
				data = voteHashMap[hash]
			}

			voteHashMap[hash]!.voters.push(getKeyAuthor(update.pollUpdateMessageKey, meId))
		}
	}

	return Object.values(voteHashMap)
}

type ResponseAggregation = {
	response: string
	responders: string[]
}

/**
 * Aggregates all event responses in an event message.
 * @param msg the event creation message
 * @param meId your jid
 * @returns A list of response types & their responders
 */
export function getAggregateResponsesInEventMessage(
	{ eventResponses }: Pick<WAMessage, 'eventResponses'>,
	meId?: string
) {
	const responseTypes = ['GOING', 'NOT_GOING', 'MAYBE']
	const responseMap: { [_: string]: ResponseAggregation } = {}

	for (const type of responseTypes) {
		responseMap[type] = {
			response: type,
			responders: []
		}
	}

	for (const update of eventResponses || []) {
		const responseType = (update as any).eventResponse || 'UNKNOWN'
		if (responseType !== 'UNKNOWN' && responseMap[responseType]) {
			responseMap[responseType].responders.push(getKeyAuthor(update.eventResponseMessageKey, meId))
		}
	}

	return Object.values(responseMap)
}

/** Given a list of message keys, aggregates them by chat & sender. Useful for sending read receipts in bulk */
export const aggregateMessageKeysNotFromMe = (keys: WAMessageKey[]) => {
	const keyMap: { [id: string]: { jid: string; participant: string | undefined; messageIds: string[] } } = {}
	for (const { remoteJid, id, participant, fromMe } of keys) {
		if (!fromMe) {
			const uqKey = `${remoteJid}:${participant || ''}`
			if (!keyMap[uqKey]) {
				keyMap[uqKey] = {
					jid: remoteJid!,
					participant: participant!,
					messageIds: []
				}
			}

			keyMap[uqKey].messageIds.push(id!)
		}
	}

	return Object.values(keyMap)
}

type DownloadMediaMessageContext = {
	reuploadRequest: (msg: WAMessage) => Promise<WAMessage>
	logger: ILogger
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

/**
 * Downloads the given message. Throws an error if it's not a media message
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const result = await downloadMsg().catch(async error => {
		if (
			ctx &&
			typeof error?.status === 'number' && // treat errors with status as HTTP failures requiring reupload
			REUPLOAD_REQUIRED_STATUS.includes(error.status as number)
		) {
			ctx.logger.info({ key: message.key }, 'sending reupload media request...')
			// request reupload
			message = await ctx.reuploadRequest(message)
			const result = await downloadMsg()
			return result
		}

		throw error
	})

	return result as Type extends 'buffer' ? Buffer : Transform

	async function downloadMsg() {
		const mContent = extractMessageContent(message.message)
		if (!mContent) {
			throw new Boom('No message present', { statusCode: 400, data: message })
		}

		const contentType = getContentType(mContent)
		let mediaType = contentType?.replace('Message', '') as MediaType
		const media = mContent[contentType!]

		const hasUrl = typeof media === 'object' && media !== null && 'url' in media && Boolean(media.url)
		const hasDirectPath =
			typeof media === 'object' && media !== null && 'directPath' in media && Boolean(media.directPath)
		const hasThumbnailDirectPath =
			typeof media === 'object' &&
			media !== null &&
			'thumbnailDirectPath' in media &&
			Boolean(media.thumbnailDirectPath)

		if (!media || typeof media !== 'object' || (!hasUrl && !hasDirectPath && !hasThumbnailDirectPath)) {
			throw new Boom(`"${contentType}" message is not a media message`)
		}

		let download: DownloadableMessage
		if ('thumbnailDirectPath' in media && hasThumbnailDirectPath && !hasUrl && !hasDirectPath) {
			download = {
				directPath: media.thumbnailDirectPath,
				mediaKey: media.mediaKey
			}
			mediaType = 'thumbnail-link'
		} else {
			download = media
		}

		const stream = await downloadContentFromMessage(download, mediaType, options)
		if (type === 'buffer') {
			const bufferArray: Buffer[] = []
			for await (const chunk of stream) {
				bufferArray.push(chunk)
			}

			return Buffer.concat(bufferArray)
		}

		return stream
	}
}

/** Checks whether the given message is a media message; if it is returns the inner content */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.audioMessage ||
		content?.stickerMessage ||
		content?.ptvMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}

	return mediaContent
}

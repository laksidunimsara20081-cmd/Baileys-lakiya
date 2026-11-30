import { proto } from '../../../WAProto/index.js'
import { buildBizNode } from '../../Socket/messages-send'
import type { WAMediaUploadFunction, WAMessage } from '../../Types'
import {
	extractMessageContent,
	generateWAMessage,
	generateWAMessageContent,
	generateWAMessageFromContent,
	normalizeMessageContent,
	tokenizeCode
} from '../../Utils/messages'
import { getImageProcessingLibrary } from '../../Utils/messages-media'

const mockUpload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.15575-24/mock-media',
	directPath: '/v/t62.15575-24/mock-media'
})

const baseOpts = {
	userJid: '94771234567@s.whatsapp.net',
	upload: mockUpload
}

describe('Interactive buttons, lists, nativeFlow, carousel & templates', () => {
	it('builds regular buttonsMessage with quick replies, single_select section, and image header', async () => {
		const msg = await generateWAMessageContent(
			{
				image: Buffer.from('mock-img'),
				caption: 'Choose an option',
				footer: 'Lakiya Bot',
				buttons: [
					{ text: 'Yes', id: 'btn_yes' },
					{
						text: 'More',
						sections: [
							{
								title: 'Section 1',
								rows: [{ title: 'Row A', description: 'Desc A', id: 'row_a' }]
							}
						]
					}
				]
			},
			baseOpts
		)

		expect(msg.buttonsMessage?.contentText).toBe('Choose an option')
		expect(msg.buttonsMessage?.footerText).toBe('Lakiya Bot')
		expect(msg.buttonsMessage?.headerType).toBe(proto.Message.ButtonsMessage.HeaderType.IMAGE)
		expect(msg.buttonsMessage?.imageMessage?.directPath).toBe('/v/t62.15575-24/mock-media')
		expect(msg.buttonsMessage?.buttons).toHaveLength(2)
		expect(msg.buttonsMessage?.buttons?.[0]?.buttonId).toBe('btn_yes')
		expect(msg.buttonsMessage?.buttons?.[0]?.type).toBe(proto.Message.ButtonsMessage.Button.Type.RESPONSE)
		expect(msg.buttonsMessage?.buttons?.[1]?.type).toBe(proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW)
		expect(msg.buttonsMessage?.buttons?.[1]?.nativeFlowInfo?.name).toBe('single_select')

		const bizNode = buildBizNode(msg)
		expect(bizNode).toEqual({
			tag: 'biz',
			attrs: {},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
				}
			]
		})
	})

	it('builds listMessage (sections) normalizing both rowId and id', async () => {
		const msg = await generateWAMessageContent(
			{
				title: 'Main Menu',
				text: 'Pick a service',
				buttonText: 'Open Menu',
				footer: 'Footer text',
				sections: [
					{
						title: 'Tools',
						rows: [
							{ title: 'Downloader', id: 'dl_menu' },
							{ title: 'Sticker', rowId: 'st_menu', description: 'Make sticker' }
						]
					}
				]
			},
			baseOpts
		)

		expect(msg.listMessage?.title).toBe('Main Menu')
		expect(msg.listMessage?.description).toBe('Pick a service')
		expect(msg.listMessage?.buttonText).toBe('Open Menu')
		expect(msg.listMessage?.sections?.[0]?.rows?.[0]?.rowId).toBe('dl_menu')
		expect(msg.listMessage?.sections?.[0]?.rows?.[1]?.rowId).toBe('st_menu')

		const bizNode = buildBizNode(msg)
		expect(bizNode).toEqual({
			tag: 'biz',
			attrs: {},
			content: [{ tag: 'list', attrs: { v: '2', type: 'single_select' } }]
		})
	})

	it('builds nativeFlow interactiveMessage with bottom_sheet, limited_time_offer, audioFooter, and template wrapper', async () => {
		const msg = await generateWAMessageContent(
			{
				title: 'Promo Header',
				subtitle: 'Sub',
				caption: 'Native Flow Body',
				footer: 'Tap below',
				audioFooter: Buffer.from('mock-audio'),
				optionText: 'All Options',
				optionTitle: 'Select Action',
				offerText: 'Flash Deal!',
				offerCode: 'LAKIYA50',
				offerUrl: 'https://example.com',
				offerExpiration: 1800000000000,
				interactiveAsTemplate: true,
				nativeFlow: [
					{ text: 'Reply', id: 'nf_reply', icon: 'DEFAULT' },
					{ text: 'Call', call: '+94771234567' },
					{ text: 'Copy', copy: 'CODE123', id: 'nf_copy' },
					{ text: 'Visit', url: 'https://example.com', useWebview: true },
					{
						text: 'Select',
						sections: [
							{
								title: 'Items',
								highlight_label: 'Hot',
								rows: [{ header: 'Top', title: 'Item 1', description: 'Nice', id: 'item_1' }]
							}
						]
					}
				]
			},
			baseOpts
		)

		const interactive = msg.templateMessage?.interactiveMessageTemplate
		expect(interactive).toBeTruthy()
		expect(interactive?.header?.title).toBe('Promo Header')
		expect(interactive?.body?.text).toBe('Native Flow Body')
		expect(interactive?.footer?.text).toBe('Tap below')
		expect(interactive?.footer?.audioMessage?.directPath).toBe('/v/t62.15575-24/mock-media')
		expect(interactive?.footer?.hasMediaAttachment).toBe(true)

		const buttons = interactive?.nativeFlowMessage?.buttons
		expect(buttons).toHaveLength(5)
		expect(buttons?.map(b => b.name)).toEqual(['quick_reply', 'cta_call', 'cta_copy', 'cta_url', 'single_select'])

		const parsedParams = JSON.parse(interactive?.nativeFlowMessage?.messageParamsJson || '{}')
		expect(parsedParams.bottom_sheet).toEqual({
			in_thread_buttons_limit: 0,
			list_title: 'Select Action',
			button_title: 'All Options'
		})
		expect(parsedParams.limited_time_offer).toEqual({
			text: 'Flash Deal!',
			copy_code: 'LAKIYA50',
			url: 'https://example.com',
			expiration_time: 1800000000000
		})

		expect(buildBizNode(msg)?.content?.[0]).toEqual({
			tag: 'interactive',
			attrs: { type: 'native_flow', v: '1' },
			content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }]
		})
	})

	it('uses exact single native_flow name in buildBizNode for galaxy_message/mpm', () => {
		const galaxyMsg: proto.IMessage = {
			interactiveMessage: {
				nativeFlowMessage: {
					buttons: [{ name: 'galaxy_message', buttonParamsJson: '{}' }]
				}
			}
		}

		expect(buildBizNode(galaxyMsg)).toEqual({
			tag: 'biz',
			attrs: {},
			content: [
				{
					tag: 'interactive',
					attrs: { type: 'native_flow', v: '1' },
					content: [{ tag: 'native_flow', attrs: { v: '9', name: 'galaxy_message' } }]
				}
			]
		})
	})

	it('builds carousel cards and templateButtons hydratedTemplate', async () => {
		const carousel = await generateWAMessageContent(
			{
				text: 'Featured Products',
				footer: 'Swipe left',
				cards: [
					{
						image: Buffer.from('card1'),
						title: 'Card 1',
						body: 'Details 1',
						nativeFlow: [{ text: 'Buy 1', id: 'buy_1' }]
					},
					{
						video: Buffer.from('card2'),
						title: 'Card 2',
						body: 'Details 2',
						nativeFlow: [{ text: 'Open', url: 'https://example.com' }]
					}
				]
			},
			baseOpts
		)

		expect(carousel.interactiveMessage?.carouselMessage?.cards).toHaveLength(2)
		expect(carousel.interactiveMessage?.carouselMessage?.cards?.[0]?.header?.imageMessage).toBeTruthy()
		expect(carousel.interactiveMessage?.carouselMessage?.cards?.[1]?.header?.videoMessage).toBeTruthy()

		const template = await generateWAMessageContent(
			{
				title: 'Hydrated Header',
				text: 'Template body',
				footer: 'Footer',
				templateButtons: [
					{ text: 'Quick', id: 'q1' },
					{ text: 'Link', url: 'https://example.com' },
					{ text: 'Call', call: '+94770000000' }
				]
			},
			baseOpts
		)

		expect(template.templateMessage?.hydratedTemplate?.hydratedTitleText).toBe('Hydrated Header')
		expect(template.templateMessage?.hydratedTemplate?.hydratedButtons).toHaveLength(3)
		expect(buildBizNode(template)).toEqual({ tag: 'biz', attrs: {} })
	})

	it('builds flowReply, richResponse, code, table, links, and payment helpers', async () => {
		const flowReply = await generateWAMessageContent(
			{
				flowReply: {
					text: 'Submitted',
					name: 'galaxy_message',
					paramsJson: '{"ok":true}'
				}
			},
			baseOpts
		)
		expect(flowReply.interactiveResponseMessage?.nativeFlowResponseMessage?.name).toBe('galaxy_message')
		expect(flowReply.interactiveResponseMessage?.nativeFlowResponseMessage?.version).toBe(3)

		const tokens = tokenizeCode('const x = "hi" // note', 'ts')
		expect(
			tokens.some(
				t =>
					t.highlightType ===
					proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD
			)
		).toBe(true)
		expect(
			tokens.some(
				t =>
					t.highlightType ===
					proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType.AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING
			)
		).toBe(true)
		expect(
			tokens.some(
				t =>
					t.highlightType ===
					proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType.AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT
			)
		).toBe(true)

		const codeMsg = await generateWAMessageContent(
			{
				code: 'function run() { return 42 }',
				language: 'javascript',
				headerText: 'Snippet',
				disclaimerText: 'AI output',
				ai: true
			},
			baseOpts
		)
		expect(codeMsg.richResponseMessage?.submessages?.[1]?.codeMetadata?.codeLanguage).toBe('javascript')
		expect(codeMsg.messageContextInfo?.botMetadata?.messageDisclaimerText).toBe('AI output')
		expect(codeMsg.messageContextInfo?.botMetadata?.botMessageOriginMetadata?.origins?.[0]?.type).toBe(
			proto.BotMessageOrigin.BotMessageOriginType.BOT_MESSAGE_ORIGIN_TYPE_AI_INITIATED
		)

		const tableMsg = await generateWAMessageContent(
			{
				title: 'Stats',
				table: [
					['Name', 'Score'],
					['Lakiya', '100']
				]
			},
			baseOpts
		)
		expect(tableMsg.richResponseMessage?.submessages?.[0]?.tableMetadata?.rows?.[0]?.isHeading).toBe(true)
		expect(tableMsg.richResponseMessage?.submessages?.[0]?.tableMetadata?.rows?.[1]?.isHeading).toBe(false)

		const paymentInvite = await generateWAMessageContent(
			{ paymentInviteServiceType: proto.Message.PaymentInviteMessage.ServiceType.UPI },
			baseOpts
		)
		expect(paymentInvite.paymentInviteMessage?.serviceType).toBe(proto.Message.PaymentInviteMessage.ServiceType.UPI)

		const order = await generateWAMessageContent(
			{ orderText: 'Order #1', totalAmount1000: 5000, totalCurrencyCode: 'LKR' },
			baseOpts
		)
		expect(order.orderMessage?.message).toBe('Order #1')
		expect(order.orderMessage?.totalCurrencyCode).toBe('LKR')
	})
})

describe('AI icon, externalAdReply, wrappers, raw mode & optimizations', () => {
	it('attaches ai origin metadata, externalAdReply, secureMetaServiceLabel and preserves messageContextInfo under wrappers', async () => {
		const msg = await generateWAMessageContent(
			{
				text: 'Hello from AI',
				ai: true,
				secureMetaServiceLabel: true,
				externalAdReply: {
					title: 'Lakiya MD',
					body: 'Bot Reply',
					url: 'https://example.com',
					largeThumbnail: true
				},
				viewOnceV2: true,
				ephemeral: true
			},
			baseOpts
		)

		expect(msg.ephemeralMessage?.message?.viewOnceMessageV2?.message?.extendedTextMessage?.text).toBe('Hello from AI')
		const innerCtx = msg.ephemeralMessage?.message?.viewOnceMessageV2?.message?.extendedTextMessage?.contextInfo
		expect(innerCtx?.externalAdReply?.title).toBe('Lakiya MD')
		expect(innerCtx?.externalAdReply?.renderLargerThumbnail).toBe(true)
		expect(innerCtx?.dataSharingContext?.showMmDisclosure).toBe(true)
		expect(msg.messageContextInfo?.botMetadata?.botMessageOriginMetadata?.origins?.[0]?.type).toBe(
			proto.BotMessageOrigin.BotMessageOriginType.BOT_MESSAGE_ORIGIN_TYPE_AI_INITIATED
		)
		expect(normalizeMessageContent(msg)?.extendedTextMessage?.text).toBe('Hello from AI')
	})

	it('supports isLottie, groupStatus, and raw mode', async () => {
		const lottieMsg = await generateWAMessageContent({ sticker: Buffer.from('lottie-bytes'), isLottie: true }, baseOpts)
		expect(lottieMsg.lottieStickerMessage?.message?.stickerMessage?.isLottie).toBe(true)
		expect(extractMessageContent(lottieMsg)?.stickerMessage?.isLottie).toBe(true)

		const statusMsg = await generateWAMessageContent({ text: 'Group status update', groupStatus: true }, baseOpts)
		expect(statusMsg.groupStatusMessageV2?.message?.extendedTextMessage?.contextInfo?.isGroupStatus).toBe(true)

		const rawMsg = await generateWAMessageContent(
			{
				raw: true,
				conversation: 'Raw proto message',
				ai: true
			},
			baseOpts
		)
		expect(rawMsg.conversation).toBe('Raw proto message')
		expect(rawMsg.messageContextInfo?.botMetadata?.botMessageOriginMetadata).toBeTruthy()
	})

	it('does not mutate quoted.message when generating a reply message', async () => {
		const originalQuoted: WAMessage = {
			key: {
				remoteJid: '94779998888@s.whatsapp.net',
				fromMe: false,
				id: 'QUOTED_1'
			},
			message: {
				extendedTextMessage: {
					text: 'Original',
					contextInfo: {
						mentionedJid: ['94771112222@s.whatsapp.net']
					}
				}
			}
		}

		const reply = await generateWAMessage(
			'94779998888@s.whatsapp.net',
			{ text: 'Reply text' },
			{
				...baseOpts,
				quoted: originalQuoted
			}
		)

		expect(originalQuoted.message?.extendedTextMessage?.contextInfo?.mentionedJid).toEqual([
			'94771112222@s.whatsapp.net'
		])
		expect(reply.message?.extendedTextMessage?.contextInfo?.quotedMessage?.extendedTextMessage?.contextInfo).toBeFalsy()

		const plainFromContent = generateWAMessageFromContent(
			'94779998888@s.whatsapp.net',
			{ extendedTextMessage: { text: 'Direct' } },
			{ userJid: baseOpts.userJid, quoted: originalQuoted }
		)
		expect(originalQuoted.message?.extendedTextMessage?.contextInfo?.mentionedJid).toEqual([
			'94771112222@s.whatsapp.net'
		])
		expect(plainFromContent.message?.extendedTextMessage?.contextInfo?.stanzaId).toBe('QUOTED_1')
	})

	it('caches image processing library lookup promise', async () => {
		const [first, second] = await Promise.all([getImageProcessingLibrary(), getImageProcessingLibrary()])
		expect(first).toBe(second)
	})
})

import type { Readable } from 'stream'
import type { URL } from 'url'
import { proto } from '../../WAProto/index.js'
import type { MediaType } from '../Defaults'
import type { BinaryNode } from '../WABinary'
import type { GroupMetadata } from './GroupMetadata'
import type { CacheStore } from './Socket'

// export the WAMessage Prototypes
export { proto as WAProto }
export type WAMessage = proto.IWebMessageInfo & {
	key: WAMessageKey
	messageStubParameters?: any
	category?: string
	retryCount?: number
}
export type WAMessageContent = proto.IMessage
export type WAContactMessage = proto.Message.IContactMessage
export type WAContactsArrayMessage = proto.Message.IContactsArrayMessage
export type WAMessageKey = proto.IMessageKey & {
	remoteJidAlt?: string
	remoteJidUsername?: string
	participantAlt?: string
	participantUsername?: string
	server_id?: string
	addressingMode?: string
	isViewOnce?: boolean // TODO: remove out of the message key, place in WebMessageInfo
}
export type WATextMessage = proto.Message.IExtendedTextMessage
export type WAContextInfo = proto.IContextInfo
export type WALocationMessage = proto.Message.ILocationMessage
export type WAGenericMediaMessage =
	| proto.Message.IVideoMessage
	| proto.Message.IImageMessage
	| proto.Message.IAudioMessage
	| proto.Message.IDocumentMessage
	| proto.Message.IStickerMessage
export const WAMessageStubType = proto.WebMessageInfo.StubType
export const WAMessageStatus = proto.WebMessageInfo.Status
import type { ILogger } from '../Utils/logger'
export type WAMediaPayloadURL = { url: URL | string }
export type WAMediaPayloadStream = { stream: Readable }
export type WAMediaUpload = Buffer | WAMediaPayloadStream | WAMediaPayloadURL
/** Set of message types that are supported by the library */
export type MessageType = keyof proto.Message

export enum WAMessageAddressingMode {
	PN = 'pn',
	LID = 'lid'
}

export type MessageWithContextInfo =
	| 'imageMessage'
	| 'contactMessage'
	| 'locationMessage'
	| 'extendedTextMessage'
	| 'documentMessage'
	| 'audioMessage'
	| 'videoMessage'
	| 'call'
	| 'contactsArrayMessage'
	| 'liveLocationMessage'
	| 'templateMessage'
	| 'stickerMessage'
	| 'groupInviteMessage'
	| 'templateButtonReplyMessage'
	| 'productMessage'
	| 'listMessage'
	| 'orderMessage'
	| 'listResponseMessage'
	| 'buttonsMessage'
	| 'buttonsResponseMessage'
	| 'interactiveMessage'
	| 'interactiveResponseMessage'
	| 'pollCreationMessage'
	| 'requestPhoneNumberMessage'
	| 'messageHistoryBundle'
	| 'eventMessage'
	| 'newsletterAdminInviteMessage'
	| 'albumMessage'
	| 'stickerPackMessage'
	| 'pollResultSnapshotMessage'
	| 'messageHistoryNotice'
	| 'richResponseMessage'

export type DownloadableMessage = { mediaKey?: Uint8Array | null; directPath?: string | null; url?: string | null }

export type MessageReceiptType =
	'read' | 'read-self' | 'hist_sync' | 'peer_msg' | 'sender' | 'inactive' | 'played' | undefined

export type MediaConnInfo = {
	auth: string
	ttl: number
	hosts: { hostname: string; maxContentLengthBytes: number }[]
	fetchDate: Date
}

export interface WAUrlInfo {
	'canonical-url': string
	'matched-text': string
	title: string
	description?: string
	jpegThumbnail?: Buffer
	highQualityThumbnail?: proto.Message.IImageMessage
	originalThumbnailUrl?: string
}

// types to generate WA messages
type Mentionable = {
	/** list of jids that are mentioned in the accompanying text */
	mentions?: string[]
	/** mention all */
	mentionAll?: boolean
}
type Contextable = {
	/** add contextInfo to the message */
	contextInfo?: proto.IContextInfo
}

export type ExternalAdReplyOptions = {
	title?: string
	body?: string
	thumbnail?: Buffer | Uint8Array
	largeThumbnail?: boolean
	renderLargerThumbnail?: boolean
	url?: string
	thumbnailUrl?: string
	mediaUrl?: string
	sourceUrl?: string
	mediaType?: proto.ContextInfo.ExternalAdReplyInfo.MediaType | number
	sourceApp?: string
	showAdAttribution?: boolean
	containsAutoReply?: boolean
}

type MessageWrapperOptions = {
	viewOnce?: boolean
	viewOnceV2?: boolean
	viewOnceV2Extension?: boolean
	ephemeral?: boolean
	isLottie?: boolean
	groupStatus?: boolean
	ai?: boolean
	secureMetaServiceLabel?: boolean
	externalAdReply?: ExternalAdReplyOptions
}

type Editable = {
	edit?: WAMessageKey
}
type WithDimensions = {
	width?: number
	height?: number
}

export type PollMessageOptions = {
	name: string
	selectableCount?: number
	values: string[]
	/** 32 byte message secret to encrypt poll selections */
	messageSecret?: Uint8Array
	toAnnouncementGroup?: boolean
}

export type EventMessageOptions = {
	name: string
	description?: string
	startDate: Date
	endDate?: Date
	location?: WALocationMessage
	call?: 'audio' | 'video'
	isCancelled?: boolean
	isScheduleCall?: boolean
	extraGuestsAllowed?: boolean
	messageSecret?: Uint8Array<ArrayBufferLike>
}

export type AlbumMessageOptions = {
	/** Number of images expected in the album */
	expectedImageCount?: number
	/** Number of videos expected in the album */
	expectedVideoCount?: number
}

type SharePhoneNumber = {
	sharePhoneNumber: boolean
}

type RequestPhoneNumber = {
	requestPhoneNumber: boolean
}

export type AnyMediaMessageContent = (
	| ({
			image: WAMediaUpload
			caption?: string
			jpegThumbnail?: string
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| ({
			video: WAMediaUpload
			caption?: string
			gifPlayback?: boolean
			jpegThumbnail?: string
			/** if set to true, will send as a `video note` */
			ptv?: boolean
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| {
			audio: WAMediaUpload
			/** if set to true, will send as a `voice note` */
			ptt?: boolean
			/** optionally tell the duration of the audio */
			seconds?: number
	  }
	| ({
			sticker: WAMediaUpload
			isAnimated?: boolean
	  } & WithDimensions)
	| ({
			document: WAMediaUpload
			mimetype: string
			fileName?: string
			caption?: string
	  } & Contextable)
) & { mimetype?: string } & Editable & {
		/** key of the parent albumMessage to associate this media with */
		albumParentKey?: WAMessageKey
	}

export type ButtonReplyInfo = {
	displayText: string
	id: string
	index: number
}

export type GroupInviteInfo = {
	inviteCode: string
	inviteExpiration: number
	text: string
	jid: string
	subject: string
}

export type WASendableProduct = Omit<proto.Message.ProductMessage.IProductSnapshot, 'productImage'> & {
	productImage: WAMediaUpload
}

export type NativeFlowRow = {
	header?: string
	title: string
	description?: string
	id: string
}

export type NativeFlowSection = {
	title: string
	highlight_label?: string
	rows: NativeFlowRow[]
}

export type RegularButton =
	| {
			text: string
			id: string
	  }
	| {
			text: string
			sections: NativeFlowSection[]
	  }
	| proto.Message.ButtonsMessage.IButton

export type NativeFlowButton =
	| {
			text: string
			id: string
			icon?: string
	  }
	| {
			text: string
			call: string
			icon?: string
	  }
	| {
			text: string
			copy: string
			id?: string
			icon?: string
	  }
	| {
			text: string
			url: string
			merchantUrl?: string
			useWebview?: boolean
			icon?: string
	  }
	| {
			text: string
			sections: NativeFlowSection[]
			icon?: string
	  }
	| proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton

export type ListRow = {
	title: string
	description?: string
	rowId?: string
	id?: string
}

export type ListSection = {
	title?: string
	rows: ListRow[]
}

export type HydratedTemplateButtonOption =
	| {
			text: string
			id: string
			index?: number
	  }
	| {
			text: string
			url: string
			index?: number
			webviewPresentation?: proto.HydratedTemplateButton.HydratedURLButton.WebviewPresentationType
	  }
	| {
			text: string
			call: string
			index?: number
	  }
	| proto.IHydratedTemplateButton

export type InteractiveCard = {
	title?: string
	subtitle?: string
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
	image?: WAMediaUpload
	video?: WAMediaUpload
	document?: WAMediaUpload
	mimetype?: string
	fileName?: string
	gifPlayback?: boolean
	location?: WALocationMessage
	product?: WASendableProduct
	businessOwnerJid?: string
}

export type FlowReplyInfo = {
	text?: string
	format?: proto.Message.InteractiveResponseMessage.Body.Format | number
	name: string
	paramsJson: string
	version?: number
}

export type RichResponseCodeBlock = {
	highlightType?: proto.AIRichResponseCodeMetadata.AIRichResponseCodeHighlightType | number
	codeContent: string
}

export type RichResponseTableRow = {
	isHeading?: boolean
	items: string[]
}

export type RichResponseSubMessageInput =
	| { text: string }
	| { language?: string; code: RichResponseCodeBlock[] }
	| { title?: string; table: RichResponseTableRow[] }
	| proto.IAIRichResponseSubMessage

export type RichResponseInlineLink = {
	text: string
	title?: string
	url: string
}

export type AnyRegularMessageContent = (
	| ({
			text: string
			linkPreview?: WAUrlInfo | null
	  } & Mentionable &
			Contextable &
			Editable)
	| ({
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
			location?: WALocationMessage
	  } & Mentionable &
			Contextable)
	| ({
			sections: ListSection[]
			buttonText?: string
			title?: string
			text?: string
			description?: string
			footer?: string
			listType?: proto.Message.ListMessage.ListType
	  } & Mentionable &
			Contextable)
	| ({
			nativeFlow: NativeFlowButton[]
			title?: string
			subtitle?: string
			text?: string
			caption?: string
			body?: string
			footer?: string
			audioFooter?: WAMediaUpload
			optionText?: string
			optionTitle?: string
			offerText?: string
			offerCode?: string
			offerUrl?: string
			offerExpiration?: number | Date
			interactiveAsTemplate?: boolean
			image?: WAMediaUpload
			video?: WAMediaUpload
			document?: WAMediaUpload
			mimetype?: string
			fileName?: string
			gifPlayback?: boolean
			location?: WALocationMessage
			product?: WASendableProduct
			businessOwnerJid?: string
	  } & Mentionable &
			Contextable)
	| ({
			cards: InteractiveCard[]
			title?: string
			subtitle?: string
			text?: string
			caption?: string
			body?: string
			footer?: string
			audioFooter?: WAMediaUpload
			carouselCardType?: proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType
			interactiveAsTemplate?: boolean
	  } & Mentionable &
			Contextable)
	| ({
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
			location?: WALocationMessage
	  } & Mentionable &
			Contextable)
	| ({
			flowReply: FlowReplyInfo
	  } & Contextable)
	| ({
			richResponse: RichResponseSubMessageInput[]
			disclaimerText?: string
			submessages?: proto.IAIRichResponseSubMessage[]
	  } & Contextable)
	| ({
			code: string
			language?: string
			disclaimerText?: string
			headerText?: string
			contentText?: string
			footerText?: string
	  } & Contextable)
	| ({
			table: string[][]
			title?: string
			noHeading?: boolean
			disclaimerText?: string
			headerText?: string
			contentText?: string
			footerText?: string
	  } & Contextable)
	| ({
			links: RichResponseInlineLink[]
			disclaimerText?: string
			headerText?: string
			contentText?: string
			footerText?: string
	  } & Contextable)
	| AnyMediaMessageContent
	| { event: EventMessageOptions }
	| ({
			poll: PollMessageOptions
	  } & Mentionable &
			Contextable &
			Editable)
	| ({
			album: AlbumMessageOptions
	  } & Contextable &
			Mentionable)
	| {
			contacts: {
				displayName?: string
				contacts: proto.Message.IContactMessage[]
			}
	  }
	| {
			location: WALocationMessage
	  }
	| { react: proto.Message.IReactionMessage }
	| {
			buttonReply: ButtonReplyInfo
			type: 'template' | 'plain'
	  }
	| {
			groupInvite: GroupInviteInfo
	  }
	| {
			listReply: Omit<proto.Message.IListResponseMessage, 'contextInfo'>
	  }
	| {
			pin: WAMessageKey
			type: proto.PinInChat.Type
			/**
			 * 24 hours, 7 days, 30 days
			 */
			time?: 86400 | 604800 | 2592000
	  }
	| {
			product: WASendableProduct
			businessOwnerJid?: string
			body?: string
			footer?: string
	  }
	| {
			paymentInviteServiceType: proto.Message.PaymentInviteMessage.ServiceType | number
			expiryTimestamp?: number
	  }
	| {
			requestPaymentFrom: string
			text?: string
			amount1000?: number
			currencyCode?: string
			expiryTimestamp?: number
	  }
	| {
			orderText: string
			thumbnail?: Buffer
			orderTitle?: string
			itemCount?: number
			sellerJid?: string
			token?: string
			totalAmount1000?: number
			totalCurrencyCode?: string
	  }
	| {
			invoiceNote: string
			image?: WAMediaUpload
	  }
	| (proto.IMessage & {
			raw: true
	  })
	| SharePhoneNumber
	| RequestPhoneNumber
) &
	MessageWrapperOptions

export type AnyMessageContent =
	| AnyRegularMessageContent
	| {
			forward: WAMessage
			force?: boolean
	  }
	| {
			/** Delete your message or anyone's message in a group (admin required) */
			delete: WAMessageKey
	  }
	| {
			disappearingMessagesInChat: boolean | number
	  }
	| {
			limitSharing: boolean
	  }

export type GroupMetadataParticipants = Pick<GroupMetadata, 'participants'>

type MinimalRelayOptions = {
	/** override the message ID with a custom provided string */
	messageId?: string
	/** should we use group metadata cache, or fetch afresh from the server; default assumed to be "true" */
	useCachedGroupMetadata?: boolean
}

export type MessageRelayOptions = MinimalRelayOptions & {
	/** only send to a specific participant; used when a message decryption fails for a single user */
	participant?: { jid: string; count: number }
	/** additional attributes to add to the WA binary node */
	additionalAttributes?: { [_: string]: string }
	additionalNodes?: BinaryNode[]
	/** should we use the devices cache, or fetch afresh from the server; default assumed to be "true" */
	useUserDevicesCache?: boolean
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
}

export type MiscMessageGenerationOptions = MinimalRelayOptions & {
	/** optional, if you want to manually set the timestamp of the message */
	timestamp?: Date
	/** the message you want to quote */
	quoted?: WAMessage
	/** disappearing messages settings */
	ephemeralExpiration?: number | string
	/** timeout for media upload to WA server */
	mediaUploadTimeoutMs?: number
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
	/** backgroundcolor for status */
	backgroundColor?: string
	/** font type for status */
	font?: number
	/** if it is broadcast */
	broadcast?: boolean
}
export type MessageGenerationOptionsFromContent = MiscMessageGenerationOptions & {
	userJid: string
}

export type WAMediaUploadFunction = (
	encFilePath: string,
	opts: { fileEncSha256B64: string; mediaType: MediaType; timeoutMs?: number; newsletter?: boolean }
) => Promise<{
	mediaUrl: string
	directPath: string
	meta_hmac?: string
	ts?: number
	fbid?: number
	handle?: string
}>

export type MediaGenerationOptions = {
	logger?: ILogger
	mediaTypeOverride?: MediaType
	upload: WAMediaUploadFunction
	/** cache media so it does not have to be uploaded again */
	mediaCache?: CacheStore

	mediaUploadTimeoutMs?: number

	options?: RequestInit

	backgroundColor?: string

	font?: number
}
export type MessageContentGenerationOptions = MediaGenerationOptions & {
	getUrlInfo?: (text: string) => Promise<WAUrlInfo | undefined>
	getProfilePicUrl?: (jid: string, type: 'image' | 'preview') => Promise<string | undefined>
	getCallLink?: (type: 'audio' | 'video', event?: { startTime: number }) => Promise<string | undefined>
	jid?: string
}
export type MessageGenerationOptions = MessageContentGenerationOptions & MessageGenerationOptionsFromContent

/**
 * Type of message upsert
 * 1. notify => notify the user, this message was just received
 * 2. append => append the message to the chat history, no notification required
 */
export type MessageUpsertType = 'append' | 'notify'

export type MessageUserReceipt = proto.IUserReceipt

export type WAMessageUpdate = { update: Partial<WAMessage>; key: WAMessageKey }

export type WAMessageCursor = { before: WAMessageKey | undefined } | { after: WAMessageKey | undefined }

export type MessageUserReceiptUpdate = { key: WAMessageKey; receipt: MessageUserReceipt }

export type MediaDecryptionKeyInfo = {
	iv: Uint8Array
	cipherKey: Uint8Array
	macKey?: Uint8Array
}

export type MinimalMessage = Pick<WAMessage, 'key' | 'messageTimestamp'>

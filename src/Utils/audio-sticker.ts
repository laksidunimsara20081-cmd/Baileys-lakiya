import $protobuf from 'protobufjs/minimal.js'
import { proto } from '../../WAProto/index.js'

export const AUDIO_STICKER_MESSAGE_FIELD = 134
export const AUDIO_STICKER_MESSAGE_WIRE_TAG = (AUDIO_STICKER_MESSAGE_FIELD << 3) | 2

export const STICKER_AUDIO_MESSAGE_FIELD = 26
export const STICKER_AUDIO_MESSAGE_WIRE_TAG = (STICKER_AUDIO_MESSAGE_FIELD << 3) | 2

export type StickerMessageWithAudio = proto.Message.IStickerMessage & {
	audioMessage?: proto.Message.IAudioMessage | null
}

export type MessageWithAudioSticker = proto.IMessage & {
	audioStickerMessage?: proto.Message.IFutureProofMessage | null
}

type PatchedMessageStatics = typeof proto.Message & {
	__audioStickerPatched?: boolean
}

type PatchedStickerStatics = typeof proto.Message.StickerMessage & {
	__audioStickerPatched?: boolean
}

const getSubReaderSlice = (reader: $protobuf.Reader | Uint8Array, length?: number) => {
	const r = reader instanceof $protobuf.Reader ? reader : $protobuf.Reader.create(reader)
	const start = r.pos
	const end = length === undefined ? r.len : r.pos + length
	return { reader: r, start, end }
}

const scanLengthDelimitedField = (
	buf: Uint8Array,
	start: number,
	end: number,
	fieldNumber: number
): Uint8Array | null => {
	const sub = $protobuf.Reader.create(buf)
	sub.pos = start
	sub.len = end
	let matched: Uint8Array | null = null
	while (sub.pos < end) {
		const tag = sub.uint32()
		const wireType = tag & 7
		if (tag >>> 3 === fieldNumber && wireType === 2) {
			matched = sub.bytes()
		} else {
			sub.skipType(wireType)
		}
	}

	return matched
}

export const getAudioStickerInnerMessage = (
	content: proto.IMessage | null | undefined
): proto.Message.IFutureProofMessage | null | undefined => {
	if (!content) {
		return undefined
	}

	return (content as MessageWithAudioSticker).audioStickerMessage
}

export const getStickerAttachedAudio = (
	sticker: proto.Message.IStickerMessage | null | undefined
): proto.Message.IAudioMessage | null | undefined => {
	if (!sticker) {
		return undefined
	}

	return (sticker as StickerMessageWithAudio).audioMessage
}

/**
 * Adds wire-level encode/decode/fromObject support for WhatsApp sound stickers
 * (`Message.audioStickerMessage` field 134 and `StickerMessage.audioMessage` field 26)
 * without hand-editing generated `WAProto` files.
 */
export const ensureAudioStickerProtoSupport = (): void => {
	const Msg = proto.Message as PatchedMessageStatics | undefined
	if (!Msg || Msg.__audioStickerPatched) {
		return
	}

	const StickerMsg = Msg.StickerMessage as PatchedStickerStatics | undefined
	if (StickerMsg && !StickerMsg.__audioStickerPatched) {
		const origStickerEncode = StickerMsg.encode
		StickerMsg.encode = function (message: proto.Message.IStickerMessage, writer?: $protobuf.Writer) {
			const msgWithAudio = message as StickerMessageWithAudio | null | undefined
			const hasOwnAudio = !!msgWithAudio && Object.prototype.hasOwnProperty.call(msgWithAudio, 'audioMessage')
			const attached = hasOwnAudio ? msgWithAudio.audioMessage : undefined
			if (hasOwnAudio) {
				delete msgWithAudio.audioMessage
			}

			try {
				const w = origStickerEncode.call(this, message, writer)
				if (attached && Msg.AudioMessage) {
					Msg.AudioMessage.encode(attached, w.uint32(STICKER_AUDIO_MESSAGE_WIRE_TAG).fork()).ldelim()
				}

				return w
			} finally {
				if (hasOwnAudio) {
					msgWithAudio.audioMessage = attached
				}
			}
		}

		const origStickerDecode = StickerMsg.decode
		StickerMsg.decode = function (reader: $protobuf.Reader | Uint8Array, length?: number) {
			const { reader: r, start, end } = getSubReaderSlice(reader, length)
			const out = origStickerDecode.call(this, r, length) as proto.Message.StickerMessage & StickerMessageWithAudio
			const rawAudio = scanLengthDelimitedField(r.buf, start, end, STICKER_AUDIO_MESSAGE_FIELD)
			if (rawAudio && Msg.AudioMessage) {
				out.audioMessage = Msg.AudioMessage.decode(rawAudio)
			}

			return out
		}

		const origStickerFromObject = StickerMsg.fromObject
		StickerMsg.fromObject = function (object: { [k: string]: unknown }) {
			const out = origStickerFromObject.call(this, object) as proto.Message.StickerMessage & StickerMessageWithAudio
			const rawAudio = object?.['audioMessage']
			if (rawAudio && typeof rawAudio === 'object' && Msg.AudioMessage) {
				out.audioMessage = Msg.AudioMessage.fromObject(rawAudio as { [k: string]: unknown })
			}

			return out
		}

		StickerMsg.__audioStickerPatched = true
	}

	const origMsgEncode = Msg.encode
	Msg.encode = function (message: proto.IMessage, writer?: $protobuf.Writer) {
		const msgWithWrapper = message as MessageWithAudioSticker | null | undefined
		const hasOwnWrapper =
			!!msgWithWrapper && Object.prototype.hasOwnProperty.call(msgWithWrapper, 'audioStickerMessage')
		const wrapper = hasOwnWrapper ? msgWithWrapper.audioStickerMessage : undefined
		const hasOwnSticker = !!msgWithWrapper && Object.prototype.hasOwnProperty.call(msgWithWrapper, 'stickerMessage')
		const ownSticker = hasOwnSticker ? msgWithWrapper.stickerMessage : undefined

		if (wrapper && msgWithWrapper) {
			delete msgWithWrapper.audioStickerMessage
			if (hasOwnSticker) {
				delete msgWithWrapper.stickerMessage
			}
		}

		try {
			const w = origMsgEncode.call(this, message, writer)
			if (wrapper && Msg.FutureProofMessage) {
				Msg.FutureProofMessage.encode(wrapper, w.uint32(AUDIO_STICKER_MESSAGE_WIRE_TAG).fork()).ldelim()
			}

			return w
		} finally {
			if (wrapper && msgWithWrapper) {
				msgWithWrapper.audioStickerMessage = wrapper
				if (hasOwnSticker) {
					msgWithWrapper.stickerMessage = ownSticker
				}
			}
		}
	}

	const origMsgDecode = Msg.decode
	Msg.decode = function (reader: $protobuf.Reader | Uint8Array, length?: number) {
		const { reader: r, start, end } = getSubReaderSlice(reader, length)
		const out = origMsgDecode.call(this, r, length) as proto.Message & MessageWithAudioSticker
		const rawWrapper = scanLengthDelimitedField(r.buf, start, end, AUDIO_STICKER_MESSAGE_FIELD)
		if (rawWrapper && Msg.FutureProofMessage) {
			out.audioStickerMessage = Msg.FutureProofMessage.decode(rawWrapper)
		}

		return out
	}

	const origMsgFromObject = Msg.fromObject
	Msg.fromObject = function (object: { [k: string]: unknown }) {
		const out = origMsgFromObject.call(this, object) as proto.Message & MessageWithAudioSticker
		const rawWrapper = object?.['audioStickerMessage']
		if (rawWrapper && typeof rawWrapper === 'object' && Msg.FutureProofMessage) {
			const wrapperObj = rawWrapper as { message?: { stickerMessage?: StickerMessageWithAudio } }
			const decodedWrapper = Msg.FutureProofMessage.fromObject(rawWrapper as { [k: string]: unknown })
			const rawAudio = wrapperObj.message?.stickerMessage?.audioMessage
			if (rawAudio && decodedWrapper.message?.stickerMessage && Msg.AudioMessage) {
				;(decodedWrapper.message.stickerMessage as StickerMessageWithAudio).audioMessage = Msg.AudioMessage.fromObject(
					rawAudio as { [k: string]: unknown }
				)
			}

			out.audioStickerMessage = decodedWrapper
			delete out.stickerMessage
		}

		return out
	}

	Msg.__audioStickerPatched = true
}

ensureAudioStickerProtoSupport()

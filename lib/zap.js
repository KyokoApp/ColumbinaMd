import crypto from 'node:crypto'

let proto
let prepareWAMessageMedia
let generateMessageIDV2

try {
    const pkg = await import('@whiskeysockets/baileys')
    proto = pkg.proto
    prepareWAMessageMedia = pkg.prepareWAMessageMedia
    generateMessageIDV2 = pkg.generateMessageIDV2
} catch {
    const pkg = await import('baileys')
    proto = pkg.proto
    prepareWAMessageMedia = pkg.prepareWAMessageMedia
    generateMessageIDV2 = pkg.generateMessageIDV2
}

// WhatsApp Zaps memakai nama protokol lama "Instant":
// Message.instantImageMessage = field 135 (ImageMessage)
// Message.instantVideoMessage = field 140 (VideoMessage)
// Baileys 6.x di ColumbinaMd belum mengenal kedua field ini, jadi
// encode/decode-nya ditambal di sini tanpa mengganti library Baileys.
const ZAP_FIELDS = {
    instantImageMessage: { fieldNumber: 135, type: 'image', innerName: 'ImageMessage' },
    instantVideoMessage: { fieldNumber: 140, type: 'video', innerName: 'VideoMessage' }
}

let patchInstalled = false
let nativeSupport = false

function detectNativeSupport() {
    try {
        const encoded = proto.Message.encode({
            instantImageMessage: { caption: 'zap-probe' }
        }).finish()
        return encoded.length > 0
    } catch {
        return false
    }
}

function readVarint(bytes, offset) {
    let value = 0n
    let shift = 0n
    let pos = offset
    while (pos < bytes.length && pos - offset < 10) {
        const byte = bytes[pos++]
        value |= BigInt(byte & 0x7f) << shift
        if ((byte & 0x80) === 0) return { value, next: pos }
        shift += 7n
    }
    return null
}

function scanZapFields(bytes) {
    const found = {}
    let pos = 0
    while (pos < bytes.length) {
        const tag = readVarint(bytes, pos)
        if (!tag) break
        pos = tag.next
        const fieldNumber = Number(tag.value >> 3n)
        const wireType = Number(tag.value & 7n)

        if (wireType === 0) {
            const value = readVarint(bytes, pos)
            if (!value) break
            pos = value.next
        } else if (wireType === 1) {
            pos += 8
        } else if (wireType === 5) {
            pos += 4
        } else if (wireType === 2) {
            const length = readVarint(bytes, pos)
            if (!length) break
            pos = length.next
            const size = Number(length.value)
            if (!Number.isSafeInteger(size) || pos + size > bytes.length) break
            const payload = bytes.subarray(pos, pos + size)
            for (const [name, spec] of Object.entries(ZAP_FIELDS)) {
                if (spec.fieldNumber === fieldNumber) {
                    try {
                        found[name] = proto.Message[spec.innerName].decode(payload)
                    } catch {}
                }
            }
            pos += size
        } else {
            break
        }
        if (pos > bytes.length) break
    }
    return found
}

export function installZapProtoPatch() {
    if (patchInstalled) return { nativeSupport }
    patchInstalled = true
    nativeSupport = detectNativeSupport()
    if (nativeSupport) return { nativeSupport }

    const originalEncode = proto.Message.encode.bind(proto.Message)
    proto.Message.encode = (message, writer) => {
        const output = originalEncode(message, writer)
        for (const [name, spec] of Object.entries(ZAP_FIELDS)) {
            const inner = message?.[name]
            if (!inner) continue
            output.uint32((spec.fieldNumber << 3) | 2).fork()
            proto.Message[spec.innerName].encode(inner, output)
            output.ldelim()
        }
        return output
    }

    const originalDecode = proto.Message.decode.bind(proto.Message)
    proto.Message.decode = (reader, length) => {
        const decoded = originalDecode(reader, length)
        const bytes = reader instanceof Uint8Array
            ? reader
            : (reader?.buf instanceof Uint8Array ? reader.buf : null)
        if (bytes) {
            const zapFields = scanZapFields(bytes)
            for (const [name, value] of Object.entries(zapFields)) {
                if (!decoded[name]) decoded[name] = value
            }
        }
        return decoded
    }

    return { nativeSupport }
}

export function getZapMedia(message) {
    if (!message) return null
    if (message.instantImageMessage) {
        return { type: 'image', field: 'instantImageMessage', media: message.instantImageMessage }
    }
    if (message.instantVideoMessage) {
        return { type: 'video', field: 'instantVideoMessage', media: message.instantVideoMessage }
    }
    return null
}

export function isZapMessage(message) {
    return Boolean(getZapMedia(message))
}

/**
 * Kirim foto/video sebagai WhatsApp Zap (Instant) native.
 * Penerima yang aplikasinya belum mendukung Zaps mungkin tidak
 * menampilkan pesan ini; tidak ada fallback diam-diam ke media biasa.
 */
export async function sendZap(conn, jid, { buffer, type, caption = '', mimetype, quoted = null } = {}) {
    installZapProtoPatch()

    if (!conn?.relayMessage || !conn?.waUploadToServer) {
        throw new Error('Socket Baileys belum siap untuk mengirim Zap.')
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Media Zap kosong.')
    }
    if (!['image', 'video'].includes(type)) {
        throw new Error('Zap hanya mendukung foto atau video.')
    }
    if (typeof prepareWAMessageMedia !== 'function') {
        throw new Error('prepareWAMessageMedia tidak tersedia di versi Baileys ini.')
    }

    const prepared = await prepareWAMessageMedia(
        { [type]: buffer, ...(mimetype ? { mimetype } : {}) },
        { upload: conn.waUploadToServer }
    )
    const inner = prepared?.[`${type}Message`]
    if (!inner) throw new Error(`Gagal menyiapkan ${type} untuk Zap.`)

    if (caption) inner.caption = String(caption)

    if (quoted?.key) {
        inner.contextInfo = {
            ...(inner.contextInfo || {}),
            stanzaId: quoted.key.id,
            participant: quoted.sender || quoted.key.participant || quoted.key.remoteJid,
            remoteJid: quoted.chat || quoted.key.remoteJid,
            ...(quoted.message ? { quotedMessage: quoted.message } : {})
        }
    }

    const field = type === 'image' ? 'instantImageMessage' : 'instantVideoMessage'
    const content = {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2
        },
        [field]: inner
    }

    const messageId = typeof generateMessageIDV2 === 'function'
        ? generateMessageIDV2()
        : crypto.randomBytes(16).toString('hex').toUpperCase()

    await conn.relayMessage(jid, content, {
        messageId,
        additionalAttributes: { type: 'media', mediatype: `instant_${type}` }
    })

    return {
        key: { remoteJid: jid, fromMe: true, id: messageId },
        message: content
    }
}

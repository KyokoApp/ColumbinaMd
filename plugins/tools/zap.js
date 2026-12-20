import { sendZap } from '../../lib/zap.js'

const MAX_ZAP_BYTES = 16 * 1024 * 1024
const MAX_ZAP_VIDEO_SECONDS = 12

let handler = async (m, { conn, usedPrefix, command, text }) => {
    const q = m.quoted ? m.quoted : m
    const mime = (q.msg || q).mimetype || ''
    const isImage = /image/.test(mime)
    const isVideo = /video/.test(mime)

    if (!isImage && !isVideo) {
        return m.reply(
            `⚡ Balas (*reply*) foto atau video maksimal ${MAX_ZAP_VIDEO_SECONDS} detik dengan perintah:\n` +
            `*${usedPrefix + command} <caption opsional>*\n\n` +
            `Media akan dikirim sebagai WhatsApp Zap native (hilang setelah 24 jam, bisa diputar ulang, screenshot diblokir di aplikasi penerima yang mendukung).`
        )
    }

    const seconds = Number(q.msg?.seconds || 0)
    if (isVideo && seconds > MAX_ZAP_VIDEO_SECONDS) {
        return m.reply(`⚡ Video Zap maksimal ${MAX_ZAP_VIDEO_SECONDS} detik. Video ini ${seconds} detik, potong dulu ya.`)
    }

    await m.react('⏳')
    try {
        const media = await q.download?.()
        if (!Buffer.isBuffer(media) || media.length === 0) {
            throw new Error('Gagal mengunduh media dari pesan.')
        }
        if (media.length > MAX_ZAP_BYTES) {
            throw new Error('Media terlalu besar untuk Zap (maksimal 16 MB).')
        }

        await sendZap(conn, m.chat, {
            buffer: media,
            type: isVideo ? 'video' : 'image',
            caption: text || '',
            mimetype: mime || undefined,
            quoted: m.quoted ? m : null
        })
        await m.react('⚡')
    } catch (e) {
        console.error('[zap]', e)
        await m.react('❌')
        await m.reply(`[FAIL] Gagal mengirim Zap: ${e.message || e}`)
    }
}

handler.help = ['zap <reply foto/video>']
handler.tags = ['tools', 'media']
handler.command = /^(zap|zaps|instant)$/i
handler.limit = true

export default handler

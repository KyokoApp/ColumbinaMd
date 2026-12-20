import fs from 'fs'
import path from 'path'

const DB_FILE = './database.json'
const BACKUP_FILE = './database.json.bak'

let loaded = false
let saveTimer = null
let lastSavedJson = ''

function emptyData() {
    return {
        users: {},
        chats: {},
        settings: {}
    }
}

function normalizeData(parsed) {
    return {
        users: parsed?.users || {},
        chats: parsed?.chats || {},
        settings: parsed?.settings || {}
    }
}

function readDatabaseFile(file) {
    const raw = fs.readFileSync(file, 'utf-8')
    return normalizeData(JSON.parse(raw))
}

/**
 * Inisialisasi dan memuat database JSON.
 * Aman dipanggil ulang saat reconnect: data dan timer tidak dibuat ulang.
 */
export function loadDatabase() {
    if (loaded && global.db?.data) return global.db.data

    global.db = { data: emptyData() }

    let loadedFrom = null
    if (fs.existsSync(DB_FILE)) {
        try {
            global.db.data = readDatabaseFile(DB_FILE)
            loadedFrom = DB_FILE
        } catch (e) {
            console.error('[DATABASE] Gagal membaca database.json:', e.message)

            if (fs.existsSync(BACKUP_FILE)) {
                try {
                    global.db.data = readDatabaseFile(BACKUP_FILE)
                    loadedFrom = BACKUP_FILE
                    console.error('[DATABASE] Menggunakan backup database.json.bak.')
                } catch (backupError) {
                    console.error('[DATABASE] Backup juga gagal dibaca:', backupError.message)
                }
            }

            if (!loadedFrom) {
                const corruptFile = `./database.corrupt-${Date.now()}.json`
                try {
                    fs.copyFileSync(DB_FILE, corruptFile)
                    console.error(`[DATABASE] File rusak disalin ke ${corruptFile}.`)
                } catch (_) {}
            }
        }
    } else if (fs.existsSync(BACKUP_FILE)) {
        try {
            global.db.data = readDatabaseFile(BACKUP_FILE)
            loadedFrom = BACKUP_FILE
        } catch (e) {
            console.error('[DATABASE] Gagal membaca backup database:', e.message)
        }
    }

    lastSavedJson = loadedFrom === DB_FILE
        ? JSON.stringify(global.db.data, null, 2)
        : ''
    loaded = true

    if (!saveTimer) {
        saveTimer = setInterval(() => {
            saveDatabase()
        }, 10000)
        saveTimer.unref?.()
    }

    return global.db.data
}

/**
 * Menyimpan data ke database.json secara atomik.
 * File lama yang valid disalin ke database.json.bak sebelum diganti.
 */
export function saveDatabase() {
    if (!global.db?.data) return false

    let json
    try {
        json = JSON.stringify(global.db.data, null, 2)
    } catch (e) {
        console.error('[DATABASE SAVE ERROR]:', e.message)
        return false
    }

    if (json === lastSavedJson && fs.existsSync(DB_FILE)) return true

    const tempFile = `${DB_FILE}.tmp-${process.pid}-${Date.now()}`
    try {
        const fd = fs.openSync(tempFile, 'w')
        try {
            fs.writeFileSync(fd, json, 'utf-8')
            fs.fsyncSync(fd)
        } finally {
            fs.closeSync(fd)
        }

        if (fs.existsSync(DB_FILE)) {
            try {
                readDatabaseFile(DB_FILE)
                fs.copyFileSync(DB_FILE, BACKUP_FILE)
            } catch (_) {}
        }

        fs.renameSync(tempFile, DB_FILE)
        lastSavedJson = json
        return true
    } catch (e) {
        console.error('[DATABASE SAVE ERROR]:', e.message)
        try {
            if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile)
        } catch (_) {}
        return false
    }
}

export function getDatabasePath() {
    return path.resolve(DB_FILE)
}

import fs from 'fs'
import path from 'path'
import config from '../config.js'
import { loadPlugin } from './plugins.js'
import { saveDatabase } from './database.js'

const REPO_OWNER = 'KyokoApp'
const REPO_NAME = 'ColumbinaMd'
const GITHUB_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}`
const RAW_URL = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}`
const FETCH_TIMEOUT_MS = 15000
const SAFE_ROOT_FILES = new Set([
    'config.js',
    'handler.js',
    'index.js',
    'README.md',
    'package.json',
    'LICENSE',
    '.gitignore'
])
const SAFE_PREFIXES = ['plugins/', 'lib/', 'assets/']

function ensureSettings() {
    if (!global.db?.data) return
    if (!global.db.data.settings) global.db.data.settings = {}
    const s = global.db.data.settings
    if (!s.lastCommit) s.lastCommit = ''
    if (!Array.isArray(s.ignoredCommits)) s.ignoredCommits = []
}

function isIgnoredCommit(commit, ignoredCommits) {
    return ignoredCommits.some(ignored => {
        const value = String(ignored || '').trim().toLowerCase()
        return value && (
            value === commit.sha.toLowerCase() ||
            value === commit.shortSha.toLowerCase() ||
            commit.sha.toLowerCase().startsWith(value)
        )
    })
}

export async function getUnappliedCommits(limit = 10) {
    ensureSettings()
    const current = global.db.data.settings.lastCommit || ''
    const ignoredCommits = global.db.data.settings.ignoredCommits || []
    const allCommits = await fetchLatestCommits(limit)
    if (!allCommits.length) return { current, unapplied: [], latest: null }

    const latest = allCommits[0]
    let unapplied

    if (!current) {
        unapplied = allCommits
    } else {
        const matchIndex = allCommits.findIndex(c =>
            c.sha === current ||
            c.shortSha === current ||
            current.startsWith(c.shortSha)
        )
        if (matchIndex === 0) unapplied = []
        else if (matchIndex > 0) unapplied = allCommits.slice(0, matchIndex)
        else unapplied = allCommits
    }

    unapplied = unapplied.filter(commit => !isIgnoredCommit(commit, ignoredCommits))
    return {
        current: current || 'Belum tercatat',
        unapplied,
        latest
    }
}

async function fetchWithTimeout(url, options = {}) {
    return fetch(url, {
        ...options,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
}

export async function fetchLatestCommits(limit = 5) {
    try {
        const safeLimit = Math.max(1, Math.min(100, Number(limit) || 5))
        const res = await fetchWithTimeout(`${GITHUB_API}/commits?per_page=${safeLimit}`, {
            headers: {
                'User-Agent': 'ColumbinaMd-Updater',
                'Accept': 'application/vnd.github.v3+json'
            }
        })
        if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
        const list = await res.json()
        if (!Array.isArray(list)) return []

        return list.map(c => ({
            sha: c.sha,
            shortSha: c.sha.slice(0, 7),
            message: c.commit?.message?.split('\n')[0] || 'Update pembaruan',
            author: c.commit?.author?.name || 'KyokoApp',
            date: c.commit?.author?.date || new Date().toISOString()
        }))
    } catch (e) {
        console.error('[OTA FETCH ERROR]', e.message)
        return []
    }
}

function assertValidSha(sha) {
    const value = String(sha || '').trim()
    if (!/^[0-9a-f]{7,40}$/i.test(value)) {
        throw new Error('SHA commit tidak valid.')
    }
    return value
}

export async function fetchCommitDetail(sha) {
    try {
        const safeSha = assertValidSha(sha)
        const res = await fetchWithTimeout(`${GITHUB_API}/commits/${safeSha}`, {
            headers: {
                'User-Agent': 'ColumbinaMd-Updater',
                'Accept': 'application/vnd.github.v3+json'
            }
        })
        if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
        return await res.json()
    } catch (e) {
        console.error('[OTA COMMIT DETAIL ERROR]', e.message)
        return null
    }
}

export async function hasPendingUpdates() {
    const { unapplied } = await getUnappliedCommits(5)
    return unapplied.length > 0
}

function normalizeRepoPath(filename) {
    const normalized = String(filename || '').replace(/\\/g, '/')
    if (
        !normalized ||
        normalized.startsWith('/') ||
        normalized.split('/').includes('..') ||
        normalized.includes('\0')
    ) return null

    const isSafe = SAFE_ROOT_FILES.has(normalized) ||
        SAFE_PREFIXES.some(prefix => normalized.startsWith(prefix))
    if (!isSafe) return null

    const root = path.resolve(process.cwd())
    const localPath = path.resolve(root, normalized)
    if (localPath !== root && !localPath.startsWith(root + path.sep)) return null

    return { filename: normalized, localPath }
}

function encodeRepoPath(filename) {
    return filename.split('/').map(encodeURIComponent).join('/')
}

async function downloadRepoFile(ref, filename) {
    const res = await fetchWithTimeout(`${RAW_URL}/${encodeURIComponent(ref)}/${encodeRepoPath(filename)}`, {
        headers: { 'User-Agent': 'ColumbinaMd-Updater' }
    })
    if (!res.ok) {
        throw new Error(`Gagal mengunduh ${filename}: HTTP ${res.status}`)
    }
    return Buffer.from(await res.arrayBuffer())
}

function readPreservedConfig() {
    const preserved = {
        owners: [],
        pairingNumber: '',
        customPairingCode: '',
        namebot: '',
        ownerName: '',
        thumbnail: '',
        autoFollowChannel: '',
        sessionDir: ''
    }

    // Nilai runtime adalah sumber paling mutakhir untuk field sederhana.
    if (Array.isArray(config.owners)) {
        preserved.owners = config.owners
            .map(owner => String(Array.isArray(owner) ? owner[0] : owner).replace(/[^0-9]/g, ''))
            .filter(owner => owner.length >= 7)
    }
    for (const key of [
        'pairingNumber',
        'customPairingCode',
        'namebot',
        'ownerName',
        'thumbnail',
        'autoFollowChannel',
        'sessionDir'
    ]) {
        if (typeof config[key] === 'string') preserved[key] = config[key]
    }

    return preserved
}

function restorePreservedConfig(content, preserved) {
    let result = content.toString('utf-8')

    if (preserved.owners.length > 0) {
        const formatted = JSON.stringify(preserved.owners, null, 4)
            .replace(/"/g, "'")
            .replace(/\n/g, '\n    ')
        result = result.replace(/owners:\s*(\[[^\]]*\])/, `owners: ${formatted}`)
    }

    for (const key of [
        'pairingNumber',
        'customPairingCode',
        'namebot',
        'ownerName',
        'thumbnail',
        'autoFollowChannel',
        'sessionDir'
    ]) {
        if (!preserved[key]) continue
        const escaped = preserved[key].replace(/\\/g, '\\\\').replace(/'/g, "\\'")
        const pattern = new RegExp(`${key}:\\s*['\"][^'\"]*['\"]`)
        result = result.replace(pattern, `${key}: '${escaped}'`)
    }

    return Buffer.from(result, 'utf-8')
}

function writeFileAtomically(localPath, content) {
    const dir = path.dirname(localPath)
    fs.mkdirSync(dir, { recursive: true })
    const tempPath = `${localPath}.ota-tmp-${process.pid}-${Date.now()}`
    try {
        fs.writeFileSync(tempPath, content)
        fs.renameSync(tempPath, localPath)
    } catch (e) {
        try {
            if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
        } catch (_) {}
        throw e
    }
}

/**
 * Terapkan sekumpulan perubahan yang sudah diunduh seluruhnya.
 * Semua file lama dibackup dulu; bila penerapan gagal, perubahan di-rollback.
 */
async function applyStagedChanges({ writes, deletions, preservedConfig }) {
    const backupRoot = path.resolve(process.cwd(), '.ota-backup', new Date().toISOString().replace(/[:.]/g, '-'))
    const touched = []
    const updated = []
    const deleted = []

    const rememberOriginal = (filename, localPath) => {
        if (touched.some(item => item.filename === filename)) return
        const existed = fs.existsSync(localPath)
        let backupPath = null
        if (existed) {
            backupPath = path.join(backupRoot, filename)
            fs.mkdirSync(path.dirname(backupPath), { recursive: true })
            fs.copyFileSync(localPath, backupPath)
        }
        touched.push({ filename, localPath, existed, backupPath })
    }

    try {
        for (const item of writes) rememberOriginal(item.filename, item.localPath)
        for (const item of deletions) rememberOriginal(item.filename, item.localPath)

        for (const item of writes) {
            const content = item.filename === 'config.js' && preservedConfig
                ? restorePreservedConfig(item.content, preservedConfig)
                : item.content
            writeFileAtomically(item.localPath, content)
            updated.push(item.filename)
        }

        for (const item of deletions) {
            if (fs.existsSync(item.localPath)) {
                fs.unlinkSync(item.localPath)
                deleted.push(item.filename)
            }
        }

        for (const item of writes) {
            if (item.filename.startsWith('plugins/') && item.filename.endsWith('.js')) {
                const loaded = await loadPlugin(item.localPath)
                if (!loaded) {
                    throw new Error(`Plugin hasil update gagal dimuat: ${item.filename}`)
                }
            }
        }

        return { updated, deleted, backupDir: backupRoot }
    } catch (e) {
        // Rollback dalam urutan terbalik.
        for (const item of [...touched].reverse()) {
            try {
                if (item.existed && item.backupPath && fs.existsSync(item.backupPath)) {
                    writeFileAtomically(item.localPath, fs.readFileSync(item.backupPath))
                    if (item.filename.startsWith('plugins/') && item.filename.endsWith('.js')) {
                        await loadPlugin(item.localPath).catch(() => false)
                    }
                } else if (!item.existed && fs.existsSync(item.localPath)) {
                    fs.unlinkSync(item.localPath)
                }
            } catch (rollbackError) {
                console.error(`[OTA ROLLBACK ERROR] ${item.filename}:`, rollbackError.message)
            }
        }
        throw e
    }
}

function updateFlags(filenames) {
    return {
        dependenciesNeedInstall: filenames.includes('package.json'),
        needsRestart: filenames.some(filename =>
            filename === 'index.js' ||
            filename === 'handler.js' ||
            filename === 'config.js' ||
            filename.startsWith('lib/')
        )
    }
}

export async function applyUpdate(sha) {
    ensureSettings()
    const safeSha = assertValidSha(sha)
    const detail = await fetchCommitDetail(safeSha)
    if (!detail || !Array.isArray(detail.files)) {
        throw new Error(`Tidak dapat mengambil rincian commit ${safeSha} dari GitHub.`)
    }

    const writes = []
    const deletions = []

    // Unduh seluruh file terlebih dahulu. Belum ada file lokal yang diubah
    // pada tahap ini, sehingga kegagalan jaringan tidak menghasilkan
    // instalasi setengah jadi.
    for (const file of detail.files) {
        if (file.status === 'renamed' && file.previous_filename) {
            const previous = normalizeRepoPath(file.previous_filename)
            if (previous) deletions.push(previous)
        }

        const target = normalizeRepoPath(file.filename)
        if (!target) continue

        if (file.status === 'removed') {
            deletions.push(target)
            continue
        }

        const content = await downloadRepoFile(detail.sha, target.filename)
        writes.push({ ...target, content })
    }

    const preservedConfig = readPreservedConfig()
    const result = await applyStagedChanges({ writes, deletions, preservedConfig })
    const changedFiles = [...result.updated, ...result.deleted]

    // Tandai commit hanya setelah seluruh perubahan berhasil diterapkan.
    global.db.data.settings.lastCommit = detail.sha
    saveDatabase()

    return {
        sha: detail.sha,
        shortSha: detail.sha.slice(0, 7),
        message: detail.commit?.message?.split('\n')[0] || '',
        updated: result.updated,
        deleted: result.deleted,
        backupDir: result.backupDir,
        ...updateFlags(changedFiles)
    }
}

export async function syncFullRepoUpdate(targetSha = 'main') {
    ensureSettings()
    const ref = targetSha === 'main' ? 'main' : assertValidSha(targetSha)
    const preservedConfig = readPreservedConfig()

    const treeRes = await fetchWithTimeout(`${GITHUB_API}/git/trees/${encodeURIComponent(ref)}?recursive=1`, {
        headers: {
            'User-Agent': 'ColumbinaMd-Updater',
            'Accept': 'application/vnd.github.v3+json'
        }
    })
    if (!treeRes.ok) {
        throw new Error(`Gagal mengambil repositori dari GitHub (HTTP ${treeRes.status})`)
    }

    const treeData = await treeRes.json()
    if (treeData.truncated) {
        throw new Error('Daftar file GitHub terpotong; update menyeluruh dibatalkan agar tidak setengah jadi.')
    }

    const blobs = (treeData.tree || []).filter(item => item.type === 'blob')
    const writes = []

    // Unduh semuanya sebelum mengubah file lokal apa pun.
    for (const blob of blobs) {
        const target = normalizeRepoPath(blob.path)
        if (!target) continue
        const content = await downloadRepoFile(ref, target.filename)
        writes.push({ ...target, content })
    }

    const result = await applyStagedChanges({
        writes,
        deletions: [],
        preservedConfig
    })

    const latestCommits = await fetchLatestCommits(1)
    if (latestCommits.length) {
        global.db.data.settings.lastCommit = latestCommits[0].sha
        saveDatabase()
    }

    return {
        total: result.updated.length,
        updated: result.updated,
        backupDir: result.backupDir,
        preserved: preservedConfig,
        ...updateFlags(result.updated)
    }
}

export function ignoreUpdate(sha) {
    ensureSettings()
    const cleanSha = assertValidSha(sha)
    const s = global.db.data.settings
    if (!s.ignoredCommits.some(value => String(value).toLowerCase() === cleanSha.toLowerCase())) {
        s.ignoredCommits.push(cleanSha)
        saveDatabase()
    }
    return cleanSha
}

export function initOta(conn) {
    ensureSettings()
}

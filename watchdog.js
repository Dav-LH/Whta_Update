const fs = require('fs');
const os = require('os');
const path = require('path');

// Nettoyage périodique des fichiers temporaires du bot.
// Ne touche JAMAIS aux secrets, à la session WhatsApp, ni aux réglages persistés.
const PROTECTED_DIR_NAMES = new Set([
    'auth_info_baileys',
    'auth_info_multi',
    'node_modules',
    '.git',
    'data',
]);

const PROTECTED_FILE_NAMES = new Set([
    '.env',
    'personality.json',
    'runtime_state.json',
    'scheduled_tasks.json',
    'focus_vv.json',
    'ai-config.json',
    'package.json',
    'package-lock.json',
    'token.secret',
]);

const TEMP_DIR_NAMES = ['tmp', 'temp', 'downloads'];
const TEMP_EXTS = new Set([
    '.mp4', '.mov', '.webm', '.jpg', '.jpeg', '.png', '.webp',
    '.ogg', '.opus', '.mp3', '.bin', '.tmp',
]);
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_START_DELAY_MS = 30 * 1000;

function isProtectedName(name) {
    const base = path.basename(name);
    if (PROTECTED_FILE_NAMES.has(base)) return true;
    if (PROTECTED_DIR_NAMES.has(base)) return true;
    if (base.startsWith('.env')) return true;
    if (base.endsWith('.secret')) return true;
    if (base.startsWith('auth_info')) return true;
    return false;
}

function isInsideProtected(fullPath, rootDir) {
    const rel = path.relative(rootDir, fullPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
    const parts = rel.split(path.sep).filter(Boolean);
    return parts.some((part) => isProtectedName(part));
}

function removeFile(filePath, removed) {
    try {
        fs.unlinkSync(filePath);
        removed.push(filePath);
        return true;
    } catch (_) {
        return false;
    }
}

function removeEmptyDir(dirPath, removed) {
    try {
        if (fs.readdirSync(dirPath).length === 0) {
            fs.rmdirSync(dirPath);
            removed.push(dirPath);
        }
    } catch (_) { /* ignore */ }
}

function cleanTree(dir, opts, removed) {
    const { rootDir, maxAgeMs, now } = opts;
    if (!fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }

    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (isProtectedName(entry.name) || isInsideProtected(full, rootDir)) continue;
        try {
            if (entry.isDirectory()) {
                cleanTree(full, opts, removed);
                removeEmptyDir(full, removed);
                continue;
            }
            if (!entry.isFile()) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (TEMP_EXTS.size && ext && !TEMP_EXTS.has(ext) && !entry.name.startsWith('dazbot-')) continue;
            const st = fs.statSync(full);
            if (now - st.mtimeMs >= maxAgeMs) removeFile(full, removed);
        } catch (_) { /* skip locked / vanishing files */ }
    }
}

function cleanOsTemp(maxAgeMs, now, removed) {
    const tmp = os.tmpdir();
    let entries;
    try { entries = fs.readdirSync(tmp, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
        if (!entry.name.startsWith('dazbot-')) continue;
        const full = path.join(tmp, entry.name);
        try {
            const st = fs.statSync(full);
            if (now - st.mtimeMs < maxAgeMs) continue;
            if (entry.isDirectory()) {
                for (const child of fs.readdirSync(full)) {
                    removeFile(path.join(full, child), removed);
                }
                removeEmptyDir(full, removed);
            } else if (entry.isFile()) {
                removeFile(full, removed);
            }
        } catch (_) { /* ignore */ }
    }
}

function sweep(options = {}) {
    const rootDir = path.resolve(options.rootDir || process.cwd());
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const now = options.now || Date.now();
    const removed = [];

    for (const name of TEMP_DIR_NAMES) {
        const dir = path.join(rootDir, name);
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
            cleanTree(dir, { rootDir, maxAgeMs, now }, removed);
        }
    }
    cleanOsTemp(maxAgeMs, now, removed);
    return { rootDir, removed, count: removed.length };
}

function startWatchdog(options = {}) {
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    const startDelayMs = options.startDelayMs ?? DEFAULT_START_DELAY_MS;
    const run = (reason) => {
        try {
            const result = sweep(options);
            if (result.count) {
                console.log(`[WATCHDOG] ${reason}: ${result.count} fichier(s) temporaire(s) expiré(s) supprimé(s).`);
            } else {
                console.log(`[WATCHDOG] ${reason}: rien à nettoyer.`);
            }
            return result;
        } catch (err) {
            console.error('[WATCHDOG] Erreur :', err.message);
            return { removed: [], count: 0, error: err.message };
        }
    };

    const delayTimer = setTimeout(() => run('démarrage'), startDelayMs);
    const intervalTimer = setInterval(() => run('périodique'), intervalMs);
    delayTimer.unref?.();
    intervalTimer.unref?.();

    return {
        run,
        sweep: () => sweep(options),
        stop() {
            clearTimeout(delayTimer);
            clearInterval(intervalTimer);
        },
    };
}

module.exports = {
    startWatchdog,
    sweep,
    isProtectedName,
    isInsideProtected,
    TEMP_DIR_NAMES,
    DEFAULT_MAX_AGE_MS,
    DEFAULT_INTERVAL_MS,
    DEFAULT_START_DELAY_MS,
};

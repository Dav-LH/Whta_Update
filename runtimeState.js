const fs = require('fs');
const path = require('path');

const STATE_FILE = path.join(__dirname, 'runtime_state.json');
const PREFIX_RE = /^[^\s"'\\]{1,3}$/;

function cleanDigits(value, minLen) {
    return String(value || '').replace(/\D/g, '').length >= minLen
        ? String(value || '').replace(/\D/g, '')
        : '';
}

function cleanStringList(value, mapFn) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value) {
        const next = mapFn ? mapFn(item) : String(item || '').trim();
        if (next) out.push(next);
    }
    return out;
}

function normalizeState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const state = {};
    if (typeof raw.prefix === 'string' && PREFIX_RE.test(raw.prefix)) state.prefix = raw.prefix;
    for (const key of ['isActivelyLiking', 'isViewOnly', 'ghostMode', 'focusViewOnly', 'antiDeleteEnabled', 'antiDeleteStatusEnabled', 'sendWelcomeMessage', 'recoverToSelf', 'likePermanentlyOff']) {
        if (typeof raw[key] === 'boolean') state[key] = raw[key];
    }
    if (raw.fixedEmoji === null || typeof raw.fixedEmoji === 'string') {
        state.fixedEmoji = raw.fixedEmoji ? String(raw.fixedEmoji) : null;
    }
    if (raw.focusJid === null || typeof raw.focusJid === 'string') {
        state.focusJid = raw.focusJid ? (cleanDigits(raw.focusJid, 8) || null) : null;
    }
    const targets = {};
    if (raw.focusTargets && typeof raw.focusTargets === 'object' && !Array.isArray(raw.focusTargets)) {
        for (const [key, value] of Object.entries(raw.focusTargets)) {
            const num = cleanDigits(key, 8);
            if (!num) continue;
            const emoji = value && typeof value.emoji === 'string' && value.emoji.trim()
                ? value.emoji.trim()
                : null;
            targets[num] = { emoji };
        }
    }
    state.focusTargets = targets;
    state.discreteTargets = cleanStringList(raw.discreteTargets, (n) => cleanDigits(n, 8));
    state.statusBlacklist = cleanStringList(raw.statusBlacklist, (n) => cleanDigits(n, 8));
    state.antiDeleteFocus = cleanStringList(raw.antiDeleteFocus, (n) => String(n || '').trim());
    state.antiDeleteSkipGroups = cleanStringList(raw.antiDeleteSkipGroups, (n) => String(n || '').trim());
    state.aiAllowedNumbers = cleanStringList(raw.aiAllowedNumbers, (n) => cleanDigits(n, 8));
    state.aiBlockedNumbers = cleanStringList(raw.aiBlockedNumbers, (n) => cleanDigits(n, 8));
    state.aiRomanticNumbers = cleanStringList(raw.aiRomanticNumbers, (n) => cleanDigits(n, 8));
    return state;
}

function readState(file = STATE_FILE) {
    try {
        if (!fs.existsSync(file)) return null;
        return normalizeState(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
        console.warn('[STATE] Lecture ignorée :', e.message);
        return null;
    }
}

function writeState(state, file = STATE_FILE) {
    const clean = normalizeState(state);
    if (!clean) return false;
    fs.writeFileSync(file, JSON.stringify(clean, null, 2), { mode: 0o600 });
    return true;
}

module.exports = { STATE_FILE, PREFIX_RE, normalizeState, readState, writeState };

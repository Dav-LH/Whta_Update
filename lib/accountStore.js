const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ensureWritableDir } = require('./dataDir.js');

const USERNAME_RE = /^[a-zA-Z0-9_]{3,24}$/;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const SETTING_BOOLS = [
    'isActivelyLiking', 'isViewOnly', 'ghostMode',
    'antiDeleteEnabled', 'antiDeleteStatusEnabled', 'captureAllVV', 'aiAutoReply',
];

function defaultSettings() {
    return {
        isActivelyLiking: true,
        isViewOnly: false,
        ghostMode: false,
        fixedEmoji: null,
        focusTargets: {},
        discreteTargets: [],
        statusBlacklist: [],
        antiDeleteEnabled: true,
        antiDeleteStatusEnabled: true,
        antiDeleteFocus: [],
        antiDeleteSkipGroups: [],
        captureAllVV: false,
        aiAutoReply: false,
        aiProvider: '',
        aiModel: '',
        aiAllowedNumbers: [],
        aiBlockedNumbers: [],
        aiRomanticNumbers: [],
    };
}

function httpError(status, error) {
    const err = new Error(error);
    err.status = status;
    return err;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
    return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
    const [salt, hash] = String(stored || '').split(':');
    if (!salt || !hash) return false;
    const next = crypto.scryptSync(String(password), salt, 32);
    const prev = Buffer.from(hash, 'hex');
    if (next.length !== prev.length) return false;
    return crypto.timingSafeEqual(next, prev);
}

function signToken(payload, secret) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    return `${body}.${sig}`;
}

function readToken(token, secret) {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
}

function digitsList(value) {
    if (!Array.isArray(value)) return null;
    const out = [];
    for (const item of value) {
        const num = String(item || '').replace(/\D/g, '');
        if (num.length < 8) return null;
        out.push(num);
    }
    return out;
}

function cleanSettingsPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw httpError(400, 'Réglages invalides.');
    }
    const next = {};
    for (const key of SETTING_BOOLS) {
        if (patch[key] !== undefined) {
            if (typeof patch[key] !== 'boolean') throw httpError(400, `${key} doit être un booléen.`);
            next[key] = patch[key];
        }
    }
    if (patch.fixedEmoji !== undefined) {
        if (patch.fixedEmoji !== null && typeof patch.fixedEmoji !== 'string') {
            throw httpError(400, 'Emoji invalide.');
        }
        next.fixedEmoji = patch.fixedEmoji ? String(patch.fixedEmoji).slice(0, 8) : null;
    }
    for (const key of ['aiProvider', 'aiModel']) {
        if (patch[key] !== undefined) {
            if (typeof patch[key] !== 'string' || patch[key].length > 80) throw httpError(400, `${key} invalide.`);
            next[key] = patch[key].trim();
        }
    }
    for (const key of ['discreteTargets', 'statusBlacklist', 'antiDeleteFocus', 'aiAllowedNumbers', 'aiBlockedNumbers', 'aiRomanticNumbers']) {
        if (patch[key] !== undefined) {
            const list = digitsList(patch[key]);
            if (!list) throw httpError(400, `${key} invalide.`);
            next[key] = list;
        }
    }
    if (patch.antiDeleteSkipGroups !== undefined) {
        if (!Array.isArray(patch.antiDeleteSkipGroups)) throw httpError(400, 'Groupes ignorés invalides.');
        next.antiDeleteSkipGroups = patch.antiDeleteSkipGroups.map((item) => String(item || '').trim()).filter(Boolean);
    }
    if (patch.focusTargets !== undefined) {
        if (!patch.focusTargets || typeof patch.focusTargets !== 'object' || Array.isArray(patch.focusTargets)) {
            throw httpError(400, 'Focus invalide.');
        }
        const targets = {};
        for (const [key, value] of Object.entries(patch.focusTargets)) {
            const num = String(key).replace(/\D/g, '');
            if (num.length < 8) throw httpError(400, 'Numéro de focus invalide.');
            const emoji = value && typeof value.emoji === 'string' && value.emoji.trim()
                ? value.emoji.trim().slice(0, 8)
                : null;
            targets[num] = { emoji };
        }
        next.focusTargets = targets;
    }
    if (Object.keys(next).length === 0) throw httpError(400, 'Aucun réglage reconnu.');
    return next;
}

function openStore(options) {
    const dir = ensureWritableDir(options.dir);
    const tokenSecret = options.tokenSecret || readOrCreateSecret(dir);
    const dbPath = path.join(dir, 'db.json');
    const state = loadDb(dbPath);
    const bootAt = Date.now();

    if (options.adminPassword) ensureAdmin(state, options.adminPassword);
    saveDb(dbPath, state);

    function accountDir(id) {
        return path.join(dir, 'accounts', id);
    }

    function activityPath(id) {
        return path.join(accountDir(id), 'activity.jsonl');
    }

    const MEDIA_TTL_MS = 48 * 60 * 60 * 1000;

    function mediaFile(row) {
        return path.join(accountDir(row.accountId), `${row.id}.media`);
    }

    function mediaStillThere(row) {
        if (!row?.hasMedia) return false;
        const file = mediaFile(row);
        if (Date.now() - Number(row.at) > MEDIA_TTL_MS) {
            fs.rmSync(file, { force: true });
            return false;
        }
        return fs.existsSync(file);
    }

    function requireUser(token) {
        const payload = readToken(token, tokenSecret);
        if (!payload || payload.exp < Date.now()) throw httpError(401, 'Connexion expirée.');
        const user = state.users.find((item) => item.username === payload.sub);
        if (!user || user.disabled || user.tokenVersion !== payload.v) {
            throw httpError(401, 'Connexion refusée.');
        }
        return user;
    }

    function visibleAccounts(user) {
        if (user.role === 'admin') return state.accounts.slice();
        return state.accounts.filter((account) => account.username === user.username);
    }

    function requireAccount(user, id) {
        const account = state.accounts.find((item) => item.id === id);
        if (!account) throw httpError(404, 'Compte introuvable.');
        if (user.role !== 'admin' && account.username !== user.username) {
            throw httpError(403, 'Ce compte ne t’appartient pas.');
        }
        return account;
    }

    function issue(user) {
        return signToken({
            sub: user.username,
            role: user.role,
            v: user.tokenVersion,
            exp: Date.now() + TOKEN_TTL_MS,
        }, tokenSecret);
    }

    const recentMedia = new Map();

    return {
        bootAt,
        register(username, password) {
            const name = String(username || '').trim();
            if (!USERNAME_RE.test(name) || name.toLowerCase() === 'admin') {
                throw httpError(400, 'Identifiant invalide (3 à 24 lettres, chiffres ou _).');
            }
            if (String(password || '').length < 8) throw httpError(400, 'Mot de passe trop court (8 caractères minimum).');
            if (state.users.some((user) => user.username.toLowerCase() === name.toLowerCase())) {
                throw httpError(409, 'Cet identifiant est déjà pris.');
            }
            const user = {
                username: name,
                role: 'member',
                passwordHash: hashPassword(password),
                tokenVersion: 1,
                disabled: false,
            };
            state.users.push(user);
            const account = makeAccount(name, name);
            state.accounts.push(account);
            saveDb(dbPath, state);
            fs.mkdirSync(accountDir(account.id), { recursive: true });
            return { token: issue(user), username: user.username, role: user.role };
        },
        login(username, password) {
            const user = state.users.find((item) => item.username === String(username || '').trim());
            if (!user || user.disabled || !verifyPassword(password, user.passwordHash)) {
                throw httpError(401, 'Identifiant ou mot de passe incorrect.');
            }
            return { token: issue(user), username: user.username, role: user.role };
        },
        authenticate(header) {
            const value = String(header || '');
            const token = value.toLowerCase().startsWith('bearer ') ? value.slice(7).trim() : '';
            return requireUser(token);
        },
        listAccounts(user) {
            return visibleAccounts(user).map((account) => publicAccount(account, user));
        },
        createAccount(user, label) {
            if (user.role !== 'admin') throw httpError(403, 'Seul l’admin peut ajouter un compte.');
            const account = makeAccount(user.username, label || 'Compte');
            state.accounts.push(account);
            saveDb(dbPath, state);
            fs.mkdirSync(accountDir(account.id), { recursive: true });
            return publicAccount(account, user);
        },
        updateAccount(user, id, patch) {
            const account = requireAccount(user, id);
            if (patch.settings) {
                account.settings = { ...account.settings, ...cleanSettingsPatch(patch.settings) };
            }
            if (patch.label !== undefined) {
                if (user.role !== 'admin') throw httpError(403, 'Seul l’admin renomme un compte.');
                const label = String(patch.label || '').trim();
                if (!label || label.length > 40) throw httpError(400, 'Nom invalide.');
                account.label = label;
            }
            if (!patch.settings && patch.label === undefined) throw httpError(400, 'Rien à modifier.');
            saveDb(dbPath, state);
            return publicAccount(account, user);
        },
        authDir(id) {
            return path.join(accountDir(id), 'auth');
        },
        beginLink(user, id, body) {
            const account = requireAccount(user, id);
            const mode = String(body?.mode || '');
            if (mode !== 'qr' && mode !== 'code') throw httpError(400, 'Mode invalide (qr ou code).');
            if (mode === 'code') {
                const phone = String(body?.phone || '').replace(/\D/g, '');
                if (phone.length < 8) throw httpError(400, 'Numéro invalide.');
                account.phone = phone;
            }
            const resetAuth = account.waStatus === 'retry';
            account.waStatus = 'qr';
            account.pairQr = null;
            account.pairCode = null;
            account.pairFailures = 0;
            account.pairUpdatedAt = Date.now();
            saveDb(dbPath, state);
            return {
                id: account.id,
                mode,
                phone: account.phone,
                authDir: path.join(accountDir(id), 'auth'),
                resetAuth,
            };
        },
        noteQr(id, qr) {
            const account = state.accounts.find((item) => item.id === id);
            if (!account || account.waStatus === 'retry') return;
            account.waStatus = 'qr';
            account.pairQr = String(qr || '');
            account.pairCode = null;
            account.pairUpdatedAt = Date.now();
            saveDb(dbPath, state);
        },
        noteCode(id, code) {
            const account = state.accounts.find((item) => item.id === id);
            if (!account || account.waStatus === 'retry') return;
            account.waStatus = 'code';
            account.pairCode = String(code || '');
            account.pairQr = null;
            account.pairUpdatedAt = Date.now();
            saveDb(dbPath, state);
        },
        noteOpen(id, phone) {
            const account = state.accounts.find((item) => item.id === id);
            if (!account) return;
            account.waStatus = 'open';
            account.connectedAt = Date.now();
            if (!account.expiresAt) {
                const TWO_WEEKS = 14 * 24 * 60 * 60 * 1000;
                account.expiresAt = Date.now() + TWO_WEEKS;
            }
            account.pairQr = null;
            account.pairCode = null;
            account.pairFailures = 0;
            if (phone) account.phone = String(phone).replace(/\D/g, '');
            account.pairUpdatedAt = Date.now();
            saveDb(dbPath, state);
        },
        noteClose(id, statusCode) {
            const account = state.accounts.find((item) => item.id === id);
            if (!account || account.waStatus === 'retry') return { stop: true, waitMs: 0 };
            if (Number(statusCode) === 401) account.pairFailures = (account.pairFailures || 0) + 1;
            const stop = (account.pairFailures || 0) >= 5;
            account.waStatus = stop ? 'retry' : 'disconnected';
            if (stop) {
                account.pairQr = null;
                account.pairCode = null;
            }
            account.pairUpdatedAt = Date.now();
            saveDb(dbPath, state);
            return { stop, waitMs: stop ? 0 : 2000 };
        },
        readLink(user, id) {
            const account = requireAccount(user, id);
            return {
                waStatus: account.waStatus,
                qr: account.waStatus === 'qr' ? account.pairQr : null,
                pairingCode: account.waStatus === 'code' ? account.pairCode : null,
                phone: account.phone,
                failures: account.pairFailures || 0,
                updatedAt: account.pairUpdatedAt,
            };
        },
        stickerHashOf(id) {
            const account = state.accounts.find((item) => item.id === id);
            return account?.stickerHash || null;
        },
        accountFlags(id) {
            const account = state.accounts.find((item) => item.id === id);
            if (!account) return null;
            return { captureAllVV: Boolean(account.settings?.captureAllVV) };
        },
        settingsOf(id) {
            const account = state.accounts.find((item) => item.id === id);
            return account?.settings ? { ...account.settings } : null;
        },
        openAccountIds() {
            return state.accounts.filter((account) => account.waStatus === 'open').map((account) => account.id);
        },
        armSticker(user, id) {
            const account = requireAccount(user, id);
            account.stickerArmed = true;
            saveDb(dbPath, state);
            return publicAccount(account, user);
        },
        captureArmedSticker(id, hash, imageBase64) {
            const account = state.accounts.find((item) => item.id === id);
            if (!account || !account.stickerArmed) return false;
            const cleanHash = String(hash || '').trim().toLowerCase();
            if (!/^[a-f0-9]{32,128}$/.test(cleanHash)) return false;
            account.stickerHash = cleanHash;
            account.stickerArmed = false;
            saveDb(dbPath, state);
            fs.mkdirSync(accountDir(id), { recursive: true });
            fs.writeFileSync(path.join(accountDir(id), 'sticker.b64'), String(imageBase64 || ''), { mode: 0o600 });
            return true;
        },
        addTask(user, id, body) {
            const account = requireAccount(user, id);
            const text = String(body?.text || '').trim();
            const at = Number(body?.at);
            const phone = String(body?.phone || '').replace(/\D/g, '');
            if (!text || text.length > 1000) throw httpError(400, 'Texte invalide.');
            if (!Number.isFinite(at) || at <= Date.now()) throw httpError(400, 'Choisis une heure dans le futur.');
            if (phone && phone.length < 8) throw httpError(400, 'Numéro invalide.');
            if (!Array.isArray(account.tasks)) account.tasks = [];
            const task = { id: crypto.randomBytes(6).toString('hex'), at, text, phone };
            account.tasks.push(task);
            account.tasks.sort((a, b) => a.at - b.at);
            saveDb(dbPath, state);
            return task;
        },
        dueTasks() {
            const now = Date.now();
            const due = [];
            for (const account of state.accounts) {
                for (const task of account.tasks || []) {
                    if (Number(task.at) <= now) due.push({ accountId: account.id, task });
                }
            }
            return due;
        },
        completeTask(accountId, taskId) {
            const account = state.accounts.find((item) => item.id === accountId);
            if (!account) return false;
            const before = (account.tasks || []).length;
            account.tasks = (account.tasks || []).filter((task) => task.id !== taskId);
            if (account.tasks.length === before) return false;
            saveDb(dbPath, state);
            return true;
        },
        removeTask(user, id, taskId) {
            const account = requireAccount(user, id);
            const before = (account.tasks || []).length;
            account.tasks = (account.tasks || []).filter((task) => task.id !== taskId);
            if (account.tasks.length === before) throw httpError(404, 'Tâche introuvable.');
            saveDb(dbPath, state);
            return publicAccount(account, user);
        },
        removeAccount(user, id) {
            if (user.role !== 'admin') throw httpError(403, 'Seul l’admin peut couper un compte.');
            const account = state.accounts.find((item) => item.id === id);
            if (!account) throw httpError(404, 'Compte introuvable.');
            state.accounts = state.accounts.filter((item) => item.id !== id);
            const owner = state.users.find((item) => item.username === account.username);
            if (owner && owner.role === 'member') {
                owner.disabled = true;
                owner.tokenVersion += 1;
            }
            saveDb(dbPath, state);
            fs.rmSync(accountDir(id), { recursive: true, force: true });
            return { removed: id };
        },
        setSticker(user, id, hash, imageBase64) {
            const account = requireAccount(user, id);
            const cleanHash = String(hash || '').trim().toLowerCase();
            if (!/^[a-f0-9]{32,128}$/.test(cleanHash)) throw httpError(400, 'Empreinte de sticker invalide.');
            const image = String(imageBase64 || '');
            if (!image || image.length > 1_500_000) throw httpError(400, 'Image de sticker invalide.');
            account.stickerHash = cleanHash;
            saveDb(dbPath, state);
            fs.mkdirSync(accountDir(id), { recursive: true });
            fs.writeFileSync(path.join(accountDir(id), 'sticker.b64'), image, { mode: 0o600 });
            return publicAccount(account, user);
        },
        readSticker(user, id) {
            const account = requireAccount(user, id);
            if (!account.stickerHash) throw httpError(404, 'Aucun sticker.');
            const file = path.join(accountDir(id), 'sticker.b64');
            if (!fs.existsSync(file)) throw httpError(404, 'Aucun sticker.');
            return { hash: account.stickerHash, imageBase64: fs.readFileSync(file, 'utf8') };
        },
        accountIdForSticker(hash) {
            const clean = String(hash || '').trim().toLowerCase();
            const account = state.accounts.find((item) => item.stickerHash === clean);
            return account ? account.id : null;
        },
        appendActivity(accountId, event) {
            const account = state.accounts.find((item) => item.id === accountId);
            if (!account) throw httpError(404, 'Compte introuvable.');
            const type = String(event.type || '');
            if (!['like', 'deleted', 'statusDeleted', 'viewonce', 'ai'].includes(type)) {
                throw httpError(400, 'Type d’activité inconnu.');
            }
            const mediaKind = ['image', 'video', 'audio'].includes(event.mediaKind) ? event.mediaKind : '';
            const rawMedia = String(event.mediaBase64 || '');
            const sig = rawMedia
                ? `${type}|${String(event.phone || '').replace(/\D/g, '')}|${rawMedia.length}|${rawMedia.slice(0, 80)}`
                : '';
            const prev = sig ? recentMedia.get(accountId) : null;
            if (prev && prev.sig === sig && Date.now() - prev.at < 20000) return prev.row;
            const row = {
                id: crypto.randomBytes(8).toString('hex'),
                accountId,
                at: Date.now(),
                type,
                phone: String(event.phone || '').replace(/\D/g, ''),
                text: String(event.text || '').slice(0, 2000),
                hasMedia: Boolean(event.mediaBase64),
                mediaKind,
            };
            fs.mkdirSync(accountDir(accountId), { recursive: true });
            fs.appendFileSync(activityPath(accountId), `${JSON.stringify(row)}\n`);
            if (row.hasMedia) {
                fs.writeFileSync(path.join(accountDir(accountId), `${row.id}.media`), rawMedia, { mode: 0o600 });
            }
            if (sig) recentMedia.set(accountId, { sig, at: Date.now(), row });
            return row;
        },
        listActivity(user, accountId) {
            const ids = activityIds(user, accountId, visibleAccounts, requireAccount);
            const rows = [];
            for (const id of ids) rows.push(...readActivity(activityPath(id)));
            return rows
                .map((row) => ({ ...row, hasMedia: mediaStillThere(row) }))
                .sort((a, b) => b.at - a.at);
        },
        readActivityMedia(user, eventId) {
            for (const account of visibleAccounts(user)) {
                const row = readActivity(activityPath(account.id)).find((item) => item.id === eventId);
                if (!row) continue;
                if (!mediaStillThere(row)) break;
                return fs.readFileSync(mediaFile(row), 'utf8');
            }
            throw httpError(404, 'Média introuvable.');
        },
        stats(user, accountId, range) {
            const ids = activityIds(user, accountId, visibleAccounts, requireAccount);
            const from = rangeStart(range, bootAt);
            const counts = { likes: 0, deleted: 0, aiReplies: 0 };
            const byPhone = new Map();
            for (const id of ids) {
                for (const row of readActivity(activityPath(id))) {
                    if (row.at < from) continue;
                    if (row.type === 'like') counts.likes += 1;
                    if (row.type === 'deleted' || row.type === 'statusDeleted') counts.deleted += 1;
                    if (row.type === 'ai') counts.aiReplies += 1;
                    if (row.phone) byPhone.set(row.phone, (byPhone.get(row.phone) || 0) + 1);
                }
            }
            const top = [...byPhone.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([phone, count]) => ({ phone, count }));
            const accounts = ids
                .map((id) => state.accounts.find((item) => item.id === id))
                .filter(Boolean);
            const online = accounts.filter((item) => item.waStatus === 'open' && item.connectedAt);
            const uptimeMs = online.reduce((sum, item) => sum + Math.max(0, Date.now() - item.connectedAt), 0);
            return { range, from, uptimeMs, ...counts, top };
        },
        expiredAccounts() {
            const now = Date.now();
            return state.accounts
                .filter((a) => a.expiresAt && a.expiresAt <= now && a.waStatus === 'open')
                .map((a) => ({ id: a.id, phone: a.phone, expiresAt: a.expiresAt }));
        },
        markDisconnected(id) {
            const account = state.accounts.find((item) => item.id === id);
            if (!account) return;
            account.waStatus = 'disconnected';
            account.connectedAt = null;
            saveDb(dbPath, state);
        },
    };
}

function activityIds(user, accountId, visibleAccounts, requireAccount) {
    if (accountId === 'all') {
        if (user.role !== 'admin') throw httpError(403, 'Vue globale réservée à l’admin.');
        return visibleAccounts(user).map((account) => account.id);
    }
    if (!accountId) return visibleAccounts(user).map((account) => account.id);
    return [requireAccount(user, accountId).id];
}

function rangeStart(range, bootAt) {
    const now = Date.now();
    if (range === 'day') return now - 24 * 60 * 60 * 1000;
    if (range === 'week') return now - 7 * 24 * 60 * 60 * 1000;
    if (range === 'boot') return bootAt;
    throw httpError(400, 'Période invalide (day, week, boot).');
}

function makeAccount(username, label) {
    return {
        id: crypto.randomBytes(8).toString('hex'),
        username,
        label: String(label || username).slice(0, 40),
        phone: '',
        waStatus: 'disconnected',
        connectedAt: null,
        expiresAt: null,
        pairQr: null,
        pairCode: null,
        pairFailures: 0,
        pairUpdatedAt: null,
        stickerHash: null,
        stickerArmed: false,
        tasks: [],
        settings: defaultSettings(),
    };
}

function publicAccount(account, user) {
    return {
        id: account.id,
        label: account.label,
        phone: account.phone,
        waStatus: account.waStatus,
        settings: account.settings,
        stickerSet: Boolean(account.stickerHash),
        stickerArmed: Boolean(account.stickerArmed),
        tasks: Array.isArray(account.tasks) ? account.tasks : [],
        ...(user.role === 'admin' ? { username: account.username } : {}),
    };
}

function readActivity(file) {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
            try { return JSON.parse(line); } catch { return null; }
        })
        .filter(Boolean);
}

function loadDb(file) {
    try {
        if (!fs.existsSync(file)) return { users: [], accounts: [] };
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return {
            users: Array.isArray(parsed.users) ? parsed.users : [],
            accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
        };
    } catch (e) {
        console.warn('[APP] Base illisible, nouvelle base :', e.message);
        return { users: [], accounts: [] };
    }
}

function saveDb(file, state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function ensureAdmin(state, password) {
    if (String(password).length < 8) {
        throw httpError(500, 'ADMIN_PASSWORD doit faire au moins 8 caractères.');
    }
    let admin = state.users.find((user) => user.username === 'admin');
    if (!admin) {
        state.users.push({
            username: 'admin',
            role: 'admin',
            passwordHash: hashPassword(password),
            tokenVersion: 1,
            disabled: false,
        });
        return;
    }
    if (!verifyPassword(password, admin.passwordHash)) {
        admin.passwordHash = hashPassword(password);
        admin.tokenVersion += 1;
    }
    admin.role = 'admin';
    admin.disabled = false;
}

function readOrCreateSecret(dir) {
    ensureWritableDir(dir);
    const file = path.join(dir, 'token.secret');
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
}

module.exports = {
    openStore,
    defaultSettings,
    hashPassword,
    verifyPassword,
};

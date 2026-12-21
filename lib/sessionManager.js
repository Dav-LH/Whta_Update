const fs = require('fs');
const pino = require('pino');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const { matchesStickerViewOnce, stickerHash, mediaKind, quotedMessage, quotedDownload, peel } = require('./viewOnceSticker');
const config = require('../config.js');
const { sendRecoveredToSelf } = require('./recoverForward.js');

function mediaKeyPresent(message) {
    const node = peel(message);
    const media = node?.imageMessage || node?.videoMessage || node?.audioMessage;
    const key = media?.mediaKey;
    if (!key) return false;
    if (typeof key === 'string') return key.length > 0;
    if (typeof key.length === 'number') return key.length > 0;
    return Array.isArray(key.data) && key.data.length > 0;
}

function quotedKey(message, fallback) {
    const node = peel(message);
    const info = node?.stickerMessage?.contextInfo
        || node?.extendedTextMessage?.contextInfo
        || node?.imageMessage?.contextInfo
        || node?.videoMessage?.contextInfo;
    if (!info?.stanzaId) return fallback || null;
    return {
        remoteJid: info.remoteJid || fallback?.remoteJid,
        id: info.stanzaId,
        fromMe: info.fromMe === true || info.fromMe === 1,
        participant: info.participant,
    };
}

function bareId(id) {
    return String(id || '').replace(/^BA5/, '');
}

function createSessionManager({ store, connect, retryWaitMs = 2000 }) {
    const tasks = new Map();
    const waitingMedia = new Set();

    function stop(id) {
        const task = tasks.get(id);
        if (!task) return;
        task.stopped = true;
        if (task.timer) clearTimeout(task.timer);
        try { task.socket?.end?.(); } catch { /* la socket est déjà fermée */ }
        tasks.delete(id);
    }

    async function launch(task) {
        if (task.stopped) return;
        try {
            task.socket = await connect({
                accountId: task.id,
                authDir: task.authDir,
                mode: task.mode,
                phone: task.phone,
                emit: task.emit,
                isStopped: () => task.stopped,
                onMessages: (messages, socket) => noteStickers(task.id, messages, socket),
            });
        } catch (err) {
            console.error('[APP] Liaison interrompue :', err.message);
            if (!task.stopped) task.emit.close(401);
        }
    }

    async function saveRecovered(accountId, msg, socket, source) {
        const prepared = quotedDownload(msg?.message, msg.key);
        const carrier = prepared || (mediaKeyPresent(msg?.message) ? msg : { key: msg.key, message: source });
        const kind = mediaKind(carrier.message) || mediaKind(source) || 'image';
        let buffer = null;
        if (mediaKeyPresent(carrier.message)) {
            try {
                buffer = await downloadMediaMessage(
                    carrier,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: socket?.updateMediaMessage },
                );
            } catch (err) {
                console.error('[APP] Téléchargement vue unique impossible :', err.message);
            }
        }
        const remote = msg.key?.participant || msg.key?.remoteJid || '';
        const phone = String(remote).split('@')[0].split(':')[0];
        if (!buffer) {
            const key = quotedKey(msg.message, msg.key);
            const id = bareId(key?.id);
            if (!id || waitingMedia.has(id) || typeof socket?.requestPlaceholderResend !== 'function') return;
            waitingMedia.add(id);
            try {
                await socket.requestPlaceholderResend(key);
                console.log('[APP] Image de vue unique demandée au téléphone.');
            } catch (err) {
                console.error('[APP] Demande de média refusée :', err.message);
            }
            store.appendActivity(accountId, {
                type: 'viewonce',
                phone,
                text: 'Vue unique en attente. Ouvre-la sur le téléphone pour recevoir le média.',
            });
            return;
        }
        waitingMedia.delete(bareId(msg.key?.id));
        const savedKind = kind === 'video' || kind === 'audio' ? kind : 'image';
        store.appendActivity(accountId, {
            type: 'viewonce',
            phone,
            text: savedKind === 'audio' ? 'Vocal récupéré' : 'Vue unique récupérée',
            mediaBase64: buffer.toString('base64'),
            mediaKind: savedKind,
        });
        console.log('[APP] Vue unique enregistrée dans l’application.');
        if (config.recoverToSelf !== false) {
            try {
                const mediaType = savedKind === 'video' ? 'videoMessage'
                    : savedKind === 'audio' ? 'audioMessage' : 'imageMessage';
                await sendRecoveredToSelf(socket, {
                    key: `vv:${bareId(msg.key?.id)}`,
                    mediaType,
                    media: buffer,
                    caption: `👁️ *VUE UNIQUE RÉCUPÉRÉE*\n👤 +${phone}`,
                });
            } catch (err) {
                console.error('[APP] Envoi discussion personnelle :', err.message);
            }
        }
    }

    function noteStickers(accountId, messages, socket) {
        const expected = store.stickerHashOf(accountId);
        const flags = store.accountFlags(accountId);
        for (const msg of messages || []) {
            const message = msg?.message;
            const arrivedId = bareId(msg.key?.id);
            if (arrivedId && waitingMedia.has(arrivedId) && (msg.__BaileysPlaceholderResend || mediaKeyPresent(message))) {
                saveRecovered(accountId, msg, socket, message).catch((err) => {
                    console.error('[APP] Récupération vue unique :', err.message);
                });
                continue;
            }
            const hash = stickerHash(message);
            const quoted = quotedMessage(message);
            if (hash && !quoted && store.captureArmedSticker(accountId, hash, '')) continue;
            if (matchesStickerViewOnce(message, expected)) {
                saveRecovered(accountId, msg, socket, quoted).catch((err) => {
                    console.error('[APP] Récupération vue unique :', err.message);
                });
                continue;
            }
            let raw = '';
            try { raw = JSON.stringify(message); } catch { raw = ''; }
            if (flags?.captureAllVV && mediaKind(message) && /viewOnce/.test(raw)) {
                saveRecovered(accountId, msg, socket, message).catch((err) => {
                    console.error('[APP] Récupération vue unique :', err.message);
                });
            }
        }
    }

    return {
        stop,
        async start(user, id, body) {
            const begun = store.beginLink(user, id, body || {});
            stop(id);
            if (begun.resetAuth) fs.rmSync(begun.authDir, { recursive: true, force: true });
            const task = {
                id,
                authDir: begun.authDir,
                mode: begun.mode,
                phone: begun.phone,
                stopped: false,
                timer: null,
                emit: null,
            };
            task.emit = {
                qr(value) { if (!task.stopped) store.noteQr(id, value); },
                code(value) { if (!task.stopped) store.noteCode(id, value); },
                open(phone) { if (!task.stopped) store.noteOpen(id, phone); },
                close(statusCode) {
                    if (task.stopped) return;
                    const result = store.noteClose(id, statusCode);
                    if (result.stop) {
                        task.stopped = true;
                        return;
                    }
                    task.timer = setTimeout(() => launch(task), retryWaitMs);
                },
            };
            tasks.set(id, task);
            await launch(task);
            return store.readLink(user, id);
        },
        read(user, id) {
            return store.readLink(user, id);
        },
        resumeOpen() {
            return Promise.all((store.openAccountIds?.() || []).map((id) => attach(id)));
        },
    };

    async function attach(id) {
        if (tasks.has(id)) return;
        const task = {
            id,
            authDir: store.authDir(id),
            mode: 'qr',
            phone: '',
            stopped: false,
            timer: null,
            emit: null,
        };
        task.emit = {
            qr(value) { if (!task.stopped) store.noteQr(id, value); },
            code(value) { if (!task.stopped) store.noteCode(id, value); },
            open(phone) { if (!task.stopped) store.noteOpen(id, phone); },
            close(statusCode) {
                if (task.stopped) return;
                const result = store.noteClose(id, statusCode);
                if (result.stop) {
                    task.stopped = true;
                    return;
                }
                task.timer = setTimeout(() => launch(task), retryWaitMs);
            },
        };
        tasks.set(id, task);
        await launch(task);
    }
}

module.exports = { createSessionManager };

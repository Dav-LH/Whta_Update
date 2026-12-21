function asBuffer(value) {
    if (!value) return null;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === 'string') return Buffer.from(value, 'base64');
    if (Array.isArray(value?.data)) return Buffer.from(value.data);
    return null;
}

function peel(message) {
    let node = message;
    for (let i = 0; i < 5 && node; i += 1) {
        const next = node.ephemeralMessage?.message
            || node.viewOnceMessage?.message
            || node.viewOnceMessageV2?.message
            || node.viewOnceMessageV2Extension?.message
            || node.deviceSentMessage?.message;
        if (!next) break;
        node = next;
    }
    return node;
}

function stickerHash(message) {
    const raw = asBuffer(peel(message)?.stickerMessage?.fileSha256);
    return raw ? raw.toString('hex') : null;
}

function quotedMessage(message) {
    const node = peel(message);
    return node?.stickerMessage?.contextInfo?.quotedMessage
        || node?.extendedTextMessage?.contextInfo?.quotedMessage
        || node?.imageMessage?.contextInfo?.quotedMessage
        || null;
}

function mediaKind(message) {
    const node = peel(message);
    if (node?.imageMessage) return 'image';
    if (node?.videoMessage) return 'video';
    if (node?.audioMessage) return 'audio';
    return null;
}

function isViewOnce(quoted) {
    if (!quoted || typeof quoted !== 'object') return false;
    if (quoted.viewOnceMessage || quoted.viewOnceMessageV2 || quoted.viewOnceMessageV2Extension) return true;
    const media = quoted.imageMessage || quoted.videoMessage || quoted.audioMessage || quoted.documentMessage;
    return Boolean(media?.viewOnce);
}

function quotedDownload(message, fallbackKey) {
    const quoted = quotedMessage(message);
    if (!quoted) return null;
    const node = peel(quoted);
    const type = ['imageMessage', 'videoMessage', 'audioMessage'].find((key) => node?.[key]);
    if (!type) return null;
    const info = peel(message)?.stickerMessage?.contextInfo || {};
    return {
        key: {
            remoteJid: info.remoteJid || fallbackKey?.remoteJid,
            id: info.stanzaId || fallbackKey?.id,
            participant: info.participant || fallbackKey?.participant,
            fromMe: info.fromMe === true || info.fromMe === 1,
        },
        message: { [type]: node[type] },
    };
}

function matchesStickerViewOnce(message, expectedHash) {
    const expected = String(expectedHash || '').trim().toLowerCase();
    if (!expected) return false;
    const hash = stickerHash(message);
    if (!hash || hash !== expected) return false;
    const quoted = quotedMessage(message);
    if (!quoted) return false;
    return isViewOnce(quoted) || Boolean(mediaKind(quoted));
}

module.exports = { matchesStickerViewOnce, stickerHash, isViewOnce, mediaKind, quotedMessage, quotedDownload, peel };

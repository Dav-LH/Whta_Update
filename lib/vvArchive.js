// Archive locale des vues uniques capturées : métadonnées du message d'origine
// + copie du média sur disque. Fichiers runtime (data/), jamais versionnés.
// Taille plafonnée pour éviter de remplir le disque.

const fs = require('fs');
const path = require('path');
const { effectiveDataRoot, ensureWritableDir } = require('./dataDir.js');

const ARCHIVE_DIR = path.join(effectiveDataRoot(), 'vv_media');
const ARCHIVE_FILE = path.join(effectiveDataRoot(), 'vv_archive.json');
const MAX_ENTRIES = 200;

function extFor(mediaType, mimetype) {
    const mt = String(mimetype || '').toLowerCase();
    if (mt.includes('jpeg') || mt.includes('jpg')) return 'jpg';
    if (mt.includes('png')) return 'png';
    if (mt.includes('webp')) return 'webp';
    if (mt.includes('gif')) return 'gif';
    if (mt.includes('mp4') || mt.includes('quicktime')) return 'mp4';
    if (mt.includes('ogg') || mt.includes('opus')) return 'ogg';
    if (mt.includes('mpeg') || mt.includes('mp3')) return 'mp3';
    const t = String(mediaType || '');
    if (t.includes('video')) return 'mp4';
    if (t.includes('audio')) return 'ogg';
    if (t.includes('sticker')) return 'webp';
    if (t.includes('document')) return 'bin';
    return 'jpg';
}

function appendVVArchive(entry, buffer) {
    try {
        ensureWritableDir(ARCHIVE_DIR);
        let list = [];
        try { list = JSON.parse(fs.readFileSync(ARCHIVE_FILE, 'utf8')); } catch (_) {}
        if (!Array.isArray(list)) list = [];

        const rawId = String(entry.id || Date.now());
        const id = rawId.replace(/[^\w.-]+/g, '_').slice(0, 80);
        let mediaPath = null;
        if (Buffer.isBuffer(buffer) && buffer.length) {
            mediaPath = path.join(ARCHIVE_DIR, `${Date.now()}_${id}.${extFor(entry.mediaType, entry.mimetype)}`);
            fs.writeFileSync(mediaPath, buffer);
        }
        const rec = {
            savedAt: new Date().toISOString(),
            id: entry.id || null,
            sender: entry.sender || null,
            senderName: entry.senderName || null,
            chat: entry.chat || null,
            groupName: entry.groupName || null,
            isGroup: !!entry.isGroup,
            caption: entry.caption || '',
            quotedText: entry.quotedText || '',
            timestamp: entry.timestamp || null,
            timeLabel: entry.timeLabel || null,
            mediaType: entry.mediaType || null,
            mimetype: entry.mimetype || null,
            mediaPath,
        };
        list.unshift(rec);
        while (list.length > MAX_ENTRIES) {
            const old = list.pop();
            if (old && old.mediaPath) {
                try { fs.unlinkSync(old.mediaPath); } catch (_) {}
            }
        }
        fs.writeFileSync(ARCHIVE_FILE, JSON.stringify(list, null, 2));
        console.log(`[VV-ARCHIVE] Message d'origine conservé (${mediaPath ? path.basename(mediaPath) : 'sans média'}, total ${list.length}).`);
        return rec;
    } catch (e) {
        console.warn('[VV-ARCHIVE] Échec sauvegarde :', e.message);
        return null;
    }
}

module.exports = { appendVVArchive };

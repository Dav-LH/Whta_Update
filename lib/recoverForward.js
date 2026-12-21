// Envoi des contenus récupérés dans la discussion personnelle du propriétaire.
//
// « Discussion personnelle » = le chat « Message à moi-même » du compte
// WhatsApp connecté (ownerJid). Ce module restaure l'envoi WhatsApp pour tout
// ce que le bot récupère (message supprimé, vue unique). Le journal de
// l'application continue d'être écrit en parallèle : ici on ajoute l'envoi,
// on ne le remplace pas.
//
// L'anti-doublon évite qu'un même média parte deux fois quand deux chemins
// voient le même message (index.js et lib/sessionManager.js).

const MAX_REMEMBERED = 1000;
const REMEMBER_TTL_MS = 10 * 60 * 1000;

const recent = new Map();

function ownerJidOf(socket) {
    const raw = socket && socket.user && socket.user.id;
    if (!raw) return null;
    const digits = String(raw).split(':')[0].split('@')[0];
    return digits ? `${digits}@s.whatsapp.net` : null;
}

// true la première fois qu'une clé est vue, false ensuite (fenêtre TTL).
function firstSighting(key) {
    if (!key) return true;
    const now = Date.now();
    if (recent.size > MAX_REMEMBERED) {
        for (const [past, ts] of recent) {
            if (now - ts > REMEMBER_TTL_MS) recent.delete(past);
        }
        while (recent.size > MAX_REMEMBERED) {
            recent.delete(recent.keys().next().value);
        }
    }
    const seenAt = recent.get(key);
    if (seenAt && now - seenAt < REMEMBER_TTL_MS) return false;
    recent.set(key, now);
    return true;
}

function forget(key) {
    if (key) recent.delete(key);
}

async function sendWithOptionalQuote(socket, jid, content, quoted) {
    if (quoted) {
        try {
            await socket.sendMessage(jid, content, { quoted });
            return;
        } catch (err) {
            console.log('[RECOVER] Envoi avec citation refusé, nouvel essai sans :', err.message);
        }
    }
    await socket.sendMessage(jid, content);
}

/**
 * Envoie un contenu récupéré dans la discussion personnelle du compte.
 *
 * @param {object} socket socket Baileys (seul `user` et `sendMessage` sont utilisés)
 * @param {object} payload
 *   - key        clé d'anti-doublon (facultative)
 *   - mediaType  type Baileys : imageMessage | videoMessage | audioMessage | stickerMessage | documentMessage
 *   - media      Buffer du média (facultatif : sans média on envoie `caption`)
 *   - caption    texte du rapport
 *   - mimetype   mimetype réel du média (audio / document)
 *   - ptt        true pour un vocal
 *   - fileName   nom du document
 *   - quoted     message d'origine à citer si WhatsApp l'accepte (facultatif)
 * @returns {Promise<boolean>} true si quelque chose a été envoyé
 */
async function sendRecoveredToSelf(socket, payload = {}) {
    const jid = ownerJidOf(socket);
    if (!jid || typeof socket.sendMessage !== 'function') return false;
    const { key, mediaType, media, caption, mimetype, ptt, fileName, quoted } = payload;
    if (!firstSighting(key)) return false;

    const type = String(mediaType || '');
    const text = typeof caption === 'string' ? caption : '';
    const buffer = Buffer.isBuffer(media) && media.length ? media : null;
    const send = (content) => sendWithOptionalQuote(socket, jid, content, quoted);

    try {
        if (type === 'imageMessage' && buffer) {
            await send({ image: buffer, caption: text });
        } else if (type === 'videoMessage' && buffer) {
            await send({ video: buffer, caption: text });
        } else if (type === 'audioMessage' && buffer) {
            await send({
                audio: buffer,
                mimetype: mimetype || 'audio/ogg; codecs=opus',
                ptt: ptt !== false,
            });
            if (text) await send({ text });
        } else if (type === 'stickerMessage' && buffer) {
            await send({ sticker: buffer });
            if (text) await send({ text });
        } else if (type === 'documentMessage' && buffer) {
            await send({
                document: buffer,
                mimetype: mimetype || 'application/octet-stream',
                fileName: fileName || 'media',
                caption: text,
            });
        } else if (text) {
            await send({ text });
        } else {
            forget(key);
            return false;
        }
    } catch (err) {
        // Échec d'envoi : on oublie la clé pour autoriser une nouvelle tentative.
        forget(key);
        throw err;
    }
    return true;
}

function resetRemembered() {
    recent.clear();
}

module.exports = { ownerJidOf, sendRecoveredToSelf, resetRemembered };

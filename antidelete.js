const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const config = require('./config.js');
const { sendRecoveredToSelf } = require('./lib/recoverForward.js');

let messageCache = new Map();
const CACHE_LIMIT = 5000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 heures — fenêtre élargie pour attraper
                                            // les suppressions tardives.

let focusAntiDeleteJids = new Set();
let onRecoveredCallback = null;

// ── Nettoyage périodique du cache (toutes les 30 min) ──────────────────────
// Évite que le cache grossisse indéfiniment sur un bot qui tourne longtemps
// sans redémarrage. On purgé les entrées dont le timestamp est > CACHE_TTL_MS.
setInterval(() => {
    const now = Date.now();
    let purged = 0;
    for (const [id, entry] of messageCache) {
        const ts = typeof entry.timestamp === 'object' && entry.timestamp?.toNumber
            ? entry.timestamp.toNumber() * 1000
            : Number(entry.timestamp) * 1000;
        if (now - ts > CACHE_TTL_MS) {
            messageCache.delete(id);
            purged++;
        }
    }
    if (purged > 0) console.log(`[ANTIDELETE] Purge cache TTL : ${purged} entrée(s) expirée(s).`);
}, 30 * 60 * 1000).unref?.();

const setOnRecovered = (cb) => { onRecoveredCallback = cb; };
const addFocus    = (jid) => focusAntiDeleteJids.add(jid);
const removeFocus = (jid) => focusAntiDeleteJids.delete(jid);
const clearFocus  = ()    => focusAntiDeleteJids.clear();
const getFocusList = ()   => Array.from(focusAntiDeleteJids);

// ── Rapport de suppression ──────────────────────────────────────────────────
const reportRevocation = async (sock, deletedId) => {
    if (!config.antiDeleteEnabled) {
        console.log(`[ANTIDELETE] Suppression ignorée (ID: ${deletedId}) — antiDelete OFF.`);
        return;
    }

    const cached = messageCache.get(deletedId);
    if (!cached) {
        console.log(`[ANTIDELETE] Message ${deletedId} absent du cache (trop vieux ou jamais reçu). Cache actuel: ${messageCache.size} entrée(s).`);
        return;
    }

    // ── Filtres ────────────────────────────────────────────────────────────
    // 1. Statuts désactivés
    if (cached.chat === 'status@broadcast' && config.antiDeleteStatusEnabled === false) {
        console.log(`[ANTIDELETE] Statut supprimé ignoré (antiDeleteStatusEnabled=false).`);
        messageCache.delete(deletedId);
        return;
    }
    // 2. Skip-list groupes
    if (cached.chat.endsWith('@g.us')
            && Array.isArray(config.antiDeleteSkipGroups)
            && config.antiDeleteSkipGroups.includes(cached.chat)) {
        console.log(`[ANTIDELETE] Groupe skip-list (${cached.chat}) — récup ignorée.`);
        messageCache.delete(deletedId);
        return;
    }
    // 3. Focus actif : ne rapporter que les cibles
    if (focusAntiDeleteJids.size > 0) {
        const senderNum  = cached.from.split('@')[0].split(':')[0];
        const chatNum    = cached.chat.split('@')[0].split(':')[0];
        const senderPnNum = cached.fromPn ? cached.fromPn.split('@')[0].split(':')[0] : null;
        const isTargeted = Array.from(focusAntiDeleteJids).some(jid =>
            cached.from.includes(jid) || cached.chat.includes(jid) ||
            senderNum === jid || chatNum === jid ||
            (senderPnNum && (senderPnNum === jid || cached.fromPn.includes(jid)))
        );
        if (!isTargeted) {
            console.log(`[ANTIDELETE] Ignoré (focus actif, cible non correspondante).`);
            return;
        }
    }

    try {
        const ownerJid  = sock.user?.id ? (sock.user.id.split(':')[0] + '@s.whatsapp.net') : null;
        const destination = config.antiDeleteChat || ownerJid || cached.chat;

        const senderRaw     = (cached.fromPn || cached.from).split('@')[0].split(':')[0];
        const senderDisplay = cached.pushName ? `${cached.pushName} (+${senderRaw})` : `+${senderRaw}`;

        const isGroup  = cached.chat.endsWith('@g.us');
        const isStatus = cached.chat === 'status@broadcast';

        // ── Source label ───────────────────────────────────────────────────
        let typeIcon, typeLabel, sourceLabel;
        if (isStatus) {
            typeIcon    = '📸';
            typeLabel   = 'Statut supprimé';
            sourceLabel = `Statut de ${senderDisplay}`;
        } else if (isGroup) {
            let groupName = cached.chat.split('@')[0];
            try {
                const meta = await sock.groupMetadata(cached.chat);
                if (meta?.subject) groupName = meta.subject;
            } catch (_) {}
            typeIcon    = '👥';
            typeLabel   = 'Message de groupe supprimé';
            sourceLabel = `Groupe "${groupName}"`;
        } else {
            typeIcon    = '💬';
            typeLabel   = 'Message privé supprimé';
            sourceLabel = `Chat privé avec ${senderDisplay}`;
        }

        // ── Timestamp ──────────────────────────────────────────────────────
        const tsVal = typeof cached.timestamp === 'object' && cached.timestamp?.toNumber
            ? cached.timestamp.toNumber()
            : Number(cached.timestamp);
        const time = new Date(tsVal * 1000).toLocaleString('fr-FR', {
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit'
        });

        // ── Contenu affiché ────────────────────────────────────────────────
        // On préfère la caption stockée, sinon le contenu texte.
        const displayContent = cached.caption || cached.content || '_(pas de texte)_';

        // ── Rapport compact ────────────────────────────────────────────────
        const report =
            `╭───〔 ${typeIcon} *${typeLabel.toUpperCase()}* 〕───⬣\n` +
            `│ 👤 *De :* ${senderDisplay}\n` +
            `│ 📍 *Source :* ${sourceLabel}\n` +
            `│ ⏰ *Heure :* ${time}\n` +
            `│ 💬 *Contenu :* ${displayContent}\n` +
            `╰──────────────⬣`;

        // Récupération vers la discussion personnelle (chat « Message à moi-même »).
        // Le journal de l'application est écrit séparément par onRecoveredCallback.
        if (config.recoverToSelf !== false) {
            try {
                const mediaType = cached.type === 'imageMessage' ? 'imageMessage'
                    : cached.type === 'videoMessage' ? 'videoMessage'
                        : cached.type === 'audioMessage' ? 'audioMessage'
                            : cached.type === 'stickerMessage' ? 'stickerMessage'
                                : cached.type === 'documentMessage' ? 'documentMessage'
                                    : '';
                const sent = await sendRecoveredToSelf(sock, {
                    key: `ad:${deletedId}`,
                    mediaType,
                    media: cached.media || null,
                    caption: report,
                    mimetype: cached.audioMimetype,
                    ptt: true,
                    fileName: cached.fileName,
                });
                console.log(sent
                    ? `[ANTIDELETE] Rapport envoyé dans ta discussion personnelle (${deletedId}).`
                    : `[ANTIDELETE] Récupération déjà envoyée (doublon ignoré).`);
            } catch (sendErr) {
                console.warn('[ANTIDELETE] Envoi discussion personnelle impossible :', sendErr.message);
            }
        }
        console.log(`[ANTIDELETE] Récupéré dans l’application pour ${deletedId} (${typeLabel})`);
        if (onRecoveredCallback) {
            const mediaKind = cached.type === 'videoMessage' ? 'video'
                : cached.type === 'audioMessage' ? 'audio'
                    : cached.media ? 'image' : '';
            onRecoveredCallback(senderRaw, {
                isStatus,
                text: displayContent,
                media: cached.media || null,
                mediaKind,
            }, sock);
        }
        messageCache.delete(deletedId);

    } catch (e) {
        console.error('[ANTIDELETE] Erreur envoi rapport:', e.message);
    }
};

// ── Mise en cache des messages entrants ────────────────────────────────────
// Recherche profonde de protocolMessage à travers les wrappers courants.
// Un REVOKE (suppression) peut arriver enveloppé dans ephemeralMessage ou
// deviceSentMessage si le chat a les messages éphémères activés, et le check
// direct msg.message.protocolMessage rate alors la détection → la suppression
// n'est jamais signalée.
const findProtocolMessageDeep = (message) => {
    if (!message || typeof message !== 'object') return null;
    if (message.protocolMessage) return message.protocolMessage;
    const wrappers = ['ephemeralMessage', 'deviceSentMessage', 'viewOnceMessage',
                      'viewOnceMessageV2', 'futureProofMessage'];
    for (const w of wrappers) {
        if (message[w]?.message?.protocolMessage) return message[w].message.protocolMessage;
    }
    return null;
};

const handleUpsert = async (sock, m) => {
    // IMPORTANT : avant, seul m.messages[0] était traité. Si un batch contenait
    // plusieurs messages, les suivants n'étaient JAMAIS mis en cache → leur
    // suppression n'était pas détectée.
    if (!m.messages || !Array.isArray(m.messages)) return;
    for (const msg of m.messages) {
        if (!msg || !msg.message) continue;
        try {
            await _cacheSingleMessage(sock, msg);
        } catch (e) {
            console.error('[ANTIDELETE] Erreur traitement message:', e.message);
        }
    }
};

const _cacheSingleMessage = async (sock, msg) => {
    try {
        // Recherche profonde de protocolMessage (gère les wrappers
        // ephemeralMessage / deviceSentMessage — un REVOKE peut arriver
        // enveloppé si le chat a les messages éphémères activés).
        const protocolMsg = findProtocolMessageDeep(msg.message);
        if (protocolMsg && (protocolMsg.type === 0 || protocolMsg.type === 3)) {
            const deletedId = protocolMsg.key?.id;
            if (deletedId) {
                console.log(`[ANTIDELETE] Suppression détectée dans UPSERT (ID: ${deletedId})`);
                await reportRevocation(sock, deletedId);
                return;
            }
        }

        // On n'indexe pas nos propres messages
        if (msg.key.fromMe) return;

        const id          = msg.key.id;
        const from        = msg.key.remoteJid;
        const participant = msg.key.participant || from;

        let content     = '';
        let caption     = '';   // caption media (image/video/doc) stockée séparément
        let mediaBuffer = null;
        let audioMime   = 'audio/ogg; codecs=opus';
        let type        = pickContentType(msg.message);

        // ── Dépilage des wrappers ──────────────────────────────────────────
        const UNWRAPPABLE = new Set([
            'ephemeralMessage', 'deviceSentMessage', 'viewOnceMessage', 'viewOnceMessageV2',
            'viewOnceMessageV2Extension', 'documentWithCaptionMessage',
            'editedMessage', 'botInvokeMessage'
        ]);
        let safety = 0;
        let currentMessage = msg.message;
        while (UNWRAPPABLE.has(type) && safety++ < 6) {
            const inner = currentMessage[type]?.message;
            if (!inner) break;
            currentMessage = inner;
            type = pickContentType(currentMessage);
        }
        msg = { ...msg, message: currentMessage };
        if (!type) return;

        // ── Extraction du contenu ──────────────────────────────────────────
        switch (type) {
            case 'conversation':
                content = msg.message.conversation;
                break;
            case 'extendedTextMessage':
                content = msg.message.extendedTextMessage.text;
                break;
            case 'imageMessage':
                caption = msg.message.imageMessage.caption || '';
                content = caption || '[Image]';
                break;
            case 'videoMessage':
                caption = msg.message.videoMessage.caption || '';
                content = caption || '[Vidéo]';
                break;
            case 'audioMessage':
                audioMime = msg.message.audioMessage?.mimetype || 'audio/ogg; codecs=opus';
                content   = msg.message.audioMessage?.ptt ? '[Vocal 🎤]' : '[Audio 🎵]';
                break;
            case 'stickerMessage':
                content = '[Sticker]';
                break;
            case 'documentMessage': {
                const doc = msg.message.documentMessage;
                caption = doc.caption || '';
                content = `[Document 📄] ${doc.fileName || ''}${caption ? ' — ' + caption : ''}`;
                break;
            }
            case 'contactMessage':
                content = `[Contact 👤] ${msg.message.contactMessage?.displayName || ''}`;
                break;
            case 'contactsArrayMessage': {
                const names = (msg.message.contactsArrayMessage?.contacts || [])
                    .map(c => c.displayName).filter(Boolean);
                content = `[Contacts 👥] ${names.join(', ')}`;
                break;
            }
            case 'locationMessage': {
                const lm = msg.message.locationMessage || {};
                content = `[Localisation 📍] ${lm.degreesLatitude?.toFixed(4)},${lm.degreesLongitude?.toFixed(4)}${lm.name ? ` (${lm.name})` : ''}`;
                break;
            }
            case 'liveLocationMessage':
                content = '[Localisation live 📍]';
                break;
            case 'pollCreationMessage':
            case 'pollCreationMessageV2':
            case 'pollCreationMessageV3': {
                const poll = msg.message[type] || {};
                const opts = (poll.options || []).map(o => o.optionName).filter(Boolean);
                content = `[Sondage 📊] ${poll.name || ''}${opts.length ? ' — ' + opts.join(' / ') : ''}`;
                break;
            }
            case 'reactionMessage':
                content = `[Réaction] ${msg.message.reactionMessage?.text || ''}`;
                break;
            case 'senderKeyDistributionMessage':
            case 'messageContextInfo':
                // Métadonnées Signal pures — rien à cacher.
                return;
            default:
                content = `[${type}]`;
        }

        // ── Téléchargement média ───────────────────────────────────────────
        // On télécharge images, vidéos, audios et stickers sous 15 MB.
        // Pour les documents on ne télécharge pas (souvent volumineux).
        if (['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage'].includes(type)) {
            try {
                const mediaSize = msg.message[type]?.fileLength
                    ? Number(msg.message[type].fileLength)
                    : 0;
                if (mediaSize < 15 * 1024 * 1024) {
                    try {
                        // Tentative 1 : download direct avec reuploadRequest.
                        mediaBuffer = await downloadMediaMessage(msg, 'buffer', {}, {
                            reuploadRequest: sock.updateMediaMessage
                        });
                    } catch (e1) {
                        // "bad decrypt" = mediaKey corrompue/décalée sur device lié.
                        // On force un updateMediaMessage pour rafraîchir la clé
                        // côté serveur WA, puis on retente le download.
                        if (e1.message && e1.message.includes('bad decrypt')) {
                            console.log(`[ANTIDELETE] Bad decrypt détecté — tentative de refresh mediaKey...`);
                            try {
                                const refreshed = await sock.updateMediaMessage(msg);
                                mediaBuffer = await downloadMediaMessage(refreshed, 'buffer', {}, {
                                    reuploadRequest: sock.updateMediaMessage
                                });
                                console.log(`[ANTIDELETE] Refresh réussi, média téléchargé.`);
                            } catch (e2) {
                                // Échec définitif — on garde le message sans média.
                                // Le rapport affichera le contenu texte/caption quand même.
                                console.log(`[ANTIDELETE] Refresh échoué (${e2.message}) — rapport sans média.`);
                            }
                        } else {
                            console.error('[ANTIDELETE] Téléchargement média échoué:', e1.message);
                        }
                    }
                } else {
                    console.log(`[ANTIDELETE] Média trop lourd (${(mediaSize / 1024 / 1024).toFixed(1)} MB), pas de téléchargement.`);
                }
            } catch (e) {
                console.error('[ANTIDELETE] Erreur inattendue téléchargement:', e.message);
            }
        }

        if (!content && !mediaBuffer) return;

        // ── Résolution LID → PN ────────────────────────────────────────────
        let participantPn = msg.key.participantPn || null;
        if (!participantPn && participant && participant.endsWith('@lid')) {
            try {
                participantPn = await sock.signalRepository?.lidMapping?.getPNForLID?.(participant);
            } catch (_) {}
        }

        messageCache.set(id, {
            from:          participant,
            fromPn:        participantPn,
            pushName:      msg.pushName || null,
            chat:          from,
            content,
            caption,
            media:         mediaBuffer,
            audioMimetype: audioMime,
            type,
            timestamp:     msg.messageTimestamp,
            id,
            cachedAt:      Date.now()
        });
        console.log(`[ANTIDELETE] Mis en cache: ${id} (${type})`);

        // ── Limite taille cache ────────────────────────────────────────────
        if (messageCache.size > CACHE_LIMIT) {
            messageCache.delete(messageCache.keys().next().value);
        }

    } catch (e) {
        console.error('[ANTIDELETE] Cache error:', e.message);
    }
};

// ── Mise à jour cache après décryptage tardif ──────────────────────────────
// Quand un message arrive chiffré puis est décrypté via messages.update,
// on remplace l'entrée placeholder par le contenu réel.
const PLACEHOLDER_CONTENT_RE = /^\[[a-z][A-Za-z]*\]$/;

const handleRetryUpdate = async (sock, updates) => {
    for (const u of updates) {
        if (!u.update?.message || !u.key?.id) continue;
        const existing = messageCache.get(u.key.id);
        // Skip si on a déjà un contenu réel ou un média téléchargé
        if (existing && (existing.media || (existing.content && !PLACEHOLDER_CONTENT_RE.test(existing.content)))) {
            continue;
        }
        try {
            const fake = {
                messages: [{
                    key:              u.key,
                    message:          u.update.message,
                    messageTimestamp: existing?.timestamp || u.update.messageTimestamp || Math.floor(Date.now() / 1000),
                    pushName:         existing?.pushName  || u.update.pushName || null,
                }],
                type: 'notify',
            };
            await handleUpsert(sock, fake);
            console.log(`[ANTIDELETE] Cache mis à jour après décryptage tardif (ID: ${u.key.id})`);
        } catch (e) {
            console.error('[ANTIDELETE] Retry-update error:', e.message);
        }
    }
};

// ── Détection des suppressions dans messages.update ────────────────────────
const handleUpdate = async (sock, updates) => {
    await handleRetryUpdate(sock, updates);

    for (const u of updates) {
        const { key, update } = u;
        if (update.pollUpdates || update.reaction) continue;

        // Recherche profonde de protocolMessage dans l'update (gère les
        // wrappers ephemeralMessage / deviceSentMessage).
        const protoMsg = update.message ? findProtocolMessageDeep(update.message) : null;

        const isRevoke =
            update.messageStubType === 68 ||
            update.revocation ||
            (protoMsg && (protoMsg.type === 0 || protoMsg.type === 3)) ||
            update.message?.protocolMessage?.type === 0 ||
            update.message?.protocolMessage?.type === 3;

        if (isRevoke) {
            let deletedId = null;
            // Priorité 1 : protocolMessage.key.id (ID du message original)
            if (protoMsg && (protoMsg.type === 0 || protoMsg.type === 3) && protoMsg.key?.id) {
                deletedId = protoMsg.key.id;
            } else if (update.message?.protocolMessage?.type === 0 && update.message.protocolMessage.key?.id) {
                deletedId = update.message.protocolMessage.key.id;
            } else if (update.messageStubType === 68 && Array.isArray(update.messageStubParameters)) {
                // Pour messageStubType 68, messageStubParameters peut contenir
                // l'ID (ou la key) du message supprimé. Le format varie selon
                // les versions de Baileys / WhatsApp.
                const params = update.messageStubParameters;
                for (const p of params) {
                    if (typeof p === 'object' && p?.id) { deletedId = p.id; break; }
                    if (typeof p === 'string' && p.length > 10 && p.includes('-')) { deletedId = p; break; }
                }
            }
            if (!deletedId) deletedId = key.id;

            if (deletedId) {
                console.log(`[ANTIDELETE] Suppression détectée dans UPDATE (ID: ${deletedId}, stub: ${update.messageStubType}, hasProto: ${!!protoMsg})`);
                await reportRevocation(sock, deletedId);
            }
        }
    }
};

const META_KEYS = new Set(['senderKeyDistributionMessage', 'messageContextInfo', 'messageSecret']);

function pickContentType(message) {
    const keys = Object.keys(message || {});
    return keys.find((key) => !META_KEYS.has(key)) || '';
}

module.exports = {
    handleUpsert,
    handleUpdate,
    addFocus,
    removeFocus,
    clearFocus,
    getFocusList,
    setOnRecovered,
    pickContentType,
};

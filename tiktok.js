const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');

const SIGNATURE = 'DazBot By k1lls3vr4q';
const TIKWM_API = 'https://www.tikwm.com/api/';
const AZBRY_API = 'https://api.azbry.com/api/download/tiktok';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const MAX_IMAGES = 10;
const API_TIMEOUT_MS = 25000;
const DOWNLOAD_TIMEOUT_MS = 60000;
const TIKTOK_HOST = /^(?:www\.|m\.|vm\.|vt\.|t\.)?tiktok\.com$/i;

function extractTikTokUrl(...texts) {
    for (const text of texts) {
        const matches = String(text || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
        for (const raw of matches) {
            const cleaned = raw.replace(/[),.;!?]+$/g, '');
            try {
                const parsed = new URL(cleaned);
                if (TIKTOK_HOST.test(parsed.hostname)) return parsed.toString();
            } catch (_) { /* ignore invalid URL */ }
        }
    }
    return null;
}

function isTikTokUrl(value) {
    return Boolean(extractTikTokUrl(value));
}

function quotedText(msg) {
    const quoted = msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage
        || msg?.message?.imageMessage?.contextInfo?.quotedMessage
        || msg?.message?.videoMessage?.contextInfo?.quotedMessage
        || msg?.message?.documentMessage?.contextInfo?.quotedMessage
        || null;
    if (!quoted) return '';
    return quoted.conversation
        || quoted.extendedTextMessage?.text
        || quoted.imageMessage?.caption
        || quoted.videoMessage?.caption
        || quoted.documentMessage?.caption
        || '';
}

function normalizeAuthor(author) {
    if (!author) return '';
    if (typeof author === 'string') return author;
    return author.nickname || author.unique_id || author.uniqueId || author.username || '';
}

function uniqueStrings(values) {
    const out = [];
    const seen = new Set();
    for (const value of values) {
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}

function looksLikeImage(url) {
    return /\.(jpe?g|png|webp)(\?|$)/i.test(String(url || ''));
}

function looksLikeVideo(url) {
    return /\.(mp4|mov|webm)(\?|$)/i.test(String(url || '')) || /\/(?:hdplay|play|wmplay)\//i.test(String(url || ''));
}

function axiosErrorCode(err) {
    return err?.code || err?.response?.status || '';
}

function describeFetchError(err) {
    const code = axiosErrorCode(err);
    const status = err?.response?.status;
    const message = String(err?.message || err || '');
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout/i.test(message)) {
        return 'La récupération a expiré (timeout). Réessaie dans un instant.';
    }
    if (status === 404 || /not found|introuvable|invalid url/i.test(message)) {
        return 'Lien invalide ou vidéo introuvable.';
    }
    if (/private|privé|priv[ée]/i.test(message)) {
        return 'Cette vidéo est privée ou restreinte, je ne peux pas la télécharger.';
    }
    return message.slice(0, 180) || 'Téléchargement impossible.';
}

async function requestTikwm(tiktokUrl) {
    const headers = {
        'User-Agent': BROWSER_UA,
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.tikwm.com/',
        Origin: 'https://www.tikwm.com',
    };
    try {
        const res = await axios.get(TIKWM_API, {
            params: { url: tiktokUrl, hd: 1 },
            timeout: API_TIMEOUT_MS,
            headers,
        });
        return res.data;
    } catch (err) {
        const res = await axios.post(
            TIKWM_API,
            new URLSearchParams({ url: tiktokUrl, hd: '1' }).toString(),
            {
                timeout: API_TIMEOUT_MS,
                headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
            },
        );
        return res.data;
    }
}

function parseTikwm(payload) {
    if (!payload || typeof payload !== 'object') {
        throw new Error('Réponse TikTok invalide.');
    }
    const code = payload.code;
    const data = payload.data;
    if (code !== 0 && code !== '0') {
        const msg = String(payload.msg || payload.message || 'Vidéo inaccessible');
        throw new Error(msg);
    }
    if (!data || typeof data !== 'object') {
        throw new Error('Aucune donnée renvoyée pour ce lien.');
    }
    const images = uniqueStrings(Array.isArray(data.images) ? data.images : []);
    const videoUrl = data.hdplay || data.play || data.wmplay || '';
    if (!images.length && !videoUrl) {
        throw new Error('Aucune vidéo ou photo trouvée pour ce lien.');
    }
    return {
        source: 'tikwm',
        title: data.title || 'TikTok',
        author: normalizeAuthor(data.author),
        videoUrl: images.length ? '' : videoUrl,
        images,
    };
}

async function requestAzbry(tiktokUrl) {
    const res = await axios.get(AZBRY_API, {
        params: { url: tiktokUrl },
        timeout: API_TIMEOUT_MS,
        headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'application/json, text/plain, */*',
        },
    });
    return res.data;
}

function parseAzbry(payload) {
    if (!payload || typeof payload !== 'object') {
        throw new Error('Réponse TikTok invalide.');
    }
    if (payload.status === false) {
        throw new Error(payload.message || 'Vidéo inaccessible');
    }
    const result = payload.result || payload.download || payload.data || {};
    const images = uniqueStrings([
        ...(Array.isArray(result.images) ? result.images : []),
        ...(Array.isArray(result.photos) ? result.photos : []),
        ...(Array.isArray(result.links) ? result.links.filter(looksLikeImage) : []),
    ]);
    const links = Array.isArray(result.links) ? result.links : [];
    const videoUrl = result.hdplay
        || result.nowm
        || result.play
        || payload.download?.nowm
        || links.find(looksLikeVideo)
        || links[0]
        || '';
    if (!images.length && !videoUrl) {
        throw new Error('Aucune vidéo ou photo trouvée pour ce lien.');
    }
    return {
        source: 'azbry',
        title: result.title || payload.title || 'TikTok',
        author: normalizeAuthor(result.author || payload.author),
        videoUrl: images.length ? '' : videoUrl,
        images,
    };
}

async function fetchTikTokMeta(tiktokUrl) {
    let lastErr = null;
    try {
        return parseTikwm(await requestTikwm(tiktokUrl));
    } catch (err) {
        lastErr = err;
    }
    try {
        return parseAzbry(await requestAzbry(tiktokUrl));
    } catch (err) {
        lastErr = err;
    }
    throw lastErr || new Error('Téléchargement impossible.');
}

function extensionFromUrl(url, fallback) {
    const match = String(url || '').match(/\.(mp4|mov|webm|jpe?g|png|webp)(?=$|\?)/i);
    if (match) return `.${match[1].toLowerCase().replace('jpeg', 'jpg')}`;
    return fallback;
}

async function downloadToTemp(url, fallbackExt, tempDirs) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dazbot-tt-'));
    tempDirs.push(dir);
    const file = path.join(dir, `media${extensionFromUrl(url, fallbackExt)}`);
    const res = await axios.get(url, {
        responseType: 'stream',
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxRedirects: 5,
        headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.tiktok.com/' },
    });
    await pipeline(res.data, fs.createWriteStream(file));
    const size = fs.statSync(file).size;
    if (!size) throw new Error('Fichier téléchargé vide.');
    return file;
}

function cleanupTemps(tempDirs) {
    for (const dir of tempDirs) {
        try {
            if (!dir || !fs.existsSync(dir)) continue;
            for (const name of fs.readdirSync(dir)) {
                try { fs.unlinkSync(path.join(dir, name)); } catch (_) {}
            }
            fs.rmdirSync(dir);
        } catch (_) { /* best-effort */ }
    }
}

function buildCaption(meta, extra = '') {
    const authorLine = meta.author ? `\n👤 *Auteur:* ${meta.author}` : '';
    const more = extra ? `\n${extra}` : '';
    return (
        `╭───────◇\n│ 🎵 *DazBot TIKTOK* 🎵\n╰───────◇\n\n` +
        `📌 *Titre:* ${meta.title || 'TikTok'}${authorLine}${more}\n\n` +
        `> ${SIGNATURE}`
    );
}

async function safeReact(sock, msg, emoji) {
    try { await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }); } catch (_) {}
}

async function executeTikTok(sock, msg, opts = {}) {
    const remoteJid = msg.key.remoteJid;
    const prefix = opts.prefix || '?';
    const textContent = msg.message?.conversation
        || msg.message?.extendedTextMessage?.text
        || msg.message?.imageMessage?.caption
        || '';
    const url = extractTikTokUrl(textContent, quotedText(msg));

    if (!url) {
        return sock.sendMessage(remoteJid, {
            text: `❌ Envoie un lien TikTok valide.\nExemple : *${prefix}tt https://vm.tiktok.com/…*\nAlias : *${prefix}tiktok* · *${prefix}tt* · *${prefix}daztiktok*`,
        }, { quoted: msg });
    }

    const tempDirs = [];
    try {
        await safeReact(sock, msg, '🕘');
        const meta = await fetchTikTokMeta(url);

        if (meta.images.length) {
            const selected = meta.images.slice(0, MAX_IMAGES);
            const skipped = meta.images.length - selected.length;
            for (let i = 0; i < selected.length; i++) {
                const file = await downloadToTemp(selected[i], '.jpg', tempDirs);
                const caption = i === 0
                    ? buildCaption(meta, skipped > 0
                        ? `🖼️ ${meta.images.length} photos — j'envoie les ${selected.length} premières.`
                        : `🖼️ ${meta.images.length} photo${meta.images.length > 1 ? 's' : ''}`)
                    : undefined;
                await sock.sendMessage(remoteJid, {
                    image: { url: file },
                    caption,
                }, { quoted: i === 0 ? msg : undefined });
            }
        } else {
            const file = await downloadToTemp(meta.videoUrl, '.mp4', tempDirs);
            await sock.sendMessage(remoteJid, {
                video: { url: file },
                caption: buildCaption(meta),
                mimetype: 'video/mp4',
            }, { quoted: msg });
        }

        await safeReact(sock, msg, '✅');
    } catch (error) {
        console.error('[TIKTOK] Error:', error.message || error);
        await safeReact(sock, msg, '❌');
        await sock.sendMessage(remoteJid, {
            text: `❌ ${describeFetchError(error)}`,
        }, { quoted: msg });
    } finally {
        cleanupTemps(tempDirs);
    }
}

module.exports = {
    executeTikTok,
    extractTikTokUrl,
    isTikTokUrl,
    fetchTikTokMeta,
    parseTikwm,
    parseAzbry,
    describeFetchError,
    MAX_IMAGES,
};

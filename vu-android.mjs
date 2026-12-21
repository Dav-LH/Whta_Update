import { makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion, Browsers, makeCacheableSignalKeyStore, downloadMediaMessage } from 'qadeerxtechxbaileys';
import pino from 'pino';
import { resolve, dirname } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import qrcode from 'qrcode-terminal';

const __dirname = dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = resolve(__dirname, 'data/vu-android-auth');
const OWNER_JID = '22941818520@s.whatsapp.net';

if (!existsSync(AUTH_DIR)) mkdirSync(AUTH_DIR, { recursive: true });

let socket;
let retryCount = 0;

async function start() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();
    const logger = pino({ level: 'warn' });
    const isAlreadyPaired = !!state.creds.me;

    console.log(`[VU-ANDROID] Mode: AndroidPhone (rc18 fork) | paired=${isAlreadyPaired}`);

    socket = makeWASocket({
        version,
        logger,
        browser: Browsers.windows('10'),
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        markOnlineOnConnect: false,
        keepAliveIntervalMs: 30_000,
        connectTimeoutMs: 120_000,
        syncFullHistory: false,
    });

    socket.ev.on('creds.update', saveCreds);

    socket.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            console.log('\n[VU-ANDROID] Scanne ce QR code sur WhatsApp > Appareils liés :\n');
            qrcode.generate(qr, { small: true });
        }
        if (connection === 'open') {
            retryCount = 0;
            const me = socket.user?.id?.split(':')[0] || '?';
            console.log(`[VU-ANDROID] ✅ Connecté (${me})`);
        }
        if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            console.log(`[VU-ANDROID] Déconnecté (code: ${code})`);

            if (code === 515 || code === 516) {
                console.log('[VU-ANDROID] Stream restart, reconnexion dans 10s...');
                setTimeout(start, 10000);
            } else if (code === 401) {
                console.log('[VU-ANDROID] Session invalide. Nettoie data/vu-android-auth/ et relance.');
            } else if (retryCount < 10) {
                retryCount++;
                const d = Math.min(retryCount * 5000, 30000);
                console.log(`[VU-ANDROID] Reconnexion dans ${d/1000}s (#${retryCount})...`);
                setTimeout(start, d);
            } else {
                console.log('[VU-ANDROID] Trop de tentatives. Arrêt.');
                process.exit(1);
            }
        }
    });

    socket.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            if (msg.key.fromMe) continue;
            const content = msg.message;
            if (!content) continue;

            const vv = content.viewOnceMessage?.message
                || content.viewOnceMessageV2?.message
                || content.viewOnceMessageV2Extension?.message;

            if (!vv) continue;

            const sender = msg.key.participant || msg.key.remoteJid;
            const pushName = msg.pushName || sender;
            const mediaType = vv.imageMessage ? 'image' : vv.videoMessage ? 'video' : vv.audioMessage ? 'audio' : null;
            if (!mediaType) continue;

            console.log(`[VU-CAPTURE] ${mediaType} from ${pushName} (${sender})`);

            try {
                const stream = await downloadMediaMessage(msg, 'buffer', {}, {
                    logger,
                    reuploadRequest: socket.updateMediaMessage
                });

                const caption = vv[mediaType + 'Message']?.caption || '';
                const ext = mediaType === 'image' ? 'jpg' : mediaType === 'video' ? 'mp4' : 'ogg';

                await socket.sendMessage(OWNER_JID, {
                    [mediaType]: stream,
                    caption: `👁️ *VU UNIQUE*\n📩 De: ${pushName}\n📝 ${caption}`,
                    mimetype: vv[mediaType + 'Message']?.mimetype || `${mediaType}/${ext}`
                });
                console.log(`[VU-CAPTURE] ✅ Forwarded to owner`);
            } catch (err) {
                console.log(`[VU-CAPTURE] ❌ Erreur: ${err.message}`);
            }
        }
    });
}

start().then(async () => {
    if (!socket.user) {
        setTimeout(async () => {
            try {
                const code = await socket.requestPairingCode('22941818520');
                console.log(`\n========================================`);
                console.log(`[PAIRING CODE] ===> ${code} <===`);
                console.log(`========================================\n`);
            } catch (e) {
                console.log('[PAIRING] Erreur:', e.message);
            }
        }, 3000);
    }
});

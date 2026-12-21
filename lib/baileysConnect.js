const fs = require('fs');
const pino = require('pino');

async function connectBaileysAccount({ authDir, mode, phone, emit, isStopped, onMessages }) {
    const baileys = require('@whiskeysockets/baileys');
    const makeWASocket = baileys.default;
    const { useMultiFileAuthState, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, Browsers } = baileys;
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();
    const logger = pino({ level: 'silent' });
    const socket = makeWASocket({
        version,
        logger,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        browser: process.env.WA_DEVICE === 'chrome' ? Browsers.ubuntu('Chrome') : Browsers.android('13'),
        markOnlineOnConnect: true,
        syncFullHistory: false,
        fireInitQueries: true,
    });
    socket.ev.on('creds.update', saveCreds);

    if (mode === 'code' && phone && !state.creds.me) {
        setTimeout(async () => {
            if (isStopped()) return;
            try {
                const code = await socket.requestPairingCode(phone);
                emit.code(String(code || '').replace(/-/g, ''));
            } catch (err) {
                console.error('[APP] Code de liaison refusé :', err.message);
            }
        }, 3000);
    }

    socket.ev.on('connection.update', (update) => {
        if (isStopped()) return;
        if (update.qr && mode !== 'code') emit.qr(update.qr);
        if (update.connection === 'open') {
            const raw = socket.user?.id || '';
            emit.open(String(raw).split(':')[0].split('@')[0]);
        }
        if (update.connection === 'close') {
            const statusCode = update.lastDisconnect?.error?.output?.statusCode;
            emit.close(statusCode);
        }
    });

    if (onMessages) {
        socket.ev.on('messages.upsert', (upsert) => {
            Promise.resolve(onMessages(upsert?.messages || [], socket)).catch((err) => {
                console.error('[APP] Lecture des messages :', err.message);
            });
        });
    }
    return socket;
}

module.exports = { connectBaileysAccount };

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require('../lib/accountStore');
const { createApp } = require('../lib/appApi');
const { createSessionManager } = require('../lib/sessionManager');
const { matchesStickerViewOnce, quotedDownload } = require('../lib/viewOnceSticker');

const HASH = 'ab'.repeat(32);

function stickerReply(hashHex, viewOnce) {
    return {
        stickerMessage: {
            fileSha256: Buffer.from(hashHex, 'hex'),
            contextInfo: {
                quotedMessage: viewOnce
                    ? { imageMessage: { viewOnce: true } }
                    : { conversation: 'bonjour' },
            },
        },
    };
}

async function boot() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'davidbot-link-'));
    const store = openStore({ dir, adminPassword: 'admin-secret', tokenSecret: 'test-secret' });
    let calls = 0;
    const connect = async ({ emit, mode }) => {
        calls += 1;
        if (mode === 'qr') emit.qr('qr-secret-value');
        if (mode === 'code') emit.code('ABCD1234');
        if (mode === 'fail') emit.close(401);
    };
    const sessions = createSessionManager({ store, connect, retryWaitMs: 0 });
    const app = createApp(store, sessions);
    const server = await new Promise((resolve) => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    return { dir, store, server, sessions, getCalls: () => calls };
}

async function call(server, method, url, { token, body } = {}) {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json();
    return { status: response.status, json };
}

test('le QR et le code restent sur le compte qui les a demandés', async () => {
    const { server } = await boot();
    try {
        const alice = await call(server, 'POST', '/api/app/auth/register', {
            body: { username: 'alice', password: 'alice-pass' },
        });
        const bob = await call(server, 'POST', '/api/app/auth/register', {
            body: { username: 'bob', password: 'bob-pass-1' },
        });
        const aliceAccounts = await call(server, 'GET', '/api/app/accounts', { token: alice.json.token });
        const bobAccounts = await call(server, 'GET', '/api/app/accounts', { token: bob.json.token });
        const aliceId = aliceAccounts.json.accounts[0].id;
        const bobId = bobAccounts.json.accounts[0].id;

        const qr = await call(server, 'POST', `/api/app/accounts/${aliceId}/pair`, {
            token: alice.json.token,
            body: { mode: 'qr' },
        });
        assert.equal(qr.status, 200);
        assert.equal(qr.json.qr, 'qr-secret-value');
        assert.equal(qr.json.waStatus, 'qr');

        const list = await call(server, 'GET', '/api/app/accounts', { token: alice.json.token });
        assert.equal(list.json.accounts[0].qr, undefined);
        assert.equal(JSON.stringify(list.json).includes('qr-secret-value'), false);

        const stolen = await call(server, 'GET', `/api/app/accounts/${aliceId}/pair`, { token: bob.json.token });
        assert.equal(stolen.status, 403);

        const code = await call(server, 'POST', `/api/app/accounts/${bobId}/pair`, {
            token: bob.json.token,
            body: { mode: 'code', phone: '+229 0000 0002' },
        });
        assert.equal(code.json.pairingCode, 'ABCD1234');
        assert.equal(code.json.phone, '22900000002');
        assert.equal(code.json.waStatus, 'code');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('cinq refus WhatsApp arrêtent la liaison', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'davidbot-fail-'));
    const store = openStore({ dir, adminPassword: 'admin-secret', tokenSecret: 'test-secret' });
    let calls = 0;
    const sessions = createSessionManager({
        store,
        retryWaitMs: 0,
        connect: async ({ emit }) => {
            calls += 1;
            emit.close(401);
        },
    });
    const registered = store.register('alice', 'alice-pass');
    const accountId = store.listAccounts({ username: 'alice', role: 'member' })[0].id;
    await sessions.start({ username: 'alice', role: 'member' }, accountId, { mode: 'qr' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const link = store.readLink({ username: 'alice', role: 'member' }, accountId);
    assert.equal(calls, 5);
    assert.equal(link.waStatus, 'retry');
    assert.equal(link.qr, null);
    assert.equal(registered.role, 'member');

    fs.mkdirSync(path.join(dir, 'accounts', accountId, 'auth'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'accounts', accountId, 'auth', 'creds.json'), '{}');
    await sessions.start({ username: 'alice', role: 'member' }, accountId, { mode: 'qr' });
    assert.equal(fs.existsSync(path.join(dir, 'accounts', accountId, 'auth', 'creds.json')), false);
    const again = store.readLink({ username: 'alice', role: 'member' }, accountId);
    assert.notEqual(again.waStatus, 'retry');
    assert.equal(again.failures, 1);
});

test('le sticker d’un compte ne récupère pas la vue unique d’un autre', () => {
    const hash = HASH;
    const other = 'cd'.repeat(32);
    assert.equal(matchesStickerViewOnce(stickerReply(hash, true), hash), true);
    assert.equal(matchesStickerViewOnce(stickerReply(other, true), hash), false);
    assert.equal(matchesStickerViewOnce(stickerReply(hash, false), hash), false);
    const photo = {
        stickerMessage: {
            fileSha256: Buffer.from(hash, 'hex'),
            contextInfo: { quotedMessage: { imageMessage: { mimetype: 'image/jpeg' } } },
        },
    };
    assert.equal(matchesStickerViewOnce(photo, hash), true);
    const ready = quotedDownload({
        stickerMessage: {
            contextInfo: {
                stanzaId: 'VV1',
                remoteJid: '22900000002@s.whatsapp.net',
                quotedMessage: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, mediaKey: 'abc' } } } },
            },
        },
    }, { remoteJid: 'sticker', id: 'STICKER' });
    assert.equal(ready.key.id, 'VV1');
    assert.equal(ready.message.imageMessage.mediaKey, 'abc');
});

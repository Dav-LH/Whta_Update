const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    ownerJidOf,
    sendRecoveredToSelf,
    resetRemembered,
} = require('../lib/recoverForward.js');
const { normalizeState, writeState, readState } = require('../runtimeState.js');

function fakeSocket(sent, { fail = false } = {}) {
    return {
        user: { id: '22900000000:12@s.whatsapp.net' },
        async sendMessage(jid, message) {
            if (fail) throw new Error('réseau coupé');
            sent.push({ jid, message });
        },
    };
}

test('le propriétaire est résolu depuis la session', () => {
    assert.equal(ownerJidOf({ user: { id: '22912345678:7@s.whatsapp.net' } }), '22912345678@s.whatsapp.net');
    assert.equal(ownerJidOf({ user: { id: '' } }), null);
    assert.equal(ownerJidOf({}), null);
});

test('une vue unique image part dans la discussion personnelle', async () => {
    resetRemembered();
    const sent = [];
    const image = Buffer.from('fake-png');
    const ok = await sendRecoveredToSelf(fakeSocket(sent), {
        key: 'vv:ABC',
        mediaType: 'imageMessage',
        media: image,
        caption: 'VUE UNIQUE',
    });
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, '22900000000@s.whatsapp.net');
    assert.equal(sent[0].message.image, image);
    assert.equal(sent[0].message.caption, 'VUE UNIQUE');
});

test('un même média n’est envoyé qu’une fois', async () => {
    resetRemembered();
    const sent = [];
    const socket = fakeSocket(sent);
    const payload = { key: 'ad:MSG1', mediaType: 'imageMessage', media: Buffer.from('x'), caption: 'R' };
    assert.equal(await sendRecoveredToSelf(socket, payload), true);
    assert.equal(await sendRecoveredToSelf(socket, payload), false);
    assert.equal(sent.length, 1);
});

test('un échec d’envoi libère la clé pour une nouvelle tentative', async () => {
    resetRemembered();
    const broken = fakeSocket([], { fail: true });
    await assert.rejects(sendRecoveredToSelf(broken, {
        key: 'ad:MSG2',
        mediaType: 'imageMessage',
        media: Buffer.from('x'),
        caption: 'R',
    }));
    const sent = [];
    const ok = await sendRecoveredToSelf(fakeSocket(sent), {
        key: 'ad:MSG2',
        mediaType: 'imageMessage',
        media: Buffer.from('x'),
        caption: 'R',
    });
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
});

test('un vocal part en audio puis le rapport en texte', async () => {
    resetRemembered();
    const sent = [];
    const ok = await sendRecoveredToSelf(fakeSocket(sent), {
        key: 'ad:MSG3',
        mediaType: 'audioMessage',
        media: Buffer.from('ogg'),
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        caption: 'rapport',
    });
    assert.equal(ok, true);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].message.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(sent[0].message.ptt, true);
    assert.equal(sent[1].message.text, 'rapport');
});

test('sans média ni texte, rien n’est envoyé', async () => {
    resetRemembered();
    const sent = [];
    assert.equal(await sendRecoveredToSelf(fakeSocket(sent), { key: 'ad:MSG4' }), false);
    assert.equal(sent.length, 0);
});

test('le réglage recoverToSelf survit au redémarrage', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'davidbot-recover-'));
    const file = path.join(dir, 'runtime_state.json');
    assert.equal(readState(file), null);
    writeState({ recoverToSelf: false, ghostMode: true }, file);
    const back = readState(file);
    assert.equal(back.recoverToSelf, false);
    assert.equal(back.ghostMode, true);
    assert.equal(normalizeState({ recoverToSelf: 'oui' }).recoverToSelf, undefined);
});

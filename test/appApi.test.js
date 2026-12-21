const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require('../lib/accountStore');
const { createApp } = require('../lib/appApi');

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function makeServer(dir) {
    const store = openStore({
        dir,
        adminPassword: 'admin-secret',
        tokenSecret: 'test-secret',
    });
    const app = createApp(store);
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => resolve({ server, store }));
    });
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
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: response.status, json };
}

test('admin, membre, isolement, journal, sticker et coupure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'davidbot-app-'));
    const { server, store } = await makeServer(dir);
    try {
        const admin = await call(server, 'POST', '/api/app/auth/login', {
            body: { username: 'admin', password: 'admin-secret' },
        });
        assert.equal(admin.status, 200);
        assert.equal(admin.json.role, 'admin');

        const member = await call(server, 'POST', '/api/app/auth/register', {
            body: { username: 'alice', password: 'alice-pass' },
        });
        assert.equal(member.status, 201);
        assert.equal(member.json.role, 'member');

        const other = await call(server, 'POST', '/api/app/auth/register', {
            body: { username: 'bob', password: 'bob-pass-1' },
        });
        assert.equal(other.json.role, 'member');

        const aliceAccounts = await call(server, 'GET', '/api/app/accounts', { token: member.json.token });
        const bobAccounts = await call(server, 'GET', '/api/app/accounts', { token: other.json.token });
        assert.equal(aliceAccounts.json.accounts.length, 1);
        const aliceId = aliceAccounts.json.accounts[0].id;
        const bobId = bobAccounts.json.accounts[0].id;

        const forbidden = await call(server, 'PATCH', `/api/app/accounts/${bobId}`, {
            token: member.json.token,
            body: { settings: { ghostMode: true } },
        });
        assert.equal(forbidden.status, 403);

        const hidden = await call(server, 'GET', `/api/app/activity?account=${bobId}`, { token: member.json.token });
        assert.equal(hidden.status, 403);

        const updated = await call(server, 'PATCH', `/api/app/accounts/${aliceId}`, {
            token: member.json.token,
            body: { settings: { isActivelyLiking: false, ghostMode: true } },
        });
        assert.equal(updated.status, 200);
        assert.equal(updated.json.settings.isActivelyLiking, false);
        const bobStill = await call(server, 'GET', '/api/app/accounts', { token: other.json.token });
        assert.equal(bobStill.json.accounts[0].settings.isActivelyLiking, true);
        assert.equal(bobStill.json.accounts[0].settings.ghostMode, false);

        const reopened = openStore({ dir, adminPassword: 'admin-secret', tokenSecret: 'test-secret' });
        const aliceAgain = reopened.listAccounts({ username: 'alice', role: 'member' })
            .find((account) => account.id === aliceId);
        assert.equal(aliceAgain.settings.ghostMode, true);
        assert.equal(aliceAgain.settings.isActivelyLiking, false);

        store.appendActivity(aliceId, { type: 'deleted', phone: '22900000001', text: 'secret alice' });
        store.appendActivity(bobId, { type: 'ai', phone: '22900000002', text: 'secret bob' });

        const aliceFeed = await call(server, 'GET', '/api/app/activity', { token: member.json.token });
        assert.equal(aliceFeed.json.events.length, 1);
        assert.equal(aliceFeed.json.events[0].text, 'secret alice');

        const allFeed = await call(server, 'GET', '/api/app/activity?account=all', { token: admin.json.token });
        assert.equal(allFeed.json.events.length, 2);

        const bobSeesAlice = await call(server, 'GET', `/api/app/activity?account=${aliceId}`, { token: other.json.token });
        assert.equal(bobSeesAlice.status, 403);

        await call(server, 'PUT', `/api/app/accounts/${aliceId}/sticker`, {
            token: member.json.token,
            body: { hash: HASH_A, imageBase64: 'aaaa' },
        });
        await call(server, 'PUT', `/api/app/accounts/${bobId}/sticker`, {
            token: other.json.token,
            body: { hash: HASH_B, imageBase64: 'bbbb' },
        });
        assert.equal(store.accountIdForSticker(HASH_A), aliceId);
        assert.notEqual(store.accountIdForSticker(HASH_A), bobId);

        const removed = await call(server, 'DELETE', `/api/app/accounts/${aliceId}`, { token: admin.json.token });
        assert.equal(removed.status, 200);
        const after = await call(server, 'GET', '/api/app/accounts', { token: admin.json.token });
        assert.equal(after.json.accounts.some((account) => account.id === aliceId), false);
        const dead = await call(server, 'GET', '/api/app/accounts', { token: member.json.token });
        assert.equal(dead.status, 401);

        const hostDenied = await call(server, 'GET', '/api/app/admin/host', { token: other.json.token });
        assert.equal(hostDenied.status, 403);
        const host = await call(server, 'GET', '/api/app/admin/host', { token: admin.json.token });
        assert.equal(host.status, 200);
        assert.ok(host.json.node);

        const task = await call(server, 'POST', `/api/app/accounts/${bobId}/tasks`, {
            token: other.json.token,
            body: { text: 'rappelle-moi', phone: '22900000099', at: Date.now() + 3600_000 },
        });
        assert.equal(task.status, 201);
        const armed = await call(server, 'POST', `/api/app/accounts/${bobId}/sticker/arm`, {
            token: other.json.token,
        });
        assert.equal(armed.json.stickerArmed, true);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

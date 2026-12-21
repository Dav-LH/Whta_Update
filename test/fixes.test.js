const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveCommandName } = require('../commandName.js');
const { normalizeState, writeState, readState } = require('../runtimeState.js');
const { authorizeApiRequest } = require('../apiAuth.js');

const root = path.join(__dirname, '..');

test('les alias courts ne s’appliquent qu’au préfixe configuré', () => {
    assert.equal(resolveCommandName('vv', '?', '?'), 'davvv');
    assert.equal(resolveCommandName('vv', '!', '?'), 'vv');
    assert.equal(resolveCommandName('vv', '/', '?'), 'vv');
    assert.equal(resolveCommandName('redemarrer', '?', '?'), 'davrestart');
    assert.equal(resolveCommandName('vvtest', '?', '?'), 'davtestvv');
    assert.equal(resolveCommandName('dazai', '?', '?'), 'davai');
    assert.equal(resolveCommandName('davianostatus', '?', '?'), 'davstatus');
});

test('un état runtime invalide est rejeté, un état valide fait l’aller-retour', () => {
    assert.equal(normalizeState(null), null);
    assert.equal(normalizeState({ prefix: 'ab\n' }).prefix, undefined);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'davidbot-state-'));
    const file = path.join(dir, 'runtime_state.json');
    const ok = writeState({
        prefix: '!',
        ghostMode: true,
        isActivelyLiking: false,
        focusTargets: { '22900000000': { emoji: '🔥' }, bad: { emoji: 'x' } },
        discreteTargets: ['22911111111'],
        aiRomanticNumbers: ['+22922222222'],
    }, file);
    assert.equal(ok, true);
    const back = readState(file);
    assert.equal(back.prefix, '!');
    assert.equal(back.ghostMode, true);
    assert.equal(back.isActivelyLiking, false);
    assert.deepEqual(back.focusTargets, { '22900000000': { emoji: '🔥' } });
    assert.deepEqual(back.discreteTargets, ['22911111111']);
    assert.deepEqual(back.aiRomanticNumbers, ['22922222222']);
});

test('l’API IA est fermée sans jeton et refuse un mauvais jeton', () => {
    const closed = authorizeApiRequest('Bearer secret', '');
    assert.equal(closed.ok, false);
    assert.equal(closed.status, 403);
    const denied = authorizeApiRequest('Bearer no', 'secret');
    assert.equal(denied.status, 401);
    const allowed = authorizeApiRequest('Bearer secret', 'secret');
    assert.equal(allowed.ok, true);
});

test('OWNER_NUMBER est lu depuis .env et il n’y a plus de numéro de secours', () => {
    const missing = spawnSync(process.execPath, ['-e', `
        delete process.env.OWNER_NUMBER;
        const c = require('./config.js');
        if (c.phoneNumber || c.ownerNumber || (c.owners && c.owners.length)) process.exit(2);
        process.exit(0);
    `], { cwd: root, env: { ...process.env, OWNER_NUMBER: '' } });
    assert.equal(missing.status, 0, missing.stderr && missing.stderr.toString());

    const envFile = fs.readFileSync(path.join(root, '.env'), 'utf8');
    const ownerLine = envFile.split(/\r?\n/).find((line) => line.startsWith('OWNER_NUMBER='));
    const owner = ownerLine ? ownerLine.slice('OWNER_NUMBER='.length).trim() : '';
    const loaded = spawnSync(process.execPath, ['-e', `
        const c = require('./config.js');
        const expected = String(process.env.OWNER_NUMBER || '').replace(/\\D/g, '');
        if (!expected) process.exit(3);
        if (c.phoneNumber !== expected || c.ownerNumber !== expected) process.exit(4);
        if (!c.owners.includes(expected)) process.exit(5);
        process.exit(0);
    `], { cwd: root, env: { ...process.env, OWNER_NUMBER: owner } });
    assert.equal(loaded.status, 0, loaded.stderr && loaded.stderr.toString());

    const indexSrc = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    const dotenvAt = indexSrc.indexOf("require('dotenv')");
    const configAt = indexSrc.indexOf("require('./config.js')");
    assert.ok(dotenvAt >= 0 && configAt > dotenvAt, 'dotenv doit être chargé avant config.js');
});

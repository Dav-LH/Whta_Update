const test = require('node:test');
const assert = require('node:assert/strict');
const { pickContentType } = require('../antidelete.js');

test('le type réel est choisi même si la clé Signal est en premier', () => {
    assert.equal(pickContentType({
        senderKeyDistributionMessage: { groupId: 'status@broadcast' },
        messageContextInfo: {},
        videoMessage: { caption: 'clip' },
    }), 'videoMessage');
    assert.equal(pickContentType({
        senderKeyDistributionMessage: {},
        conversation: 'salut',
    }), 'conversation');
    assert.equal(pickContentType({ senderKeyDistributionMessage: {} }), '');
});

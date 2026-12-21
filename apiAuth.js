const crypto = require('crypto');

function tokenMatches(provided, expected) {
    const a = Buffer.from(String(provided || ''));
    const b = Buffer.from(String(expected || ''));
    if (!b.length || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function authorizeApiRequest(headerValue, expectedToken) {
    if (!expectedToken) {
        return { ok: false, status: 403, error: 'API IA désactivée. Définis DAVID_API_TOKEN dans .env.' };
    }
    const header = String(headerValue || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!tokenMatches(token, expectedToken)) {
        return { ok: false, status: 401, error: 'unauthorized' };
    }
    return { ok: true };
}

module.exports = { tokenMatches, authorizeApiRequest };

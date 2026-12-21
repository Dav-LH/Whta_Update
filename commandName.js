// Résolution du nom de commande, extraite pour pouvoir la tester
// sans démarrer la session WhatsApp.

const SHORT_ALIASES = {
    vv: 'dazvv',
    self: 'dazself',
    testvv: 'daztestvv',
    vvtest: 'daztestvv',
    redemarrer: 'dazrestart',
    relance: 'dazrestart',
};

function resolveCommandName(rawCmd, matchedPrefix, configuredPrefix) {
    const raw = String(rawCmd || '').trim().toLowerCase();
    // dav* / daviano* restent reconnus (anciens noms).
    // Les noms publics sont désormais tous en "daz".
    let cmdName = raw.startsWith('daviano')
        ? 'daz' + raw.slice(7)
        : (raw.startsWith('dav') ? 'daz' + raw.slice(3) : raw);
    const current = configuredPrefix || '?';
    // Les raccourcis (?vv, ?redemarrer…) ne valent que pour le préfixe
    // configuré. !vv et /vv restent le décodeur manuel de vue unique.
    if (matchedPrefix && matchedPrefix === current && SHORT_ALIASES[cmdName]) {
        cmdName = SHORT_ALIASES[cmdName];
    }
    return cmdName;
}

module.exports = { resolveCommandName, SHORT_ALIASES };

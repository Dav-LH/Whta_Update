// Résolution des dossiers runtime (session WhatsApp, base admin, archive VU).
//
// Sur certains PaaS (Hostless/railpack), les chemins applicatifs peuvent être
// des liens symboliques cassés (volume non monté) ou non inscriptibles. Un
// `mkdir` échoue alors en ENOENT/EACCES et tue le bot au démarrage.
//
// Stratégie :
// - DATA_DIR / AUTH_DIR permettent de pointer vers un volume persistant.
// - ensureWritableDir() supprime un lien symbolique mort, crée le dossier, et
//   se replie sur os.tmpdir()/davidbot-data si la cible reste inutilisable.
// - resolveAuthDir() conserve l'emplacement historique <app>/auth_info_baileys
//   s'il existe déjà (VPS), sinon bascule sous le dossier de données effectif.

const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_ROOT = path.join(__dirname, '..');

let cachedDataRoot = null;

function dataRoot() {
    if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
    return path.join(APP_ROOT, 'data');
}

function effectiveDataRoot() {
    if (!cachedDataRoot) cachedDataRoot = ensureWritableDir(dataRoot());
    return cachedDataRoot;
}

function resolveAuthDir() {
    if (process.env.AUTH_DIR) return ensureWritableDir(path.resolve(process.env.AUTH_DIR));
    const legacy = path.join(APP_ROOT, 'auth_info_baileys');
    try {
        if (fs.statSync(legacy).isDirectory()) {
            fs.accessSync(legacy, fs.constants.W_OK);
            return legacy;
        }
    } catch (_) {
        // absent ou cassé : on utilisera le dossier de données effectif
    }
    return ensureWritableDir(path.join(effectiveDataRoot(), 'auth_info_baileys'));
}

function describeLink(target) {
    try {
        return fs.readlinkSync(target);
    } catch (_) {
        return '?';
    }
}

function ensureWritableDir(dir) {
    const target = path.resolve(dir);

    try {
        const st = fs.lstatSync(target);
        if (st.isSymbolicLink()) {
            try {
                fs.realpathSync(target);
            } catch (_) {
                console.warn(`[DATA] Lien symbolique cassé ignoré : ${target} -> ${describeLink(target)}`);
                try { fs.unlinkSync(target); } catch (_) {}
            }
        }
    } catch (_) {
        // Absent : cas normal, mkdir le crée.
    }

    try {
        fs.mkdirSync(target, { recursive: true });
        fs.accessSync(target, fs.constants.W_OK);
        return target;
    } catch (err) {
        const fallback = path.join(os.tmpdir(), 'davidbot-data');
        console.error(`[DATA] ${target} inutilisable (${err.code || err.message}) — repli sur ${fallback}.`);
        fs.mkdirSync(fallback, { recursive: true });
        return fallback;
    }
}

module.exports = { APP_ROOT, dataRoot, effectiveDataRoot, ensureWritableDir, resolveAuthDir };

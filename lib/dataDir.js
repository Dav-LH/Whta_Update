// Résolution du dossier de données runtime (sessions, base admin, archive VU).
//
// Sur certains PaaS (Hostless/railpack), le chemin applicatif peut contenir un
// lien symbolique cassé (volume non monté) ou être en lecture seule. Un
// `mkdirSync(dir, { recursive: true })` échoue alors en ENOENT/EACCES et tue le
// bot au démarrage. On nettoie le lien mort et, si le dossier reste
// inutilisable, on bascule sur un dossier temporaire pour que le bot démarre.
//
// DATA_DIR permet de pointer explicitement vers un volume persistant.

const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_ROOT = path.join(__dirname, '..');

function dataRoot() {
    if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
    return path.join(APP_ROOT, 'data');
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

module.exports = { APP_ROOT, dataRoot, ensureWritableDir };

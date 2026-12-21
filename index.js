// .env AVANT config.js. Node met le module en cache : s'il est requis avant
// dotenv, OWNER_NUMBER est lu vide et le reste du processus garde cette valeur.
try { require('dotenv').config(); } catch (_) {}

// Applique le fuseau horaire AVANT tout require/Date : Node lit process.env.TZ
// à la construction de la première Date. Sinon le scheduler interprète les
// heures que l'utilisateur tape comme des heures UTC (= heure serveur), alors
// que l'utilisateur raisonne en heure locale (ex: Bénin UTC+1).
try {
    const _cfg = require('./config.js');
    if (_cfg.timezone) process.env.TZ = _cfg.timezone;
} catch (_) {}

console.log('---------------------------------------');
console.log('[SYSTEM] DAZBOT INITIALISATION...');
console.log('---------------------------------------');
console.log(`[SYSTEM] Fuseau horaire: ${process.env.TZ || '(défaut système)'} — ${new Date().toString()}`);

// L'application garde son propre journal ; l'envoi WhatsApp des récupérations
// est piloté par config.recoverToSelf (`?dazself on|off`).
// Le bandeau de connexion reste silencieux (réaffichable avec ?dazconnect show).
const QUIET_PERSONAL = true;
console.log(`[SYSTEM] Owners configurés : ${(String(process.env.OWNER_NUMBER || '').replace(/\D/g, '') ? 1 : 0)} · legacy skip=${process.env.SKIP_LEGACY_SESSION === '1' ? 'oui' : 'non'}`);

// Un média WhatsApp peut couper le flux (ECONNRESET) après la promesse.
// Sans écouteur, Node tue le processus. On ignore seulement cette coupure.
process.on('uncaughtException', (err) => {
    const code = err && (err.code || (err.cause && err.cause.code));
    const message = String((err && err.message) || '');
    if (code === 'ECONNRESET' || message === 'terminated') {
        console.error('[NET] Téléchargement interrompu, le bot continue.');
        return;
    }
    console.error('[FATAL] Exception non gérée :', message);
    if (err && err.stack) console.error(err.stack);
    process.exit(1);
});

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    downloadMediaMessage,
    normalizeMessageContent,
    Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
// makeInMemoryStore : utilisé pour normaliser les messages (les messages
// synchronisés depuis le téléphone arrivent en "deviceSentMessage" — un
// wrapper que le reste du code ne dépile pas, ce qui rendait toutes les
// commandes silencieusement muettes quand le bot tournait sur un compte
// appairé). Voir la normalisation dans messages.upsert.
let makeInMemoryStore = null;
try { ({ makeInMemoryStore } = require('@whiskeysockets/baileys')); } catch (_) {}
const fs = require('fs');
const path = require('path');
const config = require('./config.js');
const { resolveCommandName } = require('./commandName.js');
const { readState, writeState } = require('./runtimeState.js');
const { authorizeApiRequest } = require('./apiAuth.js');
const { openStore } = require('./lib/accountStore.js');
const { createRouter } = require('./lib/appApi.js');
const { createSessionManager } = require('./lib/sessionManager.js');
const { connectBaileysAccount } = require('./lib/baileysConnect.js');
const { sendRecoveredToSelf } = require('./lib/recoverForward.js');
const { appendVVArchive } = require('./lib/vvArchive.js');
const { effectiveDataRoot, resolveAuthDir } = require('./lib/dataDir.js');
console.log(`[DATA] Dossier de données : ${effectiveDataRoot()}`);
const NodeCache = require('node-cache');
const express = require('express');
const QRCodeGen = require('qrcode-generator');
const antiDelete = require('./antidelete.js');
const tagAll = require('./tagall.js');
const screenshot = require('./screenshot.js');
const facebook = require('./facebook.js');
const tiktok = require('./tiktok.js');
const hostCmd = require('./host.js');
const watchdog = require('./watchdog.js');
const scheduler = require('./scheduler.js');
const AIService = require('./aiService.js');

console.log('[DEBUG] Bot starting script execution...');
watchdog.startWatchdog({ rootDir: __dirname });
if (!config.phoneNumber) {
    console.error('[ERROR] OWNER_NUMBER manquant dans .env. Ajoute-le (indicatif + numéro, sans +) avant d\'appairer.');
}

// Chatbot IA (porté depuis dav/Chat-Bot-Dav). Initialisé à la demande
// seulement si une clé est présente, pour que l'absence de clé n'empêche pas
// le bot de démarrer. L'auto-réponse elle-même reste gouvernée par le toggle
// `config.aiAutoReply` (default : false).
// Nom de la variable d'env attendue pour le provider actuellement configuré.
// Utilisé pour les messages d'init / de statut / d'erreur côté DM owner.
function envKeysForProvider(providerName) {
    switch ((providerName || '').toLowerCase()) {
        case 'haoduomi': return ['HHAODUMIAI_API_KEY', 'API_KEY'];
        case 'openai': return ['OPENAI_API_KEY'];
        case 'openrouter': return ['OPENROUTER_API_KEY'];
        case 'groq': return ['GROQ_API_KEY'];
        case 'cerebras': return ['CEREBRAS_API_KEY'];
        case 'mercury': return ['MERCURY_API_KEY', 'INCEPTION_API_KEY'];
        default: return ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];
    }
}

function envKeyForProvider(providerName) {
    return envKeysForProvider(providerName)[0];
}

function readProviderEnv(providerName) {
    for (const name of envKeysForProvider(providerName)) {
        if (process.env[name]) return { name, value: process.env[name] };
    }
    return { name: envKeyForProvider(providerName), value: undefined };
}

const SUPPORTED_PROVIDERS = ['gemini', 'groq', 'cerebras', 'openrouter', 'openai', 'haoduomi', 'mercury'];
const MODEL_SUGGESTIONS = {
    gemini: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    groq: ['llama-3.3-70b-versatile'],
    cerebras: ['llama3.1-8b', 'gpt-oss-120b', 'zai-glm-4.7'],
    openrouter: ['openai/gpt-4o-mini', 'openai/gpt-4.1-mini', 'openai/gpt-3.5-turbo'],
    openai: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1', 'gpt-3.5-turbo'],
    haoduomi: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1', 'gpt-3.5-turbo'],
    mercury: ['mercury-2'],
};
const AI_CONFIG_FILE = path.join(__dirname, 'ai-config.json');

function loadAIConfig() {
    try {
        if (!fs.existsSync(AI_CONFIG_FILE)) return {};
        const raw = fs.readFileSync(AI_CONFIG_FILE, 'utf8');
        return JSON.parse(raw || '{}');
    } catch (e) {
        console.warn('[AI-CONFIG] Impossible de charger ai-config.json :', e.message);
        return {};
    }
}

function saveAIConfig(overrides = {}) {
    try {
        const current = loadAIConfig();
        const next = { ...current, ...overrides };
        fs.writeFileSync(AI_CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
        return next;
    } catch (e) {
        console.error('[AI-CONFIG] Impossible d\'écrire ai-config.json :', e.message);
        return null;
    }
}

function applyAIConfigToRuntime(overrides = {}) {
    const keys = ['aiProvider', 'aiModel', 'aiAutoReply', 'aiMaxContextMessages', 'aiRespondToGroups'];
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(overrides, key) && overrides[key] !== undefined) {
            config[key] = overrides[key];
        }
    }
    return config;
}

function getRuntimeAIConfig() {
    return {
        aiProvider: config.aiProvider || '',
        aiModel: config.aiModel || '',
        aiAutoReply: Boolean(config.aiAutoReply),
        aiMaxContextMessages: Number(config.aiMaxContextMessages || 10),
        aiRespondToGroups: Boolean(config.aiRespondToGroups),
        providerStatus: aiService ? aiService.provider : null,
    };
}

const runtimeAIConfig = loadAIConfig();
if (Object.keys(runtimeAIConfig).length) {
    applyAIConfigToRuntime(runtimeAIConfig);
    console.log('[AI-CONFIG] Loaded runtime AI config from ai-config.json.');
}

// --- AI POOL + AUTO-FALLBACK ---
// Historique conversationnel partagé entre tous les providers : quand on
// bascule de gemini → groq → cerebras pour un même message, le nouveau
// provider voit le même contexte que l'ancien (sinon on perdrait le fil).
const aiSharedHistory = new Map();

function normalizeConversationId(conversationId) {
    const raw = String(conversationId || '').trim();
    if (!raw) return 'default';
    return raw.split(':').map((segment) => segment.replace(/@lid$/i, '@s.whatsapp.net')).join(':');
}

// Pool de providers initialisés (provider name → AIService). On instancie
// paresseusement : seulement les providers dont la clé est dans .env.
const aiPool = new Map();

function initProvider(providerName) {
    const name = (providerName || '').toLowerCase();
    if (aiPool.has(name)) return aiPool.get(name);
    try {
        // Primaire : on respecte config.aiModel (sinon le modèle choisi par
        // l'utilisateur via config.js ou ?dazai model serait ignoré). Fallback :
        // on passe aiModel vide → chaque provider utilise son propre défaut
        // (gemini-2.5-flash-lite pour Gemini, llama-3.3-70b-versatile pour Groq,
        // llama3.1-8b pour Cerebras, etc.). Un `config.aiModel` gemini-spécifique
        // n'a aucun sens pour Groq/Cerebras qui utilisent des namespaces Llama.
        const isPrimary = name === (config.aiProvider || '').toLowerCase();
        const svc = new AIService(
            { ...config, aiProvider: name, aiModel: isPrimary ? (config.aiModel || '') : '' },
            { sharedHistory: aiSharedHistory },
        );
        aiPool.set(name, svc);
        return svc;
    } catch (e) {
        return null;
    }
}

// `aiService` = provider primaire (utilisé pour ?dazai stats / clear /
// affichage courant). Reste pointé sur config.aiProvider par défaut.
let aiService = initProvider(config.aiProvider);

// `aiChain` = ordre d'essai. Tous les providers dont la clé est présente
// dans l'env rentrent automatiquement, primaire en tête.
// Priorité intelligente (gratuits d'abord) : primaire → gemini → groq →
// cerebras → openrouter → openai → haoduomi → mercury.
function buildDefaultChain() {
    const primary = (config.aiProvider || '').toLowerCase();
    const prio = ['gemini', 'groq', 'cerebras', 'openrouter', 'openai', 'haoduomi', 'mercury'];
    const ordered = [primary, ...prio.filter((p) => p !== primary)];
    return ordered.filter((p) => initProvider(p) !== null);
}

let aiChain = buildDefaultChain();

// Si le provider primaire (config.aiProvider) n'a pas pu s'initialiser
// (clé absente, invalide, …) mais qu'un autre de la chaîne est dispo, on
// promeut celui-là en `aiService`. Sans ça, `?dazai on` et l'auto-reply
// refuseraient de fonctionner alors que buildDefaultChain() a trouvé des
// providers utilisables via leurs clés .env — la chaîne de fallback
// serait du code mort.
if (!aiService && aiChain.length) {
    aiService = initProvider(aiChain[0]);
    if (aiService) {
        console.log(`[AI] Primaire ${config.aiProvider} indispo → promotion ${aiService.provider} depuis la chaîne de fallback.`);
    }
}

if (aiService) {
    const extras = aiChain.filter((p) => p !== aiService.provider);
    console.log(`[AI] Service prêt (primaire=${aiService.provider}, model=${aiService._currentModel()}, autoReply=${config.aiAutoReply ? 'ON' : 'OFF'}).`);
    if (extras.length) {
        console.log(`[AI] Fallback chain: ${aiChain.join(' → ')}`);
    } else {
        console.log(`[AI] Fallback chain: aucun (ajoute d'autres clés .env pour activer la bascule auto).`);
    }
} else {
    console.log(`[AI] Service non initialisé: aucune clé API détectée pour ${config.aiProvider}. Renseigne ${envKeyForProvider(config.aiProvider)} dans .env puis redémarre pour activer ?dazai.`);
}

// Bascule systématiquement sur le provider suivant dès qu'une erreur HTTP
// remonte (quota 429, crédits 402, clé révoquée 401/403, modèle rejeté 400,
// surcharge 5xx, …). L'intention : zéro message bloqué tant qu'au moins un
// provider du pool répond. Si notre propre payload est en cause (bug 400
// reproductible partout), tous les providers échoueront et on notifiera
// l'owner à la fin — même comportement qu'avant, en un peu plus verbeux côté
// logs. Mieux vaut ça que rater un switch gratuit.
const AI_FALLBACK_STATUSES = new Set([400, 401, 402, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504]);
// Codes axios correspondant à un problème réseau / hors HTTP (pas de
// `err.response`). On les traite comme des erreurs "retryables sur provider
// suivant" parce que c'est typiquement la machine du provider qui ne répond
// pas — un autre provider peut tout à fait marcher.
const AI_FALLBACK_NET_CODES = new Set(['ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN']);

function disableFallbackProvider(providerName) {
    aiPool.delete(providerName);
    aiChain = aiChain.filter((p) => p !== providerName);
}

async function aiGenerateWithFallback(conversationId, text, opts = {}) {
    if (!aiChain.length) throw new Error('Aucun provider IA disponible.');
    let lastErr = null;
    for (let i = 0; i < aiChain.length; i++) {
        const providerName = aiChain[i];
        const svc = initProvider(providerName);
        if (!svc) continue;
        try {
            const reply = await svc.generateReply(conversationId, text, { mode: opts.mode || 'default' });
            if (i > 0) {
                console.log(`[AI] Fallback réussi : ${aiChain[0]} → ${providerName}.`);
            }
            return { reply, provider: providerName };
        } catch (err) {
            // On attache le nom du provider qui a échoué pour que la notification
            // owner affiche le bon provider (sinon on reporterait toujours le
            // primaire même si c'est le dernier de la chaîne qui a planté).
            err.failedProvider = providerName;
            lastErr = err;
            const status = err?.status;
            const code = err?.code;
            const isNetErr = !status && AI_FALLBACK_NET_CODES.has(code);
            const hasNext = i < aiChain.length - 1;
            if (status === 401 || status === 403 || status === 404) {
                disableFallbackProvider(providerName);
                console.log(`[AI] ${providerName} retiré de la chaîne de fallback (${status}).`);
                // Après suppression, l'index i doit rester sur le prochain
                // élément qui a glissé à la place courante.
                if (hasNext) i -= 1;
            }
            if (hasNext && (AI_FALLBACK_STATUSES.has(status) || isNetErr)) {
                const why = status ? `status ${status}` : `code ${code}`;
                console.log(`[AI] ${providerName} a échoué (${why}), bascule sur ${aiChain[i + 1]}...`);
                continue;
            }
            throw err;
        }
    }
    throw lastErr || new Error('Tous les providers IA ont échoué.');
}

// Throttle des requêtes IA par conversation : si le bot traite déjà un message
// d'un contact, les messages suivants attendent la fin — on évite les doublons
// de réponses et la facture OpenRouter qui explose.
const aiPendingByConv = new Set();
// Notifications d'erreur IA déjà envoyées à l'owner (une par statut HTTP) pour
// ne pas spam sa DM à chaque message reçu quand les crédits sont épuisés.
const aiErrorsNotified = new Set();

// --- STATE & CACHE ---
const reactedStatusCache = new Set();
const CACHE_MAX_SIZE = 1000;
const botStartTime = Math.floor(Date.now() / 1000);

// Dernier QR code émis par Baileys (brut) + timestamp ms. Mis à jour dans le
// handler `connection.update` à chaque qr reçu. Utilisé par `?pair qr` pour
// régénérer un PNG à la demande depuis WhatsApp même si le bot est encore
// connecté (utile par ex. pour un nouveau pairing planifié).
let lastQrString = null;
let lastQrAt = 0;
let lastPairingCode = null;
let lastPairingCodeAt = 0;
let waConnected = false;

// Baileys renseigne creds.me = { id: <numéro>, name: '~' } DÈS qu'un pairing
// code est demandé, avant toute validation sur le téléphone. Un vrai appairage
// renseigne en plus me.lid, creds.account, creds.platform et un id avec device.
// Sans ce test, le bot se croit appairé et n'émet plus ni QR ni code.
function isPairedCreds(creds) {
    if (!creds || !creds.me || !creds.me.id) return false;
    if (creds.me.name === '~' && !creds.me.lid && !creds.account && !creds.platform) return false;
    return true;
}

// ── Cache VV (Vue Unique) ──────────────────────────────────────────────────
// Les VV arrivent sur le device lié SANS la clé de média : WhatsApp ne livre
// la mediaKey que via un "placeholder resend" (type 4), déclenché uniquement
// quand l'utilisateur ouvre réellement la VV sur son téléphone. Le bot doit
// donc demander lui-même ce reenvoi, sinon downloadMediaMessage échoue
// ("No message key present") et rien n'est capturé — c'était la cause exacte
// du "ça ne récupère pas automatiquement malgré que c'est activé".
// On mémorise les messages déjà traités pour éviter les doublons (le resend
// refait passer le même message dans messages.upsert).
const vvProcessedIds = new Map(); // msgId -> timestamp ms
const VV_CACHE_TTL_MS = 10 * 60 * 1000;
const rememberVV = (id) => {
    if (!id) return;
    vvProcessedIds.set(id, Date.now());
    // Nettoyage périodique simple à chaque insertion.
    if (vvProcessedIds.size > 500) {
        const now = Date.now();
        for (const [k, t] of vvProcessedIds) {
            if (now - t > VV_CACHE_TTL_MS) vvProcessedIds.delete(k);
        }
    }
};
const alreadyProcessedVV = (id) => {
    if (!id) return false;
    const t = vvProcessedIds.get(id);
    if (!t) return false;
    if (Date.now() - t > VV_CACHE_TTL_MS) { vvProcessedIds.delete(id); return false; }
    return true;
};

// Anti-boucle resend : on ne demande le revoi du placeholder QU'UNE SEULE
// fois par message d'origine (ID "souche", préfixe BA5 retiré). Sans cela,
// la re-délivrance arrive parfois sans mediaKey → échec → nouveau resend →
// tempête de requêtes PDO qui fait exploser le rate-limit WhatsApp et
// empêche toute capture effective ("ça ne récupère pas automatiquement").
const vvResendRequested = new Set();
setInterval(() => {
    // Purge périodique : au-delà du TTL, un resend supplémentaire n'a plus
    // d'intérêt (le média est expiré côté serveur).
    if (vvResendRequested.size > 1000) vvResendRequested.clear();
}, 60 * 1000).unref?.();

// ── FIX CRITIQUE VV (cause racine de "ça ne récupère pas") ──────────────
// La re-délivrance du téléphone après un resend de placeholder N'ARRIVE PAS
// dans `messages.upsert` : Baileys la livre via `messages.update` (le PDO
// response remplit le message stub en local). Tout le pipeline de capture
// était donc branché sur le mauvais événement → aucune VV jamais capturée.
// Ce pont réinjecte les messages restaurés dans le flux upsert, marqués
// __BaileysPlaceholderResend pour que la logique existante les reconnaisse.
const vvPendingKeys = new Map(); // id souche -> { key, at }
const VV_PENDING_TTL_MS = 15 * 60 * 1000;
const rememberVVKey = (key) => {
    const rootId = (key?.id || '').replace(/^BA5/, '');
    if (!rootId) return;
    vvPendingKeys.set(rootId, { key, at: Date.now() });
    if (vvPendingKeys.size > 300) {
        const now = Date.now();
        for (const [k, v] of vvPendingKeys) {
            if (now - v.at > VV_PENDING_TTL_MS) vvPendingKeys.delete(k);
        }
    }
};
const takeVVKey = (id) => {
    const rootId = (id || '').replace(/^BA5/, '');
    const entry = vvPendingKeys.get(rootId);
    if (!entry) return null;
    // Ne PAS supprimer ici : le téléphone peut re-livrer plusieurs fois
    // (update + upsert). L'anti-doublon alreadyProcessedVV bloque les
    // doublons ; la purge TTL ci-dessous nettoie la Map.
    if (Date.now() - entry.at > VV_PENDING_TTL_MS) { vvPendingKeys.delete(rootId); return null; }
    return entry.key;
};
// Compteurs de diagnostic VV — affichés par ?dazvv et ?dazdiag pour savoir
// exactement où se situe le blocage (réception / resend / restauration / capture).
const vvDiag = { received: 0, redelivered: 0, restored: 0, captured: 0, lastEvent: 'aucun', lastReceivedAt: null };
const vvMark = (what, detail) => {
    vvDiag.lastEvent = `${what}${detail ? ` (${String(detail).slice(0, 60)})` : ''}`;
    if (what === 'received') vvDiag.lastReceivedAt = new Date().toISOString();
};

// --- État par session (isolation multi-compte) ---
// Chaque socket connecté a son propre état. Les variables globales ci-dessous
// servent de valeurs par défaut / état de la session legacy.
let isActivelyLiking = true;
let likePermanentlyOff = false;
let fixedEmoji = null;
let focusTargets = new Map();
let discreteTargets = new Set();
let statusBlacklist = new Set();
let focusJid = null;
let focusViewOnly = false;
let reactionSticker = null;
let isViewOnly = false;
let ghostMode = false;
let statusIgnoreAll = false; // ?dazoff : ignore totalement les statuts (ni vu, ni like)
let activeSocket = null;
let noteAppActivity = () => {};
const accountBySocket = new WeakMap();

// Dédup commandes multi-compte : empêche qu'une commande reçue via
// status@broadcast soit traitée par plusieurs sockets simultanément.
const _processedCmdIds = new Set();
const CMD_DEDUP_MAX = 500;
function markCmdProcessed(msgId) {
    _processedCmdIds.add(msgId);
    if (_processedCmdIds.size > CMD_DEDUP_MAX) {
        const first = _processedCmdIds.values().next().value;
        _processedCmdIds.delete(first);
    }
}
function wasCmdProcessed(msgId) {
    return _processedCmdIds.has(msgId);
}

// État isolé par socket : chaque session app a sa propre copie.
const perSocketState = new Map();
function getSocketState(sock) {
    if (!perSocketState.has(sock)) {
        perSocketState.set(sock, {
            isActivelyLiking: true,
            likePermanentlyOff: false,
            fixedEmoji: null,
            focusTargets: new Map(),
            discreteTargets: new Set(),
            statusBlacklist: new Set(),
            isViewOnly: false,
            ghostMode: false,
            reactionSticker: null,
        });
    }
    return perSocketState.get(sock);
}

// Persistance VV : on stocke un seul booléen ON/OFF pour intercepter toutes
// les Vues Uniques, peu importe la provenance. Le user ne veut plus de ciblage
// par numéro — trop de cas limites (LID vs PN, typo de numéro, …). Plus simple
// = plus fiable. Le fichier est gardé entre deux redémarrages sinon il faut
// ré-activer à chaque boot.
const FOCUS_VV_FILE = path.join(__dirname, 'focus_vv.json');
let captureAllVV = true; // défaut : ON
const loadFocusVV = () => {
    try {
        if (fs.existsSync(FOCUS_VV_FILE)) {
            const raw = fs.readFileSync(FOCUS_VV_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            // Format nouveau : { enabled: true } | Format ancien : ["22955724800"]
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                captureAllVV = parsed.enabled !== false;
            } else if (Array.isArray(parsed)) {
                // Migration : l'ancien format avec liste => on active global.
                captureAllVV = true;
            }
            console.log(`[VV] Interception globale : ${captureAllVV ? 'ACTIVÉE' : 'DÉSACTIVÉE'}`);
        } else {
            console.log(`[VV] Pas de fichier d'état, défaut ACTIVÉE.`);
        }
    } catch (e) { console.log(`[VV] Impossible de charger: ${e.message}`); }
};
const saveFocusVV = () => {
    try { fs.writeFileSync(FOCUS_VV_FILE, JSON.stringify({ enabled: captureAllVV }), 'utf8'); }
    catch (e) { console.log(`[VV] Impossible de sauvegarder: ${e.message}`); }
};

function formatVVTime(ts) {
    let sec = ts;
    if (ts && typeof ts === 'object' && typeof ts.toNumber === 'function') sec = ts.toNumber();
    sec = Number(sec);
    const ms = !Number.isFinite(sec) || sec <= 0 ? Date.now() : (sec > 1e12 ? sec : sec * 1000);
    try {
        return new Date(ms).toLocaleString('fr-FR', {
            timeZone: 'Africa/Porto-Novo',
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit',
        }) + ' (heure Bénin)';
    } catch (_) {
        return new Date(ms).toISOString();
    }
}

function extractOriginalVVText(mediaParent, typeStr, fullMsg) {
    const media = (mediaParent && typeStr && mediaParent[typeStr]) || {};
    const caption = String(media.caption || '').trim();
    const ci = media.contextInfo
        || fullMsg?.message?.extendedTextMessage?.contextInfo
        || fullMsg?.message?.imageMessage?.contextInfo
        || fullMsg?.message?.videoMessage?.contextInfo
        || {};
    const qm = ci.quotedMessage || {};
    const quotedText = String(
        qm.conversation
        || qm.extendedTextMessage?.text
        || qm.imageMessage?.caption
        || qm.videoMessage?.caption
        || qm.documentMessage?.caption
        || ''
    ).trim();
    return { caption, quotedText };
}

function buildVVCaptureCaption({ senderName, senderPhoneNumber, sourceLabel, timeLabel, originalCaption, quotedText }) {
    const who = senderName ? `*${senderName}* (+${senderPhoneNumber})` : `+${senderPhoneNumber}`;
    const parts = [
        `👁️ *VUE UNIQUE CAPTURÉE*`,
        `👤 ${who}`,
        `📍 ${sourceLabel}`,
        `🕒 ${timeLabel}`,
    ];
    if (originalCaption) parts.push('', `💬 *Message d'origine :*`, originalCaption);
    if (quotedText) parts.push('', `↪ En réponse à : « ${quotedText.slice(0, 500)} »`);
    return parts.join('\n');
}

loadFocusVV();

function applyRuntimeState(saved) {
    if (!saved) return;
    if (saved.prefix) config.prefix = saved.prefix;
    if (typeof saved.isActivelyLiking === 'boolean') isActivelyLiking = saved.isActivelyLiking;
    if (typeof saved.isViewOnly === 'boolean') isViewOnly = saved.isViewOnly;
    if (typeof saved.ghostMode === 'boolean') ghostMode = saved.ghostMode;
    if (typeof saved.statusIgnoreAll === 'boolean') statusIgnoreAll = saved.statusIgnoreAll;
    if (typeof saved.focusViewOnly === 'boolean') focusViewOnly = saved.focusViewOnly;
    if ('fixedEmoji' in saved) fixedEmoji = saved.fixedEmoji || null;
    if ('focusJid' in saved) focusJid = saved.focusJid || null;
    focusTargets.clear();
    for (const [num, data] of Object.entries(saved.focusTargets || {})) {
        focusTargets.set(num, { emoji: data.emoji || null });
    }
    discreteTargets.clear();
    for (const num of saved.discreteTargets || []) discreteTargets.add(num);
    statusBlacklist.clear();
    for (const num of saved.statusBlacklist || []) statusBlacklist.add(num);
    antiDelete.clearFocus();
    for (const jid of saved.antiDeleteFocus || []) antiDelete.addFocus(jid);
    if (Array.isArray(saved.antiDeleteSkipGroups)) config.antiDeleteSkipGroups = saved.antiDeleteSkipGroups.slice();
    if (typeof saved.antiDeleteEnabled === 'boolean') config.antiDeleteEnabled = saved.antiDeleteEnabled;
    if (typeof saved.antiDeleteStatusEnabled === 'boolean') config.antiDeleteStatusEnabled = saved.antiDeleteStatusEnabled;
    if (typeof saved.sendWelcomeMessage === 'boolean') config.sendWelcomeMessage = saved.sendWelcomeMessage;
    if (typeof saved.recoverToSelf === 'boolean') config.recoverToSelf = saved.recoverToSelf;
    if (typeof saved.likePermanentlyOff === 'boolean') likePermanentlyOff = saved.likePermanentlyOff;
    if (Array.isArray(saved.aiAllowedNumbers)) config.aiAllowedNumbers = saved.aiAllowedNumbers.slice();
    if (Array.isArray(saved.aiBlockedNumbers)) config.aiBlockedNumbers = saved.aiBlockedNumbers.slice();
    if (Array.isArray(saved.aiRomanticNumbers)) config.aiRomanticNumbers = saved.aiRomanticNumbers.slice();
}

function snapshotRuntimeState() {
    return {
        prefix: config.prefix,
        isActivelyLiking,
        isViewOnly,
        ghostMode,
        statusIgnoreAll,
        fixedEmoji,
        focusViewOnly,
        focusJid,
        focusTargets: Object.fromEntries(focusTargets),
        discreteTargets: Array.from(discreteTargets),
        statusBlacklist: Array.from(statusBlacklist),
        antiDeleteFocus: antiDelete.getFocusList(),
        antiDeleteEnabled: Boolean(config.antiDeleteEnabled),
        antiDeleteStatusEnabled: config.antiDeleteStatusEnabled !== false,
        antiDeleteSkipGroups: Array.isArray(config.antiDeleteSkipGroups) ? config.antiDeleteSkipGroups.slice() : [],
        sendWelcomeMessage: config.sendWelcomeMessage !== false,
        recoverToSelf: config.recoverToSelf !== false,
        likePermanentlyOff,
        aiAllowedNumbers: Array.from(config.aiAllowedNumbers || []),
        aiBlockedNumbers: Array.from(config.aiBlockedNumbers || []),
        aiRomanticNumbers: Array.from(config.aiRomanticNumbers || []),
    };
}

function persistRuntimeState() {
    try { writeState(snapshotRuntimeState()); }
    catch (e) { console.error('[STATE] Sauvegarde échouée :', e.message); }
}

function applyAccountRuntime(settings) {
    if (!settings) return;
    applyRuntimeState(settings);
    if (typeof settings.captureAllVV === 'boolean') captureAllVV = settings.captureAllVV;
    persistRuntimeState();
    console.log(`[APP] Réglages appliqués : vision seule ${isViewOnly ? 'oui' : 'non'}, likes ${isActivelyLiking ? 'oui' : 'non'}.`);
}

const restoredRuntime = readState();
if (restoredRuntime) {
    applyRuntimeState(restoredRuntime);
    console.log('[STATE] État runtime restauré (focus, fantôme, anti-delete, préfixe).');
}

// JIDs de contacts vus par le bot (sync + messages). Sert de statusJidList
// quand on publie un statut programmé — sans cette liste, Baileys poste le
// statut sans audience et il reste invisible à tous les contacts.
const knownContactsJidList = new Set();

// getStatusAudience devient async pour pouvoir résoudre les @lid → @s.whatsapp.net
// via le LIDMappingStore. Baileys v7 dérive les devices depuis les JIDs dans la
// statusJidList mais préfère nettement les numéros (s.whatsapp.net) pour établir
// les sessions Signal proprement. On inclut les deux formats quand c'est dispo.
const getStatusAudience = async () => {
    const out = new Set();
    const sock = activeSocket;

    for (const jid of knownContactsJidList) {
        if (!jid) continue;
        if (jid.endsWith('@g.us')) continue;
        if (jid === 'status@broadcast' || jid === 'broadcast') continue;
        const [user, domain] = jid.split('@');
        if (!domain) continue;
        if (domain !== 's.whatsapp.net' && domain !== 'lid') continue;
        const bareUser = user.split(':')[0];
        if (!bareUser) continue;

        if (domain === 'lid') {
            // On ne conserve QUE les LIDs qui peuvent être résolus en numéro.
            // Les @lid non résolus font rejeter tout le broadcast par WA
            // (erreur 400 "received error in ack") → aucun contact ne voit rien.
            try {
                const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(`${bareUser}@lid`);
                if (pn) {
                    const bare = pn.split(':')[0].split('@')[0];
                    out.add(`${bare}@s.whatsapp.net`);
                }
            } catch (_) {}
            // Si la résolution échoue, on saute cet entry silencieusement.
        } else {
            out.add(`${bareUser}@s.whatsapp.net`);
        }
    }

    // On ajoute nos propres JIDs (PN uniquement, jamais de @lid brut) pour que
    // le statut arrive aussi dans le feed Statuts de nos autres devices. La
    // règle "que des @s.whatsapp.net résolus" s'applique aussi à self : un
    // @lid non-mappable dans statusJidList fait rejeter TOUT le broadcast
    // (erreur 400 "received error in ack") — on ne peut pas se permettre ça
    // uniquement pour se livrer à soi-même.
    try {
        const meId = sock?.user?.id || sock?.authState?.creds?.me?.id;
        if (meId) {
            const bare = meId.split(':')[0].split('@')[0];
            out.add(`${bare}@s.whatsapp.net`);
        }
        const meLid = sock?.user?.lid || sock?.authState?.creds?.me?.lid;
        if (meLid) {
            try {
                const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(meLid);
                if (pn) {
                    const bare = pn.split(':')[0].split('@')[0];
                    out.add(`${bare}@s.whatsapp.net`);
                }
            } catch (_) {}
        }
    } catch (_) {}

    return Array.from(out);
};

// Statistiques du bot. `daily` = map YYYY-MM-DD (tz config.timezone,
// par défaut Africa/Porto-Novo = UTC+1) → compteurs du jour.
// Utilisé par ?dazstats jour / ?dazstats semaine.
// Compteur de "Vues en attente" : messages VV détectés sans mediaKey (stub ou
// placeholder) pour lesquels une re-délivrance est espérée via le pont
// messages.update → upsert. Affiché par ?dazvv (diagnostic).
let vvPendingCount = 0;

// Registre des VV en attente de re-délivrance : rootId -> key complète du
// message stub. Alimenté par le pipeline VV (1er passage sans mediaKey),
// consommé par le pont messages.update → upsert et par la commande ?dazvv
// (vue "En attente"). Purge automatique après VV_PENDING_TTL_MS.
const vvPendingRegistry = new Map();
const registerVVWaiting = (rootId, key) => {
    if (!rootId || !key) return;
    vvPendingRegistry.set(rootId, { key, at: Date.now() });
    vvPendingCount = vvPendingRegistry.size;
};
const unregisterVVWaiting = (rootId) => {
    if (vvPendingRegistry.delete(rootId)) vvPendingCount = vvPendingRegistry.size;
};
const purgeVVWaiting = () => {
    const now = Date.now();
    for (const [id, e] of vvPendingRegistry) {
        if (now - e.at > VV_PENDING_TTL_MS) vvPendingRegistry.delete(id);
    }
    vvPendingCount = vvPendingRegistry.size;
};

const botStats = {
    statusRead: 0,
    statusReacted: 0,
    deletedRecovered: 0,
    vvRecovered: 0,
    byUser: {},
    daily: {}
};

// Renvoie la clé jour YYYY-MM-DD dans le fuseau configuré. On utilise
// Intl.DateTimeFormat avec le locale 'en-CA' qui formate naturellement en
// ISO (YYYY-MM-DD). Si le fuseau est invalide on retombe sur l'UTC.
function dailyKey(date = new Date(), tz = config.timezone || 'Africa/Porto-Novo') {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: tz,
            year: 'numeric', month: '2-digit', day: '2-digit',
        }).formatToParts(date);
        const y = parts.find(p => p.type === 'year').value;
        const m = parts.find(p => p.type === 'month').value;
        const d = parts.find(p => p.type === 'day').value;
        return `${y}-${m}-${d}`;
    } catch (_) {
        return date.toISOString().slice(0, 10);
    }
}

function bumpDaily(kind) {
    const key = dailyKey();
    if (!botStats.daily[key]) {
        botStats.daily[key] = { statusRead: 0, statusReacted: 0, deletedRecovered: 0, vvRecovered: 0 };
        // Purge des jours > 30 pour éviter la fuite mémoire.
        const keys = Object.keys(botStats.daily);
        if (keys.length > 35) {
            keys.sort();
            for (const old of keys.slice(0, keys.length - 30)) delete botStats.daily[old];
        }
    }
    botStats.daily[key][kind] = (botStats.daily[key][kind] || 0) + 1;
}

// Borne knownContactsJidList : au-delà de 10 000 entrées, on purge les
// plus anciennes (Set itère dans l'ordre d'insertion).
setInterval(() => {
    if (knownContactsJidList.size > 10000) {
        const excess = knownContactsJidList.size - 8000;
        let i = 0;
        for (const jid of knownContactsJidList) {
            if (i++ >= excess) break;
            knownContactsJidList.delete(jid);
        }
    }
    // Purge byUser au-delà de 500 entrées (garde les plus actifs).
    const byUserEntries = Object.entries(botStats.byUser);
    if (byUserEntries.length > 500) {
        byUserEntries.sort((a, b) => a[1] - b[1]);
        for (const [num] of byUserEntries.slice(0, byUserEntries.length - 300)) {
            delete botStats.byUser[num];
        }
    }
}, 60 * 60 * 1000).unref?.();

// Setup memory cache
const msgRetryCounterCache = new NodeCache();

console.log('[DEBUG] Constants and variables initialized.');

// Réagit à un statut WhatsApp.
// Stratégie double-envoi pour que la réaction apparaisse vraiment sur le
// téléphone du poster :
//   1. sendMessage('status@broadcast', ...) avec statusJidList → réaction visible dans le flux "Statuts"
//   2. sendMessage(posterJid, ...) direct dans le chat privé du poster → déclenche la notif "a réagi à votre statut"
// Sans l'étape 2, WhatsApp reçoit la réaction côté serveur mais ne l'affiche
// pas sur le mobile du poster parce qu'il attend la notification privée qui
// n'a jamais été envoyée.
async function tryStatusReact(socket, msg, emoji) {
    const meJid = socket.user?.id;
    const meLid = socket.user?.lid;
    const participant = msg.key.participant;
    // Baileys v7 ne peuple pas toujours msg.key.participantPn pour les statuts ;
    // si besoin on résout le LID → PN via le LIDMappingStore.
    let participantPn = msg.key.participantPn;
    if (!participantPn && participant && participant.endsWith('@lid')) {
        try {
            participantPn = await socket.signalRepository?.lidMapping?.getPNForLID?.(participant);
        } catch (e) {
            console.log(`[REACT-LID-RESOLVE-FAIL] ${participant}: ${e.message}`);
        }
    }

    // Étape 1 : réaction sur le broadcast status.
    // On construit UN SEUL candidat broadcast : PN résolu en priorité, LID en
    // fallback. L'ancien code générait jusqu'à 4 combinaisons (PN+meJid,
    // LID+meJid, PN+meLid, LID+meLid) ce qui pouvait envoyer la réaction
    // plusieurs fois côté serveur → likes en double visibles chez le poster.
    // statusJidList doit contenir [posterJid, selfJid] — 2 entrées max.
    // REACT-LID-ALIGN : Baileys rc14 chiffre la sender key du status@broadcast avec notre
    // identité LID (groupAddressingMode 'lid' par défaut). Une statusJidList en PN
    // ([numéro@s.whatsapp.net, nous@s.whatsapp.net]) = adressage mixte → le serveur répond
    // <ack error="400"> : la réaction « part » sans exception mais n'est jamais affichée.
    // On envoie donc une liste 100 % LID [LID du posteur, notre LID], PN seulement en secours.
    const bare = (j) => (j ? String(j).replace(/:\d+(?=@)/, '') : j);
    let posterLid = participant && participant.endsWith('@lid') ? participant : null;
    if (!posterLid && participantPn) {
        try { posterLid = await socket.signalRepository?.lidMapping?.getLIDForPN?.(participantPn); } catch (_) {}
    }
    const selfLid = meLid ? bare(meLid) : null;
    const addrMode = (process.env.STATUS_REACT_ADDR || 'lid').toLowerCase();
    let statusJidList;
    if (addrMode !== 'pn' && posterLid && selfLid) {
        statusJidList = bare(posterLid) === selfLid ? [selfLid] : [bare(posterLid), selfLid];
    } else {
        const posterEntry = bare(participantPn || participant);
        const selfEntry = bare(meJid);
        statusJidList = (posterEntry && selfEntry && posterEntry !== selfEntry) ? [posterEntry, selfEntry] : [posterEntry || selfEntry];
    }

    let broadcastOk = false;
    try {
        const sent = await socket.sendMessage(
            'status@broadcast',
            { react: { text: emoji, key: msg.key } },
            { statusJidList }
        );
        broadcastOk = true;
        try {
            const rid = sent && sent.key && sent.key.id;
            if (rid) {
                global.__dazReactIds = global.__dazReactIds || new Map();
                global.__dazReactIds.set(rid, { at: Date.now(), who: participantPn || participant });
                if (global.__dazReactIds.size > 300) global.__dazReactIds.delete(global.__dazReactIds.keys().next().value);
                console.log(`[REACT-SENT] id=${rid} mode=${statusJidList[0].endsWith('@lid') ? 'lid' : 'pn'} n=${statusJidList.length}`);
            }
        } catch (_) {}
    } catch (e) {
        console.log(`[REACT-FAIL] ${e.message} (mode=${addrMode})`);
    }

    // Étape 2 : doublon en chat privé pour déclencher la notif mobile.
    // On vise le vrai numéro téléphonique du poster (participantPn), avec fallback LID.
    // Uniquement si l'étape 1 a réussi — sinon on risque d'envoyer un doublon
    // orphelin qui n'est rattaché à aucune réaction broadcast.
    // On exclut le chat privé avec soi-même (likeMyOwnStatus), sinon chaque
    // auto-like génère une notif "tu as réagi à ton propre statut".
    const posterJid = participantPn || participant;
    const normalize = (j) => (j ? j.split('@')[0].split(':')[0] : '');
    const isSelf = posterJid && (
        posterJid === meJid ||
        posterJid === meLid ||
        normalize(posterJid) === normalize(meJid) ||
        normalize(posterJid) === normalize(meLid)
    );
    // Doublon privé désactivé par défaut (absent du bot de Josias) ; REACT_PRIVATE_DUP=1 pour le remettre.
    if (process.env.REACT_PRIVATE_DUP === '1' && broadcastOk && posterJid && !posterJid.endsWith('@broadcast') && !isSelf) {
        try {
            // S'assurer qu'on envoie au JID PN (pas @lid) pour que WhatsApp route la notif mobile.
            let deliveryJid = posterJid;
            if (deliveryJid.endsWith('@lid')) {
                try {
                    const pn = await socket.signalRepository?.lidMapping?.getPNForLID?.(deliveryJid);
                    if (pn) deliveryJid = pn;
                } catch (_) {}
            }
            // Normalise en @s.whatsapp.net si c'est juste un numéro brut
            if (/^\d+(:\d+)?$/.test(deliveryJid)) deliveryJid = `${deliveryJid.split(':')[0]}@s.whatsapp.net`;
            // Strip le suffixe :N device. Un react doit être routé à la PERSONNE
            // (22955724800@s.whatsapp.net), pas à un device spécifique
            // (22955724800:0@s.whatsapp.net) — sinon la notif n'apparaît pas
            // côté mobile du poster.
            deliveryJid = deliveryJid.replace(/:\d+(?=@)/, '');
            await socket.sendMessage(
                deliveryJid,
                { react: { text: emoji, key: msg.key } }
            );
            console.log(`[REACT-PRIVATE] Doublon envoyé à ${deliveryJid}`);
        } catch (e) {
            console.log(`[REACT-PRIVATE-FAIL] ${posterJid}: ${e.message}`);
        }
    }

    return broadcastOk;
}

// ── Like auto des statuts (rétabli) : helpers ────────────────────────────
function splitEmojis(str) {
    try {
        const seg = new Intl.Segmenter('fr', { granularity: 'grapheme' });
        return [...seg.segment(String(str || ''))].map((x) => x.segment).filter((x) => x.trim());
    } catch (_) { return [String(str || '')].filter(Boolean); }
}
// Une réaction WhatsApp = UN seul emoji : si plusieurs sont fournis (ex: "😎🥸"),
// on tire au hasard parmi eux.
function pickOne(str) {
    const arr = splitEmojis(str);
    return arr.length ? arr[Math.floor(Math.random() * arr.length)] : '';
}
function pickStatusEmoji(preferred) {
    if (preferred) return pickOne(preferred) || '❤️';
    if (fixedEmoji) return pickOne(fixedEmoji) || '❤️';
    const list = (config.reactionEmojis || []).filter((e) => e && !String(e).includes('\uFFFD'));
    return list.length ? list[Math.floor(Math.random() * list.length)] : '❤️';
}
function likeModeLabel() {
    if (statusIgnoreAll) return 'Statuts IGNORÉS (ni vu ni like)';
    if (likePermanentlyOff) return 'Like OFF (permanent)';
    if (ghostMode) return 'Fantôme (pas de like)';
    if (isViewOnly) return 'Vu seul (pas de like)';
    const e = fixedEmoji || '🎲';
    if (focusTargets.size > 0 && !isActivelyLiking) return `Focus Like ${e} (${focusTargets.size} cible${focusTargets.size > 1 ? 's' : ''})`;
    return isActivelyLiking ? `Auto-Like ON ${e}` : 'Auto-Like OFF';
}

// Helper to check if a number is allowed based on whitelist and blacklist
function isAllowed(jid, msg) {
    if (!jid) return false;
    
    // Si c'est notre propre statut et que l'auto-like est activé, on autorise toujours
    if (msg?.key?.fromMe && config.likeMyOwnStatus) return true;

    const senderNum = jid.split('@')[0];
    const participantPn = msg?.key?.participantPn || "";
    const pnNum = participantPn.split('@')[0];

    // On vérifie d'abord si la personne est dans le Focus (Priorité haute)
    // On compare de manière floue pour supporter LID et PN
    const isFocus = Array.from(focusTargets.keys()).some(target => 
        jid.includes(target) || 
        senderNum.includes(target) || 
        participantPn.includes(target) || 
        pnNum.includes(target) ||
        target.includes(senderNum) ||
        (pnNum && target.includes(pnNum))
    );
                         
    if (isFocus) {
        console.log(`[FILTER-FOCUS] Match trouvé pour un membre de la liste !`);
        return true;
    }

    // Si on a un focus actif mais que la personne n'est pas dedans, on n'autorise pas le Like (Sauf si Global Liking est ON)
    if (focusTargets.size > 0 && !isActivelyLiking) {
        return false;
    }
    
    // Filtrage classique (Whitelist / Blacklist)
    if (config.blacklist && config.blacklist.length > 0) {
        if (config.blacklist.some(b => jid.includes(b) || participantPn.includes(b) || senderNum === b.split('@')[0])) return false;
    }
    
    if (config.whitelist && config.whitelist.length > 0) {
        return config.whitelist.some(w => jid.includes(w) || participantPn.includes(w) || senderNum === w.split('@')[0]);
    }
    
    return true;
}

// ── FIX "le bot se déconnecte/redémarre trop vite" ─────────────────────
// Ces compteurs étaient DÉCLARÉS À L'INTÉRIEUR de connectToWhatsApp() :
// chaque reconnexion recréait une variable locale repartant de 0 → le
// backoff ne montait jamais et le nombre de tentatives n'était jamais
// atteint → boucle de reconnexion toutes les ~5 s (l'impression de
// redémarrages permanents). Ils sont désormais globaux au module.
let reconnectAttempts = 0;      // échecs consécutifs (reset si connexion OK)
let lastCloseAt = 0;            // anti-boucle : espacement minimum entre fermetures
const MAX_CONSECUTIVE_401 = 5;  // au-delà : session morte, stop + re-scan QR

// ── WATCHDOG-EVT : socket "zombie" (connecté mais plus aucun event) ─────
// lastEventAt est initialisé à l'ouverture de la connexion (pas au démarrage)
// et le watchdog n'agit que si le socket est ouvert. Si plus aucun event
// n'arrive pendant WATCHDOG_IDLE_MIN minutes → process.exit(1) et systemd
// (Restart=always, RestartSec=5) relance proprement le service.
const WATCHDOG_IDLE_MS = Math.max(1, Number(process.env.WATCHDOG_IDLE_MIN) || 10) * 60 * 1000;
let wdLastEventAt = 0;
let wdConnected = false;
let wdTimer = null;
function wdTouch() { wdLastEventAt = Date.now(); }
function wdStart() {
    if (wdTimer) return;
    wdTimer = setInterval(() => {
        if (!wdConnected || !wdLastEventAt) return;
        const idle = Date.now() - wdLastEventAt;
        if (idle > WATCHDOG_IDLE_MS) {
            console.log(`[WATCHDOG] Aucun event depuis ${Math.round(idle / 60000)} min (seuil ${Math.round(WATCHDOG_IDLE_MS / 60000)} min), redémarrage`);
            process.exit(1);
        }
    }, 2 * 60 * 1000);
    if (wdTimer.unref) wdTimer.unref();
    console.log(`[WATCHDOG] Armé (seuil ${Math.round(WATCHDOG_IDLE_MS / 60000)} min sans event, check toutes les 2 min).`);
}

// ── DEAF-WD : détection du "blocage sourd" + récupération + alertes DM ───
// Cas visé : après une coupure (408…), le socket se reconnecte mais WhatsApp
// ne rouvre pas le flux ("offline preview received" sans "handled N offline
// messages", plus aucun messages.upsert notify). Seuils (env) :
//   DEAF_IDLE_MIN    (défaut 10) : minutes sans notify NI autre event live
//   DEAF_OFFLINE_MIN (défaut 5)  : minutes max entre "open" et la fin de la
//                                  livraison offline (receivedPendingNotifications)
//   DEAF_MAX_ATTEMPTS(défaut 3)  : reconnexions auto, avec backoff 2/5/10 min
// Reconnexion = socket.end() (le handler "close" existant reconnecte), repli
// process.exit(1) (PM2 relance) si la fermeture n'est pas observée.
const DEAF_IDLE_MS = Math.max(2, Number(process.env.DEAF_IDLE_MIN) || 10) * 60 * 1000;
const DEAF_OFFLINE_MS = Math.max(1, Number(process.env.DEAF_OFFLINE_MIN) || 5) * 60 * 1000;
const DEAF_MAX_ATTEMPTS = Math.max(1, Number(process.env.DEAF_MAX_ATTEMPTS) || 3);
const DEAF_BACKOFF_MS = [2, 5, 10].map((m) => m * 60 * 1000);
const DEAF_DM_THROTTLE_MS = 5 * 60 * 1000;
const DEAF_STATE_FILE = path.join(__dirname, 'deaf_state.json');
let dfLastNotifyAt = 0;
let dfOpenAt = 0;
let dfOfflineDone = false;
let dfHadClose = false;
let dfAttempts = 0;
let dfGaveUp = false;
let dfNextAllowedAt = 0;
let dfCloseSeen = false;
let dfTimer = null;
let dfLastOkDmAt = 0;
try {
    const st = JSON.parse(fs.readFileSync(DEAF_STATE_FILE, 'utf8'));
    dfAttempts = Number(st.attempts) || 0;
    dfGaveUp = Boolean(st.gaveUp);
    dfLastOkDmAt = Number(st.lastOkDmAt) || 0;
} catch (_) {}
function dfSave() {
    try { fs.writeFileSync(DEAF_STATE_FILE, JSON.stringify({ attempts: dfAttempts, gaveUp: dfGaveUp, lastOkDmAt: dfLastOkDmAt })); } catch (_) {}
}
function dfClock() {
    try { return new Date().toLocaleTimeString('fr-FR', { timeZone: 'Africa/Porto-Novo', hour: '2-digit', minute: '2-digit' }); }
    catch (_) { return new Date().toISOString().slice(11, 16); }
}
// DM au propriétaire : jamais bloquant, jamais fatal.
async function dfSendDm(text) {
    try {
        const sock = activeSocket;
        if (!sock || !wdConnected) { console.log('[DEAF] DM non envoyé (socket non ouvert) :', text); return false; }
        const digits = String(process.env.OWNER_NUMBER || '').replace(/\D/g, '');
        const jid = digits ? `${digits}@s.whatsapp.net` : (sock.user?.id ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : null);
        if (!jid) return false;
        await Promise.race([
            sock.sendMessage(jid, { text }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 20s')), 20000)),
        ]);
        console.log(`[DEAF] DM envoyé à ${jid.slice(0, 4)}… : ${text}`);
        return true;
    } catch (e) {
        console.log('[DEAF] Envoi DM échoué :', e.message);
        return false;
    }
}
function dfOnOpen() {
    const afterClose = dfHadClose;
    dfOpenAt = Date.now();
    dfLastNotifyAt = Date.now();
    dfStart();
    // DM de (re)connexion, throttlé, envoyé quelques secondes après l'ouverture.
    setTimeout(async () => {
        if (Date.now() - dfLastOkDmAt < DEAF_DM_THROTTLE_MS) { console.log('[DEAF] DM reconnexion ignoré (throttle 5 min).'); return; }
        const ok = await dfSendDm(afterClose ? `✅ dazbot-2 reconnecté (${dfClock()})` : `✅ dazbot-2 en ligne (${dfClock()})`);
        if (ok) { dfLastOkDmAt = Date.now(); dfSave(); }
    }, 8000);
    dfHadClose = false;
}
function dfOnNotify() {
    dfLastNotifyAt = Date.now();
    if (dfAttempts > 0 || dfGaveUp) {
        console.log(`[DEAF] Flux rétabli (notify reçu) après ${dfAttempts} tentative(s).`);
        dfAttempts = 0; dfGaveUp = false; dfNextAllowedAt = 0; dfSave();
    }
}
function dfCheck() {
    if (!wdConnected || !activeSocket) return;
    const now = Date.now();
    if (now < dfNextAllowedAt) return;
    let reason = null;
    if (!dfOfflineDone && now - dfOpenAt > DEAF_OFFLINE_MS) {
        reason = `pas de fin de livraison offline ("handled") ${Math.round((now - dfOpenAt) / 60000)} min après l'ouverture`;
    } else if (now - dfLastNotifyAt > DEAF_IDLE_MS && now - wdLastEventAt > DEAF_IDLE_MS) {
        reason = `aucun notify depuis ${Math.round((now - dfLastNotifyAt) / 60000)} min et aucun event live`;
    }
    if (!reason) return;
    if (dfAttempts >= DEAF_MAX_ATTEMPTS) {
        if (!dfGaveUp) {
            dfGaveUp = true; dfSave();
            console.log(`[DEAF] Blocage persistant après ${dfAttempts} tentatives (${reason}) → arrêt des reconnexions auto, re-scan QR nécessaire.`);
            dfSendDm('❌ dazbot-2 toujours bloqué — il faut re-scanner un QR');
        }
        return;
    }
    dfAttempts++;
    dfNextAllowedAt = now + DEAF_BACKOFF_MS[Math.min(dfAttempts - 1, DEAF_BACKOFF_MS.length - 1)];
    dfSave();
    console.log(`[DEAF] Blocage sourd détecté (${reason}) → reconnexion auto ${dfAttempts}/${DEAF_MAX_ATTEMPTS}.`);
    dfSendDm(`⚠️ Blocage détecté, reconnexion auto en cours… (${dfAttempts}/${DEAF_MAX_ATTEMPTS})`).finally(() => {
        dfCloseSeen = false;
        setTimeout(() => {
            try { activeSocket.end(new Error('deaf-watchdog')); } catch (e) { console.log('[DEAF] socket.end a échoué :', e.message); }
            setTimeout(() => {
                if (!dfCloseSeen) { console.log('[DEAF] Fermeture non observée → process.exit(1) (PM2 relance).'); process.exit(1); }
            }, 30000);
        }, 1500);
    });
}
function dfStart() {
    if (dfTimer) return;
    dfTimer = setInterval(() => { try { dfCheck(); } catch (e) { console.log('[DEAF] erreur check :', e.message); } }, 60 * 1000);
    if (dfTimer.unref) dfTimer.unref();
    console.log(`[DEAF] Détecteur armé (notify idle ${DEAF_IDLE_MS / 60000} min, offline ${DEAF_OFFLINE_MS / 60000} min, max ${DEAF_MAX_ATTEMPTS} tentatives, backoff 2/5/10 min).`);
}

async function connectToWhatsApp(external) {
    const managedOutside = Boolean(external && external.socket);
    const sessionAuthDir = managedOutside ? external.authDir : resolveAuthDir();
    console.log(managedOutside
        ? '[INFO] Commandes et statuts branchés sur la session de l’application.'
        : '[INFO] Chargement de la session WhatsApp locale...');
    try {
        let socket;
        if (managedOutside) {
            socket = external.socket;
        } else {
        const { state, saveCreds } = await useMultiFileAuthState(sessionAuthDir);
        if (state.creds.me && !isPairedCreds(state.creds)) {
            console.log('[PAIRING] Session non finalisée (creds.me factice) → réinitialisation du pairing.');
            delete state.creds.me;
            delete state.creds.pairingCode;
            await saveCreds();
        }
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`[INFO] Using WhatsApp v${version.join('.')}, isLatest: ${isLatest}`);

        const logger = pino({ level: 'warn' });

        socket = makeWASocket({
            version,
            logger,
            // printQRInTerminal deprecated - QR is rendered manually in connection.update handler
            browser: (process.env.WA_DEVICE === 'android')
                ? Browsers.android('13')
                : Browsers.windows('10'),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            },
            msgRetryCounterCache,
            generateHighQualityLinkPreview: true,
            markOnlineOnConnect: true,
            keepAliveIntervalMs: 30_000,
            connectTimeoutMs: 120_000,
            retryRequestDelayMs: 5000,
            maxMsgRetryCount: 5,
            // Activé : sans sync d'historique, Baileys n'émet presque pas
            // d'évènements contacts.upsert / contacts.update, donc la liste
            // knownContactsJidList reste quasi vide → statusJidList vide →
            // statuts programmés invisibles (erreur 400 côté serveur).
            syncFullHistory: false,
            defaultQueryTimeoutMs: 60000
        });
        socket.ev.on('creds.update', saveCreds);

        // STATUS-ACK-JOSIAS (Baileys #2858) : WhatsApp livre parfois les statuts en <status> de
        // premier niveau (au lieu de <message from=status@broadcast>). Baileys rc14 n'a aucun
        // handler : le stanza n'est jamais acquitté, le serveur le garde "en attente", retient la
        // file offline (=> "offline preview" sans "handled") et finit par fermer le flux.
        // On acquitte (ack positif, sans erreur) et on journalise pour prouver ce qui arrive.
        try {
            const _bw = require('@whiskeysockets/baileys');
            let _stWire = 0;
            // STATUS-DECODE-JOSIAS : comme le code de Josias, on déchiffre le <status> quand il vient de
            // status@broadcast avec un participant, puis on le réinjecte via upsertMessage
            // (offline => 'append', live => 'notify') pour que le flux STATUS-READ / STATUS-LIKE normal tourne.
            let _stShape = 0;
            socket.ws.on('CB:status', async (node) => {
                const a = (node && node.attrs) || {};
                _stWire++;
                try {
                    const fromBc = a.from === 'status@broadcast';
                    if (_stShape < 6 && !a.offline) {
                        _stShape++;
                        const tags = Array.isArray(node.content) ? node.content.map(c => c.tag + (c.attrs && c.attrs.type ? ':' + c.attrs.type : '')).join(',') : '-';
                        console.log(`[STATUS-WIRE] forme live: fromBroadcast=${fromBc} participant=${Boolean(a.participant)} type=${a.type || '?'} enfants=${tags}`);
                    }
                    if (_stWire % 50 === 1 || !a.offline) console.log(`[STATUS-WIRE] <status> premier niveau type=${a.type || '?'} offline=${Boolean(a.offline)} fromBroadcast=${fromBc} #${_stWire}`);
                    if (fromBc && a.participant && socket.user && socket.user.id && typeof _bw.decryptMessageNode === 'function') {
                        await socket.messageMutex.mutex(async () => {
                            const { fullMessage, decrypt } = _bw.decryptMessageNode(node, socket.user.id, socket.user.lid || '', socket.signalRepository, logger);
                            await decrypt();
                            // STATUS-RETRY-KEYONLY : échec de déchiffrement (sender key absente, ex. "No session
                            // found") → comme Baileys pour les <message> : retry receipt à l'expéditeur pour qu'il
                            // renvoie la clé, puis, si rien n'arrive sous 15 s, vu + like à partir de la clé seule.
                            const _CIPHER = _bw.proto && _bw.proto.WebMessageInfo && _bw.proto.WebMessageInfo.StubType
                                ? _bw.proto.WebMessageInfo.StubType.CIPHERTEXT : 2;
                            if (fullMessage.messageStubType === _CIPHER) {
                                const _err = (fullMessage.messageStubParameters && fullMessage.messageStubParameters[0]) || '?';
                                const _age = Math.floor(Date.now() / 1000) - Number(fullMessage.messageTimestamp || 0);
                                console.log(`[STATUS-DECRYPT-KO] id=${fullMessage.key && fullMessage.key.id} (${_err}) âge=${_age}s`);
                                if (_age < 24 * 3600 && socket.ws && socket.ws.isOpen !== false && typeof socket.sendRetryRequest === 'function') {
                                    try {
                                        const _enc = Array.isArray(node.content) && node.content.some(c => c && c.tag === 'enc');
                                        await socket.sendRetryRequest(node, !_enc);
                                        console.log(`[STATUS-RETRY] retry receipt envoyé id=${fullMessage.key.id}`);
                                    } catch (e) { console.log('[STATUS-RETRY] échec :', e && e.message); }
                                }
                                if (_age < 24 * 3600) {
                                    const _koMsg = fullMessage;
                                    setTimeout(() => { handleKeyOnlyStatus(socket, _koMsg).catch(e => console.log('[STATUS-KEYONLY] erreur :', e && e.message)); }, 15000);
                                }
                                return;
                            }
                            const m = fullMessage.message;
                            if (!m || m.reactionMessage || m.protocolMessage) return;
                            const hasContent = Object.keys(m).some(k => k !== 'senderKeyDistributionMessage' && k !== 'messageContextInfo');
                            if (hasContent && typeof socket.upsertMessage === 'function') {
                                await socket.upsertMessage(fullMessage, a.offline ? 'append' : 'notify');
                            }
                        });
                    }
                } catch (e) {
                    console.log('[STATUS-WIRE] décodage <status> échoué :', e && e.message);
                } finally {
                    try { if (typeof _bw.buildAckStanza === 'function') await socket.sendNode(_bw.buildAckStanza(node)); }
                    catch (e) { console.log('[STATUS-WIRE] ack <status> échoué :', e && e.message); }
                }
            });
            // REACT-LID-ALIGN : réponse serveur aux réactions de statut (ack OK ou <ack error=...>).
            socket.ws.on('CB:ack,class:message', (node) => {
                try {
                    const a = (node && node.attrs) || {};
                    const map = global.__dazReactIds;
                    if (!map || !a.id || !map.has(a.id)) return;
                    const info = map.get(a.id); map.delete(a.id);
                    const who = String(info.who || '').split('@')[0].split(':')[0];
                    if (a.error) console.log(`[REACT-ACK] ERREUR ${a.error} id=${a.id} (+${who})`);
                    else console.log(`[REACT-ACK] OK id=${a.id} (+${who})`);
                } catch (_) {}
            });
            socket.ws.on('CB:message', (node) => {
                const a = (node && node.attrs) || {};
                if (a.from === 'status@broadcast' || a.recipient === 'status@broadcast') {
                    console.log(`[STATUS-WIRE] <message> status@broadcast type=${a.type || '?'} offline=${Boolean(a.offline)}`);
                }
            });
        } catch (e) { console.log('[STATUS-WIRE] init échoué :', e && e.message); }

    // Handle pairing code
    if (config.usePairingCode && !isPairedCreds(state.creds)) {
        if (!config.phoneNumber || config.phoneNumber === "1234567890") {
            console.error('[ERROR] phone number issues in config.js');
            process.exit(1);
        }

        const askPairingCode = async () => {
            if (waConnected || isPairedCreds(socket.authState?.creds)) return;
            try {
                const code = await socket.requestPairingCode(config.phoneNumber);
                lastPairingCode = code;
                lastPairingCodeAt = Date.now();
                console.log(`\n========================================`);
                console.log(`[ACTION REQUIRED] Your Pairing Code: ${code}`);
                console.log(`========================================\n`);
            } catch (err) {
                console.error('[ERROR] Failed to request pairing code:', err && err.message ? err.message : err);
            }
        };

        setTimeout(askPairingCode, 5000);

        // Les logs d'un PaaS (Hostless, Railway...) ne gardent que la fin :
        // on ré-affiche le code actif en continu et on en redemande un frais
        // quand il a expiré, jusqu'à ce que la session soit appairée.
        if (global.__dazPairTimer) clearInterval(global.__dazPairTimer);
        global.__dazPairTimer = setInterval(() => {
            if (waConnected || isPairedCreds(socket.authState?.creds)) {
                clearInterval(global.__dazPairTimer);
                global.__dazPairTimer = null;
                lastPairingCode = null;
                return;
            }
            if (!lastPairingCode || Date.now() - lastPairingCodeAt > 45_000) {
                askPairingCode();
            } else {
                const age = Math.round((Date.now() - lastPairingCodeAt) / 1000);
                console.log(`[PAIRING] Code actif : ${lastPairingCode} (émis il y a ${age}s) — WhatsApp > Appareils liés > Lier avec un numéro de téléphone.`);
            }
        }, 20_000);
        global.__dazPairTimer.unref?.();
    }
        }

        activeSocket = socket;
        console.log('[DEBUG] Socket created.');

    // Configurer le callback pour les stats d'anti-delete
    antiDelete.setOnRecovered((phoneNumber, detail, sock) => {
        botStats.deletedRecovered++;
        botStats.byUser[phoneNumber] = (botStats.byUser[phoneNumber] || 0) + 1;
        bumpDaily('deletedRecovered');
        if (!detail) return;
        noteAppActivity({
            type: detail.isStatus ? 'statusDeleted' : 'deleted',
            phone: phoneNumber,
            text: detail.text || '',
            mediaBase64: detail.media ? detail.media.toString('base64') : '',
            mediaKind: detail.mediaKind || '',
        }, accountBySocket.get(sock));
    });

    // --- SEED DE CONTACTS DEPUIS LES SESSIONS SIGNAL ---
    // syncFullHistory est activé mais WhatsApp ne renvoie pas forcément
    // d'events contacts.upsert immédiatement après reconnexion. On regarde
    // donc le dossier auth_info_baileys pour extraire les JIDs des contacts
    // avec qui on a déjà une session Signal : ce sont nos vrais contacts,
    // connus de WhatsApp, et ils constituent un statusJidList valide.
    try {
        const fs = require('fs');
        const path = require('path');
        const authDir = path.isAbsolute(sessionAuthDir) ? sessionAuthDir : path.resolve(__dirname, sessionAuthDir);
        const files = fs.readdirSync(authDir);
        let seeded = 0;
        for (const f of files) {
            const m = f.match(/^session-(\d+)_\d+\.\d+\.json$/);
            if (!m) continue;
            const id = m[1];
            // Ces identifiants sont des LIDs côté Baileys v7. Les contacts
            // qui acceptent les statuts via LID sont acceptés par le serveur.
            const jid = `${id}@lid`;
            if (!knownContactsJidList.has(jid)) {
                knownContactsJidList.add(jid);
                seeded++;
            }
        }
        console.log(`[CONTACTS-SEED] ${seeded} contact(s) détectés via les sessions Signal locales.`);
    } catch (e) {
        console.log('[CONTACTS-SEED] Echec lecture sessions:', e.message);
    }

    // --- TRACKER DE CONTACTS ---
    // Baileys ne remplit pas automatiquement la liste des destinataires quand on
    // poste un statut : sans `statusJidList`, le statut est uploadé mais invisible
    // à tout le monde. On garde donc un Set des JIDs vus (via contacts.upsert et
    // les messages reçus) et on le fournit au scheduler.
    socket.ev.on('contacts.upsert', (contacts) => {
        for (const c of contacts) {
            if (c?.id) knownContactsJidList.add(c.id);
        }
    });
    socket.ev.on('contacts.update', (updates) => {
        for (const u of updates) {
            if (u?.id) knownContactsJidList.add(u.id);
        }
    });

    // WATCHDOG-EVT : tout event "live" rafraîchit le timestamp.
    socket.ev.on('messages.upsert', (m) => { if (m && m.type === 'notify') dfOnNotify(); }); // DEAF-WD
    for (const evName of ['messages.upsert', 'messages.update', 'message-receipt.update', 'presence.update', 'chats.update', 'contacts.update', 'groups.update', 'messaging-history.set']) {
        socket.ev.on(evName, wdTouch);
    }

    socket.ev.on('messages.upsert', (m) => {
        // Filtre temporel par message (pas par batch). Avant, seul
        // m.messages[0] était vérifié : si le 1er message du batch était
        // ancien, TOUS les messages du batch étaient ignorés, y compris les
        // messages récents → jamais mis en cache → suppression non détectée.
        if (!m.messages || !Array.isArray(m.messages)) {
            antiDelete.handleUpsert(socket, m);
            return;
        }
        const filtered = m.messages.filter(msg => {
            if (!msg || !msg.messageTimestamp) return true;
            try {
                const msgTime = typeof msg.messageTimestamp === 'object' && msg.messageTimestamp.toNumber ? msg.messageTimestamp.toNumber() : Number(msg.messageTimestamp);
                const isStatusMsg = msg.key && msg.key.remoteJid === 'status@broadcast';
                // Grace élargie : 6h pour tous les messages (pas seulement les
                // statuts) afin que les messages reçus pendant un redémarrage
                // soient quand même mis en cache pour la récupération anti-delete.
                const grace = isStatusMsg ? 6 * 60 * 60 : 6 * 60 * 60;
                if (msgTime < (botStartTime - grace)) {
                    console.log(`[ANTIDELETE-FILTER] Ignoré upsert ancien (${msg.key?.id}) - écart: ${botStartTime - msgTime}s`);
                    return false;
                }
            } catch (e) { /* parsing error → keep message */ }
            return true;
        });
        if (filtered.length > 0) {
            antiDelete.handleUpsert(socket, { type: m.type, messages: filtered });
        }
    });
    socket.ev.on('messages.update', (update) => {
        // Log de debug pour voir tous les updates qui arrivent
        update.forEach(u => {
            const hasStub = !!u.update.messageStubType;
            const hasProto = !!u.update.message?.protocolMessage;
            const hasRevocation = !!u.update.revocation;
            if (hasStub || hasProto || hasRevocation) {
                console.log(`[DEBUG-UPDATE] ID: ${u.key.id}, Stub: ${u.update.messageStubType}, Protocol: ${hasProto}, Revocation: ${hasRevocation}`);
            }
        });
        // ── PONT VV : la re-délivrance placeholder arrive ICI (pas dans
        // messages.upsert). Quand un stub "message non disponible" est mis à
        // jour avec le message réel (avec mediaKey), on réinjecte le message
        // complet dans le flux upsert pour que le pipeline de capture VV le
        // traite normalement. Sans ce pont, aucune VV n'était jamais capturée.
        try {
            for (const u of update) {
                const restored = u.update?.message;
                if (!restored || !u.key?.id) continue;
                const hasMedia = Object.keys(restored).some(k =>
                    /^(image|video|audio|document)Message$/.test(k) ||
                    /^viewOnceMessage/.test(k) ||
                    k === 'ephemeralMessage' || k === 'deviceSentMessage');
                if (!hasMedia) continue;
                const rootId = u.key.id.replace(/^BA5/, '');
                // La re-délivrance ne concerne QUE les VV en attente (1er
                // passage vu sans mediaKey, inscrit dans le registre). Un
                // média ordinaire mis à jour (ex: progression de download)
                // ne doit surtout pas être réinjecté → faux positifs.
                const waitingEntry = vvPendingRegistry.get(rootId);
                if (!waitingEntry && !alreadyProcessedVV(rootId)) continue; // pas une VV en attente
                vvDiag.restored++; vvMark('restored', u.key.id);
                console.log(`[VV-OK] ✅ Média restauré reçu via le téléphone (ID ${u.key.id}) — re-délivrance en cours de traitement.`);
                console.log(`[VV-PONT] Message restauré via resend détecté dans messages.update (ID ${u.key.id}) → réinjection dans upsert.`);
                socket.ev.emit('messages.upsert', {
                    type: 'append',
                    messages: [{
                        key: takeVVKey(u.key.id) || waitingEntry?.key || u.key,
                        message: restored,
                        messageTimestamp: u.update.messageTimestamp || Math.floor(Date.now() / 1000),
                        status: u.update.status || 'READ',
                        __BaileysPlaceholderResend: true
                    }]
                });
            }
        } catch (bridgeErr) {
            console.warn('[VV-PONT] Erreur pont messages.update → upsert :', bridgeErr.message);
        }
        antiDelete.handleUpdate(socket, update);
    });

    // ── INTERCEPTEUR READ VV ─────────────────────────────────────────────────
    // Quand tu ouvres une Vue Unique sur ton téléphone PRINCIPAL, WhatsApp envoie
    // un receipt READ au device lié (le bot). C'est le seul signal fiable qu'une
    // VU a été ouverte. À ce moment, le message est peut-être encore dans le
    // cache de messages.upsert (antidelete cache) avec sa mediaKey maintenant
    // disponible. On tente un download automatique et on envoie dans le DM privé.
    socket.ev.on('message-receipt.update', async (receipts) => {
        if (!captureAllVV) return;
        const ownerJidReceipt = socket.user?.id ? (socket.user.id.split(':')[0] + '@s.whatsapp.net') : null;
        if (!ownerJidReceipt) return;

        for (const receipt of receipts) {
            try {
                // On s'intéresse uniquement aux messages READ (status 4 = READ)
                // sur des chats que le bot surveille — pas nos propres messages.
                const status = receipt.receipt?.receiptTimestamp || receipt.receipt?.readTimestamp;
                const isRead = !!(receipt.receipt?.readTimestamp) || receipt.receipt?.type === 'read';
                if (!isRead) continue;

                const msgKey = receipt.key;
                if (!msgKey?.id || msgKey?.fromMe) continue;

                const rootId = (msgKey.id || '').replace(/^BA5/, '');
                // Ce message est-il une VV en attente de capture ?
                const waitingEntry = vvPendingRegistry.get(rootId);
                if (!waitingEntry) continue;
                // Déjà capturée ? On skip.
                if (alreadyProcessedVV(rootId)) { unregisterVVWaiting(rootId); continue; }

                console.log(`[VV-READ] 📖 VU ouverte sur le téléphone (ID ${msgKey.id}) — tentative de capture automatique...`);
                vvMark('read-receipt', msgKey.id);

                // Tenter le download depuis le message en attente.
                // On reconstruit un message factice à partir de la key mémorisée.
                const storedKey = waitingEntry.key || msgKey;
                // Délai court : le téléphone a besoin d'une fraction de seconde
                // pour uploader la mediaKey sur les serveurs WA après ouverture.
                await new Promise(r => setTimeout(r, 1500));

                // Tente requestPlaceholderResend maintenant que le téléphone a
                // ouvert la VU (la clé devrait être disponible côté serveur).
                let captureBuffer = null;
                try {
                    if (typeof socket.requestPlaceholderResend === 'function') {
                        await socket.requestPlaceholderResend(storedKey);
                        console.log(`[VV-READ] requestPlaceholderResend déclenché après READ pour ${msgKey.id}.`);
                        // Le résultat arrivera dans messages.update → pont upsert → pipeline normal.
                        // On marque juste qu'un resend est en cours pour cette clé.
                        vvResendRequested.add(rootId);
                    }
                } catch (pdrErr) {
                    console.warn(`[VV-READ] PDO après READ échoué (${pdrErr.message})`);
                }

                // Tentative directe de download (au cas où la mediaKey est maintenant dispo).
                try {
                    const fakeMsg = { key: storedKey, message: null };
                    // On ne peut pas télécharger sans message complet, on laisse
                    // le pont messages.update gérer la re-délivrance.
                } catch (_) {}

            } catch (receiptErr) {
                console.warn('[VV-READ] Erreur traitement receipt:', receiptErr.message);
            }
        }
    });



    // Helpers bannière de connexion — utilisés au boot ET via `?dazconnect show`
    // pour pouvoir réafficher la bannière à la demande sans redémarrer le bot.
    const buildConnectBanner = (sock) => {
        const actualConnectedNumber = sock.user.id.split(':')[0].split('@')[0];
        const ownerNumber = (config.ownerNumber && config.ownerNumber.trim()) || actualConnectedNumber;
        const ownerName = (config.ownerName && config.ownerName.trim())
            || sock.user.name
            || sock.user.verifiedName
            || 'Propriétaire';
        const quotes = Array.isArray(config.bootQuotes) ? config.bootQuotes.filter(q => q && q.trim()) : [];
        const topQuote = quotes[0] ? `✨ _${quotes[0]}_\n\n` : '';
        const bottomQuote = quotes[1] ? `\n\n✨ _${quotes[1]}_` : '';
        return (
            topQuote +
            `╭───〔 🤖 *DazBot connecté ✅* 〕───⬣\n` +
            `│ ߷ *Propriétaire*      ➜ ${ownerName}\n` +
            `│ ߷ *Numéro*            ➜ +${ownerNumber}\n` +
            `│ ߷ *Personne connectée* ➜ +${actualConnectedNumber}\n` +
            `│ ߷ *Mode*              ➜ ${likeModeLabel()}\n` +
            `╰──────────────⬣` +
            bottomQuote
        );
    };

    const sendConnectBanner = async (sock, targetJid = null) => {
        const caption = buildConnectBanner(sock);
        console.log(caption);
        const destination = targetJid || (sock.user.id.split(':')[0] + '@s.whatsapp.net');
        const bannerUrl = (config.bootBannerUrl || '').trim();
        if (bannerUrl) {
            try {
                await sock.sendMessage(destination, {
                    image: { url: bannerUrl },
                    caption
                });
                return;
            } catch (imgErr) {
                console.warn('[INFO] Bannière KO, fallback texte:', imgErr.message);
            }
        }
        await sock.sendMessage(destination, { text: caption });
    };

    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (update.receivedPendingNotifications === true) dfOfflineDone = true; // DEAF-WD

        if (qr) {
            console.log(`\n[QR-CODE] Un nouveau QR Code est disponible. Scannez-le si vous ne voulez pas utiliser le Pairing Code.`);
            try {
                const qrcode = require('qrcode-terminal');
                qrcode.generate(qr, { small: true });
            } catch (e) {
                console.log('[QR-CODE] Installez qrcode-terminal pour afficher le QR dans le terminal, ou utilisez le Pairing Code.');
                console.log(`[QR-CODE] QR brut : ${qr}`);
            }
            // Persiste le QR brut + génère automatiquement un PNG scannable
            // via l'outil système `qrencode` (doit être installé : `apt-get
            // install -y qrencode`). Le PNG peut être récupéré ensuite via
            // la commande `?pair qr` ou par SSH (fichier pairing_qr.png).
            // Utile quand le terminal n'affiche pas le QR correctement.
            try {
                lastQrString = qr;
                lastQrAt = Date.now();
                const fs = require('fs');
                const path = require('path');
                const rawPath = path.join(__dirname, 'pairing_qr.txt');
                const pngPath = path.join(__dirname, 'pairing_qr.png');
                fs.writeFileSync(rawPath, qr, { mode: 0o600 });
                // Le QR brut permet de lier le compte WhatsApp : on le supprime
                // automatiquement dès que le PNG est généré (ou après 90 s au
                // plus tard) pour ne pas laisser de secret traîner sur disque.
                setTimeout(() => { try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch (_) {} }, 90 * 1000);
                const { spawn } = require('child_process');
                // `qrencode -o <png> -s 10 -m 3 -t PNG` : -s = taille px, -m = marge.
                // On passe le QR sur stdin pour éviter les soucis de quoting.
                const child = spawn('qrencode', ['-o', pngPath, '-s', '10', '-m', '3', '-t', 'PNG'], { stdio: ['pipe', 'ignore', 'pipe'] });
                child.stdin.write(qr);
                child.stdin.end();
                child.on('close', (code) => {
                    if (code === 0) {
                        console.log(`[QR-CODE] PNG sauvegardé : ${pngPath} (raw : ${rawPath})`);
                    } else {
                        console.warn(`[QR-CODE] qrencode a échoué (code ${code}). Installe qrencode : sudo apt-get install -y qrencode`);
                    }
                });
                child.on('error', (err) => {
                    console.warn(`[QR-CODE] qrencode introuvable (${err.code}). Installe-le : sudo apt-get install -y qrencode`);
                });
            } catch (e) {
                console.error('[QR-CODE] Erreur sauvegarde QR :', e.message);
            }
        }

        if (connection === 'close') {
            if (!managedOutside) waConnected = false;
            if (global.__dazStatusPresenceTimer) { clearInterval(global.__dazStatusPresenceTimer); global.__dazStatusPresenceTimer = null; } // STATUS-PRESENCE-JOSIAS
            wdConnected = false; // WATCHDOG-EVT
            dfOfflineDone = false; dfHadClose = true; dfCloseSeen = true; // DEAF-WD
            const statusCode = (lastDisconnect?.error)?.output?.statusCode;
            // ── FIX "le bot se déconnecte/redémarre trop vite" ──────────────
            // 401 (invalid account) arrive SOUVENT de façon transitoire quand
            // le téléphone lié renvoie une erreur passagère ou que la session
            // est en conflit réseau. L'ancien code traitait 401 comme un
            // loggedOut définitif → le bot mourait et attendait un lancement
            // manuel (impression de déconnexion permanente). On retente donc
            // avec backoff ; ce n'est qu'après 5 échecs 401 consécutifs qu'on
            // déclare la session réellement morte et qu'on demande un re-scan.
            const isRealLoggedOut = statusCode === DisconnectReason.loggedOut && statusCode !== 401;
            const isConflict = statusCode === 440;
            const is401 = statusCode === 401;
            let shouldReconnect = !isRealLoggedOut;
            if (is401 && reconnectAttempts >= MAX_CONSECUTIVE_401) {
                shouldReconnect = false;
                console.log(`[FATAL] ${MAX_CONSECUTIVE_401} tentatives 401 consécutives → session WhatsApp invalide/morte côté serveur.`);
                console.log('[FATAL] Arrêt des reconnexions automatiques (protège le compte du ban temporaire).');
                console.log('[FATAL] Solution : supprime le dossier auth_info_baileys/, relance `npm start` et scanne le nouveau QR (ou ?pair).');
            }

            console.log('[INFO] Connection closed, code:', statusCode, '| Reconnecting:', shouldReconnect && !managedOutside);

            if (managedOutside) {
                console.log('[INFO] Session application fermée. Le compte relance la liaison.');
            } else if (shouldReconnect) {
                reconnectAttempts++;
                let baseDelay = 10_000;
                if (isConflict) baseDelay = 30_000;
                if (is401) baseDelay = 10_000;
                const backoff = Math.min(baseDelay * Math.pow(1.5, reconnectAttempts - 1), 120_000);
                // Filet de sécurité anti-boucle : jamais moins de 10 s entre
                // deux fermetures de connexion, même si tout le reste échoue.
                const elapsed = Date.now() - lastCloseAt;
                const wait = Math.max(backoff, elapsed < 10_000 ? 10_000 - elapsed : 0);
                lastCloseAt = Date.now();
                const reason = isConflict ? ' (conflit)' : is401 ? ` (session invalide, retry ${reconnectAttempts}/${MAX_CONSECUTIVE_401})` : '';
                console.log(`[INFO] Reconnexion dans ${Math.round(wait / 1000)}s (tentative #${reconnectAttempts})${reason}...`);
                setTimeout(() => connectToWhatsApp(), wait);
            } else {
                console.log('[INFO] Session déconnectée (loggedOut). Supprime auth_info_baileys/ puis redémarre pour scanner un nouveau QR.');
            }
        } else if (connection === 'open') {
            if (!managedOutside) waConnected = true;
            reconnectAttempts = 0;
            wdTouch(); wdConnected = true; wdStart(); // WATCHDOG-EVT : armé à l'ouverture
            dfOnOpen(); // DEAF-WD
            console.log('[INFO] Successfully connected to WhatsApp!');
            lastQrString = null; lastQrAt = 0; lastPairingCode = null;
            scheduler.startScheduler(socket, { getStatusJidList: getStatusAudience });

            // Force presence for status to trigger key exchange
            // Ghost mode : on ne déclare jamais 'available' global —
            // seulement vers status@broadcast (nécessaire pour voir les statuts).
            try {
                if (!ghostMode) await socket.sendPresenceUpdate('available');
                await socket.sendPresenceUpdate('available', 'status@broadcast');
            } catch (e) { }

            // STATUS-PRESENCE-JOSIAS : un compagnon ne reçoit les statuts en direct que tant qu'il
            // reste "available" ; sans heartbeat on n'a que la rafale initiale (cf. code de Josias :
            // présence toutes les 20 s). STATUS_PRESENCE_MS=0 pour désactiver.
            try {
                if (global.__dazStatusPresenceTimer) { clearInterval(global.__dazStatusPresenceTimer); global.__dazStatusPresenceTimer = null; }
                const _spMs = Number(process.env.STATUS_PRESENCE_MS === undefined ? 20000 : process.env.STATUS_PRESENCE_MS);
                if (_spMs > 0) {
                    const _spSock = socket;
                    global.__dazStatusPresenceTimer = setInterval(async () => {
                        if (_spSock !== socket) { clearInterval(global.__dazStatusPresenceTimer); global.__dazStatusPresenceTimer = null; return; }
                        try {
                            if (!ghostMode) await _spSock.sendPresenceUpdate('available');
                            await _spSock.sendPresenceUpdate('available', 'status@broadcast');
                        } catch (_) {}
                    }, _spMs);
                    if (global.__dazStatusPresenceTimer.unref) global.__dazStatusPresenceTimer.unref();
                }
            } catch (_) {}

            if (config.sendWelcomeMessage && !QUIET_PERSONAL) {
                try {
                    await sendConnectBanner(socket);
                    console.log('[INFO] Système synchronisé.');
                } catch (e) {
                    console.warn('[INFO] Envoi message de connexion échoué:', e.message);
                }
            } else {
                // On log quand même le bloc en console pour garder une trace.
                console.log(buildConnectBanner(socket));
            }
        }
    });

    // ── Normalisation des messages via makeInMemoryStore ──────────────────
    // Les messages envoyés depuis le téléphone (ou synchronisés entre
    // appareils) arrivent dans `messages.upsert` sous forme de wrapper
    // `deviceSentMessage` : `msg.message.deviceSentMessage.message = {...}`.
    // Tout le reste du code lit `msg.message.conversation` /
    // `extendedTextMessage` directement → avec un compte appairé, les
    // commandes étaient silencieusement ignorées (le bot "ne répondait pas",
    // sans erreur ni latence). La store Baileys dépile ces wrappers et
    // expose des messages normalisés. Si la store n'est pas dispo, on
    // garde l'ancien comportement (fallback manuel deviceSent ci-dessous).
    let davStore = null;
    try {
        if (typeof makeInMemoryStore === 'function') {
            davStore = makeInMemoryStore({ logger: pino({ level: 'silent' }) });
            davStore.loadFromJSON('./sessions/messages_store.json').catch(() => {});
            davStore.bind(socket.ev);
        }
    } catch (e) {
        console.warn('[STORE] makeInMemoryStore indisponible, normalisation manuelle seule:', e.message);
    }

    const isAppSession = managedOutside;

    // Isolation multi-compte : chaque session app a son propre état.
    // On swap les globales au début du handler et on les restaure à la fin,
    // pour que tout le code existant fonctionne sans modification.
    const GLOBAL_FIELDS = ['isActivelyLiking', 'likePermanentlyOff', 'fixedEmoji',
        'isViewOnly', 'ghostMode', 'reactionSticker'];

    // STATUS-RETRY-KEYONLY : statut non déchiffrable → vu + like à partir de la clé seule
    // (même logique de filtres que le flux normal ; tryStatusReact n'utilise que msg.key).
    async function handleKeyOnlyStatus(sock, msg) {
        if (!msg || !msg.key || !msg.key.id) return;
        const _sg = swapInState();
        try {
            if (statusIgnoreAll) return;
            const statusId = msg.key.id;
            if (reactedStatusCache.has(statusId)) return; // la clé est revenue et le statut a été traité normalement
            reactedStatusCache.add(statusId);
            if (reactedStatusCache.size > CACHE_MAX_SIZE) reactedStatusCache.delete(reactedStatusCache.values().next().value);
            const senderJid = msg.key.participant;
            if (!senderJid) return;
            let pn = msg.key.participantPn || msg.key.participantAlt || (String(msg.key.remoteJidAlt || '').endsWith('@s.whatsapp.net') ? msg.key.remoteJidAlt : null);
            if (!pn && senderJid.endsWith('@lid')) {
                try { pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(senderJid); } catch (_) {}
            }
            if (pn && !msg.key.participantPn) msg.key.participantPn = pn;
            const num = (pn || senderJid).split('@')[0].split(':')[0];
            if (statusBlacklist.has(senderJid) || statusBlacklist.has(num)) { console.log(`[STATUS-BLOCK] +${num} bloqué (clé seule)`); return; }
            const likeNums = [num, senderJid.split('@')[0].split(':')[0]];
            const isDiscrete = likeNums.some((n) => discreteTargets.has(n)) || discreteTargets.has(senderJid);
            let focusEntry = null;
            for (const [k, v] of focusTargets) { if (likeNums.some((n) => n.includes(k) || k.includes(n))) { focusEntry = v || {}; break; } }
            let shouldLike = false;
            try {
                shouldLike = !ghostMode && !likePermanentlyOff && !isViewOnly && !isDiscrete
                    && (focusEntry ? !focusViewOnly : isActivelyLiking) && isAllowed(senderJid, msg);
            } catch (_) { shouldLike = false; }
            const emoji = shouldLike ? pickStatusEmoji(focusEntry && focusEntry.emoji) : null;
            if (!ghostMode) {
                try { await sock.sendPresenceUpdate('available', senderJid); } catch (_) {}
                await sock.sendReceipt('status@broadcast', pn || senderJid, [statusId], 'read');
                try { await sock.readMessages([msg.key]); } catch (_) {}
            }
            botStats.statusRead++;
            botStats.byUser[num] = (botStats.byUser[num] || 0) + 1;
            bumpDaily('statusRead');
            console.log(`[STATUS-READ] +${num} (${statusId}) [clé seule]`);
            try { await sock.sendPresenceUpdate('unavailable', senderJid); } catch (_) {}
            if (shouldLike && emoji) {
                await new Promise(r => setTimeout(r, 2000 + Math.floor(Math.random() * 4000)));
                const ok = await tryStatusReact(sock, msg, emoji);
                if (ok) { botStats.statusReacted++; bumpDaily('statusReacted'); console.log(`[STATUS-LIKE] +${num} ${emoji} [clé seule]`); }
                else console.log(`[STATUS-LIKE-FAIL] +${num} réaction non envoyée [clé seule]`);
            }
        } finally { swapOutState(_sg); }
    }

    function swapInState() {
        if (!isAppSession) return null;
        const ss = getSocketState(socket);
        const saved = {};
        saved.isActivelyLiking = isActivelyLiking;
        saved.likePermanentlyOff = likePermanentlyOff;
        saved.fixedEmoji = fixedEmoji;
        saved.isViewOnly = isViewOnly;
        saved.ghostMode = ghostMode;
        saved.reactionSticker = reactionSticker;
        saved.focusTargets = focusTargets;
        saved.discreteTargets = discreteTargets;
        saved.statusBlacklist = statusBlacklist;
        isActivelyLiking = ss.isActivelyLiking;
        likePermanentlyOff = ss.likePermanentlyOff;
        fixedEmoji = ss.fixedEmoji;
        isViewOnly = ss.isViewOnly;
        ghostMode = ss.ghostMode;
        reactionSticker = ss.reactionSticker;
        focusTargets = ss.focusTargets;
        discreteTargets = ss.discreteTargets;
        statusBlacklist = ss.statusBlacklist;
        return saved;
    }

    function swapOutState(saved) {
        if (!saved) return;
        const ss = getSocketState(socket);
        ss.isActivelyLiking = isActivelyLiking;
        ss.likePermanentlyOff = likePermanentlyOff;
        ss.fixedEmoji = fixedEmoji;
        ss.isViewOnly = isViewOnly;
        ss.ghostMode = ghostMode;
        ss.reactionSticker = reactionSticker;
        ss.focusTargets = focusTargets;
        ss.discreteTargets = discreteTargets;
        ss.statusBlacklist = statusBlacklist;
        isActivelyLiking = saved.isActivelyLiking;
        likePermanentlyOff = saved.likePermanentlyOff;
        fixedEmoji = saved.fixedEmoji;
        isViewOnly = saved.isViewOnly;
        ghostMode = saved.ghostMode;
        reactionSticker = saved.reactionSticker;
        focusTargets = saved.focusTargets;
        discreteTargets = saved.discreteTargets;
        statusBlacklist = saved.statusBlacklist;
    }

    const onUpsert = async (m) => {
        if (!m.__davidSplit && Array.isArray(m.messages) && m.messages.length > 1) {
            for (const item of m.messages) {
                await onUpsert({ ...m, messages: [item], __davidSplit: true });
            }
            return;
        }
        const _savedGlobals = swapInState();
        try {
            console.log(`[DEBUG-UPSERT] Nouveau pack de messages reçu (Type: ${m.type}, Count: ${m.messages?.length})`);
            let msg = m.messages?.[0];
            if (!msg || !msg.message) return;

            // 1) Version normalisée par la store (dépile deviceSentMessage,
            //    viewOnce, ephemeral… proprement).
            try {
                if (davStore && msg.key) {
                    const norm = davStore.loadMessage(msg.key.id, msg.key.remoteJid);
                    if (norm && norm.message) msg = norm;
                }
            } catch (_) {}
            // 2) Fallback manuel : dépile les wrappers courants. Sans ça, un
            //    texte dans ephemeralMessage/deviceSentMessage n'est jamais lu
            //    comme commande (le bot semble "mort").
            {
                let node = msg.message;
                for (let i = 0; i < 5 && node; i += 1) {
                    const next = node.deviceSentMessage?.message
                        || node.ephemeralMessage?.message
                        || node.viewOnceMessage?.message
                        || node.viewOnceMessageV2?.message
                        || node.viewOnceMessageV2Extension?.message
                        || node.editedMessage?.message;
                    if (!next) break;
                    node = next;
                }
                if (node && node !== msg.message) msg = { ...msg, message: node };
            }

            // Note : le patch VV expérimental (requestPlaceholderResend sur
            // wrappers inconnus) a été retiré. Il ne fonctionnait pas — WA
            // refuse systématiquement de re-livrer une VV à un linked device
            // au niveau serveur — et l'heuristique de détection basée sur un
            // whitelist de types de messages était fragile : tout nouveau
            // type ajouté par WhatsApp (ex: ephemeralMessage, editedMessage,
            // listMessage…) déclenchait un placeholder resend sur chaque
            // message reçu, avec un vrai risque de rate-limit / flag du
            // compte. La commande `?dazvv on/off` reste disponible mais
            // n'effectue plus ce patch cassé.

            const remoteJid = msg.key.remoteJid;
            const participantJid = msg.key.participant;
            const isStatus = remoteJid === 'status@broadcast';

            // Fallback tracker : certains contacts n'apparaissent pas dans
            // contacts.upsert au démarrage. On les capture au fil des messages
            // pour alimenter le statusJidList des statuts programmés.
            if (remoteJid && !remoteJid.endsWith('@g.us') && remoteJid !== 'status@broadcast') {
                knownContactsJidList.add(remoteJid);
            }
            if (participantJid) {
                knownContactsJidList.add(participantJid);
            }
            if (msg.key.participantPn) knownContactsJidList.add(msg.key.participantPn);
            if (msg.key.remoteJidAlt) knownContactsJidList.add(msg.key.remoteJidAlt);

            if (isStatus) {
                const sender = participantJid || msg.key.participant;
                console.log(`[DEBUG-STATUS] Nouveau statut détecté de : ${sender} (ID: ${msg.key.id})`);
            } else {
                const innerKeys = Object.keys(msg.message || {});
                console.log(`[DEBUG-MSG] Message de ${remoteJid} (Type: ${m.type}, keys: ${innerKeys.join(',')})`);
            }

            // Diagnostic VV : dès qu'un message a une forme pouvant porter une VV
            // (media direct ou wrapper éphémère/viewOnce/deviceSent), on dump la
            // structure complète pour pouvoir comprendre exactement ce que Baileys
            // reçoit. Ce log ne sort que pour les cas intéressants, pas pour les
            // messages texte ordinaires, donc il ne spam pas les logs.
            try {
                const topMsg = msg.message || {};
                const topKeys = Object.keys(topMsg);
                // Log large : tant que captureAllVV est ON, on dump la struct
                // complète de TOUT message non-self non-texte (pour diagnostic).
                // Les messages purement texte (conversation / extendedText) sont
                // ignorés pour ne pas spam.
                const isPureText = topKeys.length > 0 && topKeys.every(k =>
                    k === 'conversation' || k === 'extendedTextMessage' ||
                    k === 'messageContextInfo' || k === 'senderKeyDistributionMessage' ||
                    k === 'reactionMessage' || k === 'protocolMessage'
                );
                if (captureAllVV && !msg.key.fromMe && !isPureText && topKeys.length > 0) {
                    const safe = JSON.stringify(topMsg, (key, value) => {
                        if (value && typeof value === 'object' && value.type === 'Buffer') return `<Buffer ${value.data?.length || 0}B>`;
                        if (value instanceof Uint8Array) return `<Bytes ${value.length}B>`;
                        return value;
                    });
                    console.log(`[VV-RAW] from=${remoteJid} participant=${participantJid} keys=${topKeys.join(',')} struct=${safe.substring(0, 2000)}${safe.length > 2000 ? '…' : ''}`);
                }
            } catch (_) {}

            // --- ANTI VUE UNIQUE ---
            // Les VV peuvent arriver sous plusieurs formes :
            //   - msg.message.viewOnceMessage[V2][V2Extension].message.{image,video,audio}Message
            //   - msg.message.ephemeralMessage.message.viewOnceMessage(...).message.xxx
            //   - msg.message.deviceSentMessage.message.viewOnceMessageV2Extension...
            //   - msg.message.{image,video,audio}Message avec viewOnce: true
            let isViewOnce = false;
            let messageTypeStr = "Media";
            let vvMediaParent = null; // conteneur qui a la clé mediaMessage finale
            // Détection de re-délivrance après resend placeholder (Baileys v7
            // marque le message revenu du téléphone avec __BaileysPlaceholderResend).
            const isVVResend = !!(msg.__BaileysPlaceholderResend || msg.key?.__BaileysPlaceholderResend);
            // 1. Scan récursif : cherche n'importe quelle clé viewOnce* ou media
            //    avec un flag viewOnce: true, peu importe la profondeur du wrapper.
            //    Baileys v7 utilise parfois des chaînes profondes ephemeral→deviceSent→viewOnceV2Ext→image.
            const scanForVV = (obj, depth = 0) => {
                if (!obj || typeof obj !== 'object' || depth > 6) return null;
                for (const [k, v] of Object.entries(obj)) {
                    if (/^viewOnceMessage(V2(Extension)?)?$/.test(k) && v?.message) {
                        const found = scanForVV(v.message, depth + 1);
                        if (found) return found;
                        // Le conteneur `v.message` a les clés media directement.
                        const mediaKey = Object.keys(v.message).find(kk => /^(image|video|audio|document)Message$/.test(kk));
                        if (mediaKey) return { mediaKey, mediaParent: v.message, wrapperKey: k };
                        return null;
                    }
                    // Media direct avec viewOnce: true (forme v7 fréquente).
                    if (/^(image|video|audio)Message$/.test(k) && v?.viewOnce === true) {
                        return { mediaKey: k, mediaParent: obj, wrapperKey: 'inline' };
                    }
                    // Récursion dans les wrappers neutres.
                    if (v && typeof v === 'object' && /^(ephemeralMessage|deviceSentMessage|futureProofMessage)$/.test(k) && v.message) {
                        const found = scanForVV(v.message, depth + 1);
                        if (found) return found;
                    }
                }
                return null;
            };
            let vvHit = scanForVV(msg.message || {});
            if (vvHit && !isVVResend) { vvDiag.received++; vvMark('received', msg.key.id); }
            else if (vvHit && isVVResend) { vvDiag.redelivered++; vvMark('redelivered', msg.key.id); }
            // 1.5 Stub "message non disponible" (VV pas encore re-délivrée au
            // device lié) : Baileys l'upserte avec messageStubType REVOKE/ciphertext
            // et/ou un message vide. On le traite comme une VV en attente pour que
            // la key soit mémorisée et le pont messages.update puisse capturer la
            // re-délivrance.
            if (!vvHit && !msg.key.fromMe && captureAllVV &&
                (msg.messageStubParameters?.some(p => typeof p === 'string' && /non disponible|not available/i.test(p)) ||
                 (msg.message && Object.keys(msg.message).length === 0))) {
                vvHit = { mediaKey: 'CIPHERTEXT', mediaParent: null, wrapperKey: 'stub' };
            }
            // 2. Forme "post-ouverture" : le téléphone renvoie le média sans le
            //    wrapper viewOnce (flag retiré) mais avec forceResize/surface ou
            //    via le marquage __BaileysPlaceholderResend. On accepte alors le
            //    media brut comme étant LA VV redélivrée à capturer.
            if (!vvHit && isVVResend) {
                const unwrapped = normalizeMessageContent(msg.message || {});
                const mediaKey = unwrapped && Object.keys(unwrapped).find(k => /^(image|video|audio|document)Message$/.test(k));
                if (mediaKey) {
                    vvHit = { mediaKey, mediaParent: unwrapped, wrapperKey: 'resend' };
                    console.log(`[VV-DEBUG] Re-délivrance placeholder détectée (__BaileysPlaceholderResend), type=${mediaKey}`);
                }
            }
            if (vvHit) {
                isViewOnce = true;
                messageTypeStr = vvHit.mediaKey;
                vvMediaParent = vvHit.mediaParent;
                console.log(`[VV-DEBUG] VV détectée de ${participantJid || remoteJid} (wrapper=${vvHit.wrapperKey}, type=${messageTypeStr})`);
            }

            // ── DÉTECTION VV "POST-OUVERTURE" (fix capture automatique) ────
            // Quand une VV est ENVOYÉE par le compte lié, puis OUVERTE sur le
            // téléphone, WhatsApp re-délivre le média au device via
            // messages.update : le message restauré arrive ici avec sa
            // mediaKey mais SANS wrapper viewOnce et SANS flag — scanForVV ne
            // le reconnaît donc pas. Si l'ID correspond à une VV déjà vue en
            // 1er passage (registre d'attente), on accepte le média brut comme
            // étant la VV re-délivrée à capturer. Sans ce cas, les VV que
            // l'owner envoyait lui-même pour tester n'étaient JAMAIS capturées.
            if (!isViewOnce && !msg.key.fromMe && vvHit === null) {
                const postRootId = (msg.key.id || '').replace(/^BA5/, '');
                if (vvPendingRegistry.has(postRootId)) {
                    const unwrappedPost = normalizeMessageContent(msg.message || {});
                    const postMediaKey = unwrappedPost && Object.keys(unwrappedPost).find(k => /^(image|video|audio|document)Message$/.test(k));
                    if (postMediaKey) {
                        isViewOnce = true;
                        messageTypeStr = postMediaKey;
                        vvMediaParent = unwrappedPost;
                        console.log(`[VV-OK] ✅ Re-délivrance post-ouverture reconnue (ID souche ${postRootId}, type=${postMediaKey}) → capture en cours.`);
                    }
                }
            }

            if (isViewOnce) {
                // Purge périodique du registre d'attente + mise à jour du
                // compteur affiché par ?dazvv ("En attente").
                purgeVVWaiting();
                try {
                    const senderJid = participantJid || remoteJid;
                    // Résout LID → PN (sinon le numéro affiché est l'ID interne @lid
                    // sans rapport avec le vrai numéro et la liste focus ne match pas).
                    let resolvedSenderPn = msg.key.participantPn;
                    if (!resolvedSenderPn && senderJid && senderJid.endsWith('@lid')) {
                        try {
                            resolvedSenderPn = await socket.signalRepository?.lidMapping?.getPNForLID?.(senderJid);
                        } catch (_) {}
                    }
                    // Pour les chats privés, remoteJid peut aussi être en @lid : on tente
                    // de résoudre pour récupérer le vrai numéro.
                    let resolvedRemotePn = msg.key.remoteJidAlt;
                    if (!resolvedRemotePn && remoteJid && remoteJid.endsWith('@lid')) {
                        try {
                            resolvedRemotePn = await socket.signalRepository?.lidMapping?.getPNForLID?.(remoteJid);
                        } catch (_) {}
                    }
                    const senderPhoneNumber = (resolvedSenderPn || senderJid).split('@')[0].split(':')[0];
                    const isGroupChat = remoteJid.endsWith('@g.us');

                    // --- FILTRE GLOBAL VV ---
                    // Plus de ciblage par numéro : soit on intercepte TOUT, soit rien.
                    // Le user trouvait le focus trop capricieux (un typo de numéro
                    // et plus rien ne passe). ON par défaut.
                    if (!captureAllVV) {
                        console.log(`[VV] Vue Unique de +${senderPhoneNumber} ignorée (interception désactivée)`);
                        return;
                    }
                    console.log(`[VV] Interception globale active → capture VV de +${senderPhoneNumber}`);

                    // ── CŒUR DU FIX ────────────────────────────────────────────
                    // Une VV reçue sur un device lié arrive sans mediaKey : le
                    // téléchargement direct échoue TOUJOURS au 1er passage. Il
                    // faut demander à WhatsApp de re-livrer le "placeholder"
                    // (PDO PLACEHOLDER_MESSAGE_RESEND), qui contient la mediaKey.
                    // Le message re-décoré repasse ensuite dans messages.upsert
                    // — c'est ce second passage qui capture réellement le média.
                    const hasMediaKey = !!(vvMediaParent && vvMediaParent[messageTypeStr]?.mediaKey);
                    // ── DÉTECTION STUB CIPHERTEXT (VV non livrée au device lié) ──
                    // Baileys v7 upserte un stub "Message non disponible" quand la
                    // VV arrive sans contenu déchiffrable, et émet le resend PDO
                    // automatiquement. On reconnaît ce cas pour (1) mémoriser la
                    // clé en attente du message restauré (voir pont messages.update),
                    // (2) éviter les faux téléchargements, (3) loguer clairement.
                    const isUnavailableStub = !!(msg.messageStubParameters?.some(p => typeof p === 'string' && /non disponible|not available|placeholder/i.test(p))
                        || (msg.message && Object.keys(msg.message).length === 0));
                    if (isUnavailableStub && !hasMediaKey) {
                        messageTypeStr = 'CIPHERTEXT';
                        console.log(`[VV-DEBUG] Stub VV non déchiffrable détecté (ID ${msg.key.id}) — resend automatique Baileys, capture à la re-délivrance.`);
                    }
                    // ── FIX CRITIQUE (boucle de resend) ───────────────────────
                    // La re-délivrance du téléphone arrive avec un key.id
                    // DIFFÉRENT (préfixe "BA5") : l'anti-doublon par ID ne la
                    // reconnaît pas. Sans ce garde-fou, le 2e passage retente
                    // un téléchargement, échoue, et redemande un resend →
                    // chaque VV déclenchait une boucle infinie de requêtes
                    // (rate-limit WhatsApp, aucune capture effective).
                    // On mémorise donc l'ID "souche" (BA5 retiré) des messages
                    // déjà traités pour bloquer les doublons au second passage.
                    const vvRootId = (msg.key.id || '').replace(/^BA5/, '');
                    // Clé en attente pour le pont messages.update → upsert :
                    // dès qu'un 1er passage (stub ou sans mediaKey) est vu, on
                    // mémorise sa key complète. La re-délivrance arrive via
                    // messages.update avec un ID différent ; le pont récupère
                    // cette key pour réinjecter le message dans le bon chat.
                    if (!isVVResend) rememberVVKey(msg.key);
                    // Registre d'attente : toute VV vue en 1er passage (avec ou
                    // sans mediaKey) y est inscrite. Si le téléphone re-délivre
                    // ensuite le média sous forme "post-ouverture" (sans flag
                    // viewOnce), la détection amont reconnaîtra l'ID souche et
                    // capturera automatiquement.
                    if (!isVVResend) registerVVWaiting(vvRootId, msg.key);
                    if (!isVVResend && hasMediaKey) {
                        // Clé déjà présente dès le 1er passage (ex: VV envoyée
                        // par notre propre compte, ou sync complète) : pas besoin
                        // de resend, on marque traitée pour bloquer les doublons.
                        rememberVV(msg.key.id);
                        rememberVV(vvRootId);
                        unregisterVVWaiting(vvRootId);
                    } else if (!isVVResend && alreadyProcessedVV(msg.key.id)) {
                        console.log(`[VV] Message ${msg.key.id} déjà traité, doublon ignoré.`);
                        return;
                    } else if (alreadyProcessedVV(vvRootId)) {
                        // Re-délivrance (BA5...) d'un message déjà capturé/ignoré :
                        // on ne recapture pas deux fois la même VV.
                        console.log(`[VV] Re-délivrance ${vvRootId} déjà traitée, doublon ignoré.`);
                        unregisterVVWaiting(vvRootId);
                        return;
                    } else if (isVVResend) {
                        // Re-délivrance : on mémorise l'ID du second passage pour
                        // éviter qu'un futur resend ne recapture la même VV.
                        rememberVV(msg.key.id);
                        rememberVV(vvRootId);
                        unregisterVVWaiting(vvRootId);
                    }

                    const ownerJid = socket.user.id.split(':')[0] + '@s.whatsapp.net';
                    // downloadMediaMessage préfère recevoir un message dont `.message`
                    // pointe directement sur le conteneur du mediaMessage, pas un
                    // wrapper viewOnce. On reconstruit un pseudo-message à partir
                    // du parent trouvé par scanForVV pour éviter les surprises.
                    const dlMsg = vvMediaParent
                        ? { ...msg, message: vvMediaParent }
                        : msg;

                    // Anti-spam resend : on ne demande le revoi que si la mediaKey
                    // est absente (1er passage classique). Si la clé est déjà là,
                    // downloadMediaMessage tentera directement — inutile de harceler
                    // le serveur WhatsApp (risque de rate-limit / flag du compte).
                    // ── FIX CRITIQUE (boucle de resend) ───────────────────────
                    // La re-délivrance du téléphone arrive avec un key.id
                    // DIFFÉRENT (préfixe "BA5") et parfois SANS la mediaKey :
                    // sans garde-fou, chaque échec retente puis redemande un
                    // resend → boucle infinie de requêtes (rate-limit WhatsApp,
                    // aucune capture effective). On limite donc à UNE demande
                    // de resend par message d'origine (ID "souche"), avec un
                    // cooldown global anti-tempête. (vvRootId déjà calculé au bloc anti-doublon)
                    // ── DÉCLARATION needsResend (corrige le ReferenceError qui
                    // faisait planter tout le handler VV → "ça ne marche pas") ──
                    const needsResend = !hasMediaKey && !isVVResend;
                    const canResend = needsResend && !vvResendRequested.has(vvRootId);
                    if (needsResend && !canResend) {
                        console.log(`[VV] Resend déjà demandé pour ${vvRootId} → nouvelle tentative ignorée (anti-boucle).`);
                    }

                    // Helper d'envoi au propriétaire selon le type de média.
                    // Toujours envoyé dans le DM privé du propriétaire (ownerJid),
                    // jamais dans la discussion d'origine.
                    const sendToOwner = async (buffer) => {
                        let sourceLabel = `Privé`;
                        let groupName = null;
                        if (isGroupChat) {
                            groupName = remoteJid;
                            try {
                                const meta = await socket.groupMetadata(remoteJid);
                                if (meta?.subject) groupName = meta.subject;
                            } catch (_) {}
                            sourceLabel = `Groupe "${groupName}"`;
                        }
                        const senderName = String(msg.pushName || '').trim();
                        const timeLabel = formatVVTime(msg.messageTimestamp);
                        const { caption: originalCaption, quotedText } = extractOriginalVVText(vvMediaParent, messageTypeStr, msg);
                        const caption = buildVVCaptureCaption({
                            senderName, senderPhoneNumber, sourceLabel, timeLabel, originalCaption, quotedText,
                        });
                        try {
                            appendVVArchive({
                                id: vvRootId || msg.key?.id,
                                sender: senderPhoneNumber,
                                senderName: senderName || null,
                                chat: remoteJid,
                                groupName,
                                isGroup: isGroupChat,
                                caption: originalCaption,
                                quotedText,
                                timestamp: msg.messageTimestamp,
                                timeLabel,
                                mediaType: messageTypeStr,
                                mimetype: vvMediaParent?.[messageTypeStr]?.mimetype,
                            }, buffer);
                        } catch (archErr) {
                            console.warn('[VV-ARCHIVE] Échec :', archErr.message);
                        }
                        const recoveredKind = messageTypeStr.includes('audio') ? 'audio'
                            : messageTypeStr.includes('video') ? 'video'
                                : messageTypeStr.includes('image') ? 'image' : '';
                        if (recoveredKind) {
                            noteAppActivity({
                                type: 'viewonce',
                                phone: senderPhoneNumber,
                                text: recoveredKind === 'audio' ? 'Vocal récupéré' : 'Vue unique récupérée',
                                mediaBase64: buffer.toString('base64'),
                                mediaKind: recoveredKind,
                            }, external?.accountId);
                        }
                        // Réactivation : le média repart dans ta discussion personnelle.
                        if (config.recoverToSelf !== false) {
                            try {
                                const sent = await sendRecoveredToSelf(socket, {
                                    key: `vv:${vvRootId}`,
                                    mediaType: messageTypeStr,
                                    media: buffer,
                                    caption,
                                    mimetype: vvMediaParent?.[messageTypeStr]?.mimetype,
                                    ptt: !!(vvMediaParent?.[messageTypeStr]?.ptt),
                                    fileName: vvMediaParent?.[messageTypeStr]?.fileName,
                                    quoted: msg,
                                });
                                console.log(sent
                                    ? `[VV-OK] ✅ Vue unique envoyée dans ta discussion personnelle (+${senderPhoneNumber}, ${sourceLabel}).`
                                    : `[VV] Vue unique déjà envoyée (doublon ignoré).`);
                            } catch (sendErr) {
                                console.warn('[VV] Envoi discussion personnelle impossible :', sendErr.message);
                            }
                        }
                        botStats.vvRecovered++;
                        vvDiag.captured++; vvMark('captured', senderPhoneNumber);
                        console.log(`[VV-OK] Vue unique enregistrée dans l’application (+${senderPhoneNumber}, ${sourceLabel}).`);
                        botStats.byUser[senderPhoneNumber] = (botStats.byUser[senderPhoneNumber] || 0) + 1;
                        bumpDaily('vvRecovered');
                        console.log(`[VV-CAPTURE] +${senderPhoneNumber} (${sourceLabel}) → traitement terminé`);
                    };

                    // ── ALERTE VU EN ATTENTE ────────────────────────────────────
                    // Si c'est le 1er passage et qu'on n'a pas la mediaKey, on
                    // notifie l'owner dans son DM privé pour qu'il sache qu'une
                    // VU est arrivée et qu'il doit l'OUVRIR sur son téléphone
                    // pour que la capture automatique se déclenche.
                    // On n'envoie l'alerte qu'une seule fois par VV (anti-doublon
                    // via vvRootId dans vvPendingRegistry, déjà inscrit ci-dessus).
                    const shouldNotifyPending = config.recoverToSelf !== false && !isVVResend && !hasMediaKey && !isUnavailableStub && captureAllVV;
                    if (shouldNotifyPending && vvPendingRegistry.has(vvRootId) && !(vvPendingRegistry.get(vvRootId)?.notified)) {
                        try {
                            let srcLabel = isGroupChat ? 'un groupe' : `+${senderPhoneNumber}`;
                            await socket.sendMessage(ownerJid, {
                                text: `👁️ *VUE UNIQUE REÇUE — EN ATTENTE*\n\n` +
                                      `👤 De : +${senderPhoneNumber}\n` +
                                      `📍 Source : ${isGroupChat ? 'groupe' : 'chat privé'}\n\n` +
                                      `⚠️ *Ouvre cette VU sur ton téléphone* pour que le bot la capture et te l'envoie ici automatiquement.\n\n` +
                                      `_Si tu ne veux plus ces alertes, fais_ \`?dazvv off\` _pour désactiver l'interception._`
                            });
                            // Marquer comme notifié pour cette VV
                            const entry = vvPendingRegistry.get(vvRootId);
                            if (entry) entry.notified = true;
                            console.log(`[VV-ALERT] Alerte "VU en attente" envoyée à l'owner pour +${senderPhoneNumber}.`);
                        } catch (alertErr) {
                            console.warn(`[VV-ALERT] Envoi alerte échoué: ${alertErr.message}`);
                        }
                    }

                    // ── CŒUR DU FIX ────────────────────────────────────────────
                    // Une VV reçue sur un device lié arrive souvent SANS mediaKey :
                    // downloadMediaMessage échoue alors → on demande un resend du
                    // placeholder (voir bloc anti-doublon ci-dessus). Le message
                    // re-décoré repasse dans messages.upsert (marqué
                    // __BaileysPlaceholderResend) et c'est là que le média est
                    // réellement capturé.
                    let buffer = null;
                    if (isUnavailableStub && !hasMediaKey) {
                        // Rien à télécharger : le contenu viendra avec la
                        // re-délivrance (pont messages.update → upsert).
                        console.log(`[VV] Stub en attente de re-délivrance (ID ${vvRootId}) — pas de téléchargement forcé.`);
                        // Notifier l'owner pour le stub également (1 fois).
                        if (config.recoverToSelf !== false && !isVVResend && captureAllVV && vvPendingRegistry.has(vvRootId) && !(vvPendingRegistry.get(vvRootId)?.notified)) {
                            try {
                                await socket.sendMessage(ownerJid, {
                                    text: `👁️ *VUE UNIQUE REÇUE — EN ATTENTE*\n\n` +
                                          `👤 De : +${senderPhoneNumber}\n` +
                                          `📍 Source : ${isGroupChat ? 'groupe' : 'chat privé'}\n\n` +
                                          `⚠️ *Ouvre cette VU sur ton téléphone* pour que le bot la capture et te l'envoie ici automatiquement.\n\n` +
                                          `_Si tu ne veux plus ces alertes, fais_ \`?dazvv off\` _pour désactiver l'interception._`
                                });
                                const entry = vvPendingRegistry.get(vvRootId);
                                if (entry) entry.notified = true;
                                console.log(`[VV-ALERT] Alerte stub envoyée à l'owner pour +${senderPhoneNumber}.`);
                            } catch (_) {}
                        }
                    } else {
                    try {
                        buffer = await downloadMediaMessage(dlMsg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: socket.updateMediaMessage });
                    } catch (dlErr) {
                        if (canResend) {
                        console.log(`[VV] Téléchargement impossible (${dlErr.message}) → demande de resend placeholder...`);
                        vvResendRequested.add(vvRootId);
                        // API native Baileys v7 : envoie un PDO
                        // PLACEHOLDER_MESSAGE_RESEND au téléphone, qui renvoie
                        // alors le message complet AVEC la mediaKey. Le message
                        // re-décoré repasse dans messages.upsert — mais avec un
                        // key.id différent (Baileys préfixe "BA5" les ID reçus),
                        // donc l'anti-doublon par key.id ne bloque pas la
                        // seconde capture. C'est ce second passage qui réussit.
                        let resendOk = false;
                        try {
                            if (typeof socket.requestPlaceholderResend === 'function') {
                                const r = await socket.requestPlaceholderResend(msg.key);
                                resendOk = true;
                                console.log(`[VV] requestPlaceholderResend natif OK (${r || 'envoyé'}) pour ${msg.key.id}.`);
                            }
                        } catch (pdoErr) {
                            console.warn(`[VV] PDO natif refusé (${pdoErr.message}) → fallback mex aggregate.`);
                        }
                        if (!resendOk) {
                            // Fallback : requête "mex" agrégée (type 4 =
                            // placeholder VV) directement sur le serveur WA.
                            try {
                                await socket.query({
                                    tag: 'iq',
                                    attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'mex' },
                                    content: [{
                                        tag: 'mex',
                                        attrs: {},
                                        content: Buffer.from(JSON.stringify([[
                                            2,
                                            { replace: { aggregation_group_count: 100, aggregation_dim_count: 30, type: 4 }, after: 9223372036854775807, limit: 50 }
                                        ]]), 'utf-8')
                                    }]
                                });
                                console.log(`[VV] Resend mex demandé — capture à la re-délivrance.`);
                            } catch (qErr) {
                                console.error(`[VV] Échec demande resend : ${qErr.message}`);
                            }
                        }
                        } else if (!hasMediaKey) {
                            console.log(`[VV] Média non récupérable (${dlErr.message}) et resend déjà demandé → abandon propre.`);
                        }
                    }
                    }
                    if (buffer) await sendToOwner(buffer);
                } catch (e) { console.error("[ERROR] Anti-View-Once failed:", e.message); }
            }

            // --- GRACE PERIOD FOR STATUSES (OFFLINE CATCH-UP) ---
            // Exception : les re-délivrances VV (pont messages.update) portent
            // la timestamp du message ORIGINAL, antérieure au démarrage du bot.
            // Sans cette exemption, elles seraient jetées par le filtre ci-dessous.
            if (msg.messageTimestamp && !isVVResend) {
                const msgTime = typeof msg.messageTimestamp === 'object' && msg.messageTimestamp.toNumber ? msg.messageTimestamp.toNumber() : Number(msg.messageTimestamp);

                if (isStatus) {
                    // Pour les statuts, on accepte jusqu'à 2 heures de retard au lieu de 30 min
                    const gracePeriod = 2 * 60 * 60;
                    if (msgTime < (botStartTime - gracePeriod)) {
                        console.log(`[DEBUG-STATUS] Statut trop vieux ignoré : ${msg.key.id}`);
                        return;
                    }
                } else if (m.type === 'append' && msgTime < botStartTime - 600) {
                    // L'historique (append) de plus de 10 min est ignoré.
                    // Fenêtre élargie : après une micro-déco, WhatsApp renvoie
                    // les messages manqués en append — 2 min était trop serré.
                    console.log(`[FILTER] Ignoré historique (${msg.key.id}) - Ecart: ${botStartTime - msgTime}s`);
                    return;
                }
            }

            if (!isStatus && m.type !== 'notify' && m.type !== 'append') return;

            const senderJid = participantJid || remoteJid;
            const ownerCandidates = [
                senderJid,
                msg.key?.participantPn,
                msg.key?.remoteJidAlt,
                remoteJid,
            ].filter(Boolean).map((value) => String(value));
            const ownerDigits = [
                ...(config.owners || []),
                config.phoneNumber,
            ].map((value) => String(value || '').replace(/\D/g, '')).filter(Boolean);
            const isOwnerNumber = ownerDigits.some((digits) => ownerCandidates.some((jid) => jid.includes(digits)));
            const isOwner = Boolean(msg.key.fromMe) || isOwnerNumber;
            // Pour les commandes sur status@broadcast : seul le socket
            // qui a envoyé le message (fromMe) doit le traiter.
            const isCommandAuthority = Boolean(msg.key.fromMe) || (!isStatus && isOwnerNumber);

            if (!msg.message) {
                console.log(`[DEBUG-MSG] Message reçu sans contenu décryptable de ${senderJid} (ID: ${msg.key.id})`);
                return;
            }

            const textContent = msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.imageMessage?.caption ||
                msg.message.videoMessage?.caption ||
                msg.message.documentMessage?.caption ||
                "";
            const textLower = textContent.trim().toLowerCase();
            // Préfixes acceptés : le préfixe configuré (défaut "?") + les
            // préfixes classiques "!" et "/" — évite la confusion
            // "les commandes ne marchent pas" quand l'utilisateur tape !menu.
            const cmdPrefixes = [config.prefix || "?", "!", "/"].filter((v, i, a) => v && a.indexOf(v) === i);
            let matchedPrefix = isStatus ? null : cmdPrefixes.find(pfx => textLower.startsWith(pfx)) || null;
            const currentPrefix = config.prefix || "?";
            let isCmd = !!matchedPrefix;
            const rawCmd = isCmd ? textLower.slice(matchedPrefix.length).trim().split(/\s+/)[0] : '';
            // Alias de compatibilité historique : dav* / daviano* → daz*
            // (ex: ?davai → dazai, ?davianostatus → dazstatus). Les noms
            // publics sont désormais tous en "daz".
            // Alias raccourcis (?vv, ?redemarrer) seulement sur le préfixe
            // configuré. !vv et /vv restent le décodeur manuel de vue unique.
            let cmdName = resolveCommandName(rawCmd, matchedPrefix, currentPrefix);
            const textArgs = isCmd ? textContent.slice(textContent.toLowerCase().indexOf(rawCmd) + rawCmd.length).trim() : '';

            // Sticker lié à une commande : si le message est un sticker
            // reconnu dans la map, on simule la commande correspondante.
            if (!isCmd && msg.message?.stickerMessage && global._stickerCommands?.size) {
                try {
                    const stickerBuf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                    const hash = require('crypto').createHash('md5').update(stickerBuf).digest('hex');
                    const linked = global._stickerCommands.get(hash);
                    if (linked) {
                        cmdName = linked;
                        matchedPrefix = currentPrefix;
                        isCmd = true;
                        console.log(`[ST-TRIGGER] Sticker ${hash.slice(0, 8)} → ${currentPrefix}${cmdName}`);
                    }
                } catch (_) {}
            }

            // --- COMMANDS ---
            if (isCmd || (msg.key.fromMe && textContent.trim())) {
                console.log(`[DEBUG-CMD] ${isCmd ? 'Commande' : 'Texte fromMe'} "${String(textContent).slice(0, 80)}" de ${senderJid} (isOwner: ${isOwner}, type: ${m.type}, fromMe: ${!!msg.key.fromMe})`);
            }
            if (isCmd) {
                // Dédup multi-compte : si une autre session a déjà traité cette
                // commande (ex: ?sd en réponse à un statut reçu par tous), on skip.
                if (!isCommandAuthority) {
                    console.log(`[ISOLATION] Commande ${cmdName} ignorée — pas fromMe et sur status@broadcast (socket ${socket.user?.id})`);
                    return;
                }
                if (wasCmdProcessed(msg.key.id)) {
                    console.log(`[DEDUP] Commande ${msg.key.id} déjà traitée par un autre compte, skip.`);
                    return;
                }
                if (!isOwner) {
                    console.log(`[SECURITY] Commande refusée pour ${senderJid} — owners=${JSON.stringify(config.owners)}, phoneNumber=${config.phoneNumber}`);
                    return;
                }
                markCmdProcessed(msg.key.id);
            }

            if (isCommandAuthority && isCmd) {
                const targetChat = (isStatus || msg.key.fromMe) ? (socket.user.id.split(':')[0] + '@s.whatsapp.net') : remoteJid;
                try {

                if (['dazstatus', 'dazlikeperm', 'dazview', 'dazdiscrete', 'dazonly', 'dazemoji', 'dazstatusuni', 'dazonlyview', 'dazoff', 'dazon'].includes(cmdName)) {
                    // ── Commandes de like des statuts (rétablies) ──
                    const sArgs = textLower.split(/\s+/).slice(1).filter(Boolean);
                    const a0 = sArgs[0] || '';
                    const rep = (t) => socket.sendMessage(targetChat, { text: t }, { quoted: msg });
                    const persistS = () => { if (!isAppSession) persistRuntimeState(); };
                    const numOf = (v) => String(v || '').replace(/\D/g, '');
                    const looksEmoji = (v) => v && !/^[a-z0-9@+]/i.test(v) && splitEmojis(v).length <= 8 && v.length <= 64;
                    const summary = () =>
                        `❤️ *Likes statuts*\n` +
                        `• Mode : ${likeModeLabel()}\n` +
                        `• Emoji : ${fixedEmoji || '🎲 aléatoire'}\n` +
                        `• Vu seul global : ${isViewOnly ? 'ON' : 'OFF'}\n` +
                        `• Like désactivé en permanence : ${likePermanentlyOff ? 'OUI' : 'non'}\n` +
                        `• Focus Like : ${focusTargets.size} cible(s)${focusViewOnly ? ' (vu seul)' : ''}\n` +
                        `• Focus Discret : ${discreteTargets.size} numéro(s)\n` +
                        `• Fantôme : ${ghostMode ? 'ON' : 'OFF'}\n` +
                        `• Statuts ignorés (ni vu ni like) : ${statusIgnoreAll ? 'OUI' : 'non'}`;
                    if (cmdName === 'dazoff' || (cmdName === 'dazstatus' && (a0 === 'stop' || a0 === 'ignore'))) {
                        statusIgnoreAll = true; persistS();
                        await rep(`🛑 *Statuts IGNORÉS*\n\nAucun vu, aucun like, aucune réaction sur les statuts.\n_${currentPrefix}dazon pour tout réactiver._`);
                    } else if (cmdName === 'dazon' || (cmdName === 'dazstatus' && (a0 === 'start' || a0 === 'all'))) {
                        statusIgnoreAll = false; isActivelyLiking = true; persistS();
                        await rep(`✅ *Statuts réactivés* (vus + auto-like)\n\n${summary()}` +
                            ((likePermanentlyOff || isViewOnly || ghostMode) ? `\n\n⚠️ Un autre réglage bloque encore les likes (vu seul / permanent / fantôme).` : ''));
                    } else if (cmdName === 'dazstatus') {
                        if (a0 === 'on' || a0 === 'off') {
                            isActivelyLiking = a0 === 'on';
                            let cleared = [];
                            if (isActivelyLiking) {
                                if (statusIgnoreAll) { statusIgnoreAll = false; cleared.push('statuts ignorés'); }
                                if (isViewOnly) { isViewOnly = false; cleared.push('vu seul'); }
                            }
                            persistS();
                            await rep(`${isActivelyLiking ? '🟢 *Auto-like ACTIVÉ*' : '🔴 *Auto-like DÉSACTIVÉ*'}${cleared.length ? ` _(désactivé : ${cleared.join(', ')})_` : ''}\n\n${summary()}` +
                                ((isActivelyLiking && (likePermanentlyOff || ghostMode)) ? `\n\n⚠️ Un autre réglage bloque encore les likes (${likePermanentlyOff ? 'likeperm off' : ''}${likePermanentlyOff && ghostMode ? ' / ' : ''}${ghostMode ? 'mode fantôme' : ''}).` : ''));
                        } else {
                            await rep(`${summary()}\n\n_Usage : ${currentPrefix}dazstatus on|off_`);
                        }
                    } else if (cmdName === 'dazlikeperm') {
                        if (a0 === 'on' || a0 === 'off') {
                            likePermanentlyOff = a0 === 'off';
                            persistS();
                            await rep(likePermanentlyOff ? '🔒 Likes désactivés en permanence (même avec dazstatus on).' : '🔓 Likes à nouveau autorisés.');
                        } else {
                            await rep(`Likes permanents : ${likePermanentlyOff ? 'bloqués 🔒' : 'autorisés 🔓'}\n_Usage : ${currentPrefix}dazlikeperm on|off (off = jamais de like)_`);
                        }
                    } else if (cmdName === 'dazview') {
                        if (a0 === 'on' || a0 === 'off') {
                            isViewOnly = a0 === 'on';
                            persistS();
                            await rep(isViewOnly ? '👁️ Mode *vu seul* ACTIVÉ : statuts lus, aucun like.' : '❤️ Mode vu seul DÉSACTIVÉ.');
                        } else {
                            await rep(`Vu seul global : ${isViewOnly ? 'ON' : 'OFF'}\n_Usage : ${currentPrefix}dazview on|off_`);
                        }
                    } else if (cmdName === 'dazonlyview') {
                        if (a0 === 'on' || a0 === 'off') {
                            focusViewOnly = a0 === 'on';
                            persistS();
                            await rep(focusViewOnly ? '👁️ Focus en *vu seul* : les cibles du focus sont vues sans like.' : '❤️ Focus normal : les cibles du focus sont likées.');
                        } else {
                            await rep(`Focus vu seul : ${focusViewOnly ? 'ON' : 'OFF'}\n_Usage : ${currentPrefix}dazonlyview on|off_`);
                        }
                    } else if (cmdName === 'dazemoji' || cmdName === 'dazstatusuni') {
                        if (!a0) {
                            await rep(`Emoji actuel : ${fixedEmoji || '🎲 aléatoire'}\n_Usage : ${currentPrefix}${cmdName} <emoji>|random_`);
                        } else if (a0 === 'random' || a0 === 'off' || a0 === 'aleatoire') {
                            fixedEmoji = null; persistS();
                            await rep('🎲 Emoji aléatoire rétabli.');
                        } else if (looksEmoji(a0)) {
                            fixedEmoji = a0; persistS();
                            await rep(`✅ Emoji fixé : ${fixedEmoji}${splitEmojis(fixedEmoji).length > 1 ? ' _(tirage au hasard entre eux)_' : ''}`);
                        } else {
                            await rep(`❌ Emoji invalide.\n_Usage : ${currentPrefix}${cmdName} <emoji>|random_`);
                        }
                    } else if (cmdName === 'dazdiscrete') {
                        const n = numOf(sArgs[1]);
                        if (a0 === 'add' && n) { discreteTargets.add(n); persistS(); await rep(`🕶️ +${n} ajouté au Focus Discret (vu sans like).`); }
                        else if (a0 === 'remove' && n) { discreteTargets.delete(n); persistS(); await rep(`✅ +${n} retiré du Focus Discret.`); }
                        else if (a0 === 'list') { await rep(`🕶️ *Focus Discret* (${discreteTargets.size})\n${[...discreteTargets].map((x) => `• +${x}`).join('\n') || '_vide_'}`); }
                        else { await rep(`_Usage : ${currentPrefix}dazdiscrete add|remove <numéro> | list_`); }
                    } else if (cmdName === 'dazonly') {
                        const n = numOf(sArgs[1]);
                        if (a0 === 'add' && n) {
                            const em = sArgs[2] && looksEmoji(sArgs[2]) ? sArgs[2] : null;
                            focusTargets.set(n, { emoji: em });
                            isActivelyLiking = false; // focus = ne liker que ces cibles
                            persistS();
                            await rep(`🎯 +${n} ajouté au Focus Like${em ? ` (${em})` : ''}. Seules les cibles du focus seront likées (${currentPrefix}dazstatus on pour tous).`);
                        } else if (a0 === 'remove' && n) {
                            focusTargets.delete(n);
                            if (focusTargets.size === 0) isActivelyLiking = true;
                            persistS();
                            await rep(`✅ +${n} retiré du Focus Like.${focusTargets.size === 0 ? ' Focus vide → auto-like global réactivé.' : ''}`);
                        } else if (a0 === 'off') {
                            focusTargets.clear(); isActivelyLiking = true; persistS();
                            await rep('🎯 Focus Like désactivé → auto-like global réactivé.');
                        } else if (a0 === 'list') {
                            await rep(`🎯 *Focus Like* (${focusTargets.size})\n${[...focusTargets].map(([k, v]) => `• +${k}${v && v.emoji ? ` ${v.emoji}` : ''}`).join('\n') || '_vide_'}`);
                        } else { await rep(`_Usage : ${currentPrefix}dazonly add <numéro> [emoji] | remove <numéro> | list | off_`); }
                    }
                } else if (cmdName === 'ping') {
                    await socket.sendMessage(targetChat, { text: 'Pong! 🏓 Bot is active.' }, { quoted: msg });
                } else if (cmdName === 'ghost') {
                    // ── Mode Fantôme ──────────────────────────────────────────
                    // ON  → "En ligne" masqué, doubles bleus statuts bloqués,
                    //       "est en train d'écrire..." IA bloqué.
                    // OFF → comportement normal.
                    // Le bot continue de recevoir et traiter tout normalement —
                    // il est juste invisible pour les autres.
                    const arg = (textLower.split(/\s+/)[1] || '').trim();
                    if (arg === 'on' || (!arg && !ghostMode)) {
                        ghostMode = true;
                        try { await socket.sendPresenceUpdate('unavailable'); } catch (_) {}
                        await socket.sendMessage(targetChat, {
                            text: `👻 *Mode Fantôme : ACTIVÉ*\n\n` +
                                  `• "En ligne" invisible ✅\n` +
                                  `• Doubles bleus statuts bloqués ✅\n` +
                                  `• "Est en train d'écrire..." bloqué ✅\n\n` +
                                  `_Tu lis et reçois tout — personne ne te voit._\n\n` +
                                  `_Désactiver :_ \`${currentPrefix}ghost off\``
                        }, { quoted: msg });
                    } else if (arg === 'off' || (!arg && ghostMode)) {
                        ghostMode = false;
                        await socket.sendMessage(targetChat, {
                            text: `👁️ *Mode Fantôme : DÉSACTIVÉ*\n\nPrésence et doubles bleus rétablis normalement.`
                        }, { quoted: msg });
                    } else {
                        await socket.sendMessage(targetChat, {
                            text: `👻 *Mode Fantôme*\n\nÉtat : ${ghostMode ? 'ACTIVÉ 🟢' : 'DÉSACTIVÉ 🔴'}\n\n` +
                                  `_Usage :_ \`${currentPrefix}ghost on\` / \`${currentPrefix}ghost off\``
                        }, { quoted: msg });
                    }
                } else if (cmdName === 'dazreset') {
                    ghostMode = false;
                    focusViewOnly = false;
                    captureAllVV = true;
                    saveFocusVV();
                    antiDelete.clearFocus();
                    await socket.sendMessage(targetChat, { text: `🧹 *RÉINITIALISATION COMPLÈTE*\n\n- Mode Fantôme : OFF ❌\n- Anti-Delete : Reset\n- VV Interception : ON\n\nLe bot est revenu à sa configuration d'origine.` }, { quoted: msg });
                } else if (cmdName === 'dazvvonly' || cmdName === 'dazvv') {
                    const explicit = (textLower.split(/\s+/)[1] || '').trim();
                    const quotedForDecode = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                        || msg.message?.stickerMessage?.contextInfo?.quotedMessage
                        || msg.message?.imageMessage?.contextInfo?.quotedMessage
                        || msg.message?.videoMessage?.contextInfo?.quotedMessage;
                    if (cmdName === 'dazvv' && quotedForDecode && !['on', 'off', 'status', 'list'].includes(explicit)) {
                        cmdName = 'vv';
                    } else {
                    const action = explicit || 'status';

                    if (action === 'on') {
                        captureAllVV = true;
                        saveFocusVV();
                        console.log(`[VV] Interception globale ACTIVÉE par commande.`);
                        return await socket.sendMessage(targetChat, { text: `✅ Interception Vue Unique *ACTIVÉE* (globale, peu importe la provenance).\n\n⚠️ WhatsApp ne route pas toujours les VV aux appareils liés. Si rien n'arrive, regarde les logs [VV-RAW] pour voir si Baileys a effectivement reçu la VV.` }, { quoted: msg });
                    }

                    if (action === 'off') {
                        captureAllVV = false;
                        saveFocusVV();
                        console.log(`[VV] Interception globale DÉSACTIVÉE par commande.`);
                        return await socket.sendMessage(targetChat, { text: `✅ Interception Vue Unique *DÉSACTIVÉE*. Les VV ne seront plus capturées.` }, { quoted: msg });
                    }

                    // 'status', 'list', ou rien : on affiche l'état actuel + l'aide
                    // + le DIAGNOSTIC EXCLUSIF VV (compteurs du pipeline complet).
                    purgeVVWaiting();
                    const vvDiagText =
                        `📊 *DIAGNOSTIC VUE UNIQUE*\n` +
                        `• Reçues (1er passage)   : ${vvDiag.received}\n` +
                        `• En attente (live)      : ${vvPendingCount}\n` +
                        `• Resend demandés        : ${vvResendRequested.size}\n` +
                        `• Restaurées (téléphone) : ${vvDiag.restored}\n` +
                        `• Re-délivrées traitées  : ${vvDiag.redelivered}\n` +
                        `✅ Captures réussies      : ${vvDiag.captured}\n` +
                        `• Dernier événement      : ${vvDiag.lastEvent}\n` +
                        `• Dernière VV reçue      : ${vvDiag.lastReceivedAt || 'jamais'}\n\n` +
                        `🔎 _Interprétation :_ si "Reçues" augmente mais "Captures" reste à 0 → la mediaKey n'est jamais livrée : ouvre la VV sur le téléphone lié. Si tout est à 0 quand tu reçois une VV → WhatsApp ne route pas les VV à l'appareil lié (limite plateforme).\n\n` +
                        `💡 Teste avec : ${currentPrefix}daztestvv`;
                    return await socket.sendMessage(targetChat, { text: `👁️ *INTERCEPTION VUE UNIQUE*\n\nÉtat actuel : ${captureAllVV ? '🟢 ACTIVÉE' : '🔴 DÉSACTIVÉE'}\n\nQuand activée, toute Vue Unique reçue (privé ou groupe, peu importe l'auteur) est téléchargée automatiquement et renvoyée dans ta discussion personnelle dès que tu l'ouvres sur le téléphone.\n\nUsage :\n- ${currentPrefix}vv en réponse à une vue unique (la récupère)\n- ${currentPrefix}dazvv on      (active la capture globale)\n- ${currentPrefix}dazvv off     (désactive)\n- ${currentPrefix}dazvv         (état + diagnostic)\n\n` + vvDiagText }, { quoted: msg });
                    }
                } else if (cmdName === 'dazself') {
                    const action = (textLower.split(/\s+/)[1] || '').trim();
                    if (action === 'on' || action === 'off') {
                        config.recoverToSelf = action === 'on';
                        if (!isAppSession) persistRuntimeState();
                        console.log(`[RECOVER] Envoi dans la discussion personnelle : ${config.recoverToSelf ? 'ACTIVÉ' : 'DÉSACTIVÉ'} par commande.`);
                        return await socket.sendMessage(targetChat, {
                            text: config.recoverToSelf
                                ? `✅ *RÉCUPÉRATION ACTIVÉE*\n\nLes messages supprimés et les vues uniques récupérées arrivent dans ta discussion personnelle (chat « Message à moi-même »).`
                                : `❌ *RÉCUPÉRATION DÉSACTIVÉE*\n\nLes récupérations restent uniquement dans l'application.`
                        }, { quoted: msg });
                    }
                    return await socket.sendMessage(targetChat, {
                        text: `📥 *RÉCUPÉRATION VERS TA DISCUSSION PERSONNELLE*\n\n` +
                              `État actuel : ${config.recoverToSelf !== false ? '🟢 ACTIVÉE' : '🔴 DÉSACTIVÉE'}\n\n` +
                              `Quand activée, tout ce que le bot récupère (messages supprimés + vues uniques) t'est renvoyé dans ta discussion personnelle.\n\n` +
                              `Usage :\n- ${currentPrefix}dazself on\n- ${currentPrefix}dazself off\n- ${currentPrefix}dazself   (état)`
                    }, { quoted: msg });
                } else if (cmdName === 'daztestvv') {
                    // Test auto du pipeline VV : envoie une vraie VV image vers la
                    // discussion perso ; le bot se l'envoie à lui-même, donc la
                    // mediaKey est présente dès le 1er passage → capture immédiate.
                    try {
                        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
                        await socket.sendMessage(targetChat, {
                            viewOnce: true,
                            image: png,
                            caption: `🧪 *TEST AUTO VV* (${new Date().toLocaleTimeString()})\nSi tu vois ce message en VUE UNIQUE → réception OK. Le log [VV-OK] doit suivre.`
                        });
                        return await socket.sendMessage(targetChat, { text: `🧪 *TEST VV LANCÉ*\n\nUne Vue Unique de test vient d'être envoyée dans cette discussion.\n\n• Tu la vois en VV ? → la liaison WhatsApp fonctionne.\n• Regarde ensuite les compteurs avec ${currentPrefix}dazvv : "Captures" doit passer à ≥1.\n\n⚠️ Pour les VV *reçues d'autres personnes*, il faut les OUVRIR sur le téléphone lié pour que WhatsApp livre la clé de déchiffrement au bot.` }, { quoted: msg });
                    } catch (tvErr) {
                        return await socket.sendMessage(targetChat, { text: `❌ Test VV échoué : ${tvErr.message}` }, { quoted: msg });
                    }
                } else if (cmdName === 'dazrestart' || cmdName === 'dazredemarrer' || cmdName === 'dazforce') {
                    const arg = (textLower.split(/\s+/)[1] || '').trim();
                    if (arg === 'soft') {
                        // Redémarrage doux : déconnecte/reconnecte uniquement le
                        // socket WhatsApp (processus intact, planificateur conservé).
                        try { socket.end(new Error('Restart soft demandé par owner')); } catch (_) {}
                        return await socket.sendMessage(targetChat, { text: `♻️ *Reconnexion douce lancée.*\nLe socket WhatsApp est réinitialisé, je reviens dans quelques secondes.` }, { quoted: msg });
                    }
                    // Redémarrage FORCÉ : envoie d'abord un dernier message via WS,
                    // puis relance le processus complet (SIGUSR1 → restartNow flag).
                    await socket.sendMessage(targetChat, { text: `🔄 *Redémarrage forcé du bot en cours...*\nJe serai de retour en ~10 s avec une bannière de connexion.` }, { quoted: msg }).catch(() => {});
                    console.log('[RESTART] Redémarrage forcé demandé par l\'owner.');
                    global.__davRestartRequested = true;
                    setTimeout(() => { try { process.kill(process.pid, 'SIGUSR1'); } catch (_) { process.exit(0); } }, 1500);
                    return;
                } else if (cmdName === 'dazdiag') {
                    // Diagnostic global en chat : connexion, owner, VV pipeline.
                    const uptimeS = Math.floor((Date.now() - botStartTime) / 1000);
                    await socket.sendMessage(targetChat, { text:
                        `🩺 *DIAGNOSTIC DAZBOT*\n` +
                        `• Connexion WhatsApp : ${activeSocket ? 'ACTIVE ✅' : 'PERDUE ❌'}\n` +
                        `• uptime             : ${Math.floor(uptimeS/3600)}h ${Math.floor(uptimeS%3600/60)}m ${uptimeS%60}s\n` +
                        `• Préfixes acceptés  : ${cmdPrefixes.join(' , ')}\n` +
                        `• Owners reconnus    : ${JSON.stringify(config.owners || [])} (+ fromMe)\n` +
                        `• Interception VV    : ${captureAllVV ? 'ON 🟢' : 'OFF 🔴'}\n` +
                        `• VV reçues/capturées: ${vvDiag.received} / ${vvDiag.captured} (dernier: ${vvDiag.lastEvent})\n` +
                        `• Anti-suppression   : actif | Planificateur : ${typeof scheduler.listTasks === 'function' ? scheduler.listTasks().length + ' tâche(s)' : 'n/a'}`
                    }, { quoted: msg });
                } else if (cmdName === 'dazsticker') {
                    const contextInfo = msg.message.extendedTextMessage?.contextInfo;
                    const quoted = contextInfo?.quotedMessage;
                    const arg = textLower.split(/\s+/)[1];

                    if (arg === 'off') {
                        reactionSticker = null;
                        return await socket.sendMessage(targetChat, { text: `✅ Réaction par sticker désactivée.` }, { quoted: msg });
                    }

                    if (!quoted || !quoted.stickerMessage) {
                        return await socket.sendMessage(targetChat, { text: `❌ Répondez à un sticker avec ${currentPrefix}dazsticker pour l'utiliser comme réaction aux statuts.` }, { quoted: msg });
                    }

                    const buffer = await downloadMediaMessage({ message: quoted }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                    reactionSticker = buffer;
                    await socket.sendMessage(targetChat, { text: `✅ Sticker enregistré ! Le bot l'utilisera désormais pour réagir aux statuts.` }, { quoted: msg });
                } else if (cmdName === 'dazstats') {
                    const sub = (textLower.split(/\s+/)[1] || '').trim();
                    const tz = config.timezone || 'Africa/Porto-Novo';

                    if (sub === 'jour' || sub === 'today' || sub === 'j') {
                        // Stats d'aujourd'hui (fuseau configuré, par défaut
                        // Africa/Porto-Novo = UTC+1 Bénin).
                        const todayKey = dailyKey();
                        const d = botStats.daily[todayKey] || { statusRead: 0, statusReacted: 0, deletedRecovered: 0, vvRecovered: 0 };
                        const total = d.statusRead + d.statusReacted + d.deletedRecovered + d.vvRecovered;
                        const dayMsg = `╭───〔 📅 *STATS DU JOUR* 〕───⬣\n` +
                            `│ Date : *${todayKey}* _(tz ${tz})_\n` +
                            `│\n` +
                            `│ 👀 Statuts vus      : ${d.statusRead}\n` +
                            `│ ❤️ Statuts likés     : ${d.statusReacted}\n` +
                            `│ 🛡️ Msg récupérés     : ${d.deletedRecovered}\n` +
                            `│ 👁️ Vues uniques      : ${d.vvRecovered}\n` +
                            `│\n` +
                            `│ 🔢 *Total activité* : ${total}\n` +
                            `╰──────────────⬣`;
                        return await socket.sendMessage(targetChat, { text: dayMsg }, { quoted: msg });
                    }

                    if (sub === 'semaine' || sub === 'week' || sub === 's' || sub === '7j') {
                        // Tableau des 7 derniers jours (aujourd'hui inclus) + total.
                        const now = new Date();
                        const lines = [];
                        const totals = { statusRead: 0, statusReacted: 0, deletedRecovered: 0, vvRecovered: 0 };
                        for (let i = 6; i >= 0; i--) {
                            const dt = new Date(now.getTime() - i * 86400 * 1000);
                            const k = dailyKey(dt, tz);
                            const d = botStats.daily[k] || { statusRead: 0, statusReacted: 0, deletedRecovered: 0, vvRecovered: 0 };
                            totals.statusRead += d.statusRead;
                            totals.statusReacted += d.statusReacted;
                            totals.deletedRecovered += d.deletedRecovered;
                            totals.vvRecovered += d.vvRecovered;
                            const mmdd = k.slice(5); // MM-DD
                            // `👀 ❤️ 🛡️ 👁️` compactés.
                            lines.push(`│ ${mmdd} · 👀${String(d.statusRead).padStart(3)} · ❤️${String(d.statusReacted).padStart(3)} · 🛡️${String(d.deletedRecovered).padStart(3)} · 👁️${String(d.vvRecovered).padStart(3)}`);
                        }
                        const grand = totals.statusRead + totals.statusReacted + totals.deletedRecovered + totals.vvRecovered;
                        const weekMsg = `╭───〔 📊 *STATS · 7 DERNIERS JOURS* 〕───⬣\n` +
                            `│ _tz ${tz}_\n` +
                            `│\n` +
                            lines.join('\n') + '\n' +
                            `│\n` +
                            `│ 🔢 *Total 7j* : 👀${totals.statusRead} · ❤️${totals.statusReacted} · 🛡️${totals.deletedRecovered} · 👁️${totals.vvRecovered}\n` +
                            `│ 🔥 *Activité totale* : ${grand}\n` +
                            `╰──────────────⬣`;
                        return await socket.sendMessage(targetChat, { text: weekMsg }, { quoted: msg });
                    }

                    // Pas de sous-commande → stats globales (comportement
                    // historique). Ajoute une ligne "Aujourd'hui" + un hint
                    // vers les nouvelles variantes.
                    const todayKey = dailyKey();
                    const today = botStats.daily[todayKey] || { statusRead: 0, statusReacted: 0, deletedRecovered: 0, vvRecovered: 0 };
                    const todayTotal = today.statusRead + today.statusReacted + today.deletedRecovered + today.vvRecovered;
                    const topUsers = Object.entries(botStats.byUser)
                        .sort((a, b) => b[1] - a[1])
                        .slice(0, 5)
                        .map(([num, count], i) => `│ ${i + 1}. +${num} (${count})`)
                        .join('\n');

                    const statsMsg = `╭───〔 📊 *STATISTIQUES DAZBOT* 〕───⬣\n` +
                        `│\n` +
                        `│ 👀 *Statuts Vus*    : ${botStats.statusRead}\n` +
                        `│ ❤️ *Statuts Likés*   : ${botStats.statusReacted}\n` +
                        `│ 🛡️ *Msg Récupérés*   : ${botStats.deletedRecovered}\n` +
                        `│ 👁️ *Vues Uniques*    : ${botStats.vvRecovered}\n` +
                        `│\n` +
                        `│ 📅 *Aujourd'hui*   : ${todayTotal} _(${todayKey})_\n` +
                        `│\n` +
                        `│ 🔥 *TOP ACTIFS* :\n` +
                        `${topUsers || "│ (Aucune donnée)"}\n` +
                        `│\n` +
                        `│ _Détail :_ ${currentPrefix}dazstats jour | semaine\n` +
                        `╰──────────────⬣`;
                    await socket.sendMessage(targetChat, { text: statsMsg }, { quoted: msg });
                } else if (cmdName === 'dazantionly') {
                    const action = textLower.split(/\s+/)[1];
                    const target = textLower.split(/\s+/)[2];
                    
                    if (!action) {
                        const list = antiDelete.getFocusList().join(', ') || "Aucun";
                        return await socket.sendMessage(targetChat, { text: `🛡️ *Focus Anti-Delete*\n\nUsage:\n- ${currentPrefix}dazantionly add [num/here]\n- ${currentPrefix}dazantionly remove [num/here]\n- ${currentPrefix}dazantionly list\n- ${currentPrefix}dazantionly off\n\nCibles actuelles: ${list}` }, { quoted: msg });
                    }

                    if (action === 'off') {
                        antiDelete.clearFocus();
                        await socket.sendMessage(targetChat, { text: `✅ Focus Anti-Delete désactivé.` }, { quoted: msg });
                    } else if (action === 'list') {
                        const list = antiDelete.getFocusList().map(j => `• ${j}`).join('\n') || "Aucune cible.";
                        await socket.sendMessage(targetChat, { text: `📋 *Cibles Anti-Delete :*\n${list}` }, { quoted: msg });
                    } else if (action === 'add' || action === 'remove') {
                        if (!target) return await socket.sendMessage(targetChat, { text: `❌ Spécifiez un numéro ou 'here'.` }, { quoted: msg });
                        
                        let jidToProcess = target === 'here' ? remoteJid : target.replace(/\D/g, '');
                        if (jidToProcess.length < 5) return await socket.sendMessage(targetChat, { text: `❌ Cible invalide.` }, { quoted: msg });

                        if (action === 'add') {
                            antiDelete.addFocus(jidToProcess);
                            config.antiDeleteEnabled = true;
                            await socket.sendMessage(targetChat, { text: `✅ Cible ajoutée au focus Anti-Delete.` }, { quoted: msg });
                        } else {
                            antiDelete.removeFocus(jidToProcess);
                            await socket.sendMessage(targetChat, { text: `✅ Cible retirée du focus Anti-Delete.` }, { quoted: msg });
                        }
                    }
                } else if (cmdName === 'planstatus' || cmdName === 'ps' || cmdName === 'planmsg' || cmdName === 'pm') {
                    const contextInfo = msg.message.extendedTextMessage?.contextInfo;
                    const quoted = contextInfo?.quotedMessage;
                    const isMsg = (cmdName === 'planmsg' || cmdName === 'pm');

                    // Reconstruit l'input temporel. Le dernier token d'un planmsg est
                    // le numéro destinataire, donc on l'exclut. planstatus consomme
                    // tout le reste comme date/heure (accepte HH:MM, JJ/MM HH:MM,
                    // ou JJ/MM/AAAA HH:MM).
                    const tokens = textContent.trim().split(/\s+/).slice(1);
                    let targetToken = null;
                    let scheduleTokens = tokens;
                    if (isMsg && tokens.length > 0) {
                        const last = tokens[tokens.length - 1];
                        if (!/^\d{1,2}:\d{2}$/.test(last) && !/^\d{1,2}\/\d{1,2}(\/\d{2,4})?$/.test(last)) {
                            targetToken = last;
                            scheduleTokens = tokens.slice(0, -1);
                        }
                    }
                    const scheduleInput = scheduleTokens.join(' ');

                    const parsed = scheduler.parseSchedule(scheduleInput);
                    if (parsed.error) {
                        return await socket.sendMessage(targetChat, { text: `❌ ${parsed.error}\n\nExemples :\n- ${currentPrefix}${cmdName} 14:30\n- ${currentPrefix}${cmdName} 25/12 09:00${isMsg ? ' 22955724800' : ''}\n- ${currentPrefix}${cmdName} 25/12/2026 09:00${isMsg ? ' 22955724800' : ''}` }, { quoted: msg });
                    }

                    if (!quoted) {
                        return await socket.sendMessage(targetChat, { text: `❌ Répondez au message (texte, photo, vidéo, audio) que vous souhaitez programmer.` }, { quoted: msg });
                    }

                    // Déterminer le type de message
                    let mediaType = Object.keys(quoted)[0];
                    if (['viewOnceMessageV2', 'viewOnceMessage', 'viewOnceMessageV2Extension'].includes(mediaType)) {
                        mediaType = Object.keys(quoted[mediaType].message)[0];
                    }

                    let messageToPlan = {};
                    if (mediaType === 'conversation') {
                        messageToPlan = { text: quoted.conversation };
                    } else if (mediaType === 'extendedTextMessage') {
                        messageToPlan = { text: quoted.extendedTextMessage.text };
                    } else if (mediaType === 'imageMessage') {
                        const buffer = await downloadMediaMessage({ message: quoted }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                        messageToPlan = { image: buffer, caption: quoted.imageMessage.caption || "" };
                    } else if (mediaType === 'videoMessage') {
                        const buffer = await downloadMediaMessage({ message: quoted }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                        messageToPlan = { video: buffer, caption: quoted.videoMessage.caption || "" };
                    } else if (mediaType === 'audioMessage') {
                        const buffer = await downloadMediaMessage({ message: quoted }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                        messageToPlan = { audio: buffer, mimetype: quoted.audioMessage.mimetype, ptt: quoted.audioMessage.ptt };
                    } else {
                        return await socket.sendMessage(targetChat, { text: `❌ Type de message non supporté pour la programmation : ${mediaType}` }, { quoted: msg });
                    }

                    if (!isMsg) {
                        const entry = scheduler.addTask({
                            type: 'status',
                            ts: parsed.ts,
                            label: parsed.label,
                            message: messageToPlan
                        });
                        await socket.sendMessage(targetChat, { text: `✅ Statut programmé pour *${parsed.label}* (tâche #${entry.id}).` }, { quoted: msg });
                    } else {
                        const target = targetToken || (socket.user.id.split(':')[0]);
                        const cleanTarget = target.includes('@') ? target : (target.replace(/\D/g, '') + '@s.whatsapp.net');

                        const entry = scheduler.addTask({
                            type: 'message',
                            ts: parsed.ts,
                            label: parsed.label,
                            target: cleanTarget,
                            message: messageToPlan
                        });
                        await socket.sendMessage(targetChat, { text: `✅ Message programmé pour *${parsed.label}* vers ${cleanTarget} (tâche #${entry.id}).` }, { quoted: msg });
                    }
                } else if (cmdName === 'planlist' || cmdName === 'pl') {
                    const tasks = scheduler.listTasks();
                    if (tasks.length === 0) {
                        return await socket.sendMessage(targetChat, { text: `📭 Aucune tâche programmée.` }, { quoted: msg });
                    }
                    const rows = tasks.map(t => {
                        const typeLbl = t.type === 'status' ? '📢 Statut' : `💬 → ${t.target || '?'}`;
                        return `#${t.id} • ${t.label} • ${typeLbl}`;
                    }).join('\n');
                    await socket.sendMessage(targetChat, { text: `⏰ *Tâches programmées* (${tasks.length})\n\n${rows}\n\nPour annuler : ${currentPrefix}plancancel <id>` }, { quoted: msg });
                } else if (cmdName === 'plancancel' || cmdName === 'pc') {
                    const idArg = textLower.split(/\s+/)[1];
                    if (!idArg) return await socket.sendMessage(targetChat, { text: `❌ Spécifie l'id (ex: ${currentPrefix}plancancel 3). Liste avec ${currentPrefix}planlist.` }, { quoted: msg });
                    const removed = scheduler.cancelTask(idArg);
                    if (!removed) return await socket.sendMessage(targetChat, { text: `❌ Tâche #${idArg} introuvable.` }, { quoted: msg });
                    await socket.sendMessage(targetChat, { text: `🗑️ Tâche #${removed.id} (${removed.type} - ${removed.label}) annulée.` }, { quoted: msg });
                } else if (cmdName === 'planreset') {
                    const count = scheduler.clearTasks();
                    await socket.sendMessage(targetChat, { text: `🧹 ${count} tâche(s) supprimée(s).` }, { quoted: msg });
                } else if (cmdName === 'dazconnect') {
                    const arg = (textLower.split(/\s+/)[1] || '').trim();
                    if (arg === 'on') {
                        config.sendWelcomeMessage = true;
                        await socket.sendMessage(targetChat, { text: `✅ Message de connexion activé.` }, { quoted: msg });
                    } else if (arg === 'off') {
                        config.sendWelcomeMessage = false;
                        await socket.sendMessage(targetChat, { text: `❌ Message de connexion désactivé.` }, { quoted: msg });
                    } else {
                        // Pas d'argument OU `show` : on (ré)envoie la bannière
                        // dans le chat courant pour prouver que le bot est connecté.
                        try {
                            await sendConnectBanner(socket, targetChat);
                        } catch (e) {
                            await socket.sendMessage(targetChat, { text: `❌ Envoi bannière échoué: ${e.message}` }, { quoted: msg });
                        }
                    }
                } else if (cmdName === 'setprefix') {
                    const newPrefix = textArgs.split(/\s+/)[0];
                    if (newPrefix && /^[^\s"'\\]{1,3}$/.test(newPrefix)) {
                        config.prefix = newPrefix;
                        await socket.sendMessage(targetChat, { text: `✅ Préfixe changé pour '${newPrefix}'.` }, { quoted: msg });
                    } else {
                        await socket.sendMessage(targetChat, { text: `❌ Préfixe invalide (1 à 3 caractères, sans espace ni guillemet). Ex: ${currentPrefix}setprefix !` }, { quoted: msg });
                    }
                } else if (cmdName === 'tagall') {
                    await tagAll.executeTagAll(socket, msg);
                } else if (cmdName === 'ss') {
                    await screenshot.executeScreenshot(socket, msg);
                } else if (cmdName === 'fb' || cmdName === 'facebook' || cmdName === 'fbdl') {
                    await facebook.executeFacebook(socket, msg);
                } else if (cmdName === 'tiktok' || cmdName === 'tt' || cmdName === 'ttk' || cmdName === 'daztiktok') {
                    await tiktok.executeTikTok(socket, msg, { prefix: currentPrefix });
                } else if (cmdName === 'host') {
                    await hostCmd.executeHost(socket, msg, config);
                } else if (cmdName === 'pair') {
                    // ?pair qr → génère et envoie un PNG du dernier QR de pairing
                    // disponible. Pratique pour le propriétaire : quand le bot se
                    // déconnecte et réclame un nouveau pairing, Baileys émet un
                    // QR toutes les ~20s sur `connection.update`, qu'on persiste
                    // en `pairing_qr.png` via `qrencode`. Ici on lit ce PNG et on
                    // l'envoie au chat d'appel. Owner-only pour éviter toute fuite
                    // de QR à un tiers.
                    if (!isOwner) {
                        await socket.sendMessage(targetChat, { text: `🔒 Commande réservée au propriétaire.` }, { quoted: msg });
                        return;
                    }
                    const sub = (textLower.split(/\s+/)[1] || '').trim();
                    if (sub && sub !== 'qr') {
                        await socket.sendMessage(targetChat, { text:
`❓ *Usage :* ${currentPrefix}pair qr
_Génère un QR code (PNG) pour appairer un nouvel appareil WhatsApp au bot._` }, { quoted: msg });
                        return;
                    }
                    const pngPath = require('path').join(__dirname, 'pairing_qr.png');
                    const rawPath = require('path').join(__dirname, 'pairing_qr.txt');
                    const fs = require('fs');

                    // Cas 1 : PNG déjà présent sur disque → on l'envoie directement.
                    // Avertit l'owner si le QR est vieux (>5 min) car il a pu
                    // expirer côté WhatsApp (rotation ~20s).
                    if (fs.existsSync(pngPath)) {
                        const stat = fs.statSync(pngPath);
                        const ageSec = Math.floor((Date.now() - stat.mtimeMs) / 1000);
                        const ageLabel = ageSec < 60 ? `${ageSec}s`
                            : ageSec < 3600 ? `${Math.floor(ageSec / 60)}min ${ageSec % 60}s`
                            : `${Math.floor(ageSec / 3600)}h`;
                        const warn = ageSec > 300
                            ? `\n\n⚠️ Ce QR a *${ageLabel}* — il a probablement expiré (WhatsApp les tourne toutes les ~20s). Si le scan échoue, attends qu'un nouveau QR soit émis (déconnecte puis ${currentPrefix}pair qr à nouveau).`
                            : `\n\n⏱️ _QR frais de ${ageLabel}._`;
                        try {
                            await socket.sendMessage(targetChat, {
                                image: fs.readFileSync(pngPath),
                                caption:
`📱 *QR Code de pairing WhatsApp*

_Scanne ce QR depuis_ :
WhatsApp → Paramètres → Appareils liés → Lier un appareil${warn}`,
                            }, { quoted: msg });
                        } catch (e) {
                            await socket.sendMessage(targetChat, { text: `❌ Erreur envoi du PNG : ${e.message}\n\n📁 Fichier : \`${pngPath}\`` }, { quoted: msg });
                        }
                        return;
                    }

                    // Cas 2 : pas de PNG mais on a une string QR en mémoire
                    // (p.ex. qrencode pas installé ou job async pas fini). On
                    // tente une régénération synchrone.
                    if (lastQrString) {
                        try {
                            fs.writeFileSync(rawPath, lastQrString, { mode: 0o600 });
                            try { fs.unlinkSync(rawPath); } catch (_) {} // usage unique
                            const { execFileSync } = require('child_process');
                            execFileSync('qrencode', ['-o', pngPath, '-s', '10', '-m', '3', '-t', 'PNG'], { input: lastQrString });
                            await socket.sendMessage(targetChat, {
                                image: fs.readFileSync(pngPath),
                                caption:
`📱 *QR Code de pairing WhatsApp* (régénéré)

_Scanne depuis_ : WhatsApp → Paramètres → Appareils liés → Lier un appareil.`,
                            }, { quoted: msg });
                        } catch (e) {
                            await socket.sendMessage(targetChat, { text: `❌ Impossible de générer le PNG : ${e.message}\n\n_Raw QR :_\n\`\`\`${lastQrString.slice(0, 200)}...\`\`\`\n\n_Installe \`qrencode\` sur le serveur :_\n\`sudo apt-get install -y qrencode\`` }, { quoted: msg });
                        }
                        return;
                    }

                    // Cas 3 : pas de QR du tout → le bot est connecté et WA
                    // n'émet pas de QR tant qu'une session est valide.
                    await socket.sendMessage(targetChat, { text:
`ℹ️ *Aucun QR de pairing disponible.*

Le bot est actuellement connecté à WhatsApp — WhatsApp n'émet des QR codes que lorsqu'une nouvelle session est en cours de pairing. Pour forcer la génération :

1. Déconnecte l'appareil actuel (WhatsApp → Appareils liés → Déconnecter).
2. Le bot redémarrera et émettra un QR dans les secondes qui suivent.
3. Fait \`${currentPrefix}pair qr\` à nouveau pour recevoir le PNG ici.` }, { quoted: msg });
                    return;
                } else if (cmdName === 'antidelete') {
                    const parts = textLower.split(/\s+/);
                    const arg = parts[1];
                    const sub = parts[2];

                    // ?antidelete skip add|remove|list|clear <groupJid>
                    // Gère la skip-list config.antiDeleteSkipGroups (groupes
                    // dont on ignore les suppressions). On opère en JID brut
                    // car `<chiffres>@g.us` est sensible à la casse et doit
                    // matcher exactement cached.chat.
                    if (arg === 'skip') {
                        if (!Array.isArray(config.antiDeleteSkipGroups)) {
                            config.antiDeleteSkipGroups = [];
                        }
                        // On relit l'argument "sub" depuis le texte brut pour
                        // préserver la casse du JID (textLower casserait sinon
                        // les parties majuscules potentielles — même si @g.us
                        // est minuscule, défensif pour le futur).
                        // IMPORTANT : trim() avant split, sinon un espace en tête
                        // produit un premier élément vide et décale tous les
                        // indices (textLower = textContent.trim().toLowerCase()
                        // donc `parts` est aligné alors que rawParts ne l'est
                        // pas si on skip le trim).
                        const rawParts = textContent.trim().split(/\s+/);
                        const rawJid = (rawParts[3] || '').trim();

                        if (sub === 'add') {
                            if (!rawJid) {
                                await socket.sendMessage(targetChat, { text:
`❓ *Usage :* ${currentPrefix}antidelete skip add <groupJid>
_Ex :_ ${currentPrefix}antidelete skip add 120363123456789012@g.us

_Astuce : un JID de groupe apparaît dans les rapports anti-delete (\`Chat JID\`) ou peut être récupéré en écrivant \`${currentPrefix}dazconnect show\` dans le groupe concerné._` }, { quoted: msg });
                                return;
                            }
                            const jid = rawJid.endsWith('@g.us') ? rawJid : `${rawJid.replace(/@.*$/, '')}@g.us`;
                            if (!config.antiDeleteSkipGroups.includes(jid)) {
                                config.antiDeleteSkipGroups.push(jid);
                            }
                            await socket.sendMessage(targetChat, { text: `🙈 Groupe ignoré ajouté : \`${jid}\`\n_Les messages supprimés dans ce groupe ne seront plus récupérés (${config.antiDeleteSkipGroups.length} groupe(s) en skip-list)._` }, { quoted: msg });
                            return;
                        }
                        if (sub === 'remove' || sub === 'rm' || sub === 'del') {
                            if (!rawJid) {
                                await socket.sendMessage(targetChat, { text: `❓ Usage : ${currentPrefix}antidelete skip remove <groupJid>` }, { quoted: msg });
                                return;
                            }
                            const jid = rawJid.endsWith('@g.us') ? rawJid : `${rawJid.replace(/@.*$/, '')}@g.us`;
                            const before = config.antiDeleteSkipGroups.length;
                            config.antiDeleteSkipGroups = config.antiDeleteSkipGroups.filter(j => j !== jid);
                            const removed = before - config.antiDeleteSkipGroups.length;
                            await socket.sendMessage(targetChat, { text: removed
                                ? `✅ Groupe retiré de la skip-list : \`${jid}\`\n_Les suppressions y seront à nouveau récupérées._`
                                : `ℹ️ Ce JID n'était pas dans la skip-list.` }, { quoted: msg });
                            return;
                        }
                        if (sub === 'clear' || sub === 'reset') {
                            const n = config.antiDeleteSkipGroups.length;
                            config.antiDeleteSkipGroups = [];
                            await socket.sendMessage(targetChat, { text: `🧹 Skip-list vidée (${n} groupe(s) retiré(s)).` }, { quoted: msg });
                            return;
                        }
                        // list (ou pas d'arg) → affiche la liste
                        if (!config.antiDeleteSkipGroups.length) {
                            await socket.sendMessage(targetChat, { text:
`📋 *Skip-list anti-delete* : vide
_Aucun groupe ignoré — toutes les suppressions sont récupérées._

_Usage :_
• ${currentPrefix}antidelete skip add <groupJid>
• ${currentPrefix}antidelete skip remove <groupJid>
• ${currentPrefix}antidelete skip list
• ${currentPrefix}antidelete skip clear` }, { quoted: msg });
                        } else {
                            const lines = config.antiDeleteSkipGroups.map((j, i) => `  ${i + 1}. \`${j}\``).join('\n');
                            await socket.sendMessage(targetChat, { text:
`🙈 *Groupes ignorés (skip-list)* — ${config.antiDeleteSkipGroups.length}

${lines}

_Retirer :_ ${currentPrefix}antidelete skip remove <jid>
_Vider :_ ${currentPrefix}antidelete skip clear` }, { quoted: msg });
                        }
                        return;
                    }

                    // ?antidelete statut on|off → toggle uniquement la récup
                    // des statuts. Les messages privés/groupes restent inchangés.
                    // Alias acceptés : statut, status, statuts.
                    if (arg === 'statut' || arg === 'status' || arg === 'statuts') {
                        if (sub === 'on') {
                            config.antiDeleteStatusEnabled = true;
                            await socket.sendMessage(targetChat, { text: `✅ Récupération des *statuts supprimés* : ON\n_Les messages privés/groupes gardent leur état actuel : ${config.antiDeleteEnabled ? 'ON' : 'OFF'}._` }, { quoted: msg });
                        } else if (sub === 'off') {
                            config.antiDeleteStatusEnabled = false;
                            await socket.sendMessage(targetChat, { text: `❌ Récupération des *statuts supprimés* : OFF\n_Les messages privés/groupes restent : ${config.antiDeleteEnabled ? 'ON' : 'OFF'}._` }, { quoted: msg });
                        } else {
                            await socket.sendMessage(targetChat, { text: `📊 Statuts supprimés : ${config.antiDeleteStatusEnabled === false ? 'OFF ❌' : 'ON ✅'}\n\n_Usage :_ ${currentPrefix}antidelete statut on|off` }, { quoted: msg });
                        }
                        return;
                    }

                    if (arg === 'on') {
                        config.antiDeleteEnabled = true;
                        config.antiDeleteStatusEnabled = true;
                        await socket.sendMessage(targetChat, { text: `✅ Anti-Delete activé (messages + statuts).` }, { quoted: msg });
                    } else if (arg === 'off') {
                        config.antiDeleteEnabled = false;
                        config.antiDeleteStatusEnabled = false;
                        await socket.sendMessage(targetChat, { text: `❌ Anti-Delete désactivé (messages + statuts).` }, { quoted: msg });
                    } else {
                        // Pas d'argument ou 'status' → affiche les deux toggles.
                        const msgOn = config.antiDeleteEnabled ? 'ON ✅' : 'OFF ❌';
                        const statOn = (config.antiDeleteStatusEnabled !== false) ? 'ON ✅' : 'OFF ❌';
                        const skipCount = Array.isArray(config.antiDeleteSkipGroups) ? config.antiDeleteSkipGroups.length : 0;
                        await socket.sendMessage(targetChat, { text:
`🛡️ *Anti-Delete — état*

• 💬 Messages privés / groupes : *${msgOn}*
• 📸 Statuts supprimés         : *${statOn}*
• 🙈 Groupes ignorés           : *${skipCount}*

_Usage :_
• ${currentPrefix}antidelete on|off           _tout activer / désactiver_
• ${currentPrefix}antidelete statut on|off    _statuts uniquement_
• ${currentPrefix}antidelete skip add|remove|list|clear <groupJid>` }, { quoted: msg });
                    }
                } else if (cmdName === 'dazai') {
                    const arg = (textLower.split(/\s+/)[1] || '').trim();
                    if (arg === 'on') {
                        if (!aiService) {
                            await socket.sendMessage(targetChat, { text: `❌ IA non initialisée. Ajoute \`GEMINI_API_KEY\` (ou \`OPENROUTER_API_KEY\` / \`OPENAI_API_KEY\`) dans \`.env\` puis redémarre.` }, { quoted: msg });
                        } else {
                            config.aiAutoReply = true;
                            saveAIConfig({ aiAutoReply: true });
                            await socket.sendMessage(targetChat, { text: `🤖 *Chatbot IA : ACTIVÉ*\n\nLes messages privés non-commandes recevront une réponse automatique (mimique de ta personnalité, via ${aiService.provider}).` }, { quoted: msg });
                        }
                    } else if (arg === 'off') {
                        config.aiAutoReply = false;
                        saveAIConfig({ aiAutoReply: false });
                        await socket.sendMessage(targetChat, { text: `🤖 *Chatbot IA : DÉSACTIVÉ*` }, { quoted: msg });
                    } else if (arg === 'clear') {
                        const scope = (textLower.split(/\s+/)[2] || '').trim();
                        if (scope === 'all') {
                            if (aiService) aiService.clearHistory();
                            await socket.sendMessage(targetChat, { text: `🧹 Historique IA vidé (tous les contacts).` }, { quoted: msg });
                        } else {
                            // L'historique IA est clé par remoteJid pour les
                            // chats privés, mais par `${remoteJid}:${participantJid}`
                            // dans les groupes — un simple delete(remoteJid) ne
                            // matcherait rien. Donc : groupes → clearHistoryByPrefix,
                            // privés → clearHistory direct.
                            let cleared = 0;
                            if (aiService) {
                                if (remoteJid.endsWith('@g.us')) {
                                    cleared = aiService.clearHistoryByPrefix(remoteJid);
                                } else {
                                    cleared = aiService.history.has(remoteJid) ? 1 : 0;
                                    aiService.clearHistory(remoteJid);
                                }
                            }
                            await socket.sendMessage(targetChat, { text: `🧹 Historique IA vidé pour cette conversation (${cleared} thread${cleared === 1 ? '' : 's'}).` }, { quoted: msg });
                        }
                    } else if (arg === 'stats') {
                        if (!aiService) {
                            await socket.sendMessage(targetChat, { text: `❌ IA non initialisée.` }, { quoted: msg });
                        } else {
                            const s = aiService.getStats();
                            await socket.sendMessage(targetChat, { text: `📊 *Stats Chatbot IA*\n\n- État : ${config.aiAutoReply ? '🟢 ON' : '🔴 OFF'}\n- Provider : ${s.provider}\n- Modèle : ${s.model}\n- Conversations en mémoire : ${s.activeConversations}\n- Messages en mémoire : ${s.totalMessages}\n- Réponse aux groupes : ${config.aiRespondToGroups ? 'oui' : 'non'}` }, { quoted: msg });
                        }
                    } else if (arg === 'contacts' || arg === 'who' || arg === 'list') {
                        // Liste des contacts avec qui le bot IA discute actuellement.
                        // Les clés de aiSharedHistory sont :
                        //   - privé : `XXXXX@s.whatsapp.net` (ou `@lid`)
                        //   - groupe : `group@g.us:participant@s.whatsapp.net`
                        const entries = Array.from(aiSharedHistory.entries());
                        if (!entries.length) {
                            await socket.sendMessage(targetChat, { text: `🤖 *Contacts IA actifs*\n\n_Aucune conversation en mémoire._\n\nLe bot n'a encore répondu à personne (ou les historiques ont été vidés).` }, { quoted: msg });
                        } else {
                            // On regroupe par contact humain (pas par thread) :
                            // pour un groupe, plusieurs participants → plusieurs threads,
                            // mais on les affiche séparément pour garder la granularité.
                            const lines = entries.map(([key, hist]) => {
                                const msgs = Array.isArray(hist) ? hist.length : 0;
                                let label;
                                if (key.includes(':')) {
                                    const [gjid, pjid] = key.split(':');
                                    const gnum = gjid.split('@')[0];
                                    const pnum = (pjid || '').split('@')[0];
                                    label = `👥 ${pnum} _(groupe ${gnum.slice(0, 12)}…)_`;
                                } else {
                                    const num = key.split('@')[0];
                                    const type = key.endsWith('@g.us') ? '👥' : '💬';
                                    label = `${type} +${num}`;
                                }
                                return `• ${label} — ${msgs} msg${msgs > 1 ? 's' : ''}`;
                            });
                            // Tri par nombre de messages décroissant (plus actifs en haut)
                            const sorted = lines.sort((a, b) => {
                                const na = parseInt(a.match(/(\d+) msg/)?.[1] || '0', 10);
                                const nb = parseInt(b.match(/(\d+) msg/)?.[1] || '0', 10);
                                return nb - na;
                            });
                            const total = entries.reduce((s, [, h]) => s + (Array.isArray(h) ? h.length : 0), 0);
                            // WhatsApp limite ~4096 chars par message — si > 40 contacts on tronque.
                            const shown = sorted.slice(0, 40).join('\n');
                            const more = sorted.length > 40 ? `\n… _(+${sorted.length - 40} autres conversations)_` : '';
                            await socket.sendMessage(targetChat, { text: `🤖 *Contacts IA actifs* (${entries.length} conversation${entries.length > 1 ? 's' : ''}, ${total} messages)\n\n${shown}${more}\n\n_Pour vider tout :_ ${currentPrefix}dazai clear all\n_Pour vider cette convo :_ ${currentPrefix}dazai clear` }, { quoted: msg });
                        }
                    } else if (arg === 'model') {
                        const newModel = textArgs.split(/\s+/).slice(1).join(' ').trim();
                        if (!newModel) {
                            await socket.sendMessage(targetChat, { text: `❌ Usage : ${currentPrefix}dazai model <nom>\nEx: ${currentPrefix}dazai model openai/gpt-4o-mini` }, { quoted: msg });
                        } else {
                            config.aiModel = newModel;
                            if (aiService) aiService.config.aiModel = newModel;
                            aiErrorsNotified.clear();
                            saveAIConfig({ aiModel: newModel });
                            await socket.sendMessage(targetChat, { text: `✅ Modèle IA → ${newModel}` }, { quoted: msg });
                        }
                    } else if (arg === 'models') {
                        const target = (textLower.split(/\s+/)[2] || '').trim();
                        const provider = target || (aiService ? aiService.provider : (config.aiProvider || 'openai'));
                        if (target && !SUPPORTED_PROVIDERS.includes(provider)) {
                            await socket.sendMessage(targetChat, { text: `❌ Provider inconnu : \`${provider}\`.\nValides : ${SUPPORTED_PROVIDERS.join(', ')}.` }, { quoted: msg });
                        } else {
                            const suggestions = MODEL_SUGGESTIONS[provider] || [];
                            const currentProvider = aiService ? aiService.provider : config.aiProvider;
                            const currentMarker = provider === currentProvider ? ' (actuel)' : '';
                            const lines = suggestions.length
                                ? suggestions.map((m) => `• ${m}`).join('\n')
                                : `_(Aucune suggestion de modèle pour ${provider})_`;
                            await socket.sendMessage(targetChat, { text:
`🧠 *Modèles disponibles* pour *${provider}${currentMarker}*

${lines}

_Usage :_
• ${currentPrefix}dazai model <nom>
• ${currentPrefix}dazai models ${target ? '<provider>' : ''}`
                            }, { quoted: msg });
                        }
                    } else if (arg === 'reload') {
                        // Recharger personality.json sur TOUS les providers du pool,
                        // pas juste le primaire. Sinon un provider de fallback
                        // appelé après le reload enverrait encore l'ancien prompt.
                        let n = 0;
                        for (const svc of aiPool.values()) {
                            svc.reloadPersonality();
                            n++;
                        }
                        await socket.sendMessage(targetChat, { text: `🔄 Personnalité rechargée depuis personality.json (${n} provider${n === 1 ? '' : 's'}).` }, { quoted: msg });
                    } else if (arg === 'provider') {
                        // ?dazai provider             → affiche primaire + chaîne
                        // ?dazai provider <nom>       → bascule le primaire
                        const target = (textLower.split(/\s+/)[2] || '').trim();
                        if (!target) {
                            const available = SUPPORTED_PROVIDERS.map(p => {
                                const ok = initProvider(p) !== null;
                                const mark = p === (aiService && aiService.provider) ? ' ⭐' : '';
                                return `  ${ok ? '🟢' : '⚪'} ${p}${mark}${ok ? '' : `  (clé ${envKeyForProvider(p)} absente)`}`;
                            }).join('\n');
                            await socket.sendMessage(targetChat, { text: `🤖 *Provider IA*\n\nPrimaire : *${aiService ? aiService.provider : '(aucun)'}*\nChaîne fallback : ${aiChain.join(' → ') || '(vide)'}\n\n*Disponibles :*\n${available}\n\n_Usage :_ ${currentPrefix}dazai provider <nom>` }, { quoted: msg });
                        } else if (!SUPPORTED_PROVIDERS.includes(target)) {
                            await socket.sendMessage(targetChat, { text: `❌ Provider inconnu : \`${target}\`.\nValides : ${SUPPORTED_PROVIDERS.join(', ')}.` }, { quoted: msg });
                        } else {
                            const svc = initProvider(target);
                            if (!svc) {
                                await socket.sendMessage(targetChat, { text: `❌ Provider ${target} non disponible — renseigne ${envKeyForProvider(target)} dans .env puis redémarre.` }, { quoted: msg });
                            } else {
                                config.aiProvider = target;
                                config.aiModel = '';
                                aiService = svc;
                                aiChain = buildDefaultChain();
                                aiErrorsNotified.clear();
                                saveAIConfig({ aiProvider: target, aiModel: '' });
                                await socket.sendMessage(targetChat, { text: `✅ Provider primaire → *${target}* (${svc._currentModel()})\nChaîne fallback : ${aiChain.join(' → ')}` }, { quoted: msg });
                            }
                        }
                    } else if (arg === 'chain') {
                        // ?dazai chain                       → affiche la chaîne
                        // ?dazai chain gemini groq cerebras  → fixe la chaîne
                        // ?dazai chain reset                 → reconstruit la chaîne auto
                        const parts = textLower.split(/\s+/).slice(2).filter(Boolean);
                        if (!parts.length) {
                            await socket.sendMessage(targetChat, { text: `🔗 *Chaîne fallback*\n${aiChain.length ? aiChain.map((p, i) => `${i + 1}. ${p}`).join('\n') : '_(vide)_'}\n\n_Usage :_\n- ${currentPrefix}dazai chain <p1> <p2>...   (ex: ${currentPrefix}dazai chain gemini groq cerebras)\n- ${currentPrefix}dazai chain reset` }, { quoted: msg });
                        } else if (parts.length === 1 && parts[0] === 'reset') {
                            aiChain = buildDefaultChain();
                            await socket.sendMessage(targetChat, { text: `🔗 Chaîne réinitialisée : ${aiChain.join(' → ') || '(vide)'}` }, { quoted: msg });
                        } else {
                            const invalid = parts.filter(p => !SUPPORTED_PROVIDERS.includes(p));
                            if (invalid.length) {
                                await socket.sendMessage(targetChat, { text: `❌ Providers inconnus : ${invalid.join(', ')}.\nValides : ${SUPPORTED_PROVIDERS.join(', ')}.` }, { quoted: msg });
                            } else {
                                const usable = parts.filter(p => initProvider(p) !== null);
                                const missing = parts.filter(p => initProvider(p) === null);
                                if (!usable.length) {
                                    await socket.sendMessage(targetChat, { text: `❌ Aucun des providers listés n'a de clé dans .env.` }, { quoted: msg });
                                } else {
                                    aiChain = usable;
                                    const warn = missing.length ? `\n⚠️ Ignorés (pas de clé) : ${missing.join(', ')}` : '';
                                    await socket.sendMessage(targetChat, { text: `🔗 Chaîne fallback → ${aiChain.join(' → ')}${warn}` }, { quoted: msg });
                                }
                            }
                        }
                    } else if (arg === 'key' || arg === 'keys' || arg === 'apikey' || arg === 'setkey') {
                        // ?dazai key                        → liste les clés (masquées)
                        // ?dazai key set <provider> <clé>   → écrit dans .env + init runtime
                        // ?dazai key remove <provider>      → supprime de .env + du pool
                        //
                        // Les clés ne sont JAMAIS renvoyées en clair dans le chat :
                        // on masque `sk-…last4`. On persiste dans `.env` (ligne
                        // `KEY=valeur` préservée parmi les autres) pour survivre à
                        // un redémarrage et on recharge immédiatement le provider
                        // pour qu'il soit dispo dans la chaîne sans reboot.
                        const rawTokens = textArgs.trim().split(/\s+/);
                        // rawTokens[0] = "key" (mot après la cmd), donc on décale.
                        const action = (rawTokens[1] || '').toLowerCase();
                        const provTarget = (rawTokens[2] || '').toLowerCase();
                        // Pour `set`, la clé peut contenir n'importe quoi sauf des
                        // espaces — on la reprend telle quelle depuis l'input
                        // original (textContent, sensible à la casse) après les
                        // 4 premiers tokens : "<préfixe>dazai key set <provider>".
                        // Skipper 3 tokens inclurait le nom du provider dans la
                        // clé et corromprait la valeur stockée dans .env.
                        const originalTokens = textContent.trim().split(/\s+/);
                        const keyValue = originalTokens.slice(4).join(' ').trim();

                        const maskKey = (k) => {
                            if (!k) return '(aucune)';
                            if (k.length <= 8) return '•'.repeat(k.length);
                            return `${k.slice(0, 4)}…${k.slice(-4)}`;
                        };

                        const envPath = path.resolve(__dirname, '.env');
                        const readEnv = () => {
                            try { return fs.readFileSync(envPath, 'utf8'); } catch { return ''; }
                        };
                        // Écrit (ou supprime si value === null) la ligne `NAME=...`
                        // en préservant l'ordre et les lignes des autres clés. Si
                        // la clé existe déjà, on remplace sa valeur sur place.
                        const writeEnvKey = (name, value) => {
                            const current = readEnv();
                            const lines = current.length ? current.split(/\r?\n/) : [];
                            let found = false;
                            const out = [];
                            for (const line of lines) {
                                const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
                                if (m && m[1] === name) {
                                    found = true;
                                    if (value !== null) out.push(`${name}=${value}`);
                                    continue; // si null, on skip (= suppression)
                                }
                                out.push(line);
                            }
                            if (!found && value !== null) out.push(`${name}=${value}`);
                            // Nettoie les lignes vides finales et normalise fin de fichier.
                            while (out.length && out[out.length - 1].trim() === '') out.pop();
                            fs.writeFileSync(envPath, out.join('\n') + '\n', { mode: 0o600 });
                        };

                        const reinitProvider = (name) => {
                            // Un provider peut déjà être dans le pool avec une
                            // ancienne clé : on le vire pour forcer `initProvider`
                            // à reconstruire un AIService avec la nouvelle env.
                            aiPool.delete(name);
                            return initProvider(name);
                        };

                        if (action === 'list' || !action) {
                            const lines = SUPPORTED_PROVIDERS.map(p => {
                                const found = readProviderEnv(p);
                                const dot = found.value ? '🟢' : '⚫';
                                const inPool = aiPool.has(p);
                                const tag = aiService && aiService.provider === p ? '  ⭐ actif' : (inPool ? '  (pool)' : '');
                                return `${dot} *${p}* · \`${found.name}\` = ${maskKey(found.value)}${tag}`;
                            }).join('\n');
                            await socket.sendMessage(targetChat, { text: `🔐 *Clés API chatbot*\n\n${lines}\n\n*Usage*\n• ${currentPrefix}dazai key set <provider> <clé>\n• ${currentPrefix}dazai key remove <provider>\n\n_Providers :_ ${SUPPORTED_PROVIDERS.join(', ')}` }, { quoted: msg });
                        } else if (action === 'set') {
                            if (!SUPPORTED_PROVIDERS.includes(provTarget)) {
                                await socket.sendMessage(targetChat, { text: `❌ Provider inconnu : \`${provTarget}\`.\nValides : ${SUPPORTED_PROVIDERS.join(', ')}.` }, { quoted: msg });
                            } else if (!keyValue) {
                                await socket.sendMessage(targetChat, { text: `❌ Clé manquante.\nUsage : ${currentPrefix}dazai key set ${provTarget} <clé>` }, { quoted: msg });
                            } else {
                                const envName = envKeyForProvider(provTarget);
                                try {
                                    writeEnvKey(envName, keyValue);
                                    process.env[envName] = keyValue;
                                    const svc = reinitProvider(provTarget);
                                    aiChain = buildDefaultChain();
                                    // Promotion auto : si on n'avait pas de primaire,
                                    // le nouveau provider en devient un.
                                    if (!aiService && svc) {
                                        aiService = svc;
                                        config.aiProvider = provTarget;
                                        config.aiModel = '';
                                    }
                                    aiErrorsNotified.clear();
                                    let deleted = false;
                                    try {
                                        await socket.sendMessage(targetChat, { delete: msg.key });
                                        deleted = true;
                                    } catch (_) {}
                                    const deletedNote = deleted ? '\n_Le message contenant la clé a été retiré du chat._' : '';
                                    const status = svc
                                        ? `✅ *${provTarget}* initialisé (${svc._currentModel()}).\nClé enregistrée (${maskKey(keyValue)}).\nChaîne fallback : ${aiChain.join(' → ')}${deletedNote}`
                                        : `⚠️ Clé écrite dans .env mais le provider refuse l'init. Vérifie que la clé est valide.${deletedNote}`;
                                    await socket.sendMessage(targetChat, { text: status });
                                } catch (e) {
                                    await socket.sendMessage(targetChat, { text: `❌ Écriture .env échouée : ${e.message}` }, { quoted: msg });
                                }
                            }
                        } else if (action === 'remove' || action === 'delete' || action === 'rm') {
                            if (!SUPPORTED_PROVIDERS.includes(provTarget)) {
                                await socket.sendMessage(targetChat, { text: `❌ Provider inconnu : \`${provTarget}\`.\nValides : ${SUPPORTED_PROVIDERS.join(', ')}.` }, { quoted: msg });
                            } else {
                                try {
                                    for (const envName of envKeysForProvider(provTarget)) {
                                        writeEnvKey(envName, null);
                                        delete process.env[envName];
                                    }
                                    aiPool.delete(provTarget);
                                    // Rebuild la chaîne (le provider supprimé en sort).
                                    if (aiService && aiService.provider === provTarget) {
                                        aiService = null;
                                    }
                                    aiChain = buildDefaultChain();
                                    // Si on a perdu le primaire mais qu'il reste
                                    // des providers dans la chaîne, on promeut le 1er.
                                    if (!aiService && aiChain.length) {
                                        const promoted = initProvider(aiChain[0]);
                                        if (promoted) {
                                            aiService = promoted;
                                            config.aiProvider = promoted.provider;
                                            config.aiModel = '';
                                        }
                                    }
                                    await socket.sendMessage(targetChat, { text: `🗑️ Clé *${provTarget}* supprimée.\nChaîne fallback : ${aiChain.join(' → ') || '(vide)'}` }, { quoted: msg });
                                } catch (e) {
                                    await socket.sendMessage(targetChat, { text: `❌ Suppression .env échouée : ${e.message}` }, { quoted: msg });
                                }
                            }
                        } else {
                            await socket.sendMessage(targetChat, { text: `❌ Sous-commande inconnue : \`${action}\`.\nUsage :\n• ${currentPrefix}dazai key\n• ${currentPrefix}dazai key set <provider> <clé>\n• ${currentPrefix}dazai key remove <provider>` }, { quoted: msg });
                        }
                    } else if (arg === 'allow' || arg === 'block' || arg === 'romantic' || arg === 'copine' || arg === 'copines') {
                        // ?dazai allow   add|remove|list|clear [numéro]  → whitelist IA
                        // ?dazai block   add|remove|list|clear [numéro]  → blacklist IA
                        // ?dazai romantic add|remove|list|clear [numéro] → copines (mode romantique)
                        const normArg = (arg === 'copine' || arg === 'copines') ? 'romantic' : arg;
                        const listKey = normArg === 'allow'
                            ? 'aiAllowedNumbers'
                            : normArg === 'block'
                                ? 'aiBlockedNumbers'
                                : 'aiRomanticNumbers';
                        const label = normArg === 'allow'
                            ? 'whitelist IA'
                            : normArg === 'block'
                                ? 'blacklist IA'
                                : 'copines (mode romantique)';
                        const sub = (textLower.split(/\s+/)[2] || '').trim();
                        const num = (textArgs.split(/\s+/)[2] || '').replace(/[^\d]/g, '');
                        if (!Array.isArray(config[listKey])) config[listKey] = [];
                        const list = config[listKey];
                        if (sub === 'add' && num) {
                            if (!list.includes(num)) list.push(num);
                            await socket.sendMessage(targetChat, { text: `✅ +${num} ajouté à la ${label}.\nActuelle : ${list.length ? list.map(n => '+' + n).join(', ') : '(vide)'}` }, { quoted: msg });
                        } else if (sub === 'remove' && num) {
                            const idx = list.indexOf(num);
                            if (idx >= 0) list.splice(idx, 1);
                            await socket.sendMessage(targetChat, { text: `🗑️ +${num} retiré de la ${label}.\nActuelle : ${list.length ? list.map(n => '+' + n).join(', ') : '(vide)'}` }, { quoted: msg });
                        } else if (sub === 'clear') {
                            config[listKey] = [];
                            await socket.sendMessage(targetChat, { text: `🧹 ${label} vidée.` }, { quoted: msg });
                        } else {
                            // list par défaut
                            const hint = normArg === 'allow'
                                ? `_Si vide, le bot répond à *tous* les contacts. Sinon il ne répond qu'à ceux listés._`
                                : normArg === 'block'
                                    ? `_Les contacts listés ne reçoivent jamais de réponse IA, même s'ils sont dans la whitelist._`
                                    : `_Les contacts listés déclenchent la personnalité ROMANTIQUE (mots doux : bébé / mon cœur / ma belle / chérie / bb). Les autres gardent le David standard._`;
                            await socket.sendMessage(targetChat, { text: `🤖 *${label}* (${list.length})\n${list.length ? list.map(n => '• +' + n).join('\n') : '_(vide)_'}\n\n${hint}\n\n*Usage*\n- ${currentPrefix}dazai ${normArg} add <numéro>\n- ${currentPrefix}dazai ${normArg} remove <numéro>\n- ${currentPrefix}dazai ${normArg} clear` }, { quoted: msg });
                        }
                    } else {
                        // ── Status chatbot IA : rendu "dashboard" lisible (banner
                        //    stylisé + colonnes providers + compteurs + commandes
                        //    les plus utiles). Évite le gros mur de texte.
                        const p = currentPrefix;
                        const allProviders = ['gemini', 'groq', 'cerebras', 'openrouter', 'openai', 'haoduomi', 'mercury'];
                        const providerLabel = { gemini: 'Gemini', groq: 'Groq', cerebras: 'Cerebras', openrouter: 'OpenRouter', openai: 'OpenAI', haoduomi: 'Haoduomi', mercury: 'Mercury' };
                        const chainPos = Object.fromEntries(aiChain.map((n, i) => [n, i + 1]));
                        const providerLines = allProviders.map(name => {
                            const inPool = aiPool.has(name) && aiPool.get(name);
                            const isActive = aiService && aiService.provider === name;
                            const pos = chainPos[name];
                            const dot = isActive ? '🟢' : inPool ? '⚪' : '⚫';
                            const tag = isActive ? '  ← actif' : (pos ? `  (fallback #${pos})` : '');
                            const model = inPool ? ` · \`${inPool._currentModel()}\`` : '';
                            return `${dot} *${providerLabel[name]}*${model}${tag}`;
                        }).join('\n');
                        const autoReply = config.aiAutoReply ? '🟢 *ACTIVÉ*' : '🔴 *DÉSACTIVÉ*';
                        const convCount = aiService ? aiService.getStats().activeConversations : 0;
                        const allowArr = config.aiAllowedNumbers || [];
                        const blockArr = config.aiBlockedNumbers || [];
                        const romArr = config.aiRomanticNumbers || [];
                        const allowLine = allowArr.length ? `*${allowArr.length}* contact${allowArr.length > 1 ? 's' : ''}` : '_tous les contacts_';
                        const blockLine = blockArr.length ? `*${blockArr.length}* bloqué${blockArr.length > 1 ? 's' : ''}` : '_aucun_';
                        const romLine = romArr.length ? `*${romArr.length}* copine${romArr.length > 1 ? 's' : ''} 💕` : '_aucune_';

                        const statusText =
`╭─────────────────────────╮
│  🤖  *D A Z A I*   ·  💬  │
│    _chatbot personnel_    │
╰─────────────────────────╯

┌─ ⚡ *Auto-reply*
│   ${autoReply}
│
├─ 🧠 *Providers*
│   ${providerLines.split('\n').join('\n│   ')}
│
├─ 🔁 *Chaîne de fallback*
│   ${aiChain.length ? aiChain.map(n => providerLabel[n] || n).join(' → ') : '_(vide)_'}
│
├─ 👥 *Audience*
│   Whitelist : ${allowLine}
│   Blacklist : ${blockLine}
│   Romantique : ${romLine}
│
└─ 💬 *Conversations actives* : ${convCount}

━━━━━━━━━━━━━━━━━━━━━━
⚙️  *RACCOURCIS*
━━━━━━━━━━━━━━━━━━━━━━
◦ *${p}dazai on* / *off*         _activer / couper_
◦ *${p}dazai stats*              _compteurs_
◦ *${p}dazai contacts*           _conversations en cours_
◦ *${p}dazai provider* _nom_       _switch primaire_
◦ *${p}dazai model* _nom_          _change le modèle actif_
◦ *${p}dazai chain* _p1 p2 …|reset_  _ordre fallback_
◦ *${p}dazai reload*             _recharge personality.json_
◦ *${p}dazai clear* [_all_]         _reset historique_

━━━━━━━━━━━━━━━━━━━━━━
👥  *FILTRES*
━━━━━━━━━━━━━━━━━━━━━━
◦ *${p}dazai allow* _add/remove/list/clear_ _num_
◦ *${p}dazai block* _add/remove/list/clear_ _num_
◦ *${p}dazai romantic* _add/remove/list/clear_ _num_
   _→ mots doux : bébé / mon cœur / ma belle / chérie / bb_`;
                        await socket.sendMessage(targetChat, { text: statusText }, { quoted: msg });
                    }
                } else if (cmdName === 'menu' || cmdName === 'help' || cmdName === 'h' || cmdName === 'guide') {
                    // ── Alias de compatibilité : les anciennes commandes
                    // "dav*" / "daviano*" restent reconnues en interne mais
                    // sont désormais exposées sous "daz*". (ex: ?davai → ?dazai)
                    const p = currentPrefix;
                    // ── Uptime compact (xj xh xm)
                    const upSec = Math.max(0, Math.floor(Date.now() / 1000) - botStartTime);
                    const ud = Math.floor(upSec / 86400);
                    const uh = Math.floor((upSec % 86400) / 3600);
                    const um = Math.floor((upSec % 3600) / 60);
                    const uptime = ud ? `${ud}j ${uh}h ${um}m` : uh ? `${uh}h ${um}m` : `${um}m`;
                    const aiDot = aiService && config.aiAutoReply ? '🟢' : aiService ? '🟡' : '🔴';
                    const ownerTag = config.ownerName || 'DAZ';
                    const senderJid = msg.key.participant || msg.key.remoteJid;
                    const senderName = senderJid.split('@')[0];

                    // Langage visuel ?tagall + emoji par commande : image (banner)
                    // + caption, titre encadré `╭═══ ◈ ═══╮`, blocs par section
                    // `╭─〔 EMOJI TITRE 〕─⬣` avec chaque commande préfixée d'un
                    // emoji thématique pour un scan visuel rapide au pouce.
                    const section = (icon, title, lines) =>
`╭─〔 ${icon} *${title}* 〕─⬣
${lines.map(l => `│ ${l}`).join('\n')}
╰━━━━━━━━━━━━⬣`;

                    const caption =
`╭━━━━━━━━━━━━━━━━╮
┃  ⚡ *D A Z · B O T* ⚡  ┃
┃   🤖 _command center_   ┃
╰━━━━━━━━━━━━━━━━╯

╭─〔 📡 *ÉTAT* 〕─⬣
│ 👤 *Auteur*  ➜ @${senderName}
│ ⏱️ *Uptime*  ➜ ${uptime}
│ 🔣 *Préfixe* ➜ \`${p}\`
│ 🤖 *Chatbot* ➜ ${aiDot} ${config.aiAutoReply ? '*ON*' : '*OFF*'}
│ ❤️ *Auto-Like* ➜ ${likeModeLabel()}
│ 👑 *Owner*   ➜ ${ownerTag}
╰━━━━━━━━━━━━⬣

${section('📸', 'STATUS', [
    `📊 ${p}dazstats             _globales_`,
    `📅 ${p}dazstats jour        _aujourd'hui_`,
    `🗓️ ${p}dazstats semaine     _7 jours_`,
    `❤️ ${p}dazstatus on|off     _auto-like statuts_`,
    `🛑 ${p}dazoff | ${p}dazon   _statuts: ignorer tout / réactiver_`,
    `🎨 ${p}dazemoji _emoji_|random`,
    `🎯 ${p}dazonly add|remove|list|off`,
    `🕶️ ${p}dazdiscrete add|remove|list`,
    `👁️ ${p}dazview on|off      _vu seul_`,
    `🔒 ${p}dazlikeperm on|off`,
])}

${section('🛡️', 'PROTECTION', [
    `ℹ️ ${p}antidelete             _état_`,
    `🔛 ${p}antidelete on|off      _tout_`,
    `📸 ${p}antidelete statut on|off`,
    `🙈 ${p}antidelete skip add|remove|list|clear`,
    `🚫 ${p}dazantionly add _num_`,
    `📋 ${p}dazantionly remove|list|off`,
    `👀 ${p}dazvv on|off  _vue-unique + diag_`,
    `📥 ${p}dazself on|off _récup → discussion perso_`,
    `🧪 ${p}daztestvv      _test auto VV_`,
    `🩺 ${p}dazdiag        _diagnostic global_`,
    `👻 ${p}ghost on|off   _mode fantôme (invisible)_`,
    `🔄 ${p}dazrestart [soft]  _redémarrage forcé/doux_`,
])}

${section('🧰', 'OUTILS', [
    `📣 ${p}tagall _texte_   _groupe_`,
    `📸 ${p}ss _url_`,
    `📘 ${p}fb _url_`,
    `🎵 ${p}tt _url_         _TikTok sans filigrane_`,
    `🖥️ ${p}host`,
    `📥 ${p}sd  _réponds à un statut → télécharge_`,
    `🎨 ${p}st  _image→sticker / lier sticker→cmd_`,
])}

${section('⏰', 'PLANIFICATEUR', [
    `🕐 ${p}ps _HH:MM_  📎`,
    `📆 ${p}ps _JJ/MM HH:MM_  📎`,
    `🗓️ ${p}ps _JJ/MM/AAAA HH:MM_  📎`,
    `📲 ${p}pm _HH:MM num_  📎`,
    `📋 ${p}planlist`,
    `❌ ${p}plancancel _id_`,
    `♻️ ${p}planreset`,
])}

${section('🧠', 'CHATBOT IA', [
    `📊 ${p}dazai          _dashboard_`,
    `🔛 ${p}dazai on|off`,
    `🔌 ${p}dazai provider _nom_`,
    `🔗 ${p}dazai chain _p1 p2 …_`,
    `✅ ${p}dazai allow|block add|remove|list`,
    `💕 ${p}dazai romantic add|remove|list`,
    `🎛️ ${p}dazai model _nom_`,
    `🧾 ${p}dazai models [_provider_]  _modèles disponibles_`,
    `🔐 ${p}dazai key set/remove/list`,
    `♻️ ${p}dazai reload / clear [all] / stats`,
])}

${section('⚙️', 'CONFIG & SYSTÈME', [
    `🔣 ${p}setprefix _symbole_`,
    `📣 ${p}dazconnect show|on|off`,
    `🔄 ${p}dazreset   _reset focus_`,
    `📱 ${p}pair qr    _génère un QR PNG_`,
    `🖥️ ${p}host       _infos serveur_`,
])}

╭─〔 💡 *ASTUCES* 〕─⬣
│ 📎 = réponds à un message pour l'attacher
│ 🔐 = commande owner-only
│ ⚡ fallback auto IA si un provider sature
╰━━━━━━━━━━━━⬣

✨ _Et tout ça, c'est le destin_ 🫠
> 🤖 *DazBot By k1lls3vr4q*`;

                    // Envoi avec la bannière configurée (même fallback que
                    // tagall : si l'image échoue, on retombe sur du texte).
                    const banner = config.bootBannerUrl;
                    try {
                        if (banner) {
                            await socket.sendMessage(
                                targetChat,
                                { image: { url: banner }, caption, mentions: [senderJid] },
                                { quoted: msg }
                            );
                        } else {
                            await socket.sendMessage(targetChat, { text: caption, mentions: [senderJid] }, { quoted: msg });
                        }
                    } catch (imgErr) {
                        console.error('[MENU] Image send failed, fallback text:', imgErr.message);
                        await socket.sendMessage(targetChat, { text: caption, mentions: [senderJid] }, { quoted: msg });
                    }
                }

                // --- ?sd (Status Download) : télécharge un statut en répondant ---
                if (cmdName === 'sd') {
                    console.log(`[SD] Commande ?sd traitée par socket ${socket.user?.id} (isApp: ${isAppSession})`);

                    const ownerJidSD = socket.user.id.split(':')[0] + '@s.whatsapp.net';
                    const contextInfo = msg.message.extendedTextMessage?.contextInfo;
                    const quoted = contextInfo?.quotedMessage;

                    if (!quoted) {
                        return await socket.sendMessage(ownerJidSD, {
                            text: `❌ Réponds à un statut avec *${currentPrefix}sd* pour le télécharger.`
                        }, { quoted: msg });
                    }

                    const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'];
                    let mediaMsg = quoted;
                    let safety = 0;
                    while (safety++ < 5) {
                        const topKey = Object.keys(mediaMsg)[0];
                        if (MEDIA_TYPES.includes(topKey)) break;
                        const inner = mediaMsg[topKey]?.message;
                        if (inner) { mediaMsg = inner; continue; }
                        const mediaKey = Object.keys(mediaMsg).find(k => MEDIA_TYPES.includes(k));
                        if (mediaKey) { mediaMsg = { [mediaKey]: mediaMsg[mediaKey] }; break; }
                        break;
                    }

                    const type = Object.keys(mediaMsg).find(k => MEDIA_TYPES.includes(k));

                    // Statut texte (pas de média)
                    if (!type) {
                        const statusText = quoted.conversation
                            || quoted.extendedTextMessage?.text
                            || '';
                        if (statusText) {
                            const senderNum = (contextInfo?.participant || '').split('@')[0].split(':')[0];
                            return await socket.sendMessage(ownerJidSD, {
                                text: `📥 *STATUT TEXTE TÉLÉCHARGÉ*\n👤 De : +${senderNum}\n\n${statusText}`
                            });
                        }
                        return await socket.sendMessage(ownerJidSD, {
                            text: `❌ Aucun média trouvé dans ce statut (type: ${Object.keys(quoted)[0]}).`
                        }, { quoted: msg });
                    }

                    const fakeMsg = {
                        key: {
                            remoteJid: contextInfo?.remoteJid || remoteJid,
                            id: contextInfo?.stanzaId || msg.key.id,
                            participant: contextInfo?.participant || null,
                            fromMe: false
                        },
                        message: mediaMsg
                    };

                    try {
                        const buffer = await downloadMediaMessage(
                            fakeMsg, 'buffer', {},
                            { logger: pino({ level: 'silent' }), reuploadRequest: socket.updateMediaMessage }
                        );
                        if (!buffer || !buffer.length) throw new Error('Buffer vide');

                        const senderNum = (contextInfo?.participant || '').split('@')[0].split(':')[0];
                        const caption = `📥 *STATUT TÉLÉCHARGÉ*\n👤 De : +${senderNum}`;

                        if (type === 'imageMessage') {
                            await socket.sendMessage(ownerJidSD, { image: buffer, caption });
                        } else if (type === 'videoMessage') {
                            await socket.sendMessage(ownerJidSD, { video: buffer, caption });
                        } else if (type === 'audioMessage') {
                            const mimetype = mediaMsg.audioMessage?.mimetype || 'audio/ogg; codecs=opus';
                            await socket.sendMessage(ownerJidSD, { audio: buffer, mimetype, ptt: !!mediaMsg.audioMessage?.ptt });
                            await socket.sendMessage(ownerJidSD, { text: caption });
                        } else {
                            const fileName = mediaMsg.documentMessage?.fileName || 'document';
                            await socket.sendMessage(ownerJidSD, { document: buffer, fileName, mimetype: mediaMsg.documentMessage?.mimetype || 'application/octet-stream', caption });
                        }
                        console.log(`[SD] Statut téléchargé (${type}) de +${senderNum}`);
                    } catch (e) {
                        console.error('[SD] Erreur:', e.message);
                        await socket.sendMessage(ownerJidSD, {
                            text: `❌ Téléchargement échoué : ${e.message}\n\n_Le média a peut-être expiré côté WhatsApp._`
                        }, { quoted: msg });
                    }
                }

                // --- ?st (Sticker Tool) : convertit en sticker ou affecte une commande ---
                if (cmdName === 'st') {
                    const ownerJidST = socket.user.id.split(':')[0] + '@s.whatsapp.net';
                    const contextInfo = msg.message.extendedTextMessage?.contextInfo
                        || msg.message.imageMessage?.contextInfo
                        || msg.message.videoMessage?.contextInfo;
                    const quoted = contextInfo?.quotedMessage;
                    const arg = textLower.split(/\s+/).slice(1).join(' ').trim();

                    // Mode 1 : répondre à un média → le convertir en sticker
                    const directImage = msg.message.imageMessage;
                    const directVideo = msg.message.videoMessage;
                    const quotedImage = quoted?.imageMessage;
                    const quotedVideo = quoted?.videoMessage;
                    const mediaSource = directImage || directVideo || quotedImage || quotedVideo;

                    if (mediaSource && !arg) {
                        try {
                            const dlMsg = (directImage || directVideo)
                                ? msg
                                : { key: { remoteJid: contextInfo?.remoteJid || remoteJid, id: contextInfo?.stanzaId || msg.key.id, participant: contextInfo?.participant, fromMe: false }, message: quoted };

                            const buffer = await downloadMediaMessage(
                                dlMsg, 'buffer', {},
                                { logger: pino({ level: 'silent' }), reuploadRequest: socket.updateMediaMessage }
                            );
                            if (!buffer || !buffer.length) throw new Error('Buffer vide');

                            await socket.sendMessage(remoteJid, {
                                sticker: buffer,
                                mimetype: 'image/webp',
                            }, { quoted: msg });
                            console.log(`[ST] Image/vidéo convertie en sticker`);
                        } catch (e) {
                            console.error('[ST] Conversion sticker:', e.message);
                            await socket.sendMessage(targetChat, {
                                text: `❌ Conversion en sticker échouée : ${e.message}`
                            }, { quoted: msg });
                        }
                        return;
                    }

                    // Mode 2 : répondre à un sticker + nom de commande → lier
                    if (quoted?.stickerMessage && arg) {
                        try {
                            const stickerBuf = await downloadMediaMessage(
                                { message: quoted }, 'buffer', {},
                                { logger: pino({ level: 'silent' }) }
                            );
                            const hash = require('crypto').createHash('md5').update(stickerBuf).digest('hex');

                            if (!global._stickerCommands) global._stickerCommands = new Map();
                            global._stickerCommands.set(hash, arg);

                            await socket.sendMessage(targetChat, {
                                text: `✅ Sticker lié à la commande *${currentPrefix}${arg}*\n\n_Envoie ce sticker pour exécuter la commande._`
                            }, { quoted: msg });
                            console.log(`[ST] Sticker ${hash.slice(0, 8)} → ${arg}`);
                        } catch (e) {
                            await socket.sendMessage(targetChat, {
                                text: `❌ Erreur : ${e.message}`
                            }, { quoted: msg });
                        }
                        return;
                    }

                    // Mode 3 : ?st list → voir les stickers liés
                    if (arg === 'list') {
                        const cmds = global._stickerCommands;
                        if (!cmds || cmds.size === 0) {
                            return await socket.sendMessage(targetChat, { text: `📋 Aucun sticker lié à une commande.` }, { quoted: msg });
                        }
                        const lines = [...cmds.entries()].map(([h, c]) => `• \`${h.slice(0, 8)}…\` → ${currentPrefix}${c}`);
                        return await socket.sendMessage(targetChat, {
                            text: `📋 *STICKERS LIÉS*\n\n${lines.join('\n')}\n\n_${currentPrefix}st clear pour tout supprimer_`
                        }, { quoted: msg });
                    }

                    if (arg === 'clear') {
                        if (global._stickerCommands) global._stickerCommands.clear();
                        return await socket.sendMessage(targetChat, { text: `🗑️ Tous les stickers déliés.` }, { quoted: msg });
                    }

                    // Help
                    await socket.sendMessage(targetChat, { text:
`🎨 *STICKER TOOL*

*Convertir en sticker :*
• Envoie une image/vidéo avec *${currentPrefix}st* en légende
• Ou réponds à une image/vidéo avec *${currentPrefix}st*

*Lier un sticker à une commande :*
• Réponds à un sticker avec *${currentPrefix}st <commande>*
  _Ex: ${currentPrefix}st menu → envoyer ce sticker = ${currentPrefix}menu_

*Gérer :*
• *${currentPrefix}st list* — voir les liens
• *${currentPrefix}st clear* — tout supprimer`
                    }, { quoted: msg });
                }

                // --- DOWNLOADER COMMANDS ---
                // ?vv / ?vv2 / ?nice : décode manuellement une Vue Unique en répondant
                // au message VU. Dans tous les cas, le média est envoyé dans le DM
                // PRIVÉ du propriétaire (ownerJid) — jamais dans la discussion courante,
                // pour ne pas trahir la présence du bot aux yeux de l'expéditeur.
                const vCommands = ['vv', 'vv2', 'nice', 'dazvv', 'dazvv2', 'daznice'];
                if (vCommands.includes(cmdName)) {
                    const contextInfo = msg.message.extendedTextMessage?.contextInfo
                        || msg.message.stickerMessage?.contextInfo
                        || msg.message.imageMessage?.contextInfo
                        || msg.message.videoMessage?.contextInfo
                        || msg.message.conversation?.contextInfo;
                    const quoted = contextInfo?.quotedMessage;
                    const ownerJidVV = socket.user.id.split(':')[0] + '@s.whatsapp.net';

                    console.log(`[VV-DEBUG] contextInfo keys: ${contextInfo ? Object.keys(contextInfo) : 'null'}, quoted keys: ${quoted ? Object.keys(quoted) : 'null'}, msg.message keys: ${Object.keys(msg.message || {})}`);
                    if (!quoted) {
                        return await socket.sendMessage(ownerJidVV, { text: "❌ Répondez à une Vue Unique avec *?vv* pour la décoder." }, { quoted: msg });
                    }

                    // ── Dépilage des wrappers viewOnce ──────────────────────────
                    // quoted peut être :
                    //   { viewOnceMessageV2: { message: { imageMessage: {...} } } }
                    //   { viewOnceMessage:   { message: { imageMessage: {...} } } }
                    //   { imageMessage: { viewOnce: true, ... } }   (forme inline v7)
                    // On cherche le 1er type media réel (image/video/audio/document).
                    const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'];
                    const VV_WRAPPERS = ['viewOnceMessageV2', 'viewOnceMessage', 'viewOnceMessageV2Extension'];

                    let mediaMsg = quoted;
                    // Dépile les wrappers jusqu'à trouver un type media.
                    let safety = 0;
                    while (safety++ < 5) {
                        const topKey = Object.keys(mediaMsg)[0];
                        if (MEDIA_TYPES.includes(topKey)) break;
                        if (VV_WRAPPERS.includes(topKey) && mediaMsg[topKey]?.message) {
                            mediaMsg = mediaMsg[topKey].message;
                            continue;
                        }
                        // Chercher un media dans les clés restantes
                        const mediaKey = Object.keys(mediaMsg).find(k => MEDIA_TYPES.includes(k));
                        if (mediaKey) { mediaMsg = { [mediaKey]: mediaMsg[mediaKey] }; break; }
                        break;
                    }

                    const type = Object.keys(mediaMsg).find(k => MEDIA_TYPES.includes(k));
                    if (!type) {
                        return await socket.sendMessage(ownerJidVV, {
                            text: `❌ Impossible de trouver un média dans ce message (type détecté: ${Object.keys(quoted)[0]}).\nAssure-toi de répondre directement à la Vue Unique.`
                        }, { quoted: msg });
                    }

                    // Reconstruire un faux message compatible Baileys.
                    // On passe reuploadRequest pour que Baileys puisse re-uploader
                    // si les CDN URLs sont expirées (cause fréquente d'échec).
                    const fakeMsg = {
                        key: {
                            remoteJid: contextInfo?.remoteJid || remoteJid,
                            id: contextInfo?.stanzaId || msg.key.id,
                            participant: contextInfo?.participant || null,
                            fromMe: false
                        },
                        message: mediaMsg
                    };

                    try {
                        const buffer = await downloadMediaMessage(
                            fakeMsg,
                            'buffer',
                            {},
                            {
                                logger: pino({ level: 'silent' }),
                                reuploadRequest: socket.updateMediaMessage
                            }
                        );

                        if (!buffer || !buffer.length) throw new Error('Buffer vide après téléchargement');

                        // Toujours vers le DM privé du propriétaire.
                        const senderNum = (contextInfo?.participant || remoteJid || '').split('@')[0].split(':')[0];
                        const vvCaption = `👁️ *VUE UNIQUE DÉCODÉE*\n👤 De : +${senderNum}\n📍 Source : ${remoteJid.endsWith('@g.us') ? 'groupe' : 'chat privé'}`;
                        const recoveredKind = type === 'audioMessage' ? 'audio' : type === 'videoMessage' ? 'video' : type === 'imageMessage' ? 'image' : '';
                        if (recoveredKind) {
                            noteAppActivity({
                                type: 'viewonce',
                                phone: senderNum,
                                text: recoveredKind === 'audio' ? 'Vocal récupéré' : 'Vue unique récupérée',
                                mediaBase64: buffer.toString('base64'),
                                mediaKind: recoveredKind,
                            }, external?.accountId);
                        }

                        if (type === 'imageMessage') {
                            await socket.sendMessage(ownerJidVV, { image: buffer, caption: vvCaption });
                        } else if (type === 'videoMessage') {
                            await socket.sendMessage(ownerJidVV, { video: buffer, caption: vvCaption });
                        } else if (type === 'audioMessage') {
                            const mimetype = mediaMsg.audioMessage?.mimetype || 'audio/ogg; codecs=opus';
                            const isPtt = !!(mediaMsg.audioMessage?.ptt);
                            await socket.sendMessage(ownerJidVV, { audio: buffer, mimetype, ptt: isPtt });
                            await socket.sendMessage(ownerJidVV, { text: vvCaption });
                        } else {
                            const fileName = mediaMsg.documentMessage?.fileName || 'document';
                            const mimetype = mediaMsg.documentMessage?.mimetype || 'application/octet-stream';
                            await socket.sendMessage(ownerJidVV, { document: buffer, fileName, mimetype, caption: vvCaption });
                        }
                        console.log(`[VV-CMD] ?${cmdName} décodé (${type}) → envoyé dans DM owner.`);
                    } catch (e) {
                        console.error("[ERROR] VV manual download failed:", e.message);
                        const keyMissing = /media key|message key/i.test(e.message || '');
                        if (keyMissing && contextInfo?.stanzaId && typeof socket.requestPlaceholderResend === 'function') {
                            try {
                                await socket.requestPlaceholderResend({
                                    remoteJid: contextInfo.remoteJid || remoteJid,
                                    id: contextInfo.stanzaId,
                                    participant: contextInfo.participant || undefined,
                                    fromMe: contextInfo.fromMe === true,
                                });
                                console.log(`[VV-CMD] Clé absente, renvoi demandé pour ${contextInfo.stanzaId}.`);
                                return await socket.sendMessage(ownerJidVV, {
                                    text: `👁️ La vue unique n'a pas encore sa clé.\nOuvre-la sur le téléphone : je te l'envoie ici dès qu'elle arrive.`
                                });
                            } catch (resendErr) {
                                console.error('[VV-CMD] Renvoi refusé :', resendErr.message);
                            }
                        }
                        await socket.sendMessage(ownerJidVV, {
                            text: `❌ Téléchargement échoué : ${e.message}\n\n_Si l'erreur persiste, la VU est peut-être expirée côté serveur WhatsApp (les médias expirent après ~2 semaines)._`
                        }, { quoted: msg });
                    }
                }
                } finally {
                    if (!isAppSession) persistRuntimeState();
                }
            }

            // --- AI AUTO-REPLY (chatbot IA porté depuis Chat-Bot-Dav) ---
            // Répond aux messages texte non-commandes reçus en privé (ou groupes
            // si aiRespondToGroups=true). Désactivé par défaut, doit être activé
            // avec ?dazai on. Fallback silencieux si l'IA est HS.
            if (
                aiService &&
                config.aiAutoReply &&
                !isStatus &&
                !isCmd &&
                !msg.key.fromMe &&
                textContent &&
                textContent.trim().length > 0 &&
                (m.type === 'notify')
            ) {
                const isGroup = remoteJid.endsWith('@g.us');
                if (!isGroup || config.aiRespondToGroups) {
                    // Résolution LID→PN pour whitelist/blacklist par numéro.
                    const rawSender = participantJid || remoteJid;
                    let resolvedPn = msg.key.participantPn;
                    if (!resolvedPn && rawSender && rawSender.endsWith('@lid')) {
                        try {
                            resolvedPn = await socket.signalRepository?.lidMapping?.getPNForLID?.(rawSender);
                        } catch (_) {}
                    }
                    const senderNumber = (resolvedPn || rawSender).split('@')[0].split(':')[0];

                    const allowed = (config.aiAllowedNumbers || []).map(String);
                    const blocked = (config.aiBlockedNumbers || []).map(String);
                    const romantic = (config.aiRomanticNumbers || []).map(String);
                    const blockedHit = blocked.includes(senderNumber);
                    const allowedHit = allowed.length === 0 || allowed.includes(senderNumber);
                    // Mode personnalité : 'romantic' si le numéro est dans la liste
                    // des copines, sinon 'default' (dav standard).
                    const personalityMode = romantic.includes(senderNumber) ? 'romantic' : 'default';

                    // Scope historique : en groupe on garde un thread par (groupe+participant)
                    // pour que deux contacts dans le même groupe ne partagent pas le contexte.
                    const conversationId = normalizeConversationId(isGroup ? `${remoteJid}:${rawSender}` : remoteJid);

                    if (!blockedHit && allowedHit && !aiPendingByConv.has(conversationId)) {
                        aiPendingByConv.add(conversationId);
                        (async () => {
                            try {
                                // Présence "composing" pour faire naturel
                                // Ghost mode : on ne diffuse pas "est en train d'écrire...".
                                try { if (!ghostMode) await socket.sendPresenceUpdate('composing', remoteJid); } catch (_) {}

                                const minMs = Number(config.aiTypingDelayMsMin) || 1000;
                                const maxMs = Math.max(minMs, Number(config.aiTypingDelayMsMax) || 4000);
                                const raw = 450 + textContent.length * 40;
                                const clamped = Math.min(maxMs, Math.max(minMs, raw));
                                const factor = 0.85 + Math.random() * 0.3; // ±15%
                                const delayMs = Math.round(clamped * factor);
                                await new Promise((r) => setTimeout(r, delayMs));

                                const { reply, provider: usedProvider } = await aiGenerateWithFallback(conversationId, textContent.trim(), { mode: personalityMode });
                                try { if (!ghostMode) await socket.sendPresenceUpdate('paused', remoteJid); } catch (_) {}
                                if (reply) {
                                    await socket.sendMessage(remoteJid, { text: reply }, { quoted: msg });
                                    const via = usedProvider !== aiChain[0] ? ` [via ${usedProvider}]` : '';
                                    const modeTag = personalityMode === 'romantic' ? ' 💕' : '';
                                    console.log(`[AI] +${senderNumber}${modeTag}${via} → "${reply.slice(0, 60)}${reply.length > 60 ? '…' : ''}"`);
                                }
                            } catch (e) {
                                // Toujours couper le "composing" même en cas d'erreur API,
                                // sinon le contact voit "est en train d'écrire..." indéfiniment.
                                try { if (!ghostMode) await socket.sendPresenceUpdate('paused', remoteJid); } catch (_) {}
                                console.error('[AI] Erreur réponse :', e?.message || e);

                                // Notifie l'owner une seule fois par type d'erreur pour ne pas
                                // spammer : 401 = clé invalide, 402 = pas de crédits,
                                // 403 = bannie, 429 = quota dépassé (RPD/TPM/RPM).
                                const status = e?.status;
                                if (status === 401 || status === 402 || status === 403 || status === 429) {
                                    const ownerJid = socket.user?.id?.split(':')[0] + '@s.whatsapp.net';
                                    if (ownerJid && !aiErrorsNotified.has(status)) {
                                        aiErrorsNotified.add(status);
                                        // Messages & URLs de récupération spécifiques au provider qui a
                                        // réellement échoué (= dernier testé dans la chaîne de fallback),
                                        // pas le primaire : l'owner doit savoir quelle clé/facture
                                        // corriger. Fallback sur le primaire si l'info manque.
                                        const provider = e?.failedProvider || aiService?.provider;
                                        const urls = {
                                            gemini:     { keys: 'https://aistudio.google.com/apikey',               billing: 'https://ai.google.dev/pricing' },
                                            groq:       { keys: 'https://console.groq.com/keys',                    billing: 'https://console.groq.com/settings/billing' },
                                            cerebras:   { keys: 'https://cloud.cerebras.ai/',                       billing: 'https://cloud.cerebras.ai/' },
                                            openrouter: { keys: 'https://openrouter.ai/keys',                       billing: 'https://openrouter.ai/settings/credits' },
                                            openai:     { keys: 'https://platform.openai.com/api-keys',             billing: 'https://platform.openai.com/settings/organization/billing' },
                                        }[provider] || { keys: '(doc provider)', billing: '(doc provider)' };
                                        const providerLabel = provider.charAt(0).toUpperCase() + provider.slice(1);
                                        const reason = status === 429
                                            ? `⏳ Quota ${providerLabel} dépassé (rate-limit / requêtes par jour).\n${provider === 'gemini' ? `Le plan gratuit Gemini est limité à ~250 req/jour sur gemini-2.5-flash. Essaie un modèle plus généreux :\n• ${config.prefix || '?'}dazai model gemini-2.5-flash-lite  (1000 req/jour)\n• ${config.prefix || '?'}dazai model gemini-2.0-flash        (200 req/jour, 1M TPM)\nOu attends ~24h pour le reset, ou recharge : ${urls.billing}` : `Attends quelques minutes, ou change de modèle : ${config.prefix || '?'}dazai model <autre-modèle>\nDoc quotas : ${urls.billing}`}`
                                            : status === 402
                                                ? `💳 Quota ${providerLabel} épuisé (paiement requis).\nVérifie ta facturation : ${urls.billing}`
                                                : status === 401
                                                    ? `🔑 Clé ${providerLabel} invalide ou révoquée.\nRégénère une clé : ${urls.keys}`
                                                    : `⛔ Accès refusé par ${providerLabel} (status 403) — quota gratuit dépassé, modèle indisponible dans ta région ou compte bloqué.`;
                                        try {
                                            await socket.sendMessage(ownerJid, { text: `⚠️ *Chatbot IA en échec*\n\n${reason}\n\n_L'auto-reply est toujours ON mais ne peut pas répondre tant que ce n'est pas résolu. Fais ${config.prefix || '?'}dazai off pour le couper._` });
                                        } catch (_) {}
                                    }
                                }
                            } finally {
                                aiPendingByConv.delete(conversationId);
                            }
                        })();
                    }
                }
            }

            // --- STATUS HANDLING ---
            if (isStatus) {
                // ── Ignorer les notifications de suppression de statut ─────────
                // Quand quelqu'un supprime un statut, WhatsApp envoie un
                // protocolMessage de type 0 (REVOKE) ou type 3 via status@broadcast.
                // Sans ce filtre, ce message repasse dans le pipeline et le bot
                // tente de le liker → réaction orpheline / erreur silencieuse.
                const protoType = msg.message?.protocolMessage?.type;
                if (protoType === 0 || protoType === 3) {
                    console.log(`[STATUS-SKIP] ProtocolMessage type=${protoType} (suppression statut) — ignoré.`);
                    return;
                }
                // Ignorer aussi les messages sans contenu exploitable
                // (ex : senderKeyDistributionMessage reçu sur status@broadcast)
                const statusMsgKeys = Object.keys(msg.message || {});
                const IGNORE_STATUS_TYPES = new Set([
                    'protocolMessage', 'senderKeyDistributionMessage',
                    'messageContextInfo', 'reactionMessage'
                ]);
                if (statusMsgKeys.every(k => IGNORE_STATUS_TYPES.has(k))) {
                    console.log(`[STATUS-SKIP] Message status sans contenu réactable (${statusMsgKeys.join(',')}) — ignoré.`);
                    return;
                }

                // ?dazoff : statuts totalement ignorés (aucun vu, aucun like, aucune réaction).
                if (statusIgnoreAll) return;

                const statusId = msg.key.id;
                if (reactedStatusCache.has(statusId)) return;

                reactedStatusCache.add(statusId);
                if (reactedStatusCache.size > CACHE_MAX_SIZE) reactedStatusCache.delete(reactedStatusCache.values().next().value);

                const senderJid = participantJid || msg.key.participant;
                if (!senderJid) {
                    console.log(`[DEBUG-STATUS] Impossible de déterminer l'expéditeur pour ${msg.key.id}`);
                    return;
                }

                // Récupération du vrai numéro si disponible. WhatsApp v7 identifie
                // les posteurs de statut via leur LID (ex: 161358163222743@lid) qui
                // n'a aucun lien mathématique avec leur vrai numéro. Sans résolution,
                // les lookups focus/discrete (keyed par numéro) ne matchent jamais.
                let resolvedStatusPn = msg.key.participantPn;
                if (!resolvedStatusPn && senderJid && senderJid.endsWith('@lid')) {
                    try {
                        resolvedStatusPn = await socket.signalRepository?.lidMapping?.getPNForLID?.(senderJid);
                    } catch (_) {}
                }
                const senderPhoneNumber = (resolvedStatusPn || senderJid).split('@')[0].split(':')[0];
                const isStatusBlocked = statusBlacklist.has(senderJid) || statusBlacklist.has(senderPhoneNumber) || (msg.key.participantPn ? statusBlacklist.has(msg.key.participantPn.split('@')[0]) : false);
                if (isStatusBlocked) {
                    console.log(`[STATUS-BLOCK] +${senderPhoneNumber} bloqué, vu sans réaction`);
                    await socket.sendPresenceUpdate('unavailable', senderJid);
                    return;
                }

                // ── Like automatique (rétabli) : décision prise avant la lecture ──
                const likeJids = [senderJid, msg.key.participantPn, resolvedStatusPn].filter(Boolean).map(String);
                const likeNums = [...new Set([senderPhoneNumber, ...likeJids.map((j) => j.split('@')[0].split(':')[0])])].filter(Boolean);
                const isDiscreteStatus = likeNums.some((n) => discreteTargets.has(n)) || likeJids.some((j) => discreteTargets.has(j));
                let focusEntry = null;
                for (const [k, v] of focusTargets) {
                    if (likeNums.some((n) => n.includes(k) || k.includes(n))) { focusEntry = v || {}; break; }
                }
                let shouldLike = false;
                try {
                    shouldLike = !ghostMode && !likePermanentlyOff && !isViewOnly && !isDiscreteStatus
                        && (focusEntry ? !focusViewOnly : isActivelyLiking)
                        && isAllowed(senderJid, msg);
                } catch (_) { shouldLike = false; }
                const likeEmoji = shouldLike ? pickStatusEmoji(focusEntry && focusEntry.emoji) : null;
                // Like automatique supprimé — lecture seule.
                try {
                    if (!ghostMode) {
                        await socket.sendPresenceUpdate('available', senderJid);
                        const receiptParticipant = resolvedStatusPn || senderJid;
                        await socket.sendReceipt('status@broadcast', receiptParticipant, [msg.key.id], 'read');
                        await socket.readMessages([msg.key]);
                    }
                    botStats.statusRead++;
                    botStats.byUser[senderPhoneNumber] = (botStats.byUser[senderPhoneNumber] || 0) + 1;
                    bumpDaily('statusRead');
                    console.log(`[STATUS-READ] +${senderPhoneNumber} (${msg.key.id})`);
                    await socket.sendPresenceUpdate('unavailable', senderJid);
                    if (shouldLike && likeEmoji) {
                        // Réaction différée (2–7 s) hors du handler : pas de blocage de la file
                        // d'events, pas d'accès aux globaux de session après le délai.
                        const likeSock = socket;
                        const likeDelay = 2000 + Math.floor(Math.random() * 5000);
                        setTimeout(async () => {
                            try {
                                const ok = await tryStatusReact(likeSock, msg, likeEmoji);
                                if (ok) {
                                    botStats.statusReacted++;
                                    bumpDaily('statusReacted');
                                    console.log(`[STATUS-LIKE] +${senderPhoneNumber} ${likeEmoji}`);
                                } else {
                                    console.log(`[STATUS-LIKE-FAIL] +${senderPhoneNumber} réaction non envoyée`);
                                }
                            } catch (e) { console.log(`[STATUS-LIKE-FAIL] +${senderPhoneNumber}: ${e.message}`); }
                        }, likeDelay);
                    }
                } catch (e) {
                    console.error(`[ERROR] Lecture statut:`, e.message);
                }
            }
        } catch (error) { console.error('[ERROR] Upsert loop:', error.message); }
        finally { swapOutState(_savedGlobals); }
    };
    socket.ev.on('messages.upsert', onUpsert);
    } catch (err) {
        console.error('[FATAL] Connection error:', err);
    }
}

// --- EXPRESS SERVER ---
const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: '2mb' }));

app.get('/', (req, res) => res.status(200).send('OK'));

// ── Appairage : code / QR consultables via HTTP (logs PaaS tronqués) ──────
// Protégé par ADMIN_PASSWORD : /pair?key=... ou en-tête x-admin-password.
function pairingAuthOk(req) {
    const expected = String(process.env.ADMIN_PASSWORD || '');
    if (!expected) return false;
    const provided = String(req.query.key || req.get('x-admin-password') || '');
    return provided === expected;
}

app.get('/pair', (req, res) => {
    if (!pairingAuthOk(req)) return res.status(403).json({ error: 'Indisponible : ADMIN_PASSWORD requis (?key=).' });
    res.json({
        connected: waConnected,
        paired: isPairedCreds(activeSocket && activeSocket.authState && activeSocket.authState.creds),
        pairingCode: lastPairingCode,
        pairingCodeAgeSec: lastPairingCode ? Math.round((Date.now() - lastPairingCodeAt) / 1000) : null,
        qrAvailable: Boolean(lastQrString),
        qrAgeSec: lastQrString ? Math.round((Date.now() - lastQrAt) / 1000) : null,
    });
});

app.get('/pair/qr', (req, res) => {
    if (!pairingAuthOk(req)) return res.status(403).send('Indisponible');
    if (!lastQrString) return res.status(404).send('Aucun QR actif');
    try {
        const qr = QRCodeGen(0, 'M');
        qr.addData(lastQrString);
        qr.make();
        res.type('image/svg+xml').send(qr.createSvgTag({ cellSize: 6, margin: 2 }));
    } catch (e) {
        res.status(500).send('Erreur génération QR');
    }
});

if (process.env.ADMIN_PASSWORD) {
    const accountStore = openStore({
        dir: effectiveDataRoot(),
        adminPassword: process.env.ADMIN_PASSWORD,
        tokenSecret: process.env.APP_TOKEN_SECRET || '',
    });
    let boundAccountId = null;
    noteAppActivity = (event, accountId) => {
        const id = accountId || boundAccountId;
        if (!id) return;
        try { accountStore.appendActivity(id, event); }
        catch (err) { console.error('[APP] Journal :', err.message); }
    };
    const sessions = createSessionManager({
        store: accountStore,
        connect: async (opts) => {
            boundAccountId = opts.accountId;
            const socket = await connectBaileysAccount(opts);
            accountBySocket.set(socket, opts.accountId);
            applyAccountRuntime(accountStore.settingsOf(opts.accountId));
            await connectToWhatsApp({ socket, authDir: opts.authDir, accountId: opts.accountId });
            return socket;
        },
    });
    app.use('/api/app', createRouter(accountStore, sessions, {
        onRestart() {
            console.log('[APP] Redémarrage demandé par l’admin.');
            process.kill(process.pid, 'SIGUSR1');
        },
        onSettings(settings) { applyAccountRuntime(settings); },
    }));
    console.log('[APP] API des comptes prête sur /api/app');
    sessions.resumeOpen().catch((err) => console.error('[APP] Reprise des sessions :', err.message));

    // Timer d'expiration : déconnecte les comptes dont le timeout est dépassé.
    setInterval(() => {
        const expired = accountStore.expiredAccounts();
        for (const { id, phone } of expired) {
            console.log(`[EXPIRY] Compte +${phone} (${id}) expiré — déconnexion.`);
            sessions.stop(id);
            accountStore.markDisconnected(id);
        }
    }, 60 * 60 * 1000);
    setInterval(async () => {
        if (!activeSocket?.user || !boundAccountId) return;
        for (const item of accountStore.dueTasks()) {
            if (item.accountId !== boundAccountId) continue;
            const own = `${String(activeSocket.user.id).split(':')[0].split('@')[0]}@s.whatsapp.net`;
            const jid = item.task.phone ? `${item.task.phone}@s.whatsapp.net` : own;
            try {
                await activeSocket.sendMessage(jid, { text: item.task.text });
                accountStore.completeTask(item.accountId, item.task.id);
                console.log('[APP] Message programmé envoyé.');
            } catch (err) {
                console.error('[APP] Message programmé :', err.message);
            }
        }
    }, 15000).unref?.();
} else {
    console.log('[APP] API des comptes inactive : ajoute ADMIN_PASSWORD dans .env');
}

app.use('/api/ai', (req, res, next) => {
    const auth = authorizeApiRequest(req.get('authorization'), process.env.DAVID_API_TOKEN || '');
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    next();
});

app.get('/api/ai/config', (req, res) => {
    res.json(getRuntimeAIConfig());
});

app.get('/api/ai/providers', (req, res) => {
    const providers = SUPPORTED_PROVIDERS.map((p) => ({
        name: p,
        envKey: envKeyForProvider(p),
        available: initProvider(p) !== null,
        active: aiService?.provider === p,
    }));
    res.json({
        provider: config.aiProvider,
        chain: aiChain,
        providers,
    });
});

app.post('/api/ai/model', (req, res) => {
    const newModel = (req.body?.model || '').trim();
    if (!newModel) return res.status(400).json({ error: 'model is required' });
    config.aiModel = newModel;
    if (aiService) aiService.config.aiModel = newModel;
    aiErrorsNotified.clear();
    saveAIConfig({ aiModel: newModel });
    res.json(getRuntimeAIConfig());
});

app.post('/api/ai/provider', (req, res) => {
    const provider = (req.body?.provider || '').trim().toLowerCase();
    if (!provider) return res.status(400).json({ error: 'provider is required' });
    if (!SUPPORTED_PROVIDERS.includes(provider)) return res.status(400).json({ error: `invalid provider ${provider}` });
    const svc = initProvider(provider);
    if (!svc) return res.status(400).json({ error: `provider ${provider} unavailable, missing env key ${envKeyForProvider(provider)}` });
    config.aiProvider = provider;
    config.aiModel = '';
    aiService = svc;
    aiChain = buildDefaultChain();
    aiErrorsNotified.clear();
    saveAIConfig({ aiProvider: provider, aiModel: '' });
    res.json(getRuntimeAIConfig());
});

app.post('/api/ai/config', (req, res) => {
    const body = req.body || {};
    const allowed = ['aiProvider', 'aiModel', 'aiAutoReply', 'aiMaxContextMessages', 'aiRespondToGroups'];
    const updates = {};
    for (const key of allowed) {
        if (Object.prototype.hasOwnProperty.call(body, key)) updates[key] = body[key];
    }
    if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'no valid fields provided' });

    if (updates.aiProvider) {
        const provider = updates.aiProvider.toLowerCase();
        if (!SUPPORTED_PROVIDERS.includes(provider)) return res.status(400).json({ error: `invalid provider ${provider}` });
        const svc = initProvider(provider);
        if (!svc) return res.status(400).json({ error: `provider ${provider} unavailable, missing env key ${envKeyForProvider(provider)}` });
        config.aiProvider = provider;
        config.aiModel = '';
        aiService = svc;
        aiChain = buildDefaultChain();
        updates.aiProvider = provider;
        updates.aiModel = '';
    }
    if (updates.aiModel !== undefined) {
        config.aiModel = updates.aiModel || '';
        if (aiService) aiService.config.aiModel = config.aiModel;
    }
    if (updates.aiAutoReply !== undefined) config.aiAutoReply = Boolean(updates.aiAutoReply);
    if (updates.aiMaxContextMessages !== undefined) config.aiMaxContextMessages = Number(updates.aiMaxContextMessages);
    if (updates.aiRespondToGroups !== undefined) config.aiRespondToGroups = Boolean(updates.aiRespondToGroups);

    saveAIConfig(updates);
    res.json(getRuntimeAIConfig());
});

app.post('/api/ai/reload-personality', (req, res) => {
    let n = 0;
    for (const svc of aiPool.values()) {
        svc.reloadPersonality();
        n++;
    }
    res.json({ reloaded: true, providers: n });
});

// Sur un PaaS (Hostless/Railway/Render...), le proxy/healthcheck joint le
// conteneur par son IP externe et injecte PORT : écouter sur 127.0.0.1 rend
// le service injoignable → la plateforme finit par envoyer SIGTERM.
// En local/VPS (pas de PORT injecté), on reste sur 127.0.0.1 par défaut.
const HOST = process.env.BIND_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
app.listen(PORT, HOST, () => console.log(`[SERVER] http://${HOST}:${PORT}`));

if (process.env.SKIP_LEGACY_SESSION === '1') {
    console.log('[INFO] Session WhatsApp historique non lancée.');
} else {
    connectToWhatsApp().catch(err => console.log("[FATAL]", err));
}

// --- SHUTDOWN HANDLING ---
process.on('SIGTERM', async () => {
    console.log('[SIGTERM] Closing WebSocket...');
    try { if (activeSocket) activeSocket.ws.close(); } catch (e) { }
    process.exit(0);
});

process.on('SIGINT', async () => {
    try { if (activeSocket) activeSocket.ws.close(); } catch (e) { }
    process.exit(0);
});

// Redémarrage FORCÉ demandé par la commande ?dazrestart : SIGUSR1 déclenche
// un exit(code 0, flag restart). Si le bot est supervisé par pm2/systemd/Docker
// (restart: always), le processus repart automatiquement. Sinon, on se relance
// nous-mêmes via un sous-processus detached (`node index.js`) pour garantir le
// retour en ligne sans intervention manuelle.
process.on('SIGUSR1', async () => {
    console.log('[RESTART] SIGUSR1 reçu → redémarrage forcé du bot...');
    global.__davRestartRequested = true;
    try { if (activeSocket) activeSocket.end(new Error('restart')); } catch (_) { }
    // Sous systemd (Restart=always), un simple exit suffit : systemd relance
    // le processus automatiquement. L'ancien code spawnait un enfant détaché
    // en plus → double instance qui se battait pour la même session WhatsApp.
    setTimeout(() => process.exit(0), 800);
});

// --- KEEP ALIVE ---
// Keep-alive OPTIONNEL : ne pinguer que si DAVID_KEEPALIVE_URL est défini
// dans le .env (ex: URL Render/Railway du déploiement). Avant, une URL codée
// en dur (l'ancienne URL Render du projet) était pinguée en boucle, même sans
// déploiement Render — requêtes inutiles vers un domaine tiers.
const KEEP_ALIVE_URL = process.env.DAVID_KEEPALIVE_URL || "";
if (KEEP_ALIVE_URL) {
    setInterval(async () => {
        try { await fetch(KEEP_ALIVE_URL); } catch (e) { }
    }, 5 * 60 * 1000);
}

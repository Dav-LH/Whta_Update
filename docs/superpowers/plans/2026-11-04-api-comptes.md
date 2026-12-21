# API comptes — plan d’implémentation (tranche 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Exposer sur le VPS l’API que l’app téléphone appellera : admin, membres, réglages par boutons, journal, stats et sticker, sans ouvrir la session WhatsApp.

**Architecture:** Un store JSON sur disque (`data/`) et un routeur Express monté sur `/api/app`. Les routes `/api/ai` gardent leur jeton séparé. Les sessions Baileys multiples et l’app native sont les tranches suivantes : elles liront ce store.

**Tech Stack:** Node.js, Express 5, `node:test`, `crypto.scrypt`.

**Hors de cette tranche:** QR WhatsApp réel, plusieurs sockets Baileys, écrans téléphone.

---

### Task 1: Store utilisateurs, comptes, journal

**Files:**
- Create: `lib/accountStore.js`
- Test: `test/appApi.test.js`

- [x] Créer le store : hash scrypt, jeton HMAC avec `tokenVersion`, admin depuis `ADMIN_PASSWORD`, inscription membre + un compte, réglages isolés, journal, empreinte de sticker.
- [x] Tests du store via l’API (tâche 2).

### Task 2: Routeur HTTP

**Files:**
- Create: `lib/appApi.js`
- Test: `test/appApi.test.js`

- [x] `POST /api/app/auth/register`, `POST /api/app/auth/login`
- [x] `GET/POST /api/app/accounts`, `PATCH` réglages et nom, `DELETE`
- [x] `GET /api/app/activity`, `GET /api/app/stats`, sticker `PUT` + `GET`
- [x] Un membre reçoit 403 sur le compte d’un autre. Couper un compte invalide son jeton.

### Task 3: Brancher le bot

**Files:**
- Modify: `index.js`
- Modify: `.env.example`, `.gitignore`

- [x] Monter le routeur seulement si `ADMIN_PASSWORD` est défini.
- [x] Limiter l’ancien verrou `DAVID_API_TOKEN` à `/api/ai`.

### Task 4: Vérifier

- [x] `node --test test/appApi.test.js test/fixes.test.js` — 5 tests passent.

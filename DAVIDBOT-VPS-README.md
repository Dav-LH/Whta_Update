# DavidBot (DazBot13) — Documentation Serveur VPS

## Vue d'ensemble

Bot WhatsApp basé sur **DazBot13** + **Baileys v7**, déployé sur un VPS Linux.
Deux instances tournent en parallèle via systemd :

| Instance | Service | Fichier | Rôle | Mode WhatsApp |
|---|---|---|---|---|
| **Bot principal** | `davidbot` | `index.js` | Toutes les commandes, anti-delete, statuts, IA, VU | Android (hybride) |
| **VU Android** | `davidbot-vu` | `vu-android.mjs` | Capture vue unique uniquement (backup) | Windows (rc18 fork) |

---

## Architecture des fichiers

```
/opt/davidbot/
├── index.js                  # Point d'entrée principal (DazBot13)
├── vu-android.mjs            # Instance VU-only (ESM, fork QadeerXTech rc18)
├── vu-android.js             # Ancienne version CJS (non utilisée)
├── config.js                 # Configuration (emojis, IA, timezone, etc.)
├── .env                      # Variables sensibles (OWNER_NUMBER, clés API, WA_DEVICE)
├── package.json              # Dépendances npm
├── purge-auth.sh             # Health check + purge LID/tctoken (cron */30)
├── purge-auth.log            # Logs du health check
│
├── aiService.js              # Service chatbot IA (Gemini/OpenRouter/OpenAI/Mercury)
├── antidelete.js             # Récupération messages supprimés
├── scheduler.js              # Planification de messages/statuts
├── runtimeState.js           # Persistance de l'état runtime (focus, fantôme, etc.)
├── commandName.js            # Registre des noms de commandes
├── apiAuth.js                # Authentification API locale
├── watchdog.js               # Nettoyage auto fichiers temp (toutes les 6h)
├── tiktok.js                 # Téléchargement TikTok sans filigrane
├── facebook.js               # Téléchargement vidéos Facebook
├── screenshot.js             # Capture d'écran de pages web
├── tagall.js                 # Mention tous les membres d'un groupe
├── host.js                   # Infos machine (?host)
├── personality.json          # Personnalité IA (prompt + exemples)
│
├── lib/
│   ├── vvArchive.js          # Archive locale des VU (métadonnées + média, cap 200)
│   ├── recoverForward.js     # Forward des récupérations (VU + anti-delete) au owner
│   ├── viewOnceSticker.js    # Gestion stickers VU
│   ├── baileysConnect.js     # Connexion Baileys (gestion WA_DEVICE)
│   ├── sessionManager.js     # Gestion des sessions auth
│   ├── accountStore.js       # Stockage comptes
│   └── appApi.js             # API HTTP locale
│
├── auth_info_baileys/        # Session WhatsApp chiffrée (NE PAS TOUCHER)
├── data/
│   ├── vu-android-auth/      # Session WhatsApp de l'instance VU
│   ├── vv_media/             # Médias VU capturés
│   ├── vv_archive.json       # Index des VU archivées
│   ├── accounts/             # Données comptes (7.4 GB — multi-device cache)
│   └── db.json               # Base de données locale
│
├── runtime_state.json        # État courant (focus, fantôme, anti-delete, préfixe)
├── scheduled_tasks.json      # Tâches planifiées persistées
├── focus_vv.json             # Interrupteur VU
├── deaf_state.json           # État du détecteur de blocage sourd
│
├── node_modules/             # Dépendances (101 MB)
│   ├── @whiskeysockets/baileys/  # Baileys v7 rc14 (bot principal)
│   └── qadeerxtechxbaileys/     # Fork QadeerXTech rc18 (instance VU)
│
├── test/                     # Tests unitaires
├── docs/                     # Documentation interne
├── Dockerfile                # Build Docker (optionnel)
└── docker-entrypoint.sh      # Entrypoint Docker
```

---

## Configuration

### `.env` (variables sensibles)

| Variable | Obligatoire | Description |
|---|---|---|
| `OWNER_NUMBER` | Oui | Numéro WhatsApp owner sans `+` (ex: `22941818520`) |
| `WA_DEVICE` | Oui | `android` = VU activées, `chrome` = stable sans VU |
| `GEMINI_API_KEY` | Non | Clé Google AI Studio (gratuit) pour le chatbot IA |
| `OPENAI_API_KEY` | Non | Clé OpenAI pour le chatbot IA |
| `OPENROUTER_API_KEY` | Non | Clé OpenRouter pour le chatbot IA |
| `MERCURY_API_KEY` | Non | Clé Mercury pour le chatbot IA |
| `ADMIN_PASSWORD` | Non | Mot de passe API locale (défaut: `davidbot-local`) |
| `BIND_HOST` | Non | Adresse d'écoute API (défaut: `127.0.0.1`) |

### `config.js` (comportement du bot)

Tout est documenté dans le fichier. Points clés :
- `prefix`: préfixe des commandes (défaut: `?`)
- `reactionEmojis`: emojis pour les réactions aux statuts
- `antiDeleteEnabled`: récupération des messages supprimés
- `recoverToSelf`: envoyer les récupérations dans la discussion perso
- `aiProvider` / `aiModel`: provider et modèle IA
- `timezone`: fuseau horaire (défaut: `Africa/Porto-Novo` UTC+1)

---

## Services systemd

### Bot principal — `davidbot.service`

```ini
# /etc/systemd/system/davidbot.service
[Unit]
Description=DavidBot WhatsApp (david)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=david
Group=david
WorkingDirectory=/opt/davidbot
EnvironmentFile=/opt/davidbot/.env
Environment=NODE_ENV=production
ExecStart=/usr/local/bin/node index.js
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=davidbot

[Install]
WantedBy=multi-user.target
```

### Instance VU — `davidbot-vu.service`

```ini
# /etc/systemd/system/davidbot-vu.service
[Unit]
Description=DavidBot VU-Only Android Instance
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=david
Group=david
WorkingDirectory=/opt/davidbot
EnvironmentFile=/opt/davidbot/.env
Environment=NODE_ENV=production
ExecStart=/usr/local/bin/node vu-android.mjs
Restart=always
RestartSec=15
StandardOutput=journal
StandardError=journal
SyslogIdentifier=davidbot-vu

[Install]
WantedBy=multi-user.target
```

### Commandes utiles

```bash
# Démarrer / arrêter / redémarrer
sudo systemctl start davidbot
sudo systemctl stop davidbot
sudo systemctl restart davidbot

# Logs en temps réel
journalctl -u davidbot -f
journalctl -u davidbot-vu -f

# Status
systemctl status davidbot
systemctl status davidbot-vu
```

---

## Mécanismes anti-freeze (5 couches)

### 1. Watchdog interne (index.js)
- Vérifie l'activité toutes les **2 min**
- Si 0 event pendant **10 min** → `process.exit(1)` → systemd relance
- Configurable via `WATCHDOG_IDLE_MIN` dans `.env`

### 2. Détecteur DEAF (index.js)
- Détecte le "blocage sourd" : bot connecté mais ne reçoit plus de messages
- Si 10 min sans notify → ferme le socket et reconnecte (jusqu'à 3 tentatives)
- Backoff : 2 min → 5 min → 10 min
- Envoie un DM d'alerte au owner
- Configurable : `DEAF_IDLE_MIN`, `DEAF_OFFLINE_MIN`, `DEAF_MAX_ATTEMPTS`

### 3. Purge VV pending (index.js)
- TTL sur les VU en attente → pas d'accumulation mémoire

### 4. Purge contacts/stats (index.js)
- Cap à 10 000 contacts en mémoire
- Cap à 500 entrées stats par user
- Nettoyage toutes les heures

### 5. Health check cron (purge-auth.sh)
- Tourne toutes les **30 min** via crontab
- Vérifie l'activité sur 15 min (messages, statuts, commandes, watchdog)
- Restart uniquement si **0 activité ET uptime > 15 min**
- Purge aussi les fichiers LID (>5000) et tctoken (>200) dans auth_info_baileys

### Crontab (root)

```
*/30 * * * * /opt/davidbot/purge-auth.sh >> /opt/davidbot/purge-auth.log 2>&1
```

---

## Méthode hybride Chrome → Android (Vue Unique)

WhatsApp refuse l'appairage direct en mode Android (erreur 401). La solution :

1. **Pairer en Chrome/Windows** : `WA_DEVICE=chrome` dans `.env` → démarrer → scanner le QR
2. **Basculer en Android** : `WA_DEVICE=android` dans `.env` → redémarrer **sans** effacer `auth_info_baileys/`
3. Le bot se reconnecte comme Android avec la session Chrome → VU récupérées

### Rollback (si instabilité Android)

```bash
# Revenir en mode Chrome (stable, sans VU)
sed -i 's/^WA_DEVICE=.*/WA_DEVICE=chrome/' /opt/davidbot/.env
sudo systemctl restart davidbot
```

La variable `WA_DEVICE` est lue dans `index.js` :
```js
browser: (process.env.WA_DEVICE === 'android')
    ? Browsers.android('13')
    : Browsers.windows('10'),
```

---

## Instance VU Android (`vu-android.mjs`)

Instance séparée dédiée uniquement à la capture de vues uniques.

- Utilise le fork **QadeerXTech Baileys rc18** (ESM)
- Mode `Browsers.windows('10')` (Android cause 401)
- Ne traite que les messages `viewOnceMessage` / `V2` / `V2Extension`
- Forward automatiquement les VU au owner (`22941818520@s.whatsapp.net`)
- Auth séparée : `data/vu-android-auth/`

### Pourquoi ESM ?

Le fork QadeerXTech déclare `"type": "module"` dans son package.json → obligation d'utiliser `import` au lieu de `require()`. D'où l'extension `.mjs`.

---

## Commandes WhatsApp

Préfixe : `?` (modifiable via `?setprefix`)

### Statuts
| Commande | Description |
|---|---|
| `?dazstatus on/off` | Réactions globales aux statuts |
| `?dazstatusuni <emoji>` | Forcer un emoji spécifique |
| `?dazonly add/remove/list/off <num> [emoji]` | Focus Like sur des numéros |
| `?dazdiscrete add/remove/list <num>` | Vu sans emoji |
| `?dazview on/off` | Mode vu-seul global |

### Anti-Delete
| Commande | Description |
|---|---|
| `?antidelete on/off` | Toggle global anti-delete |
| `?dazantionly add/remove/list/off <num\|here>` | Focus anti-delete |
| `?dazself on/off` | Récupérations → discussion perso |

### Vue Unique
| Commande | Description |
|---|---|
| `?dazvv on/off` | Capture VU globale |
| `?vv` | Interrupteur VU |

### Planification
| Commande | Description |
|---|---|
| `?planmsg HH:MM <num>` / `?pm` | Programmer un message privé |
| `?planstatus HH:MM` / `?ps` | Programmer un statut |
| `?planlist` / `?pl` | Lister les tâches |
| `?plancancel <id>` / `?pc` | Annuler une tâche |

### Chatbot IA
| Commande | Description |
|---|---|
| `?dazai on/off` | Activer/couper l'auto-réponse IA |
| `?dazai stats` | Statistiques IA |
| `?dazai model <nom>` | Changer le modèle |
| `?dazai clear [all]` | Effacer l'historique |
| `?dazai reload` | Recharger personality.json |
| `?dazai key set <provider> <clé>` | Ajouter une clé API |

### Autres
| Commande | Description |
|---|---|
| `?menu` / `?help` | Menu complet |
| `?ghost on/off` | Mode fantôme |
| `?dazsticker` | Télécharger un sticker |
| `?dazstats` | Statistiques globales |
| `?dazreset` | Reset tous les focus |
| `?tagall` | Mentionner tout un groupe |
| `?tt <url>` | Télécharger TikTok |
| `?fb <url>` | Télécharger Facebook |
| `?ss <url>` | Capture d'écran |
| `?host` | Infos machine |
| `?redemarrer` | Redémarrer le bot |
| `?setprefix <symbole>` | Changer le préfixe |

---

## Dépannage

### Le bot ne répond plus
```bash
# Vérifier le status
systemctl status davidbot
# Logs récents
journalctl -u davidbot --since "10 minutes ago" --no-pager | tail -30
# Forcer un restart
sudo systemctl restart davidbot
```

### Erreur 401 (session invalide)
```bash
# Supprimer la session et re-pairer
sudo systemctl stop davidbot
rm -rf /opt/davidbot/auth_info_baileys/*
# Mettre WA_DEVICE=chrome dans .env
sudo systemctl start davidbot
# Scanner le QR, puis basculer WA_DEVICE=android et restart
```

### Mémoire élevée (>1 GB)
Normal après plusieurs jours. Un restart suffit :
```bash
sudo systemctl restart davidbot
```

### Déconnexions 408 fréquentes
Normal — c'est un idle timeout WhatsApp. Le bot se reconnecte seul en ~10s.
Plus fréquent en mode Android qu'en mode Chrome.

### Disque plein
```bash
# Vérifier
df -h /
# Les gros consommateurs
du -sh /opt/davidbot/data/accounts/   # Cache multi-device (peut être purgé)
du -sh /opt/davidbot/auth_info_baileys/  # LID mappings (purgés par cron)
du -sh /opt/davidbot/purge-auth.log   # Tronquer si trop gros
```

### Rollback purge-auth.sh
```bash
cp /opt/davidbot/purge-auth.sh.bak.old /opt/davidbot/purge-auth.sh
```

---

## Prérequis serveur

- **Node.js** : v22.x (installé : v22.23.5)
- **RAM** : ~200-700 MB (selon uptime). VPS 1 GB minimum, 2 GB recommandé
- **Disque** : ~8 GB utilisé (dont 7.4 GB cache accounts)
- **Réseau** : ports sortants 443/5222 (WhatsApp). Port 3000 en local (API)
- **User** : `david` (les services tournent sous ce user)

---

## Sécurité

- `auth_info_baileys/` contient les clés Signal chiffrées → NE JAMAIS partager
- `.env` contient les clés API → NE JAMAIS commiter
- Le bot n'écoute que les commandes du `OWNER_NUMBER`
- L'API locale est protégée par `ADMIN_PASSWORD` et n'écoute que `127.0.0.1`

---

*DazBot13 — Node.js + Baileys v7 — Déployé le 2026-12-05*

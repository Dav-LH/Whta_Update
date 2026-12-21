# App native centrale — design

Date : 2026-11-04

## But

Remplacer le pilotage du bot dans la discussion WhatsApp par une application installée sur le téléphone. Le bot tourne sur un VPS. Plusieurs personnes peuvent s’inscrire. Chacune ne voit que son numéro. L’administrateur voit tout, au même endroit.

## Décisions figées

- Application native, une seule base de code, installable sur Android et iPhone, hors store. Le téléphone parle au VPS. Il ne parle pas à WhatsApp.
- Un processus Node sur le VPS garde toutes les sessions WhatsApp et expose une API HTTPS. Nginx termine le TLS. L’adresse du VPS est compilée dans l’app.
- Pas d’invitation. Posséder le fichier de l’app suffit pour créer un compte membre.
- Le compte admin est créé sur le VPS par un mot de passe que seul l’administrateur connaît. La première inscription depuis l’app ne devient pas admin.
- Un membre a un login et un seul numéro WhatsApp. Il choisit son mot de passe. Il lie son WhatsApp lui-même, par QR ou par code à 8 chiffres.
- Les clés de session WhatsApp restent sur le VPS. Le téléphone ne garde que le jeton de connexion.
- Dans l’app, chaque commande est un bouton ou un interrupteur. Le client ne tape pas de nom de commande.
- Taper la commande dans WhatsApp reste possible pour toutes les commandes, y compris la vue unique. Le sticker personnel est un geste en plus, pas un remplacement.
- Le planificateur dans l’app ne programme que du texte. Photos et vidéos programmées restent une action WhatsApp.
- La capture automatique de toutes les vues uniques suit l’interrupteur du compte. Sans cet interrupteur, une vue unique n’est récupérée que si le client répond avec son sticker ou avec la commande texte.

## Rôles

**Admin.** Login issu du mot de passe du VPS. Il voit tous les comptes, une vue « Tout » pour l’activité et les stats, et il peut ouvrir n’importe quel compte pour le piloter. Il peut couper un compte. Couper ferme la session WhatsApp, efface le dossier de session, invalide le jeton, retire le compte de la liste, et renvoie l’app de cette personne à l’écran de connexion.

**Membre.** Même app, mot de passe qu’il a choisi, stocké hashé sur le VPS. Il voit uniquement son numéro : contrôle, fil, stats, liaison WhatsApp, sticker. Il ne crée pas d’autre compte. Un appel vers le compte d’un autre est refusé et l’écran ne change pas.

## Écrans

**Connexion.** Identifiant et mot de passe. L’admin utilise l’identifiant réservé `admin` et le mot de passe du VPS. Un nouveau membre choisit son identifiant et son mot de passe. Jeton conservé sur le téléphone. Réouverture directe sur le dernier compte si le jeton est encore valable. Le nom affiché d’un compte WhatsApp est le nom WhatsApp une fois lié. L’admin peut le renommer.

**Comptes (admin).** Nom, numéro, état : connecté, en attente de QR, coupé. Ajouter un compte pour soi, renommer, déconnecter, supprimer. Supprimer efface la session sur le VPS. Le sélecteur de compte reste visible au-dessus des trois écrans. Il inclut « Tout ».

**Liaison.** Le VPS ouvre une session et renvoie le QR ou le code à 8 chiffres seulement au téléphone de ce login. Le QR est renouvelé tout seul quand il expire (environ une minute). Fermer l’app pendant le scan reprend la tentative à la réouverture. Après cinq refus WhatsApp, le VPS s’arrête et l’app affiche « session à refaire ».

**Contrôle**, pour le compte sélectionné. Chaque action est un bouton, un interrupteur, ou un champ court (numéro, emoji, heure). Aucun écran ne demande de saisir `?commande`.

- Statuts : like auto, vision seule, emoji fixe, listes focus, discret, blocage.
- Fantôme et reset des focus.
- Réservés à l’admin : redémarrage du processus et diagnostic de la machine. Un membre n’a pas ces boutons.
- Anti-delete : tout, statuts seuls, numéros suivis, groupes ignorés.
- Vue unique : interrupteur de la capture, bouton de test.
- IA : marche / arrêt, fournisseur, modèle, listes autorisées, bloquées, romantiques.
- Planificateur : liste, annulation, ajout d’un texte.
- Sticker : image actuelle et bouton pour le changer.

La même action faite par un bouton ou par une commande WhatsApp écrit le même réglage.

**Activité.** Fil du plus récent au plus ancien : message supprimé récupéré, vue unique récupérée (sticker ou commande texte), réponse envoyée par l’IA. Chaque ligne a l’heure, le numéro et le contenu. Le média est téléchargé seulement quand on ouvre la ligne. L’admin a le fil fusionné « Tout » et le fil d’un compte. Un membre n’a que le sien.

**Stats.** Temps en ligne, likes, suppressions récupérées, réponses IA, top des contacts. Vues : aujourd’hui, 7 jours, depuis le démarrage. Même découpage admin / membre que l’activité.

Menu du bas : Contrôle, Activité, Stats.

## Sticker vue unique

Chaque compte a au plus un sticker. Le client l’envoie dans sa discussion WhatsApp. Le VPS enregistre l’empreinte du fichier et l’app affiche l’image. Le changer remplace l’empreinte.

Répondre à une vue unique avec ce sticker récupère le média et l’envoie dans la discussion privée de ce compte. La commande texte fait la même chose. Une ligne est ajoutée à son fil. L’empreinte d’un autre compte ne déclenche rien.

L’admin voit le sticker en ouvrant le Contrôle de ce compte. Il ne s’en sert pas à la place du client.

## Données

- Réglages, listes, tâches texte, empreinte du sticker et journal d’activité sont écrits sur le disque du VPS, un espace par compte.
- Un réglage envoyé alors que WhatsApp est coupé est enregistré et appliqué à la reconnexion. L’app le dit.
- Le journal reçoit une ligne par suppression récupérée, vue unique récupérée et réponse IA. Une ligne qui n’a pas pu s’écrire est notée dans les logs du VPS. Le fil affiché ne se bloque pas.
- Les médias du journal restent sur le disque du VPS.

## Erreurs

- Réseau coupé ou VPS injoignable : l’écran reste ouvert, indique que le serveur ne répond pas, et propose de réessayer.
- Mot de passe faux : on reste sur la connexion.
- Jeton révoqué ou inconnu : retour à la connexion, sans afficher les données précédentes.

## Tests

Automatiques, sans connexion WhatsApp réelle :

- Le mot de passe du VPS ouvre l’admin. Une inscription depuis l’app crée un membre.
- Un membre ne lit et ne modifie que son numéro.
- Couper un compte efface la session, invalide le jeton, et le retire de la liste admin.
- Un réglage du compte A ne change pas B et survit au redémarrage du processus.
- Une ligne d’activité de A est lisible par A et par l’admin, pas par B.
- L’empreinte du sticker de A ne déclenche pas la récupération sur B.

À la main, une fois, avec deux téléphones : l’admin, un membre qui s’inscrit, lie son numéro, pose son sticker, répond à une vue unique avec ce sticker, change un réglage, puis se fait couper.

## Hors de cette version

- Codes d’invitation.
- Publication sur un store.
- Programmer une photo ou une vidéo depuis l’app.
- Application web séparée du bot.

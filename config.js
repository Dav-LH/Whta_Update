module.exports = {
    // Command prefix
    prefix: "?",

    // List of owner numbers or IDs (LIDs)
    // Numéro lu depuis .env (OWNER_NUMBER) — ne pas mettre ton vrai numéro ici.
    owners: (String(process.env.OWNER_NUMBER || '').replace(/\D/g, '')
        ? [String(process.env.OWNER_NUMBER).replace(/\D/g, '')]
        : []),

    // Array of emojis the bot will randomly choose from to react to statuses
    reactionEmojis: ["🩷", "❤️", "💙", "🖤", "❤️", "🔥", "🤍", "💞", "💕", "💓", "💝", "❤️", "🔥", "🫶", "🙌", "🌚", "🙂", "↔️", "🫶🏼", "👀", "🥺", "😎", "🤩"],

    // Optional auto-reply message sent to the user when a status is reacted to.
    // Set to empty string "" to disable auto-reply.
    autoReplyMessage: "",

    // Set to true to automatically like your own posted statuses
    likeMyOwnStatus: true,

    // If whitelist is not empty, the bot will ONLY react to statuses from these numbers.
    // Format must be: "COUNTRY_CODE_NUMBER@s.whatsapp.net"
    // e.g., ["1234567890@s.whatsapp.net"]
    whitelist: [],

    // If blacklist is not empty, the bot will IGNORE statuses from these numbers.
    // Format must be exactly like whitelist items.
    blacklist: [],

    // Set to true to use Pairing Code instead of QR code for login.
    // Override via USE_PAIRING_CODE=0|false to forcer le QR (instance 2).
    usePairingCode: !["0", "false", "no", "off"].includes(String(process.env.USE_PAIRING_CODE || "true").toLowerCase()),

    // Provide your phone number if using pairing code (e.g., "1234567890")
    // Include the country code but no '+' sign or spaces.
    // Lu depuis .env (OWNER_NUMBER) — ne pas mettre ton vrai numéro ici.
    phoneNumber: String(process.env.OWNER_NUMBER || '').replace(/\D/g, ''),

    // Nom du propriétaire affiché dans le message de connexion envoyé
    // dans la discussion perso au démarrage du bot. Si vide, le bot utilise
    // le pushName WhatsApp récupéré automatiquement à la connexion.
    ownerName: "David",

    // Numéro du propriétaire affiché dans le message de connexion (sans +).
    // Peut être différent du numéro d'appairage (phoneNumber) si tu veux
    // afficher un autre numéro de contact.
    // Lu depuis .env (OWNER_NUMBER) — ne pas mettre ton vrai numéro ici.
    ownerNumber: String(process.env.OWNER_NUMBER || '').replace(/\D/g, ''),

    // URL de la bannière envoyée à chaque connexion dans la discussion perso.
    // Laisse vide pour désactiver l'image (le bot enverra juste le texte).
    bootBannerUrl: "",

    // Citations affichées dans le message de connexion (toutes affichées).
    // Ajoute / supprime / modifie librement.
    bootQuotes: [
        "Et tout ça 🤒, c'est le destin 🫠🤲🧎",
        "St4y F0cuS, St4Y D3termi4t3 🫠🤲🧎"
    ],
    
    // Supabase credentials for remote auth state storage 
    supabaseUrl: "", 
    supabaseKey: "", 

    // Anti-Delete settings
    antiDeleteEnabled: true,
    antiDeleteChat: "", // Default destination for deleted messages
    // Sous-toggle : si false, les statuts supprimés sont ignorés tandis que les
    // messages privés/groupes restent récupérés. Contrôle via `?antidelete
    // statut on|off` depuis WhatsApp.
    antiDeleteStatusEnabled: true,
    // Groupes (JIDs complets `<id>@g.us`) dont on ignore les suppressions —
    // utile pour ne pas polluer certaines discussions avec des récups. Géré
    // depuis WhatsApp via `?antidelete skip add|remove|list|clear <jid>`.
    antiDeleteSkipGroups: [],

    // Fuseau horaire utilisé pour interpréter les heures passées aux commandes
    // de planification (?planstatus / ?planmsg). Par défaut Africa/Porto-Novo
    // (UTC+1, Bénin). Change en "Europe/Paris", "America/New_York", etc.
    timezone: "Africa/Porto-Novo",

    // Global settings
    sendWelcomeMessage: true, // Whether to send a message to yourself when the bot connects

    // Récupération vers la discussion personnelle (chat « Message à moi-même »).
    // true  = tout ce que le bot récupère (messages supprimés + vues uniques)
    //         t'est renvoyé dans ta discussion perso.
    // false = les récupérations restent uniquement dans l'application.
    // Modifiable à chaud depuis WhatsApp : `?dazself on|off`.
    recoverToSelf: true,

    // ---------------------------------------------------------------
    // Chatbot IA (porté depuis david-1/Chat-Bot-Dav)
    // ---------------------------------------------------------------
    // Répond automatiquement aux messages privés texte via OpenRouter
    // (ou OpenAI) en imitant la personnalité définie dans personality.json.
    // Désactivé par défaut : active avec `?dazai on`.
    aiAutoReply: false,
    // "gemini" (Google AI Studio, plan gratuit généreux) |
    // "openrouter" | "openai" | "mercury"
    aiProvider: "openai",
    // Modèle exact côté provider. Gemini : "gemini-2.5-flash" (rapide, gratuit)
    // ou "gemini-2.5-pro". OpenRouter : "openai/gpt-4o-mini" par ex.
    // OpenAI : "gpt-4o-mini". Laisse "" pour prendre le défaut du provider.
    aiModel: "gpt-4o-mini",
    aiMaxContextMessages: 10,           // mémoire courte par contact
    aiRespondToGroups: false,           // true = répond aussi dans les groupes
    aiTypingDelayMsMin: 2500,           // délai min "typing" avant réponse
    aiTypingDelayMsMax: 8000,           // délai max (clampé, ~40ms/char)
    // Si non vide, le bot ne répond IA qu'à ces numéros (sans '+', ex "22955724800")
    aiAllowedNumbers: [],
    // Numéros à IGNORER même si autoReply est ON.
    aiBlockedNumbers: [],
    // Numéros traités en MODE ROMANTIQUE ("copines") : le bot utilise la
    // personnalité `romantic` de personality.json (mots doux, ton affectueux,
    // réassurance sur l'exclusivité) au lieu de la personnalité dav standard.
    // Ex : ['22955724800', '22912345678']
    aiRomanticNumbers: []
};

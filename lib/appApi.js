const express = require('express');

function sendError(res, err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[APP]', err);
    res.status(status).json({ error: status >= 500 ? 'Erreur interne.' : err.message });
}

function wrap(fn) {
    return (req, res) => {
        Promise.resolve()
            .then(() => fn(req, res))
            .catch((err) => sendError(res, err));
    };
}

function hostInfo() {
    const os = require('os');
    return {
        hostname: os.hostname(),
        platform: `${os.platform()} (${os.arch()})`,
        release: os.release(),
        cpu: os.cpus()[0]?.model || '',
        cores: os.cpus().length,
        memoryFreeGb: (os.freemem() / (1024 ** 3)).toFixed(2),
        memoryTotalGb: (os.totalmem() / (1024 ** 3)).toFixed(2),
        node: process.version,
        uptimeSec: Math.floor(process.uptime()),
    };
}

function createRouter(store, sessions = null, hooks = {}) {
    const router = express.Router();

    function actor(req) {
        return store.authenticate(req.get('authorization'));
    }

    router.post('/auth/register', wrap((req, res) => {
        res.status(201).json(store.register(req.body?.username, req.body?.password));
    }));

    router.post('/auth/login', wrap((req, res) => {
        res.json(store.login(req.body?.username, req.body?.password));
    }));

    router.get('/accounts', wrap((req, res) => {
        res.json({ accounts: store.listAccounts(actor(req)) });
    }));

    router.post('/accounts', wrap((req, res) => {
        res.status(201).json(store.createAccount(actor(req), req.body?.label));
    }));

    router.patch('/accounts/:id', wrap((req, res) => {
        const updated = store.updateAccount(actor(req), req.params.id, {
            label: req.body?.label,
            settings: req.body?.settings,
        });
        if (req.body?.settings && typeof hooks.onSettings === 'function') hooks.onSettings(updated.settings);
        res.json(updated);
    }));

    router.delete('/accounts/:id', wrap((req, res) => {
        if (sessions) sessions.stop(req.params.id);
        res.json(store.removeAccount(actor(req), req.params.id));
    }));

    router.post('/accounts/:id/pair', wrap(async (req, res) => {
        if (!sessions) {
            res.status(503).json({ error: 'Liaison WhatsApp indisponible.' });
            return;
        }
        res.json(await sessions.start(actor(req), req.params.id, req.body || {}));
    }));

    router.get('/accounts/:id/pair', wrap((req, res) => {
        res.json(store.readLink(actor(req), req.params.id));
    }));

    router.put('/accounts/:id/sticker', wrap((req, res) => {
        res.json(store.setSticker(actor(req), req.params.id, req.body?.hash, req.body?.imageBase64));
    }));

    router.get('/accounts/:id/sticker', wrap((req, res) => {
        res.json(store.readSticker(actor(req), req.params.id));
    }));

    router.get('/activity', wrap((req, res) => {
        res.json({ events: store.listActivity(actor(req), req.query.account || '') });
    }));

    router.get('/activity/:eventId/media', wrap((req, res) => {
        res.json({ mediaBase64: store.readActivityMedia(actor(req), req.params.eventId) });
    }));

    router.get('/stats', wrap((req, res) => {
        res.json(store.stats(actor(req), req.query.account || '', req.query.range || 'boot'));
    }));

    router.post('/accounts/:id/sticker/arm', wrap((req, res) => {
        res.json(store.armSticker(actor(req), req.params.id));
    }));

    router.post('/accounts/:id/tasks', wrap((req, res) => {
        res.status(201).json(store.addTask(actor(req), req.params.id, req.body || {}));
    }));

    router.delete('/accounts/:id/tasks/:taskId', wrap((req, res) => {
        res.json(store.removeTask(actor(req), req.params.id, req.params.taskId));
    }));

    router.get('/admin/host', wrap((req, res) => {
        const user = actor(req);
        if (user.role !== 'admin') {
            res.status(403).json({ error: 'Réservé à l’admin.' });
            return;
        }
        res.json(hostInfo());
    }));

    router.post('/admin/restart', wrap((req, res) => {
        const user = actor(req);
        if (user.role !== 'admin') {
            res.status(403).json({ error: 'Réservé à l’admin.' });
            return;
        }
        res.json({ ok: true });
        if (typeof hooks.onRestart === 'function') {
            setTimeout(() => hooks.onRestart(), 200);
        }
    }));

    return router;
}

function createApp(store, sessions = null) {
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api/app', createRouter(store, sessions));
    return app;
}

module.exports = { createRouter, createApp };

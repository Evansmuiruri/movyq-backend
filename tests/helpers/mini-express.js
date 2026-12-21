/**
 * A tiny in-process stand-in for express, used only by the tests. It lets the REAL server.js,
 * routers, sanitiser and auth middleware run without opening a network port.
 * Supports what this project uses: app.use / app.get, Router get/post/put/delete + param(), '/api/*' mounts.
 */
function compile(pattern) {
    const keys = [];
    const src = pattern.replace(/\/:(\w+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; });
    return { keys, regex: new RegExp(`^${src}/?$`, 'i') };
}

function createRouter() {
    const routes = [];
    const paramHandlers = {};
    const router = (req, res, next) => runRouter(router, req, res, next);
    router.__router = true;
    router.routes = routes;
    router.paramHandlers = paramHandlers;
    ['get', 'post', 'put', 'delete', 'patch'].forEach((m) => {
        router[m] = (path, ...handlers) => routes.push({ method: m.toUpperCase(), ...compile(path), handlers: handlers.flat() });
    });
    router.param = (name, fn) => { paramHandlers[name] = fn; };
    router.use = () => { throw new Error('router.use is not supported by the test dispatcher'); };
    return router;
}

function runChain(handlers, req, res, done) {
    let i = 0;
    const next = (err) => {
        if (err) return done(err);
        const h = handlers[i++];
        if (!h) return done();
        try {
            const r = h(req, res, next);
            if (r && typeof r.catch === 'function') r.catch((e) => done(e));
        } catch (e) { done(e); }
    };
    next();
}

function runRouter(router, req, res, outerNext) {
    const pathname = req.url.split('?')[0];
    let idx = 0;
    const tryNext = (err) => {
        if (err) return outerNext(err);
        while (idx < router.routes.length) {
            const route = router.routes[idx++];
            if (route.method !== req.method) continue;
            const m = pathname.match(route.regex);
            if (!m) continue;
            req.params = {};
            route.keys.forEach((k, n) => { req.params[k] = decodeURIComponent(m[n + 1]); });
            const handlers = [];
            route.keys.forEach((k) => {
                const pf = router.paramHandlers[k];
                if (pf) handlers.push((rq, rs, nx) => pf(rq, rs, nx, rq.params[k], k));
            });
            handlers.push(...route.handlers);
            return runChain(handlers, req, res, (e) => (e ? outerNext(e) : tryNext()));
        }
        return outerNext();
    };
    tryNext();
}

function express() {
    const stack = [];
    const app = {
        stack,
        locals: {},
        set() {},
        get(path, ...handlers) { stack.push({ method: 'GET', path, handlers: handlers.flat(), exact: true }); },
        use(...args) {
            let path = null;
            if (typeof args[0] === 'string') path = args.shift();
            stack.push({ path, handlers: args.flat() });
        },
        listen(port, cb) { if (cb) cb(); return { close() {} }; },
    };
    express.__lastApp = app;
    return app;
}

/** Push a request through the app's middleware stack exactly like express would. */
function dispatch(app, req, res) {
    return new Promise((resolve) => {
        res.__resolve = resolve;
        let idx = 0;
        const errHandlers = app.stack.filter((e) => e.handlers.some((h) => h.length === 4));
        const finish404 = () => { if (!res.finished) res.status(404).json({ error: 'Not found' }); };
        const fail = (err) => {
            const eh = errHandlers[0] && errHandlers[0].handlers.find((h) => h.length === 4);
            if (eh) eh(err, req, res, () => {}); else res.status(500).json({ error: err.message });
        };
        const nextEntry = (err) => {
            if (err) return fail(err);
            if (res.finished) return;
            while (idx < app.stack.length) {
                const entry = app.stack[idx++];
                if (entry.handlers.some((h) => h.length === 4)) continue;
                const full = req.originalUrl.split('?')[0];
                let base = null;
                if (entry.exact) {
                    if (req.method !== entry.method || full !== entry.path) continue;
                    base = '';
                } else if (entry.path === null) {
                    base = '';
                } else if (entry.path.endsWith('/*')) {
                    const prefix = entry.path.slice(0, -2);
                    if (!full.startsWith(`${prefix}/`)) continue;
                    base = prefix;
                } else if (full === entry.path || full.startsWith(`${entry.path}/`)) {
                    base = entry.path;
                } else continue;

                const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
                req.baseUrl = base;
                req.url = (full.slice(base.length) || '/') + q;
                req.path = full.slice(base.length) || '/';
                return runChain(entry.handlers, req, res, (e) => { if (e) return fail(e); nextEntry(); });
            }
            finish404();
        };
        nextEntry();
    });
}

express.Router = createRouter;
express.json = () => (req, res, next) => next();
express.urlencoded = () => (req, res, next) => next();
express.static = () => (req, res, next) => next();

module.exports = { express, dispatch };

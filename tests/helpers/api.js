/** Fake request/response objects and an `api()` helper that sends a request through the real server.js stack. */
const { dispatch } = require('./mini-express');

let counter = 0;

function makeRes() {
    const res = {
        statusCode: 200, headers: {}, body: undefined, finished: false, sent: null,
        status(c) { res.statusCode = c; return res; },
        set(k, v) { res.headers[k] = v; return res; },
        setHeader(k, v) { res.headers[k] = v; },
        json(b) { res.body = JSON.parse(JSON.stringify(b)); return res.end(); },
        send(b) { res.body = b; return res.end(); },
        sendFile(file, cb) { res.sent = file; res.end(); if (cb) cb(); },
        end() { if (!res.finished) { res.finished = true; res.__resolve({ status: res.statusCode, body: res.body, headers: res.headers, sent: res.sent }); } return res; },
    };
    return res;
}

/**
 * api(app, 'POST', '/api/business/1/sales', { token, body, ip })
 * Each call gets its own fake IP unless one is given, so the 100/minute limiter does not interfere.
 */
function api(app, method, url, { token, body, ip } = {}) {
    counter += 1;
    const u = new URL(url, 'http://localhost');
    const req = {
        method, originalUrl: url, url,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: body ? JSON.parse(JSON.stringify(body)) : {},
        query: Object.fromEntries(u.searchParams), params: {},
        ip: ip || `10.${(counter >> 16) & 255}.${(counter >> 8) & 255}.${counter & 255}`,
        connection: { remoteAddress: '127.0.0.1' },
        get(h) { return this.headers[String(h).toLowerCase()]; },
    };
    return dispatch(app, req, makeRes());
}

module.exports = { api };

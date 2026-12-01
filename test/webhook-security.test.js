"use strict";

// ─────────────────────────────────────────────────────────
// PRUEBAS AUTOMÁTICAS — seguridad del webhook (src/middleware/webhook-security.js)
//
// No levantan un servidor HTTP real: llaman directo a los middlewares
// con un req/res/next falsos. No tocan Postgres, Z-API ni OpenAI.
// ─────────────────────────────────────────────────────────

const test = require("node:test");
const assert = require("node:assert/strict");

const { verificarSecretoWebhook, validarPayloadWebhook, compararSeguro } = require("../src/middleware/webhook-security");

function fakeRes() {
    const res = { statusCode: null, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    return res;
}

// ── verificarSecretoWebhook ──

test("sin WEBHOOK_SHARED_SECRET configurada -> no hace nada (compatibilidad hacia atrás)", () => {
    delete process.env.WEBHOOK_SHARED_SECRET;
    const req = { query: {} };
    const res = fakeRes();
    let llamadoNext = false;
    verificarSecretoWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, true);
    assert.equal(res.statusCode, null);
});

test("con secreto configurado y query correcta -> deja pasar", () => {
    process.env.WEBHOOK_SHARED_SECRET = "abc123";
    const req = { query: { secret: "abc123" } };
    const res = fakeRes();
    let llamadoNext = false;
    verificarSecretoWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, true);
    delete process.env.WEBHOOK_SHARED_SECRET;
});

test("con secreto configurado y query incorrecta -> 401, no llama next", () => {
    process.env.WEBHOOK_SHARED_SECRET = "abc123";
    const req = { query: { secret: "otra-cosa" } };
    const res = fakeRes();
    let llamadoNext = false;
    verificarSecretoWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, false);
    assert.equal(res.statusCode, 401);
    delete process.env.WEBHOOK_SHARED_SECRET;
});

test("con secreto configurado y sin query -> 401", () => {
    process.env.WEBHOOK_SHARED_SECRET = "abc123";
    const req = { query: {} };
    const res = fakeRes();
    let llamadoNext = false;
    verificarSecretoWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, false);
    assert.equal(res.statusCode, 401);
    delete process.env.WEBHOOK_SHARED_SECRET;
});

test("compararSeguro: longitudes distintas -> false, nunca revienta", () => {
    assert.equal(compararSeguro("corto", "muchomaslargoquecorto"), false);
});

test("compararSeguro: valores iguales -> true", () => {
    assert.equal(compararSeguro("mismo-valor", "mismo-valor"), true);
});

// ── validarPayloadWebhook ──

test("payload objeto plano válido -> deja pasar", () => {
    const req = { body: { phone: "5511999999999", type: "ReceivedCallback" } };
    const res = fakeRes();
    let llamadoNext = false;
    validarPayloadWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, true);
});

test("payload null -> 400", () => {
    const req = { body: null };
    const res = fakeRes();
    let llamadoNext = false;
    validarPayloadWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, false);
    assert.equal(res.statusCode, 400);
});

test("payload array -> 400 (Z-API nunca manda un array en el body)", () => {
    const req = { body: [1, 2, 3] };
    const res = fakeRes();
    let llamadoNext = false;
    validarPayloadWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, false);
    assert.equal(res.statusCode, 400);
});

test("payload string -> 400", () => {
    const req = { body: "no-soy-un-objeto" };
    const res = fakeRes();
    let llamadoNext = false;
    validarPayloadWebhook(req, res, () => { llamadoNext = true; });
    assert.equal(llamadoNext, false);
    assert.equal(res.statusCode, 400);
});

// ── Modos de activación (WEBHOOK_AUTH_MODE) ──

function conEnv(vars, fn) {
    const previo = { s: process.env.WEBHOOK_SHARED_SECRET, m: process.env.WEBHOOK_AUTH_MODE };
    delete process.env.WEBHOOK_SHARED_SECRET; delete process.env.WEBHOOK_AUTH_MODE;
    Object.assign(process.env, vars);
    try { return fn(); } finally {
        delete process.env.WEBHOOK_SHARED_SECRET; delete process.env.WEBHOOK_AUTH_MODE;
        if (previo.s !== undefined) process.env.WEBHOOK_SHARED_SECRET = previo.s;
        if (previo.m !== undefined) process.env.WEBHOOK_AUTH_MODE = previo.m;
    }
}
function pasar(req) {
    const res = fakeRes();
    let next = false;
    verificarSecretoWebhook({ query: {}, get: () => undefined, ...req }, res, () => { next = true; });
    return { next, status: res.statusCode };
}

const { configuracionWebhookAuth, describirWebhookAuth } = require("../src/middleware/webhook-security");

test("report: secreto inválido o ausente NO se rechaza (activación sin cortar mensajes)", () => conEnv(
    { WEBHOOK_SHARED_SECRET: "s3creto", WEBHOOK_AUTH_MODE: "report" }, () => {
        assert.deepEqual(pasar({ query: { secret: "mal" } }), { next: true, status: null });
        assert.deepEqual(pasar({ query: {} }), { next: true, status: null });
    }));

test("enforce explícito: válido pasa, inválido 401", () => conEnv(
    { WEBHOOK_SHARED_SECRET: "s3creto", WEBHOOK_AUTH_MODE: "enforce" }, () => {
        assert.deepEqual(pasar({ query: { secret: "s3creto" } }), { next: true, status: null });
        assert.deepEqual(pasar({ query: { secret: "s3cret" } }), { next: false, status: 401 });
    }));

test("enforce SIN secreto configurado: rechaza todo (nunca queda abierto por error)", () => conEnv(
    { WEBHOOK_AUTH_MODE: "enforce" }, () => {
        assert.deepEqual(pasar({ query: { secret: "" } }), { next: false, status: 401 });
        assert.deepEqual(pasar({ query: { secret: "cualquiera" } }), { next: false, status: 401 });
    }));

test("modo inválido con secreto -> enforce; sin secreto -> off", () => {
    assert.equal(configuracionWebhookAuth({ WEBHOOK_SHARED_SECRET: "x", WEBHOOK_AUTH_MODE: "abierto" }).modo, "enforce");
    assert.equal(configuracionWebhookAuth({}).modo, "off");
});

test("el secreto también se acepta por cabecera x-webhook-secret", () => conEnv(
    { WEBHOOK_SHARED_SECRET: "s3creto" }, () => {
        assert.deepEqual(pasar({ get: (h) => (h === "x-webhook-secret" ? "s3creto" : undefined) }), { next: true, status: null });
    }));

test("el secreto se retira de req.query para que nada posterior lo registre", () => conEnv(
    { WEBHOOK_SHARED_SECRET: "s3creto" }, () => {
        const req = { query: { secret: "s3creto", otro: "1" }, get: () => undefined };
        verificarSecretoWebhook(req, fakeRes(), () => {});
        assert.deepEqual(req.query, { otro: "1" });
    }));

test("describirWebhookAuth nunca incluye el secreto", () => {
    const linea = describirWebhookAuth({ WEBHOOK_SHARED_SECRET: "valor-super-secreto", WEBHOOK_AUTH_MODE: "report" });
    assert.doesNotMatch(linea, /valor-super-secreto/);
    assert.match(linea, /report/);
});

test("integración Express real: 401 sin secreto, 200 con secreto, el handler no ve el secreto", async () => {
    const express = require("express");
    process.env.WEBHOOK_SHARED_SECRET = "s3creto"; process.env.WEBHOOK_AUTH_MODE = "enforce";
    const app = express();
    app.use(express.json());
    let vistoPorHandler = null;
    app.post("/webhook", verificarSecretoWebhook, validarPayloadWebhook, (req, res) => { vistoPorHandler = { ...req.query }; res.send("OK"); });
    const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}/webhook`;
    try {
        const post = (url) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "ReceivedCallback", fromMe: true }) });
        assert.equal((await post(base)).status, 401);
        assert.equal((await post(`${base}?secret=otro`)).status, 401);
        assert.equal(vistoPorHandler, null, "una petición no autorizada nunca llega al handler");
        assert.equal((await post(`${base}?secret=s3creto`)).status, 200);
        assert.deepEqual(vistoPorHandler, {});
    } finally {
        server.close();
        delete process.env.WEBHOOK_SHARED_SECRET; delete process.env.WEBHOOK_AUTH_MODE;
    }
});

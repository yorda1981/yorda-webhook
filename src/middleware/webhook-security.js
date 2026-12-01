"use strict";

const crypto = require("node:crypto");
const { log } = require("../utils/structured-logger");

// ─────────────────────────────────────────
// SEGURIDAD DEL WEBHOOK ENTRANTE (/webhook)
//
// Z-API NO firma criptográficamente sus webhooks salientes (no hay HMAC,
// no hay header de firma documentado — verificado contra su documentación
// oficial en developer.z-api.io). El "Client-Token" que ya usa
// src/services/zapi.js es al revés: autentica LAS LLAMADAS QUE NOSOTROS
// hacemos hacia la API de Z-API, no algo que Z-API nos reenvíe a nosotros.
// Usarlo como si fuera una firma de entrada sería inventar una garantía
// que el proveedor no da.
//
// La única protección real y compatible con Z-API: la URL del webhook la
// configuramos NOSOTROS en su panel (Z-API exige que sea HTTPS, pero el
// resto de la URL es libre). Por eso el mecanismo es un secreto propio en
// la query string de esa URL — cualquier proveedor que permita configurar
// una URL arbitraria admite este patrón, sin depender de nada que Z-API
// tenga que soportar especialmente.
//
// Activación en 3 pasos, sin cortar mensajes legítimos:
//   1) Railway: WEBHOOK_SHARED_SECRET=<valor> y WEBHOOK_AUTH_MODE=report.
//      Nada se rechaza; cada request sin el secreto correcto se registra
//      como WEBHOOK_AUTH_REPORT (sin el valor recibido).
//   2) Panel de Z-API: todas las URLs de webhook (recibir, enviar, estado,
//      conexión) -> https://<host>/webhook?secret=<el mismo valor>.
//      Esperar a que los logs no muestren WEBHOOK_AUTH_REPORT de tráfico real.
//   3) Railway: WEBHOOK_AUTH_MODE=enforce -> 401 para todo lo no autorizado.
// Modos (WEBHOOK_AUTH_MODE): off | report | enforce. Sin valor: enforce si
// hay secreto, off si no (comportamiento anterior). enforce SIN secreto
// rechaza todo: un error de configuración nunca deja el webhook abierto.
// ─────────────────────────────────────────

const MODOS = new Set(["off", "report", "enforce"]);

function compararSeguro(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

// Compara digests de igual largo: no filtra la longitud del secreto.
function secretoCoincide(recibido, esperado) {
    if (typeof recibido !== "string" || !recibido || !esperado) return false;
    const h = (v) => crypto.createHash("sha256").update(String(v)).digest();
    return crypto.timingSafeEqual(h(recibido), h(esperado));
}

function configuracionWebhookAuth(env = process.env) {
    const secreto = env.WEBHOOK_SHARED_SECRET || "";
    const pedido = String(env.WEBHOOK_AUTH_MODE || "").trim().toLowerCase();
    const modo = MODOS.has(pedido) ? pedido : (secreto ? "enforce" : "off");
    return { secreto, modo, modoInvalido: Boolean(pedido) && !MODOS.has(pedido) };
}

// Una línea al arrancar; nunca imprime el secreto.
function describirWebhookAuth(env = process.env) {
    const { secreto, modo, modoInvalido } = configuracionWebhookAuth(env);
    if (modoInvalido) return `⚠️ WEBHOOK_AUTH_MODE inválido; se usa "${modo}"`;
    if (modo === "enforce" && !secreto) return "❌ Webhook en enforce SIN WEBHOOK_SHARED_SECRET: se rechaza todo";
    if (modo === "off") return "⚠️ Webhook SIN autenticación (configura WEBHOOK_SHARED_SECRET)";
    return `🔐 Webhook autenticado (modo ${modo})`;
}

function verificarSecretoWebhook(req, res, next) {
    const { secreto, modo } = configuracionWebhookAuth();
    if (modo === "off") return next();

    const recibido = req.query?.secret ?? req.get?.("x-webhook-secret");
    // Que ningún código posterior pueda registrar el secreto.
    if (req.query && "secret" in req.query) delete req.query.secret;

    if (secretoCoincide(recibido, secreto)) return next();

    const motivo = !secreto ? "secreto_no_configurado" : (recibido ? "secreto_invalido" : "secreto_ausente");
    if (modo === "report") {
        log("WEBHOOK_AUTH_REPORT", { motivo });
        return next();
    }
    log("WEBHOOK_REJECTED", { motivo });
    return res.status(401).json({ error: "No autorizado" });
}

// Valida solo LA FORMA del payload (objeto plano, no array/null/string) —
// nunca el contenido de negocio, eso lo sigue decidiendo el handler tal
// como hoy. Rechaza temprano, antes de que cualquier lógica de negocio
// toque el body.
function validarPayloadWebhook(req, res, next) {
    const body = req.body;
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
        log("WEBHOOK_REJECTED", { motivo: "payload_invalido" });
        return res.status(400).json({ error: "Payload inválido" });
    }
    next();
}

module.exports = { verificarSecretoWebhook, validarPayloadWebhook, compararSeguro, configuracionWebhookAuth, describirWebhookAuth };

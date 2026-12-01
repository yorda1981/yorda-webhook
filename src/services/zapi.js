const axios = require("axios");

const {
  ZAPI_INSTANCE,
  ZAPI_TOKEN,
  ZAPI_CLIENT_TOKEN
} = require("../config/env");

const logger = require("../utils/logger");
const { log } = require("../utils/structured-logger");
const { renderWhatsAppText } = require("./content-renderer");

// Igual que enviarMensaje, pero devuelve el identificador que asigna Z-API
// (prueba de que el proveedor aceptó el envío; no confirma la entrega).
async function enviarMensajeConId(phone, message) {
  try {
    const response = await axios({
      method: "post",
      url: `https://api.z-api.io/instances/${ZAPI_INSTANCE}/token/${ZAPI_TOKEN}/send-text`,
      headers: {
        "Client-Token": ZAPI_CLIENT_TOKEN,
        "Content-Type": "application/json"
      },
      data: {
        phone,
        message: renderWhatsAppText(message),
        checkContact: false
      },
      timeout: 15000
    });
    const data = response?.data || {};
    return { ok: true, messageId: String(data.messageId || data.id || data.zaapId || "").slice(0, 200) || null };
  } catch (e) {
    logger("error", "ZAPI_SEND_ERROR", { err: e.message });
    log("EXTERNAL_API_ERROR", { origen: "zapi.enviarMensaje", error: e.message });
    return { ok: false, messageId: null };
  }
}

async function enviarMensaje(phone, message) {
  return (await enviarMensajeConId(phone, message)).ok;
}

async function obtenerMetadataGrupo(groupId) {
  try {
    const response = await axios({
      method: "get",
      url: `https://api.z-api.io/instances/${ZAPI_INSTANCE}/token/${ZAPI_TOKEN}/light-group-metadata/${encodeURIComponent(groupId)}`,
      headers: { "Client-Token": ZAPI_CLIENT_TOKEN },
      timeout: 15000
    });
    return response.data || null;
  } catch (e) {
    logger("error", "ZAPI_GROUP_VALIDATION_ERROR", { err: e.message });
    log("EXTERNAL_API_ERROR", { origen: "zapi.obtenerMetadataGrupo", error: e.message });
    return null;
  }
}

// Lista los chats de grupo de la instancia (paginado por Z-API).
// Devuelve null si el proveedor falla, para distinguirlo de "sin grupos".
async function listarGrupos({ page = 1, pageSize = 100 } = {}) {
  try {
    const response = await axios({
      method: "get",
      url: `https://api.z-api.io/instances/${ZAPI_INSTANCE}/token/${ZAPI_TOKEN}/groups`,
      params: { page, pageSize },
      headers: { "Client-Token": ZAPI_CLIENT_TOKEN },
      timeout: 15000
    });
    return Array.isArray(response.data) ? response.data : [];
  } catch (e) {
    logger("error", "ZAPI_GROUP_LIST_ERROR", { err: e.message });
    log("EXTERNAL_API_ERROR", { origen: "zapi.listarGrupos", error: e.message });
    return null;
  }
}

// Datos del número conectado a la instancia (phone, name, ...).
async function obtenerDispositivo() {
  try {
    const response = await axios({
      method: "get",
      url: `https://api.z-api.io/instances/${ZAPI_INSTANCE}/token/${ZAPI_TOKEN}/device`,
      headers: { "Client-Token": ZAPI_CLIENT_TOKEN },
      timeout: 15000
    });
    return response.data || null;
  } catch (e) {
    logger("error", "ZAPI_DEVICE_ERROR", { err: e.message });
    log("EXTERNAL_API_ERROR", { origen: "zapi.obtenerDispositivo", error: e.message });
    return null;
  }
}

async function enviarImagen(phone, imageUrl, caption = "") {
  try {
    await axios({
      method: "post",
      url: `https://api.z-api.io/instances/${ZAPI_INSTANCE}/token/${ZAPI_TOKEN}/send-image`,
      headers: {
        "Client-Token": ZAPI_CLIENT_TOKEN,
        "Content-Type": "application/json"
      },
      data: {
        phone,
        image: imageUrl,
        caption
      },
      timeout: 15000
    });
    return true;
  } catch (e) {
    logger("error", "ZAPI_IMAGE_ERROR", { err: e.message });
    log("EXTERNAL_API_ERROR", { origen: "zapi.enviarImagen", error: e.message });
    return false;
  }
}

// ─────────────────────────────────────────
// TYPING INDICATOR
// Muestra "escribiendo..." en WhatsApp antes
// de enviar el mensaje. Calcula el delay según
// el largo del texto (simula velocidad humana).
// ─────────────────────────────────────────

const CHARS_POR_SEGUNDO = 18;   // ~velocidad de tipeo humano normal
const DELAY_MIN_MS      = 800;  // mínimo para que se note
const DELAY_MAX_MS      = 4500; // máximo para no hacer esperar demasiado

function calcularDelay(texto) {
    if (!texto) return DELAY_MIN_MS;
    const ms = (texto.length / CHARS_POR_SEGUNDO) * 1000;
    return Math.min(Math.max(ms, DELAY_MIN_MS), DELAY_MAX_MS);
}

async function mostrarEscribiendo(phone, duracionMs) {
    try {
        await axios({
            method: "post",
            url: `https://api.z-api.io/instances/${ZAPI_INSTANCE}/token/${ZAPI_TOKEN}/typing`,
            headers: {
                "Client-Token": ZAPI_CLIENT_TOKEN,
                "Content-Type": "application/json"
            },
            data: { phone, duration: Math.round(duracionMs / 1000) },
            timeout: 5000
        });
        await new Promise(r => setTimeout(r, duracionMs));
    } catch {
        // Si falla el typing, continuar igual — no bloquear el mensaje
        await new Promise(r => setTimeout(r, Math.min(duracionMs, 1500)));
    }
}

// enviarConDelay — reemplaza enviarSeguro en openai.js
// Muestra typing, espera, luego envía.
async function enviarConDelay(phone, message, delayOverrideMs = null) {
    if (!phone || !message) return;
    const delay = delayOverrideMs ?? calcularDelay(String(message));
    await mostrarEscribiendo(phone, delay);
    return await enviarMensaje(phone, message);
}

module.exports = {
    enviarMensajeConId,
    enviarMensaje,
    obtenerMetadataGrupo,
    listarGrupos,
    obtenerDispositivo,
    enviarImagen,
    enviarConDelay,
    mostrarEscribiendo,
    calcularDelay
};

"use strict";

const { enviarMensajeConId } = require("./zapi");
const destinations = require("./content-destinations");

// Sin destino explícito se usa el destino activo del Motor de Marketing.
// Si no hay ninguno devuelve null: el Publicador responde DESTINATION_NOT_FOUND
// y no envía. Nunca se redirige al WhatsApp administrativo.
async function resolveOutputDestination(input, dependencies = {}) {
    const destination = input?.destinationId === undefined || input?.destinationId === null || input?.destinationId === ""
        ? await (dependencies.getDefaultDestination || destinations.getDefaultDestination)(dependencies.pool)
        : await (dependencies.getDestination || destinations.getActiveDestination)(input.destinationId, dependencies.pool);
    if (!destination) return null;
    if (destination.type === destinations.DESTINATION_TYPES.WHATSAPP_GROUP) {
        return { type: destination.type, channel: "whatsapp_group", reference: destination.externalId, address: destination.externalId };
    }
    return null;
}

// Devuelve { ok, messageId }: messageId es el identificador de Z-API cuando
// el proveedor aceptó el envío (no implica entrega confirmada).
async function sendToDestination(destination, body, dependencies = {}) {
    const sendFn = dependencies.sendFn || enviarMensajeConId;
    const result = await sendFn(destination.address, body);
    if (result && typeof result === "object") return { ok: result.ok === true, messageId: result.ok === true ? result.messageId || null : null };
    return { ok: Boolean(result), messageId: null };
}

module.exports = { resolveOutputDestination, sendToDestination };


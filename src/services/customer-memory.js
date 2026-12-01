
const pool = require("../../db");
const { filtrarNoBloqueados } = require("./blocked-numbers");

// ─────────────────────────────────────────
// GUARDAR / ACTUALIZAR CLIENTE
// Columnas actuales en NeonDB (18) + 2 nuevas = 20
// ─────────────────────────────────────────

async function guardarCliente({
    phone,
    nombre              = null,
    monto               = null,
    tipo                = null,
    banco               = null,
    tarjeta             = null,
    titular             = null,
    bancoDetectado      = null,
    estado              = null,
    fechaEstado         = null,
    fechaCotizacion     = null,
    fechaPix            = null,
    tarjetas            = null,
    comprobantePendiente = null,
    valorComprobante    = null,
    ultimaInteraccion   = null,
    saludoEnviado       = null,   // nuevo — saludo único
    lastResponseId      = null,   // nuevo — Responses API
    ultimoAvisoEntrega  = null,   // nuevo — para no repetir la explicación de entrega seguido
    ultimaPregunta      = null,   // nuevo — contexto conversacional corto (migración 0011)
    ultimasOpciones     = null,   // nuevo — idem, array de opciones mostradas junto a ultimaPregunta
    comprobanteE2E           = null,  // nuevo — identidad del comprobante en staging (migración 0012)
    comprobanteTransaccionId = null,  // nuevo — idem, ID de transacción bancario (si no hay E2E)
    comprobanteDatos         = null   // nuevo — idem, resto de campos extraídos (fecha/hora/pagador/destinatario/...)
}) {
    if (!phone) return null;

    // contexto_actualizado_at se estampa SOLO cuando se está grabando una
    // pregunta nueva -- así el TTL corto (ver reglas-bot.js) cuenta desde
    // la última vez que el bot realmente preguntó algo, no desde
    // cualquier otro guardarCliente() sin relación (ej. guardar el monto).
    const contextoActualizadoAt = ultimaPregunta !== null ? new Date().toISOString() : null;

    try {
        const existe = await pool.query(
            "SELECT phone FROM customers WHERE phone = $1",
            [phone]
        );

        if (existe.rows.length === 0) {
            await pool.query(`
                INSERT INTO customers (
                    phone, nombre, ultimo_monto, tipo_favorito,
                    banco_favorito, tarjeta_frecuente, titular_frecuente,
                    banco_detectado, estado, fecha_estado, fecha_cotizacion,
                    fecha_pix, created_at, updated_at,
                    tarjetas, comprobante_pendiente, valor_comprobante,
                    ultima_interaccion, saludo_enviado, last_response_id, ultimo_aviso_entrega,
                    ultima_pregunta, ultimas_opciones, contexto_actualizado_at,
                    comprobante_e2e, comprobante_transaccion_id, comprobante_datos
                ) VALUES (
                    $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                    NOW(), NOW(),
                    $13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25
                )
            `, [
                phone, nombre, monto, tipo, banco, tarjeta, titular,
                bancoDetectado, estado, fechaEstado, fechaCotizacion, fechaPix,
                tarjetas ? JSON.stringify(tarjetas) : null,
                comprobantePendiente, valorComprobante, ultimaInteraccion,
                saludoEnviado, lastResponseId, ultimoAvisoEntrega,
                ultimaPregunta, ultimasOpciones ? JSON.stringify(ultimasOpciones) : null, contextoActualizadoAt,
                comprobanteE2E, comprobanteTransaccionId, comprobanteDatos ? JSON.stringify(comprobanteDatos) : null
            ]);

        } else {
            await pool.query(`
                UPDATE customers SET
                    nombre               = COALESCE($2,  nombre),
                    ultimo_monto         = COALESCE($3,  ultimo_monto),
                    tipo_favorito        = COALESCE($4,  tipo_favorito),
                    banco_favorito       = COALESCE($5,  banco_favorito),
                    tarjeta_frecuente    = COALESCE($6,  tarjeta_frecuente),
                    titular_frecuente    = COALESCE($7,  titular_frecuente),
                    banco_detectado      = COALESCE($8,  banco_detectado),
                    estado               = COALESCE($9,  estado),
                    fecha_estado         = COALESCE($10, fecha_estado),
                    fecha_cotizacion     = COALESCE($11, fecha_cotizacion),
                    fecha_pix            = COALESCE($12, fecha_pix),
                    tarjetas             = COALESCE($13, tarjetas),
                    comprobante_pendiente= COALESCE($14, comprobante_pendiente),
                    valor_comprobante    = COALESCE($15, valor_comprobante),
                    ultima_interaccion   = COALESCE($16, ultima_interaccion),
                    saludo_enviado       = COALESCE($17, saludo_enviado),
                    last_response_id     = COALESCE($18, last_response_id),
                    ultimo_aviso_entrega = COALESCE($19, ultimo_aviso_entrega),
                    ultima_pregunta          = COALESCE($20, ultima_pregunta),
                    ultimas_opciones         = COALESCE($21, ultimas_opciones),
                    contexto_actualizado_at  = COALESCE($22, contexto_actualizado_at),
                    comprobante_e2e             = COALESCE($23, comprobante_e2e),
                    comprobante_transaccion_id  = COALESCE($24, comprobante_transaccion_id),
                    comprobante_datos           = COALESCE($25, comprobante_datos),
                    updated_at           = NOW()
                WHERE phone = $1
            `, [
                phone, nombre, monto, tipo, banco, tarjeta, titular,
                bancoDetectado, estado, fechaEstado, fechaCotizacion, fechaPix,
                tarjetas ? JSON.stringify(tarjetas) : null,
                comprobantePendiente, valorComprobante, ultimaInteraccion,
                saludoEnviado, lastResponseId, ultimoAvisoEntrega,
                ultimaPregunta, ultimasOpciones ? JSON.stringify(ultimasOpciones) : null, contextoActualizadoAt,
                comprobanteE2E, comprobanteTransaccionId, comprobanteDatos ? JSON.stringify(comprobanteDatos) : null
            ]);
        }

        return true;

    } catch (err) {
        console.error("❌ guardarCliente:", err.message);
        return false;
    }
}

// ─────────────────────────────────────────
// LIMPIAR SESIÓN
// Resetea estado y campos de flujo a NULL directamente
// (sin COALESCE para que sí pueda nullear)
// ─────────────────────────────────────────

async function limpiarSesionDB(phone) {
    if (!phone) return false;
    try {
        await pool.query(`
            UPDATE customers SET
                estado                = NULL,
                current_quote_id      = NULL,
                fecha_estado          = NULL,
                fecha_pix             = NULL,
                comprobante_pendiente = NULL,
                valor_comprobante     = NULL,
                -- Identidad del comprobante en staging (migración 0012): una
                -- sesión cerrada no debe dejar un E2E/ID de transacción
                -- colgado para la próxima operación de este cliente.
                comprobante_e2e            = NULL,
                comprobante_transaccion_id = NULL,
                comprobante_datos          = NULL,
                last_response_id      = NULL,
                -- Limpiar datos de la operación anterior para evitar que
                -- se reutilicen en una nueva cotización del mismo cliente
                ultimo_monto          = NULL,
                tipo_favorito         = NULL,
                tarjeta_frecuente     = NULL,
                titular_frecuente     = NULL,
                banco_favorito        = NULL,
                -- Contexto conversacional corto (migración 0011): una
                -- sesión cerrada no debe dejar una "pregunta pendiente"
                -- colgada para la próxima conversación.
                ultima_pregunta          = NULL,
                ultimas_opciones         = NULL,
                contexto_actualizado_at  = NULL,
                updated_at            = NOW()
            WHERE phone = $1
        `, [phone]);
        return true;
    } catch (err) {
        console.error("❌ limpiarSesionDB:", err.message);
        return false;
    }
}

// Limpia SOLO el contexto conversacional corto (sin tocar estado, monto,
// tarjeta, etc.) — se usa cuando esa pregunta puntual ya se respondió
// (ej. el cliente ya eligió la tarjeta) y no tiene sentido dejarla
// vigente para el próximo mensaje.
async function limpiarContextoCorto(phone) {
    if (!phone) return false;
    try {
        await pool.query(`
            UPDATE customers SET
                ultima_pregunta         = NULL,
                ultimas_opciones        = NULL,
                contexto_actualizado_at = NULL
            WHERE phone = $1
        `, [phone]);
        return true;
    } catch (err) {
        console.error("❌ limpiarContextoCorto:", err.message);
        return false;
    }
}

// Limpia únicamente una cotización/espera de PIX conversacional vencida.
// La operación financiera vive en `operations` y nunca se modifica aquí.
// Tampoco se borran tarjeta guardada ni comprobantes (incluido staging): si
// llegó evidencia de pago, debe sobrevivir para revisión/reintento manual.
async function limpiarContextoPagoExpirado(phone) {
    if (!phone) return false;
    try {
        await pool.query(`
            UPDATE customers SET
                estado = NULL,
                current_quote_id = NULL,
                fecha_estado = NULL,
                fecha_pix = NULL,
                ultimo_monto = NULL,
                tipo_favorito = NULL,
                ultima_pregunta = NULL,
                ultimas_opciones = NULL,
                contexto_actualizado_at = NULL,
                updated_at = NOW()
            WHERE phone = $1
              AND estado = ANY($2::text[])
              AND COALESCE(comprobante_pendiente, false) = false
              AND comprobante_e2e IS NULL
              AND comprobante_transaccion_id IS NULL
        `, [phone, ["cotizacion_realizada", "aguardando_comprovante"]]);
        return true;
    } catch (err) {
        console.error("❌ limpiarContextoPagoExpirado:", err.message);
        return false;
    }
}

// Retira solo el estado de un menú conversacional vencido. No toca tarjeta,
// comprobantes, operaciones ni datos persistentes del cliente.
async function limpiarMenuConversacionalObsoleto(phone) {
    if (!phone) return false;
    try {
        await pool.query(`
            UPDATE customers SET
                estado = NULL,
                fecha_estado = NULL,
                ultimo_monto = NULL,
                tipo_favorito = NULL,
                ultima_pregunta = NULL,
                ultimas_opciones = NULL,
                contexto_actualizado_at = NULL,
                updated_at = NOW()
            WHERE phone = $1 AND (
                (estado = 'seleccionando_tarjeta' AND ultima_pregunta = 'seleccion_tarjeta') OR
                (estado = 'seleccionando_recarga' AND ultima_pregunta = 'seleccion_recarga')
            )
        `, [phone]);
        return true;
    } catch (err) {
        console.error("❌ limpiarMenuConversacionalObsoleto:", err.message);
        return false;
    }
}

// Limpia SOLO la tarjeta guardada (frecuente + titular) más el contexto
// corto -- se usa cuando el cliente RECHAZA explícitamente la tarjeta
// sugerida ("esa tarjeta no"/"otra tarjeta", ver esRechazoTarjeta en
// reglas-bot.js). A propósito NO usa guardarCliente(): sus UPDATE son
// COALESCE (nunca pueden nullear), y aquí el objetivo es justamente
// nullear solo la tarjeta -- sin tocar estado, monto ni comprobante, que
// siguen siendo la misma operación en curso.
async function limpiarTarjetaFrecuente(phone) {
    if (!phone) return false;
    try {
        await pool.query(`
            UPDATE customers SET
                tarjeta_frecuente       = NULL,
                titular_frecuente       = NULL,
                ultima_pregunta         = NULL,
                ultimas_opciones        = NULL,
                contexto_actualizado_at = NULL
            WHERE phone = $1
        `, [phone]);
        return true;
    } catch (err) {
        console.error("❌ limpiarTarjetaFrecuente:", err.message);
        return false;
    }
}

// Limpia SOLO el staging de identidad del comprobante (comprobante_pendiente/
// valor/e2e/transacción/datos) -- se usa cuando ya se determinó que ESTE
// comprobante concreto no va a convertirse en una operación nueva para este
// cliente (porque ya es un duplicado de una operación existente, propia o
// de otro teléfono -- ver responderComprobanteDuplicado en pix-flow.js,
// corrección del hallazgo residual de la auditoría de 7728e66). Nunca toca
// estado/monto/tarjeta -- eso puede seguir siendo una operación real en
// curso sin relación con el comprobante que se acaba de descartar.
async function limpiarComprobantePendiente(phone) {
    if (!phone) return false;
    try {
        await pool.query(`
            UPDATE customers SET
                comprobante_pendiente      = NULL,
                valor_comprobante          = NULL,
                comprobante_e2e            = NULL,
                comprobante_transaccion_id = NULL,
                comprobante_datos          = NULL
            WHERE phone = $1
        `, [phone]);
        return true;
    } catch (err) {
        console.error("❌ limpiarComprobantePendiente:", err.message);
        return false;
    }
}

// ─────────────────────────────────────────
// OBTENER CLIENTE
// ─────────────────────────────────────────

async function obtenerCliente(phone) {
    try {
        const result = await pool.query(
            "SELECT * FROM customers WHERE phone = $1",
            [phone]
        );
        return result.rows[0] || null;
    } catch (err) {
        console.error("❌ obtenerCliente:", err.message);
        return null;
    }
}

// ─────────────────────────────────────────
// TODOS LOS CLIENTES
// ─────────────────────────────────────────

async function obtenerTodos() {
    try {
        const result = await pool.query(
            "SELECT * FROM customers ORDER BY updated_at DESC"
        );
        return result.rows;
    } catch (err) {
        console.error("❌ obtenerTodos:", err.message);
        return [];
    }
}

// ─────────────────────────────────────────
// ELIMINAR CLIENTE
// ─────────────────────────────────────────

async function eliminarCliente(phone) {
    try {
        await pool.query("DELETE FROM customers WHERE phone = $1", [phone]);
        return true;
    } catch (err) {
        console.error("❌ eliminarCliente:", err.message);
        return false;
    }
}

// Retira del staging un comprobante que ya no puede asociarse a una
// operación nueva (caducado, reemplazado por otro o abandonado) SIN perder
// la evidencia: una sola sentencia copia el staging completo a audit_logs y
// solo entonces lo limpia; si no hay staging, no hace nada. Nunca toca
// operations ni estado/monto/tarjeta. Devuelve la copia archivada, null si
// no había staging, o false si falló (el staging queda intacto).
async function archivarComprobantePendiente(phone, motivo) {
    if (!phone) return null;
    try {
        const r = await pool.query(`
            WITH archivado AS (
                INSERT INTO audit_logs (accion, operador, detalle, phone)
                SELECT 'comprobante_staging_archivado', 'bot',
                       json_build_object('motivo', $2::text, 'valor', valor_comprobante,
                           'e2e', comprobante_e2e, 'transaccion_id', comprobante_transaccion_id,
                           'datos', comprobante_datos, 'estado', estado, 'ultimo_monto', ultimo_monto)::text,
                       phone
                FROM customers
                WHERE phone = $1 AND comprobante_pendiente = true
                RETURNING phone, detalle
            )
            UPDATE customers c SET
                comprobante_pendiente      = NULL,
                valor_comprobante          = NULL,
                comprobante_e2e            = NULL,
                comprobante_transaccion_id = NULL,
                comprobante_datos          = NULL
            FROM archivado a
            WHERE c.phone = a.phone
            RETURNING a.detalle
        `, [phone, String(motivo || "sin_motivo")]);
        return r.rows[0] ? JSON.parse(r.rows[0].detalle) : null;
    } catch (err) {
        console.error("❌ archivarComprobantePendiente:", err.message);
        return false;
    }
}

module.exports = {
    guardarCliente,
    archivarComprobantePendiente,
    limpiarSesionDB,
    limpiarContextoCorto,
    limpiarContextoPagoExpirado,
    limpiarMenuConversacionalObsoleto,
    limpiarTarjetaFrecuente,
    limpiarComprobantePendiente,
    obtenerCliente,
    obtenerTodos,
    eliminarCliente,
    marcarSaludoPendiente,
    obtenerSaludosPendientes,
    limpiarSaludoPendiente
};

// ── Saludo matutino: marcar / listar / limpiar ──
async function marcarSaludoPendiente(phone) {
    try {
        await pool.query("UPDATE customers SET saludo_pendiente = true, saludo_pendiente_at = NOW() WHERE phone = $1", [phone]);
    } catch (err) { console.error("❌ marcarSaludoPendiente:", err.message); }
}
async function obtenerSaludosPendientes() {
    try {
        const r = await pool.query(`
            SELECT phone, nombre FROM customers
            WHERE saludo_pendiente = true
              AND (ultima_interaccion IS NULL OR ultima_interaccion <= saludo_pendiente_at)
        `);
        // Filtrado en JS (no en el SQL) a propósito: filtrarNoBloqueados() ya
        // degrada solo a "no bloqueado" si blocked_numbers no existe todavía
        // (migración 0010 sin correr), sin romper el saludo matutino.
        return await filtrarNoBloqueados(r.rows || []);
    } catch (err) { console.error("❌ obtenerSaludosPendientes:", err.message); return []; }
}
async function limpiarSaludoPendiente(phone) {
    try {
        await pool.query("UPDATE customers SET saludo_pendiente = false, saludo_pendiente_at = NULL WHERE phone = $1", [phone]);
    } catch (err) { console.error("❌ limpiarSaludoPendiente:", err.message); }
}

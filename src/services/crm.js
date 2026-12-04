/**
 * crm.js — Motor CRM de Yorda
 *
 * Estados comerciales:
 *   nuevo_cliente        → primer contacto, aún no cotizó
 *   cotizado             → recibió una cotización
 *   esperando_pix        → recibió el PIX, no ha pagado
 *   esperando_comprobante→ dijo que pagó, falta el comprobante
 *   completado           → operación confirmada por el admin
 *   abandono             → sin respuesta tras varios intentos
 *   cliente_frecuente    → bandera adicional (columna aparte)
 *
 * Recordatorios automáticos (ejecutar cada 15 min):
 *   30 min post-cotización sin PIX     → recuperar_30m
 *   24 h  post-cotización sin cierre   → recuperar_24h
 * No existe reactivación semanal: el tiempo sin actividad no es motivo.
 */

"use strict";

const pool          = require("../../db");
const commercialQueue = require("./commercial-outbound-queue");
const { filtrarNoBloqueados } = require("./blocked-numbers");
const { enPausaHumana } = require("./webhook-guard");
const { obtenerUltimaOperacion } = require("./operations");
const { enmascararTelefono } = require("../utils/structured-logger");

const ESTADOS_OP_ACTIVA = new Set(["pendiente", "confirmada"]);

// ─────────────────────────────────────────
// DETECCIÓN DE IDIOMA
// ─────────────────────────────────────────

/**
 * Retorna "pt" si el cliente habla portugués, "es" si español.
 * Usa el campo idioma guardado en customers; si no existe, "es".
 */
function idioma(cliente) {
    return (cliente?.idioma || "es") === "pt" ? "pt" : "es";
}

/** Detecta el idioma del texto y devuelve "pt" o "es" */
function detectarIdioma(texto) {
    if (!texto) return "es";
    const t = texto.toLowerCase();
    const marcadoresPt = [
        "quero", "vou", "obrigado", "obrigada", "por favor",
        "quanto", "reais", "meu", "minha", "você", "pra",
        "preciso", "enviar", "cartão", "comprovante"
    ];
    const hits = marcadoresPt.filter(m => t.includes(m)).length;
    return hits >= 2 ? "pt" : "es";
}

// ─────────────────────────────────────────
// MENSAJES POR IDIOMA
// ─────────────────────────────────────────

const MSGS = {
    recuperar_30m: {
        es: (nombre, monto) =>
            `Hola${nombre ? ` ${nombre}` : ""} 😊 ¿Pudiste hacer el pago de R$${monto}?\n\nEstoy aquí si necesitas ayuda. 👌`,
        pt: (nombre, monto) =>
            `Oi${nombre ? ` ${nombre}` : ""} 😊 Conseguiu fazer o pagamento de R$${monto}?\n\nEstou aqui se precisar de ajuda. 👌`
    },
    recuperar_24h: {
        es: (nombre) =>
            `Hola${nombre ? ` ${nombre}` : ""} 👋 Las tasas pueden haber cambiado.\n\n¿Quieres una nueva cotización? Solo dime el monto 😊`,
        pt: (nombre) =>
            `Oi${nombre ? ` ${nombre}` : ""} 👋 As taxas podem ter mudado.\n\nQuer uma nova cotação? É só me dizer o valor 😊`
    },
    recuperar_7d: {
        es: (nombre) =>
            `Hola${nombre ? ` ${nombre}` : ""} 🇨🇺 Estamos disponibles cuando necesites enviar a Cuba.\n\n¿Alguna novedad? 😊`,
        pt: (nombre) =>
            `Oi${nombre ? ` ${nombre}` : ""} 🇨🇺 Estamos disponíveis quando precisar enviar para Cuba.\n\nAlguma novidade? 😊`
    },
    completado_frecuente: {
        es: (nombre) =>
            `¡Gracias${nombre ? ` ${nombre}` : ""}! 🎉 Eres un cliente frecuente — aquí siempre tienes prioridad 💪`,
        pt: (nombre) =>
            `Obrigada${nombre ? ` ${nombre}` : ""}! 🎉 Você é um cliente frequente — aqui sempre tem prioridade 💪`
    }
};

function msg(clave, lang, ...args) {
    return MSGS[clave]?.[lang]?.(...args) || MSGS[clave]?.["es"]?.(...args) || "";
}

// ─────────────────────────────────────────
// TRANSICIONES DE ESTADO CRM
// ─────────────────────────────────────────

/**
 * Todos los estados válidos. El flujo "normal" es:
 * nuevo_cliente → cotizado → esperando_pix → esperando_comprobante → completado
 *
 * abandono se asigna automáticamente cuando los recordatorios
 * no obtienen respuesta.
 */
const ESTADOS_VALIDOS = new Set([
    "nuevo_cliente",
    "cotizado",
    "esperando_pix",
    "esperando_comprobante",
    "completado",
    "abandono",
    // estados internos del bot (compatibilidad con código existente)
    "cotizacion_realizada",
    "aguardando_comprovante",
    "recordatorio_enviado",
    "seleccionando_tarjeta",
    "seleccionando_recarga",
    "aguardando_numero_recarga"
]);

/**
 * Mapa de estados internos del bot → estado CRM.
 * Permite que el resto del código siga usando sus estados
 * sin romper nada, mientras CRM mantiene su propia vista.
 */
const MAPA_CRM = {
    "cotizacion_realizada":      "cotizado",
    "aguardando_comprovante":    "esperando_comprobante",
    "recordatorio_enviado":      "cotizado",
    "seleccionando_tarjeta":     "cotizado",
    "seleccionando_recarga":     "cotizado",
    "aguardando_numero_recarga": "cotizado"
};

function estadoCRM(estadoInterno) {
    return MAPA_CRM[estadoInterno] || estadoInterno;
}

// ─────────────────────────────────────────
// ACTUALIZAR ESTADO CRM EN DB
// ─────────────────────────────────────────

/**
 * Guarda el estado CRM y, opcionalmente, el idioma detectado.
 * No usa COALESCE en estado_crm para poder retrodecer a "cotizado"
 * si el cliente vuelve a cotizar después de un abandono.
 */
async function actualizarEstadoCRM(phone, estadoCrm, lang = null) {
    if (!phone) return;
    try {
        await pool.query(`
            UPDATE customers SET
                estado_crm    = $2,
                idioma        = COALESCE($3, idioma),
                updated_at    = NOW()
            WHERE phone = $1
        `, [phone, estadoCrm, lang]);
    } catch (e) {
        // La columna puede no existir si aún no se corrió la migración
        console.warn("⚠️ CRM: no se pudo actualizar estado_crm:", e.message);
    }
}

/**
 * Marcar como cliente frecuente (3+ operaciones confirmadas).
 */
async function verificarYMarcarFrecuente(phone) {
    try {
        const r = await pool.query(`
            SELECT COUNT(*) AS total
            FROM operations
            WHERE phone = $1 AND status IN ('confirmada','completada','cerrada_administrativa')
        `, [phone]);
        const total = Number(r.rows[0]?.total || 0);
        if (total >= 3) {
            const rMarcado = await pool.query(`
                UPDATE customers SET cliente_frecuente = true, updated_at = NOW()
                WHERE phone = $1 AND cliente_frecuente IS DISTINCT FROM true
                RETURNING phone
            `, [phone]);
            return rMarcado.rows.length > 0;
        }
        return false;
    } catch (e) {
        console.warn("⚠️ CRM: verificarYMarcarFrecuente:", e.message);
        return false;
    }
}

/**
 * Marcar como cliente VIP (R$10.000+ en operaciones confirmadas/completadas).
 * Devuelve true SOLO la primera vez que cruza el umbral (para no repetir el
 * mensaje de bienvenida VIP en cada operación futura).
 */
/**
 * Recalcula el nivel VIP (0-3) de UN cliente, sobre ventana móvil de 365 días
 * (solo cuenta operaciones confirmada/completada de los últimos 365 días —
 * por eso el nivel puede subir O bajar con el tiempo, no es histórico total).
 * Se usa justo después de completar una operación, para avisar al instante
 * si el cliente subió de nivel. Devuelve { nivelAnterior, nivelNuevo }.
 */
async function recalcularNivelVipUno(phone) {
    try {
        const r = await pool.query(`
            SELECT
                c.nivel_vip AS nivel_anterior,
                COALESCE((
                    SELECT SUM(o.monto) FROM operations o
                    WHERE o.phone = c.phone
                      AND o.status IN ('confirmada','completada','cerrada_administrativa')
                      AND o.created_at > NOW() - INTERVAL '365 days'
                ), 0) AS total,
                rt.umbral_vip_1, rt.umbral_vip_2, rt.umbral_vip_3
            FROM customers c
            CROSS JOIN (SELECT umbral_vip_1, umbral_vip_2, umbral_vip_3 FROM rates LIMIT 1) rt
            WHERE c.phone = $1
        `, [phone]);
        const row = r.rows[0];
        if (!row) return { nivelAnterior: 0, nivelNuevo: 0 };

        const total = Number(row.total || 0);
        const nivelAnterior = Number(row.nivel_anterior || 0);
        let nivelNuevo = 0;
        if (total >= Number(row.umbral_vip_3)) nivelNuevo = 3;
        else if (total >= Number(row.umbral_vip_2)) nivelNuevo = 2;
        else if (total >= Number(row.umbral_vip_1)) nivelNuevo = 1;

        if (nivelNuevo !== nivelAnterior) {
            await pool.query("UPDATE customers SET nivel_vip = $1, updated_at = NOW() WHERE phone = $2", [nivelNuevo, phone]);
        }
        return { nivelAnterior, nivelNuevo };
    } catch (e) {
        console.warn("⚠️ CRM: recalcularNivelVipUno:", e.message);
        return { nivelAnterior: 0, nivelNuevo: 0 };
    }
}

/**
 * Recalcula el nivel VIP de TODOS los clientes de una sola pasada (una
 * consulta SQL, no un loop en JS). Pensado para correr una vez al día —
 * así se detectan también las bajadas de nivel por inactividad (un cliente
 * que dejó de operar y sus operaciones más viejas ya salieron de la ventana
 * de 365 días), no solo cuando completa una operación nueva.
 * Devuelve la lista de clientes cuyo nivel cambió.
 */
async function recalcularNivelesVip() {
    try {
        const r = await pool.query(`
            UPDATE customers c
            SET nivel_vip = sub.nivel_nuevo, updated_at = NOW()
            FROM (
                SELECT
                    cu.phone, cu.nombre, cu.nivel_vip AS nivel_anterior,
                    CASE
                        WHEN COALESCE(op.total,0) >= rt.umbral_vip_3 THEN 3
                        WHEN COALESCE(op.total,0) >= rt.umbral_vip_2 THEN 2
                        WHEN COALESCE(op.total,0) >= rt.umbral_vip_1 THEN 1
                        ELSE 0
                    END AS nivel_nuevo
                FROM customers cu
                CROSS JOIN (SELECT umbral_vip_1, umbral_vip_2, umbral_vip_3 FROM rates LIMIT 1) rt
                LEFT JOIN (
                    SELECT phone, SUM(monto) AS total
                    FROM operations
                    WHERE status IN ('confirmada','completada','cerrada_administrativa')
                      AND created_at > NOW() - INTERVAL '365 days'
                    GROUP BY phone
                ) op ON op.phone = cu.phone
            ) sub
            WHERE c.phone = sub.phone
              AND COALESCE(c.nivel_vip,0) IS DISTINCT FROM sub.nivel_nuevo
            RETURNING c.phone, sub.nombre, sub.nivel_anterior, sub.nivel_nuevo
        `);
        return r.rows;
    } catch (e) {
        console.warn("⚠️ CRM: recalcularNivelesVip:", e.message);
        return [];
    }
}

// ─────────────────────────────────────────
// REGISTRAR PRIMER CONTACTO
// ─────────────────────────────────────────

/**
 * Llamar cuando llega el primer mensaje de un número.
 * Si el cliente ya existe, no hace nada.
 */
async function registrarPrimerContacto(phone, nombre, lang) {
    try {
        const existe = await pool.query(
            "SELECT phone, estado_crm FROM customers WHERE phone = $1",
            [phone]
        );
        if (existe.rows.length === 0) {
            // guardarCliente se encargará del INSERT;
            // aquí solo necesitamos asegurar estado_crm
            return;
        }
        const actual = existe.rows[0].estado_crm;
        if (!actual) {
            await actualizarEstadoCRM(phone, "nuevo_cliente", lang);
        } else if (lang) {
            // Al menos guardar el idioma si ya existía
            await pool.query(
                "UPDATE customers SET idioma = COALESCE($2, idioma) WHERE phone = $1",
                [phone, lang]
            );
        }
    } catch (e) {
        console.warn("⚠️ CRM: registrarPrimerContacto:", e.message);
    }
}

// ─────────────────────────────────────────
// EVENTOS CRM (llamar desde openai.js)
// ─────────────────────────────────────────

async function onCotizacion(phone, lang) {
    await actualizarEstadoCRM(phone, "cotizado", lang);
}

async function onPIXEnviado(phone, lang) {
    await actualizarEstadoCRM(phone, "esperando_pix", lang);
}

async function onComprobanteRecibido(phone, lang) {
    await actualizarEstadoCRM(phone, "esperando_comprobante", lang);
}

async function onOperacionCompletada(phone, lang, nombre) {
    await actualizarEstadoCRM(phone, "completado", lang);
    await verificarYMarcarFrecuente(phone);
}

// ─────────────────────────────────────────
// RECORDATORIOS AUTOMÁTICOS
// ─────────────────────────────────────────

/**
 * Ejecutar cada 15 minutos desde index.js.
 * Tres ondas de recuperación:
 *   1) 30 min post-cotización (sin que haya recibido el PIX)
 *   2) 24 h  post-cotización (sin cierre)
 *   3) 7 d   sin actividad   (reactivación suave)
 */
async function ejecutarRecordatorios(dependencies = {}) {
    // Primero se alinea estado_crm con las operaciones reales, para que las
    // rondas no recuerden cotizaciones ya pagadas, cerradas o vencidas. Se
    // activa con CRM_RECONCILIACION=on DESPUÉS de la regularización histórica
    // autorizada (scripts/crm/regularizar-estado-crm.js): así un despliegue
    // nunca corrige datos existentes por sí solo.
    if (reconciliacionAutomaticaActiva(dependencies)) {
        try {
            const cambios = await reconciliarEstadosCRM({ db: dependencies.pool || pool });
            if (cambios.length) console.log(`🧭 CRM: ${cambios.length} estado(s) alineado(s) con operaciones/cotizaciones reales`);
        } catch (e) {
            console.error("❌ CRM reconciliación de estados:", e.message);
        }
    }
    try {
        await onda30min(dependencies);
        await onda24h(dependencies);
        await onda7d();
    } catch (e) {
        console.error("❌ CRM recordatorios:", e.message);
    }
}

// ─────────────────────────────────────────
// ESTADO CRM DERIVADO
//
// estado_crm resume la situación COMERCIAL del cliente a partir de dos
// fuentes: la operación real (operations) y la intención comercial vigente
// (customers.fecha_cotizacion). Vocabulario:
//   cotizado / esperando_pix   cotización vigente (PIX aún no enviado / enviado)
//   esperando_comprobante      comprobante recibido u operación pendiente de verificar
//   confirmada                 pago confirmado, entrega en proceso
//   completado                 operación completada (entrega realizada)
//   cerrada_administrativa     pago verificado, cerrada sin entrega comprobada
//   cancelada                  operación cancelada/rechazada/expirada
//   abandono                   cotización vencida (> 48 h) sin ninguna operación
//   nuevo_cliente              sin cotización ni operación
// Una operación activa manda; si no, una cotización POSTERIOR a la última
// operación manda sobre esa operación histórica.
// ─────────────────────────────────────────

const VIGENCIA_INTENCION_COMERCIAL_MS = 48 * 60 * 60 * 1000; // fin de la onda de 24 h
// Una cotización vencida registrada menos de 1 h después de la operación se
// considera parte de esa misma conversación (recálculo), no un abandono.
const MARGEN_MISMA_CONVERSACION_MS = 60 * 60 * 1000;

function reconciliacionAutomaticaActiva(dependencies = {}) {
    if (typeof dependencies.reconciliarEstados === "boolean") return dependencies.reconciliarEstados;
    return String(process.env.CRM_RECONCILIACION || "").toLowerCase() === "on";
}
const ESTADOS_INTENCION = ["cotizado", "esperando_pix", "esperando_comprobante"];
const ESTADO_CRM_POR_OPERACION_FINAL = {
    completada: "completado",
    cerrada_administrativa: "cerrada_administrativa",
    cancelada: "cancelada",
    cancelada_por_operador: "cancelada",
    rechazada: "cancelada",
    expirada: "cancelada"
};

function ts(valor) {
    const t = valor ? new Date(valor).getTime() : NaN;
    return Number.isFinite(t) ? t : null;
}

function derivarEstadoCRM({ estadoCrm = null, fechaCotizacion = null, operacionActiva = null, ultimaOperacion = null } = {}, ahora = Date.now()) {
    const activa = String(operacionActiva?.status || "").toLowerCase();
    if (activa === "pendiente") return { estado: "esperando_comprobante", motivo: "operacion_pendiente_de_verificacion" };
    if (activa === "confirmada") return { estado: "confirmada", motivo: "pago_confirmado_entrega_en_proceso" };

    const cotizacionTs = ts(fechaCotizacion);
    const operacionTs = ts(ultimaOperacion?.created_at);
    const intencionNueva = cotizacionTs !== null && (operacionTs === null || cotizacionTs > operacionTs);
    if (intencionNueva) {
        if (ahora - cotizacionTs <= VIGENCIA_INTENCION_COMERCIAL_MS) {
            return { estado: ESTADOS_INTENCION.includes(estadoCrm) ? estadoCrm : "cotizado", motivo: "cotizacion_vigente" };
        }
        // Un comprobante recibido sin operación no es abandono: requiere revisión.
        if (estadoCrm === "esperando_comprobante") return { estado: estadoCrm, motivo: "comprobante_sin_operacion" };
        if (operacionTs === null || cotizacionTs - operacionTs >= MARGEN_MISMA_CONVERSACION_MS)
            return { estado: "abandono", motivo: "cotizacion_vencida_sin_operacion" };
    }

    if (ultimaOperacion) {
        const status = String(ultimaOperacion.status || "").toLowerCase();
        const estado = ESTADO_CRM_POR_OPERACION_FINAL[status];
        return estado ? { estado, motivo: `ultima_operacion_${status}` } : { estado: estadoCrm, motivo: "estado_de_operacion_no_reconocido" };
    }
    if (estadoCrm === "esperando_comprobante") return { estado: estadoCrm, motivo: "comprobante_sin_operacion" };
    return { estado: "nuevo_cliente", motivo: "sin_cotizacion_ni_operacion" };
}

// Datos mínimos para derivar el estado (sin datos personales más allá del
// teléfono como clave). Con `phone` lee un cliente; sin él, todos.
async function leerEntradasEstadoCRM(db = pool, phone = null) {
    const r = await db.query(`
        SELECT c.phone, c.estado_crm, c.fecha_cotizacion,
            (SELECT json_build_object('status', o.status, 'created_at', o.created_at) FROM operations o
              WHERE o.phone = c.phone ORDER BY o.id DESC LIMIT 1) AS ultima_operacion,
            (SELECT json_build_object('status', o.status, 'created_at', o.created_at) FROM operations o
              WHERE o.phone = c.phone AND o.status IN ('pendiente','confirmada') ORDER BY o.id DESC LIMIT 1) AS operacion_activa
        FROM customers c
        WHERE ($1::text IS NULL OR c.phone = $1)
    `, [phone]);
    return r.rows;
}

// Calcula (y con aplicar=true guarda) las transiciones necesarias. La
// escritura es optimista (solo si estado_crm no cambió entretanto),
// idempotente y no toca updated_at ni ninguna otra columna.
async function reconciliarEstadosCRM({ db = pool, phone = null, aplicar = true, ahora = Date.now() } = {}) {
    const cambios = [];
    for (const row of await leerEntradasEstadoCRM(db, phone)) {
        const { estado, motivo } = derivarEstadoCRM({
            estadoCrm: row.estado_crm, fechaCotizacion: row.fecha_cotizacion,
            operacionActiva: row.operacion_activa, ultimaOperacion: row.ultima_operacion
        }, ahora);
        if (!estado || estado === row.estado_crm) continue;
        if (aplicar) {
            const u = await db.query(
                "UPDATE customers SET estado_crm = $2 WHERE phone = $1 AND estado_crm IS NOT DISTINCT FROM $3",
                [row.phone, estado, row.estado_crm]
            );
            if (!u.rowCount) continue;
        }
        cambios.push({ phone: row.phone, de: row.estado_crm, a: estado, motivo });
    }
    return cambios;
}

async function sincronizarEstadoCRM(phone, db = pool) {
    if (!phone) return [];
    try { return await reconciliarEstadosCRM({ db, phone }); }
    catch (e) { console.warn("⚠️ CRM: no se pudo sincronizar estado_crm:", e.message); return []; }
}

// ── Onda 1: 30 minutos ──────────────────

async function onda30min(dependencies = {}) {
    const r = await pool.query(`
        SELECT phone, nombre, ultimo_monto, idioma, fecha_cotizacion
        FROM customers
        WHERE estado_crm = 'cotizado'
          AND ultimo_monto > 0
          AND fecha_cotizacion < NOW() - INTERVAL '30 minutes'
          AND fecha_cotizacion > NOW() - INTERVAL '3 hours'
          AND (ultima_interaccion IS NULL OR ultima_interaccion < NOW() - INTERVAL '29 minutes')
          AND tipo_ultimo_recordatorio IS DISTINCT FROM 'recuperar_30m'
    `);

    for (const c of await filtrarNoBloqueados(r.rows)) {
        try {
            // Si un operador humano está atendiendo esta conversación ahora
            // mismo (pausa_hasta activa), el recordatorio automático no debe
            // interrumpir -- mismo mecanismo que entregas-avisos.js
            // (customers.pausa_hasta / webhook-guard.js:enPausaHumana). Se
            // reintentará solo cuando este job vuelva a correr y la pausa ya
            // haya vencido.
            if (await enPausaHumana(c.phone)) continue;
            const ultimaOp = await obtenerUltimaOperacion(c.phone);
            if (ultimaOp && ESTADOS_OP_ACTIVA.has(ultimaOp.status)) continue;
            const lang   = c.idioma === "pt" ? "pt" : "es";
            const nombre = c.nombre ? c.nombre.split(" ")[0] : null;
            const texto = msg("recuperar_30m", lang, nombre, c.ultimo_monto);
            // Encolar NO es enviar: el recordatorio se marca en el cliente solo
            // cuando la cola confirma que Z-API aceptó el envío (SENT).
            const encolado = await enviarComercial(c, "cotizacion_pago", "ayuda_pago_cotizacion", texto, dependencies);
            if (encolado.code === "QUEUED") console.log(`📥 [CRM 30m] encolado, pendiente de envío → ${enmascararTelefono(c.phone)}`);
        } catch (e) {
            console.error(`❌ CRM 30m ${enmascararTelefono(c.phone)}:`, e.message);
        }
    }
}

// ── Onda 2: 24 horas ────────────────────

async function onda24h(dependencies = {}) {
    const r = await pool.query(`
        SELECT phone, nombre, idioma, fecha_cotizacion, ultimo_monto
        FROM customers
        WHERE estado_crm IN ('cotizado', 'esperando_pix')
          AND fecha_cotizacion < NOW() - INTERVAL '24 hours'
          AND fecha_cotizacion > NOW() - INTERVAL '48 hours'
          AND (ultimo_recordatorio IS NULL OR ultimo_recordatorio < NOW() - INTERVAL '23 hours')
    `);

    for (const c of await filtrarNoBloqueados(r.rows)) {
        try {
            if (await enPausaHumana(c.phone)) continue;
            const ultimaOp24 = await obtenerUltimaOperacion(c.phone);
            if (ultimaOp24 && ESTADOS_OP_ACTIVA.has(ultimaOp24.status)) continue;
            const lang   = c.idioma === "pt" ? "pt" : "es";
            const nombre = c.nombre ? c.nombre.split(" ")[0] : null;
            const texto = msg("recuperar_24h", lang, nombre);
            // Encolar no es enviar ni abandonar: el abandono comercial real lo
            // decide la reconciliación del CRM (cotización vencida sin operación).
            const encolado = await enviarComercial(c, "cotizacion_pendiente", "actualizar_cotizacion", texto, dependencies);
            if (encolado.code === "QUEUED") console.log(`📥 [CRM 24h] encolado, pendiente de envío → ${enmascararTelefono(c.phone)}`);
        } catch (e) {
            console.error(`❌ CRM 24h ${enmascararTelefono(c.phone)}:`, e.message);
        }
    }
}

// ── Onda 3: 7 días ──────────────────────

async function onda7d() {
    // El tiempo transcurrido no es una oportunidad comercial. La reactivación
    // solo puede originarse en una decisión con evidencia nueva del Director.
    return 0;
}

async function enviarComercial(cliente, reason, estrategia, texto, dependencies = {}) {
    try {
        const queued = await (dependencies.commercialQueue || dependencies.contactMemory?.commercialQueue || commercialQueue).enqueue({
            phone: cliente.phone, source: "QUOTE_FOLLOWUP", reason, strategy: estrategia,
            content: texto, idempotencyKey: `crm-${cliente.phone}-${reason}-${cliente.fecha_cotizacion || cliente.ultimo_monto || "open"}`,
            expiresAt: new Date(new Date(cliente.fecha_cotizacion || Date.now()).getTime() + (reason === "cotizacion_pago" ? 3 : 48) * 60 * 60 * 1000),
            metadata: { operationId: cliente.operation_id || null, quoteAt: cliente.fecha_cotizacion || null }
        }, { pool: dependencies.pool });
        return { queued: queued.queued === true, code: queued.code || null };
    } catch (error) {
        console.error("❌ CRM: no se pudo agregar contacto a la cola comercial:", error.message);
        return { queued: false, code: "ENQUEUE_ERROR" };
    }
}

// ── Helpers ─────────────────────────────

// ─────────────────────────────────────────
// ESTADÍSTICAS CRM (para dashboard)
// ─────────────────────────────────────────

async function obtenerEstadisticasCRM(dias) {
    try {
        const diasNum = Number(dias);
        const ventana = (diasNum && diasNum > 0) ? `NOW() - INTERVAL '${diasNum} days'` : "'-infinity'::timestamptz";
        const r = await pool.query(`
            WITH limites_hoy AS (
                SELECT
                    timezone(
                        'UTC',
                        date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo')
                            AT TIME ZONE 'America/Sao_Paulo'
                    ) AS inicio_utc,
                    timezone(
                        'UTC',
                        (date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo') + INTERVAL '1 day')
                            AT TIME ZONE 'America/Sao_Paulo'
                    ) AS fin_utc
            ),
            clientes AS (
            SELECT
                -- Provisional y honesto: una fila por cliente, según la última
                -- cotización registrada durante el día calendario de São Paulo.
                COUNT(*) FILTER (
                    WHERE fecha_cotizacion >= limites_hoy.inicio_utc
                      AND fecha_cotizacion <  limites_hoy.fin_utc
                )                                                               AS cotizados_hoy,
                COUNT(*) FILTER (WHERE cliente_frecuente = true)                AS frecuentes
            FROM customers
            CROSS JOIN limites_hoy
            ),
            estados_operativos AS (
                SELECT
                    COUNT(*) FILTER (WHERE estado_crm = 'esperando_pix' AND updated_at > ${ventana}) AS esperando_pix,
                    COUNT(*) FILTER (WHERE estado_crm = 'esperando_comprobante' AND updated_at > ${ventana}) AS esperando_comprobante,
                    COUNT(*) FILTER (WHERE estado_crm = 'abandono' AND updated_at > ${ventana}) AS abandonos
                FROM customers
            ),
            embudo AS (
                -- La cohorte entra por customers.created_at. Cada hito exige
                -- evidencia temporal no anterior al contacto y la progresión
                -- previa; una operación manual sin cotización no salta etapas.
                WITH cohorte AS (
                    SELECT phone, created_at, fecha_cotizacion
                    FROM customers
                    WHERE created_at >= ${ventana}
                ), hitos AS (
                    SELECT c.phone,
                        (c.fecha_cotizacion IS NOT NULL
                         AND c.fecha_cotizacion >= c.created_at) AS cotizado,
                        (c.fecha_cotizacion IS NOT NULL
                         AND c.fecha_cotizacion >= c.created_at
                         AND EXISTS (
                             SELECT 1 FROM operations o
                             WHERE o.phone = c.phone
                               AND o.created_at >= c.created_at
                         )) AS operacion,
                        (c.fecha_cotizacion IS NOT NULL
                         AND c.fecha_cotizacion >= c.created_at
                         AND EXISTS (
                             SELECT 1 FROM operations o
                             WHERE o.phone = c.phone
                               AND o.created_at >= c.created_at
                               AND o.confirmed_at IS NOT NULL
                               AND o.confirmed_at >= o.created_at
                               AND o.status IN ('confirmada','completada','cerrada_administrativa')
                         )) AS confirmado,
                        (c.fecha_cotizacion IS NOT NULL
                         AND c.fecha_cotizacion >= c.created_at
                         AND EXISTS (
                             SELECT 1 FROM operations o
                             WHERE o.phone = c.phone
                               AND o.created_at >= c.created_at
                               AND o.confirmed_at IS NOT NULL
                               AND o.confirmed_at >= o.created_at
                               AND o.completed_at IS NOT NULL
                               AND o.completed_at >= o.confirmed_at
                               AND o.status = 'completada'
                         )) AS completado
                    FROM cohorte c
                ), conteos AS (
                SELECT
                    COUNT(*) AS contactos_nuevos,
                    COUNT(*) FILTER (WHERE cotizado) AS cotizados,
                    COUNT(*) FILTER (WHERE cotizado AND operacion) AS operaciones_creadas,
                    COUNT(*) FILTER (WHERE cotizado AND operacion AND confirmado) AS pagos_confirmados,
                    COUNT(*) FILTER (WHERE cotizado AND operacion AND confirmado AND completado) AS completadas
                FROM hitos
                )
                SELECT *,
                    ROUND(100.0 * cotizados / NULLIF(contactos_nuevos, 0), 1) AS cotizados_pct,
                    ROUND(100.0 * operaciones_creadas / NULLIF(cotizados, 0), 1) AS operaciones_creadas_pct,
                    ROUND(100.0 * pagos_confirmados / NULLIF(operaciones_creadas, 0), 1) AS pagos_confirmados_pct,
                    ROUND(100.0 * completadas / NULLIF(pagos_confirmados, 0), 1) AS completadas_pct
                FROM conteos
            ),
            cierres AS (
                -- operations es la única representación financiera. No se une
                -- con entregas, por lo que cada Entrega se cuenta una sola vez.
                SELECT COUNT(*) AS cierres_hoy
                FROM operations
                CROSS JOIN limites_hoy
                WHERE completed_at >= limites_hoy.inicio_utc
                  AND completed_at <  limites_hoy.fin_utc
            )
            SELECT clientes.cotizados_hoy,
                   clientes.frecuentes,
                   estados_operativos.esperando_pix,
                   estados_operativos.esperando_comprobante,
                   estados_operativos.abandonos,
                   embudo.contactos_nuevos,
                   embudo.cotizados,
                   embudo.operaciones_creadas,
                   embudo.pagos_confirmados,
                   embudo.completadas,
                   embudo.cotizados_pct,
                   embudo.operaciones_creadas_pct,
                   embudo.pagos_confirmados_pct,
                   embudo.completadas_pct,
                   cierres.cierres_hoy,
                   NULL::numeric AS conversion_hoy,
                   NULL::numeric AS conversion_pct
            FROM clientes
            CROSS JOIN estados_operativos
            CROSS JOIN embudo
            CROSS JOIN cierres
        `);
        let funnel = null;
        try {
            funnel = await require("./commercial-funnel").obtenerResumen(diasNum || 30);
        } catch (funnelError) {
            // El panel histórico sigue disponible durante el despliegue de la
            // migración; no convertir una falla de métricas en falla del CRM.
            console.warn("⚠️ Embudo por cotización no disponible:", funnelError.message);
        }
        return { ...(r.rows[0] || {}), ...(funnel ? { embudo_cotizaciones: funnel } : {}) };
    } catch (e) {
        console.error("❌ CRM estadísticas:", e.message);
        return {};
    }
}

// ─────────────────────────────────────────
// MIGRACIÓN SQL (ejecutar UNA vez en NeonDB)
// ─────────────────────────────────────────

/**
 * Agrega las columnas CRM a la tabla customers si no existen.
 * Se llama automáticamente al arrancar el servidor.
 */
async function migrarColumnasCRM() {
    const columnas = [
        ["estado_crm",               "VARCHAR(40)  DEFAULT 'nuevo_cliente'"],
        ["idioma",                   "VARCHAR(2)   DEFAULT 'es'"],
        ["cliente_frecuente",        "BOOLEAN      DEFAULT false"],
        ["ultimo_recordatorio",      "TIMESTAMPTZ"],
        ["tipo_ultimo_recordatorio", "VARCHAR(20)"],
        ["fecha_cotizacion",         "TIMESTAMPTZ"],  // ya puede existir
    ];

    for (const [col, def] of columnas) {
        try {
            await pool.query(`
                ALTER TABLE customers
                ADD COLUMN IF NOT EXISTS ${col} ${def}
            `);
        } catch (e) {
            // Ignorar "already exists" en Postgres sin IF NOT EXISTS soporte
            if (!e.message.includes("already exists")) {
                console.warn(`⚠️ CRM migración columna ${col}:`, e.message);
            }
        }
    }

    // Rellenar estado_crm en filas antiguas
    try {
        await pool.query(`
            UPDATE customers
            SET estado_crm = 'completado'
            WHERE estado_crm IS NULL
              AND phone IN (
                  SELECT DISTINCT phone FROM operations WHERE status IN ('confirmada','completada','cerrada_administrativa')
              )
        `);
        await pool.query(`
            UPDATE customers
            SET estado_crm = 'nuevo_cliente'
            WHERE estado_crm IS NULL
        `);
    } catch (e) {
        console.warn("⚠️ CRM migración datos:", e.message);
    }

    console.log("✅ CRM: columnas migradas");
}

// ─────────────────────────────────────────

module.exports = {
    // Detección de idioma
    detectarIdioma,
    idioma,

    // Eventos
    registrarPrimerContacto,
    onCotizacion,
    onPIXEnviado,
    onComprobanteRecibido,
    onOperacionCompletada,

    // Estado CRM
    actualizarEstadoCRM,
    derivarEstadoCRM,
    reconciliarEstadosCRM,
    sincronizarEstadoCRM,
    leerEntradasEstadoCRM,
    estadoCRM,

    // Recordatorios
    ejecutarRecordatorios,

    // Estadísticas
    obtenerEstadisticasCRM,

    // Programa VIP (por niveles ⭐/⭐⭐/⭐⭐⭐)
    recalcularNivelVipUno,
    recalcularNivelesVip,

    // Migración
    migrarColumnasCRM
};

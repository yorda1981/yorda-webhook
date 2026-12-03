const pool = require("../../db");
const { log, enmascararTelefono } = require("../utils/structured-logger");
const operatorBalances = require("./operator-balances");

// =====================
// AGREGAR OPERACIÓN
// =====================

async function agregarOperacion(data) {
    try {
        const result = await pool.query(`
            INSERT INTO operations (
                phone, nombre, monto, cup,
                tarjeta, titular, banco, tipo,
                ref_web, direccion, provincia, municipio,
                referencia_entrega, telefono_entrega, entrega_disponible,
                comprobante_e2e, comprobante_transaccion_id, comprobante_datos, quote_id,
                status, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'pendiente',NOW())
            RETURNING *
        `, [
            data.phone   || "Sin teléfono",
            data.nombre  || "Cliente",
            Number(data.monto  || 0),
            Number(data.cup    || 0),
            data.tarjeta || "",
            data.titular || "",
            data.banco   || "",
            data.tipo    || "brl_cup",
            data.refWeb            || null,
            data.direccion         || null,
            data.provincia         || null,
            data.municipio         || null,
            data.referenciaEntrega || null,
            data.telefonoEntrega   || null,
            typeof data.entregaDisponible === "boolean" ? data.entregaDisponible : null,
            data.comprobanteE2E            || null,
            data.comprobanteTransaccionId  || null,
            data.comprobanteDatos ? JSON.stringify(data.comprobanteDatos) : null,
            data.quoteId || null
        ]);
        console.log(`⏳ Operación PENDIENTE: R$${data.monto}`);
        log("OPERATION_CREATED", { operationId: result.rows[0].id, tipo: result.rows[0].tipo, monto: result.rows[0].monto, phone: result.rows[0].phone });
        return result.rows[0];
    } catch (err) {
        console.error("❌ Error agregando operación:", err.message);
        return null;
    }
}

// =====================
// CONFIRMAR OPERACIÓN
// =====================

// Idempotente por diseño: el WHERE status='pendiente' hace que una segunda
// llamada (doble clic en el dashboard, reintento) no encuentre filas para
// actualizar y devuelva false — el caller (index.js) ya trata ese false
// como "operación no encontrada" y NO reenvía el mensaje de WhatsApp al
// cliente. Antes esto actualizaba sin condición y podía reconfirmar (y
// renotificar) una operación ya confirmada o incluso completada.
async function confirmarOperacion(id) {
    try {
        const result = await pool.query(`
            UPDATE operations SET status = 'confirmada', confirmed_at = NOW()
            WHERE id = $1 AND status = 'pendiente' RETURNING *
        `, [id]);
        if (result.rows.length === 0) return false;
        console.log(`✅ Operación CONFIRMADA: ${id}`);
        log("OPERATION_CONFIRMED", { operationId: id });
        return result.rows[0];
    } catch (err) {
        console.error("❌ Error confirmando operación:", err.message);
        return false;
    }
}

// =====================
// COMPLETAR OPERACIÓN (entrega/transferencia finalizada)
// =====================

// Idempotente igual que confirmarOperacion: solo transiciona desde
// 'confirmada'. Antes actualizaba sin condición — una doble llamada podía
// reenviar el mensaje de "completada" al cliente y volver a recalcular el
// nivel VIP innecesariamente (ver el caller en index.js).
async function completarOperacion(id, operadorId) {
    try {
        const actual = await pool.query("SELECT * FROM operations WHERE id = $1", [id]);
        const esTransferencia = require("./operadores").esOperacionDeTransferencia(actual.rows[0]);
        let operacion;
        if (esTransferencia) {
            if (!operadorId) return { error: "Selecciona el operador asignado" };
            const result = await operatorBalances.completarConDescuento(id, operadorId);
            if (!result || result.error) return result;
            operacion = result.operacion;
        } else {
            const result = await pool.query(`
                UPDATE operations SET status = 'completada', completed_at = NOW()
                WHERE id = $1 AND status = 'confirmada'
                  AND tipo NOT IN ('cup_efectivo', 'usd_efectivo')
                RETURNING *
            `, [id]);
            operacion = result.rows[0];
            if (!operacion) return null;
        }
        console.log(`🏁 Operación COMPLETADA: ${id}`);
        log("OPERATION_COMPLETED", { operationId: id });
        // Seguimiento comercial independiente: un error de la recompensa no
        // puede revertir ni interrumpir una remesa ya completada.
        try {
            const acquisition = require("./customer-acquisition");
            const result = await acquisition.onOperationCompleted(operacion);
            if (result.processed) log("REFERRAL_FIRST_REMITTANCE_VALIDATED", { referralId: result.referralId, status: result.status, operationId: operacion.id });
        } catch (error) {
            console.error("⚠️ No se pudo actualizar la elegibilidad de referido:", error.message);
        }
        return operacion;
    } catch (err) {
        if (err instanceof operatorBalances.SaldoInsuficienteError) throw err;
        console.error("❌ Error completando operación:", err.message);
        return null;
    }
}

// =====================
// OBTENER TODAS — solo para dashboard
// =====================

async function obtenerTodas() {
    try {
        // LEFT JOIN de solo lectura a entregas (1:1 por operation_id) -- para
        // cup_efectivo/usd_efectivo, operations.cup NO es confiable como
        // "cantidad a entregar" (se guarda en 0 para USD, ver
        // pedido-web-flow.js). entregas.cantidad/moneda sí lo son siempre,
        // para ambas monedas. No se recalcula nada -- son los mismos valores
        // ya almacenados, solo expuestos aparte para el dashboard.
        const result = await pool.query(`
            SELECT o.*, e.cantidad AS entrega_cantidad, e.moneda AS entrega_moneda
            FROM operations o
            LEFT JOIN entregas e ON e.operation_id = o.id
            ORDER BY o.created_at DESC
        `);
        return result.rows;
    } catch (err) {
        console.error("❌ Error obteniendo operaciones:", err.message);
        return [];
    }
}

// =====================
// ÚLTIMA OPERACIÓN DE UN CLIENTE
// =====================

async function obtenerUltimaOperacion(phone) {
    try {
        const result = await pool.query(`
            SELECT * FROM operations
            WHERE phone = $1
            ORDER BY id DESC LIMIT 1
        `, [phone]);
        return result.rows[0] || null;
    } catch (err) {
        console.error("❌ Error obteniendo última operación:", err.message);
        return null;
    }
}

// Últimas operaciones del cliente (la más reciente primero). A diferencia
// de obtenerUltimaOperacion, un fallo de la base se propaga: quien
// responde sobre el estado de una transferencia debe distinguir "no hay
// operación" de "no se pudo consultar".
async function obtenerOperacionesRecientes(phone, limite = 5) {
    const result = await pool.query(
        "SELECT * FROM operations WHERE phone = $1 ORDER BY id DESC LIMIT $2",
        [phone, limite]
    );
    return result.rows;
}

// =====================
// OPERACIÓN PENDIENTE DE UN CLIENTE
// =====================

async function obtenerPendienteCliente(phone) {
    try {
        const result = await pool.query(`
            SELECT * FROM operations
            WHERE phone = $1 AND status = 'pendiente'
            ORDER BY id DESC LIMIT 1
        `, [phone]);
        return result.rows[0] || null;
    } catch (err) {
        console.error("❌ Error obteniendo pendiente:", err.message);
        return null;
    }
}

// =====================
// VERIFICAR DUPLICADO
// =====================

async function existeOperacionPendiente(phone, monto) {
    try {
        const result = await pool.query(`
            SELECT id FROM operations
            WHERE phone = $1 AND status = 'pendiente' AND monto = $2
            LIMIT 1
        `, [phone, Number(monto)]);
        return result.rows.length > 0;
    } catch (err) {
        console.error("❌ Error verificando duplicado:", err.message);
        return false;
    }
}

// =====================
// BUSCAR POR REFERENCIA WEB (evita duplicados de la calculadora)
// =====================

async function buscarPorRefWeb(ref) {
    if (!ref) return null;
    try {
        const result = await pool.query("SELECT * FROM operations WHERE ref_web = $1 LIMIT 1", [ref]);
        return result.rows[0] || null;
    } catch (err) {
        console.error("❌ Error buscando ref_web:", err.message);
        return null;
    }
}

// =====================
// ESTADÍSTICAS
// =====================

async function obtenerEstadisticas() {
    try {
        const result = await pool.query(`
            SELECT
                COUNT(*) FILTER (WHERE status IN ('confirmada','completada','cerrada_administrativa')) AS total,
                COALESCE(SUM(monto) FILTER (WHERE status IN ('confirmada','completada','cerrada_administrativa')), 0) AS volumen,
                COUNT(*) FILTER (WHERE status = 'pendiente') AS pendientes,
                COUNT(*) FILTER (WHERE status = 'completada') AS completadas,
                COUNT(*) FILTER (WHERE status = 'cancelada') AS canceladas
            FROM operations
        `);
        return {
            totalOperaciones: Number(result.rows[0].total),
            volumenTotal:     Number(result.rows[0].volumen),
            pendientes:       Number(result.rows[0].pendientes),
            completadas:      Number(result.rows[0].completadas),
            canceladas:       Number(result.rows[0].canceladas)
        };
    } catch (err) {
        console.error("❌ Error estadísticas:", err.message);
        return { totalOperaciones: 0, volumenTotal: 0, pendientes: 0, completadas: 0, canceladas: 0 };
    }
}

// =====================
// CANCELAR TRANSFERENCIA (CRM de Transferencias)
// =====================

// Solo 'pendiente' y 'confirmada' (VERIFICADO) se cancelan: ninguna de las
// dos ha descontado saldo de operador (el descuento ocurre al completar), así
// que no se toca operador_movimientos. 'completada' requiere un flujo de
// reversión aparte. Idempotente como confirmar/completar: el UPDATE exige el
// estado de origen, así que un doble clic o una carrera con "completar" no
// pisa nada. La operación nunca se borra; queda como 'cancelada' con motivo
// y fecha. El aviso de WhatsApp va DESPUÉS del UPDATE y su fallo solo se
// loguea -- la cancelación ya quedó registrada.
const ESTADOS_CANCELABLES = ["pendiente", "confirmada"];

async function cancelarOperacion(id, motivo) {
    const motivoFinal = String(motivo || "").trim();
    if (!motivoFinal) return { error: "El motivo de cancelación es obligatorio", code: "MOTIVO_REQUERIDO" };

    const actual = (await pool.query("SELECT * FROM operations WHERE id = $1", [id])).rows[0];
    if (!actual) return { error: "Operación no encontrada", code: "NO_ENCONTRADA" };
    if (!require("./operadores").esOperacionDeTransferencia(actual)) {
        return { error: "Solo se cancelan transferencias desde este CRM", code: "NO_TRANSFERENCIA" };
    }
    if (actual.status === "cancelada") return { error: `La operación #${actual.id} ya está cancelada`, code: "YA_CANCELADA" };
    if (actual.status === "completada") {
        return { error: `La operación #${actual.id} está completada: requiere un flujo de reversión, no una cancelación`, code: "COMPLETADA" };
    }
    if (!ESTADOS_CANCELABLES.includes(actual.status)) {
        return { error: `Una operación en estado '${actual.status}' no se puede cancelar`, code: "NO_CANCELABLE" };
    }

    const result = await pool.query(`
        UPDATE operations
        SET status = 'cancelada', cancelada_at = NOW(), motivo_cancelacion = $2, updated_at = NOW()
        WHERE id = $1 AND status = ANY($3::text[])
        RETURNING *
    `, [id, motivoFinal, ESTADOS_CANCELABLES]);
    const operacion = result.rows[0];
    if (!operacion) return { error: "La operación cambió de estado; recarga e inténtalo de nuevo", code: "NO_CANCELABLE" };

    console.log(`🚫 Operación CANCELADA: ${id}`);
    log("OPERATION_CANCELLED", { operationId: operacion.id, estadoAnterior: actual.status });

    let notificado = false;
    try {
        const { enviarMensaje } = require("./zapi");
        const { mensajeCancelarOperacion } = require("./operation-messages");
        notificado = Boolean(await enviarMensaje(operacion.phone, mensajeCancelarOperacion(operacion)));
    } catch (e) {
        console.error(`⚠️ Error notificando cancelación de la operación #${operacion.id}:`, e.message);
    }
    if (!notificado) console.error(`⚠️ No se pudo notificar al cliente la cancelación de la operación #${operacion.id} (phone: ${enmascararTelefono(operacion.phone)})`);

    return { operacion, notificado };
}

// Compatibilidad con callers antiguos. Una operación creada a partir de un
// comprobante es un hecho financiero y no debe cambiar de estado por TTL.
// La expiración de 2 h solo se aplica al contexto conversacional en customers.
async function expirarOperacionesPendientes() {
    return [];
}

module.exports = {
    agregarOperacion,
    confirmarOperacion,
    completarOperacion,
    cancelarOperacion,
    obtenerTodas,
    obtenerUltimaOperacion,
    obtenerOperacionesRecientes,
    obtenerPendienteCliente,
    existeOperacionPendiente,
    buscarPorRefWeb,
    obtenerEstadisticas,
    expirarOperacionesPendientes
};

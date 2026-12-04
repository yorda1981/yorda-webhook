"use strict";

// ─────────────────────────────────────────────────────────
// Regularización de customers.estado_crm con la MISMA regla que usa el bot
// (src/services/crm.js: derivarEstadoCRM).
//
//   node scripts/crm/regularizar-estado-crm.js simular
//       Solo lectura (transacción read-only). Cifras agregadas, sin teléfonos.
//   node scripts/crm/regularizar-estado-crm.js aplicar --confirmar
//       Una transacción: respaldo fila a fila en crm_estado_respaldo (lote),
//       UPDATE optimista solo de estado_crm. Idempotente: repetirlo no cambia nada.
//   node scripts/crm/regularizar-estado-crm.js revertir --lote <lote> --confirmar
//       Restaura estado_crm del lote solo donde sigue el valor que puso el lote.
//
// Nunca toca operations, saldos, tasas, comisiones, VIP, comprobantes,
// historial ni las marcas de recordatorio (ultimo_recordatorio).
// ─────────────────────────────────────────────────────────

const { Pool } = require("pg");
const { derivarEstadoCRM, leerEntradasEstadoCRM } = require("../../src/services/crm");

const [modo = "simular", ...args] = process.argv.slice(2);
const confirmado = args.includes("--confirmar");
const loteArg = args.includes("--lote") ? args[args.indexOf("--lote") + 1] : null;

if (!process.env.DATABASE_URL) { console.error("Falta DATABASE_URL"); process.exit(1); }

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1,
    ...(modo === "simular" ? { options: "-c default_transaction_read_only=on" } : {})
});

const DIA = 24 * 3600e3;
const contar = (lista, clave) => lista.reduce((m, x) => { const k = clave(x); m[k] = (m[k] || 0) + 1; return m; }, {});
const tabla = obj => Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([k, v]) => `   ${String(v).padStart(4)}  ${k}`).join("\n") || "   (ninguno)";

function calcular(entradas, ahora) {
    return entradas.map(row => {
        const { estado, motivo } = derivarEstadoCRM({
            estadoCrm: row.estado_crm, fechaCotizacion: row.fecha_cotizacion,
            operacionActiva: row.operacion_activa, ultimaOperacion: row.ultima_operacion
        }, ahora);
        return { ...row, nuevo: estado, motivo, cambia: !!estado && estado !== row.estado_crm };
    });
}

function metricasDirector(filas, campo, ahora) {
    const enRango = (f, desde, hasta) => { const t = f.fecha_cotizacion ? new Date(f.fecha_cotizacion).getTime() : NaN; return t >= ahora - desde && t < ahora - hasta; };
    return {
        cotizaciones_abiertas_30d: filas.filter(f => ["cotizado", "esperando_pix"].includes(f[campo]) && enRango(f, 30 * DIA, -1)).length,
        abandonos_pix_30d: filas.filter(f => f[campo] === "esperando_pix" && enRango(f, 30 * DIA, -1)).length,
        abandonos_7d_regla_nueva: filas.filter(f => f[campo] === "abandono" && enRango(f, 9 * DIA, 2 * DIA)).length,
        cotizaciones_sin_cierre_48h: filas.filter(f => ["cotizado", "esperando_pix"].includes(f[campo]) && enRango(f, 2 * DIA, -1)).length
    };
}

async function simular() {
    const client = await pool.connect();
    try {
        await client.query("BEGIN READ ONLY");
        const ahora = Date.now();
        const filas = calcular(await leerEntradasEstadoCRM(client), ahora);
        const cambios = filas.filter(f => f.cambia);
        const extra = (await client.query(`
            SELECT
              (SELECT MIN(created_at) FROM commercial_outbound_queue) AS cola_desde,
              (SELECT COUNT(*) FROM customers c WHERE c.ultimo_recordatorio >= (SELECT MIN(created_at) FROM commercial_outbound_queue))::int AS recordatorios_sin_envio
        `)).rows[0];
        const historicos = new Set((await client.query(
            "SELECT phone FROM customers WHERE ultimo_recordatorio >= (SELECT MIN(created_at) FROM commercial_outbound_queue)")).rows.map(r => r.phone));
        await client.query("ROLLBACK");

        console.log(`Simulación (solo lectura) — ${new Date(ahora).toISOString()}`);
        console.log(`Clientes evaluados: ${filas.length} · cambiarían: ${cambios.length} · sin cambio: ${filas.length - cambios.length}\n`);
        console.log("Estado actual:\n" + tabla(contar(filas, f => f.estado_crm || "(null)")));
        console.log("\nEstado resultante:\n" + tabla(contar(filas, f => f.nuevo || "(null)")));
        console.log("\nTransiciones (de → a · motivo):\n" + tabla(contar(cambios, f => `${f.estado_crm || "(null)"} → ${f.nuevo} · ${f.motivo}`)));
        console.log("\nProtecciones:");
        console.log(`   con operación activa: ${filas.filter(f => f.operacion_activa).length} (cambian: ${cambios.filter(f => f.operacion_activa).length}, todos hacia su estado activo)`);
        console.log(`   con cotización vigente (< 48 h, posterior a su última operación): ${filas.filter(f => f.motivo === "cotizacion_vigente").length} (cambian: ${cambios.filter(f => f.motivo === "cotizacion_vigente").length})`);
        console.log(`   comprobante sin operación (se conservan para revisión): ${filas.filter(f => f.motivo === "comprobante_sin_operacion").length}`);
        console.log(`   operación con estado no reconocido (se conservan): ${filas.filter(f => f.motivo === "estado_de_operacion_no_reconocido").length}`);
        console.log(`   recordatorios marcados sin envío desde ${extra.cola_desde?.toISOString?.().slice(0, 10) || "-"}: ${extra.recordatorios_sin_envio} (sus marcas NO se tocan; de ellos cambian de estado CRM: ${cambios.filter(f => historicos.has(f.phone)).length})`);
        const antes = metricasDirector(filas, "estado_crm", ahora), despues = metricasDirector(filas, "nuevo", ahora);
        console.log("\nMétricas del Director (antes → después):");
        for (const k of Object.keys(antes)) console.log(`   ${k}: ${antes[k]} → ${despues[k]}`);
    } finally { client.release(); }
}

async function aplicar() {
    if (!confirmado) throw new Error("aplicar exige --confirmar");
    const lote = `crm-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(`CREATE TABLE IF NOT EXISTS crm_estado_respaldo (
            id SERIAL PRIMARY KEY, lote TEXT NOT NULL, phone TEXT NOT NULL,
            estado_anterior TEXT, estado_nuevo TEXT NOT NULL, motivo TEXT NOT NULL,
            aplicado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), revertido_at TIMESTAMPTZ)`);
        const cambios = calcular(await leerEntradasEstadoCRM(client), Date.now()).filter(f => f.cambia);
        let aplicados = 0;
        for (const f of cambios) {
            const u = await client.query("UPDATE customers SET estado_crm = $2 WHERE phone = $1 AND estado_crm IS NOT DISTINCT FROM $3", [f.phone, f.nuevo, f.estado_crm]);
            if (!u.rowCount) continue;
            await client.query("INSERT INTO crm_estado_respaldo (lote, phone, estado_anterior, estado_nuevo, motivo) VALUES ($1,$2,$3,$4,$5)",
                [lote, f.phone, f.estado_crm, f.nuevo, f.motivo]);
            aplicados++;
        }
        await client.query("COMMIT");
        console.log(`Lote ${lote}: ${aplicados} de ${cambios.length} cambios aplicados (respaldo en crm_estado_respaldo).`);
        console.log(contar(cambios, f => `${f.estado_crm || "(null)"} → ${f.nuevo}`));
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
    finally { client.release(); }
}

async function revertir() {
    if (!confirmado || !loteArg) throw new Error("revertir exige --lote <lote> --confirmar");
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const r = await client.query(`UPDATE customers c SET estado_crm = r.estado_anterior
            FROM crm_estado_respaldo r
            WHERE r.lote = $1 AND r.revertido_at IS NULL AND c.phone = r.phone AND c.estado_crm = r.estado_nuevo`, [loteArg]);
        await client.query("UPDATE crm_estado_respaldo SET revertido_at = NOW() WHERE lote = $1 AND revertido_at IS NULL", [loteArg]);
        await client.query("COMMIT");
        console.log(`Lote ${loteArg}: ${r.rowCount} estado(s) restaurado(s).`);
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
    finally { client.release(); }
}

const acciones = { simular, aplicar, revertir };
(acciones[modo] || (() => { throw new Error(`modo desconocido: ${modo}`); }))()
    .then(() => pool.end()).then(() => process.exit(0))
    .catch(async e => { console.error("ERROR:", e.message); await pool.end().catch(() => {}); process.exit(1); });

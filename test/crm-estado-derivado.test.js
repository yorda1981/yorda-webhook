"use strict";

// ─────────────────────────────────────────────────────────
// PRUEBAS — estado_crm derivado de la operación real y de la intención
// comercial vigente (src/services/crm.js: derivarEstadoCRM,
// reconciliarEstadosCRM). Sin red ni base real.
// ─────────────────────────────────────────────────────────

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const crm = require("../src/services/crm");
const { derivarEstadoCRM, reconciliarEstadosCRM } = crm;

const AHORA = new Date("2026-12-03T15:00:00.000Z").getTime();
const hace = horas => new Date(AHORA - horas * 3600e3).toISOString();
const op = (status, horas) => ({ status, created_at: hace(horas) });
const derivar = (entrada) => derivarEstadoCRM(entrada, AHORA);

test("las siete situaciones comerciales se distinguen", () => {
    assert.deepEqual(derivar({ estadoCrm: "nuevo_cliente", fechaCotizacion: hace(1) }).estado, "cotizado", "cotización vigente");
    assert.deepEqual(derivar({ estadoCrm: "esperando_pix", fechaCotizacion: hace(1) }).estado, "esperando_pix", "PIX enviado, esperando el comprobante");
    assert.deepEqual(derivar({ estadoCrm: "esperando_pix", operacionActiva: op("pendiente", 0.5), ultimaOperacion: op("pendiente", 0.5) }).estado, "esperando_comprobante", "comprobante recibido, pendiente de verificar");
    assert.deepEqual(derivar({ estadoCrm: "esperando_comprobante", operacionActiva: op("confirmada", 2), ultimaOperacion: op("confirmada", 2) }).estado, "confirmada", "pago confirmado, entrega en proceso");
    assert.deepEqual(derivar({ estadoCrm: "confirmada", fechaCotizacion: hace(30), ultimaOperacion: op("completada", 29) }).estado, "completado");
    assert.deepEqual(derivar({ estadoCrm: "confirmada", fechaCotizacion: hace(30), ultimaOperacion: op("cerrada_administrativa", 29) }).estado, "cerrada_administrativa");
    assert.deepEqual(derivar({ estadoCrm: "confirmada", fechaCotizacion: hace(30), ultimaOperacion: op("cancelada", 29) }).estado, "cancelada");
    assert.deepEqual(derivar({ estadoCrm: "cotizado", fechaCotizacion: hace(60) }).estado, "abandono", "abandono real: cotización vencida sin operación");
});

test("cerrada_administrativa nunca se clasifica como completado ni confirmada como esperando_comprobante", () => {
    const cerrada = derivar({ estadoCrm: "completado", ultimaOperacion: op("cerrada_administrativa", 10) });
    assert.equal(cerrada.estado, "cerrada_administrativa");
    const confirmada = derivar({ estadoCrm: "esperando_comprobante", operacionActiva: op("confirmada", 3), ultimaOperacion: op("confirmada", 3) });
    assert.equal(confirmada.estado, "confirmada");
});

test("una operación histórica completada no sobrescribe una nueva cotización legítima", () => {
    const r = derivar({ estadoCrm: "completado", fechaCotizacion: hace(2), ultimaOperacion: op("completada", 24 * 20) });
    assert.equal(r.estado, "cotizado");
    assert.equal(r.motivo, "cotizacion_vigente");
});

test("una nueva cotización abandonada después de una remesa completada sí es abandono", () => {
    assert.equal(derivar({ estadoCrm: "cotizado", fechaCotizacion: hace(72), ultimaOperacion: op("completada", 24 * 20) }).estado, "abandono");
});

test("la cotización que originó la operación no cuenta como intención nueva", () => {
    assert.equal(derivar({ estadoCrm: "abandono", fechaCotizacion: hace(5), ultimaOperacion: op("completada", 4.9) }).estado, "completado");
});

test("una operación activa manda sobre cualquier cotización posterior", () => {
    const r = derivar({ estadoCrm: "cotizado", fechaCotizacion: hace(0.2), operacionActiva: op("confirmada", 5), ultimaOperacion: op("confirmada", 5) });
    assert.equal(r.estado, "confirmada");
});

test("cancelada, cancelada_por_operador, rechazada y expirada -> cancelada", () => {
    for (const s of ["cancelada", "cancelada_por_operador", "rechazada", "expirada"])
        assert.equal(derivar({ estadoCrm: "abandono", ultimaOperacion: op(s, 10) }).estado, "cancelada", s);
});

test("un comprobante recibido sin operación no se convierte en abandono (requiere revisión)", () => {
    assert.equal(derivar({ estadoCrm: "esperando_comprobante", fechaCotizacion: hace(100) }).estado, "esperando_comprobante");
    assert.equal(derivar({ estadoCrm: "esperando_comprobante" }).estado, "esperando_comprobante");
});

test("sin cotización ni operación -> nuevo_cliente; un estado de operación desconocido no se toca", () => {
    assert.equal(derivar({ estadoCrm: "abandono" }).estado, "nuevo_cliente");
    assert.equal(derivar({ estadoCrm: "completado", ultimaOperacion: op("en_revision_rara", 10) }).estado, "completado");
});

test("la vigencia de 48 h coincide con el final de la onda de 24 h", () => {
    assert.equal(derivar({ estadoCrm: "cotizado", fechaCotizacion: hace(47.9) }).estado, "cotizado");
    assert.equal(derivar({ estadoCrm: "cotizado", fechaCotizacion: hace(48.1) }).estado, "abandono");
});

// ── Reconciliación: idempotente, optimista, sin tocar otras columnas ──

function dbFalsa(filas) {
    const estados = new Map(filas.map(f => [f.phone, f.estado_crm]));
    const updates = [];
    return {
        updates, estados,
        async query(sql, params = []) {
            if (/FROM customers c\s+WHERE \(\$1::text IS NULL OR c\.phone = \$1\)/.test(sql))
                return { rows: filas.filter(f => !params[0] || f.phone === params[0]).map(f => ({ ...f, estado_crm: estados.get(f.phone) })) };
            if (/^UPDATE customers SET estado_crm = \$2 WHERE phone = \$1 AND estado_crm IS NOT DISTINCT FROM \$3$/.test(sql)) {
                updates.push(params);
                if (estados.get(params[0]) !== params[2]) return { rowCount: 0 };
                estados.set(params[0], params[1]);
                return { rowCount: 1 };
            }
            throw new Error(`SQL no esperado: ${sql.slice(0, 80)}`);
        }
    };
}

const FILAS = [
    { phone: "5500000000101", estado_crm: "confirmada", fecha_cotizacion: hace(50), ultima_operacion: op("cerrada_administrativa", 49), operacion_activa: null },
    { phone: "5500000000102", estado_crm: "abandono", fecha_cotizacion: hace(100), ultima_operacion: op("completada", 99), operacion_activa: null },
    { phone: "5500000000103", estado_crm: "cotizado", fecha_cotizacion: hace(1), ultima_operacion: op("completada", 24 * 30), operacion_activa: null },
    { phone: "5500000000104", estado_crm: "nuevo_cliente", fecha_cotizacion: null, ultima_operacion: null, operacion_activa: null }
];

test("simulación (aplicar=false) no escribe nada y lista las transiciones con su motivo", async () => {
    const db = dbFalsa(FILAS);
    const cambios = await reconciliarEstadosCRM({ db, aplicar: false, ahora: AHORA });
    assert.deepEqual(db.updates, []);
    assert.deepEqual(cambios.map(c => [c.de, c.a, c.motivo]), [
        ["confirmada", "cerrada_administrativa", "ultima_operacion_cerrada_administrativa"],
        ["abandono", "completado", "ultima_operacion_completada"]
    ]);
});

test("aplicar es idempotente: una segunda pasada no cambia nada", async () => {
    const db = dbFalsa(FILAS);
    assert.equal((await reconciliarEstadosCRM({ db, ahora: AHORA })).length, 2);
    assert.equal((await reconciliarEstadosCRM({ db, ahora: AHORA })).length, 0);
    assert.equal(db.estados.get("5500000000103"), "cotizado", "la cotización vigente no se sobrescribe");
});

test("escritura optimista: si el estado cambió entretanto, no se pisa", async () => {
    const db = dbFalsa(FILAS);
    const original = db.query.bind(db);
    db.query = async (sql, params) => {
        if (/^UPDATE/.test(sql) && params[0] === "5500000000101") db.estados.set("5500000000101", "cotizado");
        return original(sql, params);
    };
    const cambios = await reconciliarEstadosCRM({ db, ahora: AHORA });
    assert.equal(db.estados.get("5500000000101"), "cotizado");
    assert.ok(!cambios.some(c => c.phone === "5500000000101"));
});

test("la reconciliación solo escribe estado_crm (no updated_at ni otras columnas)", () => {
    const fuente = fs.readFileSync(path.join(__dirname, "..", "src", "services", "crm.js"), "utf8");
    assert.match(fuente, /"UPDATE customers SET estado_crm = \$2 WHERE phone = \$1 AND estado_crm IS NOT DISTINCT FROM \$3"/);
});

test("confirmar, completar y cancelar sincronizan el CRM desde la operación real (sin estados fijos)", () => {
    const fuente = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
    assert.doesNotMatch(fuente, /actualizarEstadoCRM\(operacion\.phone, "(confirmada|completado)"\)/);
    assert.equal((fuente.match(/crm\.sincronizarEstadoCRM\(/g) || []).length, 3);
});

test("Director: abandonos de 7 días se miden por cotización vencida, no por updated_at", () => {
    const fuente = fs.readFileSync(path.join(__dirname, "..", "src", "services", "director", "best-decision.js"), "utf8");
    assert.match(fuente, /estado_crm = 'abandono'\s+AND fecha_cotizacion >= NOW\(\) - INTERVAL '9 days'\s+AND fecha_cotizacion <\s+NOW\(\) - INTERVAL '48 hours'/);
    assert.doesNotMatch(fuente, /estado_crm = 'abandono'\s+AND updated_at/);
});

test("la reconciliación periódica está apagada por defecto: un despliegue no corrige datos por sí solo", async (t) => {
    const pool = require("../db");
    const consultas = [];
    t.mock.method(pool, "query", async (sql) => { consultas.push(sql); return { rows: [] }; });
    const anterior = process.env.CRM_RECONCILIACION;
    delete process.env.CRM_RECONCILIACION;
    await crm.ejecutarRecordatorios({ commercialQueue: { enqueue: async () => ({ queued: false }) } });
    assert.ok(!consultas.some(q => /json_build_object/.test(q)), "sin CRM_RECONCILIACION=on no se lee ni escribe estado derivado");
    consultas.length = 0;
    await crm.ejecutarRecordatorios({ reconciliarEstados: true, commercialQueue: { enqueue: async () => ({ queued: false }) } });
    assert.ok(consultas.some(q => /json_build_object/.test(q)));
    if (anterior !== undefined) process.env.CRM_RECONCILIACION = anterior;
});

test("cotización vencida registrada < 1 h después de la operación: es la misma conversación, no abandono", () => {
    assert.equal(derivar({ estadoCrm: "completado", fechaCotizacion: hace(72), ultimaOperacion: op("completada", 72.5) }).estado, "completado");
    assert.equal(derivar({ estadoCrm: "completado", fechaCotizacion: hace(72), ultimaOperacion: op("completada", 74) }).estado, "abandono");
    assert.equal(derivar({ estadoCrm: "completado", fechaCotizacion: hace(1), ultimaOperacion: op("completada", 1.5) }).estado, "cotizado", "una cotización vigente se respeta siempre");
});

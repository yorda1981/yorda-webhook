"use strict";

// ─────────────────────────────────────────────────────────
// PRUEBAS — mensajes cortos: la intención y el estado real deciden, no la
// longitud. Reproduce la matriz del diagnóstico de fallback_corto (7
// estados x 18 mensajes = 126 casos) y añade cotización vencida, pago sin
// contexto, reclamo tras operación completada, varias operaciones,
// mensajes repetidos, pregunta vs afirmación, acuses, ES/PT, fallos de la
// consulta de estado y del aviso al operador. Teléfonos ficticios, sin red,
// IA simulada (debe quedar en 0 llamadas).
// ─────────────────────────────────────────────────────────

const ADMIN = "5500000000999";
let enviados = [];
let adminFalla = false;
const zapiPath = require.resolve("../src/services/zapi");
const transporte = async (phone, msg) => {
    if (phone === ADMIN && adminFalla) return false;
    enviados.push({ phone, msg });
    return true;
};
require.cache[zapiPath] = {
    id: zapiPath, filename: zapiPath, loaded: true,
    exports: {
        enviarMensaje: transporte, enviarConDelay: transporte, enviarImagen: async () => {},
        mostrarEscribiendo: async () => {}, calcularDelay: () => 0
    }
};

let llamadasGPT = 0;
const imagenFlowPath = require.resolve("../src/flows/imagen-flow");
require.cache[imagenFlowPath] = {
    id: imagenFlowPath, filename: imagenFlowPath, loaded: true,
    exports: {
        detectarImagenUnificada: async () => ({}), detectarComprobantePDF: async () => ({}),
        llamarAsistente: async () => { llamadasGPT++; return { texto: "", responseId: null }; }
    }
};

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const env = require("../src/config/env");
const pool = require("../db");
const { procesarMensaje, _reiniciarAvisosIncidencia } = require("../src/services/openai");
const { clasificarLlegada, esAcuseCorto, esNegativaCorta, esPreguntaSobreEnvioEnCurso } = require("../src/services/reglas-bot");
const { norm } = require("../src/flows/shared");

const AHORA = new Date("2026-12-02T17:00:00.000Z").getTime(); // 14:00 en São Paulo
const PH = "5500000000001";
const iso = ms => new Date(ms).toISOString();

function aplicar(row, params) {
    const set = (i, col) => { if (params[i] != null) row[col] = params[i]; };
    set(1, "nombre"); set(2, "ultimo_monto"); set(3, "tipo_favorito"); set(4, "banco_favorito"); set(5, "tarjeta_frecuente");
    set(6, "titular_frecuente"); set(7, "banco_detectado"); set(8, "estado"); set(9, "fecha_estado"); set(10, "fecha_cotizacion");
    set(11, "fecha_pix"); set(13, "comprobante_pendiente"); set(14, "valor_comprobante"); set(19, "ultima_pregunta"); set(21, "contexto_actualizado_at");
    if (params[20] != null) row.ultimas_opciones = JSON.parse(params[20]);
    return row;
}

function mundo(t, { cliente = {}, operaciones = [], consultaFalla = false } = {}) {
    t.mock.timers.enable({ apis: ["Date"], now: AHORA });
    env.ADMIN_PHONE = ADMIN;
    const customers = new Map([[PH, { phone: PH, saludo_enviado: true, ...cliente }]]);
    const escrituras = [];
    t.mock.method(pool, "query", async (sql, params = []) => {
        if (/^\s*(UPDATE|DELETE FROM|INSERT INTO) operations\b/i.test(sql)) { escrituras.push(sql); return { rows: [] }; }
        if (/^SELECT phone FROM customers WHERE phone = \$1/.test(sql)) { const r = customers.get(params[0]); return { rows: r ? [{ phone: r.phone }] : [] }; }
        if (/^SELECT phone, estado_crm FROM customers/.test(sql)) { const r = customers.get(params[0]); return { rows: r ? [{ phone: r.phone, estado_crm: null }] : [] }; }
        if (/^SELECT \* FROM customers WHERE phone = \$1/.test(sql)) { const r = customers.get(params[0]); return { rows: r ? [{ ...r }] : [] }; }
        if (/INSERT INTO customers/.test(sql)) { customers.set(params[0], aplicar({ phone: params[0] }, params)); return { rows: [] }; }
        if (/UPDATE customers SET[\s\S]*nombre\s*=\s*COALESCE/.test(sql)) { customers.set(params[0], aplicar(customers.get(params[0]) || { phone: params[0] }, params)); return { rows: [] }; }
        if (/UPDATE customers SET[\s\S]*estado\s*=\s*NULL/.test(sql)) {
            const r = customers.get(params[0]);
            if (r) Object.assign(r, { estado: null, ultimo_monto: null, fecha_cotizacion: null, fecha_estado: null, fecha_pix: null, ultima_pregunta: null });
            return { rows: [] };
        }
        if (/UPDATE customers SET[\s\S]*ultima_pregunta\s*=\s*NULL/.test(sql)) {
            const r = customers.get(params[0]);
            if (r) Object.assign(r, { ultima_pregunta: null, ultimas_opciones: null, contexto_actualizado_at: null });
            return { rows: [] };
        }
        if (/^SELECT \* FROM rates LIMIT 1/.test(sql)) return { rows: [{ brl_0: 90, brl_100: 100, brl_500: 110, brl_1000: 120, usd1: 300, mlc: 250 }] };
        if (/FROM operations WHERE phone = \$1 ORDER BY id DESC LIMIT \$2/.test(sql)) {
            if (consultaFalla) throw new Error("conexión rechazada");
            return { rows: operaciones.slice().sort((a, b) => b.id - a.id).slice(0, params[1]) };
        }
        if (/FROM operations[\s\S]*ORDER BY id DESC LIMIT 1/.test(sql)) {
            const ordenadas = operaciones.slice().sort((a, b) => b.id - a.id);
            const filas = /status = 'pendiente'/.test(sql) ? ordenadas.filter(o => o.status === "pendiente") : ordenadas;
            return { rows: filas.slice(0, 1) };
        }
        return { rows: [] };
    });
    return { customers, escrituras };
}

async function decir(texto) {
    enviados = [];
    let resultado = "respondido";
    await procesarMensaje(PH, texto, "Cliente", null, { onResultado: r => { resultado = r; } });
    return {
        resultado,
        alCliente: enviados.filter(e => e.phone === PH).map(e => e.msg),
        alOperador: enviados.filter(e => e.phone === ADMIN).map(e => e.msg)
    };
}

test.beforeEach(() => { llamadasGPT = 0; enviados = []; adminFalla = false; _reiniciarAvisosIncidencia(); });
test.afterEach(() => { assert.equal(llamadasGPT, 0, "ningún mensaje corto debe llamar a la IA"); });

// ── Matriz del diagnóstico (126 casos) ──

const op = status => ({ id: 10, phone: PH, status, monto: 200, created_at: iso(AHORA - 3600e3), updated_at: iso(AHORA - 600e3) });
const ESTADOS = {
    A: { cliente: {} },
    B: { cliente: { estado: "cotizacion_realizada", ultimo_monto: 200, tipo_favorito: "brl_cup", fecha_cotizacion: iso(AHORA - 600e3), fecha_estado: iso(AHORA - 600e3) } },
    C: { cliente: { estado: "aguardando_comprovante", ultimo_monto: 200, tipo_favorito: "brl_cup", tarjeta_frecuente: "9200123412341234",
        fecha_cotizacion: iso(AHORA - 600e3), fecha_estado: iso(AHORA - 600e3), fecha_pix: iso(AHORA - 600e3) } },
    D: { operaciones: [op("pendiente")] },
    E: { operaciones: [op("confirmada")] },
    F: { operaciones: [op("completada")] },
    G: { cliente: { estado: "cotizacion_realizada", ultimo_monto: 200, tipo_favorito: "brl_cup", fecha_cotizacion: iso(AHORA - 3 * 3600e3), fecha_estado: iso(AHORA - 3 * 3600e3) } }
};

// Silencio = motivo esperado; respuesta = patrón que debe aparecer.
const SALUDO = /Cuánto quieres enviar|En qué te ayudo|Seguimos|Continuamos|comprobante|foto o PDF/;
const COTIZA = /20\.000 CUP/;
const CIERRE = /Fue un placer/;
const PAUSA = /Sin problema|Tranquilo/;
const COMPROBANTE = /Mándame el comprobante/;
const RETOMA_B = /Tengo tu envío de R\$200/;
const RETOMA_C = /Tu envío de R\$200 a la tarjeta •••• 1234 está listo para pagar/;
const SIN_TRANSF = /No encuentro una transferencia|No veo una operación registrada/;
const PENDIENTE = /pendiente de verificación/;
const CONFIRMADA = /confirmado ✅/;
const GRACIAS_LLEGADA = /Qué bueno|Excelente/;
const RECLAMO_COMPLETADA = /figura como completada/;

const sinEstado = {
    Hola: SALUDO, "Sí": "acuse_corto", No: "porton", "Ya pagué": COMPROBANTE, "Ya llegó": "acuse_corto",
    "Cuánto": "porton", "Cómo": "porton", Listo: CIERRE, "Todavía no": "porton", Ok: "acuse_corto", Gracias: "porton",
    "Cuánto?": "porton", "No llegó": SIN_TRANSF, "Y ahora?": "porton", "Me ayudas?": "porton", "Buenas tardes": SALUDO,
    "👍": "porton", 200: COTIZA
};
const conOperacion = (estado, gracias = GRACIAS_LLEGADA) => ({
    ...sinEstado, "Ya pagué": estado === "completada" ? COMPROBANTE : (estado === "pendiente" ? PENDIENTE : CONFIRMADA),
    "Ya llegó": gracias, "No llegó": estado === "completada" ? RECLAMO_COMPLETADA : (estado === "pendiente" ? PENDIENTE : CONFIRMADA)
});
const ESPERADO = {
    A: sinEstado,
    B: { ...sinEstado, "Sí": /Solo necesito la tarjeta/, No: PAUSA, "Cuánto": RETOMA_B, "Cómo": RETOMA_B, "Todavía no": PAUSA,
        Ok: /Solo necesito la tarjeta/, Gracias: CIERRE, "Cuánto?": RETOMA_B, "Y ahora?": RETOMA_B, "Me ayudas?": RETOMA_B, "👍": "acuse_corto" },
    C: { ...sinEstado, No: PAUSA, "Cuánto": RETOMA_C, "Cómo": RETOMA_C, Listo: /Quedo atento al comprobante/, "Todavía no": PAUSA,
        Gracias: /Quedo atento al comprobante/, "Cuánto?": RETOMA_C, "Y ahora?": RETOMA_C, "Me ayudas?": RETOMA_C, "👍": "acuse_corto", 200: RETOMA_C },
    D: { ...conOperacion("pendiente"), "Y ahora?": PENDIENTE },
    E: { ...conOperacion("confirmada"), "Y ahora?": CONFIRMADA },
    F: conOperacion("completada"),
    G: sinEstado
};

for (const [estado, esperado] of Object.entries(ESPERADO)) {
    test(`matriz ${estado}: los 18 mensajes cortos se atienden según intención y estado`, async (t) => {
        const fallos = [];
        for (const [msg, esperadoMsg] of Object.entries(esperado)) {
            t.mock.reset();
            _reiniciarAvisosIncidencia();
            const { escrituras } = mundo(t, ESTADOS[estado]);
            const r = await decir(String(msg));
            const ok = typeof esperadoMsg === "string"
                ? r.resultado === esperadoMsg && r.alCliente.length === 0
                : r.resultado.startsWith("respondido") && r.alCliente.some(m => esperadoMsg.test(m));
            if (!ok) fallos.push(`${msg} -> ${r.resultado} ${JSON.stringify(r.alCliente)}`);
            if (escrituras.length) fallos.push(`${msg} escribió en operations`);
            if (r.alCliente.length > 1 && estado !== "A") fallos.push(`${msg} envió ${r.alCliente.length} mensajes`);
        }
        assert.deepEqual(fallos, []);
    });
}

// ── Casos adicionales ──

test("cotización vencida + «Ya pagué»: pide el comprobante sin confirmar nada ni crear operación", async (t) => {
    const { escrituras } = mundo(t, ESTADOS.G);
    const r = await decir("Ya pagué");
    assert.match(r.alCliente.join(), COMPROBANTE);
    assert.doesNotMatch(r.alCliente.join(), /confirmad|completad/i);
    assert.deepEqual(escrituras, []);
});

test("pago sin ningún contexto («ya hice el pago», «Já paguei»): se atiende en ES y PT", async (t) => {
    mundo(t, {});
    assert.match((await decir("ya hice el pago")).alCliente.join(), COMPROBANTE);
    t.mock.reset();
    mundo(t, { cliente: { idioma: "pt" } });
    assert.match((await decir("Já paguei")).alCliente.join(), /Me manda o comprovante/);
});

test("reclamo tras operación completada: respuesta al cliente + un solo aviso al operador, sin tocar operations", async (t) => {
    const { escrituras } = mundo(t, ESTADOS.F);
    const r1 = await decir("No me ha llegado");
    assert.match(r1.alCliente.join(), RECLAMO_COMPLETADA);
    assert.equal(r1.alOperador.length, 1);
    assert.match(r1.alOperador[0], /NO RECIBIÓ EL DINERO[\s\S]*#10 \(completada\)/);
    assert.match(r1.alOperador[0], /no cambió ningún estado/);
    const r2 = await decir("no llegó");
    assert.match(r2.alCliente.join(), /Ya le pasé tu caso a Yordanys/);
    assert.equal(r2.alOperador.length, 0, "misma incidencia y operación dentro de 30 min: sin aviso repetido");
    assert.deepEqual(escrituras, []);
});

test("aviso al operador: pasados 30 min se vuelve a avisar; otra operación avisa de inmediato", async (t) => {
    mundo(t, ESTADOS.F);
    assert.equal((await decir("No llegó")).alOperador.length, 1);
    t.mock.timers.tick(31 * 60 * 1000);
    assert.equal((await decir("No llegó")).alOperador.length, 1, "ventana vencida");
    t.mock.reset();
    mundo(t, { operaciones: [{ ...op("completada"), id: 11 }] });
    t.mock.timers.tick(31 * 60 * 1000 + 1000);
    const r = await decir("No llegó");
    assert.equal(r.alOperador.length, 1, "operación distinta = incidencia distinta");
    assert.match(r.alOperador[0], /#11/);
});

test("varias operaciones: la activa tiene prioridad sobre una completada más reciente", async (t) => {
    mundo(t, { operaciones: [{ ...op("confirmada"), id: 5, monto: 150 }, { ...op("completada"), id: 9, monto: 300 }] });
    const r = await decir("¿Ya llegó?");
    assert.match(r.alCliente.join(), /R\$150[\s\S]*confirmado|confirmado[\s\S]*R\$150/);
    assert.equal(r.alOperador.length, 0);
});

test("varias operaciones completadas: el reclamo se refiere a la más reciente", async (t) => {
    mundo(t, { operaciones: [{ ...op("completada"), id: 5 }, { ...op("completada"), id: 9, monto: 300 }] });
    const r = await decir("Todavía no me ha llegado");
    assert.match(r.alCliente.join(), /R\$300 figura como completada/);
    assert.match(r.alOperador.join(), /#9/);
});

test("pregunta vs afirmación: «¿Ya llegó?» informa el estado; «Ya llegó» solo agradece", async (t) => {
    const { escrituras } = mundo(t, ESTADOS.F);
    assert.match((await decir("¿Ya llegó?")).alCliente.join(), /se completó ✅/);
    const afirmacion = await decir("Ya llegó");
    assert.match(afirmacion.alCliente.join(), GRACIAS_LLEGADA);
    assert.equal(afirmacion.alOperador.length, 0);
    assert.deepEqual(escrituras, []);
    assert.equal(clasificarLlegada(norm("ya llegó")), "afirmacion");
    assert.equal(clasificarLlegada(norm("ya llegó?")), "pregunta");
    assert.equal(clasificarLlegada(norm("no llegó")), "reclamo");
    assert.equal(clasificarLlegada(norm("no sé si llegó")), "pregunta");
});

test("«Ya llegó» con una operación pendiente no la da por entregada", async (t) => {
    const { escrituras } = mundo(t, ESTADOS.D);
    const r = await decir("Ya llegó");
    assert.match(r.alCliente.join(), GRACIAS_LLEGADA);
    assert.doesNotMatch(r.alCliente.join(), /completad|confirmad/i);
    assert.deepEqual(escrituras, []);
});

test("menciones del PIX o del comprobante no se confunden con la llegada de la transferencia", () => {
    assert.equal(clasificarLlegada(norm("no me llegó el PIX")), null);
    assert.equal(clasificarLlegada(norm("¿llegó el comprobante?")), null);
    assert.equal(clasificarLlegada(norm("hola")), null);
});

test("mensajes consecutivos agrupados por el debounce: «Ok\\n¿Cuánto?» responde; «Sí\\nSí» sigue en silencio", async (t) => {
    mundo(t, ESTADOS.C);
    assert.match((await decir("Ok\n¿Cuánto?")).alCliente.join(), RETOMA_C);
    const r = await decir("Sí\nSí");
    assert.equal(r.resultado, "acuse_corto");
    assert.deepEqual(r.alCliente, []);
});

test("acuse sin pregunta pendiente (PIX ya enviado): no se reenvía el PIX ni el siguiente paso", async (t) => {
    mundo(t, ESTADOS.C);
    for (const m of ["Ok", "👍", "dale", "Sim", "ok ok"]) {
        const r = await decir(m);
        assert.equal(r.resultado, "acuse_corto", m);
        assert.deepEqual(r.alCliente, [], m);
    }
});

test("acuse con pregunta pendiente (cotización): «Ok» sigue confirmando como antes", async (t) => {
    mundo(t, ESTADOS.B);
    assert.match((await decir("Ok")).alCliente.join(), /Solo necesito la tarjeta/);
});

test("portugués: «Chegou?», «Não chegou», «Quanto?» y «Não» según el estado", async (t) => {
    mundo(t, { cliente: { idioma: "pt" }, operaciones: [op("confirmada")] });
    assert.match((await decir("Chegou?")).alCliente.join(), /foi confirmado ✅|já foi confirmado ✅/);
    t.mock.reset(); _reiniciarAvisosIncidencia();
    mundo(t, { cliente: { idioma: "pt" }, operaciones: [op("completada")] });
    const r = await decir("Não chegou");
    assert.match(r.alCliente.join(), /aparece como concluída/);
    assert.equal(r.alOperador.length, 1);
    t.mock.reset();
    mundo(t, { cliente: { ...ESTADOS.B.cliente, idioma: "pt" } });
    assert.match((await decir("Quanto?")).alCliente.join(), /Tenho seu envio de R\$200/);
    assert.match((await decir("Não")).alCliente.join(), /Sem problema|Tranquilo/);
});

test("fallo al consultar el estado: no afirma que no hay operación, pide no pagar de nuevo y avisa al operador si es reclamo", async (t) => {
    mundo(t, { ...ESTADOS.F, consultaFalla: true });
    const reclamo = await decir("No llegó");
    assert.match(reclamo.alCliente.join(), /no puedo consultar el estado[\s\S]*no hagas otro pago/);
    assert.doesNotMatch(reclamo.alCliente.join(), SIN_TRANSF);
    assert.equal(reclamo.alOperador.length, 1);
    assert.match(reclamo.alOperador[0], /No se pudo consultar el estado/);
    const pregunta = await decir("¿Ya llegó?");
    assert.match(pregunta.alCliente.join(), /no puedo consultar el estado/);
    assert.equal(pregunta.alOperador.length, 0, "una pregunta no genera aviso");
});

test("fallo al consultar en una afirmación: silencio, sin romper el flujo", async (t) => {
    mundo(t, { ...ESTADOS.F, consultaFalla: true });
    const r = await decir("Ya llegó");
    assert.equal(r.resultado, "acuse_corto");
    assert.deepEqual(r.alCliente, []);
});

test("fallo al enviar el aviso al operador: el cliente recibe respuesta y el siguiente reclamo reintenta el aviso", async (t) => {
    mundo(t, ESTADOS.F);
    adminFalla = true;
    const r1 = await decir("No llegó");
    assert.match(r1.alCliente.join(), RECLAMO_COMPLETADA);
    adminFalla = false;
    const r2 = await decir("No llegó");
    assert.equal(r2.alOperador.length, 1, "el fallo no se registró como aviso enviado");
    assert.match(r2.alCliente.join(), RECLAMO_COMPLETADA);
});

test("sin ADMIN_PHONE configurado: el reclamo se responde igual", async (t) => {
    mundo(t, ESTADOS.F);
    env.ADMIN_PHONE = "";
    const r = await decir("No llegó");
    assert.match(r.alCliente.join(), RECLAMO_COMPLETADA);
    assert.equal(r.alOperador.length, 0);
});

test("pausa humana y números bloqueados se cortan en el webhook antes de llegar al bot", () => {
    const fuente = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
    const bloqueo = fuente.indexOf("await blockedNumbers.estaBloqueado(phoneRaw)");
    const pausa = fuente.indexOf("await enPausaHumana(phoneRaw)");
    const bot = fuente.indexOf("openaiService.procesarMensaje(phoneRaw, msgFinal");
    assert.ok(bloqueo > 0 && pausa > 0 && bot > 0);
    assert.ok(bloqueo < bot && pausa < bot, "bloqueo y pausa deben evaluarse antes de procesar el texto");
});

test("clasificadores: acuses, negativas y preguntas sobre el envío", () => {
    for (const m of ["Ok", "Sí", "si si", "👍", "👍🏽", "dale gracias", "¡Ok!", "Sim", "certo"]) assert.equal(esAcuseCorto(norm(m)), true, m);
    for (const m of ["¿Cuánto?", "no", "Ya pagué", "ok, cuánto es?"]) assert.equal(esAcuseCorto(norm(m)), false, m);
    for (const m of ["No", "no, gracias", "Não"]) assert.equal(esNegativaCorta(norm(m)), true, m);
    assert.equal(esNegativaCorta(norm("no llegó")), false);
    for (const m of ["¿Cuánto?", "Cómo pago?", "Y ahora?", "Quanto?", "e agora?"]) assert.equal(esPreguntaSobreEnvioEnCurso(norm(m)), true, m);
    assert.equal(esPreguntaSobreEnvioEnCurso(norm("Quién eres?")), false);
});

// ── Monto distinto mientras se espera el PIX ──

test("monto distinto esperando el PIX: pregunta si cambiarlo y no toca la cotización", async (t) => {
    const { customers, escrituras } = mundo(t, ESTADOS.C);
    const r = await decir("300");
    assert.match(r.alCliente.join(), /Tu envío actual es de R\$200\. ¿Quieres cambiarlo a R\$300\?/);
    const fila = customers.get(PH);
    assert.equal(fila.estado, "aguardando_comprovante");
    assert.equal(Number(fila.ultimo_monto), 200);
    assert.equal(fila.ultima_pregunta, "confirmar_cambio_monto");
    assert.deepEqual(escrituras, []);
});

test("monto distinto + «sí»: recién entonces se cotiza el nuevo monto", async (t) => {
    const { customers } = mundo(t, ESTADOS.C);
    await decir("300");
    const r = await decir("Sí");
    assert.match(r.alCliente.join(), /30\.000 CUP/);
    assert.equal(Number(customers.get(PH).ultimo_monto), 300);
});

test("monto distinto + «no»: se mantiene el envío original sin reenviar el PIX completo", async (t) => {
    const { customers } = mundo(t, ESTADOS.C);
    await decir("300");
    const r = await decir("No");
    assert.match(r.alCliente.join(), RETOMA_C);
    assert.equal(Number(customers.get(PH).ultimo_monto), 200);
    assert.equal(customers.get(PH).ultima_pregunta, null);
});

test("monto distinto + «sí» pasados 30 min: no cambia nada (pregunta vencida)", async (t) => {
    const { customers } = mundo(t, ESTADOS.C);
    await decir("300");
    t.mock.timers.tick(31 * 60 * 1000);
    customers.get(PH).fecha_pix = customers.get(PH).fecha_estado = customers.get(PH).fecha_cotizacion = iso(Date.now() - 600e3);
    const r = await decir("Sí");
    assert.equal(r.resultado, "acuse_corto");
    assert.equal(Number(customers.get(PH).ultimo_monto), 200);
});

test("monto distinto con una operación real pendiente: responde su estado, no ofrece cambiar", async (t) => {
    mundo(t, { ...ESTADOS.C, operaciones: [op("pendiente")] });
    const r = await decir("300");
    assert.match(r.alCliente.join(), PENDIENTE);
    assert.doesNotMatch(r.alCliente.join(), /cambiarlo/);
});

// ── cerrada_administrativa nunca es entrega completada ──

test("cerrada_administrativa: ninguna respuesta la presenta como completada o entregada", async (t) => {
    for (const msg of ["¿Ya llegó?", "cómo va mi envío", "Ya pagué", "¿Y ahora?", "Chegou?"]) {
        t.mock.reset(); _reiniciarAvisosIncidencia();
        const { escrituras } = mundo(t, { operaciones: [op("cerrada_administrativa")] });
        const r = await decir(msg);
        assert.doesNotMatch(r.alCliente.join(), /complet|entregad|conclu|cerrada_administrativa/i, msg);
        assert.deepEqual(escrituras, [], msg);
    }
});

test("cerrada_administrativa + «No llegó»: revisión humana con texto neutro", async (t) => {
    mundo(t, { operaciones: [op("cerrada_administrativa")] });
    const r = await decir("No llegó");
    assert.match(r.alCliente.join(), /Revisamos tu operación de R\$200 con Yordanys/);
    assert.doesNotMatch(r.alCliente.join(), /complet/i);
    assert.equal(r.alOperador.length, 1);
    assert.match(r.alOperador[0], /cerrada_administrativa/);
});

// ── Operaciones creadas manualmente ──

test("pedido creado por el operador (pedido_web_pendiente): se mantiene la respuesta existente, sin avisos", async (t) => {
    for (const msg of ["No llegó", "300", "¿Y ahora?", "Ya pagué"]) {
        t.mock.reset(); _reiniciarAvisosIncidencia();
        mundo(t, { cliente: { estado: "pedido_web_pendiente" }, operaciones: [{ ...op("pendiente"), origen: "dashboard_manual" }] });
        const r = await decir(msg);
        assert.match(r.alCliente.join(), /Ya tenemos tu pedido registrado/, msg);
        assert.equal(r.alOperador.length, 0, msg);
    }
});

test("operación manual ya completada: el reclamo se trata igual que cualquier operación, sin escribir en operations", async (t) => {
    const { escrituras } = mundo(t, { operaciones: [{ ...op("completada"), origen: "dashboard_manual" }] });
    const r = await decir("No llegó");
    assert.match(r.alCliente.join(), RECLAMO_COMPLETADA);
    assert.equal(r.alOperador.length, 1);
    assert.deepEqual(escrituras, []);
});

test("«¿Y ahora?» con operación confirmada responde el estado real (variantes, no un texto fijo repetido)", async (t) => {
    mundo(t, ESTADOS.E);
    const r = await decir("¿Y ahora?");
    assert.match(r.alCliente.join(), CONFIRMADA);
    assert.doesNotMatch(r.alCliente.join(), /PIX|comprobante/);
});

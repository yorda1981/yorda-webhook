"use strict";

// Tasa ausente o importe inválido: el cliente recibe una respuesta natural,
// se ofrece atención humana, se avisa al operador una vez, se registra el
// motivo y NUNCA se envía PIX ni se crea una operación con importe inválido.
// Tarjeta USD sin tipo: se pregunta solo Clásica/Prepago, sin asumir tasa.
process.env.ADMIN_PHONE = "5500000000999";
process.env.PIX_KEY = process.env.PIX_KEY || "chave-pix-de-prueba";

const enviados = [];
let operadorAcepta = true;
const zapiPath = require.resolve("../src/services/zapi");
require.cache[zapiPath] = { id: zapiPath, filename: zapiPath, loaded: true, exports: {
    enviarMensaje: async (phone, msg) => { enviados.push({ phone, msg }); return true; },
    enviarConDelay: async (phone, msg) => {
        if (phone === process.env.ADMIN_PHONE && !operadorAcepta) return false;
        enviados.push({ phone, msg }); return true;
    },
    enviarImagen: async (phone, img) => { enviados.push({ phone, msg: `[imagen] ${img}` }); return true; },
    mostrarEscribiendo: async () => {}, calcularDelay: () => 0
} };

const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const shared = require("../src/flows/shared");
const cotizacion = require("../src/flows/cotizacion-flow");
const pix = require("../src/flows/pix-flow");

const TASAS = { brl_0: 90, brl_100: 100, brl_500: 110, brl_1000: 120, usd1: 300, usd2: 280, mlc: 250 };
const CLIENTE = "5511900000777";
const ADMIN = process.env.ADMIN_PHONE;

function mundo(t, { tasas = TASAS } = {}) {
    const inserts = [];
    t.mock.method(pool, "query", async (sql, params = []) => {
        if (/FROM rates/.test(sql)) return { rows: tasas ? [tasas] : [] };
        if (/INSERT INTO operations/.test(sql)) { inserts.push(params); return { rows: [{ id: 1 }], rowCount: 1 }; }
        return { rows: [], rowCount: 0 };
    });
    enviados.length = 0;
    operadorAcepta = true;
    shared._reiniciarAvisosCotizacion();
    return { inserts };
}
const alCliente = () => enviados.filter(e => e.phone === CLIENTE).map(e => e.msg);
const alAdmin = () => enviados.filter(e => e.phone === ADMIN).map(e => e.msg);
const SIN_IMPORTE_FALSO = /NaN|Infinity|undefined|R\$0\b/;

test("tasa de Prepago ausente: responde natural, ofrece atención humana y avisa al operador con el motivo", async (t) => {
    mundo(t, { tasas: { ...TASAS, usd2: null } });
    const r = await cotizacion.cotizarUSD(CLIENTE, "Cliente", 100, "usd_prepago", "es", true);
    assert.match(r, /no puedo calcular esa cotización/i);
    assert.match(r, /Yordanys te atiende personalmente/);
    assert.doesNotMatch(alCliente().join("\n"), SIN_IMPORTE_FALSO);
    assert.equal(alAdmin().length, 1);
    assert.match(alAdmin()[0], /COTIZACIÓN NO DISPONIBLE[\s\S]*usd_prepago[\s\S]*tasa_invalida/);
});

test("sin repeticiones: un segundo intento recibe un mensaje breve distinto y no se vuelve a avisar al operador", async (t) => {
    mundo(t, { tasas: { ...TASAS, usd1: 0 } });
    const a = await cotizacion.cotizarUSD(CLIENTE, "Cliente", 100, "usd_clasica", "es", true);
    const b = await cotizacion.cotizarUSD(CLIENTE, "Cliente", 150, "usd_clasica", "es", true);
    assert.notEqual(a, b);
    assert.match(b, /Todavía no puedo calcular/);
    assert.equal(alAdmin().length, 1);
});

test("sin tasas en la base: BRL, CUP inverso, MLC y consulta de tasas responden (nunca silencio)", async (t) => {
    mundo(t, { tasas: null });
    for (const r of [
        await cotizacion.cotizarBRL(CLIENTE, "Cliente", 200, "es"),
        await cotizacion.cotizarCUPInverso(CLIENTE, "Cliente", 20000, "es"),
        await cotizacion.cotizarMLC(CLIENTE, "Cliente", 50, "es"),
        await cotizacion.consultarTasas(CLIENTE)
    ]) assert.ok(typeof r === "string" && r.length > 0);
    assert.doesNotMatch(alCliente().join("\n"), SIN_IMPORTE_FALSO);
    assert.match(alAdmin()[0], /tasas_no_disponibles/);
});

test("tarjeta USD sin tipo: se pregunta solo Clásica/Prepago, sin cotizar con ninguna tasa", async (t) => {
    mundo(t);
    const r = await cotizacion.cotizarUSD(CLIENTE, "Cliente", 100, "usd_pendiente_tipo", "es", true);
    assert.match(r, /Clásica o Prepago/);
    assert.doesNotMatch(r, /USD = R\$/);
});

test("PIX con tarjeta USD sin tipo: no sale el PIX, se pregunta Clásica/Prepago", async (t) => {
    mundo(t);
    const r = await pix._enviarPIXFinal(CLIENTE, { phone: CLIENTE, tipo_favorito: "usd_pendiente_tipo", ultimo_monto: 100, tarjeta_frecuente: "9200123412341234" }, true);
    assert.match(r, /Clásica o Prepago/);
    assert.ok(!alCliente().some(m => m.includes(process.env.PIX_KEY) || /^\[imagen\]/.test(m)), "no se envía la llave ni el QR");
});

test("PIX con tasa ausente: no sale el PIX, se informa y se ofrece atención humana", async (t) => {
    mundo(t, { tasas: { ...TASAS, usd1: null } });
    const r = await pix._enviarPIXFinal(CLIENTE, { phone: CLIENTE, tipo_favorito: "usd_clasica", ultimo_monto: 100, tarjeta_frecuente: "9200123412341234" }, true);
    assert.match(r, /no puedo calcular/i);
    assert.ok(!alCliente().some(m => m.includes(process.env.PIX_KEY)));
});

test("PIX con importe válido sigue saliendo igual", async (t) => {
    mundo(t);
    await pix._enviarPIXFinal(CLIENTE, { phone: CLIENTE, tipo_favorito: "usd_clasica", ultimo_monto: 100, tarjeta_frecuente: "9200123412341234" }, true);
    assert.ok(alCliente().some(m => /comprobante/.test(m)));
    assert.ok(!alCliente().some(m => /no puedo calcular/i.test(m)));
});

test("comprobante con importe no calculable: no se crea operación, el comprobante queda para revisión manual", async (t) => {
    const { inserts } = mundo(t);
    const ok = await pix.intentarCompletarOperacion(CLIENTE, "Cliente", {
        phone: CLIENTE, tipo_favorito: "usd_pendiente_tipo", ultimo_monto: 100, tarjeta_frecuente: "9200123412341234",
        comprobante_pendiente: true, comprobante_datos: { recibidoAt: new Date().toISOString() }
    }, true);
    assert.equal(ok, true);
    assert.equal(inserts.length, 0, "ninguna operación con importe inválido");
    assert.ok(alCliente().some(m => /Recibí tu comprobante/.test(m)));
    assert.match(alAdmin()[0], /COMPROBANTE SIN IMPORTE CALCULABLE[\s\S]*modalidad_sin_definir/);
});

test("si el proveedor no acepta el aviso al operador, el bot no dice que avisó y lo reintenta después", async (t) => {
    mundo(t, { tasas: { ...TASAS, usd2: null } });
    operadorAcepta = false;
    const a = await cotizacion.cotizarUSD(CLIENTE, "Cliente", 100, "usd_prepago", "es", true);
    assert.doesNotMatch(a, /avis[eé]|avisado/i);
    assert.match(a, /Yordanys puede atenderte personalmente/);
    operadorAcepta = true;
    const b = await cotizacion.cotizarUSD(CLIENTE, "Cliente", 100, "usd_prepago", "es", true);
    assert.equal(alAdmin().length, 1, "el aviso se reintenta y esta vez se acepta");
    assert.match(b, /ya está avisado/);
});

test("comprobante: solo menciona el aviso si el operador lo recibió", async (t) => {
    mundo(t);
    operadorAcepta = false;
    await pix.intentarCompletarOperacion(CLIENTE, "Cliente", {
        phone: CLIENTE, tipo_favorito: "usd_pendiente_tipo", ultimo_monto: 100, tarjeta_frecuente: "9200123412341234",
        comprobante_pendiente: true, comprobante_datos: { recibidoAt: new Date().toISOString() }
    }, true);
    assert.ok(alCliente().some(m => /Recibí tu comprobante/.test(m) && !/avis/.test(m)));
});

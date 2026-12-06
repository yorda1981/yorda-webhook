"use strict";

const pool              = require("../../db");
const { calcularOperacion, calcularCUPInversoConTasas, causaCalculoInvalido } = require("../services/calculator");
const { guardarCliente }     = require("../services/customer-memory");
const crm                    = require("../services/crm");
const commercialFunnel       = require("../services/commercial-funnel");
const {
    enviarSeguro, fmt, pick, pickL,
    CIERRES_COT, CIERRES_COT_PT, avisarCotizacionNoDisponible
} = require("./shared");

// Sin cálculo válido: se informa, se ofrece atención humana y se registra el
// motivo (ver shared.js). Nunca se cotiza con otra tasa.
async function noDisponible(phone, pushName, tipo, monto, lang, causa = null) {
    return await avisarCotizacionNoDisponible(phone, {
        nombre: pushName, tipo, monto, lang: lang === "pt" ? "pt" : "es",
        causa: causa || await causaCalculoInvalido({ tipo, valor: monto })
    });
}

// ─────────────────────────────────────────
// HELPERS DB
// ─────────────────────────────────────────

async function leerOferta(esVip) {
    try {
        const r = await pool.query("SELECT * FROM ofertas LIMIT 1");
        const row = r.rows[0];
        if (!row) return null;
        // Oferta exclusiva VIP tiene prioridad si está activa y el cliente es VIP (cualquier nivel)
        if (esVip && row.activa_vip && row.texto_vip) return row.texto_vip;
        if (row.activa && (!row.vence_at || new Date(row.vence_at) > new Date())) return row.texto || null;
        return null;
    } catch { return null; }
}

async function nivelVipPhone(phone) {
    try {
        const r = await pool.query("SELECT nivel_vip FROM customers WHERE phone = $1", [phone]);
        return Number(r.rows[0]?.nivel_vip || 0);
    } catch { return 0; }
}

async function leerTasas() {
    try {
        const r = await pool.query("SELECT * FROM rates LIMIT 1");
        return r.rows[0] || null;
    } catch { return null; }
}

// ─────────────────────────────────────────
// COTIZACIÓN BRL → CUP
// ─────────────────────────────────────────

async function cotizarBRL(phone, pushName, valorFinal, lang, { budgetDeclared = false } = {}) {
    const nivelVip = await nivelVipPhone(phone);
    const r = await calcularOperacion({ tipo: "brl_cup", valor: valorFinal, nivelVip });
    if (!r) return await noDisponible(phone, pushName, "brl_cup", valorFinal, lang);

    await guardarCliente({
        phone, nombre: pushName, monto: valorFinal, tipo: "brl_cup",
        estado: "cotizacion_realizada",
        fechaEstado: new Date().toISOString(),
        fechaCotizacion: new Date().toISOString()
    });
    await commercialFunnel.crearCotizacion({ phone, tipo: "brl_cup", monto: valorFinal, salida: r.cup });
    await crm.onCotizacion(phone, lang);

    let tip = "";
    if (!budgetDeclared) {
        if (valorFinal < 100)       tip = "\n\n💡 Con R$100+ la tasa mejora.";
        else if (valorFinal < 500)  tip = "\n\n🔥 Con R$500+ la tasa sube otro escalón.";
        else if (valorFinal < 1000) tip = "\n\n🚀 Con R$1000+ obtienes la mejor tasa.";
    }
    const vipTip = nivelVip > 0 ? `\n\n${"⭐".repeat(nivelVip)} Tasa VIP aplicada.` : "";

    const oferta    = await leerOferta(nivelVip > 0);
    const ofertaMsg = oferta && !budgetDeclared ? `\n\n🔥 *OFERTA:* ${oferta}` : "";
    const res = `💵 R$${valorFinal} = ${fmt(r.cup)} CUP 🇨🇺${tip}${vipTip}${ofertaMsg}\n\n${pickL(CIERRES_COT, CIERRES_COT_PT, lang)}`;
    await enviarSeguro(phone, res);
    return res;
}

// ─────────────────────────────────────────
// COTIZACIÓN USD → CUP
// ─────────────────────────────────────────

async function cotizarUSD(phone, pushName, valorFinal, tipo, lang, esEs) {
    // Tarjeta sin Clásica/Prepago: se pregunta solo eso, nunca se asume una tasa.
    if (tipo === "usd_pendiente_tipo") return await preguntarTipoUSD(phone, pushName, valorFinal, lang, esEs);
    if (tipo === "usd_pendiente_modalidad") return await preguntarModalidadUSD(phone, pushName, valorFinal, lang, esEs);
    const r = await calcularOperacion({ tipo, valor: valorFinal });
    if (!r) return await noDisponible(phone, pushName, tipo, valorFinal, lang);

    await guardarCliente({
        phone, nombre: pushName, monto: valorFinal, tipo,
        estado: "cotizacion_realizada",
        fechaEstado: new Date().toISOString(),
        fechaCotizacion: new Date().toISOString()
    });
    await commercialFunnel.crearCotizacion({ phone, tipo, monto: valorFinal, salida: r.cup ?? r.brl });
    await crm.onCotizacion(phone, lang);

    const nivelVip  = await nivelVipPhone(phone);
    const oferta    = await leerOferta(nivelVip > 0);
    const ofertaMsg = oferta ? `\n\n🔥 *OFERTA:* ${oferta}` : "";
    // usd_efectivo devuelve el total en `brl` (calculator.js); el resto en
    // `cup`. Mismo criterio que pix-flow.js (cup ?? brl). Antes: "R$NaN".
    const totalBRL = r.cup ?? r.brl;
    const res = `💵 ${valorFinal} USD = R$${fmt(totalBRL)} 🇧🇷${ofertaMsg}\n\n${pickL(CIERRES_COT, CIERRES_COT_PT, lang)}`;
    await enviarSeguro(phone, res);
    return res;
}

// Pregunta tipo USD cuando no está especificado
async function preguntarTipoUSD(phone, pushName, valorFinal, lang, esEs) {
    const msgTipo = esEs
        ? `💵 ${valorFinal} USD — ¿es para tarjeta Clásica o Prepago? 😊\n\n1️⃣ Clásica (BPA/Bandec)\n2️⃣ Prepago (Nauta/Internacional)`
        : `💵 ${valorFinal} USD — é para cartão Clássico ou Pré-pago? 😊\n\n1️⃣ Clássico (BPA/Bandec)\n2️⃣ Pré-pago (Nauta/Internacional)`;
    await guardarCliente({
        phone, nombre: pushName, monto: valorFinal, tipo: "usd_pendiente_tipo",
        estado: "cotizacion_realizada",
        fechaEstado: new Date().toISOString(),
        fechaCotizacion: new Date().toISOString()
    });
    await crm.onCotizacion(phone, lang);
    await enviarSeguro(phone, msgTipo);
    return msgTipo;
}

// Primer paso de modalidad USD: efectivo o tarjeta. Se conserva el importe
// para que el cliente no tenga que repetirlo en el mensaje siguiente.
async function preguntarModalidadUSD(phone, pushName, valorFinal, lang, esEs) {
    const msg = esEs
        ? `Claro 😊 ¿Los ${valorFinal} USD los necesitas en efectivo o para una tarjeta?\n\n1️⃣ Efectivo\n2️⃣ Tarjeta`
        : `Claro 😊 Você precisa dos ${valorFinal} USD em dinheiro ou para um cartão?\n\n1️⃣ Dinheiro\n2️⃣ Cartão`;
    await guardarCliente({
        phone, nombre: pushName, monto: valorFinal, tipo: "usd_pendiente_modalidad",
        estado: "cotizacion_realizada", fechaEstado: new Date().toISOString(),
        fechaCotizacion: new Date().toISOString()
    });
    await enviarSeguro(phone, msg);
    return msg;
}

// ─────────────────────────────────────────
// COTIZACIÓN MLC → CUP
// ─────────────────────────────────────────

async function cotizarMLC(phone, pushName, valorFinal, lang) {
    const r = await calcularOperacion({ tipo: "mlc", valor: valorFinal });
    if (!r || r.tasa <= 0) return await noDisponible(phone, pushName, "mlc", valorFinal, lang);
    const nivelVip  = await nivelVipPhone(phone);
    const oferta    = await leerOferta(nivelVip > 0);
    const ofertaMsg = oferta ? `\n\n🔥 *OFERTA:* ${oferta}` : "";
    const res = lang === "pt"
        ? `💳 ${valorFinal} MLC = R$${fmt(r.cup)} 🇧🇷${ofertaMsg}\n\n${pickL(CIERRES_COT, CIERRES_COT_PT, lang)}`
        : `💳 ${valorFinal} MLC = R$${fmt(r.cup)} 🇧🇷${ofertaMsg}\n\n${pickL(CIERRES_COT, CIERRES_COT_PT, lang)}`;
    await guardarCliente({
        phone, nombre: pushName, monto: valorFinal, tipo: "mlc",
        estado: "cotizacion_realizada",
        fechaEstado: new Date().toISOString(),
        fechaCotizacion: new Date().toISOString()
    });
    await commercialFunnel.crearCotizacion({ phone, tipo: "mlc", monto: valorFinal, salida: r.cup });
    await crm.onCotizacion(phone, lang);
    await enviarSeguro(phone, res);
    return res;
}

// Consulta tasa MLC sin monto
async function tasaMLC(phone, lang) {
    const t = await leerTasas();
    const tasaMlc = Number(t?.mlc || 0);
    if (tasaMlc > 0) {
        const msg = lang === "pt"
            ? `💳 MLC hoje: *R$${tasaMlc}* por MLC\n\nQual o valor que quer enviar? 😊`
            : `💳 MLC hoy: *R$${tasaMlc}* por MLC\n\n¿Cuánto quieres enviar? 😊`;
        // Deja la pregunta pendiente (contexto corto, TTL 30 min -- migración
        // 0011, ver reglas-bot.js:monedaPendienteDeContexto) para que un
        // "1000 reales"/"1000" en el siguiente mensaje, sin nombrar ninguna
        // moneda, se siga interpretando como MLC y no como el BRL→CUP por
        // defecto -- este guardarCliente NO cambia ultimo_monto/tipo_favorito
        // ni marca ninguna cotización real (todavía no hay monto).
        await guardarCliente({ phone, ultimaPregunta: "moneda_pendiente", ultimasOpciones: ["mlc"] });
        await enviarSeguro(phone, msg);
        return msg;
    }
    return null;
}

// ─────────────────────────────────────────
// CÁLCULO INVERSO: CUP → Reales
// "para que lleguen 85 mil, cuánto pago?"
// ─────────────────────────────────────────

function detectarCUPInverso(txt) {
    const patrones = [
        /(\d[\d.,]*)\s*(mil|k)\s*(cup|cuc|pesos?\s*cubanos?|pesos?)\b/i,
        /\b(cup|pesos?\s*cubanos?)\s*(\d[\d.,]*)\s*(mil|k)?/i,
        /(\d{4,6})\s*(cup|cuc|pesos?\s*cubanos?)/i,
        /(?:lleguen?|recib[ae]n?|chegar?|chegue)\s+(\d[\d.,]*)\s*(mil|k)?/i,
        /para\s+(\d[\d.,]*)\s*(mil|k)?\s*(?:cup|cuc|pesos?|$)/i,
    ];

    // FIX: "cuantos"/"quantos" (plural) no matcheaba porque el patrón exigía
    // "cuanto" exacto seguido de espacio -- frases como "cuantos reales
    // necesito..." quedaban sin detectar. También faltaban verbos como
    // "hago"/"faço" ("¿con cuánto hago 100 mil cup?"). La MATEMÁTICA de
    // cotizarCUPInverso (tramos) no se toca, solo la detección de la
    // intención.
    const esInverso =
        /(cuantos?|quantos?|cu[aá]ntos?)\s+(es|son|seria|ser[ií]a|cuesta|vale|pago|envio|mando|hago|fa[cç]o|preciso|necesito).{0,40}(cup|cuc|pesos?\s*cubanos?|mil)/i.test(txt) ||
        /(cup|cuc|pesos?\s*cubanos?).{0,40}(reais?|reales?|brl|r\$|en reais?|em reais?)/i.test(txt) ||
        /(que\s+)?(lleguen?|recib[ae]n?|chegar?|chegue).{0,20}(mil|\d{4,6})/i.test(txt) ||
        /(para\s+)?(que\s+)?(lleguen?|recib[ae]n?)/i.test(txt) ||
        /(cuantos?|quantos?)\s+(real|reais|pago|mando|envio|hago|fa[cç]o|preciso|necesito).{0,40}(mil|\d{3,6})/i.test(txt) ||
        /(quanto\s+preciso|quanto\s+envio|quanto\s+mando|cuanto\s+necesito|cuanto\s+pago|cuanto\s+hago|quanto\s+fa[cç]o)/i.test(txt);

    if (!esInverso) return null;

    let montoCUP = null;
    for (const p of patrones) {
        const m = txt.match(p);
        if (m) {
            const numStr = (m[1] || m[2] || "").replace(/[.,]/g, "");
            const esMil  = /mil|k/i.test(m[2] || m[3] || "");
            const num    = Number(numStr);
            if (num > 0) { montoCUP = esMil ? num * 1000 : num; break; }
        }
    }

    if (!montoCUP) {
        const m2 = txt.match(/(\d+)\s*(mil|k)/i);
        if (m2) montoCUP = Number(m2[1]) * 1000;
        else {
            const m3 = txt.match(/\b(\d{4,6})\b/);
            if (m3) montoCUP = Number(m3[1]);
        }
    }

    return montoCUP && montoCUP >= 1000 && montoCUP <= 5000000 ? montoCUP : null;
}

async function cotizarCUPInverso(phone, pushName, montoCUP, lang) {
    const t = await leerTasas();
    if (!t) return await noDisponible(phone, pushName, "brl_cup_inverso", montoCUP, lang, "tasas_no_disponibles");

    // Matemática por tramos en src/services/calculator.js (compartida con el
    // alta manual de transferencias del dashboard).
    const { realesNecesarios, tasaUsada } = calcularCUPInversoConTasas(montoCUP, t);
    // Misma validación que calcularTransferenciaManual: sin tramos válidos o
    // con un resultado no finito/<= 0 no se cotiza (nunca R$NaN/Infinity).
    const tramosOk = ["brl_0", "brl_100", "brl_500", "brl_1000"].every(k => Number(t[k]) > 0);
    if (!tramosOk || !Number.isFinite(realesNecesarios) || realesNecesarios <= 0)
        return await noDisponible(phone, pushName, "brl_cup_inverso", montoCUP, lang, "tasa_invalida_o_importe_invalido");

    const cupFmt = montoCUP >= 1000
        ? (montoCUP / 1000 % 1 === 0 ? `${montoCUP/1000} mil` : `${(montoCUP/1000).toFixed(1)} mil`)
        : montoCUP.toString();

    const msg = lang === "pt"
        ? `Para chegar *${cupFmt} CUP* em Cuba 🇨🇺\n\nVocê precisa enviar *R$${realesNecesarios}*\n_(taxa: ${tasaUsada} CUP por real)_\n\n${pickL(CIERRES_COT, CIERRES_COT_PT, lang)}`
        : `Para que lleguen *${cupFmt} CUP* en Cuba 🇨🇺\n\nNecesitas enviar *R$${realesNecesarios}*\n_(tasa: ${tasaUsada} CUP por real)_\n\n${pickL(CIERRES_COT, CIERRES_COT_PT, lang)}`;

    // Continuidad: si el cliente responde con otro número suelto dentro de
    // los próximos 30 minutos (ver CONTEXTO_CORTO_TTL_MS en reglas-bot.js),
    // ese número sustituye el OBJETIVO EN CUP, no un monto nuevo en reales
    // -- ver el chequeo en openai.js justo antes del bloque de "número
    // suelto = monto BRL".
    await guardarCliente({
        phone, nombre: pushName, monto: realesNecesarios, tipo: "brl_cup",
        estado: "cotizacion_realizada",
        fechaEstado: new Date().toISOString(),
        fechaCotizacion: new Date().toISOString(),
        ultimaPregunta: "cotizacion_inversa_pendiente",
        ultimasOpciones: { cupObjetivo: montoCUP, brlCalculado: realesNecesarios, tasaUsada }
    });
    await commercialFunnel.crearCotizacion({ phone, tipo: "brl_cup_inverso", monto: realesNecesarios, salida: montoCUP });
    await crm.onCotizacion(phone, lang);
    await enviarSeguro(phone, msg);
    return msg;
}

// ─────────────────────────────────────────
// CONSULTA DE TASAS GENERAL
// ─────────────────────────────────────────

async function consultarTasas(phone) {
    const t = await leerTasas();
    if (!t) return await noDisponible(phone, null, "consulta_tasas", null, "es", "tasas_no_disponibles");
    // Dos plantillas equivalentes (mismos números, mismo orden de tramos) --
    // solo varía la redacción, para que preguntar la tasa dos veces seguidas
    // no suene exactamente igual. Los valores nunca cambian, solo el texto.
    const tablaTramos = `Hasta R$99: ${t.brl_0} CUP\nR$100–499: ${t.brl_100} CUP\nR$500–999: ${t.brl_500} CUP\nR$1000+: ${t.brl_1000} CUP`;
    const extra = `💵 USD Clásica/Prepago: R$${t.usd1}${t.mlc ? `\n💳 MLC: R$${t.mlc}` : ""}`;
    const msg = pick([
        `Tasas de hoy 💱\n\n🇧🇷 Reales → CUP\n${tablaTramos}\n\n${extra}\n\n¿Cuánto quieres enviar? 😊`,
        `Así está el cambio hoy 💱\n\n🇧🇷 Reales → CUP\n${tablaTramos}\n\n${extra}\n\n¿Qué monto tienes en mente? 😊`
    ]);
    await enviarSeguro(phone, msg);
    return msg;
}

module.exports = {
    cotizarBRL,
    cotizarUSD,
    preguntarTipoUSD,
    preguntarModalidadUSD,
    cotizarMLC,
    tasaMLC,
    detectarCUPInverso,
    cotizarCUPInverso,
    consultarTasas,
    leerOferta,
    leerTasas
};

"use strict";

// ─────────────────────────────────────────────────────────
// PRUEBAS AUTOMÁTICAS — reglas del bot (src/services/reglas-bot.js)
//
// Cómo correrlas:   node --test test/reglas-bot.test.js
// (o simplemente:   node --test     — corre todos los archivos *.test.js)
//
// No necesitan base de datos, WhatsApp, ni OpenAI reales — prueban
// solo las funciones de DECISIÓN puras. Si algún cambio futuro en
// reglas-bot.js rompe alguno de estos casos, esto lo va a detectar
// antes de subir a producción.
// ─────────────────────────────────────────────────────────

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    esTarjetaDuplicada,
    esConsultaEntrega,
    esBareMontoValido,
    esEnvioNuevoSobreAbandonado,
    puedeCotizarBRL,
    clienteEstaOcupado,
    tieneContextoReemplazable,
    esFraseDeAbandonoExplicito,
    esRespuestaSoloMonto,
    debeCompletarConMontoPendiente,
    comprobanteStagingVigente,
    comprobanteStagingCaducado,
    debeConfirmarCotizacion,
    tieneTarjetaGuardada,
    esRecarga,
    esConsultaTasas,
    esIntencionSinMonto,
    yaAvisoEntregaReciente,
    CONTEXTO_CORTO_TTL_MS,
    contextoCortoVigente,
    contextoUtilizable,
    interpretarSeleccionOpcion,
    interpretarTarjetaPorPalabra,
    esRechazoTarjeta,
    esPausaTemporal,
    esSenalConfusion,
    esCierreNatural,
    esPreguntaExploratoria,
    primerNombreConfiable
} = require("../src/services/reglas-bot");
const { gatilhos, palabrasNegocio } = require("../src/flows/shared");

// ── esTarjetaDuplicada (Bug: "método de pago" repetido) ──

test("tarjeta repetida mientras se espera comprobante -> NO reenvía", () => {
    const cliente = { tarjeta: "9218123456789012", tarjeta_frecuente: "9218123456789012", estado: "aguardando_comprovante", comprobante_pendiente: false };
    assert.equal(esTarjetaDuplicada(cliente, "9218123456789012"), true);
});

test("tarjeta DISTINTA a la guardada (cliente se corrige) -> SÍ procesa", () => {
    const cliente = { tarjeta: "1111222233334444", tarjeta_frecuente: "1111222233334444", estado: "aguardando_comprovante", comprobante_pendiente: false };
    assert.equal(esTarjetaDuplicada(cliente, "9999888877776666"), false);
});

test("misma tarjeta pero SIN estar esperando comprobante -> no es duplicado", () => {
    const cliente = { tarjeta: "9218123456789012", estado: "cotizacion_realizada" };
    assert.equal(esTarjetaDuplicada(cliente, "9218123456789012"), false);
});

test("misma tarjeta pero con comprobante YA recibido en proceso -> no bloquear", () => {
    const cliente = { tarjeta: "9218123456789012", estado: "aguardando_comprovante", comprobante_pendiente: true };
    assert.equal(esTarjetaDuplicada(cliente, "9218123456789012"), false);
});

// ── esEnvioNuevoSobreAbandonado / puedeCotizarBRL (Bug: reaparece el envío anterior) ──

test("cliente con operación abandonada (300) pide un monto NUEVO (500) -> se permite cotizar", () => {
    const cliente = { estado: "aguardando_comprovante", ultimo_monto: 300, comprobante_pendiente: false };
    assert.equal(esEnvioNuevoSobreAbandonado(cliente, true, 500), true);
    assert.equal(puedeCotizarBRL(cliente, true, 500), true);
});

test("cliente con operación abandonada (300) repite el MISMO monto (300) -> sigue como la misma operación", () => {
    const cliente = { estado: "aguardando_comprovante", ultimo_monto: 300, comprobante_pendiente: false };
    assert.equal(esEnvioNuevoSobreAbandonado(cliente, true, 300), false);
    assert.equal(puedeCotizarBRL(cliente, true, 300), false);
});

test("cliente con comprobante pendiente pero SIN operación real -> sí se puede reemplazar (nueva intención)", () => {
    // Mientras comprobante_pendiente sigue en true, NO existe todavía una fila
    // real en `operations` para ese comprobante (agregarOperacion siempre limpia
    // comprobante_pendiente en el mismo paso en que crea la fila -- ver
    // reglas-bot.js). Por eso comprobante_pendiente por sí solo YA NO bloquea.
    const cliente = { estado: "aguardando_comprovante", ultimo_monto: 300, comprobante_pendiente: true };
    assert.equal(esEnvioNuevoSobreAbandonado(cliente, true, 500, false), true);
});

test("cliente con una operación REAL pendiente en la tabla operations -> nunca resetear aunque cambie el monto", () => {
    // hayOperacionReal=true es la única razón para bloquear el reemplazo --
    // lo calcula el caller (openai.js) consultando `operations`.
    const cliente = { estado: "aguardando_comprovante", ultimo_monto: 300, comprobante_pendiente: true };
    assert.equal(esEnvioNuevoSobreAbandonado(cliente, true, 500, true), false);
});

test("cliente libre (sin estado bloqueante) con monto válido -> siempre puede cotizar", () => {
    const cliente = { estado: "cotizacion_realizada", ultimo_monto: 300 };
    assert.equal(puedeCotizarBRL(cliente, true, 500), true);
});

test("monto inválido -> nunca cotiza, esté ocupado o no", () => {
    assert.equal(puedeCotizarBRL({ estado: "cotizacion_realizada" }, false, 500), false);
    assert.equal(puedeCotizarBRL({ estado: "aguardando_comprovante" }, false, 500), false);
});

// ── esConsultaEntrega (explicación de entrega + link calculadora) ──

test("pregunta por entrega en efectivo -> dispara explicación", () => {
    assert.equal(esConsultaEntrega("hacen entrega en efectivo?", false, {}), true);
});

test("pregunta por municipios de entrega -> dispara explicación", () => {
    assert.equal(esConsultaEntrega("en que municipios entregan", false, {}), true);
});

test("pregunta en portugués sobre entrega en dinheiro -> dispara explicación", () => {
    assert.equal(esConsultaEntrega("vocês entregam em dinheiro?", false, {}), true);
});

test("ya viene con monto ('quiero enviar 500 en efectivo') -> NO interrumpe con la explicación, va a cotizar", () => {
    assert.equal(esConsultaEntrega("quiero enviar 500 reales en efectivo", true, {}), false);
});

test("cliente ocupado (esperando comprobante) -> no lo interrumpe con la explicación", () => {
    const cliente = { estado: "aguardando_comprovante" };
    assert.equal(esConsultaEntrega("entrega en efectivo", false, cliente), false);
});

test("mensaje sin relación a entrega/efectivo/municipio -> no dispara", () => {
    assert.equal(esConsultaEntrega("hola como estas", false, {}), false);
});

// ── esBareMontoValido (FIX 4: número solo) ──

test("número solo dentro de rango (10-50000) -> monto válido", () => {
    assert.equal(esBareMontoValido("200"), 200);
});

test("número fuera de rango -> null", () => {
    assert.equal(esBareMontoValido("5"), null);
    assert.equal(esBareMontoValido("999999"), null);
});

test("texto que no es un número aislado -> null", () => {
    assert.equal(esBareMontoValido("200 reales"), null);
    assert.equal(esBareMontoValido("hola"), null);
});

// ── clienteEstaOcupado (helper compartido) ──

test("estados que bloquean: aguardando_comprovante y aguardando_numero_recarga", () => {
    assert.equal(clienteEstaOcupado({ estado: "aguardando_comprovante" }), true);
    assert.equal(clienteEstaOcupado({ estado: "aguardando_numero_recarga" }), true);
    assert.equal(clienteEstaOcupado({ estado: "cotizacion_realizada" }), false);
    assert.equal(clienteEstaOcupado(null), false);
    assert.equal(clienteEstaOcupado(undefined), false);
});

// ── debeCompletarConMontoPendiente (FIX LOOP parte 2) ──

test("cliente con comprobante+tarjeta ya recibidos, responde solo el monto -> completa directo", () => {
    const cliente = { comprobante_pendiente: true, comprobante_datos: { recibidoAt: new Date().toISOString() }, tarjeta_frecuente: "9218123456789012" };
    assert.equal(debeCompletarConMontoPendiente(cliente, true, "300"), true);
    assert.equal(debeCompletarConMontoPendiente(cliente, true, "300 reales"), true);
});

test("mismo caso pero el mensaje NO es solo el monto (trae más texto) -> no completa así", () => {
    const cliente = { comprobante_pendiente: true, comprobante_datos: { recibidoAt: new Date().toISOString() }, tarjeta_frecuente: "9218123456789012" };
    assert.equal(debeCompletarConMontoPendiente(cliente, true, "son 300 reales para mi mama"), false);
});

test("sin comprobante pendiente -> no aplica este atajo", () => {
    const cliente = { comprobante_pendiente: false, tarjeta_frecuente: "9218123456789012" };
    assert.equal(debeCompletarConMontoPendiente(cliente, true, "300"), false);
});

test("sin tarjeta guardada -> no aplica este atajo (falta info)", () => {
    const cliente = { comprobante_pendiente: true };
    assert.equal(debeCompletarConMontoPendiente(cliente, true, "300"), false);
});

// ── debeConfirmarCotizacion / tieneTarjetaGuardada (FIX 5) ──

test("'dale' tras cotizar, sin monto nuevo -> confirma", () => {
    const cliente = { estado: "cotizacion_realizada" };
    assert.equal(debeConfirmarCotizacion(cliente, true, false), true);
});

test("'quiero 200 reales' (trae monto nuevo) -> NO confirma, debe cotizar ese monto", () => {
    const cliente = { estado: "cotizacion_realizada" };
    assert.equal(debeConfirmarCotizacion(cliente, true, true), false);
});

test("confirma pero el cliente NO tiene tarjeta guardada -> hay que pedirla antes", () => {
    assert.equal(tieneTarjetaGuardada({}), false);
    assert.equal(tieneTarjetaGuardada({ tarjeta: "9218123456789012" }), true);
    assert.equal(tieneTarjetaGuardada({ tarjeta_frecuente: "9218123456789012" }), true);
});

// ── esRespuestaSoloMonto ──

test("reconoce distintos formatos de 'solo un monto'", () => {
    assert.equal(esRespuestaSoloMonto("300"), true);
    assert.equal(esRespuestaSoloMonto("R$300"), true);
    assert.equal(esRespuestaSoloMonto("300 reales"), true);
    assert.equal(esRespuestaSoloMonto("300,50"), true);
});

test("no confunde un mensaje con más contexto como 'solo un monto'", () => {
    assert.equal(esRespuestaSoloMonto("son 300 para mi mama"), false);
    assert.equal(esRespuestaSoloMonto("hola"), false);
});

// ── esRecarga (bug viejo: mostraba "0 CUP" en recargas) ──

test("recarga_nacional -> es recarga", () => {
    assert.equal(esRecarga({ tipo_favorito: "recarga_nacional" }), true);
});

test("recarga_internacional -> es recarga", () => {
    assert.equal(esRecarga({ tipo_favorito: "recarga_internacional" }), true);
});

test("brl_cup (remesa normal) -> NO es recarga", () => {
    assert.equal(esRecarga({ tipo_favorito: "brl_cup" }), false);
});

test("sin tipo_favorito / cliente vacío -> NO es recarga, no revienta", () => {
    assert.equal(esRecarga({}), false);
    assert.equal(esRecarga(null), false);
    assert.equal(esRecarga(undefined), false);
});

// ── esConsultaTasas / esIntencionSinMonto (bug: cliente en portugués sin respuesta) ──

function norm(s) { return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }

test("PT: 'Posso passar reais' -> se reconoce como intención de enviar", () => {
    assert.equal(esIntencionSinMonto(norm("Posso passar reais")), true);
});

test("PT: 'Qual o valor do cup' -> se reconoce como consulta de tasas", () => {
    assert.equal(esConsultaTasas(norm("Qual o valor do cup")), true);
});

test("PT: 'Quero enviar dinheiro' -> se reconoce como intención de enviar", () => {
    assert.equal(esIntencionSinMonto(norm("Quero enviar dinheiro")), true);
});

test("PT: 'Quanto está a taxa hoje' -> se reconoce como consulta de tasas", () => {
    assert.equal(esConsultaTasas(norm("Quanto está a taxa hoje")), true);
});

test("ES: las frases originales en español siguen funcionando (no se rompió nada)", () => {
    assert.equal(esIntencionSinMonto(norm("Quiero enviar dinero")), true);
    assert.equal(esConsultaTasas(norm("A cuanto esta hoy")), true);
});

test("mensaje ambiguo sin intención clara ('Ainda não') -> no dispara ninguna de las dos (correcto, no es un pedido)", () => {
    assert.equal(esIntencionSinMonto(norm("Ainda nao")), false);
    assert.equal(esConsultaTasas(norm("Ainda nao")), false);
});

// ── Filtro de gatillo (shared.js) — bug: "Entrega em Santiago?" quedaba sin
// respuesta porque nunca llegaba a esConsultaEntrega. Había un filtro ANTERIOR
// (gatilhos/palabrasNegocio) que decide si el bot responde algo o se queda
// callado, y a ese filtro le faltaban las palabras de entrega/domicilio/municipio.

function normGate(s) { return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }
function pasaFiltroGatillo(txt) {
    return gatilhos.some(g => txt.includes(normGate(g))) || palabrasNegocio.some(p => txt.includes(p));
}

test("'Entrega em Santiago?' pasa el filtro de gatillo (antes se quedaba sin respuesta)", () => {
    assert.equal(pasaFiltroGatillo(normGate("Entrega em Santiago?")), true);
});

test("'hacen entrega a domicilio?' pasa el filtro de gatillo", () => {
    assert.equal(pasaFiltroGatillo(normGate("hacen entrega a domicilio?")), true);
});

test("'en que municipio entregan?' pasa el filtro de gatillo", () => {
    assert.equal(pasaFiltroGatillo(normGate("en que municipio entregan?")), true);
});

test("'Dólar em efectivo?' ya pasaba el filtro antes (por la palabra 'dolar'), sigue pasando", () => {
    assert.equal(pasaFiltroGatillo(normGate("Dólar em efectivo?")), true);
});

test("mensaje totalmente ajeno al negocio sigue sin pasar el filtro (el filtro no se volvió demasiado permisivo)", () => {
    assert.equal(pasaFiltroGatillo(normGate("buen dia, lindo el clima")), false);
});

// ── yaAvisoEntregaReciente (evita repetir la explicación completa seguido) ──

function haceMinutos(m) { return new Date(Date.now() - m * 60000).toISOString(); }

test("cliente nuevo, sin aviso previo -> no se considera reciente (manda explicación completa)", () => {
    assert.equal(yaAvisoEntregaReciente({}), false);
    assert.equal(yaAvisoEntregaReciente(null), false);
});

test("avisado hace 1 minuto -> se considera reciente (manda versión corta)", () => {
    assert.equal(yaAvisoEntregaReciente({ ultimo_aviso_entrega: haceMinutos(1) }), true);
});

test("avisado hace 5 minutos (fuera de la ventana de 3 min) -> ya no es reciente", () => {
    assert.equal(yaAvisoEntregaReciente({ ultimo_aviso_entrega: haceMinutos(5) }), false);
});

test("avisado hace 1 hora -> definitivamente no es reciente", () => {
    assert.equal(yaAvisoEntregaReciente({ ultimo_aviso_entrega: haceMinutos(60) }), false);
});

// ── contextoCortoVigente / TTL de 30 minutos (migración 0011) ──

test("contextoCortoVigente: sin contexto_actualizado_at -> false", () => {
    assert.equal(contextoCortoVigente({}), false);
    assert.equal(contextoCortoVigente(null), false);
});

test("contextoCortoVigente: actualizado hace 1 minuto -> vigente", () => {
    assert.equal(contextoCortoVigente({ contexto_actualizado_at: haceMinutos(1) }), true);
});

test("contextoCortoVigente: actualizado hace 29 minutos -> todavía vigente (dentro de los 30 min)", () => {
    assert.equal(contextoCortoVigente({ contexto_actualizado_at: haceMinutos(29) }), true);
});

test("contextoCortoVigente: actualizado hace 31 minutos -> vencido (fuera de los 30 min)", () => {
    assert.equal(contextoCortoVigente({ contexto_actualizado_at: haceMinutos(31) }), false);
});

test("CONTEXTO_CORTO_TTL_MS es exactamente 30 minutos (valor aprobado)", () => {
    assert.equal(CONTEXTO_CORTO_TTL_MS, 30 * 60 * 1000);
});

// ── interpretarSeleccionOpcion (respuestas cortas por contexto: "la primera"/"esa"/"la otra") ──

test("interpretarSeleccionOpcion: contexto vencido -> null (no se usa, aunque la pregunta coincida)", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", ultimas_opciones: ["1111", "2222"], contexto_actualizado_at: haceMinutos(31) };
    assert.equal(interpretarSeleccionOpcion("la primera", cliente), null);
});

test("interpretarSeleccionOpcion: pregunta pendiente distinta -> null (nunca se mezcla con otro contexto)", () => {
    const cliente = { ultima_pregunta: "tarjeta_pendiente", ultimas_opciones: ["1111", "2222"], contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarSeleccionOpcion("la primera", cliente), null);
});

test("interpretarSeleccionOpcion: 'la primera'/'la segunda' -> devuelve la opción exacta", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", ultimas_opciones: ["1111222233334444", "5555666677778888"], contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarSeleccionOpcion("la primera", cliente), "1111222233334444");
    assert.equal(interpretarSeleccionOpcion("la segunda", cliente), "5555666677778888");
});

test("interpretarSeleccionOpcion: 'la otra' con exactamente 2 opciones -> inequívoco (la segunda)", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", ultimas_opciones: ["1111", "2222"], contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarSeleccionOpcion("la otra", cliente), "2222");
});

test("interpretarSeleccionOpcion: 'la otra' con 3+ opciones -> AMBIGUO (nunca adivina)", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", ultimas_opciones: ["1111", "2222", "3333"], contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarSeleccionOpcion("la otra", cliente), "AMBIGUO");
});

test("interpretarSeleccionOpcion: 'esa' con UNA sola opción -> inequívoco", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", ultimas_opciones: ["1111"], contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarSeleccionOpcion("esa", cliente), "1111");
});

test("interpretarSeleccionOpcion: 'esa' con varias opciones -> AMBIGUO", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", ultimas_opciones: ["1111", "2222"], contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarSeleccionOpcion("esa", cliente), "AMBIGUO");
});

test("interpretarSeleccionOpcion: texto que no es ninguna de las formas reconocidas -> null", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", ultimas_opciones: ["1111", "2222"], contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarSeleccionOpcion("no se cual", cliente), null);
});

// ── interpretarTarjetaPorPalabra ("tarjeta" suelta reutiliza la frecuente) ──

test("interpretarTarjetaPorPalabra: 'tarjeta' con contexto vigente y frecuente guardada -> la reutiliza", () => {
    const cliente = { ultima_pregunta: "tarjeta_pendiente", tarjeta_frecuente: "9218123456789012", contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarTarjetaPorPalabra("tarjeta", cliente), "9218123456789012");
});

test("interpretarTarjetaPorPalabra: sin tarjeta_frecuente guardada -> null (nunca adivina)", () => {
    const cliente = { ultima_pregunta: "tarjeta_pendiente", contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarTarjetaPorPalabra("tarjeta", cliente), null);
});

test("interpretarTarjetaPorPalabra: contexto vencido -> null aunque haya frecuente guardada", () => {
    const cliente = { ultima_pregunta: "tarjeta_pendiente", tarjeta_frecuente: "9218123456789012", contexto_actualizado_at: haceMinutos(31) };
    assert.equal(interpretarTarjetaPorPalabra("tarjeta", cliente), null);
});

test("interpretarTarjetaPorPalabra: pregunta pendiente distinta -> null", () => {
    const cliente = { ultima_pregunta: "seleccion_tarjeta", tarjeta_frecuente: "9218123456789012", contexto_actualizado_at: haceMinutos(1) };
    assert.equal(interpretarTarjetaPorPalabra("tarjeta", cliente), null);
});

// ── tieneContextoReemplazable / NUEVA INTENCIÓN EXPLÍCITA > CONTEXTO VIEJO ──

test("tieneContextoReemplazable: cubre los 4 estados reemplazables", () => {
    for (const estado of ["cotizacion_realizada", "aguardando_comprovante", "seleccionando_recarga", "aguardando_numero_recarga"]) {
        assert.equal(tieneContextoReemplazable({ estado }), true, `estado "${estado}" debería ser reemplazable`);
    }
});

test("tieneContextoReemplazable: un hecho financiero real (sin estado, operación ya cerrada) -> false", () => {
    assert.equal(tieneContextoReemplazable({ estado: null }), false);
    assert.equal(tieneContextoReemplazable({}), false);
});

test("esEnvioNuevoSobreAbandonado ahora cubre cotizacion_realizada y seleccionando_recarga (antes solo 2 estados)", () => {
    assert.equal(esEnvioNuevoSobreAbandonado({ estado: "cotizacion_realizada", ultimo_monto: 300 }, true, 800), true);
    assert.equal(esEnvioNuevoSobreAbandonado({ estado: "seleccionando_recarga", ultimo_monto: 300 }, true, 800), true);
});

// ── esFraseDeAbandonoExplicito ("olvida eso"/"cancela eso"/"otra operación") ──

test("esFraseDeAbandonoExplicito: reconoce las frases de abandono explícito", () => {
    for (const frase of ["olvida eso", "cancela eso", "no era eso", "quiero hacer otra operacion", "mejor cancela"]) {
        assert.equal(esFraseDeAbandonoExplicito(frase), true, `"${frase}" debería reconocerse como abandono`);
    }
});

test("esFraseDeAbandonoExplicito: un mensaje normal de negocio no dispara falsos positivos", () => {
    assert.equal(esFraseDeAbandonoExplicito("quiero enviar 800 reales"), false);
    assert.equal(esFraseDeAbandonoExplicito("cuanto es la tasa hoy"), false);
});

// ── SEGUNDO SALTO DE NATURALIDAD ──────────────────────────

// esRechazoTarjeta

test("esRechazoTarjeta: reconoce el rechazo explícito de la tarjeta sugerida", () => {
    for (const frase of ["esa tarjeta no", "otra tarjeta", "cambia la tarjeta", "no es esa tarjeta", "no era esa tarjeta"]) {
        assert.equal(esRechazoTarjeta(frase), true, `"${frase}" debería reconocerse como rechazo de tarjeta`);
    }
});

test("esRechazoTarjeta: no dispara con mensajes normales de negocio", () => {
    assert.equal(esRechazoTarjeta("quiero enviar 800 reales"), false);
    assert.equal(esRechazoTarjeta("mandame la tarjeta"), false);
});

// esPausaTemporal (abandono temporal, sin tocar nada)

test("esPausaTemporal: reconoce pausas temporales", () => {
    for (const frase of ["espera", "todavia no", "dejalo para mañana", "no tengo dinero ahora", "despues te mando el comprobante", "mas tarde"]) {
        assert.equal(esPausaTemporal(frase), true, `"${frase}" debería reconocerse como pausa temporal`);
    }
});

test("esPausaTemporal: no confunde 'esperaba' (otra palabra) con 'espera'", () => {
    assert.equal(esPausaTemporal("esperaba otra cosa"), false);
});

test("esPausaTemporal: un monto nuevo explícito no es una pausa", () => {
    assert.equal(esPausaTemporal("quiero enviar 800 reales"), false);
});

// esSenalConfusion

test("esSenalConfusion: reconoce señales de confusión", () => {
    for (const frase of ["no entendi", "no entiendo", "no fue eso", "eso no fue lo que pregunte"]) {
        assert.equal(esSenalConfusion(frase), true, `"${frase}" debería reconocerse como confusión`);
    }
});

test("esSenalConfusion: un mensaje normal no dispara falsos positivos", () => {
    assert.equal(esSenalConfusion("quiero enviar 800 reales"), false);
});

// esCierreNatural

test("esCierreNatural: reconoce cierres cortos", () => {
    for (const frase of ["gracias", "listo", "perfecto", "entendido", "despues te aviso"]) {
        assert.equal(esCierreNatural(frase), true, `"${frase}" debería reconocerse como cierre natural`);
    }
});

test("esCierreNatural: un monto nuevo no se confunde con un cierre", () => {
    assert.equal(esCierreNatural("perfecto, quiero enviar 800 reales"), false);
});

// esPreguntaExploratoria

test("esPreguntaExploratoria: reconoce preguntas de cliente explorando", () => {
    for (const frase of ["como funciona", "que opciones tienen", "cuanto seria", "como es el proceso"]) {
        assert.equal(esPreguntaExploratoria(frase), true, `"${frase}" debería reconocerse como exploratoria`);
    }
});

test("esPreguntaExploratoria: un cliente decidido con monto no es exploratorio", () => {
    assert.equal(esPreguntaExploratoria("quiero enviar 500 reales"), false);
});

// contextoUtilizable (TTL + recuperación tras intervención humana)

function haceMinutosISO(m) { return new Date(Date.now() - m * 60000).toISOString(); }

test("contextoUtilizable: sin pausa_hasta -> se comporta igual que contextoCortoVigente", () => {
    const cliente = { contexto_actualizado_at: haceMinutosISO(1) };
    assert.equal(contextoUtilizable(cliente), true);
});

test("contextoUtilizable: contexto vencido por TTL -> false aunque no haya pausa_hasta", () => {
    const cliente = { contexto_actualizado_at: haceMinutosISO(31) };
    assert.equal(contextoUtilizable(cliente), false);
});

test("contextoUtilizable: contexto anterior a la última pausa humana -> false (potencialmente obsoleto)", () => {
    const cliente = {
        contexto_actualizado_at: haceMinutosISO(20), // vigente por TTL (< 30 min)
        pausa_hasta: haceMinutosISO(5)                // pero el operador intervino DESPUÉS de esa pregunta
    };
    assert.equal(contextoUtilizable(cliente), false, "el operador pudo haber resuelto la pregunta -- no se reutiliza a ciegas");
});

test("contextoUtilizable: contexto posterior a la pausa humana -> true (es una pregunta nueva del bot, después de que terminó la pausa)", () => {
    const cliente = {
        contexto_actualizado_at: haceMinutosISO(2), // la pregunta se hizo DESPUÉS de que terminó la pausa
        pausa_hasta: haceMinutosISO(10)
    };
    assert.equal(contextoUtilizable(cliente), true);
});

// ─────────────────────────────────────────────────────────
// primerNombreConfiable — filtro central de nombre confiable
//
// BUG REAL (producción): un customer tenía guardado un email
// ("livanperezma@gmail.com") en customers.nombre -- el filtro anterior
// solo descartaba vacío y "Cliente" exacto, así que ese email se colaba
// tal cual en saludos y en mensajes de recuperación.
// ─────────────────────────────────────────────────────────

test("primerNombreConfiable: rechaza un email", () => {
    assert.equal(primerNombreConfiable("livanperezma@gmail.com"), null);
});

test("primerNombreConfiable: rechaza un email con mayúsculas", () => {
    assert.equal(primerNombreConfiable("USUARIO@GMAIL.COM"), null);
});

test("primerNombreConfiable: rechaza un teléfono (solo dígitos)", () => {
    assert.equal(primerNombreConfiable("5351234567"), null);
});

test("primerNombreConfiable: rechaza un teléfono con '+' (código de país)", () => {
    assert.equal(primerNombreConfiable("+5351234567"), null);
});

test("primerNombreConfiable: rechaza una URL", () => {
    assert.equal(primerNombreConfiable("https://ejemplo.com"), null);
    assert.equal(primerNombreConfiable("http://ejemplo.com/foo"), null);
});

test("primerNombreConfiable: rechaza el placeholder 'Cliente'", () => {
    assert.equal(primerNombreConfiable("Cliente"), null);
    assert.equal(primerNombreConfiable("cliente"), null);
});

test("primerNombreConfiable: rechaza 'Fulano'/'Fulana'", () => {
    assert.equal(primerNombreConfiable("Fulano"), null);
    assert.equal(primerNombreConfiable("Fulana"), null);
});

test("primerNombreConfiable: rechaza 'unknown'/'desconocido'/'N/A'", () => {
    assert.equal(primerNombreConfiable("unknown"), null);
    assert.equal(primerNombreConfiable("desconocido"), null);
    assert.equal(primerNombreConfiable("N/A"), null);
    assert.equal(primerNombreConfiable("n/a"), null);
});

test("primerNombreConfiable: rechaza 'null'/'undefined' como texto literal", () => {
    assert.equal(primerNombreConfiable("null"), null);
    assert.equal(primerNombreConfiable("undefined"), null);
});

test("primerNombreConfiable: rechaza vacío/solo espacios", () => {
    assert.equal(primerNombreConfiable(""), null);
    assert.equal(primerNombreConfiable("   "), null);
    assert.equal(primerNombreConfiable(null), null);
    assert.equal(primerNombreConfiable(undefined), null);
});

test("primerNombreConfiable: 'José' -> 'José'", () => {
    assert.equal(primerNombreConfiable("José"), "José");
});

test("primerNombreConfiable: 'María' -> 'María'", () => {
    assert.equal(primerNombreConfiable("María"), "María");
});

test("primerNombreConfiable: nombres compuestos -- devuelve el primer componente (comportamiento actual, sin regresión)", () => {
    assert.equal(primerNombreConfiable("Ana María"), "Ana");
    assert.equal(primerNombreConfiable("José Luis"), "José");
    assert.equal(primerNombreConfiable("María del Carmen"), "María");
    assert.equal(primerNombreConfiable("De la Caridad"), "De");
});

test("primerNombreConfiable: acepta apóstrofos y guiones en nombres reales (O'Connor, D'Angelo, Jean-Pierre)", () => {
    assert.equal(primerNombreConfiable("O'Connor"), "O'Connor");
    assert.equal(primerNombreConfiable("D'Angelo"), "D'Angelo");
    assert.equal(primerNombreConfiable("Jean-Pierre"), "Jean-Pierre");
});

test("primerNombreConfiable: sigue aceptando nombres cubanos/latinos comunes", () => {
    for (const n of ["Yudelquis", "Dayron", "Yordanys", "Yusleidy", "Lourdes"]) {
        assert.equal(primerNombreConfiable(n), n);
    }
});

// Hallazgo real al auditar producción con el nuevo filtro: varios pushName
// reales de WhatsApp llevan emoji decorativo pegado al nombre ("Ania🍃",
// "👨Miguel") -- rechazarlos enteros habría sido la validación "demasiado
// agresiva" que se pidió evitar. Se recorta SOLO el borde, nunca el medio.
test("primerNombreConfiable: recorta emoji/bandera decorativos en el borde, sin rechazar el nombre real", () => {
    assert.equal(primerNombreConfiable("Ania🍃"), "Ania");
    assert.equal(primerNombreConfiable("👨Miguel"), "Miguel");
    assert.equal(primerNombreConfiable("👨 Miguel Ángel"), "Miguel");
    assert.equal(primerNombreConfiable("🙉Yaneisy"), "Yaneisy");
    assert.equal(primerNombreConfiable("Yordanys 🇨🇺"), "Yordanys");
});

test("primerNombreConfiable: recortar emoji NUNCA cuela un ID técnico o un teléfono con guion", () => {
    assert.equal(primerNombreConfiable("USR-00234"), null);
    assert.equal(primerNombreConfiable("53-1234567"), null);
});

// ── Vigencia del comprobante en staging (regularización 2026-12) ──

test("comprobanteStagingVigente: solo dentro de 2 h desde recibidoAt", () => {
    const ahora = Date.parse("2026-12-01T15:00:00Z");
    const con = (iso) => ({ comprobante_pendiente: true, comprobante_datos: { recibidoAt: iso } });
    assert.equal(comprobanteStagingVigente(con("2026-12-01T14:00:00Z"), ahora), true);
    assert.equal(comprobanteStagingVigente(con("2026-12-01T12:59:00Z"), ahora), false);
    assert.equal(comprobanteStagingCaducado(con("2026-12-01T12:59:00Z"), ahora), true);
    assert.equal(comprobanteStagingCaducado(con("2026-12-01T17:00:00Z"), ahora), true, "fecha futura no es confiable");
});

test("comprobanteStagingCaducado: staging sin recibidoAt (anterior a la regla) se considera caducado", () => {
    assert.equal(comprobanteStagingCaducado({ comprobante_pendiente: true, comprobante_datos: { fecha: "03/11/2026" } }), true);
    assert.equal(comprobanteStagingCaducado({ comprobante_pendiente: true, comprobante_datos: null }), true);
    assert.equal(comprobanteStagingCaducado({ comprobante_pendiente: null }), false, "sin comprobante no hay nada caducado");
});

test("debeCompletarConMontoPendiente: un comprobante caducado nunca se completa con un monto suelto", () => {
    const cliente = { comprobante_pendiente: true, comprobante_datos: { fecha: "03/11/2026" }, tarjeta_frecuente: "9218123456789012" };
    assert.equal(debeCompletarConMontoPendiente(cliente, true, "300"), false);
});

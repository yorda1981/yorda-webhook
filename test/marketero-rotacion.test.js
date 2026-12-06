"use strict";

// Rotación del marketero: una categoría rechazada en el ciclo anterior no
// bloquea los días siguientes; la validación de afirmaciones no cambia; si
// no se programa la publicación diaria se avisa al administrador.
const test = require("node:test");
const assert = require("node:assert/strict");
const marketer = require("../src/services/director/automatic-marketer");
const director = require("../src/services/director/content-director");

function dbConHistorial(filas) {
    return { query: async (sql, params) => /FROM director_runs/.test(sql)
        ? { rows: filas, params } : { rows: [] } };
}

test("categorías cuyo último resultado fue RECHAZADO se saltan; si todas lo fueron se usan todas", () => {
    assert.deepEqual(marketer.categoriasElegibles(["captacion", "confianza", "como-utilizar-yorda"], new Set(["confianza"])), ["captacion", "como-utilizar-yorda"]);
    assert.deepEqual(marketer.categoriasElegibles(["confianza"], new Set(["confianza"])), ["confianza"]);
});

test("el historial toma el último resultado por categoría: una categoría que volvió a programarse deja de estar excluida", async () => {
    const rechazadas = await marketer.categoriasRechazadasRecientes(dbConHistorial([
        { categoria: "confianza", status: "RECHAZADO" }, { categoria: "preguntas-frecuentes", status: "PROGRAMADO" }
    ]), "2026-12-06");
    assert.deepEqual([...rechazadas], ["confianza"]);
});

test("si el historial no se puede leer, no bloquea la rotación", async () => {
    const r = await marketer.categoriasRechazadasRecientes({ query: async () => { throw new Error("db"); } }, "2026-12-06");
    assert.equal(r.size, 0);
});

const VALID = { gancho: "¿Quieres comparar con calma antes de enviar?",
    puente: "A veces, tener claro lo que necesitas convierte una decisión grande en un paso más sencillo.",
    afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización y revisa qué podría recibir tu familia antes de decidir." }],
    llamadaAccion: "Cuéntanos cuánto estás pensando enviar", aporte: "Ayuda a conocer el resultado antes de decidir si continúa." };

function harness(historial, categories) {
    const now = new Date("2026-12-06T14:00:00Z");
    let draft = null;
    const pedidas = [];
    const run = async sql => {
        const q = String(sql).replace(/\s+/g, " ").trim();
        if (/FROM director_runs/.test(q)) return { rows: historial };
        if (q.startsWith("SELECT EXISTS")) return { rows: [{ exists: false }] };
        if (/SELECT marketer_enabled,marketer_categories/.test(q)) return { rows: [{ marketer_enabled: true, marketer_categories: categories }] };
        return { rows: [] };
    };
    const db = { query: run, connect: async () => ({ query: run, release() {} }) };
    const deps = {
        destinations: { getDefaultDestination: async () => ({ destinationId: 2, type: "WHATSAPP_GROUP", active: true, validatedAt: now }) },
        funnel: { obtenerResumen: async () => ({ sin_avance_observable_24h: 0 }) },
        llm: { completeJson: async req => { pedidas.push(req.contextMetrics?.marketerCategory); return { data: VALID }; } },
        library: {
            createDirectorDraft: async input => { draft = input; return { id: 5 }; },
            getContentAsset: async () => ({ id: 5, estado: "BORRADOR", cuerpo: draft.cuerpo, grupo: draft.grupo,
                categoria: draft.categoria, origenSistema: draft.origenSistema, revisionId: 1, fuentes: draft.fuentes }),
            resolveDraft: async () => ({ changed: true })
        },
        scheduler: { schedulePublication: async () => ({ schedule: { scheduleId: 3 } }) }
    };
    return { args: { db, now, marketerConfig: { enabled: true, categories, time: "18:00" } }, deps, pedidas };
}

test("tras un rechazo de captación, el día siguiente elige otra categoría disponible y programa", async () => {
    const h = harness([{ categoria: "captacion", status: "RECHAZADO" }], ["captacion", "como-utilizar-yorda"]);
    const r = await marketer.runDaily(h.args, h.deps);
    assert.notEqual(r.category, "captacion");
    assert.ok(h.pedidas.every(c => c !== "captacion"));
});

test("la validación no se relaja: una campaña con promesa no autorizada sigue rechazada", async () => {
    const h = harness([], ["captacion"]);
    h.deps.llm.completeJson = async () => ({ data: { ...VALID, afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización con 10 % de descuento garantizado para tu familia." }] } });
    const r = await marketer.runDaily(h.args, h.deps);
    assert.equal(r.status, "RECHAZADO");
});

test("publicación no programada: aviso al administrador solo si corresponde, y true solo si el proveedor lo aceptó", async () => {
    const enviados = [];
    const deps = acepta => ({ adminPhone: "5500000000999", sendAdmin: async (p, m) => { enviados.push(m); return acepta; } });
    assert.equal(await director.avisarPublicacionNoProgramada({ status: "RECHAZADO", category: "confianza", code: "MARKETER_CLAIM_VALIDATION", reason: "x" }, { time: "18:00:00" }, deps(true)), true);
    assert.match(enviados[0], /PUBLICACIÓN DIARIA NO PROGRAMADA[\s\S]*18:00[\s\S]*confianza/);
    assert.equal(await director.avisarPublicacionNoProgramada({ status: "RECHAZADO", reason: "x" }, {}, deps(false)), false);
    enviados.length = 0;
    assert.equal(await director.avisarPublicacionNoProgramada({ status: "PROGRAMADO" }, {}, deps(true)), null);
    assert.equal(await director.avisarPublicacionNoProgramada({ status: "DESACTIVADO" }, {}, deps(true)), null);
    assert.equal(await director.avisarPublicacionNoProgramada({ status: "SIN_PUBLICACION", reason: "Ya existe una publicación comercial programada o publicada hoy." }, {}, deps(true)), null);
    assert.equal(enviados.length, 0);
});

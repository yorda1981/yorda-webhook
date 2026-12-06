"use strict";

// Director: el análisis automático no se repite por reinicios ni tras un
// SIN_DECISION si la situación comercial no cambió, pero sí corre ante una
// oportunidad nueva. El disparo manual del panel, el marketero y el CRM no
// cambian.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const bd = require("../src/services/director/best-decision");

const AHORA = new Date("2026-12-06T12:00:00Z").getTime();
const hace = h => new Date(AHORA - h * 3600e3).toISOString();
const BASE = {
    conversaciones24h: 12, cotizaciones24h: 5, remesas24h: 3, altasGrupo24h: 1, operaciones24h: 4,
    cotizacionesSinCierre48h: 2, abandonos7d: 3, clientesConRemesa30d: 140, operacionesPendientes48h: 1,
    secondTransferCandidates: 8, referralSummary: { vinculados: 0 },
    funnel: { primerasRemesas30d: 6, cotizacionesAbiertas30d: 2, clientesFrecuentesSinOperacionActiva: 40 }
};
const huella = (s = BASE, d = null) => bd.huellaComercial(s, d);

test("los contadores de 24 h no son un cambio comercial", () => {
    assert.equal(huella({ ...BASE, conversaciones24h: 30, cotizaciones24h: 1, remesas24h: 9, altasGrupo24h: 4, operaciones24h: 0 }), huella());
});

test("una oportunidad nueva sí cambia la huella (recuperación, segunda remesa, referidos, conversión)", () => {
    for (const cambio of [
        { abandonos7d: 4 }, { cotizacionesSinCierre48h: 5 }, { secondTransferCandidates: 12 },
        { referralSummary: { vinculados: 1 } }, { funnel: { ...BASE.funnel, cotizacionesAbiertas30d: 6 } },
        { funnel: { ...BASE.funnel, primerasRemesas30d: 9 } }
    ]) assert.notEqual(huella({ ...BASE, ...cambio }), huella(), JSON.stringify(cambio));
});

test("un solo candidato nuevo basta, aunque la lista sea grande o pequeña", () => {
    for (const cambio of [
        { secondTransferCandidates: 9 }, { abandonos7d: 4 }, { operacionesPendientes48h: 2 },
        { funnel: { ...BASE.funnel, clientesFrecuentesSinOperacionActiva: 41 } },
        { funnel: { ...BASE.funnel, cotizacionesAbiertas30d: 3 } }
    ]) assert.notEqual(huella({ ...BASE, ...cambio }), huella(), JSON.stringify(cambio));
});

test("solo la base de clientes con remesa (contexto, no candidatos) tolera variaciones pequeñas", () => {
    assert.equal(huella({ ...BASE, clientesConRemesa30d: 143 }), huella());
    assert.notEqual(huella({ ...BASE, clientesConRemesa30d: 200 }), huella());
});

test("un cambio en la decisión vigente cambia la huella", () => {
    assert.notEqual(huella(BASE, { id: 2, estado: "VIGENTE" }), huella());
});

test("reglas de omisión", () => {
    const h = huella();
    assert.equal(bd.motivoOmitirAnalisis(null, h, AHORA), null, "primer análisis");
    assert.equal(bd.motivoOmitirAnalisis({ creado_at: hace(1), accion: "CREAR", huella: h }, h, AHORA), "ANALISIS_RECIENTE", "reinicio < 6 h");
    assert.equal(bd.motivoOmitirAnalisis({ creado_at: hace(5.9), accion: "MANTENER", huella: h }, h, AHORA), null, "el tick de 6 h no se omite por su propio desfase");
    assert.equal(bd.motivoOmitirAnalisis({ creado_at: hace(10), accion: "SIN_DECISION", huella: h }, h, AHORA), "SIN_DECISION_SIN_CAMBIO_COMERCIAL");
    assert.equal(bd.motivoOmitirAnalisis({ creado_at: hace(10), accion: "SIN_DECISION", huella: h }, huella({ ...BASE, abandonos7d: 7 }), AHORA), null, "oportunidad nueva");
    assert.equal(bd.motivoOmitirAnalisis({ creado_at: hace(25), accion: "SIN_DECISION", huella: h }, h, AHORA), null, "revisión a las 24 h");
    assert.equal(bd.motivoOmitirAnalisis({ creado_at: hace(10), accion: "MANTENER", huella: h }, h, AHORA), null, "con decisión: revisión periódica");
    assert.equal(bd.motivoOmitirAnalisis({ creado_at: hace(10), accion: "SIN_DECISION", huella: null }, h, AHORA), null, "sin huella registrada: no se omite");
});

function dbCon(ultimo) {
    return { query: async sql => /FROM director_ai_usage/.test(sql) ? { rows: ultimo ? [ultimo] : [] } : { rows: [] } };
}
const llmEspia = () => { const s = { llamadas: 0, contextMetrics: null };
    s.completeJson = async ({ contextMetrics }) => { s.llamadas++; s.contextMetrics = contextMetrics; return { data: { accion: "SIN_DECISION", alternativas: [] } }; };
    return s; };

test("automático tras SIN_DECISION sin cambios: no llama a la IA y registra el motivo", async () => {
    const llm = llmEspia();
    // Huella real del snapshot vacío que devuelve dbCon:
    const snap = await bd.collectCommercialSnapshot(dbCon(null));
    const r = await bd.evaluateBestDecision({ pool: dbCon({ creado_at: hace(10), accion: "SIN_DECISION", huella: bd.huellaComercial(snap) }),
        llm, automatico: true, now: () => new Date(AHORA) });
    assert.equal(r.reason, "SIN_DECISION_SIN_CAMBIO_COMERCIAL");
    assert.equal(llm.llamadas, 0);
});

test("automático con oportunidad nueva: analiza y guarda la huella en el registro de uso", async () => {
    const llm = llmEspia();
    await bd.evaluateBestDecision({ pool: dbCon({ creado_at: hace(10), accion: "SIN_DECISION", huella: "{\"otra\":1}" }),
        llm, automatico: true, now: () => new Date(AHORA) });
    assert.equal(llm.llamadas, 1);
    assert.ok(llm.contextMetrics.huellaComercial);
});

test("el análisis manual del panel nunca se omite", async () => {
    const llm = llmEspia();
    await bd.evaluateBestDecision({ pool: dbCon({ creado_at: hace(0.5), accion: "SIN_DECISION", huella: "x" }), llm });
    assert.equal(llm.llamadas, 1);
});

test("el disparo periódico marca automatico; no afecta al marketero ni al CRM", async (t) => {
    const env = require("../src/config/env");
    t.mock.property ? t.mock.property(env, "DIRECTOR_ENABLED", true) : (env.DIRECTOR_ENABLED = true);
    let recibido = null;
    const h = bd.startBestDecision({ initialDelayMs: 1e9, intervalMs: 1e9, refresh: async deps => { recibido = deps; return {}; } });
    await h.tick(); h.stop();
    assert.equal(recibido.automatico, true);
    const raiz = path.join(__dirname, "..", "src", "services");
    for (const f of ["director/automatic-marketer.js", "crm.js"])
        assert.doesNotMatch(fs.readFileSync(path.join(raiz, f), "utf8"), /motivoOmitirAnalisis|huellaComercial/, f);
});

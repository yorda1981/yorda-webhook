"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const marketer = require("../src/services/director/automatic-marketer");

test("hook comercial solo admite preguntas neutras y sin afirmaciones promocionales", () => {
    assert.equal(marketer.assertSafeHook("¿Quieres saber cómo funciona una cotización?"), "¿Quieres saber cómo funciona una cotización?");
    assert.throws(() => marketer.assertSafeHook("¿Sabías que YORDA es la mejor opción?"), /pregunta neutral/);
    assert.throws(() => marketer.assertSafeHook("¿Quieres una tasa especial hoy?"), /promoción/);
    assert.equal(marketer.tokenSimilarity("Solicita una cotización para Cuba", "Solicita una cotización para Cuba"), 1);
    assert.ok(marketer.tokenSimilarity("Solicita una cotización para Cuba", "Pide una cotización para enviar a Cuba") > 0.2);
});

test("programa de referidos solo se ofrece con configuración y presupuesto vigentes", async () => {
    const now = new Date("2026-10-23T12:00:00Z");
    const acquisition = {
        getProgramConfig: async () => ({ enabled: true, expires_at: "2026-11-20T00:00:00Z", reward_pct: 1, max_reward_brl: 50, period_limit_brl: 500, campaign_limit_brl: 500 }),
        getReferralSummary: async () => ({ costo_comprometido_brl: 0 })
    };
    const loaded = await marketer.loadCategoryFacts("referidos", {}, now, { acquisition });
    assert.equal(loaded.available, true);
    assert.equal(loaded.referral.config.reward_pct, 1);
    const exhausted = await marketer.loadCategoryFacts("referidos", {}, now, { acquisition: {
        ...acquisition, getReferralSummary: async () => ({ costo_comprometido_brl: 460 })
    } });
    assert.equal(exhausted.available, false);
    const inactive = await marketer.loadCategoryFacts("referidos", {}, now, { acquisition: {
        ...acquisition, getProgramConfig: async () => ({ ...await acquisition.getProgramConfig(), enabled: false })
    } });
    assert.equal(inactive.available, false);
});

test("un marketero desactivado no consume IA ni crea publicaciones", async () => {
    let calls = 0;
    const result = await marketer.runDaily({ marketerConfig: { enabled: false } }, { llm: { completeJson: async () => { calls++; } } });
    assert.deepEqual(result, { status: "DESACTIVADO" });
    assert.equal(calls, 0);
});

test("una categoría permitida genera, valida y programa una sola publicación futura", async () => {
    const now = new Date("2026-10-23T10:00:00Z"); // 07:00 en São Paulo
    const queries = [];
    let scheduled = null;
    let approved = false;
    let draft;
    let promoToday = false;
    const run = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, " ").trim();
        queries.push({ q, params });
        if (q.startsWith("SELECT EXISTS")) return { rows: [{ exists: promoToday }] };
        if (/SELECT id,estado FROM content_items/.test(q)) return { rows: [] };
        if (/SELECT categoria, MAX\(creado_at\)/.test(q)) return { rows: [] };
        if (/SELECT cr\.cuerpo FROM content_items/.test(q)) return { rows: [] };
        if (/SELECT marketer_enabled,marketer_categories/.test(q)) return { rows: [{ marketer_enabled: true, marketer_categories: ["captacion"] }] };
        return { rows: [] };
    };
    const db = { query: run, connect: async () => ({ query: run, release() {} }) };
    const library = {
        createDirectorDraft: async input => { draft = input; return { id: 4 }; },
        getContentAsset: async () => ({ id: 4, estado: "BORRADOR", cuerpo: draft.cuerpo, grupo: draft.grupo,
            categoria: draft.categoria, origenSistema: draft.origenSistema, revisionId: 1, fuentes: draft.fuentes }),
        resolveDraft: async () => { approved = true; return { changed: true }; }
    };
    const result = await marketer.runDaily({ db, now, marketerConfig: { enabled: true, categories: ["captacion"], time: "18:00" } }, {
        destinations: { getDefaultDestination: async () => ({ destinationId: 2, type: "WHATSAPP_GROUP", active: true, validatedAt: now }) },
        funnel: { obtenerResumen: async () => ({ sin_avance_observable_24h: 0 }) },
        llm: { completeJson: async request => {
            assert.deepEqual(request.responseSchema.required, ["gancho", "cuerpo", "hechosUsados", "llamadaAccionId", "aporte"]);
            assert.match(request.user, /publicaciones recientes/i);
            return { data: { gancho: "¿Quieres saber cuánto recibiría tu familia?", cuerpo: marketer.FACTS.captacion.find(f => f.id === "quote_choices").text,
                hechosUsados: ["quote_choices"], llamadaAccionId: "request_quote", aporte: "Ayuda a conocer el resultado antes de decidir si continúa." } };
        } },
        library,
        scheduler: { schedulePublication: async input => { scheduled = input; promoToday = true; return { schedule: { scheduleId: 8 } }; } }
    });
    assert.equal(result.status, "PROGRAMADO");
    assert.equal(approved, true);
    assert.equal(draft.grupo, "comercial");
    assert.equal(draft.origenSistema, "marketer-2026-10-23");
    assert.equal(scheduled.idempotencyKey, "marketer-2026-10-23");
    assert.equal(scheduled.programadaPara, "2026-10-23T21:00:00.000Z");
    assert.match(draft.cuerpo, /Puedes pedir una cotización/);
    assert.equal(queries.some(x => x.params.includes("CONTENT_MARKETER_VALIDATED")), true);
});

test("una apertura inválida usa fallback seguro y el contenido resultante aún pasa validación determinista", async () => {
    const now = new Date("2026-10-23T10:00:00Z");
    const events = [];
    let draft;
    const run = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT EXISTS")) return { rows: [{ exists: false }] };
        if (/SELECT id,estado FROM content_items/.test(q)) return { rows: [] };
        if (/SELECT categoria, MAX\(creado_at\)/.test(q)) return { rows: [] };
        if (/SELECT cr\.cuerpo FROM content_items/.test(q)) return { rows: [] };
        if (q.startsWith("INSERT INTO content_events")) { events.push(JSON.parse(params[3] || "{}")); return { rows: [] }; }
        if (/SELECT marketer_enabled,marketer_categories/.test(q)) return { rows: [{ marketer_enabled: true, marketer_categories: ["captacion"] }] };
        return { rows: [] };
    };
    const clientQuery = async (sql) => {
        const q = String(sql).replace(/\s+/g, " ").trim();
        if (/SELECT marketer_enabled,marketer_categories/.test(q)) return { rows: [{ marketer_enabled: true, marketer_categories: ["captacion"] }] };
        return { rows: [] };
    };
    const db = { query: run, connect: async () => ({ query: clientQuery, release() {} }) };
    const library = {
        createDirectorDraft: async input => { draft = input; return { id: 9 }; },
        getContentAsset: async () => ({ id: 9, estado: "BORRADOR", cuerpo: draft.cuerpo, grupo: draft.grupo,
            categoria: draft.categoria, origenSistema: draft.origenSistema, revisionId: 2, fuentes: draft.fuentes }),
        resolveDraft: async () => ({ changed: true })
    };
    const result = await marketer.runDaily({ db, now,
        marketerConfig: { enabled: true, categories: ["captacion"], time: "18:00" } }, {
        destinations: { getDefaultDestination: async () => ({ destinationId: 2, type: "WHATSAPP_GROUP", active: true, validatedAt: now }) },
        funnel: { obtenerResumen: async () => ({ sin_avance_observable_24h: 0 }) },
        llm: { completeJson: async () => ({ data: { gancho: "¿Sabías que garantizamos la mejor tasa hoy?",
            cuerpo: marketer.FACTS.captacion.find(f => f.id === "quote_choices").text, hechosUsados: ["quote_choices"],
            llamadaAccionId: "request_quote", aporte: "Permite conocer el resultado antes de decidir." } }) },
        library,
        scheduler: { schedulePublication: async () => ({ schedule: { scheduleId: 8 } }) }
    });
    assert.equal(result.status, "PROGRAMADO");
    assert.match(draft.cuerpo, /¿Quieres conocer mejor este proceso\?/);
    assert.doesNotMatch(draft.cuerpo, /garantizamos|mejor tasa hoy/i);
    assert.equal(events.some(event => event.openingFallback === true), true);
});

test("duplicados diarios y contenido similar se excluyen sin publicar", async () => {
    const now = new Date("2026-10-23T10:00:00Z");
    let aiCalls = 0;
    const result = await marketer.runDaily({ db: { query: async sql => String(sql).includes("SELECT EXISTS") ? { rows: [{ exists: true }] } : { rows: [] } }, now,
        marketerConfig: { enabled: true, categories: ["captacion"], time: "18:00" } }, {
        destinations: { getDefaultDestination: async () => ({ type: "WHATSAPP_GROUP", active: true, validatedAt: now }) },
        llm: { completeJson: async () => { aiCalls++; } }
    });
    assert.equal(result.status, "SIN_PUBLICACION");
    assert.equal(aiCalls, 0);
});

test("el objetivo comercial rota categorías y usa las señales del embudo como desempate", async () => {
    const available = Object.keys(marketer.CATEGORY_NAMES);
    const funnel = { obtenerResumen: async () => ({ sin_avance_observable_24h: 4 }) };
    const first = await marketer.selectObjective({}, available, new Date("2026-11-03T10:00:00Z"), {
        funnel, recentContent: []
    });
    assert.equal(first.category, "preguntas-frecuentes");
    const next = await marketer.selectObjective({}, available, new Date("2026-11-03T10:00:00Z"), {
        funnel, recentContent: [{ categoria: "preguntas-frecuentes", enfoque: "FAQ", cuerpo: "", relevante_at: "2026-11-02T21:00:00Z" }]
    });
    assert.notEqual(next.category, "preguntas-frecuentes");
    assert.match(next.reason, /rotación equilibrada|rotación comercial/i);
});

test("el filtro de similitud usa publicaciones, estados inciertos y aprobadas pendientes; ignora borradores fallidos", async () => {
    const body = "*Captación*\n\n¿Quieres saber más sobre el servicio?\n\nPide una cotización al bot oficial de YORDA.";
    let queriedSql = "";
    const noExposedDrafts = { query: async sql => { queriedSql = String(sql); return { rows: [] }; } };
    assert.equal(await marketer.findRecentSimilarContent(body, noExposedDrafts), null);
    assert.match(queriedSql, /content_publications/);
    assert.match(queriedSql, /cp\.estado='PUBLICADA'/);
    assert.match(queriedSql, /cp\.estado IN \('PUBLICANDO','AMBIGUA'\)/);
    assert.match(queriedSql, /content_schedules/);
    assert.match(queriedSql, /ci\.estado='ACTIVO' AND cs\.estado IN \('PENDIENTE','EJECUTANDO'\)/);
    assert.doesNotMatch(queriedSql, /FALLIDA|CANCELADA|BORRADOR/);

    const published = { query: async () => ({ rows: [{ categoria: "captacion", cuerpo: body, relevante_at: "2026-11-02T20:00:00Z" }] }) };
    assert.ok(await marketer.findRecentSimilarContent(body, published));
    const approvedPending = { query: async () => ({ rows: [{ categoria: "confianza", cuerpo: body, relevante_at: "2026-11-03T18:00:00Z" }] }) };
    assert.ok(await marketer.findRecentSimilarContent(body, approvedPending));
});

test("la propuesta completa solo puede ensamblar hechos y CTAs aprobados", async () => {
    const schema = marketer.marketerSchema(marketer.FACTS.captacion, "captacion");
    assert.deepEqual(schema.properties.hechosUsados.items.enum, ["service", "quote_choices"]);
    assert.equal(schema.properties.cuerpo.type, "string");
    assert.deepEqual(schema.properties.llamadaAccionId.enum, ["request_quote", "ask_question"]);
    assert.throws(() => marketer.assertSafeHook("¿Quieres una tasa especial con descuento hoy?"), /promoción/);
    assert.throws(() => marketer.assertSafeHook("¿Quieres que garantizamos entrega inmediata?"), /promesa|neutral/);
    assert.throws(() => marketer.buildCategoryContent("captacion", "¿Quieres saber más del proceso?", marketer.FACTS.captacion,
        ["hecho_inventado"], "request_quote"), /hechos verificables/);
    assert.throws(() => marketer.buildCategoryContent("captacion", "¿Quieres saber más del proceso?", marketer.FACTS.captacion,
        ["quote_choices"], "cta_inventada"), /llamada a la acción aprobada/);
    const valid = marketer.buildCategoryContent("captacion", "¿Quieres saber cuánto recibiría tu familia?", marketer.FACTS.captacion,
        ["quote_choices"], "request_quote");
    assert.match(valid.body, /Puedes pedir una cotización para saber cuánto recibiría tu familia antes de decidir si continúas\./);
    assert.doesNotMatch(valid.body, /R\$\s*\d|descuento|garantizamos|entrega inmediata/i);
    assert.equal(marketer.bodyMatchesVerifiedFacts(marketer.FACTS.captacion[1].text, [marketer.FACTS.captacion[1]]), true);
    assert.equal(marketer.bodyMatchesVerifiedFacts(`${marketer.FACTS.captacion[1].text} La tasa es la mejor.`, [marketer.FACTS.captacion[1]]), false);

    const rates = await marketer.loadCategoryFacts("opciones-recepcion", { query: async () => ({ rows: [{ brl_0: 178, usd1: 5.5, usd2: 5.5, mlc: 5, efectivo: 120 }] }) });
    assert.equal(rates.available, true);
    assert.ok(rates.facts.some(fact => /CUP a tarjeta/.test(fact.text)));
    assert.ok(rates.facts.every(fact => !/178|5\.5|120/.test(fact.text)));
});

test("el historial real y programado se resume para variar categoría, enfoque, apertura y CTA", () => {
    const history = [{ categoria: "captacion", enfoque: "captar nuevos clientes", cuerpo: "*Captación*\n\n¿Quieres saber cuánto recibiría tu familia?\n\nHecho verificado.\n\nPide una cotización al bot oficial.", relevante_at: "2026-11-02T18:00:00Z" }];
    const summary = marketer.summarizeRecentMessages(history);
    assert.deepEqual(summary[0], { categoria: "captacion", enfoque: "captar nuevos clientes", apertura: "¿Quieres saber cuánto recibiría tu familia?", llamadaAccion: "Pide una cotización al bot oficial." });
    const prompt = marketer.buildPrompt("captacion", marketer.FACTS.captacion, { reason: "captación" }, history);
    assert.match(prompt, /captar nuevos clientes/);
    assert.match(prompt, /¿Quieres saber cuánto recibiría tu familia\?/);
    assert.match(prompt, /Pide una cotización al bot oficial/);
});

test("seis ejemplos simulados producen mensajes distintos con las reglas comerciales reales", async () => {
    const now = new Date("2026-11-03T10:00:00Z");
    const referral = await marketer.loadCategoryFacts("referidos", {}, now, { acquisition: {
        getProgramConfig: async () => ({ enabled: true, expires_at: "2026-12-03T00:00:00Z", reward_pct: 1, max_reward_brl: 50, period_limit_brl: 500, campaign_limit_brl: 500 }),
        getReferralSummary: async () => ({ costo_comprometido_brl: 0 })
    } });
    const reception = await marketer.loadCategoryFacts("opciones-recepcion", { query: async () => ({ rows: [{ brl_0: 178, usd1: 5.5, usd2: 5.5, mlc: 5, efectivo: 120 }] }) });
    const examples = [
        ["como-utilizar-yorda", "¿Te gustaría conocer los pasos antes de empezar?", marketer.FACTS["como-utilizar-yorda"], ["quote_amount", "quote_accept"], "ask_steps", {}],
        ["captacion", "¿Quieres saber cuánto recibiría tu familia antes de decidir?", marketer.FACTS.captacion, ["service", "quote_choices"], "request_quote", {}],
        ["referidos", "¿Tienes dudas sobre cómo recomendar YORDA?", referral.facts, ["share_personal_link"], "request_link", referral.referral],
        ["preguntas-frecuentes", "¿Sabes cómo se revisa un comprobante?", marketer.FACTS["preguntas-frecuentes"], ["proof_review", "pix_steps"], "ask_question", {}],
        ["confianza", "¿Te interesa conocer cómo se informa el estado de una operación?", marketer.FACTS.confianza, ["operation_updates", "human_help"], "ask_process", {}],
        ["opciones-recepcion", "¿Necesitas revisar qué modalidad está disponible?", reception.facts, reception.facts.slice(0, 3).map(fact => fact.id), "ask_modes", {}]
    ];
    const messages = examples.map(([category, hook, facts, ids, cta, extra]) =>
        marketer.buildCategoryContent(category, hook, facts, ids, cta, extra).body);
    assert.equal(new Set(messages).size, 6);
    for (const message of messages) assert.ok(message.length >= 180 && message.length <= 1500);
});

test("migración deja el control apagado y el panel ofrece controles integrados", () => {
    const migration = fs.readFileSync(path.join(__dirname, "..", "migrations/0044_automatic_marketer.sql"), "utf8");
    assert.match(migration, /marketer_enabled BOOLEAN NOT NULL DEFAULT FALSE/);
    assert.match(migration, /marketer_time TIME NOT NULL DEFAULT TIME '18:00'/);
    assert.doesNotMatch(migration, /CREATE TABLE|DELETE FROM|UPDATE content_items/i);
    const panel = fs.readFileSync(path.join(__dirname, "..", "public/content-operations.html"), "utf8");
    assert.match(panel, /automatic-marketer\/settings/);
    assert.match(panel, /value="opciones-recepcion"/);
    assert.match(panel, /id="marketerAlert" role="alert"/);
    assert.match(panel, /function hasCreditExhaustion/);
    assert.match(panel, /no hay créditos disponibles/);
});

test("el contador de publicaciones aceptadas conserva la clave camelCase que consume el panel", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "src/services/director/automatic-marketer.js"), "utf8");
    assert.match(source, /AS "providerAccepted"/);
});

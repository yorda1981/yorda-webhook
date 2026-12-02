"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const marketer = require("../src/services/director/automatic-marketer");

test("la apertura admite recursos creativos sin promesas ni cifras inventadas", () => {
    assert.equal(marketer.assertSafeHook("¿Quieres saber cómo funciona una cotización?"), "¿Quieres saber cómo funciona una cotización?");
    assert.throws(() => marketer.assertSafeHook("¿Sabías que YORDA es la mejor opción?"), /promoción/);
    assert.equal(marketer.assertSafeHook("Primero aclara lo que necesitas."), "Primero aclara lo que necesitas.");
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
            assert.deepEqual(request.responseSchema.required, ["gancho", "puente", "afirmaciones", "llamadaAccion", "aporte"]);
            assert.match(request.user, /publicaciones recientes/i);
            return { data: { gancho: "¿Quieres comparar con calma antes de enviar?",
                puente: "A veces, tener claro lo que necesitas convierte una decisión grande en un paso más sencillo.",
                afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización y revisa qué podría recibir tu familia antes de decidir." }],
                llamadaAccion: "Cuéntanos cuánto estás pensando enviar", aporte: "Ayuda a conocer el resultado antes de decidir si continúa." } };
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
    assert.match(draft.cuerpo, /Pide una cotización y revisa qué podría recibir tu familia/);
    assert.match(draft.cuerpo, /Cuéntanos cuánto estás pensando enviar por privado al bot oficial/);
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
        llm: { completeJson: async () => ({ data: { gancho: "¿YORDA garantiza la mejor tasa hoy?",
            puente: "Una decisión informada puede sentirse más sencilla.",
            afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización para saber qué recibiría tu familia antes de decidir." }],
            llamadaAccion: "Solicita una cotización para tu caso", aporte: "Permite conocer el resultado antes de decidir." } }) },
        library,
        scheduler: { schedulePublication: async () => ({ schedule: { scheduleId: 8 } }) }
    });
    assert.equal(result.status, "PROGRAMADO");
    assert.match(draft.cuerpo, /¿Ya sabes cuánto quieres enviar\?/);
    assert.doesNotMatch(draft.cuerpo, /garantiza la mejor tasa hoy/i);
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

test("las afirmaciones se pueden parafrasear con anclas verificadas; claims y CTA inventados se rechazan", async () => {
    const schema = marketer.marketerSchema(marketer.FACTS.captacion, "captacion");
    assert.deepEqual(schema.properties.afirmaciones.items.properties.hechoId.enum, ["service", "quote_choices"]);
    assert.equal(schema.properties.puente.type, "string");
    assert.deepEqual(schema.required, ["gancho", "puente", "afirmaciones", "llamadaAccion", "aporte"]);
    assert.throws(() => marketer.assertSafeHook("¿Quieres una tasa especial con descuento hoy?"), /promoción/);
    assert.throws(() => marketer.assertSafeHook("¿YORDA garantiza entrega inmediata?"), /promoción/);
    const fact = marketer.FACTS.captacion.find(item => item.id === "quote_choices");
    assert.equal(marketer.claimMatchesVerifiedFact("Solicita una cotización y revisa qué podría recibir tu familia antes de elegir.", fact), true);
    assert.equal(marketer.claimMatchesVerifiedFact("YORDA te paga al instante y con la mejor tasa.", fact), false);
    assert.throws(() => marketer.buildCategoryContent("opciones-recepcion", "¿Qué necesitas para tu destinatario?",
        "La flexibilidad te permite recibir el dinero como prefieras.",
        [{ hechoId: "mode_1", texto: "La configuración contempla recibir CUP mediante tarjeta." }],
        [{ id: "mode_1", text: "La configuración actual contempla CUP a tarjeta." }],
        "Pregunta qué modalidad puedes cotizar"), /texto creativo incluye una afirmación comercial/);
    const valid = marketer.buildCategoryContent("captacion", "¿Y tienes claro cuánto quieres enviar?",
        "A veces, una buena decisión empieza por ordenar las ideas.",
        [{ hechoId: "quote_choices", texto: "Pide una cotización y mira qué podría recibir tu familia antes de decidir." }],
        marketer.FACTS.captacion, "Cuéntanos cuánto estás pensando enviar");
    assert.match(valid.body, /mira qué podría recibir tu familia/);
    assert.match(valid.body, /Cuéntanos cuánto estás pensando enviar por privado al bot oficial de YORDA/);
    assert.throws(() => marketer.buildCategoryContent("captacion", "¿Listo para decidir?",
        "A veces, una buena decisión empieza por ordenar las ideas.",
        [{ hechoId: "inventado", texto: "YORDA garantiza entregar el dinero en minutos." }],
        marketer.FACTS.captacion, "Haz clic para ganar un descuento"), /hechos verificables suficientes/);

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
        ["como-utilizar-yorda", "¿Quieres resolverlo sin dar vueltas?", "A veces, el primer paso es poner en claro lo que necesitas.", [{ hechoId: "quote_amount", texto: "Dile al bot cuánto quieres enviar para solicitar la cotización." }], "Consulta al bot cómo iniciar tu cotización", marketer.FACTS["como-utilizar-yorda"], {}],
        ["captacion", "¿Y si primero averiguas qué recibiría tu familia?", "Decidir con más claridad puede empezar con una pregunta sencilla.", [{ hechoId: "quote_choices", texto: "Solicita una cotización y mira qué podría recibir tu familia antes de decidir." }], "Cuéntanos cuánto estás pensando enviar", marketer.FACTS.captacion, {}],
        ["referidos", "Una recomendación puede abrir una nueva conversación.", "A veces, una conversación cercana abre espacio para compartir una idea.", [{ hechoId: "share_personal_link", texto: "Solicita al bot tu enlace personal y compártelo con alguien nuevo." }], "Pide tu enlace personal para recomendar YORDA", referral.facts, referral.referral],
        ["preguntas-frecuentes", "¿Qué pasa después de enviar un comprobante?", "Entender cada paso ayuda a saber qué esperar del proceso.", [{ hechoId: "proof_review", texto: "El comprobante lo revisa una persona; recibirlo todavía no confirma el pago." }], "Pregunta al bot cómo se revisa un comprobante", marketer.FACTS["preguntas-frecuentes"], {}],
        ["confianza", "La claridad también forma parte de una buena experiencia.", "Poder seguir cada etapa ayuda a tomar decisiones con más información.", [{ hechoId: "operation_updates", texto: "El bot te informa si la operación se confirma, completa o cancela." }], "Consulta cómo puedes conocer el estado de tu operación", marketer.FACTS.confianza, {}],
        ["opciones-recepcion", "¿Qué buscas para quien recibe?", "Antes de avanzar, vale la pena consultar qué alternativa corresponde a tu caso.", [{ hechoId: reception.facts[0].id, texto: "La configuración contempla recibir CUP mediante tarjeta." }], "Pregunta qué modalidad puedes cotizar", reception.facts, {}]
    ];
    const messages = examples.map(([category, hook, bridge, claims, cta, facts, extra]) =>
        marketer.buildCategoryContent(category, hook, bridge, claims, facts, cta, extra).body);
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

function marketerHarness({ completeJson, now = new Date("2026-10-23T10:00:00Z") }) {
    let draft = null;
    const run = async (sql) => {
        const q = String(sql).replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT EXISTS")) return { rows: [{ exists: false }] };
        if (/SELECT marketer_enabled,marketer_categories/.test(q)) return { rows: [{ marketer_enabled: true, marketer_categories: ["captacion"] }] };
        return { rows: [] };
    };
    const db = { query: run, connect: async () => ({ query: run, release() {} }) };
    const deps = {
        destinations: { getDefaultDestination: async () => ({ destinationId: 2, type: "WHATSAPP_GROUP", active: true, validatedAt: now }) },
        funnel: { obtenerResumen: async () => ({ sin_avance_observable_24h: 0 }) },
        llm: { completeJson },
        library: {
            createDirectorDraft: async input => { draft = input; return { id: 5 }; },
            getContentAsset: async () => ({ id: 5, estado: "BORRADOR", cuerpo: draft.cuerpo, grupo: draft.grupo,
                categoria: draft.categoria, origenSistema: draft.origenSistema, revisionId: 1, fuentes: draft.fuentes }),
            resolveDraft: async () => ({ changed: true })
        },
        scheduler: { schedulePublication: async () => ({ schedule: { scheduleId: 3 } }) }
    };
    return { args: { db, now, marketerConfig: { enabled: true, categories: ["captacion"], time: "18:00" } }, deps, getDraft: () => draft };
}

const VALID_CAMPAIGN = { gancho: "¿Quieres comparar con calma antes de enviar?",
    puente: "A veces, tener claro lo que necesitas convierte una decisión grande en un paso más sencillo.",
    afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización y revisa qué podría recibir tu familia antes de decidir." }],
    llamadaAccion: "Cuéntanos cuánto estás pensando enviar", aporte: "Ayuda a conocer el resultado antes de decidir si continúa." };
const INVALID_CAMPAIGN = { ...VALID_CAMPAIGN,
    afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización con 10 % de descuento garantizado para tu familia." }] };

test("un rechazo de validación se reintenta con el motivo y el segundo intento válido se programa", async () => {
    const prompts = [];
    const h = marketerHarness({ completeJson: async request => {
        prompts.push(request.user);
        return { data: prompts.length === 1 ? INVALID_CAMPAIGN : VALID_CAMPAIGN };
    } });
    const result = await marketer.runDaily(h.args, h.deps);
    assert.equal(result.status, "PROGRAMADO");
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0], /INTENTO ANTERIOR RECHAZADO/);
    assert.match(prompts[1], /INTENTO ANTERIOR RECHAZADO/);
    assert.doesNotMatch(h.getDraft().cuerpo, /descuento/);
});

test("sin propuesta válida tras el máximo de intentos: no crea borrador, registra el motivo y espera al próximo ciclo", async () => {
    let calls = 0;
    const h = marketerHarness({ completeJson: async () => { calls++; return { data: INVALID_CAMPAIGN }; } });
    const result = await marketer.runDaily(h.args, h.deps);
    assert.equal(result.status, "RECHAZADO");
    assert.equal(calls, marketer.MAX_GENERATION_ATTEMPTS);
    assert.equal(result.attempts, marketer.MAX_GENERATION_ATTEMPTS);
    assert.match(result.reason, /Intento 1: .*Intento 3: /);
    assert.equal(h.getDraft(), null);
});

test("contenido parecido a una publicación real se reintenta y no se publica duplicado", async () => {
    let calls = 0;
    const h = marketerHarness({ completeJson: async () => { calls++; return { data: VALID_CAMPAIGN }; } });
    const published = await (async () => {
        const probe = marketerHarness({ completeJson: async () => ({ data: VALID_CAMPAIGN }) });
        await marketer.runDaily(probe.args, probe.deps);
        return probe.getDraft().cuerpo;
    })();
    const baseQuery = h.args.db.query;
    h.args.db.query = async (sql, params) => /FROM content_publications cp/.test(String(sql)) && /cuerpo_renderizado/.test(String(sql))
        ? { rows: [{ categoria: "captacion", enfoque: "", cuerpo: published, relevante_at: "2026-10-22T21:00:00Z" }] }
        : baseQuery(sql, params);
    const result = await marketer.runDaily(h.args, h.deps);
    assert.equal(result.status, "RECHAZADO");
    assert.equal(result.code, "MARKETER_TOO_SIMILAR");
    assert.equal(calls, marketer.MAX_GENERATION_ATTEMPTS);
    assert.equal(h.getDraft(), null);
});

test("un fallo del proveedor de IA o del límite diario no se reintenta", async () => {
    let calls = 0;
    const h = marketerHarness({ completeJson: async () => { calls++; throw Object.assign(new Error("límite diario"), { code: "AI_DAILY_LIMIT" }); } });
    const result = await marketer.runDaily(h.args, h.deps);
    assert.equal(result.status, "RECHAZADO");
    assert.equal(result.code, "AI_DAILY_LIMIT");
    assert.equal(calls, 1);
});

test("opciones de recepción usa un único hecho natural y bloquea modalidades no vigentes", async () => {
    const reception = await marketer.loadCategoryFacts("opciones-recepcion", { query: async () => ({ rows: [{ brl_0: 178, usd1: 5.5, usd2: 0, mlc: 0, efectivo: 0 }] }) });
    assert.equal(reception.facts.length, 1);
    assert.doesNotMatch(reception.facts[0].text, /contempla/);
    assert.match(reception.facts[0].text, /CUP a tarjeta y USD a tarjeta\./);
    const fact = reception.facts[0];
    assert.equal(marketer.claimMatchesVerifiedFact("Tu familia puede recibir CUP a tarjeta o USD a tarjeta.", fact), true);
    assert.equal(marketer.claimMatchesVerifiedFact("Tu familia puede recibir MLC a tarjeta sin complicarse.", fact), false);
    assert.equal(marketer.claimMatchesVerifiedFact("Tu familia puede recibir en efectivo cuando quiera.", fact), false);
});

test("expresiones comerciales ambiguas se rechazan en afirmaciones, puente y CTA", () => {
    const fact = marketer.FACTS.captacion.find(item => item.id === "quote_choices");
    assert.equal(marketer.claimMatchesVerifiedFact("Pide una cotización y revisa con seguridad qué podría recibir tu familia.", fact), false);
    const base = { gancho: "¿Quieres comparar con calma antes de enviar?",
        puente: "A veces, tener claro lo que necesitas convierte una decisión grande en un paso más sencillo.",
        afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización y revisa qué podría recibir tu familia antes de decidir." }],
        llamadaAccion: "Cuéntanos cuánto estás pensando enviar", aporte: "Ayuda a conocer el resultado antes de decidir si continúa." };
    assert.equal(marketer.validateGeneratedCampaign("captacion", base, marketer.FACTS.captacion).valid, true);
    assert.equal(marketer.validateGeneratedCampaign("captacion", { ...base, llamadaAccion: "Solicita una cotización y avanza con seguridad" }, marketer.FACTS.captacion).valid, false);
    assert.equal(marketer.validateGeneratedCampaign("captacion", { ...base, llamadaAccion: "Solicita una cotización que se adapte a tus necesidades" }, marketer.FACTS.captacion).valid, false);
    assert.equal(marketer.validateGeneratedCampaign("captacion", { ...base, puente: "Cada elección te acerca a la tranquilidad financiera que buscas." }, marketer.FACTS.captacion).valid, false);
});

test("una CTA con varias frases o exclamación conserva su puntuación y la ruta oficial va aparte", () => {
    const facts = marketer.FACTS["como-utilizar-yorda"];
    const claims = [{ hechoId: "quote_amount", texto: "Dile al bot cuánto quieres enviar para solicitar la cotización." }];
    const compound = marketer.buildCategoryContent("como-utilizar-yorda", "¿Prefieres conocer los pasos antes de comenzar?",
        "A veces, el primer paso es poner en claro lo que necesitas.", claims, facts,
        "Si necesitas aclarar los pasos, pregunta. ¡Estamos aquí para ayudarte!");
    assert.match(compound.body, /¡Estamos aquí para ayudarte!\n\nEscríbenos por privado al bot oficial de YORDA\.$/);
    const simple = marketer.buildCategoryContent("como-utilizar-yorda", "¿Prefieres conocer los pasos antes de comenzar?",
        "A veces, el primer paso es poner en claro lo que necesitas.", claims, facts, "Pregunta al bot por los pasos");
    assert.match(simple.body, /Pregunta al bot por los pasos por privado al bot oficial de YORDA\.$/);
    const base = { gancho: "¿Quieres comparar con calma antes de enviar?",
        puente: "Y si pudieras avanzar sabiendo que cada parte está respaldada por una atención cuidadosa.",
        afirmaciones: [{ hechoId: "quote_choices", texto: "Pide una cotización y revisa qué podría recibir tu familia antes de decidir." }],
        llamadaAccion: "Cuéntanos cuánto estás pensando enviar", aporte: "Ayuda a conocer el resultado antes de decidir si continúa." };
    assert.equal(marketer.validateGeneratedCampaign("captacion", base, marketer.FACTS.captacion).valid, false);
});

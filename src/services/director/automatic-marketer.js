"use strict";

const { createHash } = require("node:crypto");
const pool = require("../../../db");
const env = require("../../config/env");
const contentLibrary = require("../content-library");
const contentScheduler = require("../content-scheduler");
const contentDestinations = require("../content-destinations");
const customerAcquisition = require("../customer-acquisition");
const commercialFunnel = require("../commercial-funnel");
const directorConfig = require("./director-config");
const llmGateway = require("./llm");
const { fechaSaoPaulo, saoPauloLocalAUTC } = require("../../utils/timezone");

const TIME_ZONE = "America/Sao_Paulo";
const GROUP = "comercial";
const MAX_PROMOTIONS_PER_DAY = 1;
const MAX_GENERATION_ATTEMPTS = 3;
const POLICY_VERSION = "commercial-auto-v1";
const CATEGORY_NAMES = Object.freeze({
    "como-utilizar-yorda": "Cómo utilizar YORDA",
    captacion: "Captación de clientes",
    referidos: "Programa de referidos",
    "preguntas-frecuentes": "Preguntas frecuentes",
    confianza: "Confianza y transparencia",
    "opciones-recepcion": "Opciones de recepción"
});
const SAFE_OPENING_FALLBACKS = Object.freeze({
    "como-utilizar-yorda": "¿Prefieres conocer los pasos antes de comenzar?",
    captacion: "¿Ya sabes cuánto quieres enviar?",
    referidos: "¿A quién le compartirías una recomendación?",
    "preguntas-frecuentes": "¿Qué parte del proceso te gustaría aclarar?",
    confianza: "¿Qué te ayuda a decidir con más tranquilidad?",
    "opciones-recepcion": "¿Qué modalidad estás buscando para tu destinatario?"
});

// CTAs aprobadas por código. La IA solo selecciona un identificador y nunca
// puede inventar condiciones, tasas, descuentos o destinos de contacto.
const CATEGORY_CTAS = Object.freeze({
    "como-utilizar-yorda": [
        { id: "ask_steps", goal: "resolver dudas sobre los pasos", intent: /paso|proceso|duda|pregunt/i },
        { id: "start_quote", goal: "iniciar una cotización", intent: /cotiz|c[aá]lcul|monto|enviar/i }
    ],
    captacion: [
        { id: "request_quote", goal: "solicitar una cotización", intent: /cotiz|c[aá]lcul|monto|recib|envi/i },
        { id: "ask_question", goal: "hacer una consulta inicial", intent: /pregunt|consulta|duda/i }
    ],
    referidos: [
        { id: "request_link", goal: "solicitar un enlace personal", intent: /enlace|c[oó]digo/i },
        { id: "ask_referral", goal: "consultar las condiciones vigentes del programa", intent: /referid|recomend|condicion|programa/i }
    ],
    "preguntas-frecuentes": [
        { id: "ask_question", goal: "resolver una duda concreta", intent: /pregunt|consulta|duda|aclar|resolv|comprob|entend/i },
        { id: "request_quote", goal: "consultar un cálculo", intent: /cotiz|c[aá]lcul|monto/i }
    ],
    confianza: [
        { id: "ask_process", goal: "conocer cómo funciona una etapa", intent: /proceso|paso|funcion|comprobante|confirm|estado|operaci|seguimiento/i },
        { id: "request_quote", goal: "consultar el caso antes de decidir", intent: /cotiz|c[aá]lcul|consult/i }
    ],
    "opciones-recepcion": [
        { id: "ask_modes", goal: "consultar una modalidad de recepción disponible", intent: /modalidad|recibir|opci[oó]n/i },
        { id: "request_quote", goal: "cotizar las opciones disponibles", intent: /cotiz|c[aá]lcul|opci[oó]n/i }
    ]
});

// Anclas verificables por hecho. Admiten redacción natural, pero exigen que
// el texto conserve los conceptos críticos de la fuente y bloquean promesas,
// dinero y condiciones que solo puede insertar código desde configuración.
const CLAIM_ANCHORS = Object.freeze({
    quote_amount: [/cotiz|c[aá]lcul/i, /bot/i, /mont|cantid|valor|cu[aá]nto/i, /envi|transfer/i],
    quote_accept: [/cotiz/i, /revis|mir|consult/i, /continu|confirm|acept/i],
    pix_steps: [/pix/i, /bot/i, /comprobante/i],
    operation_updates: [/bot/i, /operaci|remesa|env[ií]o/i, /confirm|complet|cancel|estado/i],
    service: [/yorda/i, /envi|transfer/i, /dinero|remesa/i, /cuba/i],
    quote_choices: [/cotiz|c[aá]lcul/i, /recib|lleg/i, /famil|destinatari/i],
    quote_current: [/cotiz/i, /nuev|actualiz|volver a pedir/i],
    proof_review: [/comprobante/i, /confirm/i, /revis|verific|persona/i],
    human_help: [/bot/i, /persona|equipo|atenci[oó]n human/i, /ayud|habl|contact/i],
    share_personal_link: [/bot/i, /enlace|c[oó]digo/i, /comp[aá]rt|recomend|invitar/i]
});

const UNSUPPORTED_CLAIM = /(?:\bR\$|\bBRL\b|\d|descuent|bonific|gratis|sin costo|sin compromiso|comisi[oó]n|tasa|cotizaci[oó]n garantiz|garantiz|inmediat|\bminut|\bsegund|plazo|d[ií]as|horas|seguridad absoluta|sin riesgo|mejor|l[ií]der|n[uú]mero uno|siempre|nunca|urgente|solo por hoy|[uú]ltima oportunidad|testimonio|r[aá]pid|f[aá]cil|sencill|confiable|segur\w*|se adapt|a tu medida|sin preocupaci|tranquilidad financiera|confianza total|sin problemas|econ[oó]mic|barat|sin complic|ahorr|beneficio|ventaja|adicional|\bextra\b|\bVIP\b|\bpremium\b)/i;
const BRIDGE_UNVERIFIED = /(?:\bYORDA\b|\bCuba\b|\bPIX\b|\bCUP\b|\bUSD\b|\bMLC\b|\bR\$|\d|cotiz|tasa|descuent|comisi[oó]n|entreg|remesa|transfer|garant|disponible|flexibil|prefer|modalidad|opci[oó]n|se adapt|a tu medida|sin preocupaci|tranquilidad financiera|confianza total|sin problemas|respald|compromis|atenci[oó]n|nuestr[oa]s? (?:proceso|servicio|equipo)|r[aá]pid|segur|beneficio|promo|enlace|referid|bot oficial)/i;
const CTA_ACTION = /(?:pide|solicita|consulta|pregunta|escribe|cu[eé]ntanos|comparte|recomienda|inicia|revisa|descubr|conoc|env[ií]a|habla|averigua|cotiza|aclara|invita|comprueba|explora|entiende|resuelve|quieres|te gustar[ií]a)/i;

const FACTS = Object.freeze({
    "como-utilizar-yorda": [
        { id: "quote_amount", text: "Puedes pedir una cotización escribiendo al bot el monto que quieres enviar; también puedes decir que quieres enviar y el bot te preguntará el monto." },
        { id: "quote_accept", text: "Después de revisar la cotización, puedes confirmar si quieres continuar." },
        { id: "pix_steps", text: "Al confirmar, el bot envía los datos para pagar por PIX; después puedes enviar el comprobante en el mismo chat." },
        { id: "operation_updates", text: "El bot informa cuando la operación queda confirmada, completada o cancelada." }
    ],
    captacion: [
        { id: "service", text: "YORDA ayuda a enviar dinero a Cuba. Puedes iniciar una cotización escribiendo al bot oficial cuánto quieres enviar." },
        { id: "quote_choices", text: "Puedes pedir una cotización para saber cuánto recibiría tu familia antes de decidir si continúas." }
    ],
    "preguntas-frecuentes": [
        { id: "quote_current", text: "El bot calcula la cotización cuando la solicitas; si cambió el día o venció, puedes pedir una nueva." },
        { id: "proof_review", text: "Recibir un comprobante no significa que el pago ya esté confirmado; una persona lo revisa antes de procesarlo." },
        { id: "pix_steps", text: "Al confirmar, el bot envía los datos para pagar por PIX; después puedes enviar el comprobante en el mismo chat." },
        { id: "operation_updates", text: "El bot informa cuando la operación queda confirmada, completada o cancelada." },
        { id: "human_help", text: "Si el bot no entiende una consulta, ofrece hablar con una persona." }
    ],
    confianza: [
        { id: "proof_review", text: "Recibir un comprobante no significa que el pago esté confirmado; una persona lo revisa antes de procesarlo." },
        { id: "operation_updates", text: "El bot informa cuando la operación queda confirmada, completada o cancelada." },
        { id: "human_help", text: "Si el bot no entiende una consulta, ofrece hablar con una persona." }
    ]
});

const SAFE_HOOK_BANNED = /(?:garantiz\w*|seguridad absoluta|100\s*%|instant[aá]ne\w*|en minutos|entrega inmediata|sin riesgo|sin comisi[oó]n|descuento|bonificaci[oó]n|gratis|solo por hoy|[uú]ltima oportunidad|aprovecha antes|tasa especial|mejor tasa|mejor opci[oó]n|te pagamos|ganancia segura|testimonio|cliente dijo|n[uú]mero uno)/i;

function marketerError(message, status = 400) {
    return Object.assign(new Error(message), { status, code: "DIRECTOR_MARKETER_VALIDATION" });
}

function isActiveReferralConfig(config, now) {
    return Boolean(config?.enabled && config?.expires_at && new Date(config.expires_at).getTime() > now.getTime());
}

function referralBudget(config, summary) {
    const cap = Math.min(Number(config?.campaign_limit_brl || config?.period_limit_brl || 0), Number(config?.period_limit_brl || 0));
    const committed = Number(summary?.costo_comprometido_brl || 0);
    return { cap, committed, available: Math.max(0, Math.round((cap - committed) * 100) / 100) };
}

function assertSafeHook(hook) {
    const value = String(hook || "").trim();
    if (value.length < 12 || value.length > 150) {
        throw marketerError("La apertura debe ser breve y adecuada para una publicación.", 422);
    }
    if (/\d|https?:\/\/|www\.|wa\.me|\+\d|(?:R\$|BRL|CUP|USD|MLC)\s*\d/i.test(value)) {
        throw marketerError("La apertura contiene cifras, valores o enlaces no permitidos.", 422);
    }
    if (SAFE_HOOK_BANNED.test(value)) throw marketerError("La apertura incluye una promesa o promoción no autorizada.", 422);
    if (!/[.!?…]$/.test(value)) {
        throw marketerError("La apertura debe estar redactada como una frase completa.", 422);
    }
    return value;
}

const STOP_WORDS = new Set("a al algo como con cual cuando de del donde el ella en entre es esta este estos la las le les lo los más me mi muy no o para pero por que se sin su sus te tu un una uno unos unas y ya quieres cómo".split(" "));

function similarityTokens(text) {
    return new Set(String(text || "").toLocaleLowerCase("es").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(token => token.length > 2 && !STOP_WORDS.has(token)));
}

function tokenSimilarity(left, right) {
    const a = similarityTokens(left), b = similarityTokens(right);
    if (!a.size || !b.size) return 0;
    let shared = 0;
    for (const token of a) if (b.has(token)) shared++;
    return shared / (a.size + b.size - shared);
}

function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
    return JSON.stringify(value);
}

async function getRecentComparableContent(db) {
    const recent = await db.query(`
        SELECT comparable.categoria, comparable.enfoque, comparable.cuerpo, comparable.relevante_at
        FROM (
            SELECT ci.categoria, ci.impacto->>'objetivo' AS enfoque, cp.cuerpo_renderizado AS cuerpo,
                   cp.publicada_at AS relevante_at
            FROM content_publications cp
            JOIN content_items ci ON ci.id=cp.content_item_id
            WHERE ci.grupo=$1 AND cp.estado='PUBLICADA'
              AND cp.publicada_at>=NOW()-INTERVAL '30 days'
            UNION ALL
            SELECT ci.categoria, ci.impacto->>'objetivo' AS enfoque, cp.cuerpo_renderizado AS cuerpo,
                   cp.iniciada_at AS relevante_at
            FROM content_publications cp
            JOIN content_items ci ON ci.id=cp.content_item_id
            WHERE ci.grupo=$1 AND cp.estado IN ('PUBLICANDO','AMBIGUA')
              AND cp.iniciada_at>=NOW()-INTERVAL '30 days'
            UNION ALL
            SELECT ci.categoria, ci.impacto->>'objetivo' AS enfoque, cr.cuerpo,
                   cs.programada_para AS relevante_at
            FROM content_schedules cs
            JOIN content_items ci ON ci.id=cs.content_item_id
            JOIN LATERAL (SELECT cuerpo FROM content_revisions WHERE content_item_id=ci.id ORDER BY numero DESC LIMIT 1) cr ON TRUE
            WHERE ci.grupo=$1 AND ci.estado='ACTIVO' AND cs.estado IN ('PENDIENTE','EJECUTANDO')
        ) comparable
        ORDER BY comparable.relevante_at DESC NULLS LAST`, [GROUP]);
    return recent.rows;
}

async function findRecentSimilarContent(body, db) {
    const recent = await getRecentComparableContent(db);
    return recent.find(row => tokenSimilarity(body, row.cuerpo) >= 0.62) || null;
}

function marketerSchema(facts, category) {
    return {
        type: "object", additionalProperties: false,
        properties: {
            gancho: { type: "string" },
            puente: { type: "string" },
            afirmaciones: { type: "array", items: {
                type: "object", additionalProperties: false,
                properties: { hechoId: { type: "string", enum: facts.map(fact => fact.id) }, texto: { type: "string" } },
                required: ["hechoId", "texto"]
            } },
            llamadaAccion: { type: "string" },
            aporte: { type: "string" }
        },
        required: ["gancho", "puente", "afirmaciones", "llamadaAccion", "aporte"]
    };
}

function claimMatchesVerifiedFact(claim, fact) {
    const text = String(claim || "").trim();
    if (!text || text.length < 20 || text.length > 280 || UNSUPPORTED_CLAIM.test(text)) return false;
    const controlledTerms = [/\bCuba\b/i, /\bYORDA\b/i, /\bPIX\b/i, /\bCUP\b/i, /\bUSD\b/i, /\bMLC\b/i, /\bBRL\b/i, /\bBrasil\b/i, /\btarjeta\b/i, /\befectivo\b/i, /\bentrega\b/i];
    if (controlledTerms.some(pattern => pattern.test(text) && !pattern.test(fact.text))) return false;
    const moneyTerms = text.match(/\b(?:CUP|USD|MLC|PIX)\b/gi) || [];
    if (moneyTerms.some(term => !new RegExp(`\\b${term}\\b`, "i").test(fact.text))) return false;
    if (fact.id.startsWith("mode_")) {
        // Basta con nombrar completa al menos una modalidad vigente; los
        // términos controlados de arriba impiden citar una que no esté activa.
        const modes = Array.isArray(fact.modes) && fact.modes.length ? fact.modes
            : [fact.text.replace(/^La configuración actual contempla\s+/i, "").replace(/\.$/, "")];
        return modes.some(mode => (mode.toLocaleLowerCase("es").match(/[a-záéíóúñ]+/gi) || [])
            .filter(term => term.length > 2).every(term => new RegExp(`\\b${term}\\b`, "i").test(text)));
    }
    const anchors = CLAIM_ANCHORS[fact.id];
    return Boolean(anchors?.every(pattern => pattern.test(text)));
}

function summarizeRecentMessages(recent = []) {
    return recent.slice(0, 6).map(item => {
        const blocks = String(item.cuerpo || "").split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
        return { categoria: item.categoria || "sin categoría", enfoque: item.enfoque || "", apertura: blocks[1] || "", llamadaAccion: blocks.at(-1) || "" };
    }).filter(item => item.apertura || item.llamadaAccion);
}

function buildPrompt(category, facts, objective, recent = []) {
    const ctas = CATEGORY_CTAS[category] || [];
    return [
        `Categoría autorizada: ${CATEGORY_NAMES[category]}.`,
        `Objetivo comercial respaldado: ${objective.reason}.`,
        "Escribe una campaña completa, natural y persuasiva, no una respuesta de soporte. Varía el enfoque, la estructura y la longitud según el objetivo. Devuelve: apertura, puente emocional breve, afirmaciones comerciales y CTA.",
        "El puente solo puede ser retórico o motivacional; no puede afirmar nada sobre YORDA, el servicio, tasas, pagos, beneficios, entregas o condiciones. Cada afirmación factual debe ir en afirmaciones con el ID de hecho que la respalda. Puedes redactarla con tus propias palabras, pero conserva todos los conceptos verificables del hecho. El código comprobará esos conceptos y rechazará cifras, promesas y condiciones no autorizadas.",
        "Evita expresiones ambiguas o de garantía implícita (por ejemplo «con seguridad», «sin preocupaciones», «a tu medida», «se adapta a tus necesidades») y no repitas la misma estructura de frase en varias afirmaciones.",
        "La CTA debe ser una acción concreta apropiada para el objetivo. No inventes precios, tasas, descuentos, comisiones, plazos, garantías, modalidades, urgencia, enlaces ni testimonios. No uses lenguaje de soporte como 'responde 1'.",
        `OBJETIVOS DE CTA permitidos (elige uno y redacta una CTA natural): ${JSON.stringify(ctas.map(({ id, goal }) => ({ id, goal })))}`,
        `PUBLICACIONES RECIENTES (no repitas categoría, enfoque, apertura ni CTA): ${JSON.stringify(summarizeRecentMessages(recent))}`,
        `HECHOS VERIFICADOS PARA EL CUERPO: ${JSON.stringify(facts.map(({ id, text }) => ({ id, text })))}`
    ].join("\n");
}

function buildCategoryContent(category, hook, bridge, claims, facts, ctaText, extra = {}) {
    const safeHook = assertSafeHook(hook);
    if (BRIDGE_UNVERIFIED.test(safeHook)) throw marketerError("La apertura contiene una afirmación factual no asociada a evidencia.", 422);
    const selected = (claims || []).map(claim => facts.find(fact => fact.id === claim.hechoId)).filter(Boolean);
    if (!selected.length || selected.length > 3) throw marketerError("La IA no seleccionó hechos verificables suficientes.", 422);
    if (selected.length !== claims.length || selected.some((fact, index) => !claimMatchesVerifiedFact(claims[index].texto, fact))) {
        throw marketerError("Una afirmación no conserva los conceptos de su hecho verificado o contiene información no autorizada.", 422);
    }
    const cleanBridge = String(bridge || "").trim();
    if (cleanBridge.length < 20 || cleanBridge.length > 220 || BRIDGE_UNVERIFIED.test(cleanBridge)) {
        throw marketerError("El texto creativo incluye una afirmación comercial que debe validarse como hecho.", 422);
    }
    const allowedCtas = CATEGORY_CTAS[category] || [];
    const ctaRule = allowedCtas.find(item => item.intent.test(ctaText || ""));
    const cta = String(ctaText || "").trim();
    if (!ctaRule || cta.length < 12 || cta.length > 180 || !CTA_ACTION.test(cta) || UNSUPPORTED_CLAIM.test(cta)) {
        throw marketerError("La llamada a la acción no corresponde al objetivo o contiene una condición no autorizada.", 422);
    }
    const officialRoute = /bot oficial de yorda|bot de yorda/i.test(cta) ? "" : " por privado al bot oficial de YORDA";
    const lines = [`*${CATEGORY_NAMES[category]}*`, safeHook, cleanBridge, ...claims.map(claim => claim.texto)];
    if (category === "referidos") {
        const { config, budget } = extra;
        if (!config || budget.available < Number(config.max_reward_brl || 0)) throw marketerError("El programa de referidos no tiene presupuesto suficiente para admitir otra participación.", 409);
        const expiry = new Intl.DateTimeFormat("es-BR", { dateStyle: "short", timeZone: TIME_ZONE }).format(new Date(config.expires_at));
        lines.push(`Recompensa configurada: ${Number(config.reward_pct)} % de la primera remesa válida del referido, con un máximo de R$ ${Number(config.max_reward_brl).toFixed(2)}. Programa vigente hasta ${expiry}, sujeto al presupuesto disponible y a la validación de la operación.`);
    }
    // Una CTA de una frase se completa con la ruta oficial; si tiene varias
    // frases o exclamaciones, la ruta va aparte para no romper la puntuación.
    const compoundCta = /[.!?…]\s+\S/.test(cta) || /[¡!]/.test(cta);
    if (compoundCta && officialRoute) {
        lines.push(/[.!?…]$/.test(cta) ? cta : `${cta}.`);
        lines.push("Escríbenos por privado al bot oficial de YORDA.");
    } else {
        lines.push(`${cta.replace(/[.!?…]*$/, "")}${officialRoute}.`);
    }
    const body = lines.join("\n\n");
    if (body.length < 180 || body.length > 1500) throw marketerError("La publicación queda fuera del rango de longitud permitido.", 422);
    if (/https?:\/\/|www\.|wa\.me|\+\d{5,}/i.test(body)) throw marketerError("La publicación contiene un enlace o teléfono no validado.", 422);
    return { body, factIds: [...new Set(selected.map(fact => fact.id))], claims: claims.map(claim => ({ factId: claim.hechoId, text: claim.texto })) };
}

function validateGeneratedCampaign(category, data, facts, extra = {}) {
    const errors = [];
    let hook = String(data?.gancho || "").trim();
    let openingFallback = false;
    try { hook = assertSafeHook(hook); }
    catch (_) {
        hook = SAFE_OPENING_FALLBACKS[category] || "¿Qué parte te gustaría conocer mejor?";
        openingFallback = true;
    }
    if (BRIDGE_UNVERIFIED.test(hook)) {
        hook = SAFE_OPENING_FALLBACKS[category] || "¿Qué parte te gustaría conocer mejor?";
        openingFallback = true;
    }
    const requestedClaims = Array.isArray(data?.afirmaciones) ? data.afirmaciones : [];
    const claims = requestedClaims.slice(0, 3).map(claim => ({ hechoId: String(claim?.hechoId || ""), texto: String(claim?.texto || "").trim() }));
    if (!claims.length) errors.push("La propuesta debe contener al menos una afirmación verificable.");
    if (claims.some(claim => !facts.some(fact => fact.id === claim.hechoId))) errors.push("La propuesta citó un hecho que no está permitido para esta categoría.");
    if (new Set(claims.map(claim => claim.hechoId)).size !== claims.length) errors.push("La propuesta repitió una afirmación sin aportar un hecho distinto.");
    if (claims.some(claim => !claimMatchesVerifiedFact(claim.texto, facts.find(fact => fact.id === claim.hechoId) || { id: "unknown", text: "" }))) {
        errors.push("Una afirmación no conserva los conceptos de su hecho verificado o contiene información no autorizada.");
    }
    const bridge = String(data?.puente || "").trim();
    if (bridge.length < 20 || bridge.length > 220 || BRIDGE_UNVERIFIED.test(bridge)) errors.push("El puente creativo contiene una afirmación comercial no asociada a evidencia.");
    const ctaText = String(data?.llamadaAccion || "").trim();
    const allowedCtas = CATEGORY_CTAS[category] || [];
    if (!allowedCtas.some(cta => cta.intent.test(ctaText)) || !CTA_ACTION.test(ctaText) || UNSUPPORTED_CLAIM.test(ctaText)) {
        errors.push("La llamada a la acción no es concreta o no corresponde al objetivo de la campaña.");
    }
    let content = null;
    try { content = buildCategoryContent(category, hook, bridge, claims, facts, ctaText, extra); }
    catch (error) { errors.push(String(error.message || error)); }
    const aporte = String(data?.aporte || "").trim().slice(0, 600);
    if (aporte.length < 20) errors.push("La IA no explicó el aporte comercial.");
    return { valid: Boolean(content) && errors.length === 0, errors, content, hook, openingFallback,
        claims: content?.claims || [],
        aporte: aporte.length >= 20 ? aporte : `Campaña comercial basada en hechos verificados para ${CATEGORY_NAMES[category]}.` };
}

async function loadCategoryFacts(category, db = pool, now = new Date(), dependencies = {}) {
    if (category === "referidos") {
        const acquisition = dependencies.acquisition || customerAcquisition;
        const [config, summary] = await Promise.all([
            acquisition.getProgramConfig(db), acquisition.getReferralSummary(db)
        ]);
        const budget = referralBudget(config, summary);
        if (!isActiveReferralConfig(config, now) || Number(config.max_reward_brl || 0) <= 0
            || budget.available < Number(config.max_reward_brl || 0)) {
            return { available: false, reason: "Programa inactivo, vencido o con presupuesto insuficiente para reservar una recompensa máxima." };
        }
        const facts = [{ id: "share_personal_link", text: "Cada cliente puede solicitar al bot su enlace personal y compartirlo con una persona nueva." }];
        return { available: true, facts, referral: { config, budget } };
    }
    if (category === "opciones-recepcion") {
        const result = await db.query("SELECT brl_0, usd1, usd2, mlc, efectivo FROM rates WHERE id = 1");
        const row = result.rows[0] || {};
        const modes = [];
        if (Number(row.brl_0) > 0) modes.push("CUP a tarjeta");
        if (Number(row.usd1) > 0 || Number(row.usd2) > 0) modes.push("USD a tarjeta");
        if (Number(row.mlc) > 0) modes.push("MLC a tarjeta");
        if (Number(row.efectivo) > 0) modes.push("entrega en efectivo");
        if (!modes.length) return { available: false, reason: "No hay modalidades de recepción verificables en las tasas actuales." };
        // Un solo hecho con todas las modalidades vigentes: evita publicaciones
        // con una frase idéntica repetida por cada modalidad.
        const list = modes.length > 1 ? `${modes.slice(0, -1).join(", ")} y ${modes.at(-1)}` : modes[0];
        const facts = [{ id: "mode_1", text: `Quien recibe en Cuba puede hacerlo por estas vías: ${list}.`, modes: [...modes] }];
        return { available: true, facts, offeringSnapshot: modes };
    }
    const facts = FACTS[category];
    return facts?.length ? { available: true, facts: [...facts], sourceVersion: dependencies.manual?.version || "manual-proceso" }
        : { available: false, reason: "La categoría no dispone de hechos verificados." };
}

async function getDestination(dependencies, db) {
    const destinations = dependencies.destinations || contentDestinations;
    const destination = await destinations.getDefaultDestination(db);
    if (!destination || destination.type !== "WHATSAPP_GROUP" || !destination.active || !destination.validatedAt) {
        return null;
    }
    return destination;
}

async function hasPromoForDay(db, date) {
    const result = await db.query(`
        SELECT EXISTS (
            SELECT 1 FROM content_schedules cs JOIN content_items ci ON ci.id = cs.content_item_id
            WHERE ci.grupo = $1 AND (cs.programada_para AT TIME ZONE $2)::date = $3::date
            UNION ALL
            SELECT 1 FROM content_publications cp JOIN content_items ci ON ci.id = cp.content_item_id
            WHERE ci.grupo = $1 AND cp.publicada_at IS NOT NULL
              AND (cp.publicada_at AT TIME ZONE $2)::date = $3::date
        ) AS exists
    `, [GROUP, TIME_ZONE, date]);
    return result.rows[0]?.exists === true;
}

// Categorías cuyo último resultado (7 días, antes de hoy) fue RECHAZADO. Los
// intentos rechazados no cuentan como exposición, así que sin esto la
// rotación elegía la misma categoría cada día y volvía a fallar (18/11–01/12
// con FAQ; 05–06/12 con confianza). La validación no cambia.
async function categoriasRechazadasRecientes(db, date) {
    try {
        const result = await db.query(`
            SELECT DISTINCT ON (detalle->'marketing'->>'category')
                   detalle->'marketing'->>'category' AS categoria, detalle->'marketing'->>'status' AS status
            FROM director_runs
            WHERE detalle->'marketing'->>'category' IS NOT NULL
              AND fecha >= $1::date - 7 AND fecha < $1::date
            ORDER BY detalle->'marketing'->>'category', id DESC`, [date]);
        return new Set(result.rows.filter(row => row.status === "RECHAZADO").map(row => row.categoria));
    } catch (error) {
        console.error("❌ Marketero: no se pudo leer el historial de rechazos:", error.message);
        return new Set();
    }
}

// Si todas las categorías disponibles fueron rechazadas, se usan todas: la
// rotación nunca se queda sin candidata.
function categoriasElegibles(disponibles, rechazadas) {
    const elegibles = disponibles.filter(category => !rechazadas.has(category));
    return elegibles.length ? elegibles : disponibles;
}

async function selectObjective(db, available, now, dependencies = {}) {
    const funnel = await (dependencies.funnel || commercialFunnel).obtenerResumen(30, db).catch(() => ({}));
    const history = dependencies.recentContent || await getRecentComparableContent(db);
    if (!available.length) return null;

    // Equilibra los últimos turnos entre las categorías que realmente pueden
    // publicarse. Los borradores descartados no cuentan como exposición ni
    // alteran la rotación. La señal del embudo solo decide entre categorías
    // con uso igualmente bajo: no fija FAQ como prioridad diaria permanente.
    const window = history.slice(0, Math.max(available.length, 1));
    const usage = new Map(available.map(category => [category, 0]));
    const lastUsed = new Map();
    for (const item of window) {
        if (!usage.has(item.categoria)) continue;
        usage.set(item.categoria, usage.get(item.categoria) + 1);
        if (!lastUsed.has(item.categoria)) lastUsed.set(item.categoria, new Date(item.relevante_at || 0).getTime());
    }
    const leastUsedCount = Math.min(...usage.values());
    const leastUsed = available.filter(category => usage.get(category) === leastUsedCount);
    const hasQuoteSignal = Number(funnel.sin_avance_observable_24h || 0) > 0;
    const preferred = hasQuoteSignal
        ? ["preguntas-frecuentes", "como-utilizar-yorda"].find(category => leastUsed.includes(category))
        : null;
    const order = new Map(directorConfig.MARKETER_CATEGORIES.map((category, index) => [category, index]));
    const category = preferred || leastUsed.sort((a, b) =>
        (lastUsed.get(a) || 0) - (lastUsed.get(b) || 0) || (order.get(a) ?? 99) - (order.get(b) ?? 99)
    )[0];
    const reason = preferred
        ? `${funnel.sin_avance_observable_24h} cotización(es) sin avance observable en 24 horas; se prioriza aclarar el siguiente paso dentro de la rotación equilibrada.`
        : hasQuoteSignal
            ? `Rotación comercial: ${category} es una de las categorías menos expuestas recientemente; la señal de ${funnel.sin_avance_observable_24h} cotización(es) sin avance se conserva sin repetir la categoría más reciente.`
            : `Rotación comercial equilibrada: ${category} es una de las categorías menos expuestas en publicaciones reales o programadas.`;
    return { category, reason };
}

async function recordEvent(db, contentId, eventType, data, actor = "marketer_policy") {
    await db.query(`INSERT INTO content_events (entity_type, entity_id, event_type, actor, datos)
        VALUES ('CONTENT_ITEM',$1,$2,$3,$4::jsonb)`, [contentId, eventType, actor, JSON.stringify(data || {})]);
}

async function runDaily({ db = pool, now = new Date(), marketerConfig = null, manual = null } = {}, dependencies = {}) {
    const configService = dependencies.config || directorConfig;
    const cfg = marketerConfig || (await configService.getActiveConfig(db)).marketer;
    if (!cfg?.enabled) return { status: "DESACTIVADO" };
    const destination = await getDestination(dependencies, db);
    if (!destination) return { status: "RECHAZADO", reason: "No hay un grupo de WhatsApp activo y validado." };
    const date = fechaSaoPaulo(now);
    const scheduledAt = saoPauloLocalAUTC(`${date}T${cfg.time}`);
    if (!scheduledAt || scheduledAt.getTime() <= now.getTime()) return { status: "SIN_PUBLICACION", reason: "El horario promocional de hoy ya pasó; no se recuperan publicaciones atrasadas." };
    if (await hasPromoForDay(db, date)) return { status: "SIN_PUBLICACION", reason: "Ya existe una publicación comercial programada o publicada hoy." };

    const systemKey = `marketer-${date}`;
    const prior = await db.query("SELECT id,estado FROM content_items WHERE origen_sistema=$1 LIMIT 1", [systemKey]);
    if (prior.rows[0]) return { status: "SIN_PUBLICACION", reason: "El objetivo editorial de hoy ya se procesó.", contentId: Number(prior.rows[0].id) };

    const configured = Array.isArray(cfg.categories) ? cfg.categories.filter(category => directorConfig.MARKETER_CATEGORIES.includes(category)) : [];
    const factsByCategory = new Map();
    for (const category of configured) {
        const loaded = await loadCategoryFacts(category, db, now, { ...dependencies, manual });
        if (loaded.available) factsByCategory.set(category, loaded);
    }
    if (!factsByCategory.size) return { status: "SIN_PUBLICACION", reason: "Ninguna categoría habilitada tiene hechos comerciales verificables ahora." };
    const recentContent = await getRecentComparableContent(db);
    const rechazadas = await categoriasRechazadasRecientes(db, date);
    const objective = await selectObjective(db, categoriasElegibles([...factsByCategory.keys()], rechazadas), now, { ...dependencies, recentContent });
    if (!objective) return { status: "SIN_PUBLICACION", reason: "No hay objetivo editorial disponible." };

    const facts = factsByCategory.get(objective.category).facts;
    const llm = dependencies.llm || llmGateway;
    // Intentos acotados dentro del ciclo diario. Cada reintento recibe el motivo
    // del rechazo anterior; si ninguno es válido, se registra y se espera al
    // próximo ciclo. Los intentos fallidos no crean borradores.
    const attempts = [];
    let checked = null;
    for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS && !checked; attempt++) {
        const feedback = attempts.length ? `\nINTENTO ANTERIOR RECHAZADO (corrígelo sin repetirlo): ${attempts.at(-1).reason}` : "";
        let data;
        try {
            ({ data } = await llm.completeJson({
                tarea: "redaccion", system: "Eres el responsable creativo de campañas comerciales de YORDA. Escribe para despertar interés y mover a una acción concreta, con tono humano, persuasivo y variado; no redactes respuestas de soporte. Redactas apertura, puente, afirmaciones y CTA. Solo las afirmaciones citadas pueden describir hechos de YORDA. No inventas hechos, condiciones ni cifras, no apruebas ni publicas.",
                user: buildPrompt(objective.category, facts, objective, recentContent) + feedback, temperature: 0.4 + 0.2 * (attempt - 1),
                contextMetrics: { marketerCategory: objective.category, verifiedFacts: facts.length, recentPublishedMessages: Math.min(recentContent.length, 6), attempt, clientRows: 0, operationRows: 0, fullConversationMessages: 0 },
                responseSchema: marketerSchema(facts, objective.category)
            }));
        } catch (error) {
            // Fallo del proveedor o del límite diario de IA: reintentar no ayuda.
            attempts.push({ attempt, code: error.code || "MARKETER_GENERATION_FAILED",
                reason: `La respuesta generativa no superó el esquema estricto: ${String(error.message || error).slice(0, 200)}` });
            break;
        }
        const candidate = validateGeneratedCampaign(objective.category, data, facts, factsByCategory.get(objective.category).referral);
        if (!candidate.valid) {
            attempts.push({ attempt, code: "MARKETER_CLAIM_VALIDATION", reason: candidate.errors.join(" ").slice(0, 400) });
            continue;
        }
        if (await findRecentSimilarContent(candidate.content.body, db)) {
            attempts.push({ attempt, code: "MARKETER_TOO_SIMILAR", reason: "El contenido es demasiado parecido a una publicación comercial publicada o programada en los últimos 30 días." });
            continue;
        }
        checked = candidate;
    }
    if (!checked) {
        const last = attempts.at(-1);
        return { status: "RECHAZADO", category: objective.category, code: last.code, attempts: attempts.length,
            reason: attempts.map(item => `Intento ${item.attempt}: ${item.reason}`).join(" | ").slice(0, 900) };
    }
    const openingFallback = checked.openingFallback;
    const proposal = { ...checked.content, aporte: checked.aporte };
    const validationErrors = [];

    const loaded = factsByCategory.get(objective.category);
    const metadata = {
        policyVersion: POLICY_VERSION, category: objective.category, manualVersion: loaded.sourceVersion || null,
        facts: loaded.facts.filter(fact => proposal.factIds.includes(fact.id)),
        generatedClaims: proposal.claims,
        referral: loaded.referral ? {
            enabled: true, rewardPct: Number(loaded.referral.config.reward_pct), maxRewardBRL: Number(loaded.referral.config.max_reward_brl),
            budgetBRL: loaded.referral.budget.cap, availableBRL: loaded.referral.budget.available,
            expiresAt: loaded.referral.config.expires_at
        } : null,
        offeringSnapshot: loaded.offeringSnapshot || null
    };
    const library = dependencies.library || contentLibrary;
    let asset;
    try {
        asset = await library.createDirectorDraft({
            titulo: CATEGORY_NAMES[objective.category], cuerpo: proposal.body, aporte: proposal.aporte,
            grupo: GROUP, categoria: objective.category,
            impacto: { fuente: "resumen_funnel_y_rotacion", objetivo: objective.reason },
            fuentes: [{ nombre: "Hechos comerciales verificados de YORDA", titulo: `${POLICY_VERSION} · ${objective.category}`,
                url: "internal://yorda-marketer", datosVerificados: metadata }],
            origenSistema: systemKey
        }, db);
    } catch (error) {
        return { status: "RECHAZADO", category: objective.category, reason: `No se pudo guardar en la Biblioteca: ${String(error.message || error).slice(0, 200)}` };
    }

    // La clave diaria hace idempotente la inserción, pero una segunda instancia
    // podría encontrar un borrador creado concurrentemente. Nunca autorizarlo
    // usando la respuesta de IA de la otra instancia: comparar lo persistido.
    asset = await library.getContentAsset(asset.id, db);
    const storedEvidence = asset?.fuentes?.find(source => source.datosVerificados)?.datosVerificados;
    const expectedEvidence = metadata;
    if (!asset || asset.estado !== "BORRADOR" || asset.cuerpo !== proposal.body || asset.grupo !== GROUP
        || asset.categoria !== objective.category || asset.origenSistema !== systemKey
        || stableJson(storedEvidence) !== stableJson(expectedEvidence)) {
        return { status: "SIN_PUBLICACION", contentId: asset?.id || null, category: objective.category,
            reason: "El borrador persistido difiere de la propuesta que acaba de validar el Director; queda sin autorización automática." };
    }

    if (validationErrors.length) {
        const reason = validationErrors.join(" ").slice(0, 600);
        await recordEvent(db, asset.id, "CONTENT_MARKETER_REJECTED", {
            policyVersion: POLICY_VERSION, category: objective.category, reason,
            factsUsed: proposal.factIds, status: "BORRADOR_PENDIENTE_REVISION"
        });
        return { status: "RECHAZADO", contentId: asset.id, category: objective.category, reason };
    }

    await recordEvent(db, asset.id, "CONTENT_MARKETER_VALIDATED", {
        policyVersion: POLICY_VERSION, category: objective.category, objective: objective.reason,
        factsUsed: proposal.factIds, revisionId: asset.revisionId, openingFallback,
        bodyHash: createHash("sha256").update(asset.cuerpo).digest("hex"),
        destinationId: destination.destinationId, timeZone: TIME_ZONE
    });
    const approval = await library.resolveDraft(asset.id, "approve", db, "marketer_policy");
    if (!approval.changed) return { status: "RECHAZADO", contentId: asset.id, category: objective.category, reason: "El contenido dejó de ser borrador antes de la autorización técnica." };

    const scheduler = dependencies.scheduler || contentScheduler;
    const client = await db.connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('content-marketer-global'))");
        const active = await client.query("SELECT marketer_enabled,marketer_categories FROM director_config ORDER BY id DESC LIMIT 1");
        const latest = active.rows[0];
        if (latest?.marketer_enabled !== true || !latest.marketer_categories?.includes(objective.category)) {
            await client.query("ROLLBACK");
            return { status: "SIN_PUBLICACION", contentId: asset.id, category: objective.category, reason: "El marketero se pausó o la categoría se deshabilitó antes de programar." };
        }
        if (await hasPromoForDay(client, date)) {
            await client.query("ROLLBACK");
            return { status: "SIN_PUBLICACION", contentId: asset.id, category: objective.category, reason: "Ya se alcanzó el máximo de una publicación comercial para hoy." };
        }
        const result = await scheduler.schedulePublication({
            contentId: asset.id, idioma: "es", programadaPara: scheduledAt.toISOString(),
            idempotencyKey: `marketer-${date}`
        }, { pool: client, now });
        await client.query("COMMIT");
        await recordEvent(db, asset.id, "CONTENT_MARKETER_SCHEDULED", {
            scheduleId: result.schedule?.scheduleId || null, programadaPara: scheduledAt.toISOString(),
            destinationId: destination.destinationId, idempotencyKey: `marketer-${date}`
        });
        return { status: "PROGRAMADO", contentId: asset.id, category: objective.category,
            scheduledAt: scheduledAt.toISOString(), objective: objective.reason, scheduleId: result.schedule?.scheduleId || null };
    } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        return { status: "RECHAZADO", contentId: asset.id, category: objective.category,
            reason: `No se pudo programar: ${String(error.message || error).slice(0, 200)}` };
    } finally { client.release(); }
}

async function validateBeforePublish(contentId, db = pool, now = new Date(), dependencies = {}) {
    const asset = await (dependencies.library || contentLibrary).getContentAsset(contentId, db);
    if (!asset || asset.grupo !== GROUP) return { ok: true };
    const config = await (dependencies.config || directorConfig).getActiveConfig(db);
    if (!config.marketer?.enabled || !config.marketer.categories.includes(asset.categoria)) {
        return { ok: false, code: "MARKETER_PAUSED_OR_CATEGORY_DISABLED", error: "El marketero está pausado o la categoría ya no está autorizada." };
    }
    const metadata = asset.fuentes?.find(source => source.datosVerificados)?.datosVerificados;
    if (!metadata || metadata.policyVersion !== POLICY_VERSION || metadata.category !== asset.categoria) {
        return { ok: false, code: "MARKETER_POLICY_METADATA_MISSING", error: "La publicación no conserva la evidencia de validación requerida." };
    }
    const validationEvent = await db.query(`SELECT datos FROM content_events
        WHERE entity_type='CONTENT_ITEM' AND entity_id=$1 AND event_type='CONTENT_MARKETER_VALIDATED'
        ORDER BY ocurrido_at DESC LIMIT 1`, [contentId]);
    const validation = validationEvent.rows[0]?.datos || null;
    const bodyHash = createHash("sha256").update(asset.cuerpo).digest("hex");
    if (asset.estado !== "ACTIVO" || !validation || Number(asset.revisionId) !== Number(validation.revisionId)
        || validation.bodyHash !== bodyHash) {
        return { ok: false, code: "MARKETER_CONTENT_CHANGED", error: "El contenido cambió después de validarse o ya no está activo." };
    }
    if (!await getDestination(dependencies, db)) {
        return { ok: false, code: "MARKETER_DESTINATION_UNAVAILABLE", error: "El grupo oficial validado ya no está disponible." };
    }
    if (asset.categoria === "referidos") {
        const acquisition = dependencies.acquisition || customerAcquisition;
        const [current, summary] = await Promise.all([acquisition.getProgramConfig(db), acquisition.getReferralSummary(db)]);
        const budget = referralBudget(current, summary);
        const old = metadata.referral;
        if (!isActiveReferralConfig(current, now) || budget.available < Number(current.max_reward_brl || 0) || !old
            || Number(current.reward_pct) !== old.rewardPct || Number(current.max_reward_brl) !== old.maxRewardBRL
            || new Date(current.expires_at).getTime() !== new Date(old.expiresAt).getTime()) {
            return { ok: false, code: "REFERRAL_TERMS_CHANGED", error: "Las condiciones o el presupuesto de referidos cambiaron desde la preparación." };
        }
    }
    if (asset.categoria === "opciones-recepcion") {
        const current = await loadCategoryFacts(asset.categoria, db, now, dependencies);
        const oldModes = metadata.offeringSnapshot || [];
        if (!current.available || oldModes.some(mode => !current.offeringSnapshot.includes(mode))) {
            return { ok: false, code: "RECEIVING_OPTIONS_CHANGED", error: "Una modalidad mencionada dejó de estar disponible desde la preparación." };
        }
    }
    return { ok: true };
}

async function getSnapshot(db = pool) {
    const cfg = await directorConfig.getActiveConfig(db);
    const [metrics, categories, upcoming, latest, activity, rejected, runs] = await Promise.all([
        db.query(`SELECT
            (SELECT COUNT(*)::int FROM content_items WHERE grupo=$1 AND origen_sistema LIKE 'marketer-%' AND creado_at>=NOW()-INTERVAL '7 days') AS generated,
            (SELECT COUNT(DISTINCT ev.entity_id)::int FROM content_events ev JOIN content_items ci ON ci.id=ev.entity_id WHERE ev.entity_type='CONTENT_ITEM' AND ev.event_type='CONTENT_MARKETER_VALIDATED' AND ci.origen_sistema LIKE 'marketer-%' AND ev.ocurrido_at>=NOW()-INTERVAL '7 days') AS validated,
            (SELECT COUNT(DISTINCT ev.entity_id)::int FROM content_events ev JOIN content_items ci ON ci.id=ev.entity_id WHERE ev.entity_type='CONTENT_ITEM' AND ev.event_type='CONTENT_MARKETER_REJECTED' AND ci.origen_sistema LIKE 'marketer-%' AND ev.ocurrido_at>=NOW()-INTERVAL '7 days') AS rejected,
            (SELECT COUNT(*)::int FROM director_runs WHERE detalle->'marketing'->>'status'='RECHAZADO' AND detalle->'marketing'->>'contentId' IS NULL AND iniciado_at>=NOW()-INTERVAL '7 days') AS "generationRejected",
            (SELECT COUNT(*)::int FROM director_runs WHERE detalle->'marketing'->>'status' IS DISTINCT FROM 'PROGRAMADO' AND detalle ? 'marketing' AND iniciado_at>=NOW()-INTERVAL '7 days') AS "daysWithoutScheduling",
            (SELECT COUNT(*)::int FROM content_schedules cs JOIN content_items ci ON ci.id=cs.content_item_id WHERE ci.grupo=$1 AND cs.idempotency_key LIKE 'marketer-%' AND cs.estado='PENDIENTE') AS scheduled,
            (SELECT COUNT(*)::int FROM content_publications cp JOIN content_items ci ON ci.id=cp.content_item_id WHERE ci.grupo=$1 AND ci.origen_sistema LIKE 'marketer-%' AND cp.estado='PUBLICADA' AND cp.publicada_at>=NOW()-INTERVAL '7 days') AS "providerAccepted",
            ((SELECT COUNT(*) FROM content_schedules cs JOIN content_items ci ON ci.id=cs.content_item_id WHERE ci.grupo=$1 AND cs.idempotency_key LIKE 'marketer-%' AND cs.estado IN ('FALLIDA','AMBIGUA') AND cs.ejecutada_at>=NOW()-INTERVAL '7 days')+
             (SELECT COUNT(*) FROM content_publications cp JOIN content_items ci ON ci.id=cp.content_item_id WHERE ci.grupo=$1 AND ci.origen_sistema LIKE 'marketer-%' AND cp.estado IN ('FALLIDA','AMBIGUA') AND cp.iniciada_at>=NOW()-INTERVAL '7 days'))::int AS failed
        `, [GROUP]),
        db.query(`SELECT ci.categoria,COUNT(*)::int AS total FROM content_items ci
            WHERE ci.grupo=$1 AND ci.origen_sistema LIKE 'marketer-%' AND ci.creado_at>=NOW()-INTERVAL '7 days' GROUP BY ci.categoria ORDER BY total DESC`, [GROUP]),
        db.query(`SELECT ci.id,ci.titulo,ci.categoria,cs.programada_para,cs.estado FROM content_schedules cs
            JOIN content_items ci ON ci.id=cs.content_item_id WHERE ci.grupo=$1 AND cs.idempotency_key LIKE 'marketer-%' AND cs.estado='PENDIENTE'
            ORDER BY cs.programada_para LIMIT 5`, [GROUP]),
        db.query(`SELECT ci.id,ci.titulo,ci.categoria,cp.estado,cp.publicada_at,cp.error
            FROM content_publications cp JOIN content_items ci ON ci.id=cp.content_item_id
            WHERE ci.grupo=$1 AND ci.origen_sistema LIKE 'marketer-%' ORDER BY COALESCE(cp.publicada_at,cp.iniciada_at,cp.creado_at) DESC LIMIT 10`, [GROUP]),
        db.query(`SELECT cp.id,ci.titulo,cp.publicada_at,
            (SELECT COUNT(*)::int FROM commercial_funnel_quotes q WHERE q.created_at>=cp.publicada_at AND q.created_at<cp.publicada_at+INTERVAL '24 hours') AS quotes_24h,
            (SELECT COUNT(*)::int FROM operations o WHERE o.completed_at>=cp.publicada_at AND o.completed_at<cp.publicada_at+INTERVAL '24 hours' AND o.status='completada') AS remittances_24h
            FROM content_publications cp JOIN content_items ci ON ci.id=cp.content_item_id
            WHERE ci.grupo=$1 AND ci.origen_sistema LIKE 'marketer-%' AND cp.estado='PUBLICADA' AND cp.publicada_at>=NOW()-INTERVAL '30 days'
            ORDER BY cp.publicada_at DESC LIMIT 10`, [GROUP]),
        db.query(`SELECT ci.id,ci.titulo,ci.categoria,ev.datos->>'reason' AS reason,ev.ocurrido_at
            FROM content_events ev JOIN content_items ci ON ci.id=ev.entity_id
            WHERE ev.entity_type='CONTENT_ITEM' AND ev.event_type='CONTENT_MARKETER_REJECTED' AND ci.origen_sistema LIKE 'marketer-%'
            ORDER BY ev.ocurrido_at DESC LIMIT 10`),
        db.query(`SELECT id,fecha,estado,iniciado_at,detalle->'marketing' AS marketing
            FROM director_runs WHERE detalle ? 'marketing' ORDER BY id DESC LIMIT 10`)
    ]);
    return {
        settings: cfg.marketer || directorConfig.DEFAULT_MARKETER,
        timezone: TIME_ZONE,
        maxPerDay: MAX_PROMOTIONS_PER_DAY,
        // Ejecución terminada ≠ contenido aceptado ≠ programado ≠ enviado:
        // generationRejected (redacción rechazada, sin pieza), rejected (pieza
        // rechazada), scheduled (programada), providerAccepted (Z-API aceptó).
        metrics: metrics.rows[0] || { generated: 0, validated: 0, rejected: 0, generationRejected: 0, daysWithoutScheduling: 0, scheduled: 0, providerAccepted: 0, failed: 0 },
        categories: categories.rows,
        upcoming: upcoming.rows,
        recent: latest.rows,
        rejected: rejected.rows,
        runs: runs.rows,
        activityAfterPublication: activity.rows.map(row => ({ ...row, note: "Actividad observada en las 24 h posteriores; no prueba atribución causal." }))
    };
}

async function setSettings(input, actor = "admin", db = pool, dependencies = {}) {
    const current = await directorConfig.getActiveConfig(db);
    const marketer = {
        enabled: input?.enabled === true,
        categories: input?.categories ?? current.marketer.categories,
        time: input?.time ?? current.marketer.time
    };
    if (marketer.enabled) {
        const destination = await getDestination(dependencies, db);
        if (!destination) throw marketerError("No se puede activar: registra y valida el grupo oficial de WhatsApp primero.", 409);
        if (!(env.ZAPI_INSTANCE && env.ZAPI_TOKEN && env.ZAPI_CLIENT_TOKEN)) throw marketerError("No se puede activar: faltan credenciales del publicador Z-API.", 409);
    }
    const client = await db.connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('content-marketer-global'))");
        const saved = await directorConfig.saveConfig({
            mezcla: current.mezcla, umbralImpacto: current.umbralImpacto, maxBorradores: current.maxBorradores,
            ventanaDias: current.ventanaDias, ajusteMaximo: current.ajusteMaximo,
            penalizacionRepeticion: current.penalizacionRepeticion,
            diasAlertaSinBorradores: current.diasAlertaSinBorradores,
            marketer, motivo: `Configuración del marketero automático desde el Centro de Operaciones por ${String(actor).slice(0, 80)}.`
        }, client);
        if (!saved.marketer.enabled) await cancelPendingPromotions(client, "Marketero pausado desde la configuración administrativa.", true);
        await client.query("COMMIT");
        return saved.marketer;
    } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
    } finally { client.release(); }
}

async function cancelPendingPromotions(db = pool, reason = "El marketero está pausado.", insideTransaction = false) {
    const client = insideTransaction ? db : await db.connect();
    try {
        if (!insideTransaction) {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtext('content-marketer-global'))");
        }
        const result = await client.query(`WITH canceled AS (
            UPDATE content_schedules cs SET estado='CANCELADA',cancelada_at=NOW(),actualizado_at=NOW(),
                error=$1,result_code='MARKETER_PAUSED'
            FROM content_items ci WHERE ci.id=cs.content_item_id AND ci.grupo=$2
                AND cs.idempotency_key LIKE 'marketer-%' AND cs.estado='PENDIENTE'
            RETURNING cs.id
        ), events AS (
            INSERT INTO content_events (entity_type,entity_id,event_type,actor,datos)
            SELECT 'SCHEDULE',id,'CONTENT_MARKETER_SCHEDULE_CANCELED','system',jsonb_build_object('reason',$1) FROM canceled
        ) SELECT id FROM canceled`, [String(reason).slice(0, 300), GROUP]);
        if (!insideTransaction) await client.query("COMMIT");
        return result.rows.length;
    } catch (error) {
        if (!insideTransaction) try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
    } finally { if (!insideTransaction) client.release(); }
}

module.exports = {
    TIME_ZONE, GROUP, MAX_PROMOTIONS_PER_DAY, MAX_GENERATION_ATTEMPTS, POLICY_VERSION, CATEGORY_NAMES, CATEGORY_CTAS, FACTS,
    assertSafeHook, marketerSchema, claimMatchesVerifiedFact, validateGeneratedCampaign, buildPrompt, buildCategoryContent, loadCategoryFacts, selectObjective,
    hasPromoForDay, runDaily, validateBeforePublish, getSnapshot, setSettings, cancelPendingPromotions,
    isActiveReferralConfig, referralBudget, similarityTokens, categoriasRechazadasRecientes, categoriasElegibles, tokenSimilarity, stableJson,
    getRecentComparableContent, summarizeRecentMessages, findRecentSimilarContent
};

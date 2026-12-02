"use strict";

// ─────────────────────────────────────────────────────────
// PRUEBAS AUTOMÁTICAS — deduplicación de mensajes y pausa humana
// (src/services/webhook-guard.js)
//
// Mockea pool.query (nunca toca Postgres real) y usa temporizadores falsos
// de node:test para probar la ventana de deduplicación sin esperar 5
// minutos de verdad.
//
// Fase 6: yaFueProcesado ahora es async (INSERT ... ON CONFLICT contra
// webhook_events es la fuente de verdad; el Set en memoria es solo el
// filtro rápido de primera línea). "insertado" simula un messageId nuevo
// (RETURNING trae la fila); "0 filas" simula que ya existía — en Postgres
// real, esto pasa tanto si ESTE proceso ya lo vio como si lo vio OTRA
// instancia.
// ─────────────────────────────────────────────────────────

const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../db");
const { yaFueProcesado, activarPausaHumana, enPausaHumana, obtenerPausaHumanaHasta, isNonConversationNotification, conservarAdjuntoSiPausado, reclamarAdjuntosDiferidos, marcarAdjuntoDiferido, _internos } = require("../src/services/webhook-guard");

test.beforeEach(() => { _internos.PAUSAS_CONOCIDAS.clear(); _internos.ULTIMA_PAUSA_CACHE.clear(); });

test("eventos Z-API de borrado/estado no son mensajes conversacionales", () => {
    assert.equal(isNonConversationNotification({ type: "ReceivedCallback", notification: "REVOKE" }), true);
    assert.equal(isNonConversationNotification({ type: "ReceivedCallback", isStatusReply: true }), true);
    assert.equal(isNonConversationNotification({ type: "ReceivedCallback", text: { message: "Quiero mi enlace" } }), false);
});

function mockInsertNuevo(t) {
    return t.mock.method(pool, "query", async (sql) => {
        if (/INSERT INTO webhook_events/.test(sql)) return { rows: [{ message_id: "x" }] };
        return { rows: [] };
    });
}
function mockInsertDuplicado(t) {
    return t.mock.method(pool, "query", async (sql) => {
        if (/INSERT INTO webhook_events/.test(sql)) return { rows: [] };
        return { rows: [] };
    });
}

// ── yaFueProcesado — deduplicación de messageId (reintentos de Z-API) ──

test("mensaje nuevo -> false (no estaba procesado)", async (t) => {
    mockInsertNuevo(t);
    assert.equal(await yaFueProcesado("msg-nuevo-1"), false);
});

test("mismo messageId dos veces seguidas -> la segunda es true, sin llegar a tocar la DB (filtro en memoria)", async (t) => {
    const id = "msg-retry-1";
    let llamadasDB = 0;
    t.mock.method(pool, "query", async () => { llamadasDB++; return { rows: [{ message_id: "x" }] }; });
    assert.equal(await yaFueProcesado(id), false); // primera vez: se procesa, sí toca la DB
    assert.equal(await yaFueProcesado(id), true);  // reintento: lo corta el Set en memoria, sin otra query
    assert.equal(llamadasDB, 1);
});

test("sin messageId (undefined/null) -> siempre false, nunca toca la DB", async (t) => {
    let llamadasDB = 0;
    t.mock.method(pool, "query", async () => { llamadasDB++; return { rows: [] }; });
    assert.equal(await yaFueProcesado(undefined), false);
    assert.equal(await yaFueProcesado(null), false);
    assert.equal(await yaFueProcesado(""), false);
    assert.equal(llamadasDB, 0);
});

test("messageId distintos no se pisan entre sí", async (t) => {
    mockInsertNuevo(t);
    assert.equal(await yaFueProcesado("msg-a"), false);
    assert.equal(await yaFueProcesado("msg-b"), false);
    assert.equal(await yaFueProcesado("msg-a"), true); // memoria
    assert.equal(await yaFueProcesado("msg-b"), true); // memoria
});

test("messageId ya visto por OTRA instancia (no está en la memoria de este proceso, pero sí en Postgres) -> true", async (t) => {
    mockInsertDuplicado(t); // ON CONFLICT DO NOTHING -> 0 filas
    assert.equal(await yaFueProcesado("msg-de-otra-instancia"), true);
});

test("si Postgres falla (tabla no migrada, conexión caída) -> false, nunca bloquea el webhook", async (t) => {
    t.mock.method(pool, "query", async () => { throw new Error("relation \"webhook_events\" does not exist"); });
    assert.equal(await yaFueProcesado("msg-sin-tabla"), false);
});

test("pasada la ventana de 5 minutos, el mismo messageId vuelve a consultar la DB", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    mockInsertNuevo(t);
    const id = "msg-expira";
    assert.equal(await yaFueProcesado(id), false);
    assert.equal(await yaFueProcesado(id), true); // todavía dentro de la ventana (memoria)
    t.mock.timers.tick(5 * 60 * 1000 + 1);
    assert.equal(await yaFueProcesado(id), false); // expiró en memoria -> vuelve a preguntarle a Postgres (mock: sigue "nuevo")
    t.mock.timers.reset();
});

test("adjunto recibido durante pausa se conserva junto a la deduplicación persistente", async (t) => {
    let llamada;
    t.mock.method(pool, "query", async (sql, params) => {
        llamada = { sql, params };
        return { rows: [{ message_id: "media-paused" }] };
    });
    const datos = {
        phone: "5511988887777",
        payload: { mediaUrl: "https://media.test/proof.pdf", messageType: "document", text: "Ya envié el PIX", senderName: "Cliente" }
    };
    assert.equal(await yaFueProcesado("media-paused", datos), false);
    assert.match(llamada.sql, /media_payload/);
    assert.match(llamada.sql, /pausa_hasta > NOW\(\)/);
    assert.equal(llamada.params[0], "media-paused");
    assert.equal(llamada.params[1], datos.phone);
    assert.deepEqual(JSON.parse(llamada.params[2]), datos.payload);
});

test("la pausa activada entre deduplicación y lectura del webhook conserva el adjunto sin responder", async (t) => {
    let llamada;
    t.mock.method(pool, "query", async (sql, params) => {
        llamada = { sql, params };
        return { rows: [{ message_id: params[0] }] };
    });
    const datos = { phone: "5511988887777", payload: { mediaUrl: "https://media.test/proof.jpg", messageType: "image" } };
    assert.equal(await conservarAdjuntoSiPausado("media-race", datos), true);
    assert.match(llamada.sql, /media_status = 'DEFERRED'/);
    assert.match(llamada.sql, /c\.pausa_hasta > NOW\(\)/);
});

test("reclamo de adjuntos diferidos es idempotente y excluye pausas aún activas", async (t) => {
    let llamada;
    t.mock.method(pool, "query", async (sql, params) => {
        llamada = { sql, params };
        return { rows: [{ message_id: "media-due", media_phone: "5511988887777", media_payload: { mediaUrl: "https://media.test/proof.pdf" } }] };
    });
    const rows = await reclamarAdjuntosDiferidos(4);
    assert.equal(rows.length, 1);
    assert.equal(llamada.params[0], 4);
    assert.match(llamada.sql, /media_status = 'DEFERRED'/);
    assert.match(llamada.sql, /c\.pausa_hasta IS NULL OR c\.pausa_hasta <= NOW\(\)/);
    assert.match(llamada.sql, /FOR UPDATE OF w SKIP LOCKED/);
    assert.match(llamada.sql, /SET media_status = 'PROCESSING'/);
});

test("adjunto reclamado con resultado incierto se marca para revisión y no se reintenta", async (t) => {
    let llamada;
    t.mock.method(pool, "query", async (sql, params) => { llamada = { sql, params }; return { rows: [] }; });
    await marcarAdjuntoDiferido("media-uncertain", "REVIEW_REQUIRED");
    assert.match(llamada.sql, /media_status IN \('PROCESSING', 'DEFERRED'\)/);
    assert.equal(llamada.params[1], "REVIEW_REQUIRED");
});

// ── activarPausaHumana / enPausaHumana ──

test("activarPausaHumana: teléfono que no empieza en 55 -> no toca la DB", async (t) => {
    let llamadas = 0;
    t.mock.method(pool, "query", async () => { llamadas++; return { rows: [] }; });
    await activarPausaHumana("5352223344"); // número cubano, no brasileño
    assert.equal(llamadas, 0);
});

test("activarPausaHumana: sin teléfono -> no toca la DB", async (t) => {
    let llamadas = 0;
    t.mock.method(pool, "query", async () => { llamadas++; return { rows: [] }; });
    await activarPausaHumana(null);
    assert.equal(llamadas, 0);
});

test("activarPausaHumana: teléfono brasileño válido -> hace UPSERT en customers", async (t) => {
    _internos.ULTIMA_PAUSA_CACHE.clear();
    const llamadas = [];
    t.mock.method(pool, "query", async (sql, params) => { llamadas.push({ sql, params }); return { rows: [] }; });
    await activarPausaHumana("5511988887777");
    assert.equal(llamadas.length, 1);
    assert.match(llamadas[0].sql, /INSERT INTO customers/);
    assert.match(llamadas[0].sql, /ON CONFLICT \(phone\) DO UPDATE/);
    assert.equal(llamadas[0].params[0], "5511988887777");
});

test("activarPausaHumana: dos llamadas seguidas al mismo número -> la segunda NO vuelve a tocar la DB (debounce 60s)", async (t) => {
    _internos.ULTIMA_PAUSA_CACHE.clear();
    let llamadas = 0;
    t.mock.method(pool, "query", async () => { llamadas++; return { rows: [] }; });
    await activarPausaHumana("5511977776666");
    await activarPausaHumana("5511977776666");
    assert.equal(llamadas, 1);
});

test("activarPausaHumana: si pool.query falla, no revienta (deja pasar al bot)", async (t) => {
    t.mock.method(pool, "query", async () => { throw new Error("DB caída"); });
    _internos.ULTIMA_PAUSA_CACHE.clear();
    await assert.doesNotReject(() => activarPausaHumana("5511900000000"));
});

test("enPausaHumana: sin pausa_hasta en la fila -> false", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [{ pausa_hasta: null }] }));
    assert.equal(await enPausaHumana("5511988887777"), false);
});

test("enPausaHumana: pausa_hasta en el futuro -> true (bot silenciado)", async (t) => {
    const futuro = new Date(Date.now() + 5 * 60 * 1000);
    t.mock.method(pool, "query", async () => ({ rows: [{ pausa_hasta: futuro }] }));
    assert.equal(await enPausaHumana("5511988887777"), true);
});

test("enPausaHumana: pausa_hasta en el pasado -> false (ya se puede volver a hablar con el bot)", async (t) => {
    const pasado = new Date(Date.now() - 5 * 60 * 1000);
    t.mock.method(pool, "query", async () => ({ rows: [{ pausa_hasta: pasado }] }));
    assert.equal(await enPausaHumana("5511988887777"), false);
});

test("enPausaHumana: cliente inexistente (sin filas) -> false", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [] }));
    assert.equal(await enPausaHumana("5511900000000"), false);
});

test("enPausaHumana: si pool.query falla y NO hay evidencia de operador -> false (no bloquea a todos los clientes)", async (t) => {
    t.mock.method(pool, "query", async () => { throw new Error("DB caída"); });
    assert.equal(await enPausaHumana("5511900000000"), false);
});

test("enPausaHumana: sin teléfono -> false, no toca la DB", async (t) => {
    let llamadas = 0;
    t.mock.method(pool, "query", async () => { llamadas++; return { rows: [] }; });
    assert.equal(await enPausaHumana(null), false);
    assert.equal(llamadas, 0);
});

// ── Pausa humana con la base de datos fallando ──

test("operador escribe con la DB caída -> el bot queda silenciado para ese cliente igual", async (t) => {
    t.mock.method(pool, "query", async () => { throw new Error("DB caída"); });
    await activarPausaHumana("5511900001111");
    assert.equal(await enPausaHumana("5511900001111"), true);
    assert.equal(await enPausaHumana("5511900002222"), false, "un fallo aislado no silencia a otros clientes");
});

test("pausa leída de la DB y luego la DB falla -> se respeta la pausa conocida", async (t) => {
    const futuro = new Date(Date.now() + 5 * 60 * 1000);
    let fallar = false;
    t.mock.method(pool, "query", async () => { if (fallar) throw new Error("DB caída"); return { rows: [{ pausa_hasta: futuro }] }; });
    assert.equal(await enPausaHumana("5511900003333"), true);
    fallar = true;
    assert.equal(await enPausaHumana("5511900003333"), true);
});

test("pausa vencida pero intervención humana reciente + DB caída -> silenciado (conservador, por teléfono)", async (t) => {
    const ahora = Date.now();
    _internos.PAUSAS_CONOCIDAS.set("5511900004444", { activadaHasta: ahora - 60 * 1000, dbHasta: 0, humanoAt: ahora - 15 * 60 * 1000 });
    t.mock.method(pool, "query", async () => { throw new Error("DB caída"); });
    assert.equal(await enPausaHumana("5511900004444"), true);
});

test("intervención humana antigua (fuera de la gracia) + DB caída -> el bot vuelve a atender", async (t) => {
    const ahora = Date.now();
    _internos.PAUSAS_CONOCIDAS.set("5511900005555", { activadaHasta: ahora - 60 * 60 * 1000, dbHasta: 0, humanoAt: ahora - _internos.GRACIA_SIN_DB_MS - 1000 });
    t.mock.method(pool, "query", async () => { throw new Error("DB caída"); });
    assert.equal(await enPausaHumana("5511900005555"), false);
});

test("pausa vencida con la DB sana -> recuperación normal (el bot vuelve a responder)", async (t) => {
    t.mock.method(pool, "query", async (sql) => (/SELECT pausa_hasta/.test(sql) ? { rows: [{ pausa_hasta: new Date(Date.now() - 1000) }] } : { rows: [] }));
    await activarPausaHumana("5511900006666");
    _internos.PAUSAS_CONOCIDAS.set("5511900006666", { activadaHasta: Date.now() - 1000, dbHasta: 0, humanoAt: Date.now() - 11 * 60 * 1000 });
    assert.equal(await enPausaHumana("5511900006666"), false);
});

test("activarPausaHumana con DB caída no marca el debounce: el siguiente mensaje reintenta persistir", async (t) => {
    let escrituras = 0;
    t.mock.method(pool, "query", async () => { escrituras++; throw new Error("DB caída"); });
    await activarPausaHumana("5511900007777");
    await activarPausaHumana("5511900007777");
    assert.equal(escrituras, 2);
});

test("obtenerPausaHumanaHasta con DB caída -> pospone (fecha futura), nunca 'sin pausa'", async (t) => {
    t.mock.method(pool, "query", async () => { throw new Error("DB caída"); });
    const hasta = await obtenerPausaHumanaHasta("5511900008888");
    assert.ok(hasta instanceof Date && hasta.getTime() > Date.now());
});

test("obtenerPausaHumanaHasta con DB sana y sin pausa -> null (adjunto se procesa normal)", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [{ pausa_hasta: null }] }));
    assert.equal(await obtenerPausaHumanaHasta("5511900009999"), null);
});

test("pausa leída antes y la DB luego dice vencida -> manda la DB (sin pausa)", async (t) => {
    let hasta = new Date(Date.now() + 5 * 60 * 1000);
    t.mock.method(pool, "query", async () => ({ rows: [{ pausa_hasta: hasta }] }));
    assert.equal(await enPausaHumana("5511900001212"), true);
    hasta = new Date(Date.now() - 1000);
    assert.equal(await enPausaHumana("5511900001212"), false);
});

test("adjunto ya guardado como DEFERRED por la deduplicación cuenta como conservado (no falsa alarma)", async (t) => {
    const sqls = [];
    t.mock.method(pool, "query", async (sql, params) => {
        sqls.push(sql);
        if (/^\s*UPDATE webhook_events/.test(sql)) return { rows: [] }; // media_status ya no es NULL
        if (/SELECT 1 FROM webhook_events/.test(sql)) return { rows: [{ "?column?": 1 }] };
        return { rows: [] };
    });
    const datos = { phone: "5511988887777", payload: { mediaUrl: "https://media.test/proof.jpg", messageType: "image" } };
    assert.equal(await conservarAdjuntoSiPausado("media-ya-diferido", datos), true);
    assert.equal(sqls.length, 2);
});

test("adjunto no persistido en ninguna de las dos rutas sigue reportándose como no conservado", async (t) => {
    t.mock.method(pool, "query", async () => ({ rows: [] }));
    const datos = { phone: "5511988887777", payload: { mediaUrl: "https://media.test/proof.jpg", messageType: "image" } };
    assert.equal(await conservarAdjuntoSiPausado("media-perdido", datos), false);
});

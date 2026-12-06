"use strict";

// Ninguna modalidad puede producir un importe NaN, infinito, negativo, cero
// o indefinido: calcularConTasas devuelve null y los llamadores ya tratan
// null como "no se puede cotizar".
const test = require("node:test");
const assert = require("node:assert/strict");
const { calcularConTasas } = require("../src/services/calculator");

const TASAS = { brl_0: 90, brl_100: 100, brl_500: 110, brl_1000: 120, usd1: 6, usd2: 6.2, mlc: 5 };
const TIPOS = ["brl_cup", "usd_clasica", "usd_prepago", "usd_efectivo", "mlc"];
const total = r => r.cup ?? r.brl;

test("con tasas válidas todas las modalidades dan un total finito y positivo", () => {
    for (const tipo of TIPOS) {
        const r = calcularConTasas({ tipo, valor: 100, tasas: TASAS });
        assert.ok(r && Number.isFinite(total(r)) && total(r) > 0, tipo);
    }
});

test("monto inválido (0, negativo, NaN, Infinity, vacío) -> null en todas las modalidades", () => {
    for (const tipo of TIPOS)
        for (const valor of [0, -50, NaN, Infinity, undefined, null, "", "abc"])
            assert.equal(calcularConTasas({ tipo, valor, tasas: TASAS }), null, `${tipo} ${valor}`);
});

test("tasa ausente, cero, negativa o no numérica -> null (nunca R$NaN ni R$0)", () => {
    const campo = { brl_cup: ["brl_100"], usd_clasica: ["usd1"], usd_prepago: ["usd2"], usd_efectivo: ["usd1"], mlc: ["mlc"] };
    for (const tipo of TIPOS)
        for (const malo of [undefined, null, 0, -1, "x"])
            assert.equal(calcularConTasas({ tipo, valor: 100, tasas: { ...TASAS, [campo[tipo][0]]: malo } }), null, `${tipo} ${malo}`);
});

test("modalidad sin definir (tarjeta sin tipo, efectivo/tarjeta sin elegir) o desconocida -> null: nunca se asume la tasa de Prepago ni la de Clásica", () => {
    assert.equal(calcularConTasas({ tipo: "usd_pendiente_tipo", valor: 100, tasas: TASAS }), null);
    assert.equal(calcularConTasas({ tipo: "usd_pendiente_modalidad", valor: 100, tasas: TASAS }), null);
    assert.equal(calcularConTasas({ tipo: "otra", valor: 100, tasas: TASAS }), null);
});

test("importe que redondea a 0 -> null", () => {
    assert.equal(calcularConTasas({ tipo: "usd_clasica", valor: 0.1, tasas: TASAS }), null);
});

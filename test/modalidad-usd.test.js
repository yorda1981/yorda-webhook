"use strict";

// detectarModalidadUSD (reglas-bot.js): único reconocedor de efectivo /
// Clásica / Prepago / "tarjeta" sin tipo. Texto ya normalizado (norm).
const test = require("node:test");
const assert = require("node:assert/strict");
const { detectarModalidadUSD: d } = require("../src/services/reglas-bot");
const { norm } = require("../src/flows/shared");

const casos = {
    usd_clasica: ["150 usd classica", "150 usd clásica", "clasica", "clasico", "la clasicaa", "classic", "bpa", "bandec", "banco metropolitano", "tarjeta clasica"],
    usd_prepago: ["prepago", "pre pago", "pré-pago", "prepagada", "nauta", "internacional", "tarjeta prepago"],
    usd_efectivo: ["efectivo", "en efectivo", "efetivo", "cash", "en la mano", "em mãos", "quiero cambiar 100 usd"],
    tarjeta: ["para tarjeta", "tarjeta", "cartão", "pra cartao"],
    null: ["150 usd", "clasica o prepago", "efectivo o clasica", "hola"]
};

for (const [esperado, frases] of Object.entries(casos))
    for (const f of frases)
        test(`«${f}» -> ${esperado}`, () => assert.equal(d(norm(f)), esperado === "null" ? null : esperado));

test("estricto: 'cambiar'/'comprar' no significan efectivo en una respuesta", () => {
    assert.equal(d(norm("quiero cambiar el monto"), { estricto: true }), null);
    assert.equal(d(norm("en efectivo"), { estricto: true }), "usd_efectivo");
});

test("una señal débil de efectivo no gana a un tipo de tarjeta explícito", () => {
    assert.equal(d(norm("quiero comprar 100 usd para la clasica")), "usd_clasica");
});

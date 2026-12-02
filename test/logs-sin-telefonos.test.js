"use strict";

// Los registros de Railway no deben contener teléfonos completos de clientes:
// todo console.* que interpole un teléfono debe pasar por enmascararTelefono.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const PHONE_VARS = /\$\{\s*(?:[a-z]+\.)?(?:phone|phoneRaw|telefono|telefonoCliente|numero)\s*\}/;

function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? files(full) : entry.name.endsWith(".js") ? [full] : [];
    });
}

test("ningún console.* imprime un teléfono sin enmascarar", () => {
    const offenders = [];
    for (const file of [path.join(ROOT, "index.js"), ...files(path.join(ROOT, "src"))]) {
        fs.readFileSync(file, "utf8").split("\n").forEach((line, index) => {
            if (/console\.(log|error|warn|info)\(/.test(line) && PHONE_VARS.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${index + 1}`);
            }
        });
    }
    assert.deepEqual(offenders, []);
});

test("enmascararTelefono conserva solo los 4 últimos dígitos", () => {
    const { enmascararTelefono } = require("../src/utils/structured-logger");
    assert.equal(enmascararTelefono("5577911880810"), "***0810");
});

"use strict";

const pool = require("../../db");
const { guardarCliente, obtenerCliente, limpiarComprobantePendiente, archivarComprobantePendiente } = require("../services/customer-memory");
const { agregarOperacion, existeOperacionPendiente, obtenerPendienteCliente }     = require("../services/operations");
const { calcularOperacion, causaCalculoInvalido }                                  = require("../services/calculator");
const { enviarMensaje, enviarImagen }                                              = require("../services/zapi");
const crm                                                                          = require("../services/crm");
const commercialFunnel                                                             = require("../services/commercial-funnel");
const { esRecarga: esRecargaCliente, comprobanteStagingCaducado }                 = require("../services/reglas-bot");
const { enmascararTelefono } = require("../utils/structured-logger");
const {
    extraerIdentidadComprobante, calcularDestinatarioMatch, buscarOperacionPorIdentidad
} = require("../services/comprobante-identidad");

// Trae la descripción configurada para este tipo de recarga (la misma que se le
// muestra al cliente al elegir "Nacional"/"Internacional" en recarga-flow.js) —
// ahí es donde normalmente se especifica cuánto saldo entrega la recarga.
// Consulta directa a la tabla en vez de importar recarga-flow.js para evitar
// una dependencia circular (recarga-flow.js ya importa de este archivo).
async function leerDescripcionRecarga(tipoRecarga) {
    try {
        const r = await pool.query("SELECT descripcion, precio FROM recargas WHERE tipo = $1 LIMIT 1", [tipoRecarga]);
        return r.rows[0] || null;
    } catch (e) {
        console.error("❌ Error leyendo descripción de recarga:", e.message);
        return null;
    }
}

// Revalidación final de disponibilidad -- justo antes de crear la operación
// real (agregarOperacion), no solo al elegir la modalidad o mostrar el PIX.
// El cliente puede haber empezado el flujo cuando la modalidad estaba activa
// y haberla completado después de que el admin la desactivó o venció (fecha
// límite de Internacional) -- una modalidad desactivada/vencida NO puede
// crear una operación nueva solo porque el flujo arrancó antes. Consulta
// directa a `recargas` (mismo motivo que leerDescripcionRecarga: evitar el
// ciclo de imports con recarga-flow.js).
async function recargaSigueActiva(tipoRecarga) {
    try {
        const r = await pool.query(`
            SELECT 1 FROM recargas
            WHERE tipo = $1 AND activa = true
              AND (disponible_hasta IS NULL OR disponible_hasta >= NOW())
            LIMIT 1
        `, [tipoRecarga]);
        return r.rows.length > 0;
    } catch (e) {
        console.error("❌ Error revalidando disponibilidad de recarga:", e.message);
        return false;
    }
}
const {
    enviarSeguro, limpiarSesion, fmt, pick, pickL,
    getPIXKey, getPIXHolder, getPIXBank, getPIXImage, getAdminPhone,
    ESPERA_COMPROBANTE_ES, ESPERA_COMPROBANTE_PT, parseTarjetas, avisarCotizacionNoDisponible
} = require("./shared");
const { preguntarTipoUSD, preguntarModalidadUSD } = require("./cotizacion-flow");

// El PIX solo sale con un importe calculable. Modalidad USD sin definir ->
// se pregunta solo lo que falta (nunca se asume una tasa); tasa ausente o
// importe inválido -> se informa y se ofrece atención humana, sin PIX.
// null = se puede enviar el PIX.
async function bloqueoPIXPorImporte(phone, cliente, esEs) {
    const tipo = cliente?.tipo_favorito || "brl_cup";
    if (String(tipo).startsWith("recarga_")) return null;
    const monto = Number(cliente?.ultimo_monto);
    const lang = esEs ? "es" : "pt";
    if (tipo === "usd_pendiente_tipo") return await preguntarTipoUSD(phone, cliente?.nombre, monto, lang, esEs);
    if (tipo === "usd_pendiente_modalidad") return await preguntarModalidadUSD(phone, cliente?.nombre, monto, lang, esEs);
    if (await calcularOperacion({ tipo, valor: monto, nivelVip: Number(cliente?.nivel_vip || 0) })) return null;
    return await avisarCotizacionNoDisponible(phone, { nombre: cliente?.nombre, tipo, monto, lang,
        causa: await causaCalculoInvalido({ tipo, valor: monto }) });
}


// ─────────────────────────────────────────
// NOTIFICAR ADMIN
// ─────────────────────────────────────────

async function notificarAdmin(pushName, phone, monto, cup, banco, tarjeta, titular) {
    const adminPhone = getAdminPhone();
    if (!adminPhone) { console.warn("⚠️ ADMIN_PHONE no configurado"); return; }
    await enviarSeguro(adminPhone,
        `📥 *NUEVA OPERACIÓN*\n👤 ${pushName}\n📱 ${phone}\n💵 R$${monto} → ${fmt(cup)} CUP\n🏦 ${banco || "-"}\n💳 ${tarjeta || "-"}\n👤 ${titular || "-"}\n⏳ Pendiente`
    );
}

// ─────────────────────────────────────────
// ETIQUETAR EN WASCRIPT CRM
// ─────────────────────────────────────────

async function etiquetarNuevoPedido(phone) {
    const token = process.env.WASCRIPT_TOKEN;
    if (!token) return;
    try {
        await fetch(`https://api-whatsapp.wascript.com.br/api/modificar-etiquetas/${token}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ phone: [phone], actions: [{ labelId: "2", type: "add" }] })
        });
        console.log(`🏷️ Etiqueta agregada: ${enmascararTelefono(phone)}`);
    } catch (e) {
        console.error("❌ Wascript:", e.message);
    }
}

// ─────────────────────────────────────────
// ENVIAR PIX
// ─────────────────────────────────────────

async function enviarPIX(phone, cliente, esEs) {
    if (!cliente?.ultimo_monto || Number(cliente.ultimo_monto) <= 0) {
        const msg = esEs ? "Primero dime cuánto vas a enviar 😊" : "Primeiro me diz quanto vai enviar 😊";
        await enviarSeguro(phone, msg);
        return msg;
    }
    await commercialFunnel.marcarAceptacion(phone);
    // BUG VIEJO: comparaba contra "recarga_etecsa", pero el valor real que se guarda
    // (ver src/flows/recarga-flow.js) es "recarga_nacional" o "recarga_internacional" —
    // por eso esRecarga nunca daba true y las recargas se trataban como remesa normal.
    // Lógica en src/services/reglas-bot.js (probada en test/reglas-bot.test.js)
    const esRecarga = esRecargaCliente(cliente);
    if (!esRecarga && !cliente?.tarjeta && !cliente?.tarjeta_frecuente) {
        const msg = esEs
            ? "Solo me falta la tarjeta de destino 💳\n\nEnvíame una foto o los 16 dígitos."
            : "Só falta o cartão de destino 💳\n\nEnvie uma foto ou os 16 dígitos.";
        // Marca la pregunta pendiente para que, si el cliente ya tenía una
        // tarjeta_frecuente guardada de antes y responde solo "tarjeta", se
        // reutilice sin volver a pedirla (ver interpretarTarjetaPorPalabra
        // en reglas-bot.js). Si no hay ninguna guardada, no cambia nada.
        await guardarCliente({ phone, ultimaPregunta: "tarjeta_pendiente" });
        await enviarSeguro(phone, msg);
        return msg;
    }

    // Múltiples tarjetas → elegir cuál
    const tarjetas = parseTarjetas(cliente?.tarjetas).filter(t => /^\d{15,16}$/.test(t));
    if (!esRecarga && tarjetas.length > 1) {
        const opciones = tarjetas.map((t, i) => {
            const ultimos = t.slice(-4);
            const titular = cliente.titular_frecuente || "";
            return `${i + 1}️⃣ •••• ${ultimos}${titular ? " — " + titular.split(" ")[0] : ""}`;
        }).join("\n");
        const msg = `¿A cuál tarjeta envío hoy? 💳\n\n${opciones}`;
        // ultimasOpciones guarda los mismos números que se ofrecen (ya
        // filtrados a 15-16 dígitos) para poder interpretar "la primera"/
        // "la otra"/"esa" además del número -- ver interpretarSeleccionOpcion
        // en reglas-bot.js.
        await guardarCliente({
            phone, estado: "seleccionando_tarjeta", fechaEstado: new Date().toISOString(),
            ultimaPregunta: "seleccion_tarjeta", ultimasOpciones: tarjetas
        });
        await enviarSeguro(phone, msg);
        return msg;
    }

    // No preguntar lo que ya sabemos, pero tampoco reutilizar en silencio:
    // con UNA sola tarjeta frecuente conocida (no es el caso de "elegir
    // cuál" de arriba, ni el de un cliente que acaba de dar la tarjeta en
    // este mismo mensaje -- esos casos van directo a _enviarPIXFinal desde
    // otros lugares de openai.js), se confirma antes de reutilizarla. La
    // respuesta ("sí"/"esa tarjeta no"/"otra tarjeta") se resuelve en
    // openai.js. cliente?.ultima_pregunta ya marcada evita volver a
    // preguntar si esta función se llama de nuevo tras la confirmación.
    if (!esRecarga && tarjetas.length <= 1 && cliente?.tarjeta_frecuente &&
        cliente?.ultima_pregunta !== "confirmar_tarjeta_frecuente") {
        const ultimos4 = cliente.tarjeta_frecuente.slice(-4);
        const msg = esEs
            ? `¿Usamos nuevamente la tarjeta terminada en ${ultimos4}? 💳`
            : `Usamos novamente o cartão terminado em ${ultimos4}? 💳`;
        await guardarCliente({
            phone, ultimaPregunta: "confirmar_tarjeta_frecuente", ultimasOpciones: [cliente.tarjeta_frecuente]
        });
        await enviarSeguro(phone, msg);
        return msg;
    }

    return await _enviarPIXFinal(phone, cliente, esEs);
}

async function _enviarPIXFinal(phone, cliente, esEs) {
    const bloqueo = await bloqueoPIXPorImporte(phone, cliente, esEs);
    if (bloqueo !== null) return bloqueo;
    await commercialFunnel.marcarAceptacion(phone);
    const key = getPIXKey(); const holder = getPIXHolder();
    const bank = getPIXBank(); const img = getPIXImage();

    await commercialFunnel.iniciarEnvioPix(phone);
    const providerResults = [];
    let credentialAccepted = false;
    if (img) {
        const accepted = await enviarImagen(phone, img, "📲 Escanea el QR para pagar.").catch(() => false);
        providerResults.push(accepted);
        credentialAccepted = accepted === true;
    }
    if (key) {
        const accepted = await enviarSeguro(phone, key);
        providerResults.push(accepted);
        credentialAccepted = credentialAccepted || accepted === true;
    }
    if (holder) providerResults.push(await enviarSeguro(phone, `Titular: ${holder}${bank ? `\n🏦 ${bank}` : ""}`));
    providerResults.push(await enviarSeguro(phone, esEs
        ? "Después del pago envíame el comprobante 📎 y proceso tu envío enseguida 🚀"
        : "Após o pagamento envie o comprovante 📎 e processo imediatamente 🚀"
    ));
    await commercialFunnel.registrarPixProveedor(phone, credentialAccepted ? providerResults : [...providerResults, false]);
    await crm.onPIXEnviado(phone, esEs ? "es" : "pt");
    return key;
}

// ─────────────────────────────────────────
// RESPUESTA A COMPROBANTE DUPLICADO (mismo E2E/ID ya visto)
// ─────────────────────────────────────────

// Responde de forma NEUTRA al cliente (nunca revela nombre/teléfono/datos
// del cliente original) y, si la operación encontrada pertenece a OTRO
// teléfono, avisa al admin (auditoría de 7728e66, hallazgo I2) -- el E2E
// es global, así que dos teléfonos reclamando el mismo comprobante es una
// señal real (confusión o intento indebido) que el admin debe poder
// revisar, aun cuando el cliente que lo reenvía no se entera de nada.
async function responderComprobanteDuplicado(phone, operacionExistente, esEs) {
    // 'cerrada_administrativa': pago verificado, cerrada sin entrega comprobada.
    const yaProcesada = ["confirmada", "completada", "cerrada_administrativa"].includes(operacionExistente.status);
    const m = yaProcesada
        ? (esEs ? "Este comprobante ya corresponde a una operación procesada. ✅" : "Este comprovante já corresponde a uma operação processada. ✅")
        : (esEs ? "Ya tengo ese comprobante registrado 👍 Sigue pendiente de revisión." : "Já tenho esse comprovante registrado 👍 Continua pendente de revisão.");
    await enviarSeguro(phone, m);

    if (operacionExistente.phone && operacionExistente.phone !== phone) {
        const adminPhone = getAdminPhone();
        if (adminPhone) {
            await enviarSeguro(adminPhone,
                `⚠️ *COMPROBANTE REPETIDO DESDE OTRO TELÉFONO*\n\nEl mismo comprobante (operación #${operacionExistente.id}, originalmente de ${operacionExistente.phone}) fue presentado también por ${phone}.\n\nRevisar manualmente -- posible confusión o intento indebido.`
            );
        }
    }

    // Hallazgo residual (revisión final de esta corrección): este
    // comprobante YA quedó resuelto como duplicado (propio o de otro
    // teléfono) -- se limpia SOLO su staging de identidad en `customers`
    // para que no bloquee innecesariamente al próximo comprobante
    // realmente distinto que este mismo cliente mande después (ver I3).
    // Nunca toca estado/monto/tarjeta, y la operación real (si existe)
    // sigue intacta en `operations`.
    await limpiarComprobantePendiente(phone);
}

// ─────────────────────────────────────────
// INTENTAR COMPLETAR OPERACIÓN
// ─────────────────────────────────────────

async function intentarCompletarOperacion(phone, pushName, cliente, esEs) {
    if (!cliente) return false;
    const esRecarga        = esRecargaCliente(cliente);
    const tieneTarjeta     = !!(cliente.tarjeta || cliente.tarjeta_frecuente);
    const tieneComprobante = !!cliente.comprobante_pendiente;

    // Punto único de creación: un comprobante caducado nunca se adjunta
    // solo a un envío nuevo. Se conserva en staging para revisión manual.
    if (tieneComprobante && comprobanteStagingCaducado(cliente)) {
        await enviarSeguro(phone, esEs
            ? "Tengo un comprobante tuyo anterior que Yordanys va a revisar manualmente ✅\n\nSi este es un envío nuevo, cuando hagas el PIX envíame su comprobante 📎"
            : "Tenho um comprovante seu anterior que o Yordanys vai revisar manualmente ✅\n\nSe este é um envio novo, quando fizer o PIX me mande o comprovante 📎");
        await avisarAdminComprobanteCaducado(phone, cliente, "no se adjuntó a un envío nuevo");
        return true;
    }

    if (tieneTarjeta && tieneComprobante && !cliente.ultimo_monto) {
        const montoComp = Number(cliente.valor_comprobante);
        if (montoComp > 0) {
            await guardarCliente({ phone, monto: montoComp, tipo: cliente.tipo_favorito || "brl_cup" });
            const cli2 = await obtenerCliente(phone);
            return await intentarCompletarOperacion(phone, pushName, cli2, esEs);
        }
    }

    const tieneMonto = Number(cliente.ultimo_monto) > 0;

    if (tieneTarjeta && tieneComprobante && !cliente.tipo_favorito) {
        await guardarCliente({ phone, tipo: "brl_cup" });
        const cli2 = await obtenerCliente(phone);
        return await intentarCompletarOperacion(phone, pushName, cli2, esEs);
    }

    if (!tieneMonto || !tieneComprobante || (!tieneTarjeta && !esRecarga)) {
        if (!tieneMonto) {
            await enviarSeguro(phone, esEs ? "¿Cuánto vas a enviar? 😊" : "Quanto vai enviar? 😊");
            return false;
        }
        if (!tieneTarjeta && !esRecarga) {
            // Igual que en enviarPIX: marca la pregunta pendiente para poder
            // reutilizar una tarjeta_frecuente si el cliente responde "tarjeta".
            await guardarCliente({ phone, ultimaPregunta: "tarjeta_pendiente" });
            await enviarSeguro(phone, esEs
                ? "Solo me falta la tarjeta de destino 💳\n\nEnvíame foto o los 16 dígitos."
                : "Só falta o cartão 💳\n\nFoto ou 16 dígitos."
            );
            return false;
        }
        return false;
    }

    const yaExiste = await existeOperacionPendiente(phone, cliente.ultimo_monto);
    if (yaExiste) return true;

    // Red de seguridad adicional (la comprobación principal ya corrió en
    // procesarComprobante): si el comprobante llegó ANTES de que monto/
    // tarjeta estuvieran completos, esta función puede correr varios
    // mensajes después -- se revalida la identidad justo antes de crear la
    // fila real, por si en el medio ya se creó una operación con el mismo
    // E2E/ID de transacción (ver src/services/comprobante-identidad.js).
    if (cliente.comprobante_e2e || cliente.comprobante_transaccion_id) {
        const identidadStaged = cliente.comprobante_e2e
            ? { tipo: "e2e", columna: "comprobante_e2e", valor: cliente.comprobante_e2e }
            : { tipo: "transaccion_id", columna: "comprobante_transaccion_id", valor: cliente.comprobante_transaccion_id };
        const dup = await buscarOperacionPorIdentidad(identidadStaged);
        if (dup) {
            await responderComprobanteDuplicado(phone, dup, esEs);
            return true;
        }
    }

    // Revalidación de punta a punta (punto 5): justo antes de crear la
    // operación, se vuelve a comprobar que la modalidad de recarga sigue
    // activa y no venció -- el flujo pudo haber empezado cuando SÍ estaba
    // disponible. El comprobante ya recibido se PRESERVA (no se pierde ni se
    // completa una venta que ya no corresponde) y se ofrece la alternativa.
    if (esRecarga) {
        const tipoRecargaKey = String(cliente.tipo_favorito || "").replace("recarga_", "");
        const sigueActiva = await recargaSigueActiva(tipoRecargaKey);
        if (!sigueActiva) {
            await enviarSeguro(phone, esEs
                ? "Justo esa modalidad de recarga dejó de estar disponible mientras confirmábamos tu pago 😕 Tu comprobante quedó guardado -- dime si quieres otra modalidad o espera que Yordanys lo revise."
                : "Essa modalidade de recarga deixou de estar disponível enquanto confirmávamos seu pagamento 😕 Seu comprovante ficou salvo -- me diga se quer outra modalidade ou aguarde o Yordanys revisar."
            );
            const adminPhone = getAdminPhone();
            if (adminPhone) {
                await enviarSeguro(adminPhone,
                    `⚠️ *RECARGA VENCIDA/DESACTIVADA CON COMPROBANTE EN CURSO*\n\n${phone} envió comprobante para recarga "${tipoRecargaKey}" pero esa modalidad ya no está disponible. Comprobante preservado, sin operación creada -- revisar manualmente.`
                );
            }
            return true;
        }
    }

    const resultado = await calcularOperacion({ tipo: cliente.tipo_favorito, valor: cliente.ultimo_monto, nivelVip: Number(cliente.nivel_vip || 0) });

    // Sin importe calculable (tasa ausente, modalidad sin definir) no se crea
    // una operación con importe inválido: el comprobante queda guardado en
    // staging (no se llama limpiarSesion) para revisión manual del operador.
    if (!resultado && !esRecarga) {
        console.error(`❌ intentarCompletarOperacion: importe no calculable para ${enmascararTelefono(phone)} (tipo=${cliente.tipo_favorito}) -- comprobante preservado, sin operación.`);
        await avisarCotizacionNoDisponible(phone, { nombre: pushName || cliente.nombre, tipo: cliente.tipo_favorito, monto: cliente.ultimo_monto,
            lang: esEs ? "es" : "pt", contexto: "comprobante", causa: await causaCalculoInvalido({ tipo: cliente.tipo_favorito, valor: cliente.ultimo_monto }) });
        return true;
    }

    // C1 (auditoría 7728e66): comprobante_pendiente ya NO se pone en false
    // ANTES de saber si agregarOperacion() tuvo éxito -- si fallara, dejaría
    // el estado mintiendo ("ya no está pendiente" cuando en realidad nunca
    // se creó la operación). limpiarSesion() al final de esta función, en
    // el camino de éxito, ya lo deja en NULL -- no hace falta duplicarlo acá.
    const operacion = await agregarOperacion({
        phone,
        nombre:  pushName || cliente.nombre || "Cliente",
        monto:   cliente.ultimo_monto,
        cup:     resultado?.cup ?? resultado?.brl ?? 0,
        tarjeta: cliente.tarjeta || cliente.tarjeta_frecuente || "",
        titular: cliente.titular || cliente.titular_frecuente || "",
        banco:   cliente.banco_detectado || "",
        tipo:    cliente.tipo_favorito,
        comprobanteE2E:           cliente.comprobante_e2e || null,
        comprobanteTransaccionId: cliente.comprobante_transaccion_id || null,
        comprobanteDatos:         cliente.comprobante_datos || null,
        quoteId:                  cliente.current_quote_id || null
    });

    // C1 (auditoría 7728e66): agregarOperacion() puede devolver null por dos
    // motivos MUY distintos, y nunca se deben tratar igual:
    //   (a) una petición CONCURRENTE con el mismo E2E/ID ganó la carrera --
    //       el índice único de la migración 0012 rechazó nuestro INSERT.
    //       Se distingue re-consultando por identidad: si ahora SÍ existe
    //       una fila con nuestro mismo E2E/transacción, es (a) -- nunca se
    //       crea un duplicado, se responde según el estado REAL de esa fila
    //       (la que ganó), igual que cualquier otro reenvío.
    //   (b) un fallo real de persistencia (DB caída, timeout, etc.) -- en
    //       ese caso NUNCA se afirma que la operación quedó registrada. El
    //       staging (comprobante_pendiente/valor/identidad) se PRESERVA tal
    //       cual (no se llama limpiarSesion) para que un reintento futuro
    //       lo vuelva a intentar, y se deja registrado el error.
    if (!operacion) {
        if (cliente.comprobante_e2e || cliente.comprobante_transaccion_id) {
            const identidadStaged = cliente.comprobante_e2e
                ? { tipo: "e2e", columna: "comprobante_e2e", valor: cliente.comprobante_e2e }
                : { tipo: "transaccion_id", columna: "comprobante_transaccion_id", valor: cliente.comprobante_transaccion_id };
            const ganadora = await buscarOperacionPorIdentidad(identidadStaged);
            if (ganadora) {
                await responderComprobanteDuplicado(phone, ganadora, esEs);
                return true;
            }
        }

        // No hay reintento automático real -- el mensaje no debe prometer
        // uno. El comprobante queda guardado (staging preservado, no se
        // llamó limpiarSesion) y el cliente puede reenviarlo cuando quiera;
        // además se avisa al admin para seguimiento manual inmediato.
        console.error(`❌ intentarCompletarOperacion: agregarOperacion() devolvió null para ${enmascararTelefono(phone)} (monto=${cliente.ultimo_monto}) -- comprobante preservado en staging, NO se avisa como registrada.`);
        await enviarSeguro(phone, esEs
            ? "Tuvimos un problema técnico registrando tu comprobante 😕 Quedó guardado -- Yordanys lo va a revisar manualmente. Si quieres, puedes reenviarlo en un momento."
            : "Tivemos um problema técnico ao registrar seu comprovante 😕 Ficou salvo -- o Yordanys vai revisar manualmente. Se quiser, pode reenviar em instantes."
        );
        const adminPhone = getAdminPhone();
        if (adminPhone) {
            await enviarSeguro(adminPhone,
                `⚠️ *FALLO REGISTRANDO COMPROBANTE*\n\nNo se pudo crear la operación para ${phone} (monto R$${cliente.ultimo_monto}) por un error técnico. El comprobante quedó guardado -- revisar manualmente.`
            );
        }
        // true aquí NO significa "operación completada" -- significa "ya se
        // le respondió al cliente lo que corresponde, el caller (
        // procesarComprobante) no debe mandar además el genérico '¡Comprobante
        // recibido!' encima de un mensaje que ya explica el problema real.
        return true;
    }

    const opId      = `#${operacion.id} `;
    const tarjetaRaw = cliente.tarjeta || cliente.tarjeta_frecuente || "-";
    const tarjetaFmt = tarjetaRaw !== "-" ? tarjetaRaw.replace(/(.{4})/g, "$1 ").trim() : "-";

    const tipoOp   = cliente.tipo_favorito || "brl_cup";
    const totalBrl = resultado?.cup ?? resultado?.brl ?? 0;
    // Sin cálculo válido (tasa ausente o modalidad sin definir) nunca se
    // muestra "R$0"/"0 CUP": queda para revisión manual del operador.
    const porConfirmar = "por confirmar (revisión manual)";
    let lineasMonto;
    if (tipoOp.startsWith("recarga_")) {
        // Las recargas no tienen tasa/CUP — es un precio fijo de la tabla `recargas`,
        // no una operación de cambio. Antes esto caía al "else" de abajo y mostraba
        // "Recibe: 0 CUP", que no tiene sentido para una recarga.
        const tipoRecargaKey   = tipoOp.replace("recarga_", ""); // "nacional" | "internacional"
        const tipoRecargaLabel = tipoRecargaKey === "nacional" ? "Nacional" : "Internacional";
        const infoRecarga      = await leerDescripcionRecarga(tipoRecargaKey);
        const saldoTxt         = infoRecarga?.descripcion ? `\n\n📶 ${infoRecarga.descripcion}` : "";
        lineasMonto = `📱 Recarga ${tipoRecargaLabel}${saldoTxt}\n\n💵 Pagado: R$${cliente.ultimo_monto}`;
    } else if (tipoOp.startsWith("usd")) {
        lineasMonto = `🇨🇺 Recibe: ${cliente.ultimo_monto} USD\n\n💵 Paga: ${totalBrl > 0 ? `R$${fmt(totalBrl)}` : porConfirmar}`;
    } else if (tipoOp === "mlc") {
        lineasMonto = `🇨🇺 Recibe: ${cliente.ultimo_monto} MLC\n\n💵 Paga: ${totalBrl > 0 ? `R$${fmt(totalBrl)}` : porConfirmar}`;
    } else {
        lineasMonto = `💵 Enviado: R$${cliente.ultimo_monto}\n\n🇨🇺 Recibe: ${resultado?.cup > 0 ? `${fmt(resultado.cup)} CUP` : porConfirmar}`;
    }

    const msgOperacion = `📥 *OPERACIÓN ${opId}PENDIENTE*

👤 Cliente: ${pushName || cliente.nombre}

📱 Teléfono: ${phone}

${lineasMonto}

🏦 Banco: ${cliente.banco_detectado || "-"}

${esRecarga ? "📞 Número a recargar:" : "💳 Tarjeta:"}
${tarjetaFmt}

👤 Titular:
${cliente.titular || cliente.titular_frecuente || "-"}

⏳ Estado:
Pendiente de validación`;

    await enviarSeguro(phone, msgOperacion);

    // El destinatario del comprobante es una SEÑAL, no un bloqueo (ver
    // procesarComprobante) -- se agrega SOLO a la notificación del admin,
    // que es quien de verdad confirma manualmente. Al cliente no se le
    // alarma por algo que puede ser un simple falso positivo de OCR.
    // I5 (auditoría 7728e66): se incluye el nombre REALMENTE detectado por
    // OCR para que el admin pueda juzgar de un vistazo si es un error real
    // o solo una variante (acentos, apellido distinto, etc.) -- nunca se
    // inventa un nombre si no se pudo leer.
    const datosComp         = cliente.comprobante_datos || {};
    const destinatarioMatch = datosComp.destinatarioMatch;
    const avisoAdmin = destinatarioMatch === "diferente"
        ? `\n\n⚠️ Destinatario del comprobante NO coincide con el esperado${datosComp.destinatario ? ` (detectado: "${datosComp.destinatario}")` : " (nombre no legible)"} -- revisar antes de confirmar.`
        : "";

    const adminPhone = getAdminPhone();
    if (adminPhone) await enviarSeguro(adminPhone, msgOperacion + avisoAdmin);
    else console.warn("⚠️ ADMIN_PHONE no configurado");

    await etiquetarNuevoPedido(phone);
    await limpiarSesion(phone);
    return true;
}

// ─────────────────────────────────────────
// PROCESAR COMPROBANTE
// ─────────────────────────────────────────

// COMPROBANTE LEÍDO ≠ DINERO CONFIRMADO (ver src/services/comprobante-identidad.js):
// esta función EXTRAE, COMPARA, ASOCIA y DETECTA duplicados/inconsistencias --
// nunca confirma un pago ni completa la operación por sí sola. La ruta es la
// MISMA para imagen y PDF (ambas llaman aquí con el mismo shape de `datos`),
// así que la deduplicación y el chequeo de destinatario no se duplican entre
// canales.
async function avisarAdminComprobanteCaducado(phone, staging, accion) {
    const adminPhone = getAdminPhone();
    if (!adminPhone) return;
    const d = staging?.datos || staging?.comprobante_datos || {};
    const valor = staging?.valor ?? staging?.valor_comprobante;
    await enviarSeguro(adminPhone,
        `⚠️ *COMPROBANTE ANTERIOR SIN OPERACIÓN*\n\n📱 ${phone}\n💵 R$${valor ?? "-"} · PIX ${d.fecha || "-"} ${d.hora || ""}\n👤 ${d.pagador || "-"}\n\nCaducado (más de 2 h en espera): ${accion}. Conciliar con el extracto antes de registrarlo.`);
}

async function procesarComprobante(phone, pushName, cliente, datos, esEs) {
    // Un comprobante anterior caducado no se mezcla con este: se archiva
    // completo en audit_logs antes de guardar el nuevo. Si no se puede
    // archivar, no se pisa la evidencia y el nuevo queda para revisión manual.
    if (comprobanteStagingCaducado(cliente)) {
        const archivado = await archivarComprobantePendiente(phone, "reemplazado_por_comprobante_nuevo");
        if (archivado === false) {
            await enviarSeguro(phone, esEs
                ? "Recibido ✅\n\nTu comprobante será revisado manualmente en unos minutos."
                : "Recebido ✅\n\nSeu comprovante será revisado manualmente em alguns minutos.");
            await avisarAdminComprobanteCaducado(phone, cliente, "llegó otro comprobante y no se pudo archivar el anterior; revisar ambos en el chat");
            return "";
        }
        if (archivado) await avisarAdminComprobanteCaducado(phone, archivado, "archivado en audit_logs al llegar uno nuevo");
        cliente = await obtenerCliente(phone);
    }

    const identidad         = extraerIdentidadComprobante(datos);
    const destinatarioMatch = calcularDestinatarioMatch(datos);

    // 1) DEDUPLICACIÓN -- identidad fuerte primero (E2E, luego ID de
    // transacción). Dos comprobantes con identidad DISTINTA nunca se
    // consideran el mismo pago, aunque compartan monto/teléfono/fecha (caso
    // obligatorio: PIX A R$500 con E2E A y PIX B R$500 con E2E B son dos
    // pagos reales). Si hay identidad fuerte, esto REEMPLAZA el chequeo de
    // monto+ventana de abajo -- nunca corren los dos a la vez para el mismo
    // comprobante.
    if (identidad.tipo !== "fallback") {
        const opExistente = await buscarOperacionPorIdentidad(identidad);
        if (opExistente) {
            await responderComprobanteDuplicado(phone, opExistente, esEs);
            return "";
        }
    } else if (datos.valor && datos.fecha && datos.hora) {
        // FALLBACK sin cambios respecto a la fase anterior: solo corre
        // cuando NO se pudo leer ni E2E ni ID de transacción. Sigue siendo
        // una protección basada en monto + ventana de tiempo -- con su
        // limitación conocida y ya documentada (dos pagos legítimos del
        // mismo cliente y monto dentro de 2h podrían marcarse como
        // duplicado). No se tocó a propósito -- ver el reporte de la fase
        // de comprobantes para la decisión pendiente sobre esto.
        try {
            const dupCheck = await pool.query(`
                SELECT id FROM operations
                WHERE monto = $1
                AND created_at > NOW() - INTERVAL '24 hours'
                AND status != 'rechazada'
                LIMIT 1
            `, [Number(datos.valor)]);

            if (dupCheck.rows.length > 0) {
                const dupCliente = await pool.query(`
                    SELECT id FROM operations
                    WHERE phone = $1 AND monto = $2
                    AND created_at > NOW() - INTERVAL '2 hours'
                    LIMIT 1
                `, [phone, Number(datos.valor)]);

                if (dupCliente.rows.length > 0) {
                    await enviarSeguro(phone, "⚠️ Este comprobante ya fue procesado anteriormente.\n\nSi tienes alguna duda contacta a Yordanys. 😊");
                    return "";
                }
            }
        } catch (e) {
            console.error("❌ Error validando duplicado:", e.message);
        }
    }

    // 2) DESTINATARIO -- señal, nunca bloqueo automático (ver getPIXAliases()/
    // getPIXHolder() en src/flows/shared.js + src/config/env.js: ahí vive de
    // forma centralizada el nombre/alias esperado, nunca hardcodeado aquí).
    // "diferente" queda marcado para revisión manual del admin; "desconocido"
    // (ilegible) sigue como un comprobante pendiente normal, sin advertencia.
    let avisoDestinatario = "";
    if (destinatarioMatch === "diferente") {
        avisoDestinatario = esEs
            ? "\n\n⚠️ El destinatario del comprobante no coincide con el esperado — quedará marcado para revisión manual."
            : "\n\n⚠️ O destinatário do comprovante não coincide com o esperado — vai ficar marcado para revisão manual.";
    }

    // 3) I3 (auditoría 7728e66): si YA hay un comprobante DISTINTO en
    // staging que todavía no se convirtió en operación, NO lo pisamos en
    // silencio -- se detiene y se le pregunta al cliente cuál continuar.
    // Solo aplica cuando el que acaba de llegar tiene identidad fuerte y es
    // realmente distinta a la ya guardada -- si el nuevo NO tiene identidad
    // fuerte, el COALESCE de guardarCliente() ya preserva la vieja sin
    // tocarla (no hay nada que perder en ese caso). Prioridad: nunca perder
    // silenciosamente la identidad/datos del comprobante A.
    const yaHayOtroEnStaging = cliente?.comprobante_pendiente &&
        (cliente?.comprobante_e2e || cliente?.comprobante_transaccion_id) &&
        identidad.tipo !== "fallback" &&
        identidad.valor !== cliente?.comprobante_e2e &&
        identidad.valor !== cliente?.comprobante_transaccion_id;

    if (yaHayOtroEnStaging) {
        const m = esEs
            ? "Todavía tengo otro comprobante tuyo pendiente de revisión 🤔\n\n¿Este es un pago DIFERENTE o me equivoqué de comprobante? Si es nuevo, dime el monto para separarlo; si fue un error, dime \"olvida eso\" y seguimos con este."
            : "Ainda tenho outro comprovante seu pendente de revisão 🤔\n\nEste é um pagamento DIFERENTE ou foi engano? Se for novo, me diz o valor para separar; se foi erro, diz \"esquece isso\" e seguimos com este.";
        await enviarSeguro(phone, m);
        return "";
    }

    // El comprobante ya fue reconocido y superó la deduplicación. Solo se
    // guarda el hito del embudo; no confirma el pago ni cambia el flujo.
    await commercialFunnel.registrarComprobante(phone);

    // 4) Staging en `customers` -- sobrevive aunque falte monto/tarjeta
    // todavía (mismo patrón que comprobante_pendiente/valor_comprobante ya
    // usaban). Se traslada a `operations` recién cuando agregarOperacion()
    // corre en intentarCompletarOperacion(). Se guarda la identidad EFECTIVA
    // (identidad.valor -- ya sea el E2E o el compuesto banco::transacción,
    // ver hallazgo I1), no los valores crudos por separado, para que sea
    // exactamente lo mismo que se usará para deduplicar/crear la operación.
    await guardarCliente({
        phone,
        comprobantePendiente: true,
        valorComprobante: datos.valor ?? null,
        comprobanteE2E: identidad.tipo === "e2e" ? identidad.valor : null,
        comprobanteTransaccionId: identidad.tipo === "transaccion_id" ? identidad.valor : null,
        comprobanteDatos: {
            fecha: datos.fecha ?? null,
            hora: datos.hora ?? null,
            pagador: datos.pagador ?? null,
            destinatario: datos.destinatario ?? null,
            destinatarioMatch,
            bancoOrigen: datos.banco ?? null,
            transaccionIdRaw: identidad.transaccionId ?? null,
            recibidoAt: new Date().toISOString()
        },
        ...(datos.valor && !cliente.ultimo_monto && { monto: datos.valor })
    });

    const opPend = await obtenerPendienteCliente(phone);
    if (opPend && datos.valor &&
        Math.round(Number(datos.valor)) !== Math.round(Number(opPend.monto))
    ) {
        await enviarSeguro(phone,
            `⚠️ El comprobante es R$${datos.valor} pero la operación es R$${opPend.monto}.\n\nVerifica y reenvíalo.`
        );
        return "";
    }

    const clienteActualizado = await obtenerCliente(phone);
    const completado = await intentarCompletarOperacion(phone, pushName, clienteActualizado, esEs);

    if (!completado) {
        await enviarSeguro(phone, (esEs ? "¡Comprobante recibido! ✅" : "Comprovante recebido! ✅") + avisoDestinatario);
    }

    return "";
}

// ─────────────────────────────────────────
// GUARDAR TARJETA
// ─────────────────────────────────────────

async function guardarTarjeta(phone, num, titular, banco, cliente) {
    const arr = parseTarjetas(cliente?.tarjetas);
    if (!arr.includes(num)) arr.push(num);
    await guardarCliente({
        phone, tarjeta: num, titular: titular || "",
        bancoDetectado: banco || "", tarjeta_frecuente: num,
        titular_frecuente: titular || "", banco_detectado: banco || "",
        tarjetas: arr
    });
}

module.exports = {
    enviarPIX,
    _enviarPIXFinal,
    intentarCompletarOperacion,
    procesarComprobante,
    guardarTarjeta,
    notificarAdmin
};

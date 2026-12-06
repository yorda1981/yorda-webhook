"use strict";

const pool = require("../../../db");
const env = require("../../config/env");
const llmGateway = require("./llm");
const executionPackages = require("./recovery-execution-package");
const promotionCalculator = require("./promotion-calculator");
const referralEconomics = require("./referral-economics");
const customerAcquisition = require("../customer-acquisition");
const { conLockExclusivo } = require("../job-lock");
const { fechaSaoPaulo } = require("../../utils/timezone");

// Cada 6 h: el análisis usa ventanas de 24 h, 7 y 30 días. Revisarlo cada
// hora repetía la misma pregunta (en producción, 181 llamadas en 30 días sin
// ninguna decisión nueva) y agotaba el límite diario compartido con el
// Director y el marketero.
const REVIEW_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MIN_CHANGE_ADVANTAGE = 20;
const MIN_IMPACT_LEAD = 10;
const CHANGE_REASONS = new Set([
    "OPORTUNIDAD_SUPERIOR",
    "EVIDENCIA_INVALIDA",
    "NO_EJECUTABLE",
    "CAMBIO_MATERIAL"
]);

const DECISION_SYSTEM = `Eres el Director Comercial de YORDA, un servicio de remesas hacia Cuba.

Investiga la situación comercial y compara mecanismos distintos; puedes proponer cualquier estrategia apoyada en los hechos, no un catálogo cerrado. Evalúa expresamente estos cuatro candidatos: A) recuperación selectiva de cotizaciones con causa/oportunidad verificable; B) segunda transferencia de clientes de primera remesa; C) referidos con recompensa hipotética 1 % tras la primera remesa; D) mejora de conversión/proceso. No inventes elegibles: si solo hay conteos agregados, dilo.

Reglas:
1. Usa solo HECHOS con ids; cita los ids en cada estrategia. Distingue hechos de hipótesis y declara datos faltantes.
2. Compara impacto, viabilidad, riesgo, recursos y costos. No inventes importes, margen neto ni costos. Para compromisos económicos sin costos verificados marca requiereCompromisoEconomico=true, ejecutable=false y explica qué falta.
3. El margen aproximado del 5 % es una referencia no verificada, no una autorización para descontar. No inventes ofertas, urgencia, escasez ni beneficios.
3a. Si evalúas una promoción, utiliza solo los escenarios calculados con la tasa vigente incluidos en los hechos. Puedes comparar descuento sobre BRL con mejora porcentual sobre la tasa; no confundas ambos. El costo BRL de mejora es solo una equivalencia, y el margen restante es teórico mientras falten costos reales. No presentes rentabilidad como verificada ni hagas ejecutable una oferta económica sin costos netos comprobados.
4. Las estrategias pueden usar cualquier mecanismo comercial; los recursos disponibles describen integración, no limitan las ideas. Si falta una capacidad, declárala en capacidadesFaltantes y prepara lo que sí sea seguro.
5. Cada estrategia debe incluir preparación concreta y breve: pasos, material si aplica, criterio de destinatarios, métricas y costos conocidos. No envíes ni publiques.
6. Elige una única estrategia ganadora. Una idea creativa sin evidencia suficiente o imposible de ejecutar no debe ganar frente a una opción verificable.
7. Si existe una decisión vigente, protégela: una alternativa ligeramente mejor no la sustituye. Solo REEMPLAZAR por ventaja >=20/100 y mejora clara del impacto, o por EVIDENCIA_INVALIDA, NO_EJECUTABLE o CAMBIO_MATERIAL demostrados.
8. SIN_DECISION solo cuando no exista evidencia suficiente; aun así, devuelve las estrategias exploradas y qué información falta.
9. Usa el registro de métricas antes/después de la decisión vigente para aprender; las variaciones son señales observadas, no prueba causal de que la iniciativa las produjo.
10. Devuelve cuatro alternativas comparables para cubrir A, B, C y D (puedes añadir una quinta solo si hay otra oportunidad respaldada); incluye obligatoriamente referidos F19. Cada alternativa debe tener mecanismo sustancialmente distinto. Limita materiales a uno por alternativa y su contenido a 500 caracteres; los pasos a tres, cada uno <=160 caracteres. No dupliques en la respuesta los hechos completos.
11. Evalúa explícitamente el programa de referidos hipotético F19 frente a alternativas de otros mecanismos. La recompensa del 1 % solo se paga tras la primera remesa confirmada; no la recomiendes como activable si costos netos, beneficios acumulados, antifraude y método de entrega no están verificados y aprobados.
12. No inventes cantidades de clientes elegibles, conversiones, ventas, ingresos, costos o probabilidades. Los valores de impacto, viabilidad, riesgo y confianza son juicios cualitativos, no predicciones ni probabilidades. Si falta una base numérica, dilo.

Devuelve JSON conciso:
 {"accion":"CREAR|MANTENER|REEMPLAZAR|RETIRAR|SIN_DECISION","estrategiaElegidaId":"S1","alternativas":[{"id":"S1","nombre":"...","mecanismo":"...","problema":"...","evidenciaIds":["F1"],"causaProbable":"...","justificacion":"...","accionRecomendada":"...","resultadoEsperado":"...","impacto":0,"viabilidad":0,"riesgo":0,"confianza":0,"costo":{"tipo":"SIN_COSTO|OPERATIVO|ECONOMICO|DESCONOCIDO","estimacion":null,"baseVerificada":false,"explicacion":"..."},"oferta":{"tipo":"NINGUNA|DESCUENTO_TRANSFERENCIA|MEJORA_TASA","porcentaje":0|1|2},"requiereCompromisoEconomico":false,"ejecutable":true,"recursos":["..."],"pasos":["..."],"destinatarios":{"criterio":"...","basadoEnDatos":true},"materiales":[{"tipo":"biblioteca|whatsapp|bot|otro","titulo":"...","contenido":"..."}],"metricas":["remesas completadas", "ganancia neta"],"capacidadesFaltantes":[]}],"ventajaCambio":0,"motivoCambio":"OPORTUNIDAD_SUPERIOR|EVIDENCIA_INVALIDA|NO_EJECUTABLE|CAMBIO_MATERIAL|null","explicacionCambio":"..."}

RETIRAR solo es válido si la decisión vigente perdió validez o dejó de ser ejecutable.`;

const n = value => Number(value) || 0;
const round1 = value => Math.round(n(value) * 10) / 10;

async function collectCommercialSnapshot(db = pool) {
    const result = await db.query(`
        SELECT
            (SELECT COUNT(DISTINCT phone) FROM bot_inbound_messages
             WHERE recibido_at >= NOW() - INTERVAL '24 hours')::int AS conversaciones_24h,
            (SELECT COUNT(DISTINCT phone) / 7.0 FROM bot_inbound_messages
             WHERE recibido_at >= NOW() - INTERVAL '8 days'
               AND recibido_at < NOW() - INTERVAL '24 hours') AS conversaciones_media_7d,
            (SELECT COUNT(*) FROM customers
             WHERE fecha_cotizacion >= NOW() - INTERVAL '24 hours')::int AS cotizaciones_24h,
            (SELECT COUNT(*) / 7.0 FROM customers
             WHERE fecha_cotizacion >= NOW() - INTERVAL '8 days'
               AND fecha_cotizacion < NOW() - INTERVAL '24 hours') AS cotizaciones_media_7d,
            (SELECT COUNT(*) FROM customers
             WHERE estado_crm IN ('cotizado', 'esperando_pix')
               AND fecha_cotizacion >= NOW() - INTERVAL '48 hours')::int AS cotizaciones_sin_cierre_48h,
            -- Abandono real = cotización vencida (> 48 h) sin operación (ver
            -- derivarEstadoCRM en crm.js). Entró en abandono en los últimos
            -- 7 días si su cotización es de hace 2 a 9 días; updated_at no
            -- sirve, cambia con cualquier mensaje del cliente.
            (SELECT COUNT(*) FROM customers
             WHERE estado_crm = 'abandono'
               AND fecha_cotizacion >= NOW() - INTERVAL '9 days'
               AND fecha_cotizacion <  NOW() - INTERVAL '48 hours')::int AS abandonos_7d,
            (SELECT COUNT(*) FROM operations
             WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS operaciones_24h,
            (SELECT COUNT(*) / 7.0 FROM operations
             WHERE created_at >= NOW() - INTERVAL '8 days'
               AND created_at < NOW() - INTERVAL '24 hours') AS operaciones_media_7d,
            (SELECT COUNT(*) FROM operations
             WHERE completed_at >= NOW() - INTERVAL '24 hours'
               AND status = 'completada')::int AS remesas_24h,
            (SELECT COUNT(*) / 7.0 FROM operations
             WHERE completed_at >= NOW() - INTERVAL '8 days'
               AND completed_at < NOW() - INTERVAL '24 hours'
               AND status = 'completada') AS remesas_media_7d,
            (SELECT COUNT(*) FROM operations
             WHERE status = 'pendiente'
               AND created_at >= NOW() - INTERVAL '48 hours')::int AS operaciones_pendientes_48h,
            (SELECT miembros FROM community_snapshots ORDER BY tomada_at DESC LIMIT 1)::int AS miembros_grupo,
            (SELECT COUNT(*) FILTER (WHERE tipo = 'ALTA') FROM community_member_events
             WHERE ocurrido_at >= NOW() - INTERVAL '24 hours')::int AS altas_grupo_24h,
            (SELECT COUNT(*) FILTER (WHERE tipo = 'BAJA') FROM community_member_events
             WHERE ocurrido_at >= NOW() - INTERVAL '24 hours')::int AS bajas_grupo_24h,
            (SELECT COUNT(*) FROM content_publications
             WHERE estado = 'PUBLICADA' AND publicada_at >= NOW() - INTERVAL '7 days')::int AS publicaciones_7d,
            (SELECT COUNT(DISTINCT phone) FROM operations
             WHERE status = 'completada' AND completed_at >= NOW() - INTERVAL '30 days')::int AS clientes_con_remesa_30d,
            (SELECT COUNT(*) FROM customers WHERE cliente_frecuente = TRUE)::int AS clientes_frecuentes,
            (SELECT COUNT(*) FROM customers WHERE COALESCE(nivel_vip, 0) > 0)::int AS clientes_vip,
            (SELECT COALESCE(SUM(monto), 0) FROM operations
             WHERE status = 'completada' AND completed_at >= NOW() - INTERVAL '30 days') AS volumen_remesas_30d,
            (SELECT COUNT(*) FROM customers
             WHERE created_at >= NOW() - INTERVAL '30 days')::int AS clientes_nuevos_registrados_30d,
            (SELECT COUNT(DISTINCT o.phone) FROM operations o
             WHERE o.status = 'completada' AND o.completed_at >= NOW() - INTERVAL '30 days'
               AND NOT EXISTS (SELECT 1 FROM operations old WHERE old.phone = o.phone AND old.status = 'completada'
                               AND old.completed_at < o.completed_at))::int AS primeras_remesas_30d,
            (SELECT COUNT(DISTINCT o.phone) FROM operations o
             WHERE o.status = 'completada' AND o.completed_at >= NOW() - INTERVAL '30 days'
               AND EXISTS (SELECT 1 FROM operations old WHERE old.phone = o.phone AND old.status = 'completada'
                           AND old.completed_at < o.completed_at))::int AS clientes_recurrentes_30d,
            (SELECT COUNT(*) FROM customers c
             WHERE c.estado_crm IN ('cotizado','esperando_pix')
               AND c.fecha_cotizacion >= NOW() - INTERVAL '30 days')::int AS cotizaciones_abiertas_30d,
            (SELECT COUNT(*) FROM customers c
             WHERE c.estado_crm = 'esperando_pix'
               AND c.fecha_cotizacion >= NOW() - INTERVAL '30 days')::int AS abandonos_pix_30d,
            (SELECT COUNT(*) FROM customers c
             WHERE COALESCE(c.marketing_opt_out, FALSE) = FALSE
               AND COALESCE(c.cliente_frecuente, FALSE) = TRUE
               AND EXISTS (SELECT 1 FROM operations o WHERE o.phone = c.phone AND o.status = 'completada'
                           AND o.completed_at >= NOW() - INTERVAL '90 days')
               AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.phone = c.phone AND o.status IN ('pendiente','confirmada'))
               AND (c.pausa_hasta IS NULL OR c.pausa_hasta <= NOW()))::int AS clientes_frecuentes_sin_operacion_activa,
            (SELECT COUNT(*) FROM commercial_contact_events WHERE occurred_at >= NOW() - INTERVAL '30 days'
               AND provider_status = 'SENT')::int AS contactos_comerciales_enviados_30d,
            (SELECT COUNT(*) FROM commercial_contact_events WHERE occurred_at >= NOW() - INTERVAL '30 days'
               AND provider_status = 'SENT' AND response_status = 'REPLIED')::int AS contactos_con_respuesta_30d,
            (SELECT COUNT(*) FROM commercial_contact_events WHERE occurred_at >= NOW() - INTERVAL '30 days'
               AND response_status = 'DECLINED')::int AS contactos_rechazados_30d,
            (SELECT COUNT(DISTINCT phone) FROM commercial_contact_events WHERE occurred_at >= NOW() - INTERVAL '30 days'
               AND provider_status = 'SENT')::int AS clientes_contactados_30d,
            (SELECT COUNT(*) FROM commercial_contact_events WHERE occurred_at >= NOW() - INTERVAL '30 days'
               AND operation_id IS NOT NULL) ::int AS contactos_con_operacion_vinculada_30d,
            (SELECT MIN(occurred_at) FROM commercial_contact_events) AS memoria_contacto_desde,
            (SELECT COUNT(*) FROM operations WHERE status = 'completada'
               AND completed_at >= NOW() - INTERVAL '30 days' AND monto > 0)::int AS remesas_con_importe_30d,
            (SELECT updated_at FROM rates WHERE id = 1) AS tasas_actualizadas_at,
            FALSE AS costos_unitarios_disponibles,
            FALSE AS ganancia_neta_disponible,
            NOW() AS capturado_at
    `);
    const row = result.rows[0] || {};
    const [escenariosPromocion, referralSummary, secondTransferCandidates] = await Promise.all([
        promotionCalculator.getCurrentPromotionScenarios(db),
        customerAcquisition.getReferralSummary(db),
        customerAcquisition.getSecondTransferSummary(db)
    ]);
    const referral = referralEconomics.evaluateReferralEconomics({
        costsKnown: false, vipBenefitsKnown: !escenariosPromocion.beneficiosExistentesConCostoDesconocido
    });
    return {
        capturadoAt: row.capturado_at,
        conversaciones24h: n(row.conversaciones_24h),
        conversacionesMedia7d: round1(row.conversaciones_media_7d),
        cotizaciones24h: n(row.cotizaciones_24h),
        cotizacionesMedia7d: round1(row.cotizaciones_media_7d),
        cotizacionesSinCierre48h: n(row.cotizaciones_sin_cierre_48h),
        abandonos7d: n(row.abandonos_7d),
        operaciones24h: n(row.operaciones_24h),
        operacionesMedia7d: round1(row.operaciones_media_7d),
        remesas24h: n(row.remesas_24h),
        remesasMedia7d: round1(row.remesas_media_7d),
        operacionesPendientes48h: n(row.operaciones_pendientes_48h),
        miembrosGrupo: n(row.miembros_grupo),
        altasGrupo24h: n(row.altas_grupo_24h),
        bajasGrupo24h: n(row.bajas_grupo_24h),
        publicaciones7d: n(row.publicaciones_7d),
        clientesConRemesa30d: n(row.clientes_con_remesa_30d),
        clientesFrecuentes: n(row.clientes_frecuentes),
        clientesVip: n(row.clientes_vip),
        volumenRemesas30d: n(row.volumen_remesas_30d),
        funnel: {
            clientesNuevosRegistrados30d: n(row.clientes_nuevos_registrados_30d),
            primerasRemesas30d: n(row.primeras_remesas_30d),
            clientesRecurrentes30d: n(row.clientes_recurrentes_30d),
            cotizacionesAbiertas30d: n(row.cotizaciones_abiertas_30d),
            abandonosPix30d: n(row.abandonos_pix_30d),
            clientesFrecuentesSinOperacionActiva: n(row.clientes_frecuentes_sin_operacion_activa),
            remesasConImporte30d: n(row.remesas_con_importe_30d)
        },
        referralSummary: {
            vinculados: n(referralSummary.vinculados), esperandoPrimeraRemesa: n(referralSummary.esperando_primera_remesa),
            elegibles: n(referralSummary.elegibles), aprobadas: n(referralSummary.aprobadas),
            liquidadas: n(referralSummary.liquidadas), enRevision: n(referralSummary.en_revision),
            costoComprometidoBRL: n(referralSummary.costo_comprometido_brl)
        },
        secondTransferCandidates,
        contactOutcomes: {
            clientesContactados30d: n(row.clientes_contactados_30d),
            enviados30d: n(row.contactos_comerciales_enviados_30d),
            respuestas30d: n(row.contactos_con_respuesta_30d),
            rechazados30d: n(row.contactos_rechazados_30d),
            contactosConOperacionVinculada30d: n(row.contactos_con_operacion_vinculada_30d),
            memoriaDesde: row.memoria_contacto_desde || null,
            nota: "Una operación vinculada es una relación registrada, no atribución causal; no hay atribución incremental verificada."
        },
        tasasActualizadasAt: row.tasas_actualizadas_at || null,
        rentabilidad: { costosUnitariosDisponibles: false, gananciaNetaDisponible: false },
        escenariosPromocion,
        referralEconomics: referral
    };
}

function compactPromotionEvidence(context) {
    if (!context?.disponible) return `Sin cálculo promocional: ${context?.motivo || "no hay tasa vigente válida"}.`;
    const examples = (context.escenarios || []).filter(item => Number(item.nivelVip) === 0).slice(0, 3).map(item => {
        const discount1 = item.descuentos?.find(option => option.porcentaje === 1);
        const discount2 = item.descuentos?.find(option => option.porcentaje === 2);
        const rate1 = item.mejorasTasa?.find(option => option.porcentaje === 1);
        const rate2 = item.mejorasTasa?.find(option => option.porcentaje === 2);
        const money = value => value == null ? "pendiente" : Number(value).toFixed(2);
        return `BRL ${item.importeTransferenciaBRL}: normal ${item.normal.recibeCUP} CUP @${item.normal.tasa}; descuento 1/2% cuesta ${money(discount1?.costoBeneficioBRL)}/${money(discount2?.costoBeneficioBRL)} BRL; mejora de tasa 1/2% da ${rate1?.recibePromocionCUP}/${rate2?.recibePromocionCUP} CUP y costo equivalente ${money(rate1?.costoBeneficioBRL)}/${money(rate2?.costoBeneficioBRL)} BRL`;
    });
    return `Tasa vigente real (${context.updatedAt || "fecha no disponible"}), cálculo determinista nivel VIP 0: ${examples.join("; ")}. Costos equivalentes; margen 5 % y remanente son referencias brutas, nunca beneficio neto. Beneficios VIP existentes pueden acumularse; promociones no autorizadas.`;
}

function snapshotFacts(snapshot) {
    const referralCases = (snapshot.referralEconomics?.scenarios || []).slice(0, 3).map(item =>
        `${item.transferBRL}: recompensa ${item.rewardBRL} BRL; restante teórico ${item.remainingReferenceBRL} BRL`);
    return [
        { id: "F1", dato: `${snapshot.conversaciones24h} personas escribieron al bot en 24 h; media diaria anterior: ${snapshot.conversacionesMedia7d}.` },
        { id: "F2", dato: `${snapshot.cotizaciones24h} clientes cotizaron en 24 h; media diaria anterior: ${snapshot.cotizacionesMedia7d}.` },
        { id: "F3", dato: `${snapshot.cotizacionesSinCierre48h} cotizaciones de las últimas 48 h siguen en cotizado o esperando PIX.` },
        { id: "F4", dato: `${snapshot.abandonos7d} clientes entraron en abandono durante los últimos 7 días.` },
        { id: "F5", dato: `${snapshot.operaciones24h} operaciones se crearon en 24 h; media diaria anterior: ${snapshot.operacionesMedia7d}.` },
        { id: "F6", dato: `${snapshot.remesas24h} remesas se completaron en 24 h; media diaria anterior: ${snapshot.remesasMedia7d}.` },
        { id: "F7", dato: `${snapshot.operacionesPendientes48h} operaciones de las últimas 48 h siguen pendientes.` },
        { id: "F8", dato: `El grupo tiene ${snapshot.miembrosGrupo} miembros; en 24 h hubo ${snapshot.altasGrupo24h} altas y ${snapshot.bajasGrupo24h} bajas.` },
        { id: "F9", dato: `Se publicaron ${snapshot.publicaciones7d} contenidos durante los últimos 7 días.` },
        { id: "F10", dato: `Las tasas vigentes se actualizaron por última vez en ${snapshot.tasasActualizadasAt || "fecha no disponible"}.` },
        { id: "F11", dato: `${snapshot.clientesConRemesa30d} clientes completaron al menos una remesa en 30 días; ${snapshot.clientesFrecuentes} están marcados como frecuentes y ${snapshot.clientesVip} tienen nivel VIP.` },
        { id: "F12", dato: `El volumen monetario registrado en remesas completadas durante 30 días es ${snapshot.volumenRemesas30d}; es volumen transaccionado, no ganancia.` },
        { id: "F13", dato: `No existe información suficiente de costos unitarios ni ganancia neta por operación; no se puede verificar la rentabilidad de promociones.` },
        { id: "F14", dato: compactPromotionEvidence(snapshot.escenariosPromocion) },
        { id: "F15", dato: `Últimos 30 días: ${snapshot.funnel?.clientesNuevosRegistrados30d || 0} registros de clientes; ${snapshot.funnel?.primerasRemesas30d || 0} primeras remesas observables y ${snapshot.funnel?.clientesRecurrentes30d || 0} clientes con remesas recurrentes. El registro de cliente no equivale necesariamente a captación atribuible.` },
        { id: "F16", dato: `Embudo: ${snapshot.funnel?.cotizacionesAbiertas30d || 0} clientes en estado cotizado/esperando PIX en 30 días; ${snapshot.funnel?.abandonosPix30d || 0} esperando PIX. Es estado actual de CRM, no una cohorte de conversión completa.` },
        { id: "F17", dato: `Memoria de contactos disponible desde ${snapshot.contactOutcomes?.memoriaDesde || "sin eventos históricos verificables"}. En los últimos 30 días registrados: ${snapshot.contactOutcomes?.clientesContactados30d || 0} clientes, ${snapshot.contactOutcomes?.enviados30d || 0} envíos confirmados, ${snapshot.contactOutcomes?.respuestas30d || 0} respuestas, ${snapshot.contactOutcomes?.rechazados30d || 0} rechazos y ${snapshot.contactOutcomes?.contactosConOperacionVinculada30d || 0} contactos con operación vinculada. El historial anterior no se reconstruyó; asociación no prueba causalidad.` },
        { id: "F18", dato: `Hay ${snapshot.funnel?.clientesFrecuentesSinOperacionActiva || 0} clientes frecuentes con remesa en 90 días, sin operación activa y sin bloqueo CRM identificable; es un universo potencial, no autorización ni evidencia de que quieran recibir una campaña.` },
        { id: "F19", dato: `Referidos: recompensa hipotética 1 % solo tras primera remesa confirmada. Sensibilidad aritmética (importe BRL; recompensa; restante tras margen bruto referencial 5 %, antes de otros costos): ${referralCases.join(" | ") || "no calculable"}. No es beneficio neto ni previsión. Costos, acumulación VIP, antifraude e identidad/método de pago faltan; no autorizado. Sin datos de referidos históricos, no se justifican escenarios de conversión conservador/central/optimista.` },
        { id: "F20", dato: `A Recuperación: ${snapshot.cotizacionesSinCierre48h} cotizaciones sin cierre en 48 h y ${snapshot.abandonos7d} estados CRM abandono en 7 días. Conteos pueden solaparse; elegibilidad comercial individual no consultada en este resumen.` },
        { id: "F21", dato: `B Segunda transferencia: ${snapshot.funnel?.primerasRemesas30d || 0} primeras remesas observadas en 30 días; no hay cohorte de maduración/frecuencia suficiente para predecir recurrencia ni lista elegible verificada.` },
        { id: "F22", dato: `C Referidos: ${snapshot.clientesConRemesa30d} clientes completaron remesas en 30 días; no hay indicador que verifique quién acepta recomendar. Cifra es universo observado, no destinatarios elegibles.` },
        { id: "F23", dato: `D Conversión/proceso: ${snapshot.funnel?.cotizacionesAbiertas30d || 0} clientes están hoy cotizado/esperando PIX, de ellos ${snapshot.funnel?.abandonosPix30d || 0} esperando PIX; ${snapshot.operacionesPendientes48h} operaciones recientes siguen pendientes. Estados no prueban fricción ni permiten atribuir una causa.` },
        { id: "F24", dato: `Referidos operativos: ${snapshot.referralSummary?.vinculados || 0} vinculados; ${snapshot.referralSummary?.esperandoPrimeraRemesa || 0} esperan primera remesa; ${snapshot.referralSummary?.elegibles || 0} elegibles; ${snapshot.referralSummary?.aprobadas || 0} aprobados; ${snapshot.referralSummary?.liquidadas || 0} liquidados; ${snapshot.referralSummary?.enRevision || 0} en revisión. Compromisos registrados: BRL ${snapshot.referralSummary?.costoComprometidoBRL || 0}; no representa ganancia neta. Programa sujeto a autorización.` },
        { id: "F25", dato: `Segunda remesa: ${snapshot.secondTransferCandidates || 0} candidatos actuales cumplen ventana 7–45 días, exactamente una remesa completada e interés posterior verificable; se excluyen opt-out, bloqueo, pausa, operación activa y contacto comercial de los últimos 14 días. Candidato no equivale a autorización de contacto ni a conversión.` }
    ];
}

function buildDecisionContext(facts, current, executionFeedback) {
    const latestObservation = current?.snapshot?.observacionesResultado?.slice(-1)[0] || null;
    const selected = current?.snapshot?.estrategiaElegida || null;
    return JSON.stringify({
        hechos: facts,
        decisionVigente: current ? {
            id: current.id, estado: current.estado, decision: current.decision, problema: current.problema,
            evidenciaIds: (current.evidencia || []).map(item => item.id).filter(Boolean),
            impacto: current.impacto, confianza: current.confianza,
            estrategia: selected ? { id: selected.id, nombre: selected.nombre, mecanismo: selected.mecanismo } : null,
            ultimaObservacion: latestObservation ? { metricas: latestObservation.metricas, variacionDesdeDecision: latestObservation.variacionDesdeDecision } : null
        } : null,
        señalesOperador: {
            paquete: executionFeedback?.estado || null,
            tipos: (executionFeedback?.señalesOperador || []).map(signal => ({ tipo: signal.tipo, campos: signal.campos || [] })).slice(-5),
            ejecucion: executionFeedback?.remesasOContactosEjecutados ?? null,
            activosBiblioteca: executionFeedback?.activosBibliotecaCreados?.length || 0
        }
    });
}

function mapDecision(row) {
    if (!row) return null;
    return {
        id: Number(row.id), estado: row.estado, decision: row.decision, problema: row.problema,
        evidencia: Array.isArray(row.evidencia) ? row.evidencia : [],
        justificacion: row.justificacion, accionRecomendada: row.accion_recomendada,
        resultadoEsperado: row.resultado_esperado, impacto: Number(row.impacto),
        confianza: Number(row.confianza), sustituyeId: row.sustituye_id ? Number(row.sustituye_id) : null,
        motivoCambio: row.motivo_cambio || null, explicacionCambio: row.explicacion_cambio || null,
        alternativas: Array.isArray(row.snapshot?.alternativas) ? row.snapshot.alternativas : [],
        estrategiaElegida: row.snapshot?.estrategiaElegida || null,
        snapshot: row.snapshot || {},
        creadaAt: row.creada_at, evaluadaAt: row.evaluada_at, cerradaAt: row.cerrada_at
    };
}

async function getBestDecision(db = pool) {
    const result = await db.query("SELECT * FROM director_decisions WHERE estado = 'VIGENTE' ORDER BY id DESC LIMIT 1");
    return mapDecision(result.rows[0]);
}

const clean = (value, max = 1200) => String(value || "").trim().slice(0, max);
const score = value => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));

function mechanismsAreDistinct(alternatives) {
    const stopWords = new Set(["para", "con", "por", "del", "las", "los", "una", "uno", "desde", "mediante", "sobre", "the", "and"]);
    const tokens = alternatives.map(item => new Set(clean(item.mecanismo, 240).toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[a-z0-9]+/g)
        ?.filter(token => token.length > 2 && !stopWords.has(token)) || []));
    for (let i = 0; i < tokens.length; i += 1) {
        for (let j = i + 1; j < tokens.length; j += 1) {
            const union = new Set([...tokens[i], ...tokens[j]]);
            const intersection = [...tokens[i]].filter(token => tokens[j].has(token)).length;
            if (!union.size || intersection / union.size >= 0.65) return false;
        }
    }
    return true;
}

function referralCandidateEvaluated(alternatives) {
    return alternatives.some(item => item.evidencia.some(fact => fact.id === "F19")
        && /referid|recomendaci[oó]n/.test(`${item.nombre} ${item.mecanismo} ${item.accionRecomendada}`.toLowerCase())
        && /1\s?%|uno por ciento|recompensa/.test(`${item.nombre} ${item.accionRecomendada}`.toLowerCase()));
}

function referralAction(text) {
    return /referid|recomendaci[oó]n/.test(String(text || "").toLowerCase());
}

function prepareMandatoryComparison(data, facts, referralContext = null) {
    const alternatives = (Array.isArray(data?.alternativas) ? data.alternativas : []).map(item => ({ ...item }));
    const evidenceSet = new Set(facts.map(fact => fact.id));
    const selectedId = String(data?.estrategiaElegidaId || "");
    const recoveryLike = item => {
        const text = `${item?.nombre || ""} ${item?.mecanismo || ""} ${item?.accionRecomendada || ""}`.toLowerCase();
        const ids = Array.isArray(item?.evidenciaIds) ? item.evidenciaIds : [];
        return ids.includes("F20") || (ids.includes("F4") && /aband|reactiv|recuper|seguimiento/.test(text));
    };
    const recovery = alternatives.filter(recoveryLike);
    if (recovery.length > 1 && evidenceSet.has("F20")) {
        // Keep the selected/current recovery mechanism and attach the matching
        // aggregate evidence; remove its near-duplicate quote-followup variant.
        const keep = recovery.find(item => String(item.id) === selectedId) || recovery[0];
        keep.evidenciaIds = [...new Set([...(keep.evidenciaIds || []), "F20"] )];
        for (let index = alternatives.length - 1; index >= 0; index -= 1) {
            if (recoveryLike(alternatives[index]) && alternatives[index] !== keep) alternatives.splice(index, 1);
        }
    }

    const validReferralCandidate = alternatives.some(item => referralAction(`${item?.nombre || ""} ${item?.mecanismo || ""}`)
        && (Array.isArray(item?.evidenciaIds) ? item.evidenciaIds : []).includes("F19")
        && /1\s?%|uno por ciento/.test(String(item?.accionRecomendada || "")));
    if (evidenceSet.has("F19") && !validReferralCandidate) {
        const index = alternatives.findIndex(item => referralAction(`${item?.nombre || ""} ${item?.mecanismo || ""}`));
        const scenario = referralContext || referralEconomics.evaluateReferralEconomics();
        const sampleCosts = (scenario.scenarios || []).slice(0, 3)
            .map(item => `R$${item.transferBRL}: recompensa R$${item.rewardBRL}, restante teórico R$${item.remainingReferenceBRL} antes de costos`)
            .join("; ");
        const missing = scenario.missing || [];
        const referralAlternative = {
            ...(index >= 0 ? alternatives[index] : {}),
            id: index >= 0 ? (alternatives[index].id || "S_REFERIDOS") : "S_REFERIDOS",
            nombre: index >= 0 ? (alternatives[index].nombre || "Programa de referidos") : "Programa de referidos (candidato F19)",
            mecanismo: index >= 0 ? alternatives[index].mecanismo : "Captación por recomendación verificada; recompensa solo después de la primera remesa",
            evidenciaIds: [...new Set([...(index >= 0 && Array.isArray(alternatives[index].evidenciaIds) ? alternatives[index].evidenciaIds : []), "F19"])],
            accionRecomendada: `Evaluar una recompensa del 1 % del importe de la primera remesa completada, una sola vez por cliente referido; no activar ni pagar hasta validar costos netos, beneficios acumulados, antifraude, identidad y método de entrega. ${sampleCosts}`,
            resultadoEsperado: "Captación incremental posible; no cuantificable sin historial de referidos y atribución.",
            impacto: index >= 0 ? alternatives[index].impacto : null,
            viabilidad: index >= 0 ? alternatives[index].viabilidad : null,
            riesgo: index >= 0 ? alternatives[index].riesgo : null,
            confianza: index >= 0 ? alternatives[index].confianza : null,
            costo: { tipo: "ECONOMICO", estimacion: null, baseVerificada: false,
                explicacion: `Costo unitario calculado: ${sampleCosts}. El 5 % es margen bruto de referencia; ganancia neta y costos efectivos desconocidos.` },
            requiereCompromisoEconomico: true, ejecutable: false,
            destinatarios: { criterio: "Clientes recomendadores no identificados ni verificados.", basadoEnDatos: false },
            capacidadesFaltantes: [...new Set([...(index >= 0 ? alternatives[index].capacidadesFaltantes || [] : []), ...missing,
                "Aprobación expresa requerida; no hay enrolamiento ni pago automático."])],
            metricas: ["Nuevos clientes con primera remesa confirmada", "Recompensas devengadas una sola vez", "Margen neto tras todos los costos"]
        };
        if (index >= 0) alternatives[index] = referralAlternative;
        else alternatives.push(referralAlternative);
    }
    return { ...data, alternativas: alternatives };
}

function opportunityCoverageValid(alternatives, facts) {
    const factIds = new Set(facts.map(fact => fact.id));
    if (!["F19", "F20", "F21", "F23"].every(id => factIds.has(id))) return true;
    const covered = new Set(alternatives.flatMap(item => item.evidencia.map(fact => fact.id)));
    return ["F19", "F20", "F21", "F23"].every(id => covered.has(id));
}

function commercialOutcomeMetrics(snapshot) {
    return {
        conversaciones24h: snapshot.conversaciones24h,
        cotizaciones24h: snapshot.cotizaciones24h,
        remesasCompletadas24h: snapshot.remesas24h,
        remesasCompletadas30d: snapshot.clientesConRemesa30d,
        volumenRemesas30d: snapshot.volumenRemesas30d
    };
}

function withOutcomeObservation(snapshot, current = null, alternatives = [], selectedStrategy = null) {
    const currentMetrics = commercialOutcomeMetrics(snapshot);
    const base = current?.snapshot?.metricasBase || currentMetrics;
    const previous = current?.snapshot?.observacionesResultado || [];
    const deltas = Object.fromEntries(["conversaciones24h", "cotizaciones24h", "remesasCompletadas24h"]
        .map(key => [key, n(currentMetrics[key]) - n(base[key])]));
    const observation = { capturadoAt: snapshot.capturadoAt || new Date().toISOString(), metricas: currentMetrics, variacionDesdeDecision: deltas,
        nota: "Cambio observado respecto al inicio; no atribuye causalidad a la estrategia." };
    return { ...snapshot, alternativas: alternatives, estrategiaElegida: selectedStrategy,
        metricasBase: base, observacionesResultado: [...previous, observation].slice(-24) };
}

function normalizeProposal(data, facts, promotionContext = null) {
    const action = String(data?.accion || "").toUpperCase();
    const evidenceIds = [...new Set(Array.isArray(data?.evidenciaIds) ? data.evidenciaIds.map(String) : [])];
    const factMap = new Map(facts.map(fact => [fact.id, fact]));
    const evidence = evidenceIds.map(id => factMap.get(id)).filter(Boolean);
    const alternatives = (Array.isArray(data?.alternativas) ? data.alternativas : []).slice(0, 5).map((item, index) => {
        const ids = [...new Set(Array.isArray(item?.evidenciaIds) ? item.evidenciaIds.map(String) : [])];
        const referralCandidate = factMap.has("F19") && referralAction(`${item?.nombre || ""} ${item?.mecanismo || ""}`);
        if (referralCandidate && !ids.includes("F19")) ids.push("F19");
        const evidence = ids.map(id => factMap.get(id)).filter(Boolean);
        const costType = ["SIN_COSTO", "OPERATIVO", "ECONOMICO", "DESCONOCIDO"].includes(item?.costo?.tipo)
            ? item.costo.tipo : "DESCONOCIDO";
        // No hay una fuente estructurada de costos en los datos actuales. Una
        // afirmación del modelo o una cita de actividad comercial no verifica un costo.
        const verifiedCost = false;
        const strategyText = [item?.nombre, item?.accionRecomendada, item?.justificacion,
            ...(Array.isArray(item?.pasos) ? item.pasos : []),
            ...(Array.isArray(item?.materiales) ? item.materiales.map(material => `${material?.titulo || ""} ${material?.contenido || ""}`) : [])]
            .join(" ");
        const economicLanguage = /\b(descuento|bono|bonificación|tasa preferencial|entrega gratis|gratis|crédito|cashback|incentivo|premio|regalo|recompensa|comisión|comissao|cash\s?back|cup[oó]n|promoção|promoción económica)\b|(?:R\$|\$)\s?\d/i.test(strategyText);
        const requiresMoney = Boolean(item?.requiereCompromisoEconomico) || economicLanguage || costType === "ECONOMICO";
        const offerType = ["DESCUENTO_TRANSFERENCIA", "MEJORA_TASA"].includes(String(item?.oferta?.tipo || "").toUpperCase())
            ? String(item.oferta.tipo).toUpperCase() : "NINGUNA";
        const offerPercent = [1, 2].includes(Number(item?.oferta?.porcentaje)) ? Number(item.oferta.porcentaje) : 0;
        const offer = offerType === "NINGUNA" ? null : { tipo: offerType, porcentaje: offerPercent };
        const isReferralCandidate = evidence.some(fact => fact.id === "F19") && referralAction(`${item?.nombre || ""} ${item?.mecanismo || ""}`);
        const referralUnitCases = isReferralCandidate ? referralEconomics.evaluateReferralEconomics().scenarios.slice(0, 3) : null;
        const promotionScenarios = offer ? (promotionCalculator.findOfferScenario(promotionContext, offer) || []) : [];
        const isRateOffer = Boolean(offer);
        const promotionCostEstimate = promotionScenarios.length
            ? promotionScenarios.map(scenario => ({ transferenciaBRL: scenario.importeTransferenciaBRL, costoBeneficioBRL: scenario.costoBeneficioBRL,
                margenReferenciaRestanteBRL: scenario.margenReferenciaRestanteBRL, margenReferenciaRestantePct: scenario.margenReferenciaRestantePct })) : null;
        const costPenalty = costType === "SIN_COSTO" ? 0
            : costType === "OPERATIVO" ? 8
                : verifiedCost ? 12 : 22;
        const resultExpectation = clean(item?.resultadoEsperado, 600);
        const hasUnsupportedForecast = /(?:\b\d+(?:[.,]\d+)?\s?%|(?:R\$|\$|BRL|USD|CUP)\s?\d|\b\d+\s+(?:clientes|remesas|transferencias|conversiones|ventas|cotizaciones))/i.test(resultExpectation);
        const targetCriteria = clean(item?.destinatarios?.criterio, 300);
        const strategy = {
            id: clean(item?.id, 12) || `S${index + 1}`,
            nombre: clean(item?.nombre, 180), mecanismo: clean(item?.mecanismo, 240),
            problema: clean(item?.problema, 600), evidencia: evidence, causaProbable: clean(item?.causaProbable, 600),
            justificacion: clean(item?.justificacion, 800), accionRecomendada: clean(item?.accionRecomendada, 1000),
            resultadoEsperado: hasUnsupportedForecast ? "Mejora comercial posible, no cuantificable sin una prueba y atribución suficientes." : resultExpectation,
            impacto: score(item?.impacto), viabilidad: score(item?.viabilidad), riesgo: score(item?.riesgo),
            confianza: score(item?.confianza), costo: {
                tipo: isRateOffer ? "ECONOMICO" : costType,
                estimacion: verifiedCost ? Number(item.costo.estimacion) : isReferralCandidate
                    ? { tipo: "SENSIBILIDAD_UNITARIA_NO_PREVISION", escenarios: referralUnitCases, gananciaNetaVerificada: false }
                    : promotionCostEstimate,
                baseVerificada: verifiedCost, explicacion: isReferralCandidate
                    ? clean(item?.costo?.explicacion, 800)
                    : isRateOffer
                    ? (promotionCostEstimate ? "Estimación del beneficio calculada con la tasa vigente; no es costo neto de liquidación. El margen restante usa la referencia no verificada del 5 %." : "Cálculo pendiente: no hay una tasa diaria vigente válida.")
                    : clean(item?.costo?.explicacion, 400)
            },
            gananciaIncremental: { estado: "NO_ESTIMABLE", estimacionBRL: null,
                motivo: "No hay atribución incremental ni costos netos suficientes para calcular ganancia." },
            oferta: offer,
            simulacionPromocion: promotionScenarios,
            requiereCompromisoEconomico: requiresMoney || isRateOffer,
            penalizacionCosto: costPenalty,
            ejecutable: Boolean(item?.ejecutable) && !requiresMoney,
            recursos: (Array.isArray(item?.recursos) ? item.recursos : []).map(value => clean(value, 120)).filter(Boolean).slice(0, 5),
            pasos: (Array.isArray(item?.pasos) ? item.pasos : []).map(value => clean(value, 160)).filter(Boolean).slice(0, 3),
            destinatarios: { criterio: targetCriteria ? `${targetCriteria} La lista individual y su elegibilidad no se verificaron.` : "No hay destinatarios individuales verificados; solo métricas agregadas.", basadoEnDatos: false },
            materiales: (Array.isArray(item?.materiales) ? item.materiales : []).slice(0, 1).map(asset => ({
                tipo: clean(asset?.tipo, 40), titulo: clean(asset?.titulo, 180), contenido: clean(asset?.contenido, 500)
            })),
            metricas: (Array.isArray(item?.metricas) ? item.metricas : []).map(value => clean(value, 160)).filter(Boolean).slice(0, 4),
            capacidadesFaltantes: (Array.isArray(item?.capacidadesFaltantes) ? item.capacidadesFaltantes : []).map(value => clean(value, 240)).filter(Boolean).slice(0, 5)
        };
        if (!strategy.evidencia.length || (isRateOffer && (!promotionScenarios.length || !verifiedCost))) strategy.ejecutable = false;
        if (strategy.ejecutable && (!strategy.pasos.length || !strategy.accionRecomendada)) strategy.ejecutable = false;
        return strategy;
    }).filter(item => item.nombre && item.mecanismo);
    const selectedId = clean(data?.estrategiaElegidaId, 12);
    const modelSelected = alternatives.find(item => item.id === selectedId) || null;
    const selectedStrategy = (modelSelected?.ejecutable ? modelSelected : null)
        || alternatives.find(item => item.ejecutable) || modelSelected || alternatives[0] || null;
    const decisionData = selectedStrategy || data;
    return {
        action,
        decision: clean(decisionData?.decision || decisionData?.nombre, 500), problema: clean(decisionData?.problema, 800),
        evidence: selectedStrategy ? selectedStrategy.evidencia : evidence,
        causaProbable: clean(decisionData?.causaProbable, 800),
        justificacion: clean(decisionData?.justificacion, 1200),
        accionRecomendada: clean(decisionData?.accionRecomendada, 1200),
        resultadoEsperado: clean(decisionData?.resultadoEsperado, 800),
        impacto: score(decisionData?.impacto), confianza: score(decisionData?.confianza),
        ventajaCambio: score(data?.ventajaCambio),
        motivoCambio: CHANGE_REASONS.has(data?.motivoCambio) ? data.motivoCambio : null,
        explicacionCambio: clean(data?.explicacionCambio, 1000),
        alternatives, selectedStrategy,
        alternativesValid: alternatives.length >= 3 && mechanismsAreDistinct(alternatives)
            && (!factMap.has("F19") || referralCandidateEvaluated(alternatives))
            && opportunityCoverageValid(alternatives, facts)
    };
}

async function generateCommercialProposal(llm, user, facts, promotionContext = null, analysisId = null, contextMetrics = {}, referralContext = null) {
    const first = await llm.completeJson({ tarea: "decision", system: DECISION_SYSTEM, user, temperature: 0.1, analysisId, contextMetrics });
    const prepared = prepareMandatoryComparison(first.data, facts, referralContext);
    return { ...normalizeProposal(prepared, facts, promotionContext), usageId: first.usageId || null };
}

function validNewDecision(proposal) {
    return proposal.alternativesValid && proposal.decision && proposal.problema && proposal.evidence.length && proposal.justificacion
        && proposal.accionRecomendada && proposal.resultadoEsperado;
}

function replacementAllowed(current, proposal) {
    if (!proposal.motivoCambio || !proposal.explicacionCambio || !validNewDecision(proposal)) return false;
    if (proposal.motivoCambio !== "OPORTUNIDAD_SUPERIOR") return true;
    return proposal.ventajaCambio >= MIN_CHANGE_ADVANTAGE
        && proposal.impacto >= current.impacto + MIN_IMPACT_LEAD;
}

async function insertDecision(client, proposal, snapshot, current = null) {
    const justification = proposal.causaProbable
        ? `${proposal.justificacion}\n\nCausa probable: ${proposal.causaProbable}`
        : proposal.justificacion;
    const result = await client.query(`
        INSERT INTO director_decisions
            (estado, decision, problema, evidencia, justificacion, accion_recomendada,
             resultado_esperado, impacto, confianza, snapshot, sustituye_id,
             motivo_cambio, explicacion_cambio)
        VALUES ('VIGENTE', $1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
        RETURNING *
    `, [proposal.decision, proposal.problema, JSON.stringify(proposal.evidence), justification,
        proposal.accionRecomendada, proposal.resultadoEsperado, proposal.impacto, proposal.confianza,
        JSON.stringify(withOutcomeObservation(snapshot, null, proposal.alternatives, proposal.selectedStrategy)),
        current?.id || null, proposal.motivoCambio, proposal.explicacionCambio || null]);
    return mapDecision(result.rows[0]);
}

async function applyProposal(db, current, proposal, snapshot) {
    if (current && (proposal.action === "MANTENER" || proposal.action === "SIN_DECISION")) {
        const observedSnapshot = withOutcomeObservation(snapshot, current, proposal.alternatives, proposal.selectedStrategy);
        await db.query("UPDATE director_decisions SET evaluada_at = NOW(), snapshot = $2::jsonb WHERE id = $1 AND estado = 'VIGENTE'", [current.id,
            JSON.stringify(observedSnapshot)]);
        return { decision: { ...current, alternativas: proposal.alternatives, estrategiaElegida: proposal.selectedStrategy,
            snapshot: observedSnapshot, evaluadaAt: new Date() }, changed: false, reason: "MANTENIDA" };
    }
    if (current && proposal.action === "RETIRAR" && ["EVIDENCIA_INVALIDA", "NO_EJECUTABLE"].includes(proposal.motivoCambio)) {
        await db.query(`UPDATE director_decisions SET estado = 'RETIRADA', motivo_cambio = $2,
                       explicacion_cambio = $3, cerrada_at = NOW(), evaluada_at = NOW()
                       WHERE id = $1 AND estado = 'VIGENTE'`, [current.id, proposal.motivoCambio, proposal.explicacionCambio]);
        return { decision: null, changed: true, reason: proposal.motivoCambio };
    }
    const wantsNew = (!current && proposal.action === "CREAR" && validNewDecision(proposal))
        || (current && proposal.action === "REEMPLAZAR" && replacementAllowed(current, proposal));
    if (!wantsNew) {
        if (current) await db.query("UPDATE director_decisions SET evaluada_at = NOW() WHERE id = $1 AND estado = 'VIGENTE'", [current.id]);
        return { decision: current, changed: false, reason: current ? "ESTABILIDAD" : "SIN_EVIDENCIA" };
    }

    const client = await db.connect();
    try {
        await client.query("BEGIN");
        if (current) {
            await client.query(`UPDATE director_decisions SET estado = 'SUSTITUIDA', cerrada_at = NOW(),
                               evaluada_at = NOW() WHERE id = $1 AND estado = 'VIGENTE'`, [current.id]);
        }
        const decision = await insertDecision(client, proposal, snapshot, current);
        await client.query("COMMIT");
        return { decision, changed: true, reason: current ? proposal.motivoCambio : "PRIMERA_DECISION" };
    } catch (error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
    } finally {
        client.release();
    }
}

// ─────────────────────────────────────────────────────────
// ANÁLISIS AUTOMÁTICO SOLO CUANDO APORTA
// Antes: ~6 análisis/día (cada 6 h + uno por reinicio) aunque nada hubiera
// cambiado; 31 seguidos terminaron SIN_DECISION con las mismas 4 propuestas.
// El caché por contexto no actuaba porque los contadores de 24 h cambian
// siempre. Ahora, solo en el disparo automático (el manual del panel no se
// toca):
//  - no se repite si el último análisis tiene < 6 h (reinicios);
//  - tras SIN_DECISION no se repite en 24 h salvo cambio comercial real
//    (huella de oportunidades distinta). Los contadores de 24 h no cuentan.
// Reutiliza director_ai_usage (la huella va en contextMetrics).
// ─────────────────────────────────────────────────────────
const MIN_REANALISIS_MS = REVIEW_INTERVAL_MS - 15 * 60 * 1000; // tolera el desfase del propio tick
const ESPERA_TRAS_SIN_DECISION_MS = 24 * 60 * 60 * 1000;

// Los conteos de candidatos (cada uno es una oportunidad individual) se
// comparan EXACTOS: un solo cliente nuevo en recuperación, segunda remesa,
// referidos o conversión basta para analizar. Solo la base de clientes con
// remesa (contexto, no candidatos) va en tramos de ~20 % para que su ruido
// no dispare análisis.
const exacto = value => Math.max(0, Math.round(n(value)));
function tramo(value) {
    const v = exacto(value);
    return v <= 10 ? v : `~${Math.round(Math.log(v) / Math.log(1.2))}`;
}

// Situación comercial que origina las propuestas + decisión vigente. Los
// contadores de 24 h (conversaciones, cotizaciones, remesas, altas) no entran.
function huellaComercial(snapshot, current = null, executionPackage = null) {
    const f = snapshot?.funnel || {};
    return JSON.stringify({
        recuperacion: [exacto(snapshot?.cotizacionesSinCierre48h), exacto(snapshot?.abandonos7d)],
        segundaRemesa: [exacto(f.primerasRemesas30d), exacto(snapshot?.secondTransferCandidates)],
        referidos: [tramo(snapshot?.clientesConRemesa30d), exacto(snapshot?.referralSummary?.vinculados)],
        conversion: [exacto(f.cotizacionesAbiertas30d), exacto(f.clientesFrecuentesSinOperacionActiva), exacto(snapshot?.operacionesPendientes48h)],
        decision: current ? `${current.id}:${current.estado || "VIGENTE"}:${executionPackage?.estado || "-"}` : null
    });
}

async function ultimoAnalisisDecision(db) {
    const result = await db.query(`
        SELECT creado_at, metadata->'cachedResponse'->>'accion' AS accion,
               metadata->'contextMetrics'->>'huellaComercial' AS huella
        FROM director_ai_usage
        WHERE tarea = 'decision' AND resultado = 'COMPLETADO'
        ORDER BY creado_at DESC LIMIT 1`);
    return result.rows[0] || null;
}

// null = analizar. Pura (probada en test/director-optimizacion.test.js).
function motivoOmitirAnalisis(ultimo, huella, ahora = Date.now()) {
    if (!ultimo?.creado_at) return null;
    const edad = ahora - new Date(ultimo.creado_at).getTime();
    if (!Number.isFinite(edad)) return null;
    if (edad < MIN_REANALISIS_MS) return "ANALISIS_RECIENTE";
    if (ultimo.accion === "SIN_DECISION" && edad < ESPERA_TRAS_SIN_DECISION_MS && ultimo.huella && ultimo.huella === huella)
        return "SIN_DECISION_SIN_CAMBIO_COMERCIAL";
    return null;
}

async function evaluateBestDecision(dependencies = {}) {
    const db = dependencies.pool || pool;
    const llm = dependencies.llm || llmGateway;
    const snapshot = await collectCommercialSnapshot(db);
    const facts = snapshotFacts(snapshot);
    const analysisId = require("node:crypto").randomUUID();
    const current = await getBestDecision(db);
    const executionPackage = current ? await executionPackages.getPackageForDecision(current.id, db) : null;
    const executionFeedback = executionPackage ? {
        tipo: executionPackage.tipo, estado: executionPackage.estado,
        señalesOperador: executionPackage.contenido?.señalesOperador || [],
        resultados: executionPackage.contenido?.ejecucion?.resultados || [],
        remesasOContactosEjecutados: executionPackage.contenido?.ejecucion?.completados ?? null,
        activosBibliotecaCreados: executionPackage.contenido?.ejecucion?.activosBiblioteca || []
    } : null;
    const huella = huellaComercial(snapshot, current, executionPackage);
    if (dependencies.automatico) {
        const ultimo = await ultimoAnalisisDecision(db);
        const motivo = motivoOmitirAnalisis(ultimo, huella, dependencies.now ? dependencies.now().getTime() : Date.now());
        if (motivo) {
            console.log(`🧭 Director: análisis omitido (${motivo}); último ${new Date(ultimo.creado_at).toISOString()}, sin llamada a IA.`);
            return { decision: current, changed: false, reason: motivo, omitido: true, executionPackage };
        }
        console.log(`🧭 Director: análisis ejecutado (${!ultimo ? "PRIMER_ANALISIS" : ultimo.accion === "SIN_DECISION" && ultimo.huella === huella ? "REVISION_24H" : ultimo.accion === "SIN_DECISION" ? "CAMBIO_COMERCIAL" : "REVISION_PERIODICA"}).`);
    }
    const user = buildDecisionContext(facts, current, executionFeedback);
    const proposal = await generateCommercialProposal(llm, user, facts, snapshot.escenariosPromocion, analysisId, {
        hechosAgregados: facts.length, filasClientesIncluidas: 0, filasOperacionesIncluidas: 0,
        mensajesConversacionalesIncluidos: 0, contextoCrudoIncluido: false, huellaComercial: huella
    }, snapshot.referralEconomics);
    if (!proposal.alternativesValid) {
        return { decision: current, changed: false, reason: "ALTERNATIVAS_INSUFICIENTES",
            alternativas: proposal.alternatives, executionPackage };
    }
    const result = await applyProposal(db, current, proposal, snapshot);
    if (result.decision?.id) {
        const usage = require("./ai-usage");
        if (proposal.usageId) await usage.linkDecisionByUsageId(proposal.usageId, result.decision.id, db);
        else await usage.linkDecision(analysisId, result.decision.id, db);
    }
    if (result.decision) {
        result.executionPackage = await executionPackages.ensureCommercialPackage(result.decision, db, dependencies);
    }
    return result;
}

function isDailyAiLimit(error) {
    return /^DIRECTOR_DAILY_/.test(String(error?.code || ""));
}

async function refreshBestDecision(dependencies = {}) {
    const runLocked = dependencies.runLocked || (fn => conLockExclusivo("mejorDecisionDisponible", fn));
    let evaluation = null;
    let dailyLimit = null;
    const ran = await runLocked(async () => {
        try { evaluation = await evaluateBestDecision(dependencies); }
        catch (error) {
            // El límite diario es un estado esperado, no un fallo del job.
            if (!isDailyAiLimit(error)) throw error;
            dailyLimit = error.code;
        }
    });
    if (dailyLimit) {
        return { decision: await getBestDecision(dependencies.pool || pool), changed: false, reason: "LIMITE_DIARIO_IA", code: dailyLimit };
    }
    if (evaluation) return evaluation;
    return { decision: await getBestDecision(dependencies.pool || pool), changed: false, reason: ran === false ? "EN_CURSO" : "SIN_CAMBIOS" };
}

async function closeDecision(rawId, action, db = pool) {
    const id = Number(rawId);
    const state = action === "execute" ? "EJECUTADA" : action === "discard" ? "DESCARTADA" : null;
    if (!Number.isSafeInteger(id) || id <= 0 || !state) {
        const error = new Error("Acción o decisión inválida.");
        error.code = "CONTENT_DIRECTOR_VALIDATION";
        throw error;
    }
    const result = await db.query(`UPDATE director_decisions SET estado = $2, cerrada_at = NOW(), evaluada_at = NOW()
                                   WHERE id = $1 AND estado = 'VIGENTE' RETURNING *`, [id, state]);
    return mapDecision(result.rows[0]);
}

function startBestDecision(dependencies = {}) {
    if (!env.DIRECTOR_ENABLED) return null;
    // Alcanzado el límite diario de IA, no se vuelve a intentar hasta el
    // próximo día de São Paulo (antes: un intento bloqueado y un ❌ por hora).
    let limitDay = null;
    const tick = async () => {
        const today = fechaSaoPaulo(dependencies.now ? dependencies.now() : new Date());
        if (limitDay === today) return { skipped: "LIMITE_DIARIO_IA" };
        try {
            const result = await (dependencies.refresh || refreshBestDecision)({ ...dependencies, automatico: true });
            if (result?.reason === "LIMITE_DIARIO_IA") {
                limitDay = today;
                console.log(`ℹ️ Mejor Decisión Disponible: límite diario de IA alcanzado (${result.code}); se reanuda mañana.`);
            }
            return result;
        } catch (error) {
            console.error("❌ Mejor Decisión Disponible:", error.message);
            return null;
        }
    };
    const first = setTimeout(tick, dependencies.initialDelayMs ?? 5 * 60 * 1000);
    const timer = setInterval(tick, dependencies.intervalMs || REVIEW_INTERVAL_MS);
    for (const handle of [first, timer]) if (typeof handle.unref === "function") handle.unref();
    return { tick, stop: () => { clearTimeout(first); clearInterval(timer); } };
}

module.exports = {
    DECISION_SYSTEM, MIN_CHANGE_ADVANTAGE, MIN_IMPACT_LEAD, collectCommercialSnapshot,
    buildDecisionContext, compactPromotionEvidence,
    snapshotFacts, commercialOutcomeMetrics, withOutcomeObservation, mechanismsAreDistinct, mapDecision, normalizeProposal,
    opportunityCoverageValid, prepareMandatoryComparison, generateCommercialProposal, replacementAllowed, applyProposal, getBestDecision, evaluateBestDecision,
    referralCandidateEvaluated, refreshBestDecision, closeDecision, startBestDecision, REVIEW_INTERVAL_MS,
    huellaComercial, motivoOmitirAnalisis, MIN_REANALISIS_MS, ESPERA_TRAS_SIN_DECISION_MS
};

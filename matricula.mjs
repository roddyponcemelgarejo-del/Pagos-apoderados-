/**
 * Lecturas a la plataforma de matrícula para el panel de pagos de apoderados. Solo GET: el panel no escribe nada.
 *
 *   dashboard/people/{DNI|CE}/{doc}       → persona (id) a partir del documento
 *   api/students/{id}                     → nombre del alumno y su apoderado (si no tiene matrículas)
 *   api/enrollments?student_id&relationships[]=installments
 *                                         → matrículas con ciclo, sede, turno, área, carrera, retiro, cuotas
 *                                           y el alumno con su apoderado (student.guardian)
 *
 * El navegador recibe una ficha armada aquí, con lo justo para la pantalla: nunca el token, ids internos,
 * teléfonos ni correos.
 */
import { cicloTerminado, estadoDe, tieneVigente } from "./lib/acceso.mjs";

const listaDe = (body) =>
  [body?.pagination?.data, body?.paginate?.data, body?.data, body?.enrollments, body].find(Array.isArray) || [];
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const dia = (v) => String(v || "").slice(0, 10);
const nombreDe = (p) =>
  String(p?.full_name || [p?.name, p?.first_surname, p?.last_surname].filter(Boolean).join(" ") || "").trim();

/** Solo dígitos. DNI = 8; carné de extranjería = 9 (la plataforma lo guarda con ceros de adelante). */
export const soloDigitos = (v) => String(v ?? "").replace(/\D/g, "");
export const documentoValido = (d) => /^\d{8,9}$/.test(d) && /[1-9]/.test(d);

/** Formas en que la plataforma puede tener ese documento, en orden de probabilidad. */
export function variantesDocumento(d) {
  const s = soloDigitos(d);
  if (s.length === 9) return [["CE", s]];
  if (s.length === 8)
    return [
      ["DNI", s],
      ["CE", s.padStart(9, "0")],
    ];
  return [];
}

/** 8888••01: para los registros del servidor. */
export const enmascarar = (d) => {
  const s = soloDigitos(d);
  return s.length >= 6 ? `${s.slice(0, 4)}••${s.slice(-2)}` : "••••";
};

/** Nombre para el apoderado según el porcentaje que define matrícula en la beca. */
const NOMBRE_BECA = { 100: "Beca 100%", 50: "Media beca", 25: "Cuarto de beca" };

/**
 * Beca del alumno en esta matrícula, tal como la registra matrícula: `student.scholarship`
 * (p. ej. { name: "Beca #C80 - 50%", value: { type: "pct", value: 50 } }). Vale para el ciclo cuyo código
 * (`service.code`, «C80») figura en su nombre; la de otro ciclo no cuenta. → nombre a mostrar o null.
 */
export function becaDe(e) {
  const b = e.student?.scholarship;
  const codigo = String(e.service?.code || "").trim();
  if (!b?.name || !codigo || !new RegExp(`#${codigo}\\b`).test(b.name)) return null;
  const pct = b.value?.type === "pct" ? Number(b.value.value) : null;
  return NOMBRE_BECA[pct] || (pct ? `Beca ${pct}%` : "Beca");
}

/** La cuota ya trae la beca aplicada: matrícula marca su cargo con el sello «scholarship». */
const conBeca = (charge) => Array.isArray(charge?.stamps) && charge.stamps.includes("scholarship");

/** Cuota tal como la muestra el panel. Los montos salen de la plataforma; aquí no se calcula ningún precio. */
export function cuotaDe(i) {
  const c = i.charge || {};
  const total = num(c.total ?? i.amount);
  const paid = num(c.paid);
  const discount = Math.max(0, num(c.discount));
  return {
    number: num(i.number),
    due_date: dia(i.due_date),
    status: String(i.status || ""),
    price: num(c.price ?? total + discount),
    discount,
    total,
    paid,
    outstanding: num(c.outstanding ?? Math.max(0, total - paid)),
    becada: conBeca(c),
  };
}

/** Matrícula tal como la muestra el panel. */
/**
 * Qué cuota de la matrícula se puede pagar ahora. El pago es escalonado: solo la primera cuota con saldo
 * (la C3 se habilita al pagar la C2). Si la matrícula tiene beca y esa cuota aún no trae el descuento, queda en
 * espera hasta que la academia actualice la beca. La matrícula retirada no paga (la reactiva el CAT).
 * → { id, numero, espera: null | "beca" | "retirado" } o null si no tiene saldo.
 */
export function siguientePago(e) {
  const lista = (Array.isArray(e.installments) ? e.installments : [])
    .map((i) => ({ i, c: cuotaDe(i) }))
    .sort((a, b) => a.c.number - b.c.number);
  const prox = lista.find(({ c }) => c.status !== "paid" && c.outstanding > 0);
  if (!prox) return null;
  const espera = estadoDe(e) === "withdrawn" ? "retirado" : becaDe(e) && !prox.c.becada ? "beca" : null;
  return { id: prox.i.id, numero: prox.c.number, espera };
}

/**
 * `firmar(alumno, cuota)` da la referencia de pago de una cuota con saldo (ver pagos.mjs); sin él, las cuotas
 * no llevan `pago`. La matrícula retirada no paga en el panel: la reactiva el CAT.
 */
export function matriculaDe(e, hoy = new Date().toISOString().slice(0, 10), firmar = null) {
  const estado = estadoDe(e);
  const alumno = e.student_id || e.student?.id;
  const sig = siguientePago(e);
  const beca = becaDe(e);
  const cuotas = (Array.isArray(e.installments) ? e.installments : [])
    .map((i) => {
      const { becada, ...base } = cuotaDe(i);
      const c = becada ? { ...base, beca: beca || "Beca" } : base;
      if (!sig || c.outstanding <= 0 || sig.espera === "retirado") return c;
      if (i.id !== sig.id) return { ...c, bloqueo: `Se habilita al pagar la cuota ${sig.numero}` };
      if (sig.espera === "beca") return { ...c, bloqueo: "beca" };
      return firmar && alumno && i.id ? { ...c, pago: firmar(alumno, i.id) } : c;
    })
    .sort((a, b) => a.number - b.number);
  const tipo = (e.service?.type || e.service?.service_type) === "event" ? "event" : "ciclo";
  const virtual = e.environment_type === "group" || (!e.center && e.environment_type !== "classroom");
  const terminado = cicloTerminado(e, hoy);
  return {
    numero: e.number || e.code || "—",
    ciclo: e.service?.name || "Ciclo",
    tipo,
    estado,
    vigente: tieneVigente([e]) && !terminado,
    // Retirado de un ciclo que sigue en curso: el panel le ofrece pedir su reincorporación.
    retiradoEnCurso: estado === "withdrawn" && !terminado,
    area: e.unit?.name || "",
    carrera: e.career?.name || "",
    sede: virtual ? "Virtual" : e.center?.name || "",
    turno: e.shift?.name || e.shift?.description || "",
    inicio: dia(e.start_date),
    fin: dia(e.service?.end_date || e.expected_end_date || e.end_date),
    plan: cuotas.length > 1 ? `${cuotas.length} cuotas` : cuotas.length === 1 ? "Pago único" : "—",
    beca,
    retiro: dia(e.withdrawal?.effective_at || e.withdrawal?.occurred_at) || null,
    cuotas,
  };
}

export function createMatricula({ platformFetch, firmar = null }) {
  const leer = async (path) => {
    const r = await platformFetch(path);
    if (r.status === 404 || r.status === 422) return null;
    if (!r.ok) throw Object.assign(new Error(`matrícula respondió ${r.status}`), { status: 502 });
    return r.json();
  };

  /** Id de la persona con ese documento, o null. */
  const personaPorDocumento = async (doc) => {
    for (const [tipo, n] of variantesDocumento(doc)) {
      const body = await leer(`dashboard/people/${tipo}/${n}`);
      if (body?.person?.id) return body.person;
    }
    return null;
  };

  /** Ficha del alumno para la pantalla (sin datos de contacto), o null si no es alumno. */
  const fichaDe = async (personId) => {
    const q = new URLSearchParams({ student_id: personId, per_page: "50" });
    q.append("relationships[]", "installments");
    const [mats, alumno] = await Promise.all([
      leer(`api/enrollments?${q}`),
      leer(`api/students/${encodeURIComponent(personId)}`),
    ]);
    const lista = listaDe(mats).filter((e) => !e.student_id || e.student_id === personId);
    const st = alumno?.student || lista[0]?.student;
    if (!st) return null;
    const matriculas = lista
      .filter((e) => estadoDe(e) !== "transferred") // el traslado vive en la matrícula nueva
      .map((e) => matriculaDe({ student_id: personId, ...e }, undefined, firmar))
      .sort((a, b) => b.inicio.localeCompare(a.inicio));
    const principal = matriculas.find((m) => m.vigente && m.tipo !== "event") || matriculas[0];
    const guardian = st.guardian || lista.find((e) => e.student?.guardian)?.student?.guardian || null;
    return {
      nombre: nombreDe(st),
      dni: soloDigitos(st.document_number),
      sede: principal?.sede || "",
      apoNombre: guardian ? nombreDe(guardian) : "",
      matriculas,
    };
  };

  return { personaPorDocumento, fichaDe };
}

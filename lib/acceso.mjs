/**
 * Estado de las matrículas leídas de la plataforma: qué cuenta como vigente y cuándo terminó un ciclo.
 * Manda el ciclo vigente; los eventos no son un ciclo.
 */
import { createCache } from "./cache.mjs";

const NO_VIGENTE = new Set(["withdrawn", "transferred", "cancelled", "canceled", "rejected", "completed"]);
export const estadoDe = (e) => String(e.enrollment_status || e.status || "").toLowerCase();

export const MENSAJE_RETIRADO =
  "Tu matrícula figura como retirada. Comunícate con el CAT para que reactive tu matrícula.";

/** true si tiene al menos una matrícula vigente (no retirada, trasladada, cancelada ni terminada). */
export const tieneVigente = (matriculas) => matriculas.some((e) => !NO_VIGENTE.has(estadoDe(e)));

const SERVICIO_TERMINADO = new Set(["finalized", "finished", "completed", "closed"]);

/** El ciclo (servicio) ya terminó: finalizado en matrícula o con su fecha de fin pasada. */
export function cicloTerminado(e, hoy = new Date().toISOString().slice(0, 10)) {
  if (SERVICIO_TERMINADO.has(String(e.service?.status || "").toLowerCase())) return true;
  const fin = String(e.service?.end_date || e.expected_end_date || e.end_date || "").slice(0, 10);
  return !!fin && fin < hoy;
}

/**
 * true si el alumno está retirado: sin ciclo vigente y con el último en retiro de un ciclo que sigue en curso.
 * Si ese ciclo ya terminó, el retiro no cuenta (decisión del 23/12/2026).
 */
export function estaRetirado(matriculas) {
  const ciclos = matriculas.filter((e) => (e.service?.type || e.service?.service_type) !== "event");
  if (ciclos.some((e) => !NO_VIGENTE.has(estadoDe(e)))) return false;
  const ultima = ciclos
    .filter((e) => estadoDe(e) !== "transferred")
    .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))[0];
  return !!ultima && estadoDe(ultima) === "withdrawn" && !cicloTerminado(ultima);
}

export function createAcceso({ platformFetch, send }) {
  // Un minuto: un retiro o una reincorporación se reflejan casi al instante sin consultar en cada clic.
  const cache = createCache({ ttl: 60 * 1000, max: 20000 });

  /** Matrículas del alumno con su ciclo, área y carrera. Lanza error si la plataforma no responde. */
  const matriculasDe = (pid) =>
    cache.get(pid, async () => {
      const q = new URLSearchParams({ student_id: pid, per_page: "50" });
      for (const rel of ["service", "unit", "career"]) q.append("relationships[]", rel);
      const r = await platformFetch(`api/enrollments?${q}`);
      if (!r.ok) throw new Error(`plataforma ${r.status}`);
      const body = await r.json();
      const lista = [body?.enrollments, body?.data, body?.pagination?.data, body?.paginate?.data, body].find(
        Array.isArray,
      );
      if (!lista) throw new Error("matrículas con formato desconocido");
      return lista;
    });

  /**
   * Responde y devuelve true si el alumno no puede continuar. Si matrícula no responde tampoco se muestra nada,
   * salvo con `siFalla: "pasar"` (guardar o enviar un examen ya empezado: no se pierden las respuestas).
   */
  const bloquea = async (res, pid, { siFalla = "cortar" } = {}) => {
    let retirado;
    try {
      retirado = estaRetirado(await matriculasDe(pid));
    } catch {
      if (siFalla === "pasar") return false;
      send(res, 502, { message: "No pudimos confirmar tu matrícula. Intenta de nuevo en un momento." });
      return true;
    }
    if (retirado) send(res, 403, { code: "retirado", message: MENSAJE_RETIRADO });
    return retirado;
  };

  return { matriculasDe, bloquea };
}

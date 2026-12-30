/**
 * Índice «apoderado → alumnos». La plataforma de matrícula no busca alumnos por apoderado (el filtro guardian_id
 * se ignora), pero el listado api/students trae a cada alumno con su apoderado (guardian.document_number).
 * El panel recorre ese listado al arrancar y cada PAGOS_INDICE_HORAS, y guarda en memoria solo
 * documento del apoderado → ids de sus alumnos. Una asociación nueva aparece en la siguiente renovación.
 */
import { soloDigitos } from "./matricula.mjs";

const POR_PAGINA = 500;

export function createIndice({ platformFetch, horas = 6, paralelas = 4, log = console }) {
  let porDocumento = new Map(); // documento del apoderado → Set(id de alumno)
  let listo = false;
  let actualizado = null;
  let cargando = null;
  let error = null;
  let sinLeer = 0;

  const pagina = async (n, tam = POR_PAGINA) => {
    const r = await platformFetch(`api/students?per_page=${tam}&page=${n}`);
    if (!r.ok) throw new Error(`listado de alumnos respondió ${r.status} (página ${n} de ${tam})`);
    const body = await r.json();
    return { alumnos: body?.pagination?.data || [], ultima: Number(body?.pagination?.last_page || 1) };
  };

  /**
   * Un bloque de alumnos: si la página completa falla (un registro roto hace responder 500 a matrícula),
   * se reintenta en páginas más chicas y solo se pierde el tramo mínimo que siga fallando.
   */
  const TAMANOS = [POR_PAGINA, 100, 20, 5];
  const bloque = async (desde, nivel = 0) => {
    const tam = TAMANOS[nivel];
    for (let intento = 0; intento < 2; intento++) {
      try {
        return { alumnos: (await pagina(desde / tam + 1, tam)).alumnos, perdidos: 0 };
      } catch {}
    }
    if (nivel === TAMANOS.length - 1) return { alumnos: [], perdidos: tam };
    const chico = TAMANOS[nivel + 1];
    const partes = await Promise.all(
      Array.from({ length: tam / chico }, (_, i) => bloque(desde + i * chico, nivel + 1)),
    );
    return { alumnos: partes.flatMap((p) => p.alumnos), perdidos: partes.reduce((s, p) => s + p.perdidos, 0) };
  };

  const construir = async () => {
    const t0 = Date.now();
    const nuevo = new Map();
    const agregar = (lista) => {
      for (const s of lista) {
        const doc = soloDigitos(s?.guardian?.document_number);
        if (!doc || !s.id || s.guardian_id === s.id) continue;
        if (!nuevo.has(doc)) nuevo.set(doc, new Set());
        nuevo.get(doc).add(s.id);
      }
    };
    const primera = await pagina(1);
    agregar(primera.alumnos);
    let perdidos = 0;
    const resto = Array.from({ length: Math.max(0, primera.ultima - 1) }, (_, i) => (i + 1) * POR_PAGINA);
    while (resto.length) {
      const lote = resto.splice(0, paralelas);
      for (const b of await Promise.all(lote.map((desde) => bloque(desde)))) {
        agregar(b.alumnos);
        perdidos += b.perdidos;
      }
    }
    porDocumento = nuevo;
    listo = true;
    actualizado = new Date();
    error = null;
    sinLeer = perdidos;
    log.info?.(
      `[pagos] índice de apoderados: ${nuevo.size} apoderados, ${primera.ultima} páginas, ${Date.now() - t0} ms` +
        (perdidos ? ` · ${perdidos} alumnos sin leer (matrícula respondió error en esos tramos)` : ""),
    );
  };

  const renovar = () => {
    if (cargando) return cargando;
    cargando = construir()
      .catch((e) => {
        error = e.message;
        log.error?.(`[pagos] no se pudo armar el índice de apoderados: ${e.message}`);
      })
      .finally(() => {
        cargando = null;
      });
    return cargando;
  };

  let timer = null;
  return {
    renovar,
    iniciar() {
      renovar();
      timer = setInterval(renovar, horas * 3600 * 1000);
      timer.unref?.();
    },
    detener() {
      clearInterval(timer);
    },
    /** Ids de los alumnos de ese apoderado; null si el índice aún no está listo. */
    alumnosDe(doc) {
      if (!listo) return null;
      return [...(porDocumento.get(soloDigitos(doc)) || [])];
    },
    estado: () => ({ listo, apoderados: porDocumento.size, actualizado, cargando: !!cargando, error, sinLeer }),
  };
}

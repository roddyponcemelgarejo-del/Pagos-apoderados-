/**
 * Panel de pagos para apoderados: servidor Node sin dependencias.
 *
 *   GET  /                 la página (public/index.html) y sus archivos (public/static/…)
 *   POST /api/consulta     { modo: "apoderado" | "alumno", documento } → { alumnos: [ficha…] }
 *   POST /api/pagar        { pago } → { checkoutUrl } (enlace de Mercado Pago; solo con PAGOS_ALLOW_WRITES=true)
 *   GET  /api/estado       salud del panel y del índice de apoderados (sin datos personales)
 *
 * Solo lee de la plataforma de matrícula con el token de personal (PLATFORM_STAFF_TOKEN), que nunca sale de aquí.
 * Límite de consultas por IP y de documentos no encontrados; en los registros los documentos van enmascarados.
 *
 * Arranque local: node --env-file=.env.local server.mjs   (PORT, por defecto 5190)
 */
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createLimiter } from "./lib/cache.mjs";
import { createIndice } from "./indice.mjs";
import { createMatricula, documentoValido, enmascarar, soloDigitos } from "./matricula.mjs";
import { createPagos } from "./pagos.mjs";

const PUBLIC = fileURLToPath(new URL("./public/", import.meta.url));
const TIPOS = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
const SEGURIDAD = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

/** Consultas por IP cada 10 min (alto: un colegio o una cabina sale con la misma IP). */
const CONSULTAS_MAX = 60;
/** Documentos no encontrados o sin alumnos por IP cada 10 min: frena a quien prueba documentos al azar. */
const FALLOS_MAX = 8;
const VENTANA = 10 * 60 * 1000;

export function createPagosHandler(env, { fetchImpl = fetch, log = console, indice: indiceDado } = {}) {
  const platform = String(env.PLATFORM_URL || "").replace(/\/+$/, "");
  const token = env.PLATFORM_STAFF_TOKEN || "";
  const faltan = [
    ["PLATFORM_URL", platform],
    ["PLATFORM_STAFF_TOKEN", token],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);

  const limite = createLimiter({
    max: Number(env.PLATFORM_MAX_CONCURRENCY || 8),
    queueTimeout: Number(env.PLATFORM_QUEUE_TIMEOUT_MS || 20000),
  });
  const platformFetch = (path) =>
    limite.run(() =>
      fetchImpl(`${platform}/${path}`, {
        headers: { Accept: "application/json; charset=utf-8", Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(Number(env.PLATFORM_TIMEOUT_MS || 25000)),
      }),
    );
  const platformPost = (path, body) =>
    limite.run(() =>
      fetchImpl(`${platform}/${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json; charset=utf-8",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Number(env.PLATFORM_TIMEOUT_MS || 25000)),
      }),
    );
  const pagos = createPagos({
    platformFetch,
    platformPost,
    secreto: env.PAGOS_SECRET,
    allowWrites: env.PAGOS_ALLOW_WRITES === "true",
    log,
  });
  const matricula = createMatricula({ platformFetch, firmar: pagos.firmar });
  const indice = indiceDado ?? createIndice({ platformFetch, horas: Number(env.PAGOS_INDICE_HORAS || 6), log });

  /* ---------- utilidades ---------- */
  const send = (res, status, body) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...SEGURIDAD,
    });
    res.end(JSON.stringify(body));
  };
  const leerJson = (req) =>
    new Promise((resolve, reject) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 4096) reject(new Error("demasiado grande"));
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          reject(new Error("JSON inválido"));
        }
      });
      req.on("error", reject);
    });
  // Detrás de Nginx la conexión viene del propio servidor: la IP real llega en una cabecera.
  const ipDe = (req) => {
    const peer = req.socket.remoteAddress || "";
    if (peer && !/^(::1|(::ffff:)?127\.)/.test(peer)) return peer;
    return String(req.headers["cf-connecting-ip"] || req.headers["x-real-ip"] || peer);
  };
  const marcas = new Map();
  const contar = (clave, max) => {
    const ahora = Date.now();
    const lista = (marcas.get(clave) || []).filter((t) => ahora - t < VENTANA);
    lista.push(ahora);
    marcas.set(clave, lista);
    if (marcas.size > 50000) marcas.delete(marcas.keys().next().value);
    return lista.length > max;
  };
  const bloqueado = (clave, max) => (marcas.get(clave) || []).filter((t) => Date.now() - t < VENTANA).length >= max;

  /* ---------- consulta ---------- */
  const NO_ENCONTRADO = "No encontramos un estudiante matriculado con ese documento. Revisa el número.";
  const consulta = async (req, res) => {
    const ip = ipDe(req);
    if (contar(`c:${ip}`, CONSULTAS_MAX) || bloqueado(`f:${ip}`, FALLOS_MAX))
      return send(res, 429, { message: "Demasiados intentos. Espera unos minutos y vuelve a intentarlo." });
    const body = await leerJson(req).catch(() => null);
    const modo = body?.modo === "alumno" ? "alumno" : body?.modo === "apoderado" ? "apoderado" : null;
    const doc = soloDigitos(body?.documento);
    if (!modo) return send(res, 400, { message: "Elige cómo quieres ingresar." });
    if (!documentoValido(doc))
      return send(res, 422, { message: "Escribe el documento: 8 dígitos (DNI) o 9 (carné de extranjería)." });

    if (modo === "alumno") {
      const persona = await matricula.personaPorDocumento(doc);
      const ficha = persona ? await matricula.fichaDe(persona.id) : null;
      if (!ficha) {
        contar(`f:${ip}`, FALLOS_MAX);
        log.info?.(`[pagos] alumno no encontrado ${enmascarar(doc)}`);
        return send(res, 404, { message: NO_ENCONTRADO });
      }
      log.info?.(`[pagos] consulta por alumno ${enmascarar(doc)}`);
      return send(res, 200, { alumnos: [ficha] });
    }

    const ids = indice.alumnosDe(doc);
    if (ids === null) {
      indice.renovar();
      return send(res, 503, {
        message:
          "Estamos preparando la consulta por apoderado. Intenta en un par de minutos o ingresa con el DNI de tu hijo(a).",
      });
    }
    if (!ids.length) {
      contar(`f:${ip}`, FALLOS_MAX);
      log.info?.(`[pagos] apoderado sin alumnos ${enmascarar(doc)}`);
      return send(res, 404, { code: "no_asociado", message: "No estás asociado a ningún estudiante." });
    }
    const fichas = (await Promise.all(ids.slice(0, 10).map((id) => matricula.fichaDe(id)))).filter(Boolean);
    if (!fichas.length)
      return send(res, 404, { code: "no_asociado", message: "No estás asociado a ningún estudiante." });
    log.info?.(`[pagos] consulta por apoderado ${enmascarar(doc)}: ${fichas.length} alumno(s)`);
    return send(res, 200, { alumnos: fichas });
  };

  /* ---------- archivos ---------- */
  const archivo = async (req, res, path) => {
    const rel = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
    const ruta = normalize(join(PUBLIC, rel));
    if (!ruta.startsWith(PUBLIC.endsWith(sep) ? PUBLIC : PUBLIC + sep) || rel.includes("\0")) {
      res.writeHead(404, SEGURIDAD);
      return res.end();
    }
    try {
      const datos = await readFile(ruta);
      res.writeHead(200, {
        "Content-Type": TIPOS[extname(ruta)] || "application/octet-stream",
        "Cache-Control": rel.startsWith("static/") ? "public, max-age=3600" : "no-cache",
        ...SEGURIDAD,
      });
      return res.end(req.method === "HEAD" ? undefined : datos);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SEGURIDAD });
      return res.end("No encontrado");
    }
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, "http://pagos.local");
    const base = String(env.APP_BASE_PATH || "/").replace(/\/?$/, "/");
    let path = url.pathname;
    if (base !== "/" && path.startsWith(base)) path = `/${path.slice(base.length)}`;
    try {
      if (path === "/api/estado" && req.method === "GET")
        return send(res, faltan.length ? 503 : 200, {
          ok: !faltan.length,
          faltan,
          pagoEnLinea: pagos.habilitado,
          indice: indice.estado(),
        });
      if (path === "/api/consulta") {
        if (req.method !== "POST") return send(res, 405, { message: "Método no permitido" });
        if (faltan.length) return send(res, 503, { message: `Panel sin configurar: ${faltan.join(", ")}` });
        return await consulta(req, res);
      }
      if (path === "/api/pagar") {
        if (req.method !== "POST") return send(res, 405, { message: "Método no permitido" });
        if (faltan.length) return send(res, 503, { message: `Panel sin configurar: ${faltan.join(", ")}` });
        if (contar(`p:${ipDe(req)}`, CONSULTAS_MAX))
          return send(res, 429, { message: "Demasiados intentos. Espera unos minutos y vuelve a intentarlo." });
        const body = await leerJson(req).catch(() => null);
        const [status, out] = await pagos.pagar(body?.pago);
        return send(res, status, out);
      }
      if (path.startsWith("/api/")) return send(res, 404, { message: "No encontrado" });
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { message: "Método no permitido" });
      return await archivo(req, res, path);
    } catch (e) {
      if (e?.status === 503) return send(res, 503, { message: e.message });
      if (e?.name === "TimeoutError")
        return send(res, 504, { message: "La plataforma de matrícula tardó en responder. Intenta de nuevo." });
      log.error?.(`[pagos] error: ${e?.message || e}`);
      return send(res, 502, {
        message: "No pudimos consultar los pagos en este momento. Intenta de nuevo en un minuto.",
      });
    }
  };
  handler.indice = indice;
  return handler;
}

/* ---------- arranque ---------- */
if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const handler = createPagosHandler(process.env);
  const port = Number(process.env.PORT || process.env.PAGOS_PORT || 5190);
  createServer(handler).listen(port, process.env.PAGOS_HOST || "127.0.0.1", () => {
    const host = (() => {
      try {
        return new URL(process.env.PLATFORM_URL || "").host;
      } catch {
        return "sin configurar";
      }
    })();
    console.info(
      `[pagos] panel en http://${process.env.PAGOS_HOST || "127.0.0.1"}:${port} · matrícula: ${host} · pago en línea: ${process.env.PAGOS_ALLOW_WRITES === "true" ? "activo" : "apagado"}`,
    );
    handler.indice.iniciar();
  });
}

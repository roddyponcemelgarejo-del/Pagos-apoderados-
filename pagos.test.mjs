// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createIndice } from "./indice.mjs";
import { enmascarar, matriculaDe, variantesDocumento } from "./matricula.mjs";
import { createPagosHandler } from "./server.mjs";

const HOY = new Date().toISOString().slice(0, 10);
const masDias = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

const ALUMNO = "11111111-1111-7111-8111-111111111111";
const HERMANO = "22222222-2222-7222-8222-222222222222";
const APODERADO = {
  id: "33333333-3333-7333-8333-333333333333",
  full_name: "Rosa Quispe",
  document_number: "88888802",
  phone: "999999999",
};
const cuota = (number, due, paid, total = 450) => ({
  id: `c${number}`,
  number,
  due_date: due,
  status: paid >= total ? "paid" : "pending",
  charge: { price: total, discount: 0, total, paid, outstanding: total - paid },
});
const matricula = (o = {}) => ({
  id: "e1",
  number: "MAT-1",
  student_id: ALUMNO,
  status: "in_debt",
  start_date: masDias(-60),
  expected_end_date: masDias(200),
  service: { name: "Ciclo Anual", type: "cycle", end_date: masDias(200), status: "published" },
  center: { name: "Independencia" },
  environment_type: "classroom",
  unit: { name: "Área A" },
  career: { name: "Medicina" },
  shift: { name: "Mañana" },
  labels: [],
  withdrawal: null,
  installments: [cuota(1, masDias(-60), 450), cuota(2, masDias(-30), 0), cuota(3, masDias(5), 0)],
  student: { id: ALUMNO, full_name: "Lucía Prueba", document_number: "88888801", guardian: APODERADO },
  ...o,
});

/** fetch simulado de la plataforma de matrícula. */
function plataforma({ personas = {}, matriculas = {}, alumnos = {}, listado = [] } = {}) {
  const llamadas = [];
  const fetchImpl = vi.fn(async (url, init) => {
    const path = url.replace("https://matricula.test/", "");
    llamadas.push({ path, init });
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    let m = path.match(/^dashboard\/people\/(DNI|CE)\/(\d+)$/);
    if (m) return personas[m[2]] ? json(200, { person: personas[m[2]] }) : json(404, { message: "no" });
    m = path.match(/^api\/enrollments\?(.*)$/);
    if (m) return json(200, { pagination: { data: matriculas[new URLSearchParams(m[1]).get("student_id")] || [] } });
    m = path.match(/^api\/students\/([^?/]+)$/);
    if (m) return alumnos[m[1]] ? json(200, { student: alumnos[m[1]] }) : json(404, {});
    m = path.match(/^api\/students\?per_page=500&page=(\d+)$/);
    if (m) return json(200, { pagination: { data: listado, last_page: 1 } });
    return json(404, {});
  });
  return { fetchImpl, llamadas };
}

const ENV = { PLATFORM_URL: "https://matricula.test", PLATFORM_STAFF_TOKEN: "token-de-prueba" };
const silencio = { info: () => {}, error: () => {} };

async function pedir(handler, body, { ip = "10.0.0.1", method = "POST", path = "/api/consulta" } = {}) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const req = {
    method,
    url: path,
    headers: {},
    socket: { remoteAddress: ip },
    on(ev, cb) {
      if (ev === "data" && raw) cb(raw);
      if (ev === "end") cb();
      return this;
    },
  };
  return new Promise((resolve) => {
    const res = {
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(data) {
        resolve({ status: this.status, headers: this.headers, body: data ? JSON.parse(String(data)) : null });
      },
    };
    handler(req, res);
  });
}

describe("matrícula → ficha del panel", () => {
  it("arma la matrícula con cuotas, sede, área y carrera, sin datos de contacto", () => {
    const m = matriculaDe(matricula(), HOY);
    expect(m).toMatchObject({
      ciclo: "Ciclo Anual",
      sede: "Independencia",
      area: "Área A",
      carrera: "Medicina",
      vigente: true,
    });
    expect(m.cuotas.map((c) => c.outstanding)).toEqual([0, 450, 450]);
    expect(JSON.stringify(m)).not.toContain("999999999");
  });

  it("retirado de un ciclo en curso: no es vigente, pero se marca para reincorporación con su fecha de retiro", () => {
    const m = matriculaDe(
      matricula({ status: "withdrawn", withdrawal: { effective_at: `${masDias(-10)}T00:00:00Z` } }),
      HOY,
    );
    expect(m.vigente).toBe(false);
    expect(m.retiradoEnCurso).toBe(true);
    expect(m.retiro).toBe(masDias(-10));
  });

  it("ciclo terminado no es vigente ni se ofrece reincorporación", () => {
    const fin = masDias(-5);
    const m = matriculaDe(
      matricula({ status: "withdrawn", service: { name: "X", type: "cycle", end_date: fin } }),
      HOY,
    );
    expect(m.vigente).toBe(false);
    expect(m.retiradoEnCurso).toBe(false);
  });

  it("documentos: DNI de 8, CE de 9 y DNI de 8 que podría ser CE con cero adelante", () => {
    expect(variantesDocumento("004245176")).toEqual([["CE", "004245176"]]);
    expect(variantesDocumento("88888801")).toEqual([
      ["DNI", "88888801"],
      ["CE", "088888801"],
    ]);
    expect(enmascarar("88888801")).toBe("8888••01");
  });
});

describe("POST /api/consulta", () => {
  it("con el DNI del alumno devuelve su ficha, con el nombre del apoderado y sin su DNI ni su teléfono", async () => {
    const { fetchImpl } = plataforma({
      personas: { 88888801: { id: ALUMNO } },
      matriculas: { [ALUMNO]: [matricula()] },
      alumnos: {
        [ALUMNO]: { id: ALUMNO, full_name: "Lucía Prueba", document_number: "88888801", guardian: APODERADO },
      },
    });
    const h = createPagosHandler(ENV, {
      fetchImpl,
      log: silencio,
      indice: { alumnosDe: () => [], estado: () => ({}) },
    });
    const r = await pedir(h, { modo: "alumno", documento: "88888801" });
    expect(r.status).toBe(200);
    expect(r.body.alumnos[0]).toMatchObject({
      nombre: "Lucía Prueba",
      dni: "88888801",
      apoNombre: "Rosa Quispe",
      sede: "Independencia",
    });
    const texto = JSON.stringify(r.body);
    expect(texto).not.toContain("88888802");
    expect(texto).not.toContain("999999999");
    expect(texto).not.toContain("token-de-prueba");
  });

  it("solo hace lecturas GET y manda el token únicamente a matrícula", async () => {
    const { fetchImpl, llamadas } = plataforma({
      personas: { 88888801: { id: ALUMNO } },
      matriculas: { [ALUMNO]: [matricula()] },
    });
    const h = createPagosHandler(ENV, {
      fetchImpl,
      log: silencio,
      indice: { alumnosDe: () => [], estado: () => ({}) },
    });
    await pedir(h, { modo: "alumno", documento: "88888801" });
    expect(llamadas.length).toBeGreaterThan(0);
    for (const l of llamadas) expect(l.init.method ?? "GET").toBe("GET");
    expect(fetchImpl.mock.calls.every(([url]) => url.startsWith("https://matricula.test/"))).toBe(true);
  });

  it("documento desconocido: 404 con mensaje genérico", async () => {
    const { fetchImpl } = plataforma();
    const h = createPagosHandler(ENV, {
      fetchImpl,
      log: silencio,
      indice: { alumnosDe: () => [], estado: () => ({}) },
    });
    const r = await pedir(h, { modo: "alumno", documento: "88888898" });
    expect(r.status).toBe(404);
    expect(r.body.message).toMatch(/No encontramos/);
  });

  it("con el DNI del apoderado devuelve a todos sus hijos", async () => {
    const listado = [
      { id: ALUMNO, guardian_id: APODERADO.id, guardian: APODERADO },
      { id: HERMANO, guardian_id: APODERADO.id, guardian: APODERADO },
      { id: "otro", guardian_id: null, guardian: null },
    ];
    const { fetchImpl } = plataforma({
      listado,
      matriculas: {
        [ALUMNO]: [matricula()],
        [HERMANO]: [
          matricula({
            student_id: HERMANO,
            student: { id: HERMANO, full_name: "Tomás Prueba", document_number: "88888811", guardian: APODERADO },
          }),
        ],
      },
    });
    const h = createPagosHandler(ENV, { fetchImpl, log: silencio });
    await h.indice.renovar();
    const r = await pedir(h, { modo: "apoderado", documento: "88888802" });
    expect(r.status).toBe(200);
    expect(r.body.alumnos.map((a) => a.nombre).sort()).toEqual(["Lucía Prueba", "Tomás Prueba"]);
  });

  it("apoderado sin alumnos asociados: 404 no_asociado", async () => {
    const { fetchImpl } = plataforma({ listado: [] });
    const h = createPagosHandler(ENV, { fetchImpl, log: silencio });
    await h.indice.renovar();
    const r = await pedir(h, { modo: "apoderado", documento: "88888899" });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("no_asociado");
  });

  it("índice de apoderados aún sin cargar: 503 y sugiere entrar con el DNI del hijo", async () => {
    const { fetchImpl } = plataforma();
    const h = createPagosHandler(ENV, {
      fetchImpl,
      log: silencio,
      indice: { alumnosDe: () => null, renovar: () => {}, estado: () => ({}) },
    });
    const r = await pedir(h, { modo: "apoderado", documento: "88888802" });
    expect(r.status).toBe(503);
    expect(r.body.message).toMatch(/DNI de tu hijo/);
  });

  it("documento inválido: 422", async () => {
    const h = createPagosHandler(ENV, {
      fetchImpl: plataforma().fetchImpl,
      log: silencio,
      indice: { alumnosDe: () => [], estado: () => ({}) },
    });
    expect((await pedir(h, { modo: "alumno", documento: "123" })).status).toBe(422);
  });

  it("bloquea la IP tras varios documentos no encontrados", async () => {
    const h = createPagosHandler(ENV, {
      fetchImpl: plataforma().fetchImpl,
      log: silencio,
      indice: { alumnosDe: () => [], estado: () => ({}) },
    });
    let ultimo;
    for (let i = 0; i < 9; i++)
      ultimo = await pedir(h, { modo: "alumno", documento: `8888880${i}` }, { ip: "10.9.9.9" });
    expect(ultimo.status).toBe(429);
    expect((await pedir(h, { modo: "alumno", documento: "88888801" }, { ip: "10.1.1.1" })).status).toBe(404);
  });

  it("los registros llevan el documento enmascarado", async () => {
    const info = vi.fn();
    const h = createPagosHandler(ENV, {
      fetchImpl: plataforma().fetchImpl,
      log: { info, error: () => {} },
      indice: { alumnosDe: () => [], estado: () => ({}) },
    });
    await pedir(h, { modo: "alumno", documento: "88888898" });
    const texto = info.mock.calls.flat().join(" ");
    expect(texto).toContain("8888••98");
    expect(texto).not.toContain("88888898");
  });

  it("sin configurar responde 503 y no consulta nada", async () => {
    const { fetchImpl } = plataforma();
    const h = createPagosHandler({}, { fetchImpl, log: silencio, indice: { alumnosDe: () => [], estado: () => ({}) } });
    expect((await pedir(h, { modo: "alumno", documento: "88888801" })).status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("índice de apoderados", () => {
  it("recorre todas las páginas y agrupa por documento del apoderado", async () => {
    const paginas = {
      1: [{ id: "a", guardian_id: "g", guardian: { document_number: "88888802" } }],
      2: [{ id: "b", guardian_id: "g", guardian: { document_number: "88888802" } }],
    };
    const platformFetch = async (path) => {
      const n = Number(path.match(/&page=(\d+)/)[1]);
      return { ok: true, json: async () => ({ pagination: { data: paginas[n], last_page: 2 } }) };
    };
    const ind = createIndice({ platformFetch, log: silencio });
    expect(ind.alumnosDe("88888802")).toBeNull();
    await ind.renovar();
    expect(ind.alumnosDe("88888802").sort()).toEqual(["a", "b"]);
    expect(ind.alumnosDe("88888899")).toEqual([]);
  });

  it("si una página de 500 falla, la lee en tramos más chicos y solo pierde el tramo roto", async () => {
    // 600 alumnos: página 1 de 500 bien; la página 2 de 500 falla; en tramos de 100 todo bien salvo el roto.
    const alumnos = Array.from({ length: 600 }, (_, i) => ({
      id: `s${i}`,
      guardian_id: "g",
      guardian: { document_number: "88888802" },
    }));
    const platformFetch = async (path) => {
      const tam = Number(path.match(/per_page=(\d+)/)[1]);
      const n = Number(path.match(/&page=(\d+)/)[1]);
      const desde = (n - 1) * tam;
      const roto = 550; // el alumno 550 hace fallar cualquier página que lo incluya
      if (desde <= roto && roto < desde + tam) return { ok: false, status: 500 };
      return {
        ok: true,
        json: async () => ({
          pagination: { data: alumnos.slice(desde, desde + tam), last_page: Math.ceil(600 / tam) },
        }),
      };
    };
    const ind = createIndice({ platformFetch, log: silencio });
    await ind.renovar();
    expect(ind.alumnosDe("88888802").length).toBe(595);
    expect(ind.estado().sinLeer).toBe(5);
  });
});

describe("POST /api/pagar", () => {
  const conCargo = () =>
    matricula({
      installments: [
        { ...cuota(1, masDias(-60), 450), id: "cuota-0001" },
        {
          ...cuota(2, masDias(-30), 0),
          id: "cuota-0002",
          charge: { id: "cargo-0002", total: 450, paid: 0, outstanding: 450 },
        },
        {
          ...cuota(5, masDias(90), 0),
          id: "cuota-0005",
          charge: { id: "cargo-0005", total: 450, paid: 0, outstanding: 450 },
        },
      ],
    });
  const montar = (env = {}, mats = [conCargo()]) => {
    const { fetchImpl, llamadas } = plataforma({
      personas: { 88888801: { id: ALUMNO } },
      matriculas: { [ALUMNO]: mats },
    });
    const f = vi.fn(async (url, init) => {
      if (init?.method === "POST") {
        llamadas.push({ path: url, init });
        return {
          ok: true,
          status: 201,
          json: async () => ({ attempt: { checkout_url: "https://mercadopago.test/checkout/1" } }),
        };
      }
      return fetchImpl(url, init);
    });
    const h = createPagosHandler(
      { ...ENV, ...env },
      { fetchImpl: f, log: silencio, indice: { alumnosDe: () => [], estado: () => ({}) } },
    );
    return { h, llamadas };
  };
  const pagoDe = async (h, n) => {
    const r = await pedir(h, { modo: "alumno", documento: "88888801" });
    return r.body.alumnos[0].matriculas[0].cuotas.find((c) => c.number === n)?.pago;
  };

  const becar = (m, codigo, nombre, pct) => {
    m.service = { ...m.service, code: codigo };
    m.student = { ...m.student, scholarship: { name: nombre, type: "pct", value: { type: "pct", value: pct } } };
  };

  it("pago escalonado: solo la siguiente cuota con saldo trae pago; las demás esperan", async () => {
    const { h } = montar();
    const r = await pedir(h, { modo: "alumno", documento: "88888801" });
    const cuotas = r.body.alumnos[0].matriculas[0].cuotas;
    expect(cuotas.find((c) => c.number === 1).pago).toBeUndefined();
    expect(cuotas.find((c) => c.number === 2).pago).toBeTruthy();
    expect(cuotas.find((c) => c.number === 5).pago).toBeUndefined();
    expect(cuotas.find((c) => c.number === 5).bloqueo).toBe("Se habilita al pagar la cuota 2");
    expect(JSON.stringify(r.body)).not.toContain("cargo-0002");
  });

  it("becado: si la siguiente cuota aún no trae el descuento, queda en espera", async () => {
    const m = conCargo();
    becar(m, "C80", "Beca #C80 - 50%", 50);
    m.installments[0].charge = { ...m.installments[0].charge, price: 450, discount: 225, stamps: ["scholarship"] };
    const { h } = montar({}, [m]);
    const r = await pedir(h, { modo: "alumno", documento: "88888801" });
    const c2 = r.body.alumnos[0].matriculas[0].cuotas.find((c) => c.number === 2);
    expect(c2.pago).toBeUndefined();
    expect(c2.bloqueo).toBe("beca");
  });

  it("becado con la beca ya aplicada en la cuota: puede pagar", async () => {
    const m = conCargo();
    becar(m, "C80", "Beca #C80 - 50%", 50);
    m.installments[0].charge = { ...m.installments[0].charge, price: 450, discount: 225, stamps: ["scholarship"] };
    m.installments[1].charge = {
      id: "cargo-0002",
      price: 450,
      discount: 225,
      total: 225,
      paid: 0,
      outstanding: 225,
      stamps: ["scholarship"],
    };
    const { h } = montar({}, [m]);
    expect(await pagoDe(h, 2)).toBeTruthy();
    const r = await pedir(h, { modo: "alumno", documento: "88888801" });
    expect(r.body.alumnos[0].matriculas[0].cuotas.find((c) => c.number === 2).beca).toBe("Media beca");
  });

  it("la beca de otro ciclo no deja en espera la matrícula de este ciclo", async () => {
    const m = conCargo();
    becar(m, "C95", "Beca #C80 - 100%", 100);
    const { h } = montar({}, [m]);
    expect(await pagoDe(h, 2)).toBeTruthy();
  });

  it("nombre de la beca según el porcentaje de matrícula", async () => {
    const { becaDe } = await import("./matricula.mjs");
    const e = (pct) => ({
      service: { code: "C80" },
      student: { scholarship: { name: `Beca #C80 - ${pct}%`, value: { type: "pct", value: pct } } },
    });
    expect([becaDe(e(100)), becaDe(e(50)), becaDe(e(25)), becaDe(e(30))]).toEqual([
      "Beca 100%",
      "Media beca",
      "Cuarto de beca",
      "Beca 30%",
    ]);
    expect(becaDe({ service: { code: "C8" }, student: e(50).student })).toBeNull();
  });

  it("un descuento de preventa no es beca ni deja al alumno en espera", async () => {
    const m = conCargo();
    m.installments[0].charge = { ...m.installments[0].charge, price: 450, discount: 30, stamps: ["presale"] };
    const { h } = montar({}, [m]);
    expect(await pagoDe(h, 2)).toBeTruthy();
  });

  it("con el pago en línea apagado responde 501 y no escribe nada", async () => {
    const { h, llamadas } = montar();
    const r = await pedir(h, { pago: await pagoDe(h, 2) }, { path: "/api/pagar" });
    expect(r.status).toBe(501);
    expect(llamadas.some((l) => l.init?.method === "POST")).toBe(false);
  });

  it("activo: crea el enlace de Mercado Pago sobre el cargo de la siguiente cuota", async () => {
    const { h, llamadas } = montar({ PAGOS_ALLOW_WRITES: "true" });
    const r = await pedir(h, { pago: await pagoDe(h, 2) }, { path: "/api/pagar" });
    expect(r.status).toBe(200);
    expect(r.body.checkoutUrl).toBe("https://mercadopago.test/checkout/1");
    const post = llamadas.find((l) => l.init?.method === "POST");
    expect(post.path).toBe("https://matricula.test/api/payment-obligations/cargo-0002/link");
    expect(JSON.parse(post.init.body)).toEqual({ provider: "mercadopago" });
  });

  it("una referencia válida de una cuota que ya no es la siguiente se rechaza sin escribir", async () => {
    const { createPagos } = await import("./pagos.mjs");
    const post = vi.fn();
    const p = createPagos({
      platformFetch: async () => ({
        ok: true,
        json: async () => ({ pagination: { data: [{ ...conCargo(), student_id: ALUMNO }] } }),
      }),
      platformPost: post,
      secreto: "x".repeat(40),
      allowWrites: true,
      log: silencio,
    });
    const [status, body] = await p.pagar(p.firmar(ALUMNO, "cuota-0005"));
    expect(status).toBe(409);
    expect(body.code).toBe("escalonado");
    expect(post).not.toHaveBeenCalled();
  });

  it("una referencia alterada no paga", async () => {
    const { h } = montar({ PAGOS_ALLOW_WRITES: "true" });
    const ref = await pagoDe(h, 2);
    const r = await pedir(h, { pago: `${ref.slice(0, -2)}xx` }, { path: "/api/pagar" });
    expect(r.status).toBe(404);
  });

  it("matrícula retirada: sin botón de pago", async () => {
    const { h } = montar({ PAGOS_ALLOW_WRITES: "true" }, [{ ...conCargo(), status: "withdrawn" }]);
    expect(await pagoDe(h, 2)).toBeUndefined();
  });
});

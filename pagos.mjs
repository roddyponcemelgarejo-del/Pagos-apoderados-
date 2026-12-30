/**
 * Pago de cuotas desde el panel: POST /api/pagar { pago } → { checkoutUrl }.
 *
 * El navegador no recibe ids internos: cada cuota con saldo trae un «pago», una referencia firmada (HMAC) con el
 * alumno y la cuota que caduca en 2 horas. Al pagar, el servidor la verifica, relee la cuota en matrícula
 * (saldo, matrícula no retirada) y pide el enlace a la pasarela con el mismo endpoint que usa la intranet:
 * POST api/payment-obligations/{charge.id}/link { provider: "mercadopago" }. Si el cargo ya tiene un intento de
 * Mercado Pago vigente, se reutiliza su enlace. Pago escalonado: solo la primera cuota con saldo (ver siguientePago);
 * el becado espera a que la cuota traiga su descuento.
 *
 * Crear el enlace es una escritura en matrícula: solo con PAGOS_ALLOW_WRITES=true.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { estadoDe } from "./lib/acceso.mjs";
import { siguientePago } from "./matricula.mjs";

const VIGENCIA = 2 * 60 * 60 * 1000;
const ID = /^[0-9a-zA-Z-]{8,64}$/;
const EN_SEDE =
  "El pago en línea se habilitará muy pronto. Por ahora paga en tu sede o comunícate con el CAT por WhatsApp.";

/** Enlace https de la pasarela dentro de la respuesta del intento. */
export function enlaceDe(data) {
  const pila = [data];
  for (let i = 0; i < 200 && pila.length; i++) {
    const o = pila.shift();
    if (!o || typeof o !== "object") continue;
    for (const k of ["checkout_url", "checkoutUrl", "url", "link"]) {
      const v = o[k];
      if (typeof v === "string" && v.startsWith("https://")) return v;
    }
    if (o.checkout && typeof o.checkout === "object" && String(o.checkout.value || "").startsWith("https://"))
      return o.checkout.value;
    pila.push(...Object.values(o).filter((v) => v && typeof v === "object"));
  }
  return null;
}

const b64 = (s) => Buffer.from(s).toString("base64url");

/** Intento de Mercado Pago pendiente que aún no vence (con 2 minutos de margen). */
const intentoVigente = (attempt) => {
  if (attempt?.provider !== "mercadopago" || attempt.status !== "pending") return null;
  const vence = Date.parse(attempt.expires_at || "");
  if (Number.isFinite(vence) && vence < Date.now() + 2 * 60 * 1000) return null;
  const url = String(attempt.checkout_url || "");
  return url.startsWith("https://") ? url : null;
};

export function createPagos({ platformFetch, platformPost, secreto, allowWrites = false, log = console }) {
  const clave = secreto && secreto.length >= 32 ? secreto : randomBytes(32).toString("hex");
  const firma = (datos) => createHmac("sha256", clave).update(datos).digest("base64url");

  /** Referencia firmada de una cuota: { s: alumno, i: cuota, x: caducidad }. */
  const firmar = (alumno, cuota) => {
    const datos = b64(JSON.stringify({ s: alumno, i: cuota, x: Date.now() + VIGENCIA }));
    return `${datos}.${firma(datos)}`;
  };
  const verificar = (ref) => {
    const [datos, f] = String(ref || "").split(".");
    if (!datos || !f) return null;
    const a = Buffer.from(f);
    const b = Buffer.from(firma(datos));
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const o = JSON.parse(Buffer.from(datos, "base64url").toString());
      if (!ID.test(o.s) || !ID.test(o.i)) return null;
      return o.x > Date.now() ? o : { vencido: true };
    } catch {
      return null;
    }
  };

  const leerMatriculas = async (alumno) => {
    const q = new URLSearchParams({ student_id: alumno, per_page: "50" });
    q.append("relationships[]", "installments");
    const r = await platformFetch(`api/enrollments?${q}`);
    if (!r.ok) return null;
    const data = await r.json().catch(() => ({}));
    return [data?.enrollments, data?.data, data?.pagination?.data].find(Array.isArray) || [];
  };

  /** Devuelve [status, body]. */
  const pagar = async (ref) => {
    const o = verificar(ref);
    if (!o) return [404, { message: "No encontramos esa cuota. Vuelve a consultar." }];
    if (o.vencido) return [410, { message: "La consulta caducó. Vuelve a consultar para pagar." }];

    const lista = await leerMatriculas(o.s);
    if (!lista) return [502, { message: "No pudimos leer la cuota. Intenta de nuevo." }];
    const matricula = lista
      .filter((e) => !e.student_id || e.student_id === o.s)
      .find((e) => (e.installments || []).some((i) => i.id === o.i));
    const cuota = matricula?.installments.find((i) => i.id === o.i);
    if (!cuota) return [404, { message: "No encontramos esa cuota. Vuelve a consultar." }];
    if (cuota.status === "paid" || Number(cuota.charge?.outstanding ?? 0) <= 0)
      return [409, { message: "Esta cuota ya está pagada." }];
    if (estadoDe(matricula) === "withdrawn")
      return [
        403,
        {
          code: "retirado",
          message: "La matrícula figura como retirada. Comunícate con el CAT para que la reactive y puedas pagar.",
        },
      ];
    const sig = siguientePago(matricula);
    if (sig?.espera === "beca")
      return [409, { code: "beca", message: "Esta cuota se habilitará cuando se actualice tu beca." }];
    if (sig?.id !== o.i)
      return [
        409,
        { code: "escalonado", message: `Primero paga la cuota ${sig?.numero}. Las cuotas se pagan en orden.` },
      ];
    if (!allowWrites) return [501, { message: EN_SEDE }];

    const cargo = String(cuota.charge?.id || cuota.charge_id || "");
    if (!ID.test(cargo)) return [502, { message: "No encontramos el cargo de esta cuota." }];
    const vigente = intentoVigente(cuota.charge?.attempt);
    if (vigente) return [200, { checkoutUrl: vigente }];

    const pr = await platformPost(`api/payment-obligations/${encodeURIComponent(cargo)}/link`, {
      provider: "mercadopago",
    }).catch(() => null);
    if (!pr) return [504, { message: "La plataforma de pagos no respondió. Intenta de nuevo." }];
    const pj = await pr.json().catch(() => ({}));
    if (!pr.ok) {
      log.error?.(`[pagos] enlace de pago respondió ${pr.status} ${pj?.code || ""}`);
      if (pr.status === 404 || pr.status === 405) return [501, { message: EN_SEDE }];
      if (pr.status === 409 || pr.status === 422)
        return [pr.status, { message: pj?.message || "No pudimos iniciar el pago de esta cuota." }];
      return [502, { message: "No pudimos iniciar el pago. Intenta de nuevo en un momento." }];
    }
    let url = enlaceDe(pj);
    if (!url) {
      // La respuesta no trae el enlace: se relee la cuota, cuyo cargo ya tiene el intento nuevo.
      const otra = await leerMatriculas(o.s).catch(() => null);
      url = enlaceDe(otra?.flatMap((e) => e.installments || []).find((i) => i.id === o.i)?.charge?.attempt);
    }
    if (!url) return [502, { message: "No recibimos el enlace de pago. Intenta de nuevo." }];
    log.info?.(`[pagos] enlace de pago creado para la cuota ${cuota.number}`);
    return [200, { checkoutUrl: url }];
  };

  return { firmar, verificar, pagar, habilitado: allowWrites };
}

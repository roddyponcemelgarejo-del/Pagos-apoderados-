// Protección de la plataforma de matrícula ante picos (miles de alumnos a la vez).
//
// createCache: caché en memoria con
//   - una sola carga por clave aunque lleguen cientos de pedidos a la vez (single-flight);
//   - stale-while-revalidate: al vencer, se sigue sirviendo el dato anterior y se renueva por detrás;
//   - tope de claves (las más antiguas salen primero).
// createLimiter: tope de consultas simultáneas a la plataforma; el resto espera en cola con tiempo máximo.

export function createCache({ ttl, stale = 0, max = 5000, now = () => Date.now() }) {
  const store = new Map(); // key -> { value, fresh, until }
  const inflight = new Map(); // key -> Promise

  const load = (key, loader) => {
    if (inflight.has(key)) return inflight.get(key);
    const p = Promise.resolve()
      .then(loader)
      .then((value) => {
        store.delete(key);
        store.set(key, { value, fresh: now() + ttl, until: now() + ttl + stale });
        while (store.size > max) store.delete(store.keys().next().value);
        return value;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  return {
    /** Devuelve el dato en caché o lo carga una sola vez. */
    async get(key, loader) {
      const hit = store.get(key);
      const t = now();
      if (hit && hit.fresh > t) return hit.value;
      if (hit && hit.until > t) {
        // Vencido pero aún utilizable: responde ya y renueva en segundo plano.
        load(key, loader).catch(() => {});
        return hit.value;
      }
      return load(key, loader);
    },
    /** Precarga o renueva sin esperar. */
    warm(key, loader) {
      return load(key, loader).catch(() => undefined);
    },
    delete(key) {
      store.delete(key);
    },
    get size() {
      return store.size;
    },
    get pending() {
      return inflight.size;
    },
  };
}

export class BusyError extends Error {
  constructor() {
    super("La plataforma está atendiendo a muchos alumnos. Intenta en unos segundos.");
    this.status = 503;
  }
}

export function createLimiter({ max = 16, queueTimeout = 20000, maxQueue = 2000 } = {}) {
  let active = 0;
  const queue = [];

  const next = () => {
    while (active < max && queue.length) {
      const job = queue.shift();
      if (job.done) continue;
      job.done = true;
      clearTimeout(job.timer);
      active++;
      job.start();
    }
  };

  return {
    run(fn) {
      return new Promise((resolve, reject) => {
        const start = () =>
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
              active--;
              next();
            });
        if (active < max) {
          active++;
          start();
          return;
        }
        if (queue.length >= maxQueue) return reject(new BusyError());
        const job = { start, done: false, timer: null };
        job.timer = setTimeout(() => {
          if (job.done) return;
          job.done = true;
          reject(new BusyError());
        }, queueTimeout);
        queue.push(job);
      });
    },
    get active() {
      return active;
    },
    get waiting() {
      return queue.filter((j) => !j.done).length;
    },
  };
}

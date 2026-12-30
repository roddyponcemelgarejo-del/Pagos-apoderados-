# Panel de pagos para apoderados

Página pública donde el apoderado ve los ciclos vigentes de su hijo(a), su historial y las cuotas pendientes.
Entra con **su DNI de apoderado** (ve a todos sus hijos) o **con el DNI del hijo**. Solo lee de la plataforma
de matrícula, salvo el pago en línea (crear el enlace de Mercado Pago), que solo se activa con `PAGOS_ALLOW_WRITES=true`.

## Archivos

| | |
|---|---|
| `server.mjs` | Servidor Node sin dependencias: sirve `public/` y `POST /api/consulta`, `GET /api/estado` |
| `matricula.mjs` | Lecturas a matrícula y armado de la ficha que ve el navegador |
| `pagos.mjs` | `POST /api/pagar`: enlace de Mercado Pago de la siguiente cuota (pago escalonado, espera de beca) |
| `cargar-token.ps1` | Pide usuario y contraseña de matrícula y guarda el token en `.env.local` sin mostrarlo |
| `indice.mjs` | Índice «documento del apoderado → alumnos» (matrícula no busca por apoderado) |
| `public/index.html` | La página (misma estructura y estilos que la consulta de notas) |
| `public/static/` | `portal.css` y logos, copiados de `panel-notas/static/` |
| `prueba.html` | Maqueta con datos ficticios (no consulta nada) |
| `pagos.test.mjs` | Pruebas con fetch simulado |

`lib/acceso.mjs` decide qué matrícula está vigente y `lib/cache.mjs` pone tope a las consultas simultáneas a matrícula.

## Arrancar en local

```bash
cp env.example .env.local          # completar PLATFORM_URL y PLATFORM_STAFF_TOKEN
node --env-file=.env.local server.mjs
# http://127.0.0.1:5190
npm install && npm test           # pruebas (vitest)
```

Al arrancar arma el índice de apoderados recorriendo `api/students` (~53 páginas de 500; unos 2–3 min).
Mientras tanto, la consulta por apoderado responde 503 y sugiere entrar con el DNI del hijo.
`GET /api/estado` muestra si el índice está listo, cuántos apoderados tiene y cuántos alumnos no se pudieron leer.

## Plataforma de matrícula (solo GET)

| Uso | Ruta |
|---|---|
| Documento → persona | `dashboard/people/{DNI\|CE}/{doc}` |
| Alumno y apoderado | `api/students/{id}` |
| Matrículas con cuotas, ciclo, sede, turno, área, carrera, retiro | `api/enrollments?student_id=&relationships[]=installments` |
| Índice de apoderados | `api/students?per_page=500&page=N` (`guardian.document_number`) |

Si una página del listado responde 500 (un registro roto), se relee en tramos de 100, 20 y 5 y solo se pierde el tramo roto.

## Pago

- **Escalonado:** solo la primera cuota con saldo tiene botón «Pagar»; al pagarla se habilita la siguiente (así se adelanta).
- **Beca:** viene de matrícula (`student.scholarship`, p. ej. «Beca #C80 - 50%»), y vale para el ciclo con ese código
  (`service.code`). Se muestra como Beca 100% / Media beca / Cuarto de beca según su porcentaje. La cuota con la beca
  aplicada trae el sello `scholarship` en su cargo; si la siguiente aún no lo trae, queda «en espera de la beca».
- **Enlace:** `POST api/payment-obligations/{charge.id}/link { provider: "mercadopago" }` (el mismo de la intranet);
  si el cargo ya tiene un intento vigente, se reutiliza. Se abre en otra pestaña con la pantalla de espera de Savia.
- El navegador no ve ids: cada cuota pagable lleva una referencia firmada con `PAGOS_SECRET` que caduca en 2 horas.
- Matrícula retirada: no paga en el panel; debe comunicarse con el CAT.

## Seguridad

- El token vive solo en el servidor; el navegador recibe nombre, DNI del alumno, sede, nombre del apoderado y las
  matrículas con sus cuotas. Nunca el DNI, teléfono ni correo del apoderado, ni ids internos.
- 60 consultas por IP cada 10 min; 8 documentos no encontrados por IP bloquean 10 min.
- Registros con documentos enmascarados (`8888••01`).
- ⚠️ Con solo un DNI (del apoderado o del hijo) se ven los pagos: es la decisión de diseño actual.

## Despliegue

Publicado en **https://pagosapoderado.savia.school** (Cloudflare, proxy activo) y en
https://pagos.apoderado.savia.147.182.132.191.sslip.io (servidor `147.182.132.191`).

| | |
|---|---|
| Código | `/opt/pagos-apoderados` |
| Variables | `/etc/pagos-apoderados/pagos.env` (640, `root:pagosapoderados`) |
| Servicio | `pagos-apoderados` (systemd, usuario `pagosapoderados`, `127.0.0.1:8087`) |
| HTTPS | Caddy (`/opt/savia-proxy/Caddyfile`); las direcciones anteriores `pagos.…sslip.io` y `pagos-apoderado.savia.…sslip.io` redirigen |

Actualizar:

```bash
git archive --format=tar HEAD | ssh root@147.182.132.191 'tar -x -C /opt/pagos-apoderados'
ssh root@147.182.132.191 'systemctl restart pagos-apoderados && journalctl -u pagos-apoderados -n 5 --no-pager'
```

Probar el pago en Chrome: algunos navegadores integrados hacen fallar la página de Mercado Pago.

# Sistema de Pedidos - Compras Rocoto & Arrebatao (InsumoMaster)

Aplicacion web de gestion de pedidos de compra para Restaurantes Rocoto.
Los datos viven en Google Sheets y se acceden a traves de un backend en Google Apps Script.
La aplicacion se construye con Vite + React y se despliega en Vercel.

URL de produccion: https://formato-de-pedidos.vercel.app

Versiones actuales: frontend `SheetsOrderForm.tsx v45` · backend Apps Script `v22`
(verificable abriendo la URL `/exec` del Apps Script en el navegador: debe responder `"version": 22`).

## Arquitectura del Sistema

```
GitHub (codigo fuente)
   |
   v
Vercel (despliegue automatico en cada push a main, via integracion Git nativa)
   |
   |-- Lee y escribe datos --> Google Apps Script Web App (?action=getDatos, appendPedido, etc.)
   |      (toda ESCRITURA viaja con un token compartido; ver seccion Seguridad)
   |                                   |
   |                                   v
   |                            Google Sheets (FORMATO DE PEDIDOS)
   |
   |-- Genera --------------> PDF descargable en el navegador (jsPDF via CDN)
```

NOTA IMPORTANTE: toda la lectura y escritura de datos pasa por el Apps Script Web App.
La aplicacion NO usa la Google Sheets API directa, ni Firebase en su flujo actual.

## Modulos (pestanas de la app)

- Pedido desde Drive: crea pedidos leyendo proveedores, sedes y productos desde el Sheet (via Apps Script). Genera un PDF de orden de compra y guarda el pedido en el Sheet.
- Historico de Pedidos: consulta los pedidos registrados, con filtros por sede y busqueda. Desde v44 muestra por defecto los ultimos 90 dias, con boton "Cargar todo" para el historial completo. La lista de PENDIENTES de documentar siempre esta completa (los pendientes se incluyen sin importar antiguedad).
- Ajuste de Pedidos: edita cantidades y datos de pedidos existentes.
- Admin: gestion de ARTICULOS, PROVEEDORES y CATALOGO_COMPRAS (ver `README_ADMIN.md`).

## Configuracion Inicial

### 1. Clonar el repositorio
```
git clone https://github.com/comprasrocoto-dotcom/FORMATO-DE-PEDIDOS.git
cd FORMATO-DE-PEDIDOS
npm install
```

### 2. Variables de entorno

Copia `.env.example` como `.env.local` y completa los valores:

```
VITE_APPS_SCRIPT_URL=https://script.google.com/macros/s/TU_DESPLIEGUE/exec
VITE_API_TOKEN=valor_largo_aleatorio_compartido_con_el_backend
```

| Variable | Obligatoria | Descripcion |
| --- | --- | --- |
| `VITE_APPS_SCRIPT_URL` | Si | URL `/exec` del Web App de Apps Script desplegado. |
| `VITE_API_TOKEN` | Recomendada | Token compartido que el backend exige en toda ESCRITURA. Debe ser identico a la Script Property `API_TOKEN` del Apps Script. Si ninguno de los dos esta configurado, el sistema funciona sin exigirlo (modo compatibilidad). Ver seccion Seguridad. |

### 3. Ejecutar localmente

```
npm run dev
```

Abre http://localhost:3000

## Despliegue en Vercel

El proyecto esta conectado a Vercel mediante la integracion Git nativa. Cada push a la rama `main` dispara un despliegue de produccion automatico. Los push a otras ramas generan un despliegue de Preview con su propia URL temporal.

Para configurar variables de entorno en Vercel: Settings > Environment Variables > agregar `VITE_APPS_SCRIPT_URL` y `VITE_API_TOKEN` (esta ultima marcada como Sensitive; Vercel mostrara una advertencia por el prefijo `VITE_` + la palabra "token": es esperada, se puede marcar como Safe — ver la nota honesta en la seccion Seguridad).

IMPORTANTE: las variables `VITE_*` se incrustan en el build. Cambiarlas en Vercel NO afecta el sitio publicado hasta el siguiente deploy (push a main o Redeploy manual).

## Despliegue del backend (Apps Script)

El codigo del backend vive en `apps-script-backend.js` y se pega completo en el editor
de Apps Script del spreadsheet. Para publicar una nueva version:

1. Pegar el codigo en el editor.
2. Deploy > Manage deployments > (lapiz) Edit > Version: **New version** > Deploy.
3. Verificar abriendo la URL `/exec` en el navegador: el campo `version` debe reflejar la nueva version.

Requisitos de configuracion del proyecto de Apps Script:

- **Zona horaria**: Configuracion del proyecto (engranaje) > Zona horaria > `(GMT-05:00) Bogota`.
  Equivalente en `appsscript.json`: `{ "timeZone": "America/Bogota", ... }`.
- **Script Property `API_TOKEN`** (para activar la proteccion de escrituras): Configuracion del proyecto > Propiedades del script > `API_TOKEN` = el mismo valor que `VITE_API_TOKEN` en Vercel.

## Seguridad (backend v21+)

### Token compartido para escrituras

Todas las acciones de ESCRITURA del backend (`appendPedido`, `actualizarFactura`,
`actualizarPedido`, `actualizarNumeroPedidoSistema` y las 3 acciones admin) exigen
que el body del POST incluya `token` con el valor de la Script Property `API_TOKEN`.

- Si la Script Property NO esta configurada, el backend NO exige token (modo
  compatibilidad). Esto permite desplegar frontend y backend en cualquier orden
  sin downtime.
- Orden de activacion recomendado: (1) desplegar backend v21, (2) configurar
  `VITE_API_TOKEN` en Vercel y hacer deploy del frontend, (3) crear la Script
  Property `API_TOKEN` con el mismo valor. Desde ese momento la proteccion queda
  activa sin re-desplegar.
- **Rollback instantaneo**: borrar la Script Property `API_TOKEN` desactiva la
  exigencia al instante.
- Las LECTURAS (`getDatos`, `getHistorial`, etc.) permanecen abiertas en esta
  version (riesgo residual aceptado y documentado; ver Proximos pasos).

NOTA HONESTA: el token viaja en el bundle del frontend, asi que cualquiera que
use la app puede extraerlo con las DevTools. Esta capa cierra el vector principal
(que la URL del Apps Script filtrada en logs, referrers o enlaces reenviados
permita escribir en la hoja o atacar el admin), pero NO sustituye una
autenticacion real de usuarios.

### Otras protecciones del v21

- `getInventarioMaestro` es de SOLO LECTURA: ya no dispara la regeneracion
  destructiva (que borra y recrea hojas) desde un GET publico.
  `generarInventarioMaestro()` se ejecuta unicamente a mano desde el editor de
  Apps Script (seleccionar la funcion y pulsar Ejecutar).
- Anti fuerza bruta del panel Admin: tras 5 contrasenas incorrectas, el login
  admin se bloquea 10 minutos (contador global en CacheService).

## Zona horaria (decision de diseno)

Todas las fechas del sistema se calculan y almacenan en zona **America/Bogota
(GMT-5)** con formato `yyyy-MM-dd`, sin importar la configuracion del dispositivo
del usuario ni la zona del servidor:

- **Al crear un pedido** (frontend, fix v39): la fecha se genera con
  `Intl.DateTimeFormat` forzando `America/Bogota`. Nunca se usa
  `new Date().toISOString()`, que devuelve UTC y corria la fecha al dia
  siguiente a partir de las 7 PM hora Colombia (o antes, con el reloj del
  dispositivo mal configurado).
- **Fallback en el servidor** (backend v21): si `appendPedido` recibe una fecha
  vacia, el servidor la sella en `America/Bogota` con `Utilities.formatDate`.
- **Al leer** (backend v21): `getHistorial` y `getAjustes` normalizan las
  columnas B (Fecha Pedido) y L (Fecha de Entrega) a texto `yyyy-MM-dd` en
  Bogota antes de serializar a JSON, evitando el desfase de un dia que
  producia la serializacion ISO/UTC cuando Sheets convertia el texto en Date.

Regla para codigo nuevo: nunca derivar una fecha de calendario de
`toISOString()`; usar los helpers existentes (`fechaBogotaISO()` en el frontend,
`normalizarFechaCelda()` / `Utilities.formatDate(..., 'America/Bogota', ...)` en
el backend).

## Historial de cambios relevantes

### Frontend

| Version | Cambio |
| --- | --- |
| v39 | FIX zona horaria: la fecha del pedido se generaba con `toISOString()` (UTC), asi que desde la tarde/noche los pedidos quedaban con fecha del dia siguiente. Ahora `fechaBogotaISO()` fuerza `America/Bogota`. |
| v40 | FIX perdida de datos: el boton Editar del Historico inicializaba el formulario sin `fechaEntrega` ni `notaCredito`; al guardar, esas columnas (L y Q) se sobreescribian con vacio. Ahora se inicializan con los valores actuales. En `AjustePedidos.tsx`, las lineas nuevas se enviaban con la propiedad `nOrden` en lugar de `numeroOrden` y quedaban huerfanas (columna A vacia); corregido. |
| v41 | FIX colision de ordenes: el numero de orden usaba resolucion de 1 segundo y dos pedidos simultaneos se fusionaban; ahora `generarNumeroOrden()` usa milisegundos + aleatorio (15 digitos, entero exacto en Sheets). FIX falso exito: el servicio `appendPedido` nunca lanza excepcion, asi que el contador de errores siempre era 0 y se mostraba "guardado correctamente" aunque nada se guardara; ahora se valida el retorno linea por linea: fallo total conserva el carrito, fallo parcial deja solo las lineas fallidas para reintentar y no descarga PDF automatico. |
| v43 | Se restaura la numeracion original por segundos Unix (formato 1783xxxxxx) por decision de continuidad del negocio. Trade-off documentado en el codigo: dos guardados en el MISMO segundo exacto se fusionarian (comportamiento historico, evento raro); el doble clic sigue bloqueado por el estado saving. Se conservan los fixes v39-v41. |
| v44 | Guardado en BATCH: todas las lineas del pedido viajan en una sola peticion atomica (appendPedidoBatch); si el backend no lo soporta, cae automaticamente al modo linea por linea. Historial con cache compartido de 60s entre componentes. Historico paginado a 90 dias con boton "Cargar todo". Eliminado el codigo muerto idBusq. Requiere backend v22 para el modo batch. |
| v45 | El "Reporte de Facturas" genera su fecha/hora en America/Bogota (antes: zona del dispositivo). Junto con el fix de pdfGenerator.ts del mismo push, NINGUNA fecha del sistema depende ya del reloj del usuario. |

### Backend (Apps Script)

| Version | Cambio |
| --- | --- |
| v21 | Token compartido en todas las escrituras (Script Property `API_TOKEN`, con modo compatibilidad si no esta configurada). `getInventarioMaestro` solo lectura (elimina operacion destructiva por GET). Anti fuerza bruta admin (5 intentos / 10 min). Fallback de fecha del servidor en `America/Bogota`. Normalizacion de fechas (columnas B y L) en `getHistorial`/`getAjustes`. `actualizarFactura` con updates parciales: solo escribe los campos presentes en el body (`undefined` = no tocar; `''` = borrar intencionalmente). |
| v22 | Nuevo action appendPedidoBatch: todas las lineas de un pedido en una sola escritura (setValues) atomica bajo LockService (max 500 lineas), con las mismas defensas del v21 (token, fecha de servidor). getHistorial paginado: por defecto ultimos 90 dias MAS todos los pendientes de documentar (siempre incluidos); parametros ?desde=YYYY-MM-DD y ?desde=all. Fixes menores: typo consumptionReal, condicion idxTel<3, y toISOString() en generarInventarioMaestro (ahora America/Bogota). |

Notas de operacion tras estos cambios:

- Los numeros de orden nuevos tienen 15 digitos (antes 10). Es esperado, no un error. Conviven con los antiguos porque todo el sistema compara el numero como texto.
- Los datos ya danados por los bugs anteriores no se reparan solos: filas con columna A vacia en BASE DE PEDIDOS son lineas huerfanas del bug de Ajustes (rellenables a mano); fechas de entrega o notas de credito borradas pueden recuperarse desde Archivo > Historial de versiones del Sheet.

## Estructura de Google Sheets

El spreadsheet "FORMATO DE PEDIDOS" contiene, entre otras, las siguientes hojas:

| Hoja | Descripcion |
| --- | --- |
| PROVEEDORES | Lista de proveedores y sus datos de contacto |
| ARTICULOS | Articulos / productos por proveedor |
| CATALOGO_COMPRAS | Catalogo de compras |
| MASTER_PEDIDO / DETALLE_PEDIDO | Estructura de pedidos |
| BASE DE PEDIDOS | Registro historico de pedidos (escritura) |
| BASE DE COMPRAS | Registro de compras |
| UNIDAD DE MEDIDA | Unidades y factores de conversion |
| SEDE | Sedes de entrega |
| MAXIMO Y MINIMOS | Minimos y maximos por sede/producto |
| CONFIG | Contrasena del panel Admin (celda B1) |

Columnas de BASE DE PEDIDOS: A=N Orden, B=Fecha Pedido, C=Sede, D=Proveedor,
E=Codigo, F=Insumo/Articulo, G=Cantidad, H=Correo, I=Responsable,
J=Observacion Pedido, K=Tipo(MedioPago), L=Fecha de Entrega, M=Numero de Factura,
N=Forma de Pago, O=Observacion Factura, P=Pedido de Compra ERP, Q=Nota Credito.

La forma exacta de leer cada hoja la define el backend de Apps Script (ver `apps-script-backend.js`).

## Estructura de Archivos (src/)

```
src/
  App.tsx              # Componente principal con las pestanas
  main.tsx             # Punto de entrada
  index.css            # Estilos (Tailwind)
  types.ts             # Tipos TypeScript
  config.ts            # UNICA fuente de verdad: APPS_SCRIPT_URL y API_TOKEN
  components/
    SheetsOrderForm.tsx  # Formulario de pedido + historial + PDF (v41)
    AjustePedidos.tsx    # Ajuste de pedidos existentes
    AdminPanel.tsx       # Panel de administracion
  services/
    googleSheets.ts      # Cliente del backend Apps Script (envia token en escrituras)
    adminApi.ts          # Cliente del panel Admin (envia token + contrasena)
  utils/
    pdfGenerator.ts      # Generacion de PDF con jsPDF

apps-script-backend.js   # Codigo del backend (Web App de Apps Script, v21)
```

## Generacion de PDF

El PDF de la orden de compra se genera en el navegador con jsPDF (cargado por CDN). Incluye encabezado, datos de proveedor y sede, tabla de productos y totales.

## Codigo legacy (historial)

La arquitectura anterior basada en Firebase fue eliminada por completo: primero
sus archivos fuente y luego (push de limpieza) sus dependencias en package.json
(`firebase`, `express`, `@google/genai`, `html2pdf.js`, `dotenv`, `motion`, y
las devDependencies huerfanas). El `index.html` tambien dejo de cargar
html2pdf.js por CDN (nada lo usaba; el PDF lo genera pdfGenerator.ts cargando
jsPDF bajo demanda). Si aparece una referencia a Firebase/Gemini/Sheets API en
documentacion vieja, es obsoleta.

## Solucion de problemas

| Sintoma | Causa probable | Solucion |
| --- | --- | --- |
| "No autorizado: token invalido o ausente" al guardar | `VITE_API_TOKEN` (Vercel) y `API_TOKEN` (Script Property) no coinciden, o el frontend publicado es anterior a la variable | Verificar que ambos valores sean identicos (sin espacios) y que hubo un deploy de Vercel DESPUES de crear la variable. Rollback: borrar la Script Property `API_TOKEN`. |
| Pedidos con fecha del dia siguiente | Frontend anterior a v39 en cache | Confirmar version publicada y hacer hard refresh (Ctrl+Shift+R). |
| "Demasiados intentos fallidos" en Admin | Anti fuerza bruta activado (5 intentos) | Esperar 10 minutos e intentar con la contrasena correcta. |
| El sitio no refleja una variable nueva de Vercel | Las `VITE_*` se incrustan en el build | Hacer push o Redeploy despues de cambiar la variable. |

## Proximos pasos recomendados (en orden de prioridad)

- Agregar autenticacion real de usuarios: sustituye la limitacion del token en
  el bundle y permite proteger tambien las LECTURAS (hoy abiertas).
- Reactivar el chequeo de tipos (quitar los @ts-nocheck).
- Dividir el componente SheetsOrderForm.tsx en piezas mas pequenas.
- Validar las entradas de texto libre en el formulario.

Completados: guardado en batch y paginacion del historial (backend v22 /
frontend v44), fixes menores del backend (v22), limpieza de dependencias y
codigo muerto, y zona horaria unificada en America/Bogota en todo el sistema
(v39, v21, v45).

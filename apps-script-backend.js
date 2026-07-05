// Apps Script - Pedidos v22 - Batch + Historial paginado + Fixes menores
//
// ============================================================================
// CAMBIOS v21 -> v22:
// ============================================================================
// [RENDIMIENTO]
//   1. appendPedidoBatch: guarda TODAS las lineas de un pedido en UNA sola
//      peticion y UNA sola escritura (setValues), atomico bajo LockService.
//      Antes: una peticion HTTP por linea (25 articulos = 25 llamadas).
//   2. getHistorial paginado: por defecto devuelve los ultimos 90 dias
//      MAS todos los pedidos pendientes de documentar (sin factura o sin
//      numero de sistema), sin importar su antiguedad, para que la lista de
//      pendientes NUNCA pierda nada. Parametros: ?desde=YYYY-MM-DD para otra
//      fecha, ?desde=all para el historial completo.
// [FIXES MENORES - punto 10 del diagnostico]
//   3. generarInventarioMaestro: eliminado el typo "consumptionReal"
//      (variable global implicita accidental).
//   4. getDatos/sedes: "if (idxTel < 3)" corregido a "if (idxTel < 0)"
//      (pisaba la columna Telefono si estaba en las posiciones 0-2).
//   5. generarInventarioMaestro: la fecha de actualizacion ya no usa
//      toISOString() (UTC); ahora Utilities.formatDate en America/Bogota.
//
// DESPLIEGUE: pegar completo y Deploy -> Manage deployments -> Edit ->
// Version: New version -> Deploy. Verificar que /exec responda "version": 22.
// Compatible con frontend v43 (que aun guarda linea por linea) y v44 (batch).
//
// ============================================================================
// CAMBIOS v20 -> v21 (ya en produccion):
// ============================================================================
// [SEGURIDAD - punto 5]
//   1. Token compartido: TODAS las escrituras (doPost) exigen body.token si la
//      Script Property API_TOKEN esta configurada. Sin configurar, no se exige
//      (modo compatibilidad para migrar sin downtime).
//   2. getInventarioMaestro es ahora SOLO LECTURA: ya no dispara la
//      regeneracion destructiva (que borra y recrea hojas) desde un GET publico.
//      generarInventarioMaestro() solo se ejecuta manualmente desde el editor.
//   3. Anti fuerza bruta en el admin: tras 5 contrasenas incorrectas, el login
//      admin se bloquea 10 minutos (contador en CacheService).
// [FECHAS - punto 6]
//   4. appendPedido: si la fecha llega vacia, el SERVIDOR la genera en zona
//      America/Bogota (defensa en profundidad del fix v39 del frontend).
//   5. getHistorial y getAjustes: las columnas B (Fecha Pedido) y L (Fecha de
//      Entrega) se normalizan a texto 'yyyy-MM-dd' en zona America/Bogota
//      cuando Sheets las devuelve como Date. Evita el desfase de un dia al
//      serializar a JSON si la zona del script no es Bogota.
// [UPDATES PARCIALES - punto 7]
//   6. actualizarFactura: solo escribe los campos PRESENTES en el body
//      (undefined = no tocar). Ningun cliente puede volver a borrar la Fecha
//      de Entrega o la Nota de Credito por omitir un campo.
//
// ============================================================================
// CONFIGURACION REQUERIDA (hacer EN ESTE ORDEN para no tumbar produccion):
// ============================================================================
// PASO 1. Pegar este codigo y desplegar: Deploy -> Manage deployments ->
//         (lapiz) Edit -> Version: New version -> Deploy.
//         (Todo sigue funcionando igual: el token aun no se exige.)
// PASO 2. Zona horaria del script: Configuracion del proyecto (engranaje) ->
//         Zona horaria -> (GMT-05:00) Bogota. O en appsscript.json:
//         { "timeZone": "America/Bogota", ... }
// PASO 3. En Vercel: Settings -> Environment Variables -> agregar
//         VITE_API_TOKEN = <valor largo aleatorio> y hacer redeploy del
//         frontend (ya actualizado para enviar el token).
// PASO 4. Aqui en Apps Script: Configuracion del proyecto -> Propiedades del
//         script -> Agregar propiedad: API_TOKEN = <EL MISMO VALOR del paso 3>.
//         Desde ese momento el token se exige (sin re-desplegar).
// ROLLBACK: borrar la propiedad API_TOKEN -> se deja de exigir al instante.
//
// NOTA HONESTA DE SEGURIDAD: el token viaja en el bundle del frontend, asi que
// cualquiera que use la app puede extraerlo con las DevTools. Este cambio
// protege contra el escaneo/uso de la URL filtrada (logs, referrers, enlaces
// reenviados), que era el vector principal, pero NO sustituye una
// autenticacion real de usuarios (pendiente en la lista de mejoras).
//
//  // Columnas BASE DE PEDIDOS (sin columna "Unidad"):
//  // A=nOrden, B=Fecha, C=Sede, D=Proveedor, E=Codigo, F=Insumo/Articulo,
//  // G=Cantidad, H=Correo, I=Responsable, J=Observacion Pedido, K=Tipo(MedioPago),
//  // L=Fecha Entrega, M=NroFactura, N=FormaPago, O=ObsFactura, P=PedidoCompraERP, Q=NotaCredito

var ID_HOJA   = '1OxQGrFYOLyrai3PhxK-ZVmADzr56IssxuC2OWcc_aMM';
var HOJA_PEDIDOS  = 'BASE DE PEDIDOS';
var HOJA_COMPRAS  = 'BASE DE COMPRAS';
var HOJA_SEDES    = 'CED';
var HOJA_PROVINFO = 'Informacion del proveedor';

var ENCABEZADOS_PEDIDOS = [
  'N° Orden','Fecha Pedido','Sede','Proveedor','Codigo','Insumo / Articulo',
  'Cantidad','Correo','Responsable','Observacion Pedido',
  'Tipo','Fecha de Entrega Pedido','Numero de Factura','Forma de Pago','Observacion Factura',
  'Pedido de Compra ERP','Numero Nota Credito'
];

function corsOutput(obj) {
  var output = ContentService.createTextOutput(JSON.stringify(obj));
  output.setMimeType(ContentService.MimeType.JSON);
  return output;
}

// ─── v21 · Seguridad: token compartido para escrituras ────────────────────────
// El token real vive en Propiedades del Script (API_TOKEN). Si NO esta
// configurado, se permite todo (modo compatibilidad para migrar sin downtime).
function validarToken(token) {
  var real = '';
  try {
    real = String(PropertiesService.getScriptProperties().getProperty('API_TOKEN') || '').trim();
  } catch (e) {
    real = '';
  }
  if (!real) return true; // API_TOKEN sin configurar: no se exige todavia.
  return String(token || '').trim() === real;
}

// ─── v21 · Seguridad: anti fuerza bruta del admin ─────────────────────────────
// Tras ADMIN_MAX_INTENTOS contrasenas incorrectas, el login admin queda
// bloqueado ADMIN_BLOQUEO_SEG segundos (contador global en CacheService).
var ADMIN_MAX_INTENTOS = 5;
var ADMIN_BLOQUEO_SEG  = 600; // 10 minutos

function adminEstaBloqueado() {
  try {
    var n = parseInt(CacheService.getScriptCache().get('admin_fails') || '0', 10);
    return n >= ADMIN_MAX_INTENTOS;
  } catch (e) { return false; }
}
function adminRegistrarFallo() {
  try {
    var cache = CacheService.getScriptCache();
    var n = parseInt(cache.get('admin_fails') || '0', 10) + 1;
    cache.put('admin_fails', String(n), ADMIN_BLOQUEO_SEG);
  } catch (e) {}
}
function adminLimpiarFallos() {
  try { CacheService.getScriptCache().remove('admin_fails'); } catch (e) {}
}

// ─── v21 · Fechas: normalizacion servidor en zona America/Bogota ──────────────
// Sheets suele convertir el texto 'yyyy-MM-dd' en tipo Date. Al serializar a
// JSON, ese Date sale en ISO UTC y, si la zona del script no es Bogota, puede
// quedar corrido UN DIA. Estas funciones devuelven siempre texto 'yyyy-MM-dd'
// calculado en America/Bogota, sin importar la zona del script.
function normalizarFechaCelda(valor) {
  if (valor instanceof Date) {
    return Utilities.formatDate(valor, 'America/Bogota', 'yyyy-MM-dd');
  }
  return valor;
}
function normalizarFechasFilas(rows) {
  for (var i = 0; i < rows.length; i++) {
    if (!rows[i]) continue;
    rows[i][1]  = normalizarFechaCelda(rows[i][1]);   // B = Fecha Pedido
    rows[i][11] = normalizarFechaCelda(rows[i][11]);  // L = Fecha de Entrega
  }
  return rows;
}

function doGet(e) {
  var action = e && e.parameter && e.parameter.action;
  if (action === 'getDatos')    return getDatos();
  if (action === 'getHistorial') return getHistorial(e);
  if (action === 'getAjustes')  return getAjustes();
  if (action === 'getMinMax')   return getMinMax();
  if ( action === 'getInventarioMaestro' ) return getInventarioMaestroHandler ( ) ;
  if (action === 'getInvSugerido') return getInvSugeridoHandler();
  return corsOutput({ ok: true, status: 'API activa', version : 22 });
}

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    var action = body.action;
    // v21 (seguridad): TODAS las escrituras exigen token valido (si API_TOKEN
    // esta configurada en Propiedades del Script). Aplica tambien al admin.
    if (!validarToken(body.token)) {
      return corsOutput({ ok: false, error: 'No autorizado: token invalido o ausente.' });
    }
    if (action === 'appendPedido')       return appendPedidoHandler(body);
    if (action === 'appendPedidoBatch')  return appendPedidoBatchHandler(body);
    if (action === 'actualizarFactura')  return actualizarFacturaHandler(body);
    if (action === 'actualizarPedido')   return actualizarPedidoHandler(body);
    if (action === 'actualizarNumeroPedidoSistema') return actualizarNumeroPedidoSistemaHandler(body);
    if (action === 'adminGetData') return adminGetData(body);
    if (action === 'adminUpsert')  return adminUpsert(body);
    if (action === 'adminDelete')  return adminDelete(body);
    return corsOutput({ ok: false, error: 'Accion desconocida: ' + action });
  } catch(err) {
    return corsOutput({ ok: false, error: 'doPost error: ' + err.message });
  }
}

// ─── getDatos ────────────────────────────────────────────────────────────────
function construirMapaUnidadDesdeCompras(ss) {
  var mapa = {};
  try {
    var hojaCompras = ss.getSheetByName(HOJA_COMPRAS);
    if (!hojaCompras) return mapa;
    var lastRow = hojaCompras.getLastRow();
    var lastCol = hojaCompras.getLastColumn();
    if (lastRow < 2 || lastCol < 4) return mapa; // se requiere al menos hasta la Columna D
    var datos = hojaCompras.getRange(1, 1, lastRow, 4).getValues(); // Columnas A:D
    for (var i = 1; i < datos.length; i++) {
      var codigo = String(datos[i][0] || '').trim().toUpperCase(); // Columna A = codigo (clave)
      var unidad = String(datos[i][3] || '').trim();               // Columna D = unidad (resultado)
      if (!codigo) continue;
      // Primera coincidencia con valor gana (igual que BUSCARV con coincidencia exacta).
      if (!mapa[codigo]) mapa[codigo] = unidad;
    }
  } catch (e) {
    // Ante cualquier error devolvemos lo mapeado hasta el momento; nunca rompe getHistorial.
  }
  return mapa;
}

function getDatos() {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);

    var hojaCompras = ss.getSheetByName(HOJA_COMPRAS);
    var articulosPorProveedor = {};
    if (hojaCompras) {
      var datos = hojaCompras.getDataRange().getValues();
      var encabezados = datos[0] || [];
      var idxCod  = encabezados.indexOf('Codigo de Barras'); if (idxCod  < 0) idxCod  = encabezados.indexOf('Codigo');     if (idxCod  < 0) idxCod  = 0;
      var idxArt  = encabezados.indexOf('ArtAculo');         if (idxArt  < 0) idxArt  = encabezados.indexOf('Articulo');   if (idxArt  < 0) idxArt  = 1;
      var idxSub  = encabezados.indexOf('SubArticulo');      if (idxSub  < 0) idxSub  = encabezados.indexOf('subArticulo');if (idxSub  < 0) idxSub  = 2;
      var idxFam  = encabezados.indexOf('Subfamilia');       if (idxFam  < 0) idxFam  = encabezados.indexOf('subfamilia'); if (idxFam  < 0) idxFam  = -1;
      var idxUni  = encabezados.indexOf('unidad de medida'); if (idxUni  < 0) idxUni  = encabezados.indexOf('Unidad de medida'); if (idxUni < 0) idxUni = encabezados.indexOf('Unidad'); if (idxUni < 0) idxUni = -1;

      for (var i = 1; i < datos.length; i++) {
        var row = datos[i];
        var cod = String(row[idxCod] || '').trim();
        var art = String(row[idxArt] || '').trim();
        var sub = String(row[idxSub] || '').trim();
        var fam = idxFam >= 0 ? String(row[idxFam] || '').trim() : '';
        var uni = idxUni >= 0 ? String(row[idxUni] || '').trim() : '';
        if (!art || !sub) continue;
        var codL = cod.toLowerCase();
        if (codL === 'proveedor' || codL === 'codigo' || codL.indexOf('barras') >= 0) continue;
        if (art.toLowerCase() === 'proveedor') continue;
        if (!articulosPorProveedor[art]) articulosPorProveedor[art] = [];
        articulosPorProveedor[art].push({ codigo: cod, articulo: art, subArticulo: sub, subfamilia: fam, unidad: uni });
      }
    }

    var hojaSedes = ss.getSheetByName(HOJA_SEDES) || ss.getSheetByName('SEDE') || ss.getSheetByName('Sedes') || ss.getSheetByName('sedes') || ss.getSheetByName('CED') || ss.getSheetByName('Ced');
    var sedes = [];
    if (hojaSedes) {
      var sdDatos = hojaSedes.getDataRange().getValues();
      var sdEnc = sdDatos[0] || [];
      var idxNom = sdEnc.indexOf('Sede');      if (idxNom < 0) idxNom = sdEnc.indexOf('SEDE');   if (idxNom < 0) idxNom = sdEnc.indexOf('nombre'); if (idxNom < 0) idxNom = 0;
      var idxDir = sdEnc.indexOf('Direccion'); if (idxDir < 0) idxDir = sdEnc.indexOf('Dirección'); if (idxDir < 0) idxDir = sdEnc.indexOf('direccion'); if (idxDir < 0) idxDir = 1;
      var idxHor = sdEnc.indexOf('Horario');   if (idxHor < 0) idxHor = sdEnc.indexOf('horario'); if (idxHor < 0) idxHor = sdEnc.indexOf('Hora de entrega'); if (idxHor < 0) idxHor = 2;
      var idxTel = sdEnc.indexOf('Telefono');  if (idxTel < 0) idxTel = sdEnc.indexOf('Teléfono'); if (idxTel < 0) idxTel = sdEnc.indexOf('telefono'); if (idxTel < 0) idxTel = 3; // v22: era '< 3' y pisaba la columna Telefono si estaba en posiciones 0-2
      for (var si = 1; si < sdDatos.length; si++) {
        var sr = sdDatos[si];
        var nomS = String(sr[idxNom] || '').trim();
        if (!nomS) continue;
        sedes.push({ nombre: nomS, direccion: String(sr[idxDir] || '').trim(), horaEntrega: String(sr[idxHor] || '').trim(), telefono: String(sr[idxTel] || '').trim() });
      }
    }

    // --- Proveedores desde BASE DE COMPRAS (col B=nombre, F=telefono, G=correo, H=asesor)
    var proveedoresMap = {};
    if ( hojaCompras ) {
      var bcDatos = hojaCompras . getDataRange ( ) . getValues ( ) ;
      var bcEnc = bcDatos [ 0 ] || [ ] ;
      var idxProv = bcEnc . indexOf ( 'Proveedor' ) ; if ( idxProv < 0 ) idxProv = 1 ;
      var idxTel  = bcEnc . indexOf ( 'Telefono ' ) ; if ( idxTel  < 0 ) idxTel  = bcEnc . indexOf ( 'Telefono' ) ; if ( idxTel < 0 ) idxTel = 5 ;
      var idxCor  = bcEnc . indexOf ( 'correo' )    ; if ( idxCor  < 0 ) idxCor  = bcEnc . indexOf ( 'Correo' )  ; if ( idxCor < 0 ) idxCor = 6 ;
      var idxAse  = bcEnc . indexOf ( 'Asesor' )    ; if ( idxAse  < 0 ) idxAse  = 7 ;
      for ( var bi = 1 ; bi < bcDatos . length ; bi ++ ) {
        var br = bcDatos [ bi ] ;
        var pNom = String ( br [ idxProv ] || '' ) . trim ( ) ;
        if ( ! pNom ) continue ;
        if ( ! proveedoresMap [ pNom ] ) {
          var telCrudo = String ( br [ idxTel ] || '' ) . trim ( ) ;
          var correoCrudo = String ( br [ idxCor ] || '' ) . trim ( ) ;
          var asesorCrudo = String ( br [ idxAse ] || '' ) . trim ( ) ;
          
          // MEJORA: Propiedades mapeadas de forma múltiple para garantizar compatibilidad con los botones del frontend
          proveedoresMap [ pNom ] = {
            nombre : pNom ,
            nit : '---' ,
            telefono : telCrudo ,
            tel : telCrudo ,
            correo : correoCrudo ,
            email : correoCrudo ,
            asesor : asesorCrudo ,
            contacto : asesorCrudo
          } ;
        }
      }
    }
    var proveedores = Object . values ( proveedoresMap ) ;
    // ── Leer hoja MAXIMO Y MINIMOS (min/max por sede) ───────────────────────────
    var minMaxMap = {};
    var mmSheet = null;
    var allSheets = ss.getSheets();
    for (var si = 0; si < allSheets.length; si++) {
      var sn = allSheets[si].getName().toUpperCase()
               .replace(/[\u00C1\u00E1]/g,'A')
               .replace(/[\u00C9\u00E9]/g,'E')
               .replace(/[\u00CD\u00ED]/g,'I')
               .replace(/[\u00D3\u00F3]/g,'O')
               .replace(/[\u00DA\u00FA]/g,'U');
      if (sn === 'MAXIMO Y MINIMOS' || sn === 'MAXIMOS Y MINIMOS') {
        mmSheet = allSheets[si]; break;
      }
    }
    if (mmSheet) {
      var mmData = mmSheet.getDataRange().getValues();
      for (var mi = 1; mi < mmData.length; mi++) {
        var mmSedeRaw = String(mmData[mi][0] || '').trim().toUpperCase();
        var mmArtRaw  = String(mmData[mi][1] || '').trim().toUpperCase();
        var mmSubArt = String(mmData[mi][2] || '').trim().toUpperCase(); // Col C = SubArtículo (unidad de inventario)
        var mmMin  = mmData[mi][5]; // Col F = Mínimo
        var mmMax  = mmData[mi][6]; // Col G = Máximo
        if (!mmSedeRaw || !mmArtRaw) continue;
        // Guardar con clave RAW (sin normalizar tildes) para coincidencia exacta
        // El frontend también usa toUpperCase() sin normalizar tildes, así que deben coincidir
        var mmKey = mmSedeRaw + '|' + mmArtRaw;
        var mmMinFmt = '';
        var mmMaxFmt = '';
        // Formato: máximo 2 decimales, 0 si es entero
        if (mmMin !== '' && mmMin !== undefined && mmMin !== null) {
          var mN = parseFloat(String(mmMin));
          if (!isNaN(mN)) {
            mmMinFmt = (mN === Math.floor(mN)) ? String(Math.floor(mN)) : mN.toFixed(2).replace(/\.?0+$/, '');
          }
        }
        if (mmMax !== '' && mmMax !== undefined && mmMax !== null) {
          var mX = parseFloat(String(mmMax));
          if (!isNaN(mX)) {
            mmMaxFmt = (mX === Math.floor(mX)) ? String(Math.floor(mX)) : mX.toFixed(2).replace(/\.?0+$/, '');
          }
        }
        minMaxMap[mmKey] = { minimo: mmMinFmt, maximo: mmMaxFmt, unidadInv: mmSubArt };
      }
    }
    // ─────────────────────────────────────────────────────────────────────────

    // ── Leer hoja UNDIAD DE MEDIDA (factor de conversión por unidad de compra) ──
    var unidadMedidaMap = {};
    var umSheet = null;
    var allSheets2 = ss.getSheets();
    for (var ui = 0; ui < allSheets2.length; ui++) {
      var uName = allSheets2[ui].getName().toUpperCase()
                  .replace(/[\u00C1\u00E1]/g,'A').replace(/[\u00C9\u00E9]/g,'E')
                  .replace(/[\u00CD\u00ED]/g,'I').replace(/[\u00D3\u00F3]/g,'O')
                  .replace(/[\u00DA\u00FA]/g,'U');
      if (uName.indexOf('MEDIDA') >= 0 || uName.indexOf('UNDIAD') >= 0 || uName.indexOf('UNIDAD') >= 0) {
        umSheet = allSheets2[ui]; break;
      }
    }
    if (umSheet) {
      var umData = umSheet.getDataRange().getValues();
      for (var umi = 1; umi < umData.length; umi++) {
        // Col B (idx 1) = nombre unidad, Col C (idx 2) = factor de conversión
        var umNombre = String(umData[umi][1] || '').trim().toUpperCase();
        var umFactor = parseFloat(String(umData[umi][2] || ''));
        if (!umNombre || isNaN(umFactor) || umFactor <= 0) continue;
        // Si ya existe, mantener el primero encontrado (evitar duplicados con factor 1)
        if (!unidadMedidaMap[umNombre]) {
          unidadMedidaMap[umNombre] = umFactor;
        }
      }
    }
    // ─────────────────────────────────────────────────────────────────────────
    // ── Construir mapa de unidad de compra por artículo (subArticulo -> unidadCompra) ──
    var articuloUnidadMap = {};
    Object.keys(articulosPorProveedor).forEach(function(prov) {
      (articulosPorProveedor[prov] || []).forEach(function(row) {
        var sub = (row.subArticulo || '').trim().toUpperCase();
        var uni = (row.unidad || '').trim().toUpperCase();
        if (sub && uni && !articuloUnidadMap[sub]) {
          articuloUnidadMap[sub] = uni;
        }
      });
    });

    // ── Construir minMaxConvertidoMap: valores ya divididos por factor de conversión ──
    var minMaxConvertidoMap = {};
    Object.keys(minMaxMap).forEach(function(key) {
      var entry = minMaxMap[key];
      // key = "SEDE|ARTICULO" -> extraer el artículo
      var pipeIdx = key.indexOf('|');
      var artKey = pipeIdx >= 0 ? key.substring(pipeIdx + 1) : key;
      // Buscar unidad de compra para este artículo
      var unidadCompra = articuloUnidadMap[artKey] || '';
      var factor = unidadCompra && unidadMedidaMap[unidadCompra] ? unidadMedidaMap[unidadCompra] : 1;
      var rawMin = parseFloat(String(entry.minimo || ''));
      var rawMax = parseFloat(String(entry.maximo || ''));
      var convMin = '';
      var convMax = '';
      if (!isNaN(rawMin) && rawMin !== 0) {
        var cm = rawMin / factor;
        convMin = (cm === Math.floor(cm)) ? String(Math.floor(cm)) : parseFloat(cm.toFixed(4)).toString();
      }
      if (!isNaN(rawMax) && rawMax !== 0) {
        var cx = rawMax / factor;
        convMax = (cx === Math.floor(cx)) ? String(Math.floor(cx)) : parseFloat(cx.toFixed(4)).toString();
      }
      minMaxConvertidoMap[key] = { minimo: convMin, maximo: convMax };
    });
    // ──────────────────────────────────────────────────────────────────────────────────

    return corsOutput({ ok: true, articulosPorProveedor: articulosPorProveedor, sedes: sedes, proveedores: proveedores, minMaxMap: minMaxMap, unidadMedidaMap: unidadMedidaMap, minMaxConvertidoMap: minMaxConvertidoMap });
  } catch(err) {
    return corsOutput({ ok: false, error: 'getDatos: ' + err.message });
  }
}

// ─── getHistorial ─────────────────────────────────────────────────────────────
// v22: paginado por fecha. Parametro opcional ?desde=YYYY-MM-DD (por defecto,
// ultimos 90 dias en zona Bogota) o ?desde=all para el historial completo.
// REGLA CLAVE: las filas PENDIENTES de documentar (sin Numero de Factura en
// col M o sin Pedido ERP en col P) se incluyen SIEMPRE, sin importar su
// antiguedad, para que la lista de pendientes nunca pierda pedidos viejos.
function fechaDesdePorDefecto() {
  var d = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  return Utilities.formatDate(d, 'America/Bogota', 'yyyy-MM-dd');
}

function getHistorial(e) {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_PEDIDOS);
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja ' + HOJA_PEDIDOS + ' no encontrada' });
    var last = hoja.getLastRow();
    if (last < 2) return corsOutput({ ok: true, rows: [], unidadPorCodigo: {} });
 
    // Filas tal cual: 17 columnas. v21: las columnas de fecha (B y L) se
    // normalizan a texto 'yyyy-MM-dd' en zona America/Bogota para que el JSON
    // nunca las corra un dia por serializacion UTC.
    var rows = normalizarFechasFilas(hoja.getRange(2, 1, last - 1, 17).getValues());

    // v22: filtro por fecha con union de pendientes.
    var desdeParam = String((e && e.parameter && e.parameter.desde) || '').trim();
    var desdeAplicado = 'all';
    if (desdeParam !== 'all') {
      var desde = /^\d{4}-\d{2}-\d{2}$/.test(desdeParam) ? desdeParam : fechaDesdePorDefecto();
      desdeAplicado = desde;
      rows = rows.filter(function(r) {
        var pendiente = !String(r[12] || '').trim() || !String(r[15] || '').trim(); // sin M o sin P
        return pendiente || String(r[1] || '') >= desde;
      });
    }
 
    // BUSCARV servidor: codigo (Col E) -> BASE DE COMPRAS Col A -> Col D (unidad).
    // Va en un mapa aparte; NO se altera ninguna celda de `rows`.
    var unidadPorCodigo = construirMapaUnidadDesdeCompras(ss);
 
    return corsOutput({ ok: true, rows: rows, unidadPorCodigo: unidadPorCodigo, desde: desdeAplicado });
  } catch(err) {
    return corsOutput({ ok: false, error: 'getHistorial: ' + err.message });
  }
}

// ─── getAjustes ───────────────────────────────────────────────────────────────
function getAjustes() {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_PEDIDOS);
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja no encontrada' });
    var last = hoja.getLastRow();
    if (last < 2) return corsOutput({ ok: true, rows: [] });
    var rows = normalizarFechasFilas(hoja.getRange(2, 1, last - 1, 17).getValues()); // v21: fechas B y L normalizadas
    // Pendientes = sin Numero de Factura (columna M / índice 12).
    var pendientes = rows.filter(function(r){ return !String(r[12]||'').trim(); });
    return corsOutput({ ok: true, rows: pendientes });
  } catch(err) {
    return corsOutput({ ok: false, error: 'getAjustes: ' + err.message });
  }
}

// ─── getMinMax ────────────────────────────────────────────────────────────────
//  FIX: la cantidad se leía de r[7] (H = Correo). Ahora se lee de r[6] (G = Cantidad).
function getMinMax() {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_PEDIDOS);
    if (!hoja) return corsOutput({ ok: true, minMax: {} });
    var last = hoja.getLastRow();
    if (last < 2) return corsOutput({ ok: true, minMax: {} });
    var rows = hoja.getRange(2, 1, last - 1, 16).getValues();

    // Acumular por codigo: { totalCantidad, diasSet }
    var acum = {};
    rows.forEach(function(r) {
      var codigo = String(r[4] || '').trim();              // E = Codigo
      var articulo = String(r[5] || '').trim();            // F = Articulo
      var cantidad = parseFloat(String(r[6] || '0')) || 0; // G = Cantidad  (antes r[7])
      var fecha = r[1];                                    // B = Fecha
      if (!codigo && !articulo) return;
      var key = codigo || articulo;
      if (!acum[key]) {
        acum[key] = { codigo: codigo, articulo: articulo, totalCantidad: 0, diasSet: {} };
      }
      acum[key].totalCantidad += cantidad;
      var diaStr = '';
      if (fecha instanceof Date) {
        diaStr = Utilities.formatDate(fecha, 'America/Bogota', 'yyyy-MM-dd');
      } else {
        diaStr = String(fecha || '').split('T')[0].substring(0, 10);
      }
      if (diaStr && diaStr.length >= 8) acum[key].diasSet[diaStr] = true;
    });

    var minMax = {};
    Object.keys(acum).forEach(function(key) {
      var a = acum[key];
      var numDias = Object.keys(a.diasSet).length || 1;
      var promDiario = a.totalCantidad / numDias;
      minMax[key] = {
        codigo: a.codigo,
        articulo: a.articulo,
        promDiario: Math.round(promDiario * 100) / 100,
        min: Math.round(promDiario * 100) / 100,       // 1 dia
        max: Math.round(promDiario * 3 * 100) / 100,   // 3 dias
        totalCantidad: Math.round(a.totalCantidad * 100) / 100,
        numDias: numDias
      };
    });

    return corsOutput({ ok: true, minMax: minMax });
  } catch(err) {
    return corsOutput({ ok: false, error: 'getMinMax: ' + err.message });
  }
}

// ─── appendPedidoHandler ─────────────────────────────────────────────────────
function appendPedidoHandler(body) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);

    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_PEDIDOS);
    if (!hoja) {
      hoja = ss.insertSheet(HOJA_PEDIDOS);
      hoja.appendRow(ENCABEZADOS_PEDIDOS);
    }
    if (hoja.getLastRow() === 0) hoja.appendRow(ENCABEZADOS_PEDIDOS);

    // v21 (fechas): defensa en profundidad. Si la fecha llega vacia (cliente
    // viejo cacheado, fallo parcial, tercero), el SERVIDOR la sella en zona
    // America/Bogota. Nunca mas una columna B vacia o en UTC.
    var fechaPedido = String(body.fecha || '').trim();
    if (!fechaPedido) {
      fechaPedido = Utilities.formatDate(new Date(), 'America/Bogota', 'yyyy-MM-dd');
    }

    // ORDEN CORRECTO (16 columnas A..P, SIN "Unidad"):
    hoja.appendRow([
      body.nOrden || '',         // A = N° Orden
      fechaPedido,               // B = Fecha (v21: con fallback de servidor)
      body.sede || '',           // C = Sede
      body.proveedor || '',      // D = Proveedor
      body.codigo || '',         // E = Codigo de Barras
      body.insumo || '',         // F = Insumo / Articulo
      body.cantidad || 0,        // G = Cantidad
      body.correo || '',         // H = Correo
      body.responsable || '',    // I = Responsable
      body.observaciones || '',  // J = Observacion
      body.medioPago || 'Requisicion', // K = Medio de Pago
      '',                        // L = Fecha de Entrega (se llena luego)
      '', '', '', ''             // M=Factura, N=Forma Pago, O=Obs Factura, P=Pedido Compra
    ]);

    return corsOutput({ ok: true });
  } catch(err) {
    return corsOutput({ ok: false, error: 'appendPedido error: ' + err.message });
  } finally {
    lock.releaseLock();
  }
}

// ─── appendPedidoBatchHandler (v22) ──────────────────────────────────────────
// Guarda TODAS las lineas de un pedido en una sola peticion y UNA sola
// escritura (setValues), atomico bajo LockService: o se escriben todas las
// filas o ninguna. Sustituye el patron de una peticion HTTP por linea.
// Body esperado: { nOrden, fecha, sede, proveedor, correo, responsable,
//                  observaciones, medioPago, lineas: [{codigo, insumo, cantidad}] }
function appendPedidoBatchHandler(body) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);

    var lineas = body.lineas;
    if (!lineas || Object.prototype.toString.call(lineas) !== '[object Array]' || lineas.length === 0) {
      return corsOutput({ ok: false, error: 'appendPedidoBatch: se requiere un arreglo "lineas" con al menos 1 elemento.' });
    }
    if (lineas.length > 500) {
      return corsOutput({ ok: false, error: 'appendPedidoBatch: maximo 500 lineas por pedido.' });
    }
    if (!String(body.nOrden || '').trim()) {
      return corsOutput({ ok: false, error: 'appendPedidoBatch: nOrden requerido.' });
    }

    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_PEDIDOS);
    if (!hoja) {
      hoja = ss.insertSheet(HOJA_PEDIDOS);
      hoja.appendRow(ENCABEZADOS_PEDIDOS);
    }
    if (hoja.getLastRow() === 0) hoja.appendRow(ENCABEZADOS_PEDIDOS);

    // Misma defensa de fecha que appendPedido (v21): fallback del servidor.
    var fechaPedido = String(body.fecha || '').trim();
    if (!fechaPedido) {
      fechaPedido = Utilities.formatDate(new Date(), 'America/Bogota', 'yyyy-MM-dd');
    }

    // Construir la matriz completa (16 columnas A..P, igual que appendPedido).
    var filas = [];
    for (var i = 0; i < lineas.length; i++) {
      var l = lineas[i] || {};
      filas.push([
        body.nOrden || '',               // A = N° Orden
        fechaPedido,                     // B = Fecha
        body.sede || '',                 // C = Sede
        body.proveedor || '',            // D = Proveedor
        l.codigo || '',                  // E = Codigo de Barras
        l.insumo || l.articulo || '',    // F = Insumo / Articulo
        l.cantidad || 0,                 // G = Cantidad
        body.correo || '',               // H = Correo
        body.responsable || '',          // I = Responsable
        body.observaciones || '',        // J = Observacion
        body.medioPago || 'Requisicion', // K = Medio de Pago
        '',                              // L = Fecha de Entrega (se llena luego)
        '', '', '', ''                   // M=Factura, N=Forma Pago, O=Obs Factura, P=Pedido Compra
      ]);
    }

    // UNA sola escritura: atomica (todas las filas o ninguna).
    var startRow = hoja.getLastRow() + 1;
    hoja.getRange(startRow, 1, filas.length, 16).setValues(filas);

    return corsOutput({ ok: true, filas: filas.length, nOrden: String(body.nOrden || '') });
  } catch(err) {
    return corsOutput({ ok: false, error: 'appendPedidoBatch error: ' + err.message });
  } finally {
    lock.releaseLock();
  }
}

// ─── actualizarFacturaHandler ─────────────────────────────────────────────────
function actualizarFacturaHandler(body) {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_PEDIDOS);
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja no encontrada' });
    var nOrden = String(body.nOrden || '').trim();
    if (!nOrden) return corsOutput({ ok: false, error: 'nOrden requerido' });
    var last = hoja.getLastRow();
    if (last < 2) return corsOutput({ ok: false, error: 'Sin filas' });
    var colA = hoja.getRange(2, 1, last - 1, 1).getValues();
    var updated = 0;
    for (var i = 0; i < colA.length; i++) {
      if (String(colA[i][0] || '').trim() === nOrden) {
        var fila = i + 2;
        // v21 (updates parciales): solo se escribe un campo si viene PRESENTE
        // en el body (undefined = no tocar). Un string vacio '' SI borra el
        // valor: es la forma intencional de limpiar un campo desde la app.
        // Esto blinda contra clientes que omitan campos y borren datos ajenos.
        if (body.fechaEntrega !== undefined) hoja.getRange(fila, 12).setValue(body.fechaEntrega || ''); // L = Fecha de Entrega
        if (body.nroFactura  !== undefined) hoja.getRange(fila, 13).setValue(body.nroFactura  || ''); // M = N° Factura
        if (body.tipoFactura !== undefined) hoja.getRange(fila, 14).setValue(body.tipoFactura || ''); // N = Forma de Pago (Tipo)
        if (body.obsFactura  !== undefined) hoja.getRange(fila, 15).setValue(body.obsFactura  || ''); // O = Observación Factura
        if (body.notaCredito !== undefined) hoja.getRange(fila, 17).setValue(body.notaCredito || ''); // Q = Nota de Crédito
        updated++;
      }
    }
    return corsOutput({ ok: true, filasActualizadas: updated });
  } catch(err) {
    return corsOutput({ ok: false, error: 'actualizarFactura: ' + err.message });
  }
}

// ─── actualizarPedidoHandler ──────────────────────────────────────────────────
function actualizarPedidoHandler(body) {
  try {
    var ss   = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_PEDIDOS);
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja no encontrada' });
    var nOrden   = String(body.nOrden   || '').trim();
    var codigo   = String(body.codigo   || '').trim();
    var cantidad = body.cantidad;
    var modificadoPor   = String(body.modificadoPor || '').trim();
    var obsModificacion = String(body.obsModificacion || '').trim();
    if (!nOrden) return corsOutput({ ok: false, error: 'nOrden requerido' });
    var last  = hoja.getLastRow();
    if (last < 2) return corsOutput({ ok: false, error: 'Sin filas' });
    var datos = hoja.getRange(2, 1, last - 1, 17).getValues();
    var updated = 0;
    for (var i = 0; i < datos.length; i++) {
      var rOrden  = String(datos[i][0] || '').trim();  // A = nOrden
      var rCodigo = String(datos[i][4] || '').trim();  // E = Codigo
      if (rOrden === nOrden && rCodigo === codigo) {
        var cantAnterior = datos[i][6];                // G = Cantidad  (antes datos[i][7])
        var fila = i + 2;
        hoja.getRange(fila, 7).setValue(cantidad);     // Col 7 = G = Cantidad  (antes col 8 = H)
        var obsActual = String(datos[i][9] || '');     // J = Observacion Pedido  (antes datos[i][10] = K)
        var timestamp = Utilities.formatDate(new Date(), 'America/Bogota', 'yyyy-MM-dd HH:mm');
        var logCambio = '[' + timestamp + ' | ' + (modificadoPor || 'Sistema') + '] Cant: ' + cantAnterior + ' a ' + cantidad;
        if (obsModificacion) logCambio += ' | ' + obsModificacion;
        hoja.getRange(fila, 10).setValue(obsActual ? obsActual + ' | ' + logCambio : logCambio); // Col 10 = J  (antes col 11 = K)
        updated++;
      }
    }
    return corsOutput({ ok: true, filasActualizadas: updated });
  } catch(err) {
    return corsOutput({ ok: false, error: 'actualizarPedido: ' + err.message });
  }
}

// ─── getInventarioMaestro handler ──────────────────────────────────────────
function getInventarioMaestroHandler() {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName('Inventario_Maestro_Final');
    // v21 (seguridad): este endpoint es de SOLO LECTURA. Antes, si la hoja no
    // existia, disparaba generarInventarioMaestro(), que BORRA y recrea hojas
    // — una operacion destructiva accesible para cualquiera por GET publico.
    // La generacion ahora se ejecuta UNICAMENTE a mano: en el editor de Apps
    // Script, selecciona la funcion generarInventarioMaestro y pulsa Ejecutar.
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja Inventario_Maestro_Final no existe. Generala manualmente ejecutando generarInventarioMaestro() desde el editor de Apps Script.' });
    
    var lastRow = hoja.getLastRow();
    if (lastRow < 2) return corsOutput({ ok: true, maestro: [] });
    
    var lastCol = hoja.getLastColumn();
    var datos = hoja.getRange(2, 1, lastRow - 1, lastCol).getValues();
    
    var maestro = datos
      .filter(function(r) { return r[0]; })
      .map(function(r) {
        return {
          nombre: String(r[0] || ''),
          tipo: String(r[1] || 'INSUMO'),
          vendidoTotal: parseFloat(r[2]) || 0,
          trasladoTotal: parseFloat(r[3]) || 0,
          fabricadoTotal: parseFloat(r[4]) || 0,
          consumoFabricaciones: parseFloat(r[5]) || 0,
          consumoReal: parseFloat(r[6]) || 0,
          promDiario: parseFloat(r[7]) || 0,
          inventarioSugerido: parseFloat(r[8]) || 0,
          factorConsumo: String(r[9] || ''),
          fechaActualizacion: String(r[10] || '')
        };
      });
    
    return corsOutput({ ok: true, maestro: maestro, total: maestro.length });
  } catch(e) {
    return corsOutput({ ok: false, error: e.message });
  }
}

// ─── INVENTARIO MAESTRO ─────────────────────────────────────────────────────
function generarInventarioMaestro() {
  var ss = SpreadsheetApp.openById(ID_HOJA);
  var hojaMIN = ss.getSheetByName('MINIMO');
  if (!hojaMIN) { Logger.log('ERROR: hoja MINIMO no encontrada'); return corsOutput({ ok: false, error: 'Hoja MINIMO no encontrada' }); }
  
  var lastRow = hojaMIN.getLastRow();
  var lastCol = hojaMIN.getLastColumn();
  Logger.log('MINIMO: ' + lastRow + ' filas, ' + lastCol + ' cols');
  
  var datos = hojaMIN.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = datos[0];
  Logger.log('Headers: ' + headers.join(' | '));
  
  function colIdx(name) {
    for (var i = 0; i < headers.length; i++) {
      if (String(headers[i]).toLowerCase().trim() === name.toLowerCase().trim()) return i;
    }
    return -1;
  }
  
  var iAlmacen    = colIdx('Almacén') !== -1 ? colIdx('Almacén') : 0;
  var iRef        = colIdx('Referencia') !== -1 ? colIdx('Referencia') : 1;
  var iArticulo   = colIdx('Artículo') !== -1 ? colIdx('Artículo') : 2;
  // Corregido a 'subartículo' en minúscula para evitar fallos de codificación
  var iSubart     = colIdx('subartículo') !== -1 ? colIdx('subartículo') : 3; 
  var iCompra     = colIdx('Compra') !== -1 ? colIdx('Compra') : 5;
  var iVenta      = colIdx('Venta') !== -1 ? colIdx('Venta') : 6;
  var iEntrada    = colIdx('Entrada') !== -1 ? colIdx('Entrada') : 7;
  var iSalida     = colIdx('Salida') !== -1 ? colIdx('Salida') : 8;
  var iFabric     = colIdx('Fabricación') !== -1 ? colIdx('Fabricación') : 9;
  var iStockFin   = colIdx('Stock Fin.') !== -1 ? colIdx('Stock Fin.') : 11;
  
  Logger.log('Col indices - Almacen:' + iAlmacen + ' Art:' + iArticulo + ' Venta:' + iVenta + ' Entrada:' + iEntrada + ' Salida:' + iSalida + ' Fabric:' + iFabric);
  
  var mapaProductos = {};
  var duplicadosPosibles = {};
  
  for (var r = 1; r < datos.length; r++) {
    var fila = datos[r];
    var articulo = String(fila[iArticulo] || '').trim();
    var ref = String(fila[iRef] || '').trim();
    if (!articulo && !ref) continue;
    
    var key = articulo || ref;
    var venta = parseFloat(fila[iVenta]) || 0;
    var entrada = parseFloat(fila[iEntrada]) || 0;
    var salida = parseFloat(fila[iSalida]) || 0;
    var fabricacion = parseFloat(fila[iFabric]) || 0;
    var stockFin = parseFloat(fila[iStockFin]) || 0;
    
    var ventaAbs = Math.abs(venta);
    var salidaAbs = Math.abs(salida);
    var fabricAbs = Math.abs(fabricacion);
    
    if (!mapaProductos[key]) {
      mapaProductos[key] = {
        nombre: articulo || ref,
        referencia: ref,
        almacenes: [],
        ventaTotal: 0,
        trasladoTotal: 0,
        fabricacionTotal: 0,
        stockFinTotal: 0,
        filas: 0
      };
      duplicadosPosibles[key] = 0;
    }
    
    mapaProductos[key].almacenes.push(String(fila[iAlmacen] || ''));
    mapaProductos[key].ventaTotal += ventaAbs;
    mapaProductos[key].trasladoTotal += salidaAbs;
    mapaProductos[key].fabricacionTotal += fabricAbs;
    mapaProductos[key].stockFinTotal += stockFin;
    mapaProductos[key].filas++;
    duplicadosPosibles[key]++;
  }
  
  Logger.log('Productos únicos: ' + Object.keys(mapaProductos).length);
  
  var DIAS_PERIODO = 90;
  var maestro = [];
  var alertasData = [['Producto','Tipo','Alerta','Valor']];
  
  Object.keys(mapaProductos).forEach(function(key) {
    var p = mapaProductos[key];
    var nombre = p.nombre;
    var tipo = nombre.toLowerCase().startsWith('subcv.') ? 'SUBRECETA' : 'INSUMO';
    
    var consumoReal, promDiario, inventarioSugerido;
    
    if (tipo === 'SUBRECETA') {
      consumoReal = p.ventaTotal + p.trasladoTotal;
      promDiario = consumoReal / DIAS_PERIODO;
      inventarioSugerido = promDiario * 3;
    } else {
      consumoReal = p.ventaTotal + p.trasladoTotal + p.fabricacionTotal;
      promDiario = consumoReal / DIAS_PERIODO; // v22: eliminado typo 'consumptionReal' (global implicita accidental)
      inventarioSugerido = promDiario * 3;
    }
    
    if (consumoReal < 0) {
      alertasData.push([nombre, tipo, 'Consumo negativo', consumoReal]);
    }
    if (!nombre) {
      alertasData.push(['(sin nombre)', tipo, 'Nombre vacío', '']);
    }
    if (p.filas > 20) {
      alertasData.push([nombre, tipo, 'Posible duplicado (muchos almacenes: ' + p.filas + ')', p.filas]);
    }
    
    maestro.push([
      nombre,
      tipo,
      Math.round(p.ventaTotal * 100) / 100,
      Math.round(p.trasladoTotal * 100) / 100,
      tipo === 'INSUMO' ? Math.round(p.fabricacionTotal * 100) / 100 : 0,
      0,
      Math.round(consumoReal * 100) / 100,
      Math.round(promDiario * 1000) / 1000,
      Math.round(inventarioSugerido * 100) / 100,
      '',
      Utilities.formatDate(new Date(), 'America/Bogota', 'yyyy-MM-dd') // v22: antes toISOString() (UTC, corria el dia)
    ]);
  });
  
  Logger.log('Maestro calculado: ' + maestro.length + ' productos');
  Logger.log('Alertas: ' + (alertasData.length - 1));
  
  var hojaMaestra = ss.getSheetByName('Inventario_Maestro_Final');
  if (hojaMaestra) {
    ss.deleteSheet(hojaMaestra);
  }
  hojaMaestra = ss.insertSheet('Inventario_Maestro_Final');
  
  var encabezados = [
    'Nombre del producto','Tipo','Vendido total','Trasladado total',
    'Fabricado total','Consumo en fabricaciones','Consumo Real Total',
    'Promedio diario','Inventario sugerido (3 días)','Factor de consumo',
    'Fecha última actualización'
  ];
  
  hojaMaestra.getRange(1, 1, 1, encabezados.length).setValues([encabezados]);
  
  var headerRange = hojaMaestra.getRange(1, 1, 1, encabezados.length);
  headerRange.setBackground('#1a3c6e');
  headerRange.setFontColor('#ffffff');
  headerRange.setFontWeight('bold');
  
  if (maestro.length > 0) {
    hojaMaestra.getRange(2, 1, maestro.length, encabezados.length).setValues(maestro);
    
    var listaColores = [];
    for (var i = 0; i < maestro.length; i++) {
      var color = maestro[i][1] === 'SUBRECETA' ? '#e8f0fe' : '#f0fdf4';
      var filaColor = Array(encabezados.length).fill(color);
      listaColores.push(filaColor);
    }
    hojaMaestra.getRange(2, 1, maestro.length, encabezados.length).setBackgrounds(listaColores);
  }
  
  // Se movió la ejecución del autoajuste antes de crear las alertas para que funcione correctamente
  hojaMaestra.autoResizeColumns(1, encabezados.length);
  
  // Procesamiento seguro de las alertas si existen
  if (alertasData.length > 1) {
    var hojaAlertas = ss.getSheetByName('Alertas_Datos_Inventario');
    if (hojaAlertas) ss.deleteSheet(hojaAlertas);
    hojaAlertas = ss.insertSheet('Alertas_Datos_Inventario');
    hojaAlertas.getRange(1, 1, alertasData.length, 4).setValues(alertasData);
    var aHdr = hojaAlertas.getRange(1, 1, 1, 4);
    aHdr.setBackground('#cc0000'); aHdr.setFontColor('#ffffff'); aHdr.setFontWeight('bold');
    Logger.log('Hoja Alertas_Datos_Inventario creada con ' + (alertasData.length-1) + ' alertas');
  }
  
  Logger.log('✅ Inventario_Maestro_Final creado con ' + maestro.length + ' productos');
  
  var subcvs = maestro.filter(function(r) { return r[1] === 'SUBRECETA'; }).slice(0, 3);
  var insumos = maestro.filter(function(r) { return r[1] === 'INSUMO'; }).slice(0, 3);
  Logger.log('Muestra SUBRECETAS: ' + JSON.stringify(subcvs));
  Logger.log('Muestra INSUMOS: ' + JSON.stringify(insumos));

  // EL RETURN DEBE IR AQUÍ, AL FINAL DE TODO EL PROCESO
  return corsOutput({ ok: true, msg: 'Inventario Maestro y alertas actualizados con éxito de forma masiva.' });
}

function verProveedores() {
  var ss = SpreadsheetApp.openById(ID_HOJA);
  var hojaCompras = ss.getSheetByName('BASE DE COMPRAS');
  var proveedoresMap = {};
  if (hojaCompras) {
    var bcDatos = hojaCompras.getDataRange().getValues();
    var bcEnc = bcDatos[0] || [];
    var idxProv = bcEnc.indexOf('Proveedor'); if (idxProv < 0) idxProv = 1;
    var idxTel = bcEnc.indexOf('Telefono '); if (idxTel < 0) idxTel = bcEnc.indexOf('Telefono'); if (idxTel < 0) idxTel = 5;
    var idxCor = bcEnc.indexOf('correo'); if (idxCor < 0) idxCor = 6;
    var idxAse = bcEnc.indexOf('Asesor'); if (idxAse < 0) idxAse = 7;
    for (var bi = 1; bi < bcDatos.length; bi++) {
      var br = bcDatos[bi];
      var pNom = String(br[idxProv]||'').trim();
      if (!pNom || proveedoresMap[pNom]) continue;
      proveedoresMap[pNom] = { nombre: pNom, telefono: String(br[idxTel]||'').trim(), correo: String(br[idxCor]||'').trim(), asesor: String(br[idxAse]||'').trim() };
    }
  }
  var proveedores = Object.values(proveedoresMap);
  Logger.log('count: ' + proveedores.length);
  Logger.log('prov0: ' + JSON.stringify(proveedores[0]));
  Logger.log('prov1: ' + JSON.stringify(proveedores[1]));
}

function verInvMaestroColI() {
  var ss = SpreadsheetApp.openById(ID_HOJA);
  var sh = ss.getSheetByName('Inventario_Maestro_Final');
  if (!sh) { Logger.log('NO EXISTE Inventario_Maestro_Final'); return; }
  var headers = sh.getRange(1, 1, 1, 20).getValues()[0];
  Logger.log('HEADERS: ' + JSON.stringify(headers));
  var rows = sh.getRange(2, 9, 5, 1).getValues();
  Logger.log('COLUMN I (rows 2-6): ' + JSON.stringify(rows));
}

// ─── getInvSugerido ──────────────────────────────────────────────────────────
function getInvSugeridoHandler() {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName('Inventario_Maestro_Final');
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja Inventario_Maestro_Final no encontrada' });
    var lastRow = hoja.getLastRow();
    if (lastRow < 2) return corsOutput({ ok: true, data: {} });
    var nombres = hoja.getRange(2, 1, lastRow - 1, 1).getValues();
    var invSug   = hoja.getRange(2, 9, lastRow - 1, 1).getValues();
    var data = {};
    for (var i = 0; i < nombres.length; i++) {
      var nombre = String(nombres[i][0] || '').trim();
      if (!nombre) continue;
      data[nombre] = parseFloat(invSug[i][0]) || 0;
    }
    return corsOutput({ ok: true, data: data });
  } catch(e) {
    return corsOutput({ ok: false, error: e.message });
  }
}

function actualizarNumeroPedidoSistemaHandler(body) {
  try {
    var nOrden = String(body.nOrden || '').trim();
    var numeroPedidoSistema = String(body.numeroPedidoSistema || '').trim();
    if (!nOrden) return corsOutput({ ok: false, error: 'nOrden requerido' });
    if (!numeroPedidoSistema) return corsOutput({ ok: false, error: 'numeroPedidoSistema requerido' });
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var sheet = ss.getSheetByName(HOJA_PEDIDOS);
    if (!sheet) return corsOutput({ ok: false, error: 'Hoja no encontrada: ' + HOJA_PEDIDOS });
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return corsOutput({ ok: false, error: 'Sin datos en la hoja' });
    var data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    var updatedCount = 0;
    for (var i = 0; i < data.length; i++) {
      if (String(data[i][0] || '').trim() === nOrden) {
        sheet.getRange(i + 2, 16).setValue(numeroPedidoSistema);
        updatedCount++;
      }
    }
    SpreadsheetApp.flush();
    if (updatedCount === 0) return corsOutput({ ok: false, error: 'No se encontro pedido con nOrden: ' + nOrden });
    return corsOutput({ ok: true, updated: updatedCount });
  } catch(err) {
    return corsOutput({ ok: false, error: 'actualizarNumeroPedidoSistema error: ' + err.message });
  }
}

// ============================================================================

var HOJA_CONFIG       = 'CONFIG';
var ADMIN_PASS_CELL   = 'B1';   // celda de la contraseña en CONFIG

// Hojas permitidas y sus columnas llave (PK / clave compuesta).
// Solo estas hojas se pueden tocar desde el admin. Cualquier otra se rechaza.
var ADMIN_LLAVES = {
  'ARTICULOS':        ['Codigo_Barras'],
  'PROVEEDORES':      ['ID_Proveedor'],
  'CATALOGO_COMPRAS': ['Codigo_Barras', 'ID_Proveedor']
};

// ─── Seguridad: verifica la contraseña contra CONFIG!B1 ───────────────────────
function adminVerificarPassword(pass) {
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(HOJA_CONFIG);
    if (!hoja) return false;
    var real = String(hoja.getRange(ADMIN_PASS_CELL).getValue() || '').trim();
    if (real === '') return false; // sin contraseña configurada => bloqueado
    return String(pass || '').trim() === real;
  } catch (e) {
    return false;
  }
}

// ─── Lee una hoja como arreglo de objetos { encabezado: valor } ───────────────
function adminLeerHoja(ss, nombre) {
  var hoja = ss.getSheetByName(nombre);
  if (!hoja) return { headers: [], rows: [] };
  var lastRow = hoja.getLastRow();
  var lastCol = hoja.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { headers: [], rows: [] };

  var datos = hoja.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = datos[0].map(function (h) { return String(h || '').trim(); });

  var rows = [];
  for (var i = 1; i < datos.length; i++) {
    var obj = {};
    var vacia = true;
    for (var c = 0; c < headers.length; c++) {
      if (!headers[c]) continue;
      var val = datos[i][c];
      obj[headers[c]] = (val === null || val === undefined) ? '' : val;
      if (String(val).trim() !== '') vacia = false;
    }
    if (!vacia) rows.push(obj); // ignoramos filas completamente vacías
  }
  return { headers: headers, rows: rows };
}

// ─── adminGetData: login + carga de las 3 hojas en una sola llamada ───────────
function adminGetData(body) {
  if (adminEstaBloqueado()) {
    return corsOutput({ ok: false, error: 'Demasiados intentos fallidos. Espera 10 minutos.', auth: false });
  }
  if (!adminVerificarPassword(body.password)) {
    adminRegistrarFallo();
    return corsOutput({ ok: false, error: 'Contraseña incorrecta', auth: false });
  }
  adminLimpiarFallos();
  try {
    var ss = SpreadsheetApp.openById(ID_HOJA);
    return corsOutput({
      ok: true,
      auth: true,
      articulos:   adminLeerHoja(ss, 'ARTICULOS'),
      proveedores: adminLeerHoja(ss, 'PROVEEDORES'),
      catalogo:    adminLeerHoja(ss, 'CATALOGO_COMPRAS')
    });
  } catch (err) {
    return corsOutput({ ok: false, error: 'adminGetData: ' + err.message });
  }
}

// ─── adminUpsert: crea o actualiza un registro por su llave ───────────────────
function adminUpsert(body) {
  if (adminEstaBloqueado()) {
    return corsOutput({ ok: false, error: 'Demasiados intentos fallidos. Espera 10 minutos.', auth: false });
  }
  if (!adminVerificarPassword(body.password)) {
    adminRegistrarFallo();
    return corsOutput({ ok: false, error: 'Contraseña incorrecta', auth: false });
  }
  adminLimpiarFallos();
  var sheetName = String(body.sheet || '').trim();
  var llaves = ADMIN_LLAVES[sheetName];
  if (!llaves) return corsOutput({ ok: false, error: 'Hoja no permitida: ' + sheetName });

  var record = body.record || {};
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);

    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(sheetName);
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja no encontrada: ' + sheetName });

    var lastRow = hoja.getLastRow();
    var lastCol = hoja.getLastColumn();
    if (lastCol < 1) return corsOutput({ ok: false, error: 'La hoja ' + sheetName + ' no tiene encabezados' });

    var headers = hoja.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); });

    // Validar que existan las columnas llave y que vengan con valor.
    for (var k = 0; k < llaves.length; k++) {
      if (headers.indexOf(llaves[k]) < 0) {
        return corsOutput({ ok: false, error: 'Falta la columna llave "' + llaves[k] + '" en ' + sheetName });
      }
      if (String(record[llaves[k]] || '').trim() === '') {
        return corsOutput({ ok: false, error: 'El campo llave "' + llaves[k] + '" es obligatorio' });
      }
    }

    // Buscar fila existente que coincida en TODAS las llaves (case-insensitive).
    var filaEncontrada = -1;
    if (lastRow >= 2) {
      var datos = hoja.getRange(2, 1, lastRow - 1, lastCol).getValues();
      for (var i = 0; i < datos.length; i++) {
        var coincide = true;
        for (var k2 = 0; k2 < llaves.length; k2++) {
          var idx = headers.indexOf(llaves[k2]);
          var aVal = String(datos[i][idx] || '').trim().toUpperCase();
          var bVal = String(record[llaves[k2]] || '').trim().toUpperCase();
          if (aVal !== bVal) { coincide = false; break; }
        }
        if (coincide) { filaEncontrada = i + 2; break; }
      }
    }

    var esNuevo = filaEncontrada < 0;
    var filaDestino = esNuevo ? (lastRow + 1) : filaEncontrada;

    // Conservar lo que ya estaba para columnas NO enviadas en el record.
    var existente = esNuevo ? [] : hoja.getRange(filaDestino, 1, 1, lastCol).getValues()[0];

    var nuevaFila = [];
    for (var c = 0; c < headers.length; c++) {
      var h = headers[c];
      if (h && record.hasOwnProperty(h)) {
        nuevaFila.push(record[h]);
      } else {
        nuevaFila.push(esNuevo ? '' : existente[c]);
      }
    }

    hoja.getRange(filaDestino, 1, 1, headers.length).setValues([nuevaFila]);
    SpreadsheetApp.flush();

    return corsOutput({ ok: true, accion: esNuevo ? 'creado' : 'actualizado', fila: filaDestino });
  } catch (err) {
    return corsOutput({ ok: false, error: 'adminUpsert: ' + err.message });
  } finally {
    lock.releaseLock();
  }
}

// ─── adminDelete: elimina un registro por su llave ────────────────────────────
function adminDelete(body) {
  if (adminEstaBloqueado()) {
    return corsOutput({ ok: false, error: 'Demasiados intentos fallidos. Espera 10 minutos.', auth: false });
  }
  if (!adminVerificarPassword(body.password)) {
    adminRegistrarFallo();
    return corsOutput({ ok: false, error: 'Contraseña incorrecta', auth: false });
  }
  adminLimpiarFallos();
  var sheetName = String(body.sheet || '').trim();
  var llaves = ADMIN_LLAVES[sheetName];
  if (!llaves) return corsOutput({ ok: false, error: 'Hoja no permitida: ' + sheetName });

  var record = body.record || {};
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);

    var ss = SpreadsheetApp.openById(ID_HOJA);
    var hoja = ss.getSheetByName(sheetName);
    if (!hoja) return corsOutput({ ok: false, error: 'Hoja no encontrada: ' + sheetName });

    var lastRow = hoja.getLastRow();
    var lastCol = hoja.getLastColumn();
    if (lastRow < 2) return corsOutput({ ok: false, error: 'Sin filas para eliminar' });

    var headers = hoja.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); });
    var datos = hoja.getRange(2, 1, lastRow - 1, lastCol).getValues();

    for (var i = 0; i < datos.length; i++) {
      var coincide = true;
      for (var k = 0; k < llaves.length; k++) {
        var idx = headers.indexOf(llaves[k]);
        var aVal = String(datos[i][idx] || '').trim().toUpperCase();
        var bVal = String(record[llaves[k]] || '').trim().toUpperCase();
        if (aVal !== bVal) { coincide = false; break; }
      }
      if (coincide) {
        hoja.deleteRow(i + 2);
        SpreadsheetApp.flush();
        return corsOutput({ ok: true, eliminado: true });
      }
    }
    return corsOutput({ ok: false, error: 'No se encontró el registro a eliminar' });
  } catch (err) {
    return corsOutput({ ok: false, error: 'adminDelete: ' + err.message });
  } finally {
    lock.releaseLock();
  }
}

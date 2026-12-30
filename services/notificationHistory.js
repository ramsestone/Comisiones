const { ObjectId } = require('mongodb');

const LIMITE = 50;

// Tipos en el orden en que se evalúan. Se deducen del mensaje para que los
// filtros también sirvan con los avisos guardados antes de existir esta pantalla.
const TIPOS = [
  { id: 'recordatorio', nombre: 'Recordatorios', patron: /^🔔/u },
  { id: 'correccion', nombre: 'Correcciones', patron: /^(Tu|La) comisión de .*?fue enviada a corrección:/ },
  { id: 'cancelacion', nombre: 'Cancelaciones y parcialidades', patron: /^\W*(Nueva parcialidad|Cambio en parcialidad|(La )?[Pp]arcialidad #|La cancelación |El Gerente .* sugirió descomisión)/ },
  { id: 'alta', nombre: 'Nuevas comisiones', patron: /^Fuiste incluido| te incluyó en la comisión de / },
  { id: 'edicion', nombre: 'Ediciones y bajas', patron: / (editó|eliminó) la comisión| te retiró de la comisión|fue (editada|actualizada)\b/ },
  { id: 'pago', nombre: 'Pagos', patron: /(ha sido|fue) pagada|retornada a Pendiente por Pagar/ },
  { id: 'aprobacion', nombre: 'Aprobaciones', patron: /fue aprobada y está/ },
  { id: 'verificacion', nombre: 'Verificaciones', patron: / verificó su parte |^Todos verificaron|fueron verificados|fue verificada/ },
];
const OTROS = { id: 'otros', nombre: 'Otras' };

// Participantes que cada rol no puede ver (misma regla que en /api/comisiones)
const ROLES_OCULTOS = {
  Director: [],
  Administrador: [],
  Desarrollador: [],
  Gerente: ['director'],
  Asesor: ['director', 'gerente'],
};

const tipoDe = (mensaje) => (TIPOS.find(t => t.patron.test(mensaje)) || OTROS).id;

const normalizar = (v) => String(v ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const PATRON_UBICACION = /[A-Z0-9]+(?:-[A-Z0-9]+)+/g;

// Ids de las comisiones que el aviso guarda de forma explícita
function idsDe(notif) {
  const ids = (notif.pendientes || []).map(p => String(p).split(':').pop());
  const enLink = /[?&]comision=([a-f0-9]{24})/i.exec(notif.link || '');
  if (enLink) ids.push(enLink[1].toLowerCase());
  return ids.filter(id => ObjectId.isValid(id));
}

/**
 * Relaciona cada aviso con sus comisiones: por id si lo guarda y, si no
 * (avisos anteriores), por la ubicación que menciona el mensaje.
 */
async function relacionarComisiones(db, notifs) {
  const ids = new Set();
  const ubicaciones = new Set();
  const refs = notifs.map(n => {
    const propios = idsDe(n);
    const textos = String(n.message || '').match(PATRON_UBICACION) || [];
    propios.forEach(id => ids.add(id));
    textos.forEach(t => ubicaciones.add(t));
    return { propios, textos };
  });

  const comisiones = await db.collection('comisiones-ubicaciones').find({
    $or: [
      { _id: { $in: [...ids].map(id => new ObjectId(id)) } },
      { 'location.text': { $in: [...ubicaciones] } },
    ],
  }).project({
    expediente_id: 1, client_name: 1, company: 1, development: 1,
    location: 1, concept: 1, created_at: 1,
  }).toArray();

  const porId = new Map(comisiones.map(c => [c._id.toString(), c]));
  const porUbicacion = new Map();
  for (const c of comisiones) {
    const k = c.location?.text;
    if (!porUbicacion.has(k)) porUbicacion.set(k, []);
    porUbicacion.get(k).push(c);
  }

  const relacion = new Map();
  notifs.forEach((n, i) => {
    let encontradas = refs[i].propios.map(id => porId.get(id)).filter(Boolean);
    if (!encontradas.length) {
      const candidatas = [...new Set(refs[i].textos)].flatMap(t => porUbicacion.get(t) || []);
      // Una ubicación puede tener varias comisiones: descarta las posteriores al aviso
      const previas = candidatas.filter(c => !c.created_at || c.created_at <= n.created_at);
      encontradas = previas.length ? previas : candidatas;
    }
    relacion.set(n, encontradas);
  });
  return { relacion, comisiones };
}

// Texto en el que se busca cada comisión, sin los participantes que el rol no puede ver
async function textosDeBusqueda(db, comisiones, roleName) {
  const ocultos = ROLES_OCULTOS[roleName] || ROLES_OCULTOS.Asesor;
  const ids = comisiones.map(c => c._id);
  const participantes = await db.collection('comisiones-participantes').find({
    // Algunos registros antiguos guardaron comision_id como texto
    comision_id: { $in: [...ids, ...ids.map(String)] },
    role_in_comision: { $nin: ocultos },
  }).project({ comision_id: 1, user: 1 }).toArray();
  const usuarios = await db.collection('usuarios')
    .find({ _id: { $in: participantes.map(p => p.user) } })
    .project({ name: 1 }).toArray();
  const nombres = new Map(usuarios.map(u => [u._id.toString(), u.name]));

  const partes = new Map(comisiones.map(c => [c._id.toString(), [
    c.expediente_id, c.client_name, c.company?.text, c.development?.text,
    c.location?.text, c.concept?.text,
  ]]));
  for (const p of participantes) {
    partes.get(p.comision_id.toString()).push(nombres.get(String(p.user)));
  }
  return new Map([...partes].map(([id, ps]) => [id, normalizar(ps.filter(Boolean).join(' | '))]));
}

// Tipos, empresas y desarrollos que aparecen en los avisos de esta persona
function opcionesDe(notifs, relacion) {
  const tipos = new Set(notifs.map(n => n.tipo));
  const empresas = new Map();
  const desarrollos = new Map();
  for (const n of notifs) {
    for (const c of relacion.get(n)) {
      if (c.company?.id) empresas.set(String(c.company.id), c.company.text);
      if (c.development?.id) {
        desarrollos.set(String(c.development.id), { nombre: c.development.text, empresa: String(c.company?.id ?? '') });
      }
    }
  }
  const porNombre = (a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es');
  return {
    tipos: [...TIPOS, OTROS].filter(t => tipos.has(t.id)).map(({ id, nombre }) => ({ id, nombre })),
    empresas: [...empresas].map(([id, nombre]) => ({ id, nombre })).sort(porNombre),
    desarrollos: [...desarrollos].map(([id, d]) => ({ id, ...d })).sort(porNombre),
  };
}

/**
 * Histórico de avisos de una persona, de 50 en 50.
 * filtros: { q, tipo, empresa, desarrollo, desde (incluida), hasta (excluida) }
 * Devuelve null si `antes` no corresponde a un aviso suyo.
 */
async function buscarHistorial(db, usuario, filtros, antes) {
  const todas = await db.collection('notificaciones')
    .find({ user_id: new ObjectId(usuario.id) })
    .project({ message: 1, link: 1, read: 1, created_at: 1, pendientes: 1 })
    .sort({ created_at: -1, _id: -1 })
    .toArray();
  for (const n of todas) n.tipo = tipoDe(String(n.message || ''));

  const { relacion, comisiones } = await relacionarComisiones(db, todas);

  const { q, tipo, empresa, desarrollo, desde, hasta } = filtros;
  const terminos = normalizar(q).split(/\s+/).filter(Boolean);
  const textos = terminos.length ? await textosDeBusqueda(db, comisiones, usuario.roleName) : null;

  const coincide = (n) => {
    if (tipo && n.tipo !== tipo) return false;
    if (desde && n.created_at < desde) return false;
    if (hasta && n.created_at >= hasta) return false;
    if (!empresa && !desarrollo && !terminos.length) return true;

    const mensaje = normalizar(n.message);
    const contiene = (texto) => terminos.every(t => mensaje.includes(t) || texto.includes(t));
    // Empresa, desarrollo y búsqueda deben cumplirse en una misma comisión
    if (relacion.get(n).some(c =>
      (!empresa || String(c.company?.id) === empresa) &&
      (!desarrollo || String(c.development?.id) === desarrollo) &&
      contiene(textos?.get(c._id.toString()) || ''))) return true;
    return !empresa && !desarrollo && contiene('');
  };

  let pendientes = todas;
  if (antes) {
    const i = todas.findIndex(n => n._id.toString() === antes);
    if (i < 0) return null;
    pendientes = todas.slice(i + 1);
  }
  const encontradas = pendientes.filter(coincide);
  const pagina = encontradas.slice(0, LIMITE)
    .map(({ _id, message, link, read, created_at, tipo: t }) => ({ _id, message, link, read, created_at, tipo: t }));

  const data = { notificaciones: pagina, hay_mas: encontradas.length > LIMITE };
  if (!antes) {
    data.total = encontradas.length;
    data.total_general = todas.length;
    data.mas_reciente = todas[0]?.created_at ?? null;
    data.opciones = opcionesDe(todas, relacion);
  }
  return data;
}

module.exports = { buscarHistorial, tipoDe };

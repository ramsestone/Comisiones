const { ObjectId } = require('mongodb');
const { getDirectorIdsForDevelopment } = require('./directoresPlaza');
const { getSystemConfig } = require('./systemConfigService');

const DB_NAME = 'roles_usuarios';
const HORA = 60 * 60 * 1000;
const HORAS_SIN_ACTIVIDAD = 24;
// Margen para que la repetición diaria no se recorra una hora por milisegundos.
const MARGEN_REPETICION = 5 * 60 * 1000;
const MAX_UBICACIONES = 5;

// Orden y texto de cada tipo de pendiente dentro del aviso
const TIPOS = {
  verificar: 'por verificar',
  aprobar: 'por aprobar',
  autorizar: 'con parcialidad por autorizar',
  pagar: 'por pagar',
  cerrar: 'por cerrar (cancelación cubierta)',
};

let enCurso = false;

/**
 * Avisa a quien tiene un pendiente en comisiones sin actividad en las últimas 24 horas.
 * Cada persona recibe un solo aviso con todos sus pendientes. Mientras sigan sin
 * actividad, se repite cada 24 horas.
 */
async function checkAndNotifyPendingReminders(mongoClient, now = new Date(), options = {}) {
  if (!mongoClient || enCurso) return { skipped: true, notified: 0, reason: 'already_running_or_no_client' };
  enCurso = true;
  try {
    const db = mongoClient.db(DB_NAME);
    const cfg = await getSystemConfig(db);
    if (!options.force && (!cfg.crons?.pending_reminders_enabled || cfg.notifications?.silent_mode)) {
      return {
        skipped: true,
        notified: 0,
        reason: cfg.notifications?.silent_mode ? 'silent_mode' : 'disabled',
      };
    }
    const horasInactividad = Math.max(1, Number(cfg.crons?.pending_inactivity_hours) || HORAS_SIN_ACTIVIDAD);
    const limite = new Date(now.getTime() - horasInactividad * HORA);

    const estatus = await db.collection('estatus').find({ order: { $in: [1, 3, 5] } }).toArray();
    const ordenPorEstatus = new Map(estatus.map(e => [e._id.toString(), e.order]));

    const comisiones = await db.collection('comisiones-ubicaciones').find({
      status: { $in: estatus.map(e => e._id) },
      updated_at: { $lte: limite },
    }).toArray();
    if (!comisiones.length) return { skipped: false, notified: 0 };

    const ids = comisiones.map(c => c._id);
    // Algunos registros antiguos guardaron comision_id como texto
    const filtroIds = { comision_id: { $in: [...ids, ...ids.map(String)] } };
    const [participantes, parcialidades, deudas, usuarios] = await Promise.all([
      db.collection('comisiones-participantes').find(filtroIds).toArray(),
      db.collection('cancellation_installments').find(filtroIds).toArray(),
      db.collection('debts').find(filtroIds).toArray(),
      db.collection('usuarios').aggregate([
        { $match: { active: true } },
        { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
        { $project: { rol: { $first: '$r.name' } } },
      ]).toArray(),
    ]);
    const agrupar = docs => docs.reduce((mapa, d) => {
      const k = d.comision_id.toString();
      if (!mapa.has(k)) mapa.set(k, []);
      mapa.get(k).push(d);
      return mapa;
    }, new Map());
    const partsPor = agrupar(participantes);
    const parcPor = agrupar(parcialidades);
    const deudasPor = agrupar(deudas);
    const activos = new Set(usuarios.map(u => u._id.toString()));
    const adminIds = usuarios.filter(u => u.rol === 'Administrador').map(u => u._id);

    const directoresCache = new Map();
    const directoresDe = async (c) => {
      const devId = String(c.development?.id ?? c.development?.value ?? '');
      if (!directoresCache.has(devId)) {
        directoresCache.set(devId, await getDirectorIdsForDevelopment(db, devId, null, mongoClient));
      }
      return directoresCache.get(devId);
    };

    // 1. Quién tiene pendiente cada comisión
    const pendientes = new Map(); // userId -> [{ id, tipo, ubicacion }]
    const agregar = (userIds, tipo, c) => {
      const ubicacion = c.location?.text || 'Sin ubicación';
      for (const uid of new Set(userIds.filter(Boolean).map(String))) {
        if (!activos.has(uid)) continue;
        if (!pendientes.has(uid)) pendientes.set(uid, []);
        pendientes.get(uid).push({ id: c._id.toString(), tipo, ubicacion });
      }
    };

    for (const c of comisiones) {
      const k = c._id.toString();
      const parts = partsPor.get(k) || [];
      const insts = parcPor.get(k) || [];
      if ([...parts, ...insts].some(d => d.updated_at > limite)) continue; // Hubo actividad

      const orden = ordenPorEstatus.get(c.status.toString());
      if (orden === 1) {
        agregar(parts.filter(p => !p.verification).map(p => p.user), 'verificar', c);
      } else if (orden === 3) {
        agregar(await directoresDe(c), 'aprobar', c);
      } else if (c.is_cancellation && c.penalty_target === 'miembros') {
        // Se cobra por parcialidades. Si falta registrar una, avisa el recordatorio
        // de descomisiones (cancellationReminderService).
        const abierta = insts.find(i => ['pending_approval', 'correction'].includes(i.status));
        if (abierta) {
          if (abierta.status !== 'pending_approval' || !(Number(abierta.total_amount) > 0)) continue;
          if (!abierta.approvals?.director?.approved) agregar(await directoresDe(c), 'autorizar', c);
          if (!abierta.approvals?.admin?.approved) agregar(adminIds, 'autorizar', c);
        } else {
          const ds = deudasPor.get(k) || [];
          const cubierta = ds.length > 0 && ds.every(d =>
            d.status === 'paid' || parseFloat(d.remaining_balance?.toString() || 0) <= 0.005);
          if (cubierta) agregar(adminIds, 'cerrar', c);
        }
      } else {
        agregar(adminIds, 'pagar', c);
      }
    }
    if (!pendientes.size) return { skipped: false, notified: 0 };

    // 2. Qué se recordó ya a cada persona en las últimas 24 horas
    const recientes = await db.collection('notificaciones').find({
      tipo: 'recordatorio_pendientes',
      user_id: { $in: [...pendientes.keys()].map(uid => new ObjectId(uid)) },
      created_at: { $gt: new Date(limite.getTime() + MARGEN_REPETICION) },
    }).project({ user_id: 1, pendientes: 1 }).toArray();
    const recordados = new Map();
    for (const r of recientes) {
      const uid = r.user_id.toString();
      if (!recordados.has(uid)) recordados.set(uid, new Set());
      (r.pendientes || []).forEach(p => recordados.get(uid).add(p));
    }

    // 3. Un aviso por persona, solo si tiene algo que no se le haya recordado
    const avisos = [];
    for (const [uid, items] of pendientes) {
      const claves = items.map(i => `${i.tipo}:${i.id}`);
      if (claves.every(k => recordados.get(uid)?.has(k))) continue;

      const partes = Object.entries(TIPOS).map(([tipo, texto]) => {
        const deTipo = items.filter(i => i.tipo === tipo);
        if (!deTipo.length) return null;
        const ubicaciones = [...new Set(deTipo.map(i => i.ubicacion))];
        const extra = ubicaciones.length - MAX_UBICACIONES;
        return `${deTipo.length} ${texto} (${ubicaciones.slice(0, MAX_UBICACIONES).join(', ')}${extra > 0 ? ` y ${extra} más` : ''})`;
      }).filter(Boolean);

      avisos.push({
        user_id: new ObjectId(uid),
        message: `🔔 Tienes comisiones sin actividad en más de ${horasInactividad} horas: ${partes.join('; ')}.`,
        link: items.length === 1 ? `/comisiones?comision=${items[0].id}` : '/comisiones',
        tipo: 'recordatorio_pendientes',
        pendientes: claves,
        read: false,
        created_at: now,
      });
    }
    if (avisos.length) await db.collection('notificaciones').insertMany(avisos);
    return { skipped: false, notified: avisos.length };
  } finally {
    enCurso = false;
  }
}

module.exports = { checkAndNotifyPendingReminders };

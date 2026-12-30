const { ObjectId, Decimal128 } = require('mongodb');
const { getSystemConfig } = require('./systemConfigService');

const DB_NAME = 'roles_usuarios';

/**
 * Notifica periódicamente (cada 10 días) a los gerentes que tienen
 * cancelaciones con penalizaciones a miembros pendientes de saldar (status Pendiente Pago),
 * tanto de ellos como de sus asesores.
 */
async function checkAndNotifyCancellationReminders(mongoClient, options = {}) {
  if (!mongoClient) return { skipped: true, notified: 0, reason: 'no_client' };
  const db = mongoClient.db(DB_NAME);
  const now = new Date();
  let sentCount = 0;

  try {
    const cfg = await getSystemConfig(db);
    if (!options.force && (!cfg.crons?.cancellation_reminders_enabled || cfg.notifications?.silent_mode)) {
      return {
        skipped: true,
        notified: 0,
        reason: cfg.notifications?.silent_mode ? 'silent_mode' : 'disabled',
      };
    }
    const dedupeHours = Math.max(1, Number(cfg.crons?.cancellation_dedupe_hours) || 48);

    // 1. Obtener el estatus de Pendiente Pago (order: 5)
    const statusPendientePago = await db.collection('estatus').findOne({ order: 5 });
    if (!statusPendientePago) return { skipped: false, notified: 0 };

    // 2. Buscar comisiones de cancelación activas en Pendiente Pago con penalización a miembros
    const cancelaciones = await db.collection('comisiones-ubicaciones').find({
      is_cancellation: true,
      penalty_target: 'miembros',
      status: statusPendientePago._id
    }).toArray();

    if (!cancelaciones.length) return { skipped: false, notified: 0 };

    // 2.1 Omitir cancelaciones que ya tienen una parcialidad pendiente de autorización
    const comisionIds = cancelaciones.map(c => c._id);
    const pendingInsts = await db.collection('cancellation_installments').find({
      comision_id: { $in: comisionIds },
      status: 'pending_approval',
      total_amount: { $gt: 0 }
    }).project({ comision_id: 1 }).toArray();
    const pendingApprovalSet = new Set(pendingInsts.map(i => i.comision_id.toString()));

    // 3. Deudas asociadas a estas cancelaciones que aún tengan saldo pendiente
    const debts = await db.collection('debts').find({
      comision_id: { $in: comisionIds },
      status: 'active'
    }).toArray();

    const debtsByComision = {};
    for (const d of debts) {
      const rem = parseFloat(d.remaining_balance?.toString() || 0);
      if (rem > 0) {
        const cKey = d.comision_id.toString();
        if (!debtsByComision[cKey]) debtsByComision[cKey] = [];
        debtsByComision[cKey].push(d);
      }
    }

    // 4. Mapear cada cancelación a los gerentes involucrados (creador o participantes con rol 'gerente')
    const managerNotifs = new Map(); // managerId -> { count, locs: [] }

    for (const c of cancelaciones) {
      const cKey = c._id.toString();
      if (pendingApprovalSet.has(cKey)) continue; // Esperando aprobación de Dirección/Administración
      const activeDebts = debtsByComision[cKey] || [];
      if (!activeDebts.length) continue; // Si no tiene deudas pendientes activas, omitir

      const locText = c.location?.text || 'Sin ubicación';

      // Buscar participantes con rol gerente o creador de la comisión
      const participantes = await db.collection('comisiones-participantes').find({ comision_id: c._id }).toArray();
      const gerenteUserIds = new Set();

      if (c.created_by) {
        gerenteUserIds.add(c.created_by.toString());
      }
      participantes.forEach(p => {
        if (p.role_in_comision === 'gerente' && p.user) {
          gerenteUserIds.add(p.user.toString());
        }
      });

      for (const mId of gerenteUserIds) {
        if (!managerNotifs.has(mId)) {
          managerNotifs.set(mId, { count: 0, locs: [] });
        }
        const data = managerNotifs.get(mId);
        data.count++;
        if (!data.locs.includes(locText)) data.locs.push(locText);
      }
    }

    // 5. Enviar notificaciones a cada gerente
    for (const [mIdStr, info] of managerNotifs.entries()) {
      let managerId;
      try { managerId = new ObjectId(mIdStr); } catch (e) { continue; }

      // Verificar que sea usuario con rol Gerente (o Administrador)
      const u = await db.collection('usuarios').findOne({ _id: managerId });
      if (!u) continue;

      const locList = info.locs.slice(0, 2).join(', ') + (info.locs.length > 2 ? ` y ${info.locs.length - 2} más` : '');
      const message = `🔔 Recordatorio de Descomisiones: Tienes ${info.count} comisión(es) por cancelación pendiente(s) de saldar (${locList}). Recuerda registrar o corregir la parcialidad correspondiente.`;

      // Evitar duplicar el mismo recordatorio dentro de la ventana configurada
      const recentNotif = await db.collection('notificaciones').findOne({
        user_id: managerId,
        message: { $regex: 'Recordatorio de Descomisiones', $options: 'i' },
        created_at: { $gte: new Date(now.getTime() - dedupeHours * 60 * 60 * 1000) }
      });

      if (!recentNotif) {
        await db.collection('notificaciones').insertOne({
          user_id: managerId,
          message,
          link: '/comisiones',
          read: false,
          created_at: now
        });
        sentCount++;
      }
    }
    return { skipped: false, notified: sentCount };

  } catch (err) {
    console.error('[checkAndNotifyCancellationReminders] Error:', err);
    throw err;
  }
}

module.exports = {
  checkAndNotifyCancellationReminders
};


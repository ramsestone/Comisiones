const express = require('express');
const jwt = require('jsonwebtoken');
const { ObjectId } = require('mongodb');
const router = express.Router();
const {
  authenticate,
  authorize,
  DEVELOPER_ROLE,
  setImpersonateCookie,
  clearImpersonateCookie,
} = require('../JWT/authCookies');
const {
  configEvents,
  getSystemConfig,
  updateSystemConfig,
  recordCronRun,
} = require('../services/systemConfigService');
const { recordDevAudit } = require('../services/devAuditService');
const { syncEKData } = require('../services/ekSyncService');
const { checkAndNotifyPendingReminders } = require('../services/pendingReminderService');
const { checkAndNotifyCancellationReminders } = require('../services/cancellationReminderService');

const DB_NAME = 'roles_usuarios';
const JWT_SECRET = process.env.JWT_SECRET || 'tu_secreto_seguro';

function detectDbTarget() {
  const uri = String(process.env.MONGO_URI || '');
  if (!uri) return 'Desconocido';
  if (/127\.0\.0\.1|localhost/i.test(uri)) return 'Local';
  if (/mongodb\+srv|mongodb\.net/i.test(uri)) return 'Atlas (Producción)';
  return 'Remoto';
}

// ── GET /api/config/public ────────────────────────────────────────────────────
// Disponible para cualquier usuario autenticado (banner global y accesos de corte)
router.get('/public', authenticate, async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const cfg = await getSystemConfig(db);
    return res.status(200).json({
      success: true,
      data: {
        corte: cfg.corte,
        global_banner: {
          enabled: Boolean(cfg.notifications?.global_banner_enabled),
          type: cfg.notifications?.global_banner_type || 'info',
          text: String(cfg.notifications?.global_banner_text || ''),
        },
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Error consultando configuración pública', error: err.message });
  }
});

// ── GET /api/config/banner-stream (SSE en vivo para todos los usuarios) ───────
router.get('/banner-stream', authenticate, async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const sendBanner = (payload) => {
    try {
      res.write(`event: banner\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {}
  };

  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const cfg = await getSystemConfig(db);
    sendBanner({
      enabled: Boolean(cfg.notifications?.global_banner_enabled),
      type: cfg.notifications?.global_banner_type || 'info',
      text: String(cfg.notifications?.global_banner_text || ''),
    });
  } catch {}

  const onBanner = (payload) => sendBanner(payload);
  configEvents.on('banner-updated', onBanner);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {}
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    configEvents.off('banner-updated', onBanner);
  });
});

// ── POST /api/config/impersonate/stop ─────────────────────────────────────────
// NO usa authorize() porque req.user puede estar simulado; valida auth_token real.
router.post('/impersonate/stop', async (req, res) => {
  try {
    const rawToken = req.cookies?.auth_token;
    if (!rawToken) {
      clearImpersonateCookie(res);
      return res.status(401).json({ success: false, message: 'No autenticado.' });
    }
    const decoded = jwt.verify(rawToken, JWT_SECRET);
    if (decoded.roleName !== DEVELOPER_ROLE) {
      clearImpersonateCookie(res);
      return res.status(403).json({ success: false, message: 'Solo un Desarrollador puede finalizar una simulación.' });
    }

    clearImpersonateCookie(res);
    const db = req.app.locals.mongoClient.db(DB_NAME);
    await recordDevAudit(db, {
      actor: decoded,
      action: 'dev_impersonate_stop',
      target_type: 'user',
      target_id: decoded.id,
      reason: 'Salida de modo simulación',
    });

    return res.status(200).json({ success: true, message: 'Saliste del modo simulación.' });
  } catch (err) {
    clearImpersonateCookie(res);
    return res.status(401).json({ success: false, message: 'Sesión inválida.' });
  }
});

// ── A partir de aquí: estrictamente Desarrollador real ────────────────────────
router.use(authenticate, authorize([DEVELOPER_ROLE]));

// ── GET /api/config/overview ──────────────────────────────────────────────────
router.get('/overview', async (req, res) => {
  try {
    const client = req.app.locals.mongoClient;
    const db = client.db(DB_NAME);
    const dbEK = client.db('Commission-Management');

    const pingStart = Date.now();
    await db.command({ ping: 1 });
    const mongoLatencyMs = Date.now() - pingStart;

    const v10Router = require('./v10Router');
    const sqlPool = typeof v10Router.getPool === 'function' ? v10Router.getPool() : null;
    const sqlConnected = Boolean(sqlPool && sqlPool.connected);

    const [
      config,
      pctDoc,
      estatus,
      directors,
      impersonatableUsers,
      ekDevelopments,
      comCount,
      partCount,
      loanCount,
      walletCount,
      debtCount,
      notifCount,
      notifUnread,
      auditCount,
      userCount,
    ] = await Promise.all([
      getSystemConfig(db),
      db.collection('percentages').findOne({}),
      db.collection('estatus').find({}).sort({ order: 1 }).toArray(),
      db.collection('usuarios').aggregate([
        { $match: { active: true } },
        { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
        { $unwind: '$r' },
        { $match: { 'r.name': 'Director' } },
        { $project: { _id: 1, name: 1, username: 1 } },
        { $sort: { name: 1 } },
      ]).toArray(),
      db.collection('usuarios').aggregate([
        { $match: { active: true } },
        { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
        { $unwind: '$r' },
        { $match: { 'r.name': { $ne: DEVELOPER_ROLE } } },
        { $project: { _id: 1, name: 1, username: 1, roleName: '$r.name' } },
        { $sort: { roleName: 1, name: 1 } },
      ]).toArray(),
      dbEK.collection('ek_desarrollos').find({}).project({ _id: 0, id: 1, nombre: 1, estado_clave: 1 }).sort({ nombre: 1 }).toArray().catch(() => []),
      db.collection('comisiones-ubicaciones').countDocuments(),
      db.collection('comisiones-participantes').countDocuments(),
      db.collection('loans').countDocuments(),
      db.collection('walletTransactions').countDocuments(),
      db.collection('debts').countDocuments(),
      db.collection('notificaciones').countDocuments(),
      db.collection('notificaciones').countDocuments({ read: false }),
      db.collection('dev_audit_logs').countDocuments(),
      db.collection('usuarios').countDocuments({ active: true }),
    ]);

    const mem = process.memoryUsage();

    return res.status(200).json({
      success: true,
      data: {
        config,
        percentages: pctDoc?.v1 || null,
        estatus,
        directors,
        impersonatableUsers,
        ekDevelopments,
        system: {
          env: process.env.NODE_ENV || 'production',
          isDevMode: process.env.NODE_ENV === 'development' || process.env.ENABLE_DEV_MODE === 'true',
          dbTarget: detectDbTarget(),
          dbName: DB_NAME,
          mongoLatencyMs,
          sqlConnected,
          nodeVersion: process.version,
          uptimeSec: Math.floor(process.uptime()),
          memoryMb: {
            rss: Math.round(mem.rss / 1024 / 1024),
            heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
          },
          collections: {
            usuarios_activos: userCount,
            comisiones: comCount,
            participaciones: partCount,
            prestamos: loanCount,
            movimientos_cartera: walletCount,
            deudas: debtCount,
            notificaciones_total: notifCount,
            notificaciones_sin_leer: notifUnread,
            auditoria_dev: auditCount,
          },
        },
      },
    });
  } catch (err) {
    console.error('[GET /api/config/overview]', err);
    return res.status(500).json({ success: false, message: 'Error al cargar configuración', error: err.message });
  }
});

// ── PATCH /api/config/settings ────────────────────────────────────────────────
router.patch('/settings', async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const body = req.body || {};
    const patch = {};

    if (body.plazas && typeof body.plazas === 'object') {
      const qroUser = String(body.plazas.queretaro_director_username || '').trim();
      const rawIds = Array.isArray(body.plazas.queretaro_fallback_ids)
        ? body.plazas.queretaro_fallback_ids
        : String(body.plazas.queretaro_fallback_ids || '').split(',');
      const fallbackIds = [...new Set(rawIds.map(s => String(s).trim()).filter(Boolean))];
      if (!qroUser) return res.status(400).json({ success: false, message: 'Selecciona el usuario Director de Querétaro.' });
      patch.plazas = { queretaro_director_username: qroUser, queretaro_fallback_ids: fallbackIds };
    }

    if (body.cartera && typeof body.cartera === 'object') {
      const dias = parseInt(body.cartera.dias_mismo_corte, 10);
      if (!Number.isFinite(dias) || dias < 1 || dias > 31) {
        return res.status(400).json({ success: false, message: 'Días para agrupar mismo corte debe estar entre 1 y 31.' });
      }
      patch.cartera = { dias_mismo_corte: dias };
    }

    if (body.corte && typeof body.corte === 'object') {
      const inicio = String(body.corte.ultimo_corte_inicio || '').trim();
      const fin = String(body.corte.ultimo_corte_fin || '').trim();
      const label = String(body.corte.ultimo_corte_label || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio) || !/^\d{4}-\d{2}-\d{2}$/.test(fin) || inicio > fin) {
        return res.status(400).json({ success: false, message: 'Rango de fechas de último corte inválido.' });
      }
      patch.corte = {
        ultimo_corte_inicio: inicio,
        ultimo_corte_fin: fin,
        ultimo_corte_label: label || `Último Corte (${inicio} a ${fin})`,
      };
    }

    if (body.crons && typeof body.crons === 'object') {
      const pHours = parseInt(body.crons.pending_inactivity_hours, 10);
      const cHours = parseInt(body.crons.cancellation_dedupe_hours, 10);
      if (body.crons.pending_inactivity_hours !== undefined && (!Number.isFinite(pHours) || pHours < 1 || pHours > 720)) {
        return res.status(400).json({ success: false, message: 'Horas de inactividad debe estar entre 1 y 720.' });
      }
      if (body.crons.cancellation_dedupe_hours !== undefined && (!Number.isFinite(cHours) || cHours < 1 || cHours > 720)) {
        return res.status(400).json({ success: false, message: 'Ventana anti-duplicado debe estar entre 1 y 720 horas.' });
      }
      patch.crons = {
        ...(body.crons.ek_sync_enabled !== undefined ? { ek_sync_enabled: Boolean(body.crons.ek_sync_enabled) } : {}),
        ...(body.crons.pending_reminders_enabled !== undefined ? { pending_reminders_enabled: Boolean(body.crons.pending_reminders_enabled) } : {}),
        ...(Number.isFinite(pHours) ? { pending_inactivity_hours: pHours } : {}),
        ...(body.crons.cancellation_reminders_enabled !== undefined ? { cancellation_reminders_enabled: Boolean(body.crons.cancellation_reminders_enabled) } : {}),
        ...(Number.isFinite(cHours) ? { cancellation_dedupe_hours: cHours } : {}),
      };
    }

    if (body.notifications && typeof body.notifications === 'object') {
      const bType = ['info', 'warning', 'danger'].includes(body.notifications.global_banner_type)
        ? body.notifications.global_banner_type
        : 'info';
      patch.notifications = {
        ...(body.notifications.silent_mode !== undefined ? { silent_mode: Boolean(body.notifications.silent_mode) } : {}),
        ...(body.notifications.global_banner_enabled !== undefined ? { global_banner_enabled: Boolean(body.notifications.global_banner_enabled) } : {}),
        global_banner_type: bType,
        global_banner_text: String(body.notifications.global_banner_text || '').trim().slice(0, 300),
      };
    }

    if (!Object.keys(patch).length) {
      return res.status(400).json({ success: false, message: 'No se recibieron ajustes para guardar.' });
    }

    const updated = await updateSystemConfig(db, patch, req.user, body.reason || 'Ajuste desde panel de Configuración');
    return res.status(200).json({ success: true, message: 'Configuración guardada correctamente.', data: updated });
  } catch (err) {
    console.error('[PATCH /api/config/settings]', err);
    return res.status(500).json({ success: false, message: 'Error al guardar configuración', error: err.message });
  }
});

// ── PATCH /api/config/percentages ─────────────────────────────────────────────
router.patch('/percentages', async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const { rates, reason } = req.body || {};
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ success: false, message: 'Indica el motivo del cambio en porcentajes (mínimo 3 caracteres).' });
    }
    if (!rates || typeof rates !== 'object') {
      return res.status(400).json({ success: false, message: 'Estructura de porcentajes inválida.' });
    }

    const validSchema = {
      traditional: ['manager1', 'advisor1'],
      shared: ['manager1', 'manager2', 'advisor1', 'advisor2'],
      multipoint: ['manager1', 'manager2', 'advisor1', 'advisor2'],
    };

    const nextV1 = {};
    for (const [group, keys] of Object.entries(validSchema)) {
      if (!rates[group] || typeof rates[group] !== 'object') {
        return res.status(400).json({ success: false, message: `Falta el grupo '${group}'.` });
      }
      nextV1[group] = {};
      for (const k of keys) {
        const val = Number(rates[group][k]);
        if (!Number.isFinite(val) || val < 0 || val > 0.5) {
          return res.status(400).json({ success: false, message: `Tasa inválida en ${group}.${k} (debe ser entre 0 y 50%).` });
        }
        nextV1[group][k] = Number(val.toFixed(6));
      }
    }

    const existing = await db.collection('percentages').findOne({});
    if (existing) {
      await db.collection('percentages').updateOne({ _id: existing._id }, { $set: { v1: nextV1 } });
    } else {
      await db.collection('percentages').insertOne({ v1: nextV1 });
    }

    await recordDevAudit(db, {
      actor: req.user,
      action: 'percentages_update',
      target_type: 'percentages',
      target_id: existing?._id || 'v1',
      reason: cleanReason,
      before: existing?.v1 || null,
      after: nextV1,
    });

    return res.status(200).json({ success: true, message: 'Tabulador de porcentajes actualizado.', data: nextV1 });
  } catch (err) {
    console.error('[PATCH /api/config/percentages]', err);
    return res.status(500).json({ success: false, message: 'Error al actualizar porcentajes', error: err.message });
  }
});

// ── POST /api/config/crons/:job/run ───────────────────────────────────────────
router.post('/crons/:job/run', async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);
  const job = req.params.job;
  const start = Date.now();

  try {
    let message = '';
    if (job === 'ek_sync') {
      const v10Router = require('./v10Router');
      const pool = typeof v10Router.getPool === 'function' ? v10Router.getPool() : null;
      if (!pool || !pool.connected) {
        throw new Error('SQL Server (V10/EK) no está conectado en este momento.');
      }
      const result = await syncEKData(pool, client.db('Commission-Management'));
      message = result?.message || 'Sincronización EK completada.';
    } else if (job === 'pending_reminders') {
      const result = await checkAndNotifyPendingReminders(client, new Date(), { force: true });
      message = `Ejecutado manualmente: ${result?.notified ?? 0} notificación(es) enviada(s).`;
    } else if (job === 'cancellation_reminders') {
      const result = await checkAndNotifyCancellationReminders(client, { force: true });
      message = `Ejecutado manualmente: ${result?.notified ?? 0} recordatorio(s) enviado(s).`;
    } else {
      return res.status(400).json({ success: false, message: 'Job desconocido.' });
    }

    const duration_ms = Date.now() - start;
    await recordCronRun(db, job, { ok: true, duration_ms, message, manual: true });
    await recordDevAudit(db, {
      actor: req.user,
      action: 'cron_manual_run',
      target_type: 'cron',
      target_id: job,
      reason: `Ejecución manual de ${job}`,
      after: { ok: true, duration_ms, message },
    });

    const cfg = await getSystemConfig(db);
    return res.status(200).json({ success: true, message, data: { cron_status: cfg.cron_status } });
  } catch (err) {
    const duration_ms = Date.now() - start;
    await recordCronRun(db, job, { ok: false, duration_ms, error: err.message, manual: true });
    return res.status(500).json({ success: false, message: `Error ejecutando ${job}: ${err.message}` });
  }
});

// ── GET /api/config/audit-logs ────────────────────────────────────────────────
router.get('/audit-logs', async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 25));
    const action = String(req.query.action || '').trim();
    const targetType = String(req.query.target_type || '').trim();
    const q = String(req.query.q || '').trim();

    const filter = {};
    if (action) filter.action = action;
    if (targetType) filter.target_type = targetType;
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ actor_name: rx }, { actor_username: rx }, { reason: rx }, { action: rx }, { target_type: rx }];
    }

    const [items, total, actions, targetTypes] = await Promise.all([
      db.collection('dev_audit_logs')
        .find(filter)
        .sort({ created_at: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('dev_audit_logs').countDocuments(filter),
      db.collection('dev_audit_logs').distinct('action'),
      db.collection('dev_audit_logs').distinct('target_type'),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items,
        total,
        page,
        pages: Math.max(1, Math.ceil(total / limit)),
        actions: actions.filter(Boolean).sort(),
        targetTypes: targetTypes.filter(Boolean).sort(),
      },
    });
  } catch (err) {
    console.error('[GET /api/config/audit-logs]', err);
    return res.status(500).json({ success: false, message: 'Error consultando auditoría', error: err.message });
  }
});

// ── POST /api/config/maintenance/purge-notifications ──────────────────────────
router.post('/maintenance/purge-notifications', async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const days = parseInt(req.body?.days, 10);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      return res.status(400).json({ success: false, message: 'Días debe ser un entero mayor o igual a 1.' });
    }
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const del = await db.collection('notificaciones').deleteMany({
      read: true,
      created_at: { $lt: cutoff },
    });

    await recordDevAudit(db, {
      actor: req.user,
      action: 'notifications_purge',
      target_type: 'notificaciones',
      target_id: 'read_cleanup',
      reason: `Limpieza de notificaciones leídas > ${days} días`,
      after: { days, cutoff, deletedCount: del.deletedCount },
    });

    return res.status(200).json({
      success: true,
      message: `Se eliminaron ${del.deletedCount} notificación(es) leída(s) con más de ${days} días.`,
      data: { deletedCount: del.deletedCount },
    });
  } catch (err) {
    console.error('[POST /api/config/maintenance/purge-notifications]', err);
    return res.status(500).json({ success: false, message: 'Error limpiando notificaciones', error: err.message });
  }
});

// ── POST /api/config/impersonate ──────────────────────────────────────────────
router.post('/impersonate', async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const { user_id } = req.body || {};
    if (!user_id || !ObjectId.isValid(user_id)) {
      return res.status(400).json({ success: false, message: 'Selecciona un usuario válido.' });
    }

    const target = await db.collection('usuarios').aggregate([
      { $match: { _id: new ObjectId(user_id), active: true } },
      { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
      { $unwind: '$r' },
      { $project: { _id: 1, name: 1, username: 1, picture: 1, roleId: '$r._id', roleName: '$r.name' } },
    ]).next();

    if (!target) {
      return res.status(404).json({ success: false, message: 'Usuario no encontrado o inactivo.' });
    }
    if (target.roleName === DEVELOPER_ROLE) {
      return res.status(400).json({ success: false, message: 'No puedes simular a otro Desarrollador.' });
    }

    setImpersonateCookie(res, {
      id: target._id.toString(),
      username: target.username,
      name: target.name,
      picture: target.picture || '',
      roleId: target.roleId?.toString() || null,
      roleName: target.roleName,
    });

    await recordDevAudit(db, {
      actor: req.user,
      action: 'dev_impersonate_start',
      target_type: 'user',
      target_id: target._id,
      reason: `Simulación solo lectura como ${target.name} (${target.roleName})`,
    });

    return res.status(200).json({
      success: true,
      message: `Ahora estás viendo el sistema como ${target.name} (${target.roleName}) en modo solo lectura.`,
      data: { target },
    });
  } catch (err) {
    console.error('[POST /api/config/impersonate]', err);
    return res.status(500).json({ success: false, message: 'Error iniciando simulación', error: err.message });
  }
});

module.exports = router;

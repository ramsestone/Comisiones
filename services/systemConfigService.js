const { EventEmitter } = require('events');
const { recordDevAudit } = require('./devAuditService');

const COLLECTION = 'system_config';
const CONFIG_ID = 'global';
const CACHE_TTL_MS = 15 * 1000;

const configEvents = new EventEmitter();
configEvents.setMaxListeners(0);

const DEFAULT_CONFIG = {
  plazas: {
    queretaro_director_username: 'b.urien',
    queretaro_fallback_ids: ['10', '21', '30', '15', '33', '36'],
  },
  cartera: {
    dias_mismo_corte: 5,
  },
  corte: {
    ultimo_corte_inicio: '2026-09-28',
    ultimo_corte_fin: '2026-09-29',
    ultimo_corte_label: 'Último Corte (28-29 Sep 2026)',
  },
  crons: {
    ek_sync_enabled: true,
    pending_reminders_enabled: true,
    pending_inactivity_hours: 24,
    cancellation_reminders_enabled: true,
    cancellation_dedupe_hours: 48,
  },
  notifications: {
    silent_mode: false,
    global_banner_enabled: false,
    global_banner_type: 'info',
    global_banner_text: '',
  },
  cron_status: {},
};

let _cache = null;
let _cacheAt = 0;

function mergeConfig(raw) {
  const doc = raw || {};
  return {
    plazas: { ...DEFAULT_CONFIG.plazas, ...(doc.plazas || {}) },
    cartera: { ...DEFAULT_CONFIG.cartera, ...(doc.cartera || {}) },
    corte: { ...DEFAULT_CONFIG.corte, ...(doc.corte || {}) },
    crons: { ...DEFAULT_CONFIG.crons, ...(doc.crons || {}) },
    notifications: { ...DEFAULT_CONFIG.notifications, ...(doc.notifications || {}) },
    cron_status: { ...(doc.cron_status || {}) },
    updated_at: doc.updated_at || null,
    updated_by: doc.updated_by || null,
  };
}

function invalidateConfigCache() {
  _cache = null;
  _cacheAt = 0;
}

async function getSystemConfig(db) {
  if (!db) return mergeConfig(null);
  const now = Date.now();
  if (_cache && (now - _cacheAt) < CACHE_TTL_MS) {
    return _cache;
  }
  try {
    const doc = await db.collection(COLLECTION).findOne({ _id: CONFIG_ID });
    _cache = mergeConfig(doc);
    _cacheAt = now;
    return _cache;
  } catch (err) {
    console.warn('[systemConfigService] No se pudo leer system_config, usando defaults:', err.message);
    return _cache || mergeConfig(null);
  }
}

async function updateSystemConfig(db, patch, actor, reason = '') {
  const current = await db.collection(COLLECTION).findOne({ _id: CONFIG_ID });
  const before = mergeConfig(current);

  const allowedSections = ['plazas', 'cartera', 'corte', 'crons', 'notifications'];
  const nextSet = {
    updated_at: new Date(),
    updated_by: actor ? {
      id: actor.id || null,
      name: actor.name || actor.username || 'Desarrollador',
      username: actor.username || null,
    } : null,
  };

  for (const section of allowedSections) {
    if (patch && patch[section] && typeof patch[section] === 'object') {
      nextSet[section] = { ...before[section], ...patch[section] };
    }
  }

  await db.collection(COLLECTION).updateOne(
    { _id: CONFIG_ID },
    { $set: nextSet },
    { upsert: true }
  );

  invalidateConfigCache();
  const after = await getSystemConfig(db);

  if (actor) {
    await recordDevAudit(db, {
      actor,
      action: 'system_config_update',
      target_type: 'system_config',
      target_id: CONFIG_ID,
      reason: String(reason || 'Actualización de configuración del sistema').trim(),
      before,
      after,
    });
  }

  if (patch && patch.notifications && typeof patch.notifications === 'object') {
    configEvents.emit('banner-updated', {
      enabled: Boolean(after.notifications?.global_banner_enabled),
      type: after.notifications?.global_banner_type || 'info',
      text: String(after.notifications?.global_banner_text || ''),
    });
  }

  return after;
}

async function recordCronRun(db, jobKey, { ok, duration_ms = 0, message = '', error = null, manual = false }) {
  if (!db || !jobKey) return;
  const entry = {
    ok: Boolean(ok),
    last_run_at: new Date(),
    duration_ms: Number(duration_ms) || 0,
    message: String(message || '').slice(0, 500),
    error: error ? String(error).slice(0, 500) : null,
    manual: Boolean(manual),
  };
  try {
    await db.collection(COLLECTION).updateOne(
      { _id: CONFIG_ID },
      { $set: { [`cron_status.${jobKey}`]: entry } },
      { upsert: true }
    );
    invalidateConfigCache();
  } catch (err) {
    console.warn(`[systemConfigService] Error registrando estado de cron ${jobKey}:`, err.message);
  }
}

module.exports = {
  DEFAULT_CONFIG,
  configEvents,
  getSystemConfig,
  updateSystemConfig,
  recordCronRun,
  invalidateConfigCache,
};

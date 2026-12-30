const { ObjectId } = require('mongodb');

/**
 * Registra una acción avanzada o destructiva realizada por un usuario Desarrollador
 * en la colección roles_usuarios.dev_audit_logs con respaldo before/after.
 */
async function recordDevAudit(
  db,
  {
    actor,
    action,
    target_type,
    target_id,
    reason = '',
    before = null,
    after = null,
    meta = null,
    session = undefined,
  }
) {
  if (!db || !actor || !action) return null;
  const doc = {
    actor_id: actor.id && ObjectId.isValid(actor.id) ? new ObjectId(actor.id) : actor.id || null,
    actor_name: actor.name || actor.username || 'Desarrollador',
    actor_username: actor.username || null,
    action: String(action),
    target_type: String(target_type || 'unknown'),
    target_id: target_id && ObjectId.isValid(String(target_id)) ? new ObjectId(String(target_id)) : (target_id ?? null),
    reason: String(reason || '').trim(),
    before,
    after,
    meta,
    created_at: new Date(),
  };
  const opts = session ? { session } : undefined;
  const res = await db.collection('dev_audit_logs').insertOne(doc, opts);
  return { _id: res.insertedId, ...doc };
}

module.exports = { recordDevAudit };

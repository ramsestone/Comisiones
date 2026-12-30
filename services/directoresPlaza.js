const { getSystemConfig } = require('./systemConfigService');

// Determina qué dirección corresponde a cada plaza (Querétaro o CDMX y otros).
const QUERETARO_FALLBACK_IDS = ['10', '21', '30', '15', '33', '36'];

async function getPlazaConfig(mongoClient, db = null) {
  try {
    const targetDb = db || (mongoClient ? mongoClient.db('roles_usuarios') : null);
    if (targetDb) {
      const cfg = await getSystemConfig(targetDb);
      return {
        qroUsername: cfg.plazas?.queretaro_director_username || 'b.urien',
        fallbackIds: Array.isArray(cfg.plazas?.queretaro_fallback_ids)
          ? cfg.plazas.queretaro_fallback_ids.map(String)
          : QUERETARO_FALLBACK_IDS,
      };
    }
  } catch {}
  return { qroUsername: 'b.urien', fallbackIds: QUERETARO_FALLBACK_IDS };
}

async function isQueretaroDevelopment(mongoClient, developmentId, developmentObj = null) {
  const devIdStr = String(developmentId ?? '');
  if (developmentObj?.estado_clave) {
    return String(developmentObj.estado_clave).toUpperCase() === 'QT';
  }
  if (mongoClient && devIdStr) {
    const numericId = Number(devIdStr);
    const ekDev = await mongoClient
      .db('Commission-Management')
      .collection('ek_desarrollos')
      .findOne({
        $or: [
          ...(Number.isFinite(numericId) ? [{ id: numericId }] : []),
          { id: devIdStr },
        ],
      });
    if (ekDev?.estado_clave) {
      return String(ekDev.estado_clave).toUpperCase() === 'QT';
    }
  }
  const { fallbackIds } = await getPlazaConfig(mongoClient);
  return fallbackIds.includes(devIdStr);
}

async function getDirectorIdsForDevelopment(db, developmentId, isQueretaroOverride = null, mongoClient = null) {
  const { qroUsername } = await getPlazaConfig(mongoClient, db);
  const isQueretaro = isQueretaroOverride !== null
    ? Boolean(isQueretaroOverride)
    : await isQueretaroDevelopment(mongoClient, developmentId);
  const directors = await db.collection('usuarios').aggregate([
    { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
    { $unwind: '$r' },
    { $match: { 'r.name': 'Director', active: true } },
    { $project: { _id: 1, username: 1 } },
  ]).toArray();

  if (isQueretaro) {
    const qroDirector = directors.find(d => d.username === qroUsername);
    if (qroDirector) return [qroDirector._id];
    const userFallback = await db.collection('usuarios').findOne({ username: qroUsername });
    return userFallback ? [userFallback._id] : [];
  } else {
    return directors.filter(d => d.username !== qroUsername).map(d => d._id);
  }
}

module.exports = { isQueretaroDevelopment, getDirectorIdsForDevelopment };

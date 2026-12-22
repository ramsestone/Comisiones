// Determina qué dirección corresponde a cada plaza (Querétaro o CDMX y otros).
const QUERETARO_FALLBACK_IDS = ['10', '21', '30', '15', '33', '36'];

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
  return QUERETARO_FALLBACK_IDS.includes(devIdStr);
}

async function getDirectorIdsForDevelopment(db, developmentId, isQueretaroOverride = null, mongoClient = null) {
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
    const qroDirector = directors.find(d => d.username === 'b.urien');
    if (qroDirector) return [qroDirector._id];
    // Si aún no está creado con ese rol o username en BD, buscar por username directamente
    const userFallback = await db.collection('usuarios').findOne({ username: 'b.urien' });
    return userFallback ? [userFallback._id] : [];
  } else {
    // Para CDMX y otros desarrollos, excluir a la directora de Querétaro (b.urien)
    return directors.filter(d => d.username !== 'b.urien').map(d => d._id);
  }
}

module.exports = { isQueretaroDevelopment, getDirectorIdsForDevelopment };

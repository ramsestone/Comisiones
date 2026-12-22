const express  = require('express');
const { ObjectId } = require('mongodb');
const router   = express.Router();
const { authenticate } = require('../JWT/authCookies');
const { buscarHistorial } = require('../services/notificationHistory');

const DB_NAME = 'roles_usuarios';
const COL     = 'notificaciones';

// GET /api/notificaciones — últimas 30 notificaciones del usuario autenticado
router.get('/', authenticate, async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  try {
    const notifs = await db
      .collection(COL)
      .find({ user_id: new ObjectId(req.user.id) })
      .sort({ created_at: -1 })
      .limit(30)
      .toArray();

    res.json({ success: true, data: notifs });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error al obtener notificaciones', data: [] });
  }
});

// GET /api/notificaciones/historial — histórico del usuario, de 50 en 50.
// Filtros opcionales: q, tipo, empresa, desarrollo, desde (incluida) y hasta (excluida).
// ?antes=<id> continúa después de esa notificación.
router.get('/historial', authenticate, async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  const texto = (v) => (typeof v === 'string' ? v.trim().slice(0, 100) : '');
  const fecha = (v) => (texto(v) ? new Date(texto(v)) : null);
  const { q, tipo, empresa, desarrollo, antes } = req.query;
  const desde = fecha(req.query.desde);
  const hasta = fecha(req.query.hasta);
  if ((desde && isNaN(desde)) || (hasta && isNaN(hasta))) {
    return res.status(400).json({ success: false, message: 'Fecha no válida', data: null });
  }
  try {
    const data = await buscarHistorial(db, req.user, {
      q: texto(q), tipo: texto(tipo), empresa: texto(empresa), desarrollo: texto(desarrollo), desde, hasta,
    }, texto(antes));
    if (!data) {
      return res.status(400).json({ success: false, message: 'Página no válida', data: null });
    }
    res.json({ success: true, data });
  } catch (e) {
    console.error('[GET /api/notificaciones/historial]', e);
    res.status(500).json({ success: false, message: 'Error al obtener el histórico', data: null });
  }
});

// PATCH /api/notificaciones/read-all — marcar todas como leídas
// body.hasta: fecha de la más reciente que se mostró; las que lleguen después
// quedan sin leer.
router.patch('/read-all', authenticate, async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  const hasta = new Date(req.body?.hasta ?? Date.now());
  if (isNaN(hasta)) {
    return res.status(400).json({ success: false, message: 'Fecha no válida' });
  }
  try {
    await db.collection(COL).updateMany(
      { user_id: new ObjectId(req.user.id), read: false, created_at: { $lte: hasta } },
      { $set: { read: true } }
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false });
  }
});

// PATCH /api/notificaciones/:id/read — marcar una notificación como leída
router.patch('/:id/read', authenticate, async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  try {
    await db.collection(COL).updateOne(
      { _id: new ObjectId(req.params.id), user_id: new ObjectId(req.user.id) },
      { $set: { read: true } }
    );
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false });
  }
});

module.exports = router;

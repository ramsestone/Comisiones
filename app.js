require('dotenv').config();
process.env.NODE_ENV = process.env.NODE_ENV || 'production';
const path = require('path');
const express = require('express');
const { MongoClient } = require('mongodb');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const ejsLayouts = require('express-ejs-layouts');
const { injectUserLocals } = require('./JWT/authCookies');
const cron = require('node-cron');
const { syncEKData } = require('./services/ekSyncService');
const { checkAndNotifyCancellationReminders } = require('./services/cancellationReminderService');
const { checkAndNotifyPendingReminders } = require('./services/pendingReminderService');
const { getSystemConfig, recordCronRun } = require('./services/systemConfigService');


const app = express();

// ── Middlewares globales ──────────────────────────────────────────────────────
app.use(cors({
  origin: process.env.CLIENT_URL ? process.env.CLIENT_URL.split(',').map(s => s.trim()) : true,
  credentials: true,
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// ── Vistas EJS ────────────────────────────────────────────────────────────────
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, './views'));
// app.use(ejsLayouts);
// app.set('layout', 'partials/layout');
app.use(express.static(path.join(__dirname, 'public')));

// ── Inyección global de sesión en vistas ─────────────────────────────────────
app.use(injectUserLocals);

// ── Inyección global de aviso/banner configurado por Desarrollador ───────────
app.use(async (req, res, next) => {
  res.locals.globalBanner = null;
  try {
    if (app.locals.mongoClient) {
      const cfg = await getSystemConfig(app.locals.mongoClient.db('roles_usuarios'));
      if (cfg?.notifications?.global_banner_enabled && cfg.notifications.global_banner_text) {
        res.locals.globalBanner = cfg.notifications;
      }
    }
  } catch {}
  next();
});

// ── Base de datos ─────────────────────────────────────────────────────────────
async function connectDatabase() {
  try {
    const uri = process.env.MONGO_URI || 'mongodb://localhost:27017/nova_db';
    const mongoClient = new MongoClient(uri, { retryWrites: false });
    await mongoClient.connect();
    console.log('✅ MongoDB conectado');
    app.locals.mongoClient = mongoClient;
  } catch (err) {
    console.error('❌ Error al conectar a MongoDB:', err);
    process.exit(1);
  }
}

// ── Rutas ─────────────────────────────────────────────────────────────────────
app.use('/', require('./routes/views'));
app.use('/api/auth', require('./routes/authRouter'));
app.use('/api/comisiones', require('./routes/comisionesRouter'));
// app.use('/api/roles',          require('./routes/rolesRoutes'));
// app.use('/api/comisiones',     require('./routes/comisiones'));
// app.use('/api/notifications',  require('./routes/notifications'));
app.use('/api/percentages', require('./routes/percentagesRouter'));
app.use('/api/notificaciones', require('./routes/notificationsRouter'));
app.use('/v10', require('./routes/v10Router'));
app.use('/api/users', require('./routes/userRouter'));
app.use('/api/roles', require('./routes/rolesRouter'));
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/prestamos', require('./routes/prestamosRouter'));
app.use('/api/config', require('./routes/configRouter'));
app.use('/api/kpis', require('./routes/kpiRouter'));

// ── 404 ───────────────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'server_errors', '404.html'));
});

// ── Manejador global de errores ───────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).sendFile(path.join(__dirname, 'server_errors', '500.html'));
});

// ── Cierre graceful ───────────────────────────────────────────────────────────
process.on('SIGINT', async () => {
  if (app.locals.mongoClient) {
    await app.locals.mongoClient.close();
    console.log('🔌 Conexión cerrada');
  }
  process.exit(0);
});

// ── Iniciar ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

connectDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`🚀 Servidor corriendo en http://localhost:${PORT}`);
    
    // Iniciar tarea cron para sincronización de EK (cada 10 minutos)
    cron.schedule('*/10 * * * *', async () => {
      const start = Date.now();
      const dbCfg = app.locals.mongoClient ? app.locals.mongoClient.db('roles_usuarios') : null;
      try {
        if (!dbCfg) return;
        const cfg = await getSystemConfig(dbCfg);
        if (!cfg.crons?.ek_sync_enabled) return;
        const v10Router = require('./routes/v10Router');
        const pool = v10Router.getPool ? v10Router.getPool() : null;
        if (pool && pool.connected) {
          const result = await syncEKData(pool, app.locals.mongoClient.db('Commission-Management'));
          await recordCronRun(dbCfg, 'ek_sync', { ok: true, duration_ms: Date.now() - start, message: result?.message || 'OK' });
        }
      } catch (err) {
        console.error('Error en cron job de EK:', err);
        if (dbCfg) await recordCronRun(dbCfg, 'ek_sync', { ok: false, duration_ms: Date.now() - start, error: err.message });
      }
    });

    // Recordatorio automático de descomisiones/cancelaciones a Gerentes (corre los días 1, 10 y 20 a las 09:00 AM)
    cron.schedule('0 9 1,10,20 * *', async () => {
      const start = Date.now();
      const dbCfg = app.locals.mongoClient ? app.locals.mongoClient.db('roles_usuarios') : null;
      try {
        if (!dbCfg) return;
        const resCron = await checkAndNotifyCancellationReminders(app.locals.mongoClient);
        if (!resCron?.skipped) {
          await recordCronRun(dbCfg, 'cancellation_reminders', {
            ok: true,
            duration_ms: Date.now() - start,
            message: `${resCron?.notified ?? 0} recordatorio(s) enviado(s).`,
          });
        }
      } catch (err) {
        console.error('Error en cron job de recordatorio de descomisiones:', err);
        if (dbCfg) await recordCronRun(dbCfg, 'cancellation_reminders', { ok: false, duration_ms: Date.now() - start, error: err.message });
      }
    });

    // Recordatorio de comisiones con inactividad (revisa cada hora)
    cron.schedule('0 * * * *', async () => {
      const start = Date.now();
      const dbCfg = app.locals.mongoClient ? app.locals.mongoClient.db('roles_usuarios') : null;
      try {
        if (!dbCfg) return;
        const resCron = await checkAndNotifyPendingReminders(app.locals.mongoClient);
        if (!resCron?.skipped) {
          await recordCronRun(dbCfg, 'pending_reminders', {
            ok: true,
            duration_ms: Date.now() - start,
            message: `${resCron?.notified ?? 0} notificación(es) enviada(s).`,
          });
        }
      } catch (err) {
        console.error('Error en cron job de recordatorio de pendientes:', err);
        if (dbCfg) await recordCronRun(dbCfg, 'pending_reminders', { ok: false, duration_ms: Date.now() - start, error: err.message });
      }
    });
  });
});
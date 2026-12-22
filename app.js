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
      try {
        const v10Router = require('./routes/v10Router');
        const pool = v10Router.getPool ? v10Router.getPool() : null;
        if (pool && app.locals.mongoClient) {
          const db = app.locals.mongoClient.db('Commission-Management');
          await syncEKData(pool, db);
        }
      } catch (err) {
        console.error('Error en cron job de EK:', err);
      }
    });

    // Recordatorio automático de descomisiones/cancelaciones a Gerentes (corre los días 1, 10 y 20 a las 09:00 AM)
    cron.schedule('0 9 1,10,20 * *', async () => {
      try {
        if (app.locals.mongoClient) {
          await checkAndNotifyCancellationReminders(app.locals.mongoClient);
        }
      } catch (err) {
        console.error('Error en cron job de recordatorio de descomisiones:', err);
      }
    });

    // Recordatorio de comisiones con 24 horas sin actividad (revisa cada hora)
    cron.schedule('0 * * * *', async () => {
      try {
        await checkAndNotifyPendingReminders(app.locals.mongoClient);
      } catch (err) {
        console.error('Error en cron job de recordatorio de pendientes:', err);
      }
    });
  });
});
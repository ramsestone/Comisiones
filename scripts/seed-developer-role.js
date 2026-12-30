#!/usr/bin/env node
/**
 * Script idempotente para crear el rol "Desarrollador" y asignarlo al usuario robregon.
 * Por seguridad, solo se conecta a MongoDB local (127.0.0.1 / localhost) a menos que
 * se pase explícitamente --allow-remote.
 *
 * Uso:
 *   node scripts/seed-developer-role.js
 *   node scripts/seed-developer-role.js --uri mongodb://127.0.0.1:27017 --user robregon
 */
const { MongoClient } = require('mongodb');

const args = process.argv.slice(2);
const getArg = (flag, fallback = null) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
};

const uri = getArg('--uri', process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
const targetUsername = getArg('--user', 'robregon');
const allowRemote = args.includes('--allow-remote');
const DB_NAME = 'roles_usuarios';

const isLocal = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$|\?)/i.test(uri);
if (!isLocal && !allowRemote) {
  console.error(`[ABORTADO] El URI "${uri}" no parece local. Usa --allow-remote si realmente deseas ejecutarlo en remoto.`);
  process.exit(1);
}

(async () => {
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db(DB_NAME);

    const roleCol = db.collection('roles');
    const now = new Date();
    let devRole = await roleCol.findOne({ name: 'Desarrollador' });
    if (!devRole) {
      const ins = await roleCol.insertOne({
        name: 'Desarrollador',
        description: 'Acceso total de soporte y corrección avanzada de comisiones, cancelaciones y cartera',
        created_at: now,
      });
      devRole = { _id: ins.insertedId, name: 'Desarrollador' };
      console.log('✓ Rol "Desarrollador" creado:', devRole._id.toString());
    } else {
      console.log('• Rol "Desarrollador" ya existía:', devRole._id.toString());
    }

    const user = await db.collection('usuarios').findOne(
      { username: targetUsername },
      { projection: { password: 0 } }
    );
    if (!user) {
      console.error(`✗ Usuario "${targetUsername}" no encontrado en ${DB_NAME}.usuarios`);
      process.exitCode = 1;
      return;
    }

    const prevRole = await roleCol.findOne({ _id: user.role });
    if (user.role?.toString() === devRole._id.toString()) {
      console.log(`• "${targetUsername}" (${user.name}) ya tiene el rol Desarrollador.`);
    } else {
      await db.collection('usuarios').updateOne(
        { _id: user._id },
        { $set: { role: devRole._id, updated_at: now } }
      );
      console.log(`✓ "${targetUsername}" (${user.name}) actualizado: "${prevRole?.name || '—'}" → "Desarrollador"`);
    }
  } finally {
    await client.close();
  }
})().catch(err => {
  console.error('[seed-developer-role] Error:', err);
  process.exit(1);
});

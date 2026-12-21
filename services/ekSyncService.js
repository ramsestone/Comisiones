const sql = require('mssql');

async function syncEKData(pool, db) {
  if (!pool || !db) {
    throw new Error('Faltan conexiones de SQL o MongoDB para la sincronización.');
  }

  console.log('🔄 Iniciando sincronización de EK hacia MongoDB...');
  const startTime = Date.now();

  try {
    const promises = [
      (async () => {
        const res = await pool.request().query('SELECT Id as id, Nombre as nombre FROM Companias');
        await upsertToMongo(db, 'ek_companias', res.recordset);
        console.log(`✅ Compañías sincronizadas: ${res.recordset.length}`);
      })(),
      (async () => {
        const res = await pool.request().query(`
          SELECT d.Id as id, d.Descripcion as nombre, d.IdCompania as compania,
                 lre.Clave as estado_clave, lre.Descripcion as estado_nombre
          FROM scv_Desarrollos d
          LEFT JOIN Asentamientos asn ON d.IdLocalidad = asn.Id
          LEFT JOIN Localidades l ON asn.IdLocalidad = l.Id
          LEFT JOIN Localidades lre ON l.Relacion = lre.Id
        `);
        await upsertToMongo(db, 'ek_desarrollos', res.recordset);
        console.log(`✅ Desarrollos sincronizados: ${res.recordset.length}`);
      })(),
      (async () => {
        const res = await pool.request().query(`
          SELECT ubi.Nombre as nombre, ubi.IdDesarrollo as desarrollo, ubi.Id as id, vta.importe as importe_venta, vta.[EstatusVenta.Nombre] as estatus_venta, vta.IdExpediente as expediente_id, CAST(0 AS BIT) as is_extra
          FROM scv_ubicaciones ubi 
          INNER JOIN scv_Ventas_Ubicaciones vta_ubi ON ubi.Id = vta_ubi.IdUbicacion 
          INNER JOIN uvw_SCV_Ventas vta ON vta_ubi.IdVenta = vta.ID 
          UNION ALL
          SELECT LTRIM(RTRIM(pcv_nombre.Valor)) as nombre, vta.IdDesarrollo as desarrollo, pcv_nombre.Id as id, TRY_CAST(REPLACE(LTRIM(RTRIM(pcv_monto.Valor)), ',', '') AS DECIMAL(18,2)) as importe_venta, vta.[EstatusVenta.Nombre] as estatus_venta, vta.IdExpediente as expediente_id, CAST(1 AS BIT) as is_extra
          FROM PersonalizarCampos_Valores pcv_nombre 
          LEFT JOIN PersonalizarCampos_Valores pcv_monto
            ON pcv_monto.IdRegistro = pcv_nombre.IdRegistro
           AND pcv_monto.IdCampoOpcion = pcv_nombre.IdCampoOpcion + 1
          INNER JOIN uvw_SCV_Ventas vta ON vta.IdExpediente = pcv_nombre.IdRegistro 
          WHERE pcv_nombre.IdCampoOpcion IN (37, 39, 41)
            AND pcv_nombre.Valor IS NOT NULL
            AND LTRIM(RTRIM(pcv_nombre.Valor)) <> ''
            AND LTRIM(RTRIM(pcv_nombre.Valor)) <> '-'
        `);
        await upsertToMongo(db, 'ek_ubicaciones', res.recordset);
        console.log(`✅ Ubicaciones sincronizadas: ${res.recordset.length}`);
      })(),
      (async () => {
        const res = await pool.request().query("SELECT IdExpediente as id, CONCAT(IdExpediente, ' - ', [Cliente.Nombre]) as nombre, [Cliente.Nombre] as cliente_nombre FROM uvw_SCV_Ventas WHERE IdExpediente IS NOT NULL AND [Cliente.Nombre] IS NOT NULL");
        await upsertToMongo(db, 'ek_expedientes', res.recordset);
        console.log(`✅ Expedientes sincronizados: ${res.recordset.length}`);
      })()
    ];

    await Promise.all(promises);

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`🎉 Sincronización en paralelo completada en ${duration}s.`);
    return { success: true, message: `Sincronización paralela exitosa en ${duration}s` };

  } catch (error) {
    console.error('❌ Error crítico en la sincronización de EK:', error.message);
    throw error;
  }
}

async function upsertToMongo(db, collectionName, data) {
  if (!data || data.length === 0) return;

  const bulkOps = data.map(doc => ({
    updateOne: {
      filter: { id: doc.id },
      update: { $set: doc },
      upsert: true
    }
  }));

  const collection = db.collection(collectionName);
  await collection.bulkWrite(bulkOps, { ordered: false });
}

module.exports = {
  syncEKData
};

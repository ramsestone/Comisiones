const { ObjectId } = require('mongodb');

/**
 * Formats numbers as currency ($1,234,567.89)
 */
function formatCurrency(amount) {
  if (amount === undefined || amount === null || isNaN(amount)) return '$0.00';
  const val = Number(amount);
  return (val < 0 ? '-$' : '$') + Math.abs(val).toLocaleString('es-MX', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

/**
 * Formats date as Mexican Spanish readable string
 */
function formatSpanishDate(date) {
  const months = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ];
  const d = new Date(date);
  return `${d.getUTCDate()} de ${months[d.getUTCMonth()]} de ${d.getUTCFullYear()}`;
}


/**
 * Get Spanish day of the week
 */
function getSpanishDayName(date) {
  const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const d = new Date(date);
  return days[d.getUTCDay()];
}

/**
 * Formats cut period cleanly like:
 * "28 y 29 de Septiembre de 2026" / "(Lunes y Martes)"
 */
function formatCutPeriod(startDateStr, endDateStr) {
  const sParts = startDateStr.split('-').map(Number);
  const eParts = endDateStr.split('-').map(Number);

  const sDate = new Date(Date.UTC(sParts[0], sParts[1] - 1, sParts[2]));
  const eDate = new Date(Date.UTC(eParts[0], eParts[1] - 1, eParts[2]));

  const months = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ];

  let periodoTexto = '';
  let diasTexto = '';

  const sDay = sDate.getUTCDate();
  const eDay = eDate.getUTCDate();
  const sMonth = sDate.getUTCMonth();
  const eMonth = eDate.getUTCMonth();
  const sYear = sDate.getUTCFullYear();
  const eYear = eDate.getUTCFullYear();

  const sDayName = getSpanishDayName(sDate);
  const eDayName = getSpanishDayName(eDate);

  if (startDateStr === endDateStr) {
    periodoTexto = `${sDay} de ${months[sMonth]} de ${sYear}`;
    diasTexto = `(${sDayName})`;
  } else if (sMonth === eMonth && sYear === eYear) {
    if (eDay === sDay + 1) {
      periodoTexto = `${sDay} y ${eDay} de ${months[sMonth]} de ${sYear}`;
      diasTexto = `(${sDayName} y ${eDayName})`;
    } else {
      periodoTexto = `${sDay} al ${eDay} de ${months[sMonth]} de ${sYear}`;
      diasTexto = `(${sDayName} a ${eDayName})`;
    }
  } else if (sYear === eYear) {
    periodoTexto = `${sDay} de ${months[sMonth]} al ${eDay} de ${months[eMonth]} de ${sYear}`;
    diasTexto = `(${sDayName} a ${eDayName})`;
  } else {
    periodoTexto = `${sDay} de ${months[sMonth]} de ${sYear} al ${eDay} de ${months[eMonth]} de ${eYear}`;
    diasTexto = `(${sDayName} a ${eDayName})`;
  }

  return { periodoTexto, diasTexto };
}

/**
 * Retrieves and computes all data for Corte Report
 */
async function getReporteCorteData(db, startDateStr, endDateStr, tipoFiltro = 'verificadas_directora') {
  const sParts = startDateStr.split('-').map(Number);
  const eParts = endDateStr.split('-').map(Number);

  // UTC boundaries covering the whole days
  const dStart = new Date(Date.UTC(sParts[0], sParts[1] - 1, sParts[2], 0, 0, 0, 0));
  const dEnd = new Date(Date.UTC(eParts[0], eParts[1] - 1, eParts[2], 23, 59, 59, 999));

  const STATUS_PENDIENTE_VERIFICACION = new ObjectId('6a1896a7af04e9763c7526c2');
  const STATUS_VERIFICADA = new ObjectId('6a1896a7af04e9763c7526c3');
  const STATUS_PENDIENTE_APROBACION = new ObjectId('6a1896a7af04e9763c7526c4');
  const STATUS_APROBADA = new ObjectId('6a1896a7af04e9763c7526c5');
  const STATUS_PENDIENTE_PAGO = new ObjectId('6a1896a7af04e9763c7526c6');
  const STATUS_PAGADA = new ObjectId('6a1896a7af04e9763c7526c7');

  let subtituloReporte;
  let destinatarioSubText;
  let conceptImpactDesc;

  // Directora users & roles
  const dirRoles = await db.collection('roles').find({ name: /director/i }).toArray();
  const dirRoleIds = dirRoles.map(r => r._id);
  const dirUsers = await db.collection('usuarios').find({ role: { $in: dirRoleIds } }).toArray();
  const dirUserIds = dirUsers.map(u => u._id);

  let idSet = new Set();

  if (tipoFiltro === 'pagadas') {
    subtituloReporte = "Comisiones marcadas como pagadas por Administración (Dispersión realizada)";
    destinatarioSubText = "Comisiones Marcadas como Pagadas";
    conceptImpactDesc = "Pagada / Dispersada";

    // 1. Transaction records in walletTransactions (payment / debits)
    const walletComisionIds = await db.collection('walletTransactions').distinct('comision_id', {
      concept: 'payment',
      created_at: { $gte: dStart, $lte: dEnd }
    });
    // 2. Cancellation penalty debts
    const debtComisionIds = await db.collection('debts').distinct('comision_id', {
      created_at: { $gte: dStart, $lte: dEnd }
    });
    // 3. Status Pagada updated in range
    const ubiUpdated = await db.collection('comisiones-ubicaciones').find({
      updated_at: { $gte: dStart, $lte: dEnd },
      status: STATUS_PAGADA
    }).toArray();

    walletComisionIds.forEach(id => id && idSet.add(id.toString()));
    debtComisionIds.forEach(id => id && idSet.add(id.toString()));
    ubiUpdated.forEach(u => idSet.add(u._id.toString()));

  } else if (tipoFiltro === 'verificadas_directora') {
    subtituloReporte = "Comisiones verificadas y aprobadas por Dirección (Pendientes para dispersión de pago)";
    destinatarioSubText = "Comisiones Verificadas con Dirección";
    conceptImpactDesc = "Pendiente Pago / Aprobada por Dirección";

    // 1. Participaciones verificadas por la Directora en el rango
    const dirParts = await db.collection('comisiones-participantes').find({
      user: { $in: dirUserIds },
      verification: true,
      updated_at: { $gte: dStart, $lte: dEnd }
    }).toArray();
    dirParts.forEach(p => p.comision_id && idSet.add(p.comision_id.toString()));

    // 2. Todas las participaciones verificadas en el rango
    const allVerifiedParts = await db.collection('comisiones-participantes').find({
      verification: true,
      updated_at: { $gte: dStart, $lte: dEnd }
    }).toArray();
    allVerifiedParts.forEach(p => p.comision_id && idSet.add(p.comision_id.toString()));

    // 3. Wallet transactions de tipo credit generadas al aprobar
    const walletCreditIds = await db.collection('walletTransactions').distinct('comision_id', {
      type: 'credit',
      created_at: { $gte: dStart, $lte: dEnd }
    });
    walletCreditIds.forEach(id => id && idSet.add(id.toString()));

    // 4. Debts de cancelación generadas o liquidadas en el rango
    const debtIds = await db.collection('debts').distinct('comision_id', {
      $or: [
        { created_at: { $gte: dStart, $lte: dEnd } },
        { updated_at: { $gte: dStart, $lte: dEnd } }
      ]
    });
    debtIds.forEach(id => id && idSet.add(id.toString()));

    // 5. Comisiones en estatus válidos actualizadas en el rango
    const ubiUpdated = await db.collection('comisiones-ubicaciones').find({
      updated_at: { $gte: dStart, $lte: dEnd },
      status: { $in: [STATUS_VERIFICADA, STATUS_PENDIENTE_APROBACION, STATUS_APROBADA, STATUS_PENDIENTE_PAGO, STATUS_PAGADA] }
    }).toArray();
    ubiUpdated.forEach(u => idSet.add(u._id.toString()));

  } else {
    // TODAS
    subtituloReporte = "Comisiones aprobadas para dispersión de pago y pagadas (Corte Consolidado)";
    destinatarioSubText = "Corte Consolidado de Comisiones";
    conceptImpactDesc = "Pendiente Pago / Pagada";

    const walletIds = await db.collection('walletTransactions').distinct('comision_id', {
      created_at: { $gte: dStart, $lte: dEnd }
    });
    const debtIds = await db.collection('debts').distinct('comision_id', {
      $or: [
        { created_at: { $gte: dStart, $lte: dEnd } },
        { updated_at: { $gte: dStart, $lte: dEnd } }
      ]
    });
    const ubiUpdated = await db.collection('comisiones-ubicaciones').find({
      updated_at: { $gte: dStart, $lte: dEnd }
    }).toArray();

    walletIds.forEach(id => id && idSet.add(id.toString()));
    debtIds.forEach(id => id && idSet.add(id.toString()));
    ubiUpdated.forEach(u => idSet.add(u._id.toString()));
  }

  // ── Incluir parcialidades aprobadas en el periodo y abonos legacy ──────────
  const periodApprovedInstallments = await db.collection('cancellation_installments').find({
    status: 'approved',
    approved_at: { $gte: dStart, $lte: dEnd }
  }).toArray();
  periodApprovedInstallments.forEach(inst => inst.comision_id && idSet.add(inst.comision_id.toString()));

  const legacyPaymentTxsInPeriod = await db.collection('walletTransactions').find({
    type: 'debit',
    concept: 'payment',
    debt_id: { $ne: null },
    installment_id: { $exists: false },
    created_at: { $gte: dStart, $lte: dEnd }
  }).toArray();
  if (legacyPaymentTxsInPeriod.length > 0) {
    const legacyDebtIds = [...new Set(legacyPaymentTxsInPeriod.map(t => t.debt_id).filter(Boolean))];
    const legacyDebts = legacyDebtIds.length > 0
      ? await db.collection('debts').find({ _id: { $in: legacyDebtIds } }).project({ _id: 1, comision_id: 1 }).toArray()
      : [];
    const legacyDebtComMap = new Map(legacyDebts.map(d => [d._id.toString(), d.comision_id]));
    legacyPaymentTxsInPeriod.forEach(t => {
      const cid = t.comision_id || legacyDebtComMap.get(t.debt_id?.toString());
      if (cid) idSet.add(cid.toString());
    });
  }

  // ── Incluir cancelaciones activas o del periodo del corte ───────────────────
  // Para que el reporte de corte no omita cancelaciones cuyo registro, fecha de operación
  // o movimiento de deudas pertenezca al corte.
  const cancelDebtIds = await db.collection('debts').distinct('comision_id', {
    $or: [
      { created_at: { $gte: dStart, $lte: dEnd } },
      { updated_at: { $gte: dStart, $lte: dEnd } }
    ]
  });
  cancelDebtIds.forEach(id => id && idSet.add(id.toString()));

  const cancelUbis = await db.collection('comisiones-ubicaciones').find({
    $or: [
      { is_cancellation: true },
      { 'concept.text': /cancelaci/i },
      { concept: /cancelaci/i }
    ],
    $and: [
      {
        $or: [
          { register_date: { $gte: dStart, $lte: dEnd } },
          { operation_date: { $gte: dStart, $lte: dEnd } },
          { created_at: { $gte: dStart, $lte: dEnd } },
          { updated_at: { $gte: dStart, $lte: dEnd } }
        ]
      }
    ]
  }).toArray();
  cancelUbis.forEach(u => idSet.add(u._id.toString()));

  // Exclude legacy/test items outside corte
  idSet.delete(undefined);
  idSet.delete('6aa89ef91858cee60474d293');
  idSet.delete('6aa89f671858cee60474d29a');

  const comisionObjectIds = [...idSet].filter(Boolean).map(id => new ObjectId(id));

  let rawQuery = { _id: { $in: comisionObjectIds } };
  if (tipoFiltro === 'pagadas') {
    rawQuery.$or = [
      { status: STATUS_PAGADA },
      { is_cancellation: true },
      { 'concept.text': /cancelaci/i },
      { concept: /cancelaci/i }
    ];
  }

  let rawComisiones = [];
  if (comisionObjectIds.length > 0) {
    rawComisiones = await db.collection('comisiones-ubicaciones').find(rawQuery).toArray();
  }

  // If no comisiones matched via transactions/updated_at, fallback to register_date for safety
  let comisiones = rawComisiones;
  if (comisiones.length === 0) {
    const fallbackStatusQuery = tipoFiltro === 'pagadas'
      ? STATUS_PAGADA
      : { $in: [STATUS_VERIFICADA, STATUS_PENDIENTE_APROBACION, STATUS_APROBADA, STATUS_PENDIENTE_PAGO, STATUS_PAGADA] };

    comisiones = await db.collection('comisiones-ubicaciones').find({
      register_date: { $gte: dStart, $lte: dEnd },
      status: fallbackStatusQuery
    }).toArray();
  }

  // ── Precalcular montos del periodo para cancelaciones a miembros ──────────
  const memberCancelComisiones = comisiones.filter(c => {
    const isCancel = Boolean(c.is_cancellation) || (c.concept?.text || c.concept || '').toString().toLowerCase().includes('cancelaci');
    return isCancel && c.penalty_target !== 'cliente';
  });
  const memberCancelIds = memberCancelComisiones.map(c => c._id);
  const memberCancelIdMatches = memberCancelIds.flatMap(id => {
    const list = [id];
    if (typeof id === 'string' && ObjectId.isValid(id)) list.push(new ObjectId(id));
    if (id instanceof ObjectId) list.push(id.toString());
    return list;
  });

  const [allApprovedInsts, memberCancelDebts] = memberCancelIds.length > 0
    ? await Promise.all([
        db.collection('cancellation_installments').find({
          comision_id: { $in: memberCancelIdMatches },
          status: 'approved'
        }).toArray(),
        db.collection('debts').find({ comision_id: { $in: memberCancelIdMatches } }).toArray()
      ])
    : [[], []];

  const debtsByComision = {};
  const debtToComisionMap = new Map();
  for (const d of memberCancelDebts) {
    const cid = d.comision_id?.toString();
    if (!cid) continue;
    if (!debtsByComision[cid]) debtsByComision[cid] = [];
    debtsByComision[cid].push(d);
    debtToComisionMap.set(d._id.toString(), cid);
  }

  const cancelDebtObjectIds = memberCancelDebts.map(d => d._id);
  const legacyCancelTxs = cancelDebtObjectIds.length > 0
    ? await db.collection('walletTransactions').find({
        type: 'debit',
        concept: 'payment',
        debt_id: { $in: cancelDebtObjectIds },
        installment_id: { $exists: false },
        created_at: { $gte: dStart, $lte: dEnd }
      }).toArray()
    : [];

  const instsByComision = {};
  for (const inst of allApprovedInsts) {
    const cid = inst.comision_id?.toString();
    if (!cid) continue;
    if (!instsByComision[cid]) instsByComision[cid] = [];
    instsByComision[cid].push(inst);
  }

  const legacyTxsByComision = {};
  for (const tx of legacyCancelTxs) {
    const cid = tx.comision_id?.toString() || debtToComisionMap.get(tx.debt_id?.toString());
    if (!cid) continue;
    if (!legacyTxsByComision[cid]) legacyTxsByComision[cid] = [];
    legacyTxsByComision[cid].push(tx);
  }

  const cancelPeriodMap = {};
  for (const c of memberCancelComisiones) {
    const cid = c._id.toString();
    const cDebts = debtsByComision[cid] || [];
    const totalPenalty = cDebts.reduce((sum, d) => sum + parseFloat(d.total_amount?.toString() || 0), 0) || Math.abs(Number(c.total_commission) || 0);
    const remainingBalance = cDebts.reduce((sum, d) => sum + parseFloat(d.remaining_balance?.toString() || 0), 0);
    const accumulatedDeducted = Math.max(0, parseFloat((totalPenalty - remainingBalance).toFixed(2)));

    const cAllInsts = instsByComision[cid] || [];
    const inPeriodInsts = cAllInsts.filter(i => i.approved_at && i.approved_at >= dStart && i.approved_at <= dEnd);
    const cLegacyTxs = legacyTxsByComision[cid] || [];

    let periodDeducted = 0;
    let installmentNumbers = [];
    const participantPeriodAmounts = {};

    if (inPeriodInsts.length > 0) {
      for (const inst of inPeriodInsts) {
        installmentNumbers.push(inst.installment_number);
        for (const it of (inst.items || [])) {
          const amt = parseFloat(it.amount || 0);
          if (!(amt > 0)) continue;
          periodDeducted += amt;
          const uid = it.user_id?.toString();
          if (uid) {
            participantPeriodAmounts[uid] = (participantPeriodAmounts[uid] || 0) - amt;
          }
        }
      }
      installmentNumbers.sort((a, b) => a - b);
    } else if (cAllInsts.length === 0 && cLegacyTxs.length > 0) {
      for (const tx of cLegacyTxs) {
        const amt = parseFloat(tx.amount?.toString() || 0);
        if (!(amt > 0)) continue;
        periodDeducted += amt;
        const uid = tx.user_id?.toString();
        if (uid) {
          participantPeriodAmounts[uid] = (participantPeriodAmounts[uid] || 0) - amt;
        }
      }
    }

    periodDeducted = parseFloat(periodDeducted.toFixed(2));
    const effectiveCommission = periodDeducted > 0 ? -periodDeducted : 0;

    cancelPeriodMap[cid] = {
      periodDeducted,
      effectiveCommission,
      installmentNumbers,
      participantPeriodAmounts,
      totalPenalty,
      remainingBalance,
      accumulatedDeducted,
    };
  }

  const getEffectiveCommission = (c) => {
    const cid = c._id?.toString();
    if (cid && Object.prototype.hasOwnProperty.call(cancelPeriodMap, cid)) {
      return cancelPeriodMap[cid].effectiveCommission;
    }
    return Number(c.total_commission) || 0;
  };

  // --- 1. RESUMEN MACRO ---
  const totalComisiones = comisiones.length;
  const uniqueLocationsSet = new Set();
  let valorTotalVentas = 0;
  let totalComisionado = 0;

  comisiones.forEach(c => {
    const locName = c.location?.text || c.location || '';
    if (locName) uniqueLocationsSet.add(locName.trim());
    valorTotalVentas += Number(c.sale_price) || 0;
    totalComisionado += getEffectiveCommission(c);
  });

  const ubicacionesUnicas = uniqueLocationsSet.size;

  // --- 2. DISTRIBUCIÓN POR CONCEPTO DE OPERACIÓN ---
  const conceptDescriptions = {
    'Escritura': 'Comisiones por escrituración de inmueble',
    'Contrato': 'Comisiones por firma de contrato compraventa',
    'Bono': 'Bonos de productividad y cumplimiento',
    'Cancelación': 'Penalización por cancelación (Descomisión)'
  };

  const conceptImpact = {
    'Escritura': conceptImpactDesc,
    'Contrato': conceptImpactDesc,
    'Bono': conceptImpactDesc,
    'Cancelación': 'Ajuste / Descuento Wallet'
  };

  const conceptMap = {};
  comisiones.forEach(c => {
    let cName = c.concept?.text || c.concept || 'Otro';
    const isCancel = Boolean(c.is_cancellation) || (c.concept?.text || c.concept || '').toString().toLowerCase().includes('cancelaci');
    if (isCancel) cName = 'Cancelación';
    if (!conceptMap[cName]) {
      conceptMap[cName] = {
        concepto: cName,
        descripcion: conceptDescriptions[cName] || `Comisiones por concepto ${cName}`,
        cantidad: 0,
        volumenPct: 0,
        estatusImpacto: conceptImpact[cName] || 'Pendiente Pago / Aprobado'
      };
    }
    conceptMap[cName].cantidad += 1;
  });

  // Expected fixed order: Escritura, Contrato, Bono, Cancelación
  const preferredConceptOrder = ['Escritura', 'Contrato', 'Bono', 'Cancelación'];
  const distribucionConcepto = [];

  preferredConceptOrder.forEach(key => {
    if (conceptMap[key]) {
      const row = conceptMap[key];
      row.volumenPct = totalComisiones > 0 ? ((row.cantidad / totalComisiones) * 100).toFixed(1) : '0.0';
      distribucionConcepto.push(row);
      delete conceptMap[key];
    }
  });

  // Any other concept
  Object.values(conceptMap).forEach(row => {
    row.volumenPct = totalComisiones > 0 ? ((row.cantidad / totalComisiones) * 100).toFixed(1) : '0.0';
    distribucionConcepto.push(row);
  });

  // --- 3. IMPORTE COMISIONADO POR EMPRESA ---
  const companyMap = {};
  comisiones.forEach(c => {
    const compName = c.company?.text || 'Sin Empresa';
    if (!companyMap[compName]) {
      companyMap[compName] = {
        empresa: compName,
        operaciones: 0,
        operacionesPct: '0.0',
        importe: 0,
        importeFormateado: '$0.00',
        importePct: '0.0'
      };
    }
    companyMap[compName].operaciones += 1;
    companyMap[compName].importe += getEffectiveCommission(c);
  });

  const empresas = Object.values(companyMap).map(e => {
    e.operacionesPct = totalComisiones > 0 ? ((e.operaciones / totalComisiones) * 100).toFixed(1) : '0.0';
    e.importePct = totalComisionado > 0 ? ((e.importe / totalComisionado) * 100).toFixed(1) : '0.0';
    e.importeFormateado = formatCurrency(e.importe);
    return e;
  }).sort((a, b) => b.importe - a.importe);

  // --- 4. IMPORTE COMISIONADO POR DESARROLLO ---
  const devMap = {};
  comisiones.forEach(c => {
    const dName = c.development?.text || 'Sin Desarrollo';
    const compName = c.company?.text || '';
    if (!devMap[dName]) {
      devMap[dName] = {
        desarrollo: dName,
        empresa: compName,
        operaciones: 0,
        importe: 0,
        importeFormateado: '$0.00',
        importePct: '0.0'
      };
    }
    devMap[dName].operaciones += 1;
    devMap[dName].importe += getEffectiveCommission(c);
  });

  const desarrollos = Object.values(devMap).map(d => {
    d.importePct = totalComisionado > 0 ? ((d.importe / totalComisionado) * 100).toFixed(1) : '0.0';
    d.importeFormateado = formatCurrency(d.importe);
    return d;
  }).sort((a, b) => b.importe - a.importe);

  // --- 5. ACTIVIDAD E IMPORTE POR GERENTE COORDINADOR ---
  const participants = await db.collection('comisiones-participantes').find({
    comision_id: { $in: comisiones.map(c => c._id) }
  }).toArray();

  const users = await db.collection('usuarios').find().toArray();
  const userMap = {};
  users.forEach(u => userMap[u._id.toString()] = u);

  const getEffectiveParticipantAmount = (p) => {
    const cid = p.comision_id?.toString();
    if (cid && Object.prototype.hasOwnProperty.call(cancelPeriodMap, cid)) {
      const uid = p.user?.toString();
      return cancelPeriodMap[cid].participantPeriodAmounts[uid] ?? 0;
    }
    return Number(p.commission_amount) || 0;
  };

  const gerenteStats = {};
  participants.forEach(p => {
    if (p.role_in_comision === 'gerente') {
      const u = userMap[p.user?.toString()];
      const gName = u?.name || 'Desconocido';
      const commAmount = getEffectiveParticipantAmount(p);
      if (!gerenteStats[gName]) {
        gerenteStats[gName] = {
          gerente: gName,
          opsSet: new Set(),
          propia: 0,
          equipo: 0
        };
      }
      gerenteStats[gName].opsSet.add(p.comision_id.toString());
      gerenteStats[gName].propia += commAmount;
    }
  });

  // Calculate team total for each gerente
  for (const gName in gerenteStats) {
    const g = gerenteStats[gName];
    const comIds = [...g.opsSet];
    const teamParts = participants.filter(p => comIds.includes(p.comision_id?.toString()));
    g.equipo = teamParts.reduce((sum, p) => sum + getEffectiveParticipantAmount(p), 0);
  }

  const gerentes = Object.values(gerenteStats).map(g => ({
    gerente: g.gerente,
    operaciones: `${g.opsSet.size} operaciones`,
    propia: g.propia,
    propiaFormateada: formatCurrency(g.propia),
    equipoFormateado: formatCurrency(g.equipo)
  })).sort((a, b) => b.propia - a.propia);

  const totalGerenciaPropia = gerentes.reduce((sum, g) => sum + g.propia, 0);

  // --- 6. ANEXO: PADRÓN DETALLADO DE COMISIONES EN CORTE ---
  const allStatuses = await db.collection('estatus').find({}).toArray();
  const statusMap = Object.fromEntries(allStatuses.map(s => [s._id.toString(), s.name]));

  // Sorted alphabetically by Desarrollo then Ubicación
  const padron = [...comisiones].sort((a, b) => {
    const devA = (a.development?.text || '').toUpperCase();
    const devB = (b.development?.text || '').toUpperCase();
    if (devA !== devB) return devA.localeCompare(devB);
    const locA = (a.location?.text || '').toUpperCase();
    const locB = (b.location?.text || '').toUpperCase();
    return locA.localeCompare(locB);
  }).map((c, idx) => {
    let cancellationDetail = null;
    const isCancel = Boolean(c.is_cancellation) || (c.concept?.text || c.concept || '').toString().toLowerCase().includes('cancelaci');
    const effComm = getEffectiveCommission(c);
    if (isCancel && c.penalty_target !== 'cliente') {
      const cp = cancelPeriodMap[c._id.toString()] || {
        periodDeducted: 0,
        installmentNumbers: [],
        totalPenalty: Math.abs(Number(c.total_commission) || 0),
        remainingBalance: Math.abs(Number(c.total_commission) || 0),
        accumulatedDeducted: 0,
      };
      cancellationDetail = {
        periodAmount: cp.periodDeducted,
        periodFormateada: formatCurrency(cp.periodDeducted),
        installmentNumbers: cp.installmentNumbers,
        totalPenalty: cp.totalPenalty,
        totalPenaltyFormateada: formatCurrency(cp.totalPenalty),
        deductedAmount: cp.accumulatedDeducted,
        deductedFormateada: formatCurrency(cp.accumulatedDeducted),
        remainingBalance: cp.remainingBalance,
        remainingFormateada: formatCurrency(cp.remainingBalance),
        allPaid: cp.remainingBalance <= 0.005,
        isPartial: cp.accumulatedDeducted > 0 && cp.remainingBalance > 0.005
      };
    }

    return {
      index: idx + 1,
      ubicacion: c.location?.text || c.location || 'N/A',
      desarrollo: c.development?.text || c.development || 'N/A',
      concepto: isCancel ? 'Cancelación' : (c.concept?.text || c.concept || 'N/A'),
      statusName: statusMap[c.status?.toString()] || 'N/A',
      cliente: (c.client_name || '').toUpperCase().trim(),
      precioVenta: formatCurrency(c.sale_price),
      comisionTotal: formatCurrency(effComm),
      isNegative: effComm < 0,
      cancellationDetail
    };
  });

  // Headers metadata
  const { periodoTexto, diasTexto } = formatCutPeriod(startDateStr, endDateStr);
  const now = new Date();
  const nowMexico = new Date(now.toLocaleString('en-US', { timeZone: 'America/Mexico_City' }));
  const fechaEmision = formatSpanishDate(nowMexico);
  const horaEmision = `${String(nowMexico.getHours()).padStart(2, '0')}:${String(nowMexico.getMinutes()).padStart(2, '0')} hrs`;

  return {
    meta: {
      periodoTexto,
      diasTexto,
      fechaEmision,
      horaEmision,
      destinatarioPrincipal: 'Dirección General / Comercial',
      destinatarioSub: destinatarioSubText,
      subtitulo: subtituloReporte,
      tipoFiltro,
      startDateStr,
      endDateStr
    },
    resumenMacro: {
      totalComisiones,
      ubicacionesUnicas,
      valorTotalVentas: formatCurrency(valorTotalVentas),
      totalComisionado: formatCurrency(totalComisionado)
    },
    distribucionConcepto,
    empresas,
    desarrollos,
    gerentes,
    totales: {
      totalOperaciones: totalComisiones,
      totalComisionadoFormateado: formatCurrency(totalComisionado),
      totalDesarrollosActivos: desarrollos.length,
      totalGerentes: gerentes.length,
      totalGerenciaPropiaFormateada: formatCurrency(totalGerenciaPropia)
    },
    padron
  };
}

module.exports = {
  getReporteCorteData,
  formatCurrency,
  formatSpanishDate,
  formatCutPeriod
};

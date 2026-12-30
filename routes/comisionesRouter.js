const express = require('express');
const { MongoClient, ObjectId, Decimal128 } = require('mongodb');
const router = express.Router();
const {
  setAuthCookie,
  clearAuthCookie,
  authenticate,
  authorize,
  isDeveloper
} = require('../JWT/authCookies');
const { isQueretaroDevelopment, getDirectorIdsForDevelopment } = require('../services/directoresPlaza');
const { recordDevAudit } = require('../services/devAuditService');
const { getSystemConfig } = require('../services/systemConfigService');


const DB_NAME = 'roles_usuarios';

const toDecimal = (value) => Decimal128.fromString(value.toString());

// ── Helpers de permisos ───────────────────────────────────────────────────────
// Aplica la jerarquía de privacidad de comisiones según el rol del usuario en sesión:
//   - Director / Administrador: Visibilidad completa (todos los participantes).
//   - Gerente: Oculta a los participantes con rol 'director'.
//   - Asesor: Oculta a los participantes con rol 'director' y 'gerente'.
// En todos los casos, recalcula total_commission sumando únicamente
// las comisiones de los participantes visibles para ese rol.
// Filtra los items de una parcialidad según la jerarquía de privacidad del rol
function filterInstallmentByRole(inst, roleName) {
  if (!inst) return null;
  const copy = { ...inst };
  delete copy.edit_history;
  if (['Director', 'Administrador', 'Desarrollador'].includes(roleName)) {
    return copy;
  }
  const items = Array.isArray(inst.items) ? inst.items : [];
  let visibleItems = items;
  if (roleName === 'Gerente') {
    visibleItems = items.filter(it => it.role_in_comision !== 'director');
  } else if (roleName === 'Asesor') {
    visibleItems = items.filter(
      it => it.role_in_comision !== 'director' && it.role_in_comision !== 'gerente'
    );
  }
  copy.items = visibleItems;
  copy.total_amount = parseFloat(
    visibleItems.reduce((sum, it) => sum + (Number(it.amount) || 0), 0).toFixed(2)
  );
  return copy;
}

function applyHierarchyPrivacy(comisiones, roleName) {
  if (['Director', 'Administrador', 'Desarrollador'].includes(roleName)) return;
  const arr = Array.isArray(comisiones) ? comisiones : [comisiones];
  arr.forEach(c => {
    if (c.participantes && Array.isArray(c.participantes)) {
      if (roleName === 'Asesor') {
        c.participantes = c.participantes.filter(
          p => p.role_in_comision !== 'director' && p.role_in_comision !== 'gerente'
        );
      } else if (roleName === 'Gerente') {
        c.participantes = c.participantes.filter(p => p.role_in_comision !== 'director');
      }
      c.total_commission = c.participantes.reduce(
        (sum, p) => sum + parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()),
        0
      );

      if (c.cancellation_summary) {
        let totalDebt = 0;
        let totalRemaining = 0;
        const visibleDebtsByUser = {};
        for (const p of c.participantes) {
          const uId = (p.usuario?._id || p.user)?.toString();
          const tot = p.debt_info?.total ?? Math.abs(parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()));
          const rem = p.debt_info?.remaining ?? (p.remaining_debt ?? tot);
          totalDebt += tot;
          totalRemaining += rem;
          if (uId && c.cancellation_summary.debts_by_user?.[uId]) {
            visibleDebtsByUser[uId] = c.cancellation_summary.debts_by_user[uId];
          }
        }
        const totalPaid = Math.max(0, parseFloat((totalDebt - totalRemaining).toFixed(2)));
        const percentPaid = totalDebt > 0 ? Math.round((totalPaid / totalDebt) * 100) : 0;
        c.cancellation_summary = {
          ...c.cancellation_summary,
          total_debt: totalDebt,
          total_remaining: totalRemaining,
          total_paid: totalPaid,
          percent_paid: percentPaid,
          all_paid: totalDebt > 0 && totalRemaining <= 0.005,
          is_partial: totalPaid > 0 && totalRemaining > 0.005,
          debts_by_user: visibleDebtsByUser,
        };
      }
    }
    if (Array.isArray(c.installments)) {
      c.installments = c.installments.map(inst => filterInstallmentByRole(inst, roleName));
    }
    if (c.open_installment) {
      c.open_installment = filterInstallmentByRole(c.open_installment, roleName);
    }
  });
}

// Alias de compatibilidad (no se usa en nuevas rutas; se mantiene por si queda referencia)
const hideDirectorData = applyHierarchyPrivacy;

// ── Helpers de notificaciones ─────────────────────────────────────────────────
// Envía un solo aviso por persona, aunque aparezca con más de un rol.
async function notify(db, userIds, message, now = new Date(), link = '/comisiones') {
  const cfg = await getSystemConfig(db);
  if (cfg.notifications?.silent_mode) return;
  const ids = [...new Map(
    (Array.isArray(userIds) ? userIds : [userIds])
      .filter(Boolean)
      .map(uid => [uid.toString(), uid])
  ).values()];
  if (!ids.length) return;
  await db.collection('notificaciones').insertMany(
    ids.map(uid => ({ user_id: uid, message, link, read: false, created_at: now }))
  );
}

const enlaceComision = (comisionId) => `/comisiones?comision=${comisionId}`;

const excluirUsuarios = (ids, excluidos) => {
  const fuera = new Set(excluidos.filter(Boolean).map(String));
  return ids.filter(uid => !fuera.has(uid.toString()));
};

// Dirección asignada a la plaza de la comisión.
const getPlazaDirectorIds = (db, mongoClient, comision) =>
  getDirectorIdsForDevelopment(
    db, comision.development?.id ?? comision.development?.value, null, mongoClient
  );

// Nombre de la comisión en los avisos: una ubicación puede tener varios conceptos.
const nombreComision = (c) => {
  const concepto = c.concept?.text ?? c.concept;
  return `${c.location?.text || 'Sin ubicación'}${concepto ? ` (${concepto})` : ''}`;
};

// ── Avisos de edición ─────────────────────────────────────────────────────────
// Compara la comisión antes y después de editarla y avisa a cada persona con el
// detalle que su rol puede ver: Dirección y Administración, todo; Gerente, todo
// menos Dirección; Asesor, solo su propia participación.
async function notificarEdicion(db, mongoClient, { antes, despues, partsAntes, partsDespues, reinicio, editor, now }) {
  const texto = v => String(v?.text ?? v ?? '').trim() || '—';
  const fecha = v => {
    const d = v ? new Date(v) : null;
    return d && !isNaN(d) ? d.toLocaleDateString('es-MX', { timeZone: 'UTC' }) : '—';
  };
  const monto = p => Math.abs(parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()));
  const parte = p => `${Number((Number(p.percentage || 0) * 100).toFixed(4))}% (${formatMXN(monto(p))})`;
  const penaliza = c => !c.is_cancellation ? '—' : (c.penalty_target === 'miembros' ? 'Miembros' : 'Cliente');

  // 1. Datos generales
  const generales = [
    ['Empresa', texto(antes.company), texto(despues.company)],
    ['Desarrollo', texto(antes.development), texto(despues.development)],
    ['Ubicación', texto(antes.location), texto(despues.location)],
    ['Concepto', texto(antes.concept), texto(despues.concept)],
    ['Tipo', texto(antes.commission_type), texto(despues.commission_type)],
    ['Cliente', texto(antes.client_name), texto(despues.client_name)],
    ['Precio de venta', formatMXN(antes.sale_price), formatMXN(despues.sale_price)],
    ['Fecha de operación', fecha(antes.operation_date), fecha(despues.operation_date)],
    ['Penalización a', penaliza(antes), penaliza(despues)],
  ].filter(([, a, b]) => a !== b).map(([campo, a, b]) => `${campo}: ${a} → ${b}`);

  // 2. Participantes
  const clave = p => `${p.user}|${p.role_in_comision}`;
  const mapaAntes = new Map(partsAntes.map(p => [clave(p), p]));
  const mapaDespues = new Map(partsDespues.map(p => [clave(p), p]));
  const idsAntes = new Set(partsAntes.map(p => p.user.toString()));
  const idsDespues = new Set(partsDespues.map(p => p.user.toString()));

  const todosIds = [...new Set([...idsAntes, ...idsDespues, antes.created_by?.toString()].filter(Boolean))];
  const usuarios = await db.collection('usuarios').aggregate([
    { $match: { _id: { $in: todosIds.map(uid => new ObjectId(uid)) } } },
    { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
    { $project: { name: 1, rol: { $first: '$r.name' } } },
  ]).toArray();
  const usuarioPorId = new Map(usuarios.map(u => [u._id.toString(), u]));
  const nombre = p => usuarioPorId.get(p.user.toString())?.name || 'Desconocido';

  const cambiosParts = [];
  for (const [k, p] of mapaDespues) {
    const previo = mapaAntes.get(k);
    if (!previo) {
      cambiosParts.push({ p, detalle: `${nombre(p)} se agregó como ${p.role_in_comision}: ${parte(p)}` });
    } else if (parte(previo) !== parte(p)) {
      cambiosParts.push({ p, detalle: `${nombre(p)}: ${parte(previo)} → ${parte(p)}` });
    }
  }
  for (const [k, p] of mapaAntes) {
    if (!mapaDespues.has(k)) cambiosParts.push({ p, detalle: `${nombre(p)} se retiró como ${p.role_in_comision}` });
  }

  if (!generales.length && !cambiosParts.length && !reinicio) return;

  const detallePara = (uid, rol) => [
    ...generales,
    ...cambiosParts.filter(({ p }) => {
      if (['Director', 'Administrador'].includes(rol)) return true;
      if (rol === 'Gerente') return p.role_in_comision !== 'director';
      return p.user.toString() === uid;
    }).map(c => c.detalle),
  ];

  // 3. Destinatarios: participantes, quien la registró y, si ya estaba aprobada y
  //    cambiaron montos o participantes, Dirección de plaza y Administración.
  const roles = new Map();
  for (const uid of [...idsDespues, antes.created_by?.toString()].filter(Boolean)) {
    roles.set(uid, usuarioPorId.get(uid)?.rol);
  }
  const estabaAprobada = antes.statusObj?.order === 5;
  if (estabaAprobada && cambiosParts.length) {
    const [dirIds, adminIds] = await Promise.all([
      getPlazaDirectorIds(db, mongoClient, despues),
      getUserIdsByRole(db, 'Administrador'),
    ]);
    dirIds.forEach(uid => roles.set(uid.toString(), 'Director'));
    adminIds.forEach(uid => roles.set(uid.toString(), 'Administrador'));
  }

  const editorId = editor.id.toString();
  const titulo = nombreComision(despues);
  const link = enlaceComision(antes._id);
  const avisoReinicio = reinicio ? ' Requiere nueva verificación.' : '';
  const envios = [];

  for (const [uid, rol] of roles) {
    if (uid === editorId) continue;
    if (idsDespues.has(uid) && !idsAntes.has(uid)) {
      const propias = partsDespues.filter(p => p.user.toString() === uid)
        .map(p => `${p.role_in_comision} ${parte(p)}`).join(', ');
      envios.push([uid, `${editor.name} te incluyó en la comisión de ${titulo}. Tu participación: ${propias}.${avisoReinicio}`, link]);
      continue;
    }
    // Se atiende abajo si salió de la comisión; quien la registró sigue enterado aquí.
    const detalle = detallePara(uid, rol);
    if (!detalle.length && !reinicio) continue;
    const veAprobacion = estabaAprobada && ['Director', 'Administrador'].includes(rol);
    envios.push([uid,
      `${veAprobacion ? '⚠️ ' : ''}${editor.name} editó la comisión${veAprobacion ? ' ya aprobada' : ''} de ${titulo}.` +
      `${detalle.length ? ` Cambios: ${detalle.join('; ')}.` : ''}${avisoReinicio}`,
      link]);
  }
  for (const uid of idsAntes) {
    if (idsDespues.has(uid) || roles.has(uid) || uid === editorId) continue;
    envios.push([uid, `${editor.name} te retiró de la comisión de ${titulo}.`, '/comisiones']);
  }

  await Promise.all(envios.map(([uid, msg, l]) => notify(db, [new ObjectId(uid)], msg, now, l)));
}

// ── Helpers de concurrencia ───────────────────────────────────────────────────
// La comisión cambió entre que se leyó y se intentó guardar.
class ComisionModificadaError extends Error {}

// Ejecuta fn dentro de una transacción. Un MongoDB standalone (entorno local) no
// soporta transacciones: ahí se ejecuta sin sesión.
async function runInTransaction(client, fn) {
  const hello = await client.db('admin').command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') return fn(undefined);

  const session = client.startSession();
  try {
    return await session.withTransaction(() => fn(session));
  } finally {
    await session.endSession();
  }
}

async function getUserIdsByRole(db, roleName) {
  const users = await db.collection('usuarios').aggregate([
    { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
    { $unwind: '$r' },
    { $match: { 'r.name': roleName, active: true } },
    { $project: { _id: 1, username: 1 } },
  ]).toArray();
  return users.map(u => u._id);
}

// ── Helpers de Cartera / Saldo y Cancelaciones ────────────────────────────────
const netBalanceHelper = async (db, userId, session = undefined) => {
  if (!userId || !ObjectId.isValid(userId)) return 0;
  const userOid = new ObjectId(userId);
  const resultado = await db.collection('walletTransactions').aggregate([
    { $match: { $or: [{ user_id: userOid }, { user_id: userId.toString() }] } },
    {
      $group: {
        _id: '$type',
        total: { $sum: { $toDouble: '$amount' } },
      },
    },
  ], { session }).toArray();

  const credits = resultado.find(r => r._id === 'credit')?.total ?? 0;
  const debits = resultado.find(r => r._id === 'debit')?.total ?? 0;
  return parseFloat((credits - debits).toFixed(2));
};

async function enrichCancellationDebts(db, comisiones, mongoClient = null, currentUser = null) {
  const list = (Array.isArray(comisiones) ? comisiones : [comisiones]).filter(Boolean);
  const cancelComisiones = list.filter(c =>
    c.is_cancellation === true ||
    (c.concept?.text || c.concept || '').toString().toLowerCase().includes('cancelaci')
  );

  if (!cancelComisiones.length) return;

  const comisionIds = cancelComisiones.flatMap(c => {
    const ids = [c._id];
    if (typeof c._id === 'string' && ObjectId.isValid(c._id)) ids.push(new ObjectId(c._id));
    if (c._id instanceof ObjectId) ids.push(c._id.toString());
    return ids;
  });

  const [allDebts, allInstallments] = await Promise.all([
    db.collection('debts').find({ comision_id: { $in: comisionIds } }).toArray(),
    db.collection('cancellation_installments')
      .find({ comision_id: { $in: comisionIds }, status: { $ne: 'reverted' } })
      .sort({ installment_number: 1 })
      .toArray(),
  ]);

  const debtsByComisionUser = {};
  for (const d of allDebts) {
    if (d && d.comision_id && d.user_id) {
      const key = `${d.comision_id.toString()}_${d.user_id.toString()}`;
      debtsByComisionUser[key] = d;
    }
  }

  const installmentsByComision = {};
  for (const inst of allInstallments) {
    const cid = inst.comision_id?.toString();
    if (!cid) continue;
    if (!installmentsByComision[cid]) installmentsByComision[cid] = [];
    installmentsByComision[cid].push({
      _id: inst._id,
      installment_number: inst.installment_number,
      status: inst.status,
      items: inst.items || [],
      total_amount: Number(inst.total_amount) || 0,
      approvals: inst.approvals || {
        director: { approved: false, user_id: null, user_name: null, approved_at: null },
        admin: { approved: false, user_id: null, user_name: null, approved_at: null },
      },
      approved_at: inst.approved_at || null,
      correction_comments: inst.correction_comments || null,
      created_by: inst.created_by || null,
      created_by_name: inst.created_by_name || null,
      created_at: inst.created_at || null,
      updated_at: inst.updated_at || null,
    });
  }

  const plazaCache = new Map();

  for (const c of cancelComisiones) {
    let totalDebt = 0;
    let totalRemaining = 0;
    const debtsByUser = {};

    if (Array.isArray(c.participantes)) {
      for (const p of c.participantes) {
        const uId = (p.usuario?._id || p.user)?.toString();
        const key = `${c._id.toString()}_${uId}`;
        const debt = debtsByComisionUser[key];
        const assignedAbs = Math.abs(parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()));

        if (debt) {
          const tot = parseFloat(debt.total_amount?.toString() || assignedAbs);
          const rem = Math.max(0, parseFloat(debt.remaining_balance?.toString() || 0));
          const paid = Math.max(0, parseFloat((tot - rem).toFixed(2)));
          p.debt_info = {
            debt_id: debt._id,
            total: tot,
            remaining: rem,
            paid: paid,
            is_paid: rem <= 0.005 || debt.status === 'paid'
          };
          p.remaining_debt = rem;
          debtsByUser[uId] = {
            ...debt,
            total_amount: tot,
            remaining_balance: rem,
          };
          totalDebt += tot;
          totalRemaining += rem;
        } else {
          p.debt_info = {
            debt_id: null,
            total: assignedAbs,
            remaining: assignedAbs,
            paid: 0,
            is_paid: false
          };
          p.remaining_debt = assignedAbs;
          totalDebt += assignedAbs;
          totalRemaining += assignedAbs;
        }
      }
    }

    const totalPaid = Math.max(0, parseFloat((totalDebt - totalRemaining).toFixed(2)));
    const percentPaid = totalDebt > 0 ? Math.round((totalPaid / totalDebt) * 100) : 0;
    const isAllPaid = totalDebt > 0 && totalRemaining <= 0.005;

    c.cancellation_summary = {
      total_debt: totalDebt,
      total_remaining: totalRemaining,
      total_paid: totalPaid,
      percent_paid: percentPaid,
      all_paid: isAllPaid,
      is_partial: totalPaid > 0 && totalRemaining > 0.005,
      debts_by_user: debtsByUser
    };

    const cInsts = installmentsByComision[c._id.toString()] || [];
    c.installments = cInsts;
    c.open_installment = cInsts.find(i => i.status === 'pending_approval' || i.status === 'correction') || null;

    if (currentUser && currentUser.roleName === 'Director' && mongoClient) {
      const devId = c.development?.id ?? c.development?.value ?? '';
      const cacheKey = String(devId);
      let dirIds;
      if (plazaCache.has(cacheKey)) {
        dirIds = plazaCache.get(cacheKey);
      } else {
        dirIds = await getDirectorIdsForDevelopment(db, devId, null, mongoClient);
        plazaCache.set(cacheKey, dirIds);
      }
      c.is_my_plaza = dirIds.some(oid => oid.toString() === currentUser.id.toString());
    }
  }
}


// ── Helpers para Parcialidades de Cancelación ─────────────────────────────────
function formatMXN(value) {
  const num = Number(value) || 0;
  return '$' + num.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function getIdMatches(id) {
  const matches = [id];
  if (typeof id === 'string' && ObjectId.isValid(id)) matches.push(new ObjectId(id));
  if (id instanceof ObjectId) matches.push(id.toString());
  return matches;
}

async function loadCancellationContext(db, mongoClient, comisionId) {
  const comision = await db
    .collection('comisiones-ubicaciones')
    .aggregate([
      { $match: { _id: comisionId } },
      { $lookup: { from: 'estatus', localField: 'status', foreignField: '_id', as: 'status' } },
      { $unwind: '$status' },
    ])
    .next();

  if (!comision) return null;

  const idMatches = getIdMatches(comisionId);

  const [rawParts, debts, installments, plazaDirectorIds] = await Promise.all([
    db.collection('comisiones-participantes').aggregate([
      { $match: { comision_id: { $in: idMatches } } },
      { $lookup: { from: 'usuarios', localField: 'user', foreignField: '_id', as: 'usuario' } },
      { $unwind: { path: '$usuario', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          user: 1,
          role_in_comision: 1,
          commission_amount: 1,
          adjusted_commission: 1,
          percentage: 1,
          status: 1,
          'usuario._id': 1,
          'usuario.name': 1,
          'usuario.username': 1,
        }
      },
    ]).toArray(),
    db.collection('debts').find({ comision_id: { $in: idMatches } }).toArray(),
    db.collection('cancellation_installments')
      .find({ comision_id: { $in: idMatches }, status: { $ne: 'reverted' } })
      .sort({ installment_number: 1 })
      .toArray(),
    getDirectorIdsForDevelopment(db, comision.development?.id ?? comision.development?.value, null, mongoClient),
  ]);

  const debtsByUser = {};
  for (const d of debts) {
    if (d.user_id) debtsByUser[d.user_id.toString()] = d;
  }

  const participants = [];
  for (const p of rawParts) {
    const uid = (p.usuario?._id || p.user)?.toString();
    const debt = debtsByUser[uid] || null;
    const assignedAbs = Math.abs(parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()));
    const initialPenalty = debt
      ? parseFloat(debt.total_amount?.toString() || assignedAbs)
      : assignedAbs;
    const remainingBalance = debt
      ? Math.max(0, parseFloat(debt.remaining_balance?.toString() || 0))
      : initialPenalty;
    const alreadyPaid = Math.max(0, parseFloat((initialPenalty - remainingBalance).toFixed(2)));
    const alreadyPaidPct = initialPenalty > 0
      ? parseFloat(((alreadyPaid / initialPenalty) * 100).toFixed(2))
      : 100;
    const isPaid = remainingBalance <= 0.005 || debt?.status === 'paid';
    const remainingPct = isPaid
      ? 0
      : Math.max(0, parseFloat((100 - alreadyPaidPct).toFixed(2)));
    const walletAvailable = Math.max(0, await netBalanceHelper(db, p.user));
    const maxAmountByWallet = parseFloat(Math.min(remainingBalance, walletAvailable).toFixed(2));
    const maxPctByWallet = initialPenalty > 0
      ? Math.min(remainingPct, Math.floor(((maxAmountByWallet / initialPenalty) * 100) * 100) / 100)
      : 0;

    participants.push({
      participant_id: p._id,
      user_id: uid,
      name: p.usuario?.name || 'Desconocido',
      username: p.usuario?.username || '',
      role_in_comision: p.role_in_comision,
      debt_id: debt?._id || null,
      initial_penalty: parseFloat(initialPenalty.toFixed(2)),
      remaining_balance: parseFloat(remainingBalance.toFixed(2)),
      already_paid: alreadyPaid,
      already_paid_pct: alreadyPaidPct,
      remaining_pct: remainingPct,
      wallet_available: parseFloat(walletAvailable.toFixed(2)),
      max_pct_by_wallet: maxPctByWallet,
      max_amount_by_wallet: maxAmountByWallet,
      is_paid: isPaid,
    });
  }

  const openInstallment = installments.find(
    i => i.status === 'pending_approval' || i.status === 'correction'
  ) || null;
  const allDebtsPaid = participants.length > 0 && participants.every(p => p.is_paid);

  return {
    comision,
    participants,
    debtsByUser,
    installments,
    openInstallment,
    plazaDirectorIds,
    allDebtsPaid,
  };
}

function computeInstallmentPermissions(ctx, user) {
  const role = user.roleName;
  const uid = user.id.toString();
  const isDevRole = isDeveloper(user);
  const isAdmin = role === 'Administrador';
  const isPlazaDirector = role === 'Director' && ctx.plazaDirectorIds.some(oid => oid.toString() === uid);
  const isCreatorGerente = role === 'Gerente' && ctx.comision.created_by?.toString() === uid;
  const isParticipantGerente = role === 'Gerente' && ctx.participants.some(
    p => p.role_in_comision === 'gerente' && p.user_id === uid
  );
  const creatorIsGerenteParticipant = ctx.participants.some(
    p => p.role_in_comision === 'gerente' && p.user_id === ctx.comision.created_by?.toString()
  );
  const isPendientePago = ctx.comision.status?.order === 5;
  const isNotClosed = ctx.comision.status?.order !== 6 && ctx.comision.status?.name !== 'Cancelada';
  const isDevMode = process.env.NODE_ENV === 'development' || process.env.ENABLE_DEV_MODE === 'true';

  const hasUnpaidVisibleForGerente = ctx.participants.some(
    p => p.role_in_comision !== 'director' && !p.is_paid
  );

  const canCreateByRole = isDevRole || isAdmin || isPlazaDirector ||
    isCreatorGerente || (!creatorIsGerenteParticipant && isParticipantGerente);

  const hasUnpaidForCreator = (isDevRole || isAdmin || isPlazaDirector)
    ? !ctx.allDebtsPaid
    : hasUnpaidVisibleForGerente;

  const openTotal = Number(ctx.openInstallment?.total_amount || 0);

  const can_create = (isNotClosed || isDevRole) && !ctx.openInstallment && hasUnpaidForCreator && canCreateByRole;
  const can_edit = (isNotClosed || isDevRole) && Boolean(ctx.openInstallment) && (
    isDevRole || isAdmin || isPlazaDirector || isCreatorGerente || isParticipantGerente
  );
  const can_edit_director = isDevRole || isAdmin || isPlazaDirector;
  const can_approve_director = isPendientePago &&
    ctx.openInstallment?.status === 'pending_approval' &&
    openTotal > 0 &&
    (isPlazaDirector || isDevRole) &&
    !ctx.openInstallment.approvals?.director?.approved;
  const can_approve_admin = isPendientePago &&
    ctx.openInstallment?.status === 'pending_approval' &&
    openTotal > 0 &&
    (isAdmin || isDevRole) &&
    !ctx.openInstallment.approvals?.admin?.approved;
  const can_correct = isPendientePago && (isDevRole || isAdmin || isPlazaDirector);
  const can_close = isPendientePago && (isDevRole || isAdmin) && ctx.allDebtsPaid && !ctx.openInstallment;
  const can_delete = (isNotClosed || isDevRole) && Boolean(ctx.openInstallment) && (
    isDevRole || isAdmin || isPlazaDirector || isCreatorGerente
  );
  const can_view = isDevRole || isAdmin || role === 'Director' || isCreatorGerente ||
    isParticipantGerente || ctx.participants.some(p => p.user_id === uid);

  return {
    can_create,
    can_edit,
    can_edit_director,
    can_approve_director,
    can_approve_admin,
    can_correct,
    can_close,
    can_delete,
    can_view,
    is_plaza_director: isPlazaDirector,
    is_developer: isDevRole,
    is_dev_mode: isDevMode,
  };
}

function validateAndBuildItems(ctx, rawItems, allowDirectorEdit, existingItemsMap = null, options = {}) {
  const allowZeroTotal = options.allowZeroTotal !== false;
  if (!Array.isArray(rawItems)) {
    return { error: 'Debes enviar el arreglo "items" con los porcentajes o montos por participante.' };
  }

  const inputMap = new Map();
  for (const row of rawItems) {
    if (row && row.user_id) {
      inputMap.set(row.user_id.toString(), row);
    }
  }

  const builtItems = [];
  let totalAmount = 0;

  for (const p of ctx.participants) {
    if (p.role_in_comision === 'director' && !allowDirectorEdit) {
      const existing = existingItemsMap?.get(p.user_id);
      const pct = existing ? parseFloat(existing.percentage || 0) : 0;
      const amt = existing ? parseFloat(existing.amount || 0) : 0;
      builtItems.push({
        user_id: new ObjectId(p.user_id),
        user_name: p.name,
        role_in_comision: p.role_in_comision,
        initial_penalty: p.initial_penalty,
        percentage: pct,
        amount: amt,
      });
      totalAmount += amt;
      continue;
    }

    const input = inputMap.get(p.user_id);
    const hasPct = input !== undefined && input.percentage !== undefined && input.percentage !== null && input.percentage !== '';
    const hasAmt = input !== undefined && input.amount !== undefined && input.amount !== null && input.amount !== '';

    let pct = 0;
    let amount = 0;

    if (hasPct && hasAmt) {
      const rawPct = parseFloat(input.percentage);
      const rawAmt = parseFloat(input.amount);
      if (!Number.isFinite(rawPct) || rawPct < 0 || rawPct > 100) {
        return { error: `El porcentaje para ${p.name} debe estar entre 0% y 100%.` };
      }
      if (!Number.isFinite(rawAmt) || rawAmt < 0) {
        return { error: `El monto para ${p.name} debe ser un número mayor o igual a 0.` };
      }
      const pctRounded = parseFloat(rawPct.toFixed(2));
      const amtFromPct = parseFloat(((p.initial_penalty * pctRounded) / 100).toFixed(2));
      const amtRounded = parseFloat(rawAmt.toFixed(2));
      const roundingTol = Math.max(0.5, p.initial_penalty * 0.0001);

      if (Math.abs(amtRounded - amtFromPct) <= roundingTol) {
        // Priorizar el monto exacto para evitar falsos excesos por redondeo de porcentaje (ej. 36.706% -> 36.71%)
        amount = amtRounded;
        if (amount > 0 && Math.abs(amount - p.remaining_balance) <= 0.05) {
          amount = p.remaining_balance;
        }
        pct = p.initial_penalty > 0
          ? parseFloat(((amount / p.initial_penalty) * 100).toFixed(2))
          : 0;
        if (pct > 100 && amount <= p.remaining_balance + 0.05) pct = 100;
      } else {
        pct = pctRounded;
        amount = amtFromPct;
        if (pct > 0 && (Math.abs(pct - p.remaining_pct) <= 0.05 || Math.abs(amount - p.remaining_balance) <= 0.05)) {
          amount = p.remaining_balance;
        }
      }
    } else if (hasPct) {
      const rawPct = parseFloat(input.percentage);
      if (!Number.isFinite(rawPct) || rawPct < 0 || rawPct > 100) {
        return { error: `El porcentaje para ${p.name} debe estar entre 0% y 100%.` };
      }
      pct = parseFloat(rawPct.toFixed(2));
      amount = parseFloat(((p.initial_penalty * pct) / 100).toFixed(2));
      if (pct > 0 && (Math.abs(pct - p.remaining_pct) <= 0.05 || Math.abs(amount - p.remaining_balance) <= 0.05)) {
        amount = p.remaining_balance;
      }
      if (amount > p.wallet_available && p.initial_penalty > 0) {
        const exactMaxPct = (p.wallet_available / p.initial_penalty) * 100;
        if (pct <= exactMaxPct + 0.01) {
          amount = p.wallet_available;
        }
      }
    } else if (hasAmt) {
      const rawAmt = parseFloat(input.amount);
      if (!Number.isFinite(rawAmt) || rawAmt < 0) {
        return { error: `El monto para ${p.name} debe ser un número mayor o igual a 0.` };
      }
      amount = parseFloat(rawAmt.toFixed(2));
      if (amount > 0 && Math.abs(amount - p.remaining_balance) <= 0.05) {
        amount = p.remaining_balance;
      }
      pct = p.initial_penalty > 0
        ? parseFloat(((amount / p.initial_penalty) * 100).toFixed(2))
        : 0;
      if (pct > 100 && amount <= p.remaining_balance + 0.05) {
        pct = 100;
      }
    }

    if (p.is_paid) {
      if (pct > 0 || amount > 0) {
        return { error: `${p.name} ya tiene su penalización liquidada al 100%.` };
      }
      builtItems.push({
        user_id: new ObjectId(p.user_id),
        user_name: p.name,
        role_in_comision: p.role_in_comision,
        initial_penalty: p.initial_penalty,
        percentage: 0,
        amount: 0,
      });
      continue;
    }

    if (pct > p.remaining_pct + 0.05) {
      return {
        error: `El porcentaje para ${p.name} (${pct}%) excede el porcentaje restante (${p.remaining_pct}%).`,
      };
    }

    if (amount > p.remaining_balance + 0.05) {
      return {
        error: `El monto calculado para ${p.name} (${formatMXN(amount)}) excede su saldo restante (${formatMXN(p.remaining_balance)}).`,
      };
    }

    if (amount > p.wallet_available + 0.01) {
      return {
        error: `El monto para ${p.name} (${formatMXN(amount)}) excede su saldo disponible en cartera (${formatMXN(p.wallet_available)}).`,
      };
    }

    builtItems.push({
      user_id: new ObjectId(p.user_id),
      user_name: p.name,
      role_in_comision: p.role_in_comision,
      initial_penalty: p.initial_penalty,
      percentage: pct,
      amount: parseFloat(amount.toFixed(2)),
    });
    totalAmount += amount;
  }

  totalAmount = parseFloat(totalAmount.toFixed(2));
  if (!allowZeroTotal && totalAmount <= 0) {
    return { error: 'Debes asignar un porcentaje o monto mayor a 0 a al menos un participante.' };
  }

  return { items: builtItems, totalAmount };
}

function getCancellationGerenteRecipientIds(ctx) {
  const ids = new Set();
  if (ctx.comision.created_by) ids.add(ctx.comision.created_by.toString());
  for (const p of ctx.participants) {
    if (p.role_in_comision === 'gerente' && p.user_id) {
      ids.add(p.user_id.toString());
    }
  }
  return [...ids].map(id => new ObjectId(id));
}

// GET /api/comisiones/mis-comisiones
router.get('/mis-comisiones', authenticate, async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const userId = new ObjectId(req.user.id); // ← viene del JWT decodificado
    const statusPagada = await db.collection('estatus').findOne({ order: 6 });

    // ── 1. IDs de comisiones donde el usuario es participante ────────────────
    const participaciones = await db
      .collection('comisiones-participantes')
      .find({ user: userId })
      .project({ comision_id: 1 })
      .toArray();

    const comisionIdsComoParticipante = participaciones.map(p => p.comision_id);

    const { from, to } = req.query;
    const matchStage = {
      $or: [
        { created_by: userId },
        { _id: { $in: comisionIdsComoParticipante } },
      ],
    };

    if (statusPagada) {
      matchStage.status = { $ne: statusPagada._id };
    }

    if (from && to) {
      matchStage.register_date = {
        $gte: new Date(from),
        $lte: new Date(to)
      };
    } else if (from) {
      matchStage.register_date = { $gte: new Date(from) };
    } else if (to) {
      matchStage.register_date = { $lte: new Date(to) };
    }

    // ── 2. Buscar comisiones donde es creador O participante ─────────────────
    const comisiones = await db
      .collection('comisiones-ubicaciones')
      .aggregate([
        {
          $match: matchStage,
        },

        // ── 2. Buscar creador de la comisión ───────────────────────────────
        {
          $lookup: {
            from: 'usuarios',
            localField: 'created_by',
            foreignField: '_id',
            as: 'creador_info',
          },
        },
        { $unwind: { path: '$creador_info', preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: 'roles',
            localField: 'creador_info.role',
            foreignField: '_id',
            as: 'creador_rol',
          },
        },
        { $unwind: { path: '$creador_rol', preserveNullAndEmptyArrays: true } },

        // ── Join estatus de la comisión ──────────────────────────────────────
        {
          $lookup: {
            from: 'estatus',
            localField: 'status',
            foreignField: '_id',
            as: 'status',
          },
        },
        { $unwind: { path: '$status', preserveNullAndEmptyArrays: true } },

        // ── Join participantes ───────────────────────────────────────────────
        {
          $lookup: {
            from: 'comisiones-participantes',
            localField: '_id',
            foreignField: 'comision_id',
            as: 'participantes',
          },
        },

        // ── Join usuarios de los participantes ───────────────────────────────
        {
          $lookup: {
            from: 'usuarios',
            localField: 'participantes.user',
            foreignField: '_id',
            as: 'usuarios_info',
          },
        },

        // ── Mapear participantes con su usuario ──────────────────────────────
        {
          $addFields: {
            participantes: {
              $map: {
                input: '$participantes',
                as: 'p',
                in: {
                  _id: '$$p._id',
                  role_in_comision: '$$p.role_in_comision',
                  percentage: '$$p.percentage',
                  commission_amount: '$$p.commission_amount',
                  adjusted_commission: '$$p.adjusted_commission',
                  verification: '$$p.verification',
                  correction_comments: '$$p.correction_comments',
                  usuario: {
                    $arrayElemAt: [
                      {
                        $filter: {
                          input: '$usuarios_info',
                          as: 'u',
                          cond: { $eq: ['$$u._id', '$$p.user'] },
                        },
                      },
                      0,
                    ],
                  },
                },
              },
            },
          },
        },

        // ── Proyección final ─────────────────────────────────────────────────
        {
          $project: {
            company: 1,
            development: 1,
            location: 1,
            concept: 1,
            commission_type: 1,
            sale_price: 1,
            total_commission: 1,
            client_name: 1,
            expediente_id: 1,
            operation_date: 1,
            register_date: 1,
            correction_comments: 1,
            created_at: 1,
            created_by: {
              _id: { $ifNull: ['$creador_info._id', '$created_by'] },
              name: { $ifNull: ['$creador_info.name', '—'] },
              roleName: { $ifNull: ['$creador_rol.name', '—'] },
            },
            is_cancellation: 1,
            penalty_target: 1,
            manager_suggestion: 1,
            'status.name': 1,
            'status.order': 1,
            'status.description': 1,
            participantes: {
              $map: {
                input: '$participantes',
                as: 'p',
                in: {
                  _id: '$$p._id',
                  role_in_comision: '$$p.role_in_comision',
                  percentage: '$$p.percentage',
                  commission_amount: '$$p.commission_amount',
                  adjusted_commission: '$$p.adjusted_commission',
                  verification: '$$p.verification',
                  correction_comments: '$$p.correction_comments',
                  usuario: {
                    _id: '$$p.usuario._id',
                    name: '$$p.usuario.name',
                    username: '$$p.usuario.username',
                    email: '$$p.usuario.email',
                    picture: '$$p.usuario.picture',
                  },
                },
              },
            },
          },
        },

        { $sort: { created_at: -1 } },
      ])
      .toArray();

    await enrichCancellationDebts(db, comisiones, client, req.user);
    hideDirectorData(comisiones, req.user.roleName);

    // Filtrar aquellas comisiones que ya estén marcadas como Pagada
    const activeComisiones = comisiones.filter(c => c.status?.order !== 6);

    return res.status(200).json({
      success: true,
      data: activeComisiones,
      message: `${activeComisiones.length} comisión(es) encontrada(s)`,
      error: null,
    });

  } catch (error) {
    console.error('[GET /api/comisiones/mis-comisiones]', error);
    return res.status(500).json({
      success: false,
      data: null,
      message: 'Error al obtener las comisiones',
      error: error.message,
    });
  }
});


// ── GET /api/comisiones/historial ─────────────────────────────────────────────
// Comisiones pagadas agrupadas por ubicación (contrato + escritura ambas pagadas)
router.get('/historial', authenticate, async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  const isLimitado = ['Asesor', 'Gerente'].includes(req.user.roleName);
  const userId = new ObjectId(req.user.id);

  try {
    const statusPagada = await db.collection('estatus').findOne({ order: 6 });
    if (!statusPagada) return res.json({ success: true, data: [] });

    let matchBase = { status: statusPagada._id };
    if (isLimitado) {
      const targetUserIds = [userId];
      if (req.user.roleName === 'Gerente') {
        const subAdvisors = await db.collection('usuarios')
          .find({ manager_ids: userId })
          .project({ _id: 1 })
          .toArray();
        targetUserIds.push(...subAdvisors.map(a => a._id));
      }

      const participaciones = await db
        .collection('comisiones-participantes')
        .find({ user: { $in: targetUserIds } }, { projection: { comision_id: 1 } })
        .toArray();
      matchBase._id = { $in: participaciones.map(p => p.comision_id) };
    }

    const comisiones = await db.collection('comisiones-ubicaciones').aggregate([
      { $match: matchBase },
      {
        $lookup: {
          from: 'comisiones-participantes',
          localField: '_id',
          foreignField: 'comision_id',
          as: 'participantes',
        },
      },
      {
        $lookup: {
          from: 'usuarios',
          localField: 'participantes.user',
          foreignField: '_id',
          as: 'usuarios_info',
        },
      },
      {
        $addFields: {
          participantes: {
            $map: {
              input: '$participantes',
              as: 'p',
              in: {
                role_in_comision: '$$p.role_in_comision',
                percentage: '$$p.percentage',
                commission_amount: '$$p.commission_amount',
                usuario: {
                  $arrayElemAt: [
                    { $filter: { input: '$usuarios_info', as: 'u', cond: { $eq: ['$$u._id', '$$p.user'] } } },
                    0,
                  ],
                },
              },
            },
          },
        },
      },
      {
        $project: {
          company: 1, development: 1, location: 1, concept: 1,
          sale_price: 1, total_commission: 1, operation_date: 1, client_name: 1,
          is_cancellation: 1, penalty_target: 1,
          'participantes.role_in_comision': 1,
          'participantes.percentage': 1,
          'participantes.commission_amount': 1,
          'participantes.usuario.name': 1,
        },
      },
      { $sort: { operation_date: -1 } },
    ]).toArray();

    hideDirectorData(comisiones, req.user.roleName);

    // Normalizar campo que puede ser string u objeto { id, text }
    const txt = v => {
      if (!v) return '';
      if (typeof v !== 'object') return String(v);
      const inner = v.text ?? v.nombre ?? v.name ?? v.value ?? '';
      return typeof inner === 'object' ? String(inner.text ?? inner.nombre ?? '') : String(inner);
    };

    // Agrupar por desarrollo + ubicación
    const groups = new Map();
    for (const c of comisiones) {
      const devText = txt(c.development);
      const locText = txt(c.location);
      const key = `${devText}||${locText}`;
      if (!groups.has(key)) {
        groups.set(key, {
          id: c._id.toString(),
          company: txt(c.company),
          development: devText,
          locationText: locText,
          client_name: c.client_name,
          contrato: [],
          escritura: [],
          bono: [],
          cancelacion: [],
        });
      }
      const g = groups.get(key);
      const fase = {
        _id: c._id.toString(),
        operation_date: c.operation_date,
        sale_price: c.sale_price,
        total_commission: c.total_commission,
        is_cancellation: Boolean(c.is_cancellation),
        penalty_target: c.penalty_target || null,
        participantes: c.participantes,
      };
      const concept = String(c.concept?.text ?? c.concept ?? '').toLowerCase();
      const isCancel = Boolean(c.is_cancellation) || concept.includes('cancelaci');
      if (isCancel) { g.cancelacion.push(fase); }
      else if (concept.includes('escritura')) { g.escritura.push(fase); }
      else if (concept.includes('bono')) { g.bono.push(fase); }
      else { g.contrato.push(fase); }
    }

    // Grupos con al menos una fase pagada; las ubicaciones que solo tienen
    // cancelaciones se muestran después de Contrato/Escritura/Bono.
    const isOnlyCancel = (g) =>
      g.contrato.length === 0 && g.escritura.length === 0 && g.bono.length === 0 && g.cancelacion.length > 0;
    const result = [...groups.values()]
      .filter(g => g.contrato.length > 0 || g.escritura.length > 0 || g.bono.length > 0 || g.cancelacion.length > 0)
      .sort((a, b) => Number(isOnlyCancel(a)) - Number(isOnlyCancel(b)));
    return res.json({ success: true, data: result });

  } catch (error) {
    console.error('[GET /api/comisiones/historial]', error);
    return res.status(500).json({ success: false, data: null, message: 'Error', error: error.message });
  }
});

// GET /api/comisiones/wallet-balances?user_ids=id1,id2,...
// Devuelve el saldo disponible en cartera por usuario respetando la jerarquía de privacidad
router.get('/wallet-balances', authenticate, authorize(['Administrador', 'Director', 'Gerente']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const raw = (req.query.user_ids || '').toString().trim();
    if (!raw) {
      return res.status(200).json({ success: true, data: {} });
    }

    const uniqueIds = [...new Set(
      raw.split(',')
        .map(s => s.trim())
        .filter(id => ObjectId.isValid(id))
    )];

    if (!uniqueIds.length) {
      return res.status(200).json({ success: true, data: {} });
    }

    let allowedIds = uniqueIds;
    if (req.user.roleName === 'Gerente') {
      const users = await db.collection('usuarios').aggregate([
        { $match: { _id: { $in: uniqueIds.map(id => new ObjectId(id)) } } },
        { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
        { $unwind: { path: '$r', preserveNullAndEmptyArrays: true } },
        { $project: { _id: 1, roleName: '$r.name' } },
      ]).toArray();
      const directorSet = new Set(
        users.filter(u => u.roleName === 'Director').map(u => u._id.toString())
      );
      allowedIds = uniqueIds.filter(id => !directorSet.has(id));
    }

    const result = {};
    for (const uid of allowedIds) {
      const bal = await netBalanceHelper(db, uid);
      result[uid] = Math.max(0, parseFloat(bal.toFixed(2)));
    }

    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    console.error('[GET /api/comisiones/wallet-balances]', error);
    return res.status(500).json({ success: false, message: 'Error al consultar saldos de cartera', error: error.message });
  }
});


// ── 1. PATCH /api/comisiones/:id/verificar ────────────────────────────────────
// El participante marca su verificación; si todos verificaron → sube estatus
// En modo DEV (process.env.NODE_ENV !== 'production'), Administrador puede verificar en nombre de cualquier participante o todos.
router.patch('/:id/verificar', authenticate, async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const comisionId = new ObjectId(req.params.id);
    const userId = new ObjectId(req.user.id);
    const now = new Date();
    const isDev = process.env.NODE_ENV === 'development' || process.env.ENABLE_DEV_MODE === 'true';
    const isAdmin = req.user.roleName === 'Administrador';
    const isDevRole = isDeveloper(req.user);
    const canForceVerify = isDevRole || (isDev && isAdmin);
    const silent = isDevRole && Boolean(req.body?.silent);

    // ── Datos de la comisión (location + status) ──────────────────────────────
    const comision = await db
      .collection('comisiones-ubicaciones')
      .aggregate([
        { $match: { _id: comisionId } },
        { $lookup: { from: 'estatus', localField: 'status', foreignField: '_id', as: 'statusObj' } },
        { $unwind: { path: '$statusObj', preserveNullAndEmptyArrays: true } }
      ]).next();

    if (!comision) {
      return res.status(404).json({
        success: false,
        data: null,
        message: 'Comisión no encontrada',
        error: null,
      });
    }

    if (comision.statusObj && comision.statusObj.order !== 1 && comision.statusObj.order !== 7) {
      return res.status(400).json({
        success: false,
        data: null,
        message: `Esta comisión ya ha sido verificada o procesada. Estatus actual: ${comision.statusObj.name}`,
        error: null,
      });
    }

    const locationText = comision.location?.text || 'Sin ubicación';

    // ── Modo Dev / Desarrollador: verificando todos los participantes ───────────
    if (canForceVerify && req.body && req.body.verify_all) {
      const allParticipants = await db
        .collection('comisiones-participantes')
        .find({ comision_id: comisionId })
        .toArray();

      if (!allParticipants.length) {
        return res.status(400).json({
          success: false,
          data: null,
          message: 'No hay participantes en esta comisión',
          error: null,
        });
      }

      await db.collection('comisiones-participantes').updateMany(
        { comision_id: comisionId },
        { $set: { verification: true, updated_at: now } }
      );

      const [statusVerificada, statusPendienteAprobacion] = await Promise.all([
        db.collection('estatus').findOne({ order: 2 }),
        db.collection('estatus').findOne({ order: 3 }),
      ]);

      await Promise.all([
        db.collection('comisiones-ubicaciones').updateOne(
          { _id: comisionId },
          { $set: { status: statusPendienteAprobacion._id, updated_at: now } }
        ),
        db.collection('comisiones-participantes').updateMany(
          { comision_id: comisionId },
          { $set: { status: statusPendienteAprobacion._id, updated_at: now } }
        ),
      ]);

      if (!silent) {
        const directorIds = await getPlazaDirectorIds(db, client, comision);
        const actorLabel = isDevRole ? req.user.name : 'Administrador (Modo Dev)';
        await notify(db, excluirUsuarios(allParticipants.map(p => p.user), directorIds),
          `Todos los participantes fueron verificados por ${actorLabel} para la comisión de ${locationText}. Ahora está en Pendiente de Aprobación.`,
          now, enlaceComision(comisionId));

        if (directorIds.length > 0) {
          await notify(db, directorIds,
            `La comisión de ${locationText} fue verificada (${actorLabel}) y está lista para aprobación.`,
            now, enlaceComision(comisionId));
        }
      }

      return res.status(200).json({
        success: true,
        data: { todos_verificaron: true, nuevo_status: statusPendienteAprobacion.name },
        message: 'Todos los participantes fueron verificados (Modo Dev). Comisión en Pendiente Aprobación',
        error: null,
      });
    }

    // ── Determinar participante a verificar ──────────────────────────────────
    let participante = null;
    if (req.body && (req.body.participante_id || req.body.user_id)) {
      if (req.body.participante_id) {
        participante = await db
          .collection('comisiones-participantes')
          .findOne({ _id: new ObjectId(req.body.participante_id), comision_id: comisionId });
      } else if (req.body.user_id) {
        participante = await db
          .collection('comisiones-participantes')
          .findOne({ comision_id: comisionId, user: new ObjectId(req.body.user_id) });
      }

      if (!participante) {
        return res.status(404).json({
          success: false,
          data: null,
          message: 'Participante no encontrado en esta comisión',
          error: null,
        });
      }

      // Validar permisos: si no es Desarrollador ni admin en modo dev, la participación debe pertenecerle
      if (!canForceVerify && !participante.user.equals(userId)) {
        return res.status(403).json({
          success: false,
          data: null,
          message: 'No tienes permiso para verificar la participación de otro usuario',
          error: null,
        });
      }
    } else {
      // Fallback: intentar buscar primero una participación no verificada
      participante = await db
        .collection('comisiones-participantes')
        .findOne({ comision_id: comisionId, user: userId, verification: false });

      if (!participante) {
        // Si todas están verificadas o no existe ninguna, buscar la primera
        participante = await db
          .collection('comisiones-participantes')
          .findOne({ comision_id: comisionId, user: userId });

        if (!participante) {
          return res.status(403).json({
            success: false,
            data: null,
            message: 'No eres participante de esta comisión',
            error: null,
          });
        }
      }
    }

    if (participante.verification) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'Este participante ya verificó esta comisión',
        error: null,
      });
    }

    // ── Marcar verificación del participante ──────────────────────────────────
    const verifUpdate = await db.collection('comisiones-participantes').updateOne(
      { _id: participante._id },
      { $set: { verification: true, updated_at: now } }
    );
    if (verifUpdate.matchedCount === 0) {
      return res.status(409).json({
        success: false,
        data: null,
        message: 'La comisión fue editada mientras verificabas. Recarga la página y vuelve a verificar.',
        error: null,
      });
    }

    // ── Revisar si todos los participantes ya verificaron ─────────────────────
    const pendientes = await db
      .collection('comisiones-participantes')
      .countDocuments({ comision_id: comisionId, verification: false });

    if (pendientes > 0) {
      // Notificar a los demás participantes que alguien ya verificó
      const otrosParticipantes = await db
        .collection('comisiones-participantes')
        .find({ comision_id: comisionId, user: { $ne: participante.user } })
        .project({ user: 1 })
        .toArray();

      if (!silent) {
        const verifierName = (canForceVerify && !participante.user.equals(userId))
          ? `${isDevRole ? req.user.name : 'Administrador'} (en nombre de participante)`
          : req.user.name;

        await notify(db, otrosParticipantes.map(p => p.user),
          `${verifierName} verificó su parte de la comisión de ${locationText}. Faltan ${pendientes} verificaciones.`,
          now, enlaceComision(comisionId));
      }

      return res.status(200).json({
        success: true,
        data: { todos_verificaron: false },
        message: 'Verificación registrada. Esperando a los demás participantes',
        error: null,
      });
    }

    // ── Todos verificaron → subir a Pendiente Aprobación ─────────────────────
    const [statusVerificada, statusPendienteAprobacion] = await Promise.all([
      db.collection('estatus').findOne({ order: 2 }),
      db.collection('estatus').findOne({ order: 3 }),
    ]);

    // Solo avanza si sigue en el estatus leído: una solicitud repetida no debe
    // regresar a Pendiente Aprobación una comisión que ya fue aprobada.
    const avance = await db.collection('comisiones-ubicaciones').updateOne(
      { _id: comisionId, status: comision.status },
      { $set: { status: statusPendienteAprobacion._id, updated_at: now } }
    );
    if (avance.matchedCount === 0) {
      return res.status(200).json({
        success: true,
        data: { todos_verificaron: true },
        message: 'Verificación registrada',
        error: null,
      });
    }
    await db.collection('comisiones-participantes').updateMany(
      { comision_id: comisionId },
      { $set: { status: statusPendienteAprobacion._id, updated_at: now } }
    );

    // ── Notificar a todos los participantes ───────────────────────────────────
    const todosParticipantes = await db
      .collection('comisiones-participantes')
      .find({ comision_id: comisionId })
      .project({ user: 1 })
      .toArray();

    // Dirección recibe solo el aviso de que ya puede aprobar.
    const directorIds = await getPlazaDirectorIds(db, client, comision);
    await notify(db, excluirUsuarios(todosParticipantes.map(p => p.user), directorIds),
      `Todos verificaron la comisión de ${locationText}. Ahora está en Pendiente de Aprobación.`,
      now, enlaceComision(comisionId));

    // ── Notificar a Director ───────────────────────────────────────────────
    if (directorIds.length > 0) {
      await notify(db, directorIds,
        `La comisión de ${locationText} fue verificada y está lista para aprobación.`,
        now, enlaceComision(comisionId));
    }

    return res.status(200).json({
      success: true,
      data: { todos_verificaron: true, nuevo_status: statusPendienteAprobacion.name },
      message: 'Todos verificaron. Comisión en Pendiente Aprobación',
      error: null,
    });

  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/verificar]', error);
    return res.status(500).json({
      success: false,
      data: null,
      message: 'Error al verificar la comisión',
      error: error.message,
    });
  }
});


// ── 2. PATCH /api/comisiones/:id/aprobar ─────────────────────────────────────
// La Director aprueba o manda a corrección
router.patch('/:id/aprobar', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const comisionId = new ObjectId(req.params.id);
    const { accion, correction_comments } = req.body; // accion: "aprobar" | "correccion"
    const now = new Date();

    if (!['aprobar', 'correccion'].includes(accion)) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'La acción debe ser "aprobar" o "correccion"',
        error: null,
      });
    }

    if (accion === 'correccion' && !correction_comments) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'Debes indicar los comentarios de corrección',
        error: null,
      });
    }

    // ── Verificar que la comisión está en Pendiente Aprobacion (order 3) ──────
    const comision = await db
      .collection('comisiones-ubicaciones')
      .aggregate([
        { $match: { _id: comisionId } },
        { $lookup: { from: 'estatus', localField: 'status', foreignField: '_id', as: 'status' } },
        { $unwind: '$status' },
      ])
      .next();

    if (!comision) {
      return res.status(404).json({
        success: false,
        data: null,
        message: 'Comisión no encontrada',
        error: null,
      });
    }

    if (!(comision.status.order === 3 || comision.status.order === 5)) {
      return res.status(400).json({
        success: false,
        data: null,
        message: `La comisión debe estar en "Pendiente Aprobación" o "Pendiente de Pago" para esta acción. Estado actual: ${comision.status.name}`,
        error: null,
      });
    }

    if (accion === 'aprobar' && comision.status.order !== 3) {
      return res.status(400).json({
        success: false,
        data: null,
        message: `La comisión ya fue aprobada o no está en "Pendiente Aprobación". Estado actual: ${comision.status.name}`,
        error: null,
      });
    }

    // Únicamente la Dirección (asignada a la plaza) puede aprobar para pasar a Pendiente Pago
    // (en modo dev el Administrador puede usar el botón de prueba Dev, igual que en comisiones normales)
    const isDevRole = isDeveloper(req.user);
    const silent = isDevRole && Boolean(req.body?.silent);
    if (accion === 'aprobar') {
      const isDev = process.env.NODE_ENV === 'development' || process.env.ENABLE_DEV_MODE === 'true';
      if (req.user.roleName === 'Director') {
        const plazaDirIds = await getDirectorIdsForDevelopment(
          db,
          comision.development?.id ?? comision.development?.value,
          null,
          client
        );
        if (plazaDirIds.length > 0 && !plazaDirIds.some(oid => oid.toString() === req.user.id.toString())) {
          return res.status(403).json({
            success: false,
            data: null,
            message: 'Solo la dirección asignada a esta plaza puede aprobar esta comisión.',
            error: null,
          });
        }
      } else if (!isDevRole && !(isDev && req.user.roleName === 'Administrador')) {
        return res.status(403).json({
          success: false,
          data: null,
          message: 'Únicamente la Dirección puede aprobar para pasar a Pendiente de Pago.',
          error: null,
        });
      }
    }

    // ── Obtener estatus destino ───────────────────────────────────────────────
    const targetOrder = accion === 'aprobar' ? 5 : 7; // Pendiente Pago | Correccion
    const statusDestino = await db.collection('estatus').findOne({ order: targetOrder });

    const comisionLocation = comision?.location?.text || 'Sin ubicación';
    const eraCorreccion = comision?.was_corrected || false;

    const updateFields = {
      status: statusDestino._id,
      correction_comments: accion === 'correccion' ? correction_comments : null,
      updated_at: now,
    };
    if (accion === 'correccion') updateFields.was_corrected = true;

    // Bloqueo optimista sobre status actual para evitar doble aprobación concurrente
    const ubiUpdate = await db.collection('comisiones-ubicaciones').updateOne(
      { _id: comisionId, status: comision.status._id },
      { $set: updateFields }
    );
    if (ubiUpdate.modifiedCount === 0) {
      return res.status(409).json({
        success: false,
        data: null,
        message: 'La comisión ya fue procesada por otra solicitud.',
        error: null,
      });
    }

    const partUpdateFields = {
      status: statusDestino._id,
      correction_comments: accion === 'correccion' ? correction_comments : null,
      updated_at: now,
    };
    if (accion === 'correccion') {
      partUpdateFields.verification = false;
    }

    await db.collection('comisiones-participantes').updateMany(
      { comision_id: comisionId },
      { $set: partUpdateFields }
    );

    // Si se mandó a corrección desde Pendiente Pago (order 5), limpiar créditos o deudas sin abonos
    // y reiniciar firmas en cualquier parcialidad abierta.
    if (accion === 'correccion' && comision.status.order === 5) {
      if (!comision.is_cancellation) {
        await db.collection('walletTransactions').deleteMany({
          comision_id: comisionId,
          type: 'credit',
          concept: 'commission',
          debt_id: null,
        });
      } else if (comision.penalty_target === 'miembros') {
        const idMatches = getIdMatches(comisionId);
        const existingDebts = await db.collection('debts')
          .find({ comision_id: { $in: idMatches } })
          .project({ _id: 1 })
          .toArray();
        const debtIds = existingDebts.map(d => d._id);
        const hasDebtPayments = debtIds.length > 0
          ? await db.collection('walletTransactions').countDocuments({ debt_id: { $in: debtIds } }) > 0
          : false;
        if (!hasDebtPayments) {
          if (debtIds.length > 0) {
            await db.collection('debts').deleteMany({ _id: { $in: debtIds } });
          }
          await db.collection('cancellation_installments').updateMany(
            { comision_id: { $in: idMatches }, status: 'pending_approval' },
            {
              $set: {
                'approvals.director': { approved: false, user_id: null, user_name: null, approved_at: null },
                'approvals.admin': { approved: false, user_id: null, user_name: null, approved_at: null },
                updated_at: now,
              },
            }
          );
        }
      }
    }

    // ── Notificar a los participantes ─────────────────────────────────────────
    const participantes = await db
      .collection('comisiones-participantes')
      .find({ comision_id: comisionId })
      .project({ user: 1, commission_amount: 1, adjusted_commission: 1 })
      .toArray();

    if (!silent) {
      const msgParticipantes = accion === 'aprobar'
        ? `Tu comisión de ${comisionLocation} fue aprobada y está en Pendiente de Pago.`
        : `Tu comisión de ${comisionLocation} fue enviada a corrección: ${correction_comments}`;

      await notify(db, participantes.map(p => p.user), msgParticipantes, now, enlaceComision(comisionId));

      // Quien registró la comisión debe corregirla, aunque no participe en ella
      if (accion === 'correccion' && comision.created_by) {
        const creador = excluirUsuarios([comision.created_by], participantes.map(p => p.user));
        await notify(db, creador,
          `La comisión de ${comisionLocation}, que registraste, fue enviada a corrección: ${correction_comments}`,
          now, enlaceComision(comisionId));
      }
    }

    // ── Insertar crédito o deuda en wallet al aprobar ────────────────────────
    let autoApprovedInst = null;
    if (accion === 'aprobar') {
      if (!comision.is_cancellation) {
        const existingCredits = await db.collection('walletTransactions')
          .find({ comision_id: comisionId, type: 'credit', concept: 'commission' })
          .project({ user_id: 1 })
          .toArray();
        const creditedUsers = new Set(existingCredits.map(t => t.user_id.toString()));

        const txs = participantes
          .filter(p => !creditedUsers.has(p.user.toString()))
          .map(p => {
            const monto = parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString());
            return {
              user_id: p.user,
              type: 'credit',
              amount: Decimal128.fromString(monto.toString()),
              concept: 'commission',
              description: `Comisión aprobada - ${comisionLocation}`,
              debt_id: null,
              comision_id: comisionId,
              reference_date: now,
              created_by: new ObjectId(req.user.id),
              created_at: now
            };
          })
          .filter(t => parseFloat(t.amount.toString()) > 0);

        if (txs.length > 0) {
          await db.collection('walletTransactions').insertMany(txs);
        }
      } else if (comision.is_cancellation && comision.penalty_target === 'miembros') {
        const existingDebts = await db.collection('debts')
          .find({ comision_id: comisionId })
          .project({ user_id: 1 })
          .toArray();
        const debtedUsers = new Set(existingDebts.map(d => d.user_id.toString()));

        const debtsToInsert = participantes
          .filter(p => !debtedUsers.has(p.user.toString()))
          .filter(p => parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()) < 0)
          .map(p => {
            const commVal = parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString());
            const absAmount = Math.abs(commVal);
            return {
              user_id: p.user,
              comision_id: comisionId,
              type: 'penalty',
              description: `Penalización por cancelación - ${comisionLocation}`,
              total_amount: Decimal128.fromString(absAmount.toString()),
              remaining_balance: Decimal128.fromString(absAmount.toString()),
              status: 'active',
              created_by: new ObjectId(req.user.id),
              created_at: now,
              updated_at: now,
            };
          }).filter(d => parseFloat(d.total_amount.toString()) > 0);

        if (debtsToInsert.length > 0) {
          await db.collection('debts').insertMany(debtsToInsert);
        }

        // Auto-estampar la firma de Dirección en la parcialidad abierta (> $0)
        // para evitar doble aprobación cuando Dirección ya aprobó la cancelación.
        const pendingInst = await db.collection('cancellation_installments').findOne({
          comision_id: { $in: getIdMatches(comisionId) },
          status: 'pending_approval',
          total_amount: { $gt: 0 },
          'approvals.director.approved': { $ne: true },
        });
        if (pendingInst) {
          const stampRes = await db.collection('cancellation_installments').updateOne(
            {
              _id: pendingInst._id,
              status: 'pending_approval',
              'approvals.director.approved': { $ne: true },
            },
            {
              $set: {
                'approvals.director': {
                  approved: true,
                  user_id: new ObjectId(req.user.id),
                  user_name: req.user.name,
                  approved_at: now,
                },
                updated_at: now,
              },
              $push: {
                edit_history: {
                  action: 'approved',
                  by_id: new ObjectId(req.user.id),
                  by_name: req.user.name,
                  at: now,
                  changes: [],
                  approvals_reset: false,
                  comments: 'Autorización de Dirección al aprobar la cancelación',
                },
              },
            }
          );
          if (stampRes.modifiedCount > 0) {
            autoApprovedInst = pendingInst;
          }
        }
      }
    }

    // ── Notificar a Administrador ─────────────────────────────────────────────
    if (accion === 'aprobar' && !silent) {
      const adminIds = await getUserIdsByRole(db, 'Administrador');
      const adminMsg = autoApprovedInst
        ? `La cancelación de ${comisionLocation} fue aprobada por ${req.user.name} con Parcialidad #${autoApprovedInst.installment_number} (${formatMXN(autoApprovedInst.total_amount)}). Falta tu autorización para aplicarla en cartera.`
        : `La comisión de ${comisionLocation} fue aprobada y está lista para pago.`;
      await notify(db, adminIds, adminMsg, now, enlaceComision(comisionId));
    }

    return res.status(200).json({
      success: true,
      data: { nuevo_status: statusDestino.name },
      message: accion === 'aprobar'
        ? 'Comisión aprobada. Ahora está en Pendiente de Pago'
        : 'Comisión enviada a corrección',
      error: null,
    });

  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/aprobar]', error);
    return res.status(500).json({
      success: false,
      data: null,
      message: 'Error al procesar la aprobación',
      error: error.message,
    });
  }
});

// ── 3.0 GET /api/comisiones/:id/cancellation-payment-info ─────────────────
// Retorna la información de deudas y saldos en cartera de participantes para el modal de cobro
router.get('/:id/cancellation-payment-info', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const rawId = req.params.id;
    console.log('[GET /api/comisiones/:id/cancellation-payment-info] ID:', rawId, 'User:', req.user?.username);
    const idQuery = ObjectId.isValid(rawId) ? { $in: [new ObjectId(rawId), rawId] } : rawId;
    const comision = await db.collection('comisiones-ubicaciones').findOne({ _id: idQuery });
    if (!comision) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada' });
    }

    const participantes = await db.collection('comisiones-participantes').find({ comision_id: idQuery }).toArray();
    const debts = await db.collection('debts').find({ comision_id: idQuery }).toArray();
    const debtsByUser = Object.fromEntries(
      debts.filter(d => d && d.user_id).map(d => [d.user_id.toString(), d])
    );

    const userIds = participantes.map(p => p.user).filter(u => u && ObjectId.isValid(u)).map(u => new ObjectId(u));
    const users = userIds.length > 0 ? await db.collection('usuarios').find({ _id: { $in: userIds } }).toArray() : [];
    const usersMap = Object.fromEntries(users.map(u => [u._id.toString(), u]));

    const participantsData = [];
    for (const p of participantes) {
      const uId = (p.user || p.usuario?._id || '')?.toString();
      const userDoc = usersMap[uId] || {};
      const debtDoc = debtsByUser[uId];
      const assignedAbs = Math.abs(parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()));

      const totalDebt = debtDoc ? parseFloat(debtDoc.total_amount?.toString() || assignedAbs) : assignedAbs;
      const remainingDebt = debtDoc ? Math.max(0, parseFloat(debtDoc.remaining_balance?.toString() || 0)) : assignedAbs;
      const paidDebt = Math.max(0, parseFloat((totalDebt - remainingDebt).toFixed(2)));

      let balance = 0;
      if (uId) {
        try {
          balance = await netBalanceHelper(db, uId);
        } catch (e) {
          balance = 0;
        }
      }
      const availableWallet = Math.max(0, balance);
      const suggestedDeduction = Math.min(availableWallet, remainingDebt);

      participantsData.push({
        user_id: uId,
        name: userDoc.name || userDoc.username || 'Sin nombre',
        username: userDoc.username || '—',
        role_in_comision: p.role_in_comision,
        total_debt: totalDebt,
        remaining_debt: remainingDebt,
        paid_debt: paidDebt,
        wallet_available: availableWallet,
        suggested_deduction: suggestedDeduction,
        is_paid: remainingDebt <= 0 || (debtDoc && debtDoc.status === 'paid'),
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        comision: {
          _id: comision._id,
          location: comision.location?.text || comision.location || '—',
          development: comision.development?.text || comision.development || '—',
          client_name: comision.client_name || '—',
          sale_price: comision.sale_price,
          total_commission: comision.total_commission,
        },
        participants: participantsData,
      }
    });
  } catch (error) {
    console.error('[GET /api/comisiones/:id/cancellation-payment-info]', error);
    return res.status(500).json({ success: false, message: 'Error al obtener información de cobro', error: error.message });
  }
});


// ── 3. PATCH /api/comisiones/:id/pagar ───────────────────────────────────────
router.patch('/:id/pagar', authenticate, authorize(['Administrador']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const comisionId = new ObjectId(req.params.id);
    const now = new Date();

    // ── Verificar que la comisión está en Pendiente Pago (order 5) ────────────
    const comision = await db
      .collection('comisiones-ubicaciones')
      .aggregate([
        { $match: { _id: comisionId } },
        { $lookup: { from: 'estatus', localField: 'status', foreignField: '_id', as: 'status' } },
        { $unwind: '$status' },
      ])
      .next();

    if (!comision) {
      return res.status(404).json({
        success: false,
        data: null,
        message: 'Comisión no encontrada',
        error: null,
      });
    }

    if (comision.status.order !== 5) {
      return res.status(400).json({
        success: false,
        data: null,
        message: `La comisión debe estar en "Pendiente Pago" para marcarla como pagada. Estado actual: ${comision.status.name}`,
        error: null,
      });
    }

    const statusPagada = await db.collection('estatus').findOne({ order: 6 });
    const locationPago = comision?.location?.text || 'Sin ubicación';

    // ── CASO A: Comisión Normal o Cancelación con Penalización al Cliente ───
    if (!comision.is_cancellation || comision.penalty_target === 'cliente') {
      const ubiPayUpdate = await db.collection('comisiones-ubicaciones').updateOne(
        { _id: comisionId, status: comision.status._id },
        { $set: { status: statusPagada._id, updated_at: now } }
      );
      if (ubiPayUpdate.modifiedCount === 0) {
        return res.status(409).json({
          success: false,
          data: null,
          message: 'La comisión ya fue marcada como pagada por otra solicitud.',
          error: null,
        });
      }

      await db.collection('comisiones-participantes').updateMany(
        { comision_id: comisionId },
        { $set: { status: statusPagada._id, updated_at: now } }
      );

      const participantes = await db
        .collection('comisiones-participantes')
        .find({ comision_id: comisionId })
        .project({ user: 1, commission_amount: 1, adjusted_commission: 1 })
        .toArray();

      const partIds = participantes.map(p => p.user);
      const silent = isDeveloper(req.user) && Boolean(req.body?.silent);
      if (!silent) {
        await notify(db, partIds,
          `¡Tu comisión de ${locationPago} ha sido pagada!`, now, enlaceComision(comisionId));

        const directorIds = await getPlazaDirectorIds(db, client, comision);
        await notify(db, excluirUsuarios(directorIds, partIds),
          `La comisión de ${locationPago} fue pagada.`, now, enlaceComision(comisionId));
      }

      // Solo comisiones normales generan débito en wallet; cancelaciones con penalización al cliente nunca acreditaron wallet
      if (!comision.is_cancellation) {
        const existingDebits = await db.collection('walletTransactions')
          .find({ comision_id: comisionId, type: 'debit', concept: 'payment', debt_id: null })
          .project({ user_id: 1 })
          .toArray();
        const debitedUsers = new Set(existingDebits.map(t => t.user_id.toString()));

        const availableByUser = new Map();
        const txs = [];

        for (const p of participantes) {
          const uKey = p.user.toString();
          if (debitedUsers.has(uKey)) continue;

          const monto = parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString());
          if (!(monto > 0)) continue;

          if (!availableByUser.has(uKey)) {
            const netBal = await netBalanceHelper(db, p.user);
            availableByUser.set(uKey, Math.max(0, netBal));
          }
          const available = availableByUser.get(uKey);
          const debitAmt = monto <= available ? monto : parseFloat(available.toFixed(2));
          if (!(debitAmt > 0)) continue;

          availableByUser.set(uKey, Math.max(0, available - debitAmt));
          txs.push({
            user_id: p.user,
            type: 'debit',
            amount: Decimal128.fromString(debitAmt.toString()),
            concept: 'payment', // Retiro de la comisión de la wallet (topado al saldo disponible real)
            description: `Retiro por comisión pagada - ${locationPago}`,
            debt_id: null,
            comision_id: comisionId,
            reference_date: now,
            created_by: new ObjectId(req.user.id),
            created_at: now
          });
        }

        if (txs.length > 0) {
          await db.collection('walletTransactions').insertMany(txs);
        }
      }

      return res.status(200).json({
        success: true,
        data: { nuevo_status: statusPagada.name, all_paid: true },
        message: 'Comisión marcada como pagada',
        error: null,
      });
    }

    // ── CASO B: Cancelación a miembros — reemplazado por flujo de Parcialidades ──
    return res.status(400).json({
      success: false,
      data: null,
      message: 'El cobro directo de cancelaciones fue reemplazado por el flujo de Parcialidades. Registra y aprueba parcialidades hasta cubrir el 100% y luego aprueba el cierre final.',
      error: null,
    });

  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/pagar]', error);
    return res.status(500).json({
      success: false,
      data: null,
      message: 'Error al procesar el pago de la comisión',
      error: error.message,
    });
  }
});


// ── 3.1 PATCH /api/comisiones/:id/revertir-pago ──────────────────────────────
// Permite retornar una comisión con estatus "Pagada" (order 6) de nuevo a "Pendiente Pago" (order 5)
router.patch('/:id/revertir-pago', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const comisionId = new ObjectId(req.params.id);
    const now = new Date();

    // ── 1. Verificar que la comisión está en "Pagada" (order 6) ─────────────
    const comision = await db
      .collection('comisiones-ubicaciones')
      .aggregate([
        { $match: { _id: comisionId } },
        { $lookup: { from: 'estatus', localField: 'status', foreignField: '_id', as: 'status' } },
        { $unwind: '$status' },
      ])
      .next();

    if (!comision) {
      return res.status(404).json({
        success: false,
        data: null,
        message: 'Comisión no encontrada',
        error: null,
      });
    }

    if (comision.status.order !== 6) {
      return res.status(400).json({
        success: false,
        data: null,
        message: `Solo se pueden retornar a Pendiente de Pago las comisiones que estén marcadas como "Pagada". Estado actual: ${comision.status.name}`,
        error: null,
      });
    }

    // ── 2. Obtener el estatus "Pendiente Pago" (order 5) ─────────────────────
    const statusPendientePago = await db.collection('estatus').findOne({ order: 5 });
    if (!statusPendientePago) {
      return res.status(500).json({
        success: false,
        data: null,
        message: 'No se encontró el estatus "Pendiente Pago" en la base de datos',
        error: null,
      });
    }

    // ── 3. Actualizar comisiones-ubicaciones y comisiones-participantes ──────
    await Promise.all([
      db.collection('comisiones-ubicaciones').updateOne(
        { _id: comisionId },
        { $set: { status: statusPendientePago._id, updated_at: now } }
      ),
      db.collection('comisiones-participantes').updateMany(
        { comision_id: comisionId },
        { $set: { status: statusPendientePago._id, updated_at: now } }
      ),
    ]);

    // ── 4. Revertir el débito por pago en walletTransactions ─────────────────
    await db.collection('walletTransactions').deleteMany({
      comision_id: comisionId,
      type: 'debit',
      concept: 'payment',
    });

    // ── Si era cancelación, restaurar las deudas asociadas a active con su monto total y revertir parcialidades ──
    if (comision.is_cancellation) {
      const debtsToRestore = await db.collection('debts').find({ comision_id: comisionId }).toArray();
      for (const d of debtsToRestore) {
        await db.collection('debts').updateOne(
          { _id: d._id },
          { $set: { remaining_balance: d.total_amount, status: 'active', updated_at: now } }
        );
      }
      await db.collection('cancellation_installments').updateMany(
        { comision_id: { $in: getIdMatches(comisionId) } },
        { $set: { status: 'reverted', applied_wallet_tx_ids: [], updated_at: now } }
      );
    }

    // ── 5. Notificar a participantes y Director ─────────────────────────────
    const participantes = await db
      .collection('comisiones-participantes')
      .find({ comision_id: comisionId })
      .project({ user: 1 })
      .toArray();

    const txt = v => {
      if (!v) return 'Sin ubicación';
      if (typeof v !== 'object') return String(v);
      return v.text ?? v.nombre ?? v.name ?? v.value ?? 'Sin ubicación';
    };
    const locationPago = txt(comision?.location);

    const silent = isDeveloper(req.user) && Boolean(req.body?.silent);
    if (!silent) {
      const directorIds = await getPlazaDirectorIds(db, client, comision);
      await notify(db, [...participantes.map(p => p.user), ...directorIds],
        `La comisión de ${locationPago} ha sido retornada a Pendiente por Pagar.`, now, enlaceComision(comisionId));
    }

    return res.status(200).json({
      success: true,
      data: { nuevo_status: statusPendientePago.name },
      message: 'Comisión retornada a Pendiente por Pagar exitosamente',
      error: null,
    });

  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/revertir-pago]', error);
    return res.status(500).json({
      success: false,
      data: null,
      message: 'Error al retornar la comisión a Pendiente por Pagar',
      error: error.message,
    });
  }
});


// ── PATCH /api/comisiones/:id/sugerencia-descomision ───────────────────────
// El Gerente registra o actualiza su sugerencia/propuesta de descuento para una cancelación
router.patch('/:id/sugerencia-descomision', authenticate, authorize(['Administrador', 'Director', 'Gerente']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const comisionId = new ObjectId(req.params.id);
    const { sugerencia_monto, sugerencia_tipo, comentario } = req.body;
    const now = new Date();

    const comision = await db.collection('comisiones-ubicaciones').findOne({ _id: comisionId });
    if (!comision) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada' });
    }

    if (!comision.is_cancellation) {
      return res.status(400).json({ success: false, message: 'Solo se pueden registrar sugerencias en comisiones de cancelación' });
    }

    const sugerenciaDoc = {
      monto: (sugerencia_monto !== undefined && sugerencia_monto !== null && sugerencia_monto !== '') ? Number(sugerencia_monto) : null,
      tipo: sugerencia_tipo || 'monto', // 'monto' | 'porcentaje'
      comentario: (comentario || '').trim(),
      updated_by: {
        _id: new ObjectId(req.user.id),
        name: req.user.name,
        roleName: req.user.roleName
      },
      updated_at: now
    };

    await db.collection('comisiones-ubicaciones').updateOne(
      { _id: comisionId },
      { $set: { manager_suggestion: sugerenciaDoc, updated_at: now } }
    );

    // Notificar a Administradores y Directores si la sugerencia fue cargada por un Gerente
    if (req.user.roleName === 'Gerente') {
      const locText = comision.location?.text || 'Sin ubicación';
      const [adminIds, directorIds] = await Promise.all([
        getUserIdsByRole(db, 'Administrador'),
        getPlazaDirectorIds(db, client, comision),
      ]);

      const notifMsg = `💬 El Gerente ${req.user.name} sugirió descomisión para ${locText}: ${sugerenciaDoc.monto ? (sugerenciaDoc.tipo === 'porcentaje' ? sugerenciaDoc.monto + '%' : '$' + Number(sugerenciaDoc.monto).toLocaleString('es-MX')) : ''} "${sugerenciaDoc.comentario}"`;
      await notify(db, [...adminIds, ...directorIds], notifMsg, now, enlaceComision(comisionId));
    }

    return res.status(200).json({
      success: true,
      data: sugerenciaDoc,
      message: 'Sugerencia de descomisión guardada correctamente'
    });

  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/sugerencia-descomision]', error);
    return res.status(500).json({
      success: false,
      message: 'Error al guardar sugerencia',
      error: error.message
    });
  }
});


// ── 3.2 Flujo de Parcialidades para Cancelaciones (Penalización a Miembros) ──

// GET /api/comisiones/:id/parcialidades
router.get('/:id/parcialidades', authenticate, async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de comisión inválido.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const ctx = await loadCancellationContext(db, client, comisionId);
    if (!ctx) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }
    if (!ctx.comision.is_cancellation || ctx.comision.penalty_target === 'cliente') {
      return res.status(400).json({
        success: false,
        message: 'Las parcialidades solo aplican a cancelaciones con penalización a miembros.'
      });
    }

    const permissions = computeInstallmentPermissions(ctx, req.user);
    if (!permissions.can_view) {
      return res.status(403).json({ success: false, message: 'No tienes permiso para ver esta cancelación.' });
    }

    const roleName = req.user.roleName;
    let visibleParticipants = ctx.participants;
    if (roleName === 'Gerente') {
      visibleParticipants = ctx.participants.filter(p => p.role_in_comision !== 'director');
    } else if (roleName === 'Asesor') {
      visibleParticipants = ctx.participants.filter(
        p => p.role_in_comision !== 'director' && p.role_in_comision !== 'gerente'
      );
    }

    const totalPenalty = parseFloat(visibleParticipants.reduce((s, p) => s + p.initial_penalty, 0).toFixed(2));
    const totalRemaining = parseFloat(visibleParticipants.reduce((s, p) => s + p.remaining_balance, 0).toFixed(2));
    const totalPaid = Math.max(0, parseFloat((totalPenalty - totalRemaining).toFixed(2)));
    const percentPaid = totalPenalty > 0 ? Math.round((totalPaid / totalPenalty) * 100) : 0;

    const visibleInstallments = ctx.installments.map(inst => filterInstallmentByRole(inst, roleName));
    const visibleOpen = ctx.openInstallment ? filterInstallmentByRole(ctx.openInstallment, roleName) : null;

    return res.status(200).json({
      success: true,
      data: {
        comision: {
          _id: ctx.comision._id,
          location: ctx.comision.location?.text || ctx.comision.location || 'Sin ubicación',
          development: ctx.comision.development?.text || ctx.comision.development || '',
          client_name: ctx.comision.client_name || '',
          status: ctx.comision.status,
          is_cancellation: ctx.comision.is_cancellation,
          penalty_target: ctx.comision.penalty_target,
          created_by: ctx.comision.created_by,
        },
        summary: {
          total_penalty: totalPenalty,
          total_paid: totalPaid,
          total_remaining: totalRemaining,
          percent_paid: percentPaid,
          all_paid_visible: totalPenalty > 0 && totalRemaining <= 0.005,
        },
        participants: visibleParticipants,
        installments: visibleInstallments,
        open_installment: visibleOpen,
        permissions,
      },
    });
  } catch (error) {
    console.error('[GET /api/comisiones/:id/parcialidades]', error);
    return res.status(500).json({ success: false, message: 'Error al consultar parcialidades', error: error.message });
  }
});

// POST /api/comisiones/:id/parcialidades
router.post('/:id/parcialidades', authenticate, authorize(['Administrador', 'Director', 'Gerente']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de comisión inválido.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const ctx = await loadCancellationContext(db, client, comisionId);
    if (!ctx) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }
    if (!ctx.comision.is_cancellation || ctx.comision.penalty_target === 'cliente') {
      return res.status(400).json({
        success: false,
        message: 'Las parcialidades solo aplican a cancelaciones con penalización a miembros.'
      });
    }
    if (ctx.comision.status?.order === 6 || ctx.comision.status?.name === 'Cancelada') {
      return res.status(400).json({
        success: false,
        message: `No se pueden registrar parcialidades en una cancelación con estatus "${ctx.comision.status?.name}".`
      });
    }
    if (ctx.openInstallment) {
      return res.status(400).json({
        success: false,
        message: `Ya existe una parcialidad abierta (#${ctx.openInstallment.installment_number}). Edítala antes de crear una nueva.`
      });
    }

    const permissions = computeInstallmentPermissions(ctx, req.user);
    if (!permissions.can_create) {
      return res.status(403).json({
        success: false,
        message: 'Solo el gerente creador (o Dirección/Administración) puede registrar la parcialidad inicial.'
      });
    }

    const validated = validateAndBuildItems(ctx, req.body.items, permissions.can_edit_director, null, { allowZeroTotal: true });
    if (validated.error) {
      return res.status(400).json({ success: false, message: validated.error });
    }

    const lastInst = await db.collection('cancellation_installments')
      .find({ comision_id: { $in: getIdMatches(comisionId) } })
      .sort({ installment_number: -1 })
      .limit(1)
      .next();
    const nextNumber = (lastInst?.installment_number || 0) + 1;

    const now = new Date();
    const doc = {
      comision_id: comisionId,
      installment_number: nextNumber,
      status: 'pending_approval',
      items: validated.items,
      total_amount: validated.totalAmount,
      approvals: {
        director: { approved: false, user_id: null, user_name: null, approved_at: null },
        admin: { approved: false, user_id: null, user_name: null, approved_at: null },
      },
      approved_at: null,
      applied_wallet_tx_ids: [],
      correction_comments: null,
      correction_by: null,
      correction_by_name: null,
      correction_at: null,
      edit_history: [
        {
          action: 'created',
          by_id: new ObjectId(req.user.id),
          by_name: req.user.name,
          at: now,
          changes: validated.items
            .filter(i => i.amount > 0)
            .map(i => ({
              user_id: i.user_id,
              user_name: i.user_name,
              role_in_comision: i.role_in_comision,
              old_percentage: 0,
              new_percentage: i.percentage,
              old_amount: 0,
              new_amount: i.amount,
            })),
          approvals_reset: false,
          comments: null,
        }
      ],
      created_by: new ObjectId(req.user.id),
      created_by_name: req.user.name,
      created_at: now,
      updated_at: now,
    };

    const insertRes = await db.collection('cancellation_installments').insertOne(doc);
    doc._id = insertRes.insertedId;

    const locText = ctx.comision.location?.text || 'Sin ubicación';
    const adminIds = await getUserIdsByRole(db, 'Administrador');
    const recipientsMap = new Map();
    for (const oid of [...ctx.plazaDirectorIds, ...adminIds]) {
      if (oid && oid.toString() !== req.user.id.toString()) {
        recipientsMap.set(oid.toString(), oid);
      }
    }
    if (ctx.comision.status?.order === 5 && validated.totalAmount > 0 && recipientsMap.size > 0) {
      await notify(
        db,
        [...recipientsMap.values()],
        `Nueva parcialidad #${nextNumber} registrada para la cancelación ${locText} por ${req.user.name} (${formatMXN(validated.totalAmount)}). Pendiente de autorización.`,
        now,
        enlaceComision(comisionId)
      );
    }

    return res.status(201).json({
      success: true,
      message: ctx.comision.status?.order === 5 && validated.totalAmount > 0
        ? `Parcialidad #${nextNumber} registrada y enviada a autorización.`
        : `Parcialidad #${nextNumber} guardada correctamente.`,
      data: filterInstallmentByRole(doc, req.user.roleName),
    });
  } catch (error) {
    console.error('[POST /api/comisiones/:id/parcialidades]', error);
    return res.status(500).json({ success: false, message: 'Error al registrar parcialidad', error: error.message });
  }
});

// PATCH /api/comisiones/:id/parcialidades/:instId
router.patch('/:id/parcialidades/:instId', authenticate, authorize(['Administrador', 'Director', 'Gerente']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'IDs inválidos.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);

    const ctx = await loadCancellationContext(db, client, comisionId);
    if (!ctx) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }
    if (ctx.comision.status?.order === 6 || ctx.comision.status?.name === 'Cancelada') {
      return res.status(400).json({ success: false, message: `No se pueden editar parcialidades en estatus "${ctx.comision.status?.name}".` });
    }

    const inst = await db.collection('cancellation_installments').findOne({
      _id: instId,
      comision_id: { $in: getIdMatches(comisionId) },
    });
    if (!inst) {
      return res.status(404).json({ success: false, message: 'Parcialidad no encontrada.' });
    }
    if (inst.status !== 'pending_approval' && inst.status !== 'correction') {
      return res.status(400).json({
        success: false,
        message: 'Esta parcialidad ya fue aprobada. Para modificarla primero debe mandarse a corregir.'
      });
    }

    const permissions = computeInstallmentPermissions(ctx, req.user);
    if (!permissions.can_edit) {
      return res.status(403).json({ success: false, message: 'No tienes permiso para editar esta parcialidad.' });
    }

    const existingItemsMap = new Map((inst.items || []).map(i => [i.user_id.toString(), i]));
    const validated = validateAndBuildItems(ctx, req.body.items, permissions.can_edit_director, existingItemsMap, { allowZeroTotal: true });
    if (validated.error) {
      return res.status(400).json({ success: false, message: validated.error });
    }

    const changes = [];
    for (const newIt of validated.items) {
      const oldIt = existingItemsMap.get(newIt.user_id.toString());
      const oldPct = oldIt ? parseFloat(oldIt.percentage || 0) : 0;
      const oldAmt = oldIt ? parseFloat(oldIt.amount || 0) : 0;
      if (Math.abs(oldPct - newIt.percentage) > 0.001 || Math.abs(oldAmt - newIt.amount) > 0.009) {
        changes.push({
          user_id: newIt.user_id,
          user_name: newIt.user_name,
          role_in_comision: newIt.role_in_comision,
          old_percentage: oldPct,
          new_percentage: newIt.percentage,
          old_amount: oldAmt,
          new_amount: newIt.amount,
        });
      }
    }

    const wasCorrection = inst.status === 'correction';
    if (changes.length === 0 && !wasCorrection) {
      return res.status(400).json({ success: false, message: 'No se detectaron cambios en los porcentajes.' });
    }

    const prevDirApproved = Boolean(inst.approvals?.director?.approved);
    const prevDirUserId = inst.approvals?.director?.user_id;
    const prevAdmApproved = Boolean(inst.approvals?.admin?.approved);
    const prevAdmUserId = inst.approvals?.admin?.user_id;
    const approvalsReset = prevDirApproved || prevAdmApproved;

    const now = new Date();
    const idMatches = getIdMatches(comisionId);
    const isBeforePendientePago = (ctx.comision.status?.order || 0) < 5;
    let verificationsReset = false;

    // Opción B: si se edita la parcialidad antes de Pendiente Pago y hubo cambios,
    // reiniciar verificaciones de todos los participantes y regresar a Pendiente Verificacion (order 1)
    if (changes.length > 0 && isBeforePendientePago) {
      const currentParts = await db.collection('comisiones-participantes')
        .find({ comision_id: { $in: idMatches } })
        .project({ verification: 1 })
        .toArray();
      const hadVerified = currentParts.some(p => p.verification === true);
      verificationsReset = hadVerified || (ctx.comision.status?.order || 0) > 1;

      const statusPendienteVerif = await db.collection('estatus').findOne({ order: 1 });
      if (statusPendienteVerif) {
        await Promise.all([
          db.collection('comisiones-ubicaciones').updateOne(
            { _id: comisionId },
            { $set: { status: statusPendienteVerif._id, updated_at: now } }
          ),
          db.collection('comisiones-participantes').updateMany(
            { comision_id: { $in: idMatches } },
            { $set: { verification: false, status: statusPendienteVerif._id, updated_at: now } }
          ),
        ]);
      }
    }

    const updatedApprovals = {
      director: { approved: false, user_id: null, user_name: null, approved_at: null },
      admin: { approved: false, user_id: null, user_name: null, approved_at: null },
    };

    await db.collection('cancellation_installments').updateOne(
      { _id: instId },
      {
        $set: {
          status: 'pending_approval',
          items: validated.items,
          total_amount: validated.totalAmount,
          approvals: updatedApprovals,
          correction_comments: null,
          updated_at: now,
        },
        $push: {
          edit_history: {
            action: 'edited',
            by_id: new ObjectId(req.user.id),
            by_name: req.user.name,
            at: now,
            changes,
            approvals_reset: approvalsReset,
            verifications_reset: verificationsReset,
            comments: null,
          }
        }
      }
    );

    const locText = ctx.comision.location?.text || 'Sin ubicación';
    const formatChangesList = (list) => list
      .map(ch => `${ch.user_name}: ${ch.old_percentage}% (${formatMXN(ch.old_amount)}) → ${ch.new_percentage}% (${formatMXN(ch.new_amount)})`)
      .join('; ');
    const fullDiffText = formatChangesList(changes);
    const gerenteDiffText = formatChangesList(changes.filter(ch => ch.role_in_comision !== 'director'));
    const editorIdStr = req.user.id.toString();

    if (changes.length > 0 && isBeforePendientePago) {
      // 1. Notificar a Dirección de plaza + Administradores (visibilidad completa)
      const adminIds = await getUserIdsByRole(db, 'Administrador');
      const dirAdminMap = new Map();
      for (const oid of [...ctx.plazaDirectorIds, ...adminIds]) {
        if (oid && oid.toString() !== editorIdStr) {
          dirAdminMap.set(oid.toString(), oid);
        }
      }
      if (dirAdminMap.size > 0) {
        await notify(
          db,
          [...dirAdminMap.values()],
          `⚠️ Cambio en parcialidad #${inst.installment_number} de ${locText} por ${req.user.name}.${verificationsReset ? ' Se reinició el estatus de verificación.' : ''} Cambios: ${fullDiffText}.`,
          now,
          enlaceComision(comisionId)
        );
      }

      // 2. Notificar a Gerentes (excluyendo cambios de la fila de Director)
      const gerenteIds = getCancellationGerenteRecipientIds(ctx)
        .filter(oid => oid.toString() !== editorIdStr && !dirAdminMap.has(oid.toString()));
      if (gerenteIds.length > 0) {
        await notify(
          db,
          gerenteIds,
          `⚠️ Cambio en parcialidad #${inst.installment_number} de ${locText} por ${req.user.name}.${verificationsReset ? ' Se reinició el estatus de verificación para revisión.' : ''}${gerenteDiffText ? ' Cambios: ' + gerenteDiffText + '.' : ''}`,
          now,
          enlaceComision(comisionId)
        );
      }

      // 3. Notificar a cada Asesor individualmente (sin montos de terceros)
      for (const p of ctx.participants) {
        if (p.role_in_comision !== 'asesor' || !p.user_id || p.user_id === editorIdStr) continue;
        const ownChange = changes.find(ch => ch.user_id.toString() === p.user_id);
        const ownText = ownChange
          ? ` Tu abono: ${ownChange.old_percentage}% (${formatMXN(ownChange.old_amount)}) → ${ownChange.new_percentage}% (${formatMXN(ownChange.new_amount)}).`
          : '';
        await notify(
          db,
          [new ObjectId(p.user_id)],
          `⚠️ Cambio en parcialidad #${inst.installment_number} de ${locText} por ${req.user.name}.${verificationsReset ? ' Se reinició tu verificación para que revises y verifiques nuevamente.' : ''}${ownText}`,
          now,
          enlaceComision(comisionId)
        );
      }
    } else if (approvalsReset) {
      const priorApprovers = new Map();
      if (prevDirApproved && prevDirUserId && prevDirUserId.toString() !== editorIdStr) {
        priorApprovers.set(prevDirUserId.toString(), prevDirUserId);
      }
      if (prevAdmApproved && prevAdmUserId && prevAdmUserId.toString() !== editorIdStr) {
        priorApprovers.set(prevAdmUserId.toString(), prevAdmUserId);
      }
      if (priorApprovers.size > 0) {
        await notify(
          db,
          [...priorApprovers.values()],
          `⚠️ Cambio en parcialidad #${inst.installment_number} de ${locText} por ${req.user.name}. Se reinició el estatus de validación. Cambios: ${fullDiffText}.`,
          now,
          enlaceComision(comisionId)
        );
      }
    } else if (wasCorrection) {
      const adminIds = await getUserIdsByRole(db, 'Administrador');
      const recipientsMap = new Map();
      for (const oid of [...ctx.plazaDirectorIds, ...adminIds]) {
        if (oid && oid.toString() !== editorIdStr) {
          recipientsMap.set(oid.toString(), oid);
        }
      }
      if (recipientsMap.size > 0) {
        await notify(
          db,
          [...recipientsMap.values()],
          `✅ Parcialidad #${inst.installment_number} de ${locText} corregida por ${req.user.name}. Pendiente de autorización.${fullDiffText ? ' Cambios: ' + fullDiffText : ''}`,
          now,
          enlaceComision(comisionId)
        );
      }
    } else if (changes.length > 0) {
      const adminIds = await getUserIdsByRole(db, 'Administrador');
      const recipientsMap = new Map();
      for (const oid of [...ctx.plazaDirectorIds, ...adminIds]) {
        if (oid && oid.toString() !== editorIdStr) {
          recipientsMap.set(oid.toString(), oid);
        }
      }
      if (recipientsMap.size > 0) {
        await notify(
          db,
          [...recipientsMap.values()],
          `✏️ Parcialidad #${inst.installment_number} de ${locText} editada por ${req.user.name}. Cambios: ${fullDiffText}.`,
          now,
          enlaceComision(comisionId)
        );
      }
    }

    const updatedDoc = await db.collection('cancellation_installments').findOne({ _id: instId });
    let respMessage = 'Parcialidad actualizada correctamente.';
    if (verificationsReset) {
      respMessage = 'Parcialidad actualizada. Se reinició el estatus de verificación y se notificó a los participantes.';
    } else if (approvalsReset) {
      respMessage = 'Parcialidad actualizada. Las autorizaciones previas se reiniciaron y se notificó a los aprobadores.';
    } else if (wasCorrection) {
      respMessage = 'Parcialidad corregida y reenviada a autorización.';
    } else if (changes.length > 0) {
      respMessage = 'Parcialidad actualizada y notificación enviada.';
    }

    return res.status(200).json({
      success: true,
      message: respMessage,
      data: filterInstallmentByRole(updatedDoc, req.user.roleName),
      approvals_reset: approvalsReset,
      verifications_reset: verificationsReset,
    });
  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/parcialidades/:instId]', error);
    return res.status(500).json({ success: false, message: 'Error al editar parcialidad', error: error.message });
  }
});

// PATCH /api/comisiones/:id/parcialidades/:instId/aprobar
router.patch('/:id/parcialidades/:instId/aprobar', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'IDs inválidos.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);

    const ctx = await loadCancellationContext(db, client, comisionId);
    if (!ctx) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }
    if (ctx.comision.status?.order !== 5) {
      return res.status(400).json({ success: false, message: 'La cancelación debe estar en "Pendiente Pago".' });
    }

    const inst = await db.collection('cancellation_installments').findOne({
      _id: instId,
      comision_id: { $in: getIdMatches(comisionId) },
    });
    if (!inst) {
      return res.status(404).json({ success: false, message: 'Parcialidad no encontrada.' });
    }
    if (inst.status === 'correction') {
      return res.status(400).json({ success: false, message: 'La parcialidad está en corrección; debe editarse antes de aprobar.' });
    }
    if (inst.status !== 'pending_approval') {
      return res.status(400).json({ success: false, message: 'La parcialidad ya fue aprobada.' });
    }
    if (!(Number(inst.total_amount) > 0)) {
      return res.status(400).json({
        success: false,
        message: 'Esta parcialidad tiene $0.00 asignado (0%). Edítala para asignar un porcentaje o monto mayor a $0 antes de autorizarla.'
      });
    }

    let approverSlot;
    const isDevRole = isDeveloper(req.user);
    const silent = isDevRole && Boolean(req.body?.silent);
    if (isDevRole) {
      if (req.body?.as_role === 'director' || req.body?.as_role === 'admin') {
        approverSlot = req.body.as_role;
      } else {
        approverSlot = !inst.approvals?.director?.approved ? 'director' : 'admin';
      }
    } else if (req.user.roleName === 'Director') {
      const isPlazaDir = ctx.plazaDirectorIds.some(oid => oid.toString() === req.user.id.toString());
      if (!isPlazaDir) {
        return res.status(403).json({
          success: false,
          message: 'Solo la dirección asignada a esta plaza puede aprobar esta parcialidad.'
        });
      }
      approverSlot = 'director';
    } else {
      // Administrador (en modo Dev puede aprobar como director si se indica as_role='director')
      const isDevMode = process.env.NODE_ENV === 'development' || process.env.ENABLE_DEV_MODE === 'true';
      if (isDevMode && req.body?.as_role === 'director') {
        approverSlot = 'director';
      } else {
        approverSlot = 'admin';
      }
    }

    if (inst.approvals?.[approverSlot]?.approved === true) {
      return res.status(400).json({
        success: false,
        message: `Esta parcialidad ya cuenta con la autorización de ${approverSlot === 'director' ? 'Dirección' : 'Administración'}.`
      });
    }

    const otherSlot = approverSlot === 'director' ? 'admin' : 'director';
    const bothApproved = Boolean(inst.approvals?.[otherSlot]?.approved);
    const now = new Date();
    const locText = ctx.comision.location?.text || 'Sin ubicación';

    if (!bothApproved) {
      const upd = await db.collection('cancellation_installments').updateOne(
        {
          _id: instId,
          status: 'pending_approval',
          [`approvals.${approverSlot}.approved`]: false,
          [`approvals.${otherSlot}.approved`]: false,
          updated_at: inst.updated_at,
        },
        {
          $set: {
            [`approvals.${approverSlot}`]: {
              approved: true,
              user_id: new ObjectId(req.user.id),
              user_name: req.user.name,
              approved_at: now,
            },
            updated_at: now,
          },
          $push: {
            edit_history: {
              action: 'approved',
              by_id: new ObjectId(req.user.id),
              by_name: req.user.name,
              at: now,
              changes: [],
              approvals_reset: false,
              comments: `Autorización de ${approverSlot === 'director' ? 'Dirección' : 'Administración'}`,
            }
          }
        }
      );

      if (upd.modifiedCount === 0) {
        return res.status(409).json({
          success: false,
          message: 'La parcialidad fue modificada por otra solicitud. Recarga e intenta de nuevo.'
        });
      }

      if (!silent) {
        const otherRecipients = otherSlot === 'admin'
          ? await getUserIdsByRole(db, 'Administrador')
          : ctx.plazaDirectorIds;
        await notify(
          db,
          otherRecipients.filter(oid => oid.toString() !== req.user.id.toString()),
          `La parcialidad #${inst.installment_number} de la cancelación ${locText} fue aprobada por ${req.user.name} (${approverSlot === 'director' ? 'Dirección' : 'Administración'}). Falta tu autorización.`,
          now,
          enlaceComision(comisionId)
        );
      }

      return res.status(200).json({
        success: true,
        message: `Autorización de ${approverSlot === 'director' ? 'Dirección' : 'Administración'} registrada. Falta la autorización de ${otherSlot === 'admin' ? 'Administración' : 'Dirección'}.`,
        data: { status: 'pending_approval', fully_approved: false },
      });
    }

    // ── Segunda aprobación: revalidar saldos y billeteras antes de escribir ──
    const partMap = new Map(ctx.participants.map(p => [p.user_id, p]));
    const itemsToApply = [];

    for (const item of (inst.items || [])) {
      const amt = parseFloat(item.amount || 0);
      if (!(amt > 0)) continue;
      const pInfo = partMap.get(item.user_id.toString());
      if (!pInfo) {
        return res.status(400).json({
          success: false,
          message: `El participante ${item.user_name} ya no forma parte de la comisión.`
        });
      }
      if (amt > pInfo.remaining_balance + 0.05) {
        return res.status(400).json({
          success: false,
          message: `No se puede completar la aprobación: el monto de ${item.user_name} (${formatMXN(amt)}) excede su saldo restante (${formatMXN(pInfo.remaining_balance)}). Edita la parcialidad.`
        });
      }
      const effectiveAmount = parseFloat(Math.min(amt, pInfo.remaining_balance).toFixed(2));
      if (effectiveAmount > pInfo.wallet_available + 0.01) {
        return res.status(400).json({
          success: false,
          message: `No se puede completar la aprobación: el saldo disponible en cartera de ${item.user_name} (${formatMXN(pInfo.wallet_available)}) ya no cubre el monto asignado (${formatMXN(effectiveAmount)}). Edita la parcialidad antes de aprobar.`
        });
      }
      itemsToApply.push({ item, pInfo, effectiveAmount });
    }

    // Lock optimista en la parcialidad para evitar doble débito
    const lockRes = await db.collection('cancellation_installments').updateOne(
      {
        _id: instId,
        status: 'pending_approval',
        [`approvals.${approverSlot}.approved`]: false,
        [`approvals.${otherSlot}.approved`]: true,
        updated_at: inst.updated_at,
      },
      {
        $set: {
          status: 'approved',
          [`approvals.${approverSlot}`]: {
            approved: true,
            user_id: new ObjectId(req.user.id),
            user_name: req.user.name,
            approved_at: now,
          },
          approved_at: now,
          updated_at: now,
        },
        $push: {
          edit_history: {
            action: 'approved',
            by_id: new ObjectId(req.user.id),
            by_name: req.user.name,
            at: now,
            changes: [],
            approvals_reset: false,
            comments: `Autorización final de ${approverSlot === 'director' ? 'Dirección' : 'Administración'} (aplicada en cartera)`,
          }
        }
      }
    );

    if (lockRes.modifiedCount === 0) {
      return res.status(409).json({
        success: false,
        message: 'La parcialidad ya fue procesada por otra solicitud.'
      });
    }

    const statusPagada = await db.collection('estatus').findOne({ order: 6 });
    const idMatches = getIdMatches(comisionId);
    const appliedTxIds = [];

    // Garantía adicional de idempotencia: omitir participantes que ya tengan débito para esta parcialidad
    const existingInstTxs = await db.collection('walletTransactions')
      .find({ installment_id: instId })
      .project({ user_id: 1 })
      .toArray();
    const alreadyDebitedUsers = new Set(existingInstTxs.map(t => t.user_id?.toString()));

    for (const { item, pInfo, effectiveAmount } of itemsToApply) {
      if (alreadyDebitedUsers.has(pInfo.user_id)) continue;
      let debt = ctx.debtsByUser[pInfo.user_id];
      if (!debt) {
        const newDebtDoc = {
          user_id: new ObjectId(pInfo.user_id),
          comision_id: comisionId,
          type: 'penalty',
          description: `Penalización por cancelación - ${locText}`,
          total_amount: toDecimal(pInfo.initial_penalty.toFixed(2)),
          remaining_balance: toDecimal(pInfo.initial_penalty.toFixed(2)),
          status: 'active',
          created_by: new ObjectId(req.user.id),
          created_at: now,
          updated_at: now,
        };
        const insDebt = await db.collection('debts').insertOne(newDebtDoc);
        debt = { ...newDebtDoc, _id: insDebt.insertedId };
        ctx.debtsByUser[pInfo.user_id] = debt;
      }

      const txRes = await db.collection('walletTransactions').insertOne({
        user_id: new ObjectId(pInfo.user_id),
        type: 'debit',
        amount: toDecimal(effectiveAmount.toFixed(2)),
        concept: 'payment',
        description: `Abono a cancelación — ${locText} (Parcialidad ${inst.installment_number})`,
        debt_id: debt._id,
        comision_id: comisionId,
        installment_id: instId,
        reference_date: now,
        created_by: new ObjectId(req.user.id),
        created_at: now,
      });
      appliedTxIds.push(txRes.insertedId);

      let newBalance = Math.max(0, parseFloat((pInfo.remaining_balance - effectiveAmount).toFixed(2)));
      if (newBalance <= 0.005) newBalance = 0;
      const newDebtStatus = newBalance === 0 ? 'paid' : 'active';

      await db.collection('debts').updateOne(
        { _id: debt._id },
        {
          $set: {
            remaining_balance: toDecimal(newBalance.toFixed(2)),
            status: newDebtStatus,
            updated_at: now,
          }
        }
      );

      if (newDebtStatus === 'paid' && statusPagada) {
        await db.collection('comisiones-participantes').updateOne(
          { comision_id: { $in: idMatches }, user: new ObjectId(pInfo.user_id) },
          { $set: { status: statusPagada._id, updated_at: now } }
        );
      }
    }

    await db.collection('cancellation_installments').updateOne(
      { _id: instId },
      { $set: { applied_wallet_tx_ids: appliedTxIds, updated_at: now } }
    );

    await db.collection('comisiones-ubicaciones').updateOne(
      { _id: comisionId },
      { $set: { updated_at: now } }
    );

    // Re-evaluar si TODAS las deudas quedaron saldadas (NO cerrar automáticamente)
    const updatedDebts = await db.collection('debts').find({ comision_id: { $in: idMatches } }).toArray();
    const allDebtsPaid = ctx.participants.every(p => {
      const d = updatedDebts.find(x => x.user_id?.toString() === p.user_id);
      if (!d) return p.remaining_balance <= 0.005;
      return d.status === 'paid' || parseFloat(d.remaining_balance?.toString() || 0) <= 0.005;
    });

    // Notificar a gerentes y asesores (mensaje genérico sin montos de director)
    if (!silent) {
      const notifySet = new Map();
      for (const oid of getCancellationGerenteRecipientIds(ctx)) notifySet.set(oid.toString(), oid);
      for (const p of ctx.participants) {
        if (p.role_in_comision === 'asesor' && p.user_id) {
          notifySet.set(p.user_id, new ObjectId(p.user_id));
        }
      }
      if (notifySet.size > 0) {
        await notify(
          db,
          [...notifySet.values()],
          `✅ La parcialidad #${inst.installment_number} de la cancelación ${locText} fue autorizada y aplicada en cartera.`,
          now,
          enlaceComision(comisionId)
        );
      }

      if (allDebtsPaid) {
        const adminIds = await getUserIdsByRole(db, 'Administrador');
        await notify(
          db,
          adminIds,
          `✅ La cancelación ${locText} ha quedado cubierta al 100%. Ya puedes aprobar el cierre final para marcarla como Pagada.`,
          now,
          enlaceComision(comisionId)
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: allDebtsPaid
        ? `Parcialidad #${inst.installment_number} aprobada y aplicada. La cancelación está cubierta al 100% y lista para cierre final por Administración.`
        : `Parcialidad #${inst.installment_number} aprobada y aplicada correctamente en cartera.`,
      data: { status: 'approved', fully_approved: true, all_debts_paid: allDebtsPaid },
    });
  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/parcialidades/:instId/aprobar]', error);
    return res.status(500).json({ success: false, message: 'Error al aprobar parcialidad', error: error.message });
  }
});

// PATCH /api/comisiones/:id/parcialidades/:instId/corregir
router.patch('/:id/parcialidades/:instId/corregir', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const comments = (req.body?.comments || '').toString().trim();
    if (!comments) {
      return res.status(400).json({ success: false, message: 'Debes indicar el motivo o comentario de la corrección.' });
    }
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'IDs inválidos.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);

    const ctx = await loadCancellationContext(db, client, comisionId);
    if (!ctx) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }
    if (ctx.comision.status?.order !== 5) {
      return res.status(400).json({
        success: false,
        message: 'La cancelación ya no está en "Pendiente Pago" (si está Pagada, primero debe revertirse).'
      });
    }
    if (req.user.roleName === 'Director') {
      const isPlazaDir = ctx.plazaDirectorIds.some(oid => oid.toString() === req.user.id.toString());
      if (!isPlazaDir) {
        return res.status(403).json({
          success: false,
          message: 'Solo la dirección asignada a esta plaza puede mandar a corregir esta parcialidad.'
        });
      }
    }

    const inst = await db.collection('cancellation_installments').findOne({
      _id: instId,
      comision_id: { $in: getIdMatches(comisionId) },
    });
    if (!inst) {
      return res.status(404).json({ success: false, message: 'Parcialidad no encontrada.' });
    }
    if (inst.status === 'correction') {
      return res.status(400).json({ success: false, message: 'Esta parcialidad ya se encuentra en corrección.' });
    }
    if (inst.status !== 'pending_approval' && inst.status !== 'approved') {
      return res.status(400).json({ success: false, message: `No se puede mandar a corregir una parcialidad con estatus "${inst.status}".` });
    }

    const wasApproved = inst.status === 'approved';
    if (wasApproved && ctx.openInstallment && ctx.openInstallment._id.toString() !== inst._id.toString()) {
      return res.status(400).json({
        success: false,
        message: `Existe otra parcialidad abierta (#${ctx.openInstallment.installment_number}). Elimínala o resuélvela antes de mandar a corregir una parcialidad aprobada.`
      });
    }

    const now = new Date();
    const idMatches = getIdMatches(comisionId);
    const prevDirApproved = Boolean(inst.approvals?.director?.approved);
    const prevDirUserId = inst.approvals?.director?.user_id;
    const prevAdmApproved = Boolean(inst.approvals?.admin?.approved);
    const prevAdmUserId = inst.approvals?.admin?.user_id;
    const prevTxIds = Array.isArray(inst.applied_wallet_tx_ids) ? [...inst.applied_wallet_tx_ids] : [];

    // Lock atómico PRIMERO para evitar doble reversión por solicitudes simultáneas
    const corrLock = await db.collection('cancellation_installments').updateOne(
      {
        _id: instId,
        status: inst.status,
        updated_at: inst.updated_at,
      },
      {
        $set: {
          status: 'correction',
          correction_comments: comments,
          correction_by: new ObjectId(req.user.id),
          correction_by_name: req.user.name,
          correction_at: now,
          approvals: {
            director: { approved: false, user_id: null, user_name: null, approved_at: null },
            admin: { approved: false, user_id: null, user_name: null, approved_at: null },
          },
          approved_at: null,
          applied_wallet_tx_ids: [],
          updated_at: now,
        },
        $push: {
          edit_history: {
            action: 'correction',
            by_id: new ObjectId(req.user.id),
            by_name: req.user.name,
            at: now,
            changes: [],
            approvals_reset: prevDirApproved || prevAdmApproved,
            comments,
          }
        }
      }
    );

    if (corrLock.modifiedCount === 0) {
      return res.status(409).json({
        success: false,
        message: 'La parcialidad ya fue modificada o revertida por otra solicitud. Recarga e intenta de nuevo.'
      });
    }

    // Si estaba aprobada, revertir automáticamente los débitos y restaurar deudas
    if (wasApproved) {
      const txQuery = prevTxIds.length > 0
        ? { _id: { $in: prevTxIds } }
        : { installment_id: instId };

      const txsToRevert = await db.collection('walletTransactions').find(txQuery).toArray();
      if (txsToRevert.length > 0) {
        const revertByDebt = new Map();
        const affectedUserIds = new Set();

        for (const tx of txsToRevert) {
          const amt = parseFloat(tx.amount?.toString() || 0);
          if (tx.debt_id) {
            const key = tx.debt_id.toString();
            revertByDebt.set(key, (revertByDebt.get(key) || 0) + amt);
          }
          if (tx.user_id) affectedUserIds.add(tx.user_id.toString());
        }

        await db.collection('walletTransactions').deleteMany({
          _id: { $in: txsToRevert.map(t => t._id) }
        });

        for (const [debtIdStr, revertedAmt] of revertByDebt.entries()) {
          const debt = await db.collection('debts').findOne({ _id: new ObjectId(debtIdStr) });
          if (!debt) continue;
          const totalAmt = parseFloat(debt.total_amount?.toString() || 0);
          const curRem = parseFloat(debt.remaining_balance?.toString() || 0);
          const newRem = Math.min(totalAmt, parseFloat((curRem + revertedAmt).toFixed(2)));
          await db.collection('debts').updateOne(
            { _id: debt._id },
            {
              $set: {
                remaining_balance: toDecimal(newRem.toFixed(2)),
                status: 'active',
                updated_at: now,
              }
            }
          );
        }

        const statusPendientePago = await db.collection('estatus').findOne({ order: 5 });
        if (statusPendientePago && affectedUserIds.size > 0) {
          await db.collection('comisiones-participantes').updateMany(
            {
              comision_id: { $in: idMatches },
              user: { $in: [...affectedUserIds].map(id => new ObjectId(id)) },
            },
            { $set: { status: statusPendientePago._id, updated_at: now } }
          );
        }
      }
    }

    const locText = ctx.comision.location?.text || 'Sin ubicación';
    const gerenteIds = getCancellationGerenteRecipientIds(ctx);
    await notify(
      db,
      gerenteIds,
      `🔧 La parcialidad #${inst.installment_number} de la cancelación ${locText} fue enviada a corrección por ${req.user.name}: "${comments}".${wasApproved ? ' Los abonos aplicados en cartera fueron revertidos automáticamente.' : ''}`,
      now,
      enlaceComision(comisionId)
    );

    // Notificar a la otra parte aprobadora si venía de pending_approval o approved
    const otherApprovers = new Map();
    if (prevDirApproved && prevDirUserId && prevDirUserId.toString() !== req.user.id.toString()) {
      otherApprovers.set(prevDirUserId.toString(), prevDirUserId);
    }
    if (prevAdmApproved && prevAdmUserId && prevAdmUserId.toString() !== req.user.id.toString()) {
      otherApprovers.set(prevAdmUserId.toString(), prevAdmUserId);
    }
    if (otherApprovers.size > 0) {
      await notify(
        db,
        [...otherApprovers.values()],
        `🔧 La parcialidad #${inst.installment_number} de la cancelación ${locText} fue enviada a corrección por ${req.user.name}: "${comments}".${wasApproved ? ' Los abonos en cartera fueron revertidos.' : ''}`,
        now,
        enlaceComision(comisionId)
      );
    }

    return res.status(200).json({
      success: true,
      message: wasApproved
        ? 'Parcialidad enviada a corrección y abonos en cartera revertidos automáticamente.'
        : 'Parcialidad enviada a corrección.',
      data: { reverted: wasApproved },
    });
  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/parcialidades/:instId/corregir]', error);
    return res.status(500).json({ success: false, message: 'Error al enviar parcialidad a corrección', error: error.message });
  }
});

// DELETE /api/comisiones/:id/parcialidades/:instId
router.delete('/:id/parcialidades/:instId', authenticate, authorize(['Administrador', 'Director', 'Gerente']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'IDs inválidos.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);

    const ctx = await loadCancellationContext(db, client, comisionId);
    if (!ctx) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }

    const inst = await db.collection('cancellation_installments').findOne({
      _id: instId,
      comision_id: { $in: getIdMatches(comisionId) },
    });
    if (!inst) {
      return res.status(404).json({ success: false, message: 'Parcialidad no encontrada.' });
    }
    if (inst.status !== 'pending_approval' && inst.status !== 'correction') {
      return res.status(400).json({
        success: false,
        message: 'No se puede eliminar una parcialidad aprobada. Envíala a corrección para revertirla.'
      });
    }

    const permissions = computeInstallmentPermissions(ctx, req.user);
    if (!permissions.can_delete) {
      return res.status(403).json({
        success: false,
        message: 'Solo el gerente creador, Dirección de la plaza o Administración pueden descartar esta parcialidad.'
      });
    }

    const now = new Date();
    const locText = ctx.comision.location?.text || 'Sin ubicación';
    const priorApprovers = [];
    if (inst.approvals?.director?.approved && inst.approvals?.director?.user_id && inst.approvals.director.user_id.toString() !== req.user.id.toString()) {
      priorApprovers.push(inst.approvals.director.user_id);
    }
    if (inst.approvals?.admin?.approved && inst.approvals?.admin?.user_id && inst.approvals.admin.user_id.toString() !== req.user.id.toString()) {
      priorApprovers.push(inst.approvals.admin.user_id);
    }

    await db.collection('cancellation_installments').deleteOne({ _id: instId });

    if (priorApprovers.length > 0) {
      await notify(
        db,
        priorApprovers,
        `La parcialidad #${inst.installment_number} de la cancelación ${locText} fue descartada por ${req.user.name}.`,
        now,
        enlaceComision(comisionId)
      );
    }

    return res.status(200).json({ success: true, message: `Parcialidad #${inst.installment_number} descartada.` });
  } catch (error) {
    console.error('[DELETE /api/comisiones/:id/parcialidades/:instId]', error);
    return res.status(500).json({ success: false, message: 'Error al eliminar parcialidad', error: error.message });
  }
});

// PATCH /api/comisiones/:id/cerrar-cancelacion
router.patch('/:id/cerrar-cancelacion', authenticate, authorize(['Administrador']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de comisión inválido.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const ctx = await loadCancellationContext(db, client, comisionId);
    if (!ctx) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }
    if (!ctx.comision.is_cancellation || ctx.comision.penalty_target === 'cliente') {
      return res.status(400).json({
        success: false,
        message: 'Este endpoint solo aplica a cancelaciones con penalización a miembros.'
      });
    }
    if (ctx.comision.status?.order !== 5) {
      return res.status(400).json({
        success: false,
        message: `La cancelación debe estar en "Pendiente Pago". Estatus actual: ${ctx.comision.status?.name}`
      });
    }
    if (ctx.openInstallment) {
      return res.status(400).json({
        success: false,
        message: `No se puede cerrar la cancelación mientras exista una parcialidad abierta (#${ctx.openInstallment.installment_number}).`
      });
    }
    if (!ctx.allDebtsPaid) {
      const totalRem = parseFloat(ctx.participants.reduce((s, p) => s + p.remaining_balance, 0).toFixed(2));
      return res.status(400).json({
        success: false,
        message: `La cancelación aún no está cubierta al 100%. Saldo pendiente: ${formatMXN(totalRem)}.`
      });
    }

    const statusPagada = await db.collection('estatus').findOne({ order: 6 });
    if (!statusPagada) {
      return res.status(500).json({ success: false, message: 'No se encontró el estatus "Pagada" en la base de datos.' });
    }

    const now = new Date();
    const idMatches = getIdMatches(comisionId);

    const ubiUpdate = await db.collection('comisiones-ubicaciones').updateOne(
      { _id: comisionId, status: ctx.comision.status._id },
      { $set: { status: statusPagada._id, updated_at: now } }
    );
    if (ubiUpdate.modifiedCount === 0) {
      return res.status(409).json({ success: false, message: 'La cancelación ya fue cerrada por otra solicitud.' });
    }

    await db.collection('comisiones-participantes').updateMany(
      { comision_id: { $in: idMatches } },
      { $set: { status: statusPagada._id, updated_at: now } }
    );

    const silent = isDeveloper(req.user) && Boolean(req.body?.silent);
    if (!silent) {
      const locText = ctx.comision.location?.text || 'Sin ubicación';
      const notifyIds = new Map();
      for (const p of ctx.participants) {
        if (p.user_id) notifyIds.set(p.user_id, new ObjectId(p.user_id));
      }
      for (const oid of ctx.plazaDirectorIds) {
        notifyIds.set(oid.toString(), oid);
      }
      await notify(
        db,
        [...notifyIds.values()],
        `✅ La cancelación de ${locText} ha sido liquidada al 100% y cerrada como Pagada.`,
        now,
        enlaceComision(comisionId)
      );
    }

    return res.status(200).json({
      success: true,
      message: 'Cancelación cerrada y marcada como Pagada.',
      data: { nuevo_status: statusPagada.name },
    });
  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/cerrar-cancelacion]', error);
    return res.status(500).json({ success: false, message: 'Error al cerrar la cancelación', error: error.message });
  }
});


// POST /api/comisiones
router.post('/', authenticate, async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const {
      company,
      development,
      location,
      concept,
      commission_type,
      sale_price,
      operation_date,
      register_date,
      client_name,
      expediente_id,
      participants,
      is_cancellation,
      penalty_target,
      initial_installment,
    } = req.body;

    const created_by = new ObjectId(req.user.id);
    // console.log(created_by);

    // ── 1. Validaciones ───────────────────────────────────────────────────────
    if (!company || !development || !location || !location.id || !concept || !concept.id || !expediente_id) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'Faltan campos obligatorios de ubicación o expediente. location y concept deben contener un id.',
        error: null,
      });
    }

    if (!commission_type || !sale_price || !operation_date || !register_date) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'Faltan campos obligatorios de la comisión',
        error: null,
      });
    }

    if (!participants?.advisors?.length || !participants?.managers?.length) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'Debe incluir al menos un asesor y un gerente',
        error: null,
      });
    }

    // ── 1.5 Validar duplicados ────────────────────────────────────────────────
    if (location && location.id && concept && concept.id) {
      if (!is_cancellation) {
        // Comisión normal: no puede existir otra con misma ubicación y concepto
        const existingComision = await db.collection('comisiones-ubicaciones').findOne({
          'location.id': location.id,
          'concept.id': concept.id,
        });
        if (existingComision) {
          return res.status(400).json({
            success: false,
            data: null,
            message: 'Ya existe una comisión registrada para esta ubicación y este concepto.',
            error: null,
          });
        }
      } else {
        // Cancelación: no puede existir otra cancelación para el mismo expediente y ubicación
        const existingCancellation = await db.collection('comisiones-ubicaciones').findOne({
          'location.id': location.id,
          expediente_id: expediente_id,
          is_cancellation: true,
        });
        if (existingCancellation) {
          return res.status(400).json({
            success: false,
            data: null,
            message: 'Ya existe una cancelación registrada para este expediente y esta ubicación.',
            error: null,
          });
        }
      }
    }

    // ── 1.8 (Eliminado) Ya no se cambian comisiones previas a 'Cancelada' ───────

    const typeMap = {
      Tradicional: 'traditional',
      Compartida: 'shared',
      Multipunto: 'multipoint',
    };
    const pKey = typeMap[commission_type];
    if (!pKey) {
      return res.status(400).json({
        success: false,
        data: null,
        message: `Tipo de comisión no válido: ${commission_type}`,
        error: null,
      });
    }

    // ── 2. Obtener estatus inicial y porcentajes desde la DB ──────────────────
    const [statusInicial, percentagesDoc] = await Promise.all([
      db.collection('estatus').findOne({ order: 1 }),
      db.collection('percentages').findOne({}),
    ]);

    if (!statusInicial) {
      return res.status(500).json({
        success: false,
        data: null,
        message: 'No se encontró el estatus inicial en la base de datos',
        error: null,
      });
    }

    const pType = percentagesDoc?.v1?.[pKey];
    if (!pType) {
      return res.status(500).json({
        success: false,
        data: null,
        message: 'No se encontraron los porcentajes en la base de datos',
        error: null,
      });
    }

    // ── 3. Construir documentos de participantes ──────────────────────────────
    const advisorKeys = ['advisor1', 'advisor2', 'advisor3'];
    const managerKeys = ['manager1', 'manager2', 'manager3'];
    const now = new Date();

    const buildParticipante = (userId, percentageKey, roleInComision, inputPercentage) => {
      const parsedPct = parseFloat(inputPercentage);
      if (isNaN(parsedPct) || parsedPct < 0 || parsedPct > 1) {
        throw new Error(`El porcentaje ingresado para el usuario no es válido o no está permitido.`);
      }

      let commAmount = sale_price * parsedPct;
      if (is_cancellation) {
        if (penalty_target === 'miembros') {
          commAmount = -Math.abs(commAmount);
        } else {
          commAmount = 0;
        }
      }

      return {
        comision_id: null, // se rellena después del insert de ubicación
        user: new ObjectId(userId),
        role_in_comision: roleInComision,
        percentage: parsedPct,
        commission_amount: commAmount,
        adjusted_commission: null,
        verification: false,
        status: statusInicial._id,
        correction_comments: null,
        created_at: now,
        updated_at: now,
      };
    };

    let participanteDocs;
    try {
      participanteDocs = [
        ...participants.advisors
          .map((a, i) => buildParticipante(a.user, advisorKeys[i], 'asesor', a.percentage))
          .filter(Boolean),
        ...participants.managers
          .map((m, i) => buildParticipante(m.user, managerKeys[i], 'gerente', m.percentage))
          .filter(Boolean),
      ];
    } catch (validationError) {
      return res.status(400).json({
        success: false,
        data: null,
        message: validationError.message,
        error: null,
      });
    }

    // ── 3.5 Asignar comisión al Director ─────────────────────────────────────
    // Desarrollos de Querétaro: Directora María Begoña Urien (b.urien) cobra 0.125% en Contrato y 0.125% en Escritura (0% en Bono).
    // Otros desarrollos (CDMX, etc.): Director general cobra 0.10% (0.001) o Bono (0%).
    const developmentId = String(development?.id ?? '');
    const isQueretaroDesarrollo = await isQueretaroDevelopment(req.app.locals.mongoClient, developmentId, development);

    const conceptText = String(concept?.text ?? concept ?? '').toLowerCase();
    const isBono = conceptText.includes('bono');
    const isContratoOEscritura = conceptText.includes('contrato') || conceptText.includes('escritura');

    if ((participants.managers && participants.managers.length > 0) || isBono) {
      const directorIds = await getDirectorIdsForDevelopment(db, developmentId, isQueretaroDesarrollo, req.app.locals.mongoClient);
      for (const directorId of directorIds) {
        let pctDirector = 0.001; // Default 0.10% para otros desarrollos (CDMX)

        if (isQueretaroDesarrollo) {
          if (isContratoOEscritura) {
            pctDirector = 0.00125; // 0.125% en Contrato y Escritura para Directora de Querétaro
          } else {
            pctDirector = 0;
          }
        }

        let commAmountDirector = sale_price * pctDirector;

        if (isBono) {
          pctDirector = 0;
          commAmountDirector = 0;
        } else {
          if (is_cancellation) {
            commAmountDirector = -Math.abs(commAmountDirector);
          } else {
            commAmountDirector = Math.abs(commAmountDirector);
          }
        }

        participanteDocs.push({
          comision_id: null,
          user: directorId,
          role_in_comision: 'director',
          percentage: pctDirector,
          commission_amount: commAmountDirector,
          adjusted_commission: null,
          verification: false,
          status: statusInicial._id,
          correction_comments: null,
          created_at: now,
          updated_at: now,
        });
      }
    }

    // ── 4. Calcular comisión total ────────────────────────────────────────────
    const total_commission = participanteDocs.reduce(
      (sum, p) => sum + p.commission_amount, 0
    );

    // ── 4.5 Validar parcialidad inicial (si es cancelación a miembros) ────────
    let initialInstallmentDoc = null;
    if (is_cancellation && penalty_target === 'miembros') {
      const partUserIds = participanteDocs.map(p => p.user);
      const userDocs = await db.collection('usuarios')
        .find({ _id: { $in: partUserIds } })
        .project({ _id: 1, name: 1 })
        .toArray();
      const userNameMap = new Map(userDocs.map(u => [u._id.toString(), u.name || 'Desconocido']));

      const inputInstMap = new Map();
      if (Array.isArray(initial_installment)) {
        for (const row of initial_installment) {
          if (row && row.user_id) inputInstMap.set(row.user_id.toString(), row);
        }
      }

      const initItems = [];
      let initTotal = 0;

      for (const p of participanteDocs) {
        const uidStr = p.user.toString();
        const uName = userNameMap.get(uidStr) || 'Desconocido';
        const initialPenalty = parseFloat(Math.abs(p.commission_amount || 0).toFixed(2));

        // Un Gerente nunca define el porcentaje del Director
        if (p.role_in_comision === 'director' && req.user.roleName === 'Gerente') {
          initItems.push({
            user_id: p.user,
            user_name: uName,
            role_in_comision: p.role_in_comision,
            initial_penalty: initialPenalty,
            percentage: 0,
            amount: 0,
          });
          continue;
        }

        const inp = inputInstMap.get(uidStr);
        const hasPct = inp !== undefined && inp.percentage !== undefined && inp.percentage !== null && inp.percentage !== '';
        const hasAmt = inp !== undefined && inp.amount !== undefined && inp.amount !== null && inp.amount !== '';

        let pct = 0;
        let amount = 0;

        if (hasPct && hasAmt) {
          const rawPct = parseFloat(inp.percentage);
          const rawAmt = parseFloat(inp.amount);
          if (!Number.isFinite(rawPct) || rawPct < 0 || rawPct > 100) {
            return res.status(400).json({
              success: false,
              data: null,
              message: `El porcentaje inicial de abono para ${uName} debe estar entre 0% y 100%.`,
              error: null,
            });
          }
          if (!Number.isFinite(rawAmt) || rawAmt < 0) {
            return res.status(400).json({
              success: false,
              data: null,
              message: `El monto inicial de abono para ${uName} debe ser mayor o igual a 0.`,
              error: null,
            });
          }
          const pctRounded = parseFloat(rawPct.toFixed(2));
          const amtFromPct = parseFloat(((initialPenalty * pctRounded) / 100).toFixed(2));
          const amtRounded = parseFloat(rawAmt.toFixed(2));
          const roundingTol = Math.max(0.5, initialPenalty * 0.0001);

          if (Math.abs(amtRounded - amtFromPct) <= roundingTol) {
            amount = amtRounded;
            if (amount > 0 && Math.abs(amount - initialPenalty) <= 0.05) amount = initialPenalty;
            pct = initialPenalty > 0 ? parseFloat(((amount / initialPenalty) * 100).toFixed(2)) : 0;
            if (pct > 100 && amount <= initialPenalty + 0.05) pct = 100;
          } else {
            pct = pctRounded;
            amount = amtFromPct;
            if (pct >= 99.95 && initialPenalty > 0) amount = initialPenalty;
          }
        } else if (hasPct) {
          const rawPct = parseFloat(inp.percentage);
          if (!Number.isFinite(rawPct) || rawPct < 0 || rawPct > 100) {
            return res.status(400).json({
              success: false,
              data: null,
              message: `El porcentaje inicial de abono para ${uName} debe estar entre 0% y 100%.`,
              error: null,
            });
          }
          pct = parseFloat(rawPct.toFixed(2));
          amount = parseFloat(((initialPenalty * pct) / 100).toFixed(2));
          if (pct >= 99.95 && initialPenalty > 0) amount = initialPenalty;
        } else if (hasAmt) {
          const rawAmt = parseFloat(inp.amount);
          if (!Number.isFinite(rawAmt) || rawAmt < 0) {
            return res.status(400).json({
              success: false,
              data: null,
              message: `El monto inicial de abono para ${uName} debe ser mayor o igual a 0.`,
              error: null,
            });
          }
          amount = parseFloat(rawAmt.toFixed(2));
          if (amount > 0 && Math.abs(amount - initialPenalty) <= 0.05) {
            amount = initialPenalty;
          }
          pct = initialPenalty > 0 ? parseFloat(((amount / initialPenalty) * 100).toFixed(2)) : 0;
        }

        if (amount > initialPenalty + 0.05) {
          return res.status(400).json({
            success: false,
            data: null,
            message: `El monto inicial de abono para ${uName} (${formatMXN(amount)}) excede su penalización (${formatMXN(initialPenalty)}).`,
            error: null,
          });
        }

        if (amount > 0) {
          const walletBal = Math.max(0, await netBalanceHelper(db, p.user));
          if (!hasAmt && hasPct && amount > walletBal && initialPenalty > 0) {
            const exactMaxPct = (walletBal / initialPenalty) * 100;
            if (pct <= exactMaxPct + 0.01) {
              amount = walletBal;
            }
          }
          if (amount > walletBal + 0.01) {
            return res.status(400).json({
              success: false,
              data: null,
              message: `El monto inicial de abono para ${uName} (${formatMXN(amount)}) excede su saldo disponible en cartera (${formatMXN(walletBal)}).`,
              error: null,
            });
          }
        }

        initItems.push({
          user_id: p.user,
          user_name: uName,
          role_in_comision: p.role_in_comision,
          initial_penalty: initialPenalty,
          percentage: pct,
          amount: parseFloat(amount.toFixed(2)),
        });
        initTotal += amount;
      }

      initTotal = parseFloat(initTotal.toFixed(2));
      initialInstallmentDoc = {
        comision_id: null,
        installment_number: 1,
        status: 'pending_approval',
        items: initItems,
        total_amount: initTotal,
        approvals: {
          director: { approved: false, user_id: null, user_name: null, approved_at: null },
          admin: { approved: false, user_id: null, user_name: null, approved_at: null },
        },
        approved_at: null,
        applied_wallet_tx_ids: [],
        correction_comments: null,
        correction_by: null,
        correction_by_name: null,
        correction_at: null,
        edit_history: [
          {
            action: 'created',
            by_id: new ObjectId(req.user.id),
            by_name: req.user.name,
            at: now,
            changes: initItems
              .filter(i => i.amount > 0)
              .map(i => ({
                user_id: i.user_id,
                user_name: i.user_name,
                role_in_comision: i.role_in_comision,
                old_percentage: 0,
                new_percentage: i.percentage,
                old_amount: 0,
                new_amount: i.amount,
              })),
            approvals_reset: false,
            comments: initTotal > 0 ? 'Parcialidad inicial definida al registrar la cancelación' : 'Parcialidad inicial abierta en 0%',
          }
        ],
        created_by: new ObjectId(req.user.id),
        created_by_name: req.user.name,
        created_at: now,
        updated_at: now,
      };
    }

    // ── 5. Insertar en comisiones-ubicaciones ─────────────────────────────────
    const ubicacionDoc = {
      company,
      development,
      location,
      concept,
      commission_type,
      sale_price,
      total_commission,
      expediente_id: expediente_id ?? null,
      client_name: client_name ?? null,
      operation_date: new Date(operation_date),
      register_date: new Date(register_date),
      status: statusInicial._id,
      correction_comments: null,
      created_by: created_by,
      is_cancellation,
      penalty_target,
      created_at: now,
      updated_at: now,
    };

    console.log(ubicacionDoc);

    const { insertedId: comisionId } = await db
      .collection('comisiones-ubicaciones')
      .insertOne(ubicacionDoc);

    // ── 6. Asignar comision_id e insertar participantes ───────────────────────
    const participantesConId = participanteDocs.map((p) => ({
      ...p,
      comision_id: comisionId,
    }));

    await db
      .collection('comisiones-participantes')
      .insertMany(participantesConId);

    if (initialInstallmentDoc) {
      initialInstallmentDoc.comision_id = comisionId;
      await db.collection('cancellation_installments').insertOne(initialInstallmentDoc);
    }

    // ── 7. Notificar a cada participante ──────────────────────────────────────
    await notify(db, participantesConId.map(p => p.user),
      `Fuiste incluido en una nueva comisión de ${location.text}.`, now, enlaceComision(comisionId));

    // ── 8. Respuesta ──────────────────────────────────────────────────────────
    return res.status(201).json({
      success: true,
      data: {
        comision_id: comisionId,
        total_commission,
        participantes: participantesConId.length,
      },
      message: 'Comisión creada exitosamente',
      error: null,
    });

  } catch (error) {
    console.error('[POST /api/comisiones]', error);
    return res.status(500).json({
      success: false,
      data: null,
      message: 'Error al crear la comisión',
      error: error.message,
    });
  }
});

// GET /api/comisiones
router.get('/', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);

  try {
    const { from, to } = req.query;
    const statusPagada = await db.collection('estatus').findOne({ order: 6 });
    const matchStage = {};

    if (statusPagada) {
      matchStage.status = { $ne: statusPagada._id };
    }

    if (from && to) {
      matchStage.register_date = {
        $gte: new Date(from),
        $lte: new Date(to)
      };
    } else if (from) {
      matchStage.register_date = { $gte: new Date(from) };
    } else if (to) {
      matchStage.register_date = { $lte: new Date(to) };
    }

    const aggregatePipeline = [];

    if (Object.keys(matchStage).length > 0) {
      aggregatePipeline.push({ $match: matchStage });
    }

    aggregatePipeline.push(
      // ── 0. Join creador de la comisión ────────────────────────────────────
      {
        $lookup: {
          from: 'usuarios',
          localField: 'created_by',
          foreignField: '_id',
          as: 'creador_info',
        },
      },
      { $unwind: { path: '$creador_info', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'roles',
          localField: 'creador_info.role',
          foreignField: '_id',
          as: 'creador_rol',
        },
      },
      { $unwind: { path: '$creador_rol', preserveNullAndEmptyArrays: true } },

      // ── 1. Join estatus de la comisión ────────────────────────────────────
      {
        $lookup: {
          from: 'estatus',
          localField: 'status',
          foreignField: '_id',
          as: 'status',
        },
      },
      { $unwind: { path: '$status', preserveNullAndEmptyArrays: true } },

      // ── 2. Join participantes ─────────────────────────────────────────────
      {
        $lookup: {
          from: 'comisiones-participantes',
          localField: '_id',
          foreignField: 'comision_id',
          as: 'participantes',
        },
      },

      // ── 3. Join usuarios de los participantes ─────────────────────────────
      {
        $lookup: {
          from: 'usuarios',
          localField: 'participantes.user',
          foreignField: '_id',
          as: 'usuarios_info',
        },
      },

      // ── 4. Mapear participantes con su usuario ────────────────────────────
      {
        $addFields: {
          participantes: {
            $map: {
              input: '$participantes',
              as: 'p',
              in: {
                _id: '$$p._id',
                role_in_comision: '$$p.role_in_comision',
                percentage: '$$p.percentage',
                commission_amount: '$$p.commission_amount',
                adjusted_commission: '$$p.adjusted_commission',
                verification: '$$p.verification',
                correction_comments: '$$p.correction_comments',
                usuario: {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: '$usuarios_info',
                        as: 'u',
                        cond: { $eq: ['$$u._id', '$$p.user'] },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          },
        },
      },



      {
        $addFields: {
          created_by: {
            _id: { $ifNull: ['$creador_info._id', '$created_by'] },
            name: { $ifNull: ['$creador_info.name', '—'] },
            roleName: { $ifNull: ['$creador_rol.name', '—'] },
          },
        },
      },
      { $sort: { created_at: -1 } }
    );

    const comisiones = await db
      .collection('comisiones-ubicaciones')
      .aggregate(aggregatePipeline)
      .toArray();

    await enrichCancellationDebts(db, comisiones, client, req.user);
    hideDirectorData(comisiones, req.user.roleName);

    // Filtrar aquellas comisiones que ya estén marcadas como Pagada
    const activeComisiones = comisiones.filter(c => c.status?.order !== 6);

    return res.status(200).json({
      success: true,
      data: activeComisiones,
      message: `${activeComisiones.length} comisión(es) encontrada(s)`,
      error: null,
    });

  } catch (error) {
    console.error('[GET /api/comisiones]', error);
    return res.status(500).json({
      success: false,
      data: null,
      message: 'Error al obtener las comisiones',
      error: error.message,
    });
  }
});



// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/comisiones/:id
// Edita una comisión y resetea verificaciones + estatus a Pendiente Verificacion
// Solo el Gerente creador puede editar
// ─────────────────────────────────────────────────────────────────────────────
router.patch('/editar/:id/', authenticate, async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  const userId = new ObjectId(req.user.id);
  const { id } = req.params;

  if (!ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false, data: null,
      message: 'ID de comisión no válido', error: null,
    });
  }

  try {
    // ── 1. Verificar que existe y que el usuario es el creador ────────────────
    const comision = await db
      .collection('comisiones-ubicaciones')
      .aggregate([
        { $match: { _id: new ObjectId(id) } },
        {
          $lookup: {
            from: 'estatus',
            localField: 'status',
            foreignField: '_id',
            as: 'statusObj',
          },
        },
        { $unwind: { path: '$statusObj', preserveNullAndEmptyArrays: true } },
      ])
      .next();

    if (!comision) {
      return res.status(404).json({
        success: false, data: null,
        message: 'Comisión no encontrada', error: null,
      });
    }

    const isDevRole = isDeveloper(req.user);
    const isPaidEdit = Boolean(comision.statusObj && comision.statusObj.order === 6);
    if (isPaidEdit && !isDevRole) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'No se puede editar una comisión que ya ha sido Pagada.',
        error: null,
      });
    }

    const isAdmin = req.user.roleName === 'Administrador' || isDevRole;
    if (!isAdmin && comision.created_by.toString() !== userId.toString()) {
      return res.status(403).json({
        success: false, data: null,
        message: 'Solo el creador o un Administrador pueden editar esta comisión', error: null,
      });
    }

    const {
      company, development, location, concept,
      commission_type, sale_price, operation_date,
      register_date, client_name, participants, is_cancellation,
      penalty_target, reset_verifications = true, director_percentage,
      paid_edit_mode, silent: rawSilent, audit_reason, created_by: newOwnerId
    } = req.body;

    const silentEdit = isDevRole && Boolean(rawSilent);
    const allowedPaidModes = ['keep_paid', 'revert_pending_payment', 'reset_verification'];
    const paidEditMode = (isDevRole && isPaidEdit)
      ? (allowedPaidModes.includes(paid_edit_mode) ? paid_edit_mode : (reset_verifications === false ? 'keep_paid' : 'reset_verification'))
      : null;

    // Validar reasignación opcional de creador (solo Desarrollador)
    let validatedNewOwner = null;
    if (isDevRole && newOwnerId) {
      if (!ObjectId.isValid(newOwnerId)) {
        return res.status(400).json({ success: false, data: null, message: 'ID de creador inválido.', error: null });
      }
      const ownerDoc = await db.collection('usuarios').findOne({ _id: new ObjectId(newOwnerId) }, { projection: { _id: 1 } });
      if (!ownerDoc) {
        return res.status(404).json({ success: false, data: null, message: 'El usuario creador seleccionado no existe.', error: null });
      }
      validatedNewOwner = ownerDoc._id;
    }

    // Editar siempre reinicia estatus y verificaciones por defecto;
    // únicamente un usuario Desarrollador puede decidir conservarlas (salvo en Corrección).
    const effectiveResetVerifications = !isDevRole
      ? true
      : (isPaidEdit
        ? (paidEditMode === 'reset_verification')
        : (comision.statusObj?.order === 7 || reset_verifications !== false));

    if (!location || !location.id || !concept || !concept.id) {
      return res.status(400).json({
        success: false,
        data: null,
        message: 'location y concept son obligatorios y deben contener un id.',
        error: null,
      });
    }

    // ── 1.5 Validar duplicados ────────────────────────────────────────────────
    if (!is_cancellation) {
      // Comisión normal: no puede existir otra con misma ubicación y concepto
      const existingComision = await db.collection('comisiones-ubicaciones').findOne({
        'location.id': location.id,
        'concept.id': concept.id,
        _id: { $ne: new ObjectId(id) }, // Excluir la comisión actual
      });
      if (existingComision) {
        return res.status(400).json({
          success: false,
          data: null,
          message: 'Ya existe una comisión registrada para esta ubicación y este concepto.',
          error: null,
        });
      }
    } else {
      // Cancelación: no puede existir otra cancelación para el mismo expediente y ubicación
      const expediente_id = req.body.expediente_id;
      const existingCancellation = await db.collection('comisiones-ubicaciones').findOne({
        'location.id': location.id,
        expediente_id: expediente_id,
        is_cancellation: true,
        _id: { $ne: new ObjectId(id) }, // Excluir la comisión actual
      });
      if (existingCancellation) {
        return res.status(400).json({
          success: false,
          data: null,
          message: 'Ya existe una cancelación registrada para este expediente y esta ubicación.',
          error: null,
        });
      }
    }

    // ── 2. Obtener estatus "Pendiente Verificacion" (order: 1) ────────────────
    const [statusInicial, percentagesDoc] = await Promise.all([
      db.collection('estatus').findOne({ order: 1 }),
      db.collection('percentages').findOne({}),
    ]);

    const typeMap = {
      Tradicional: 'traditional',
      Compartida: 'shared',
      Multipunto: 'multipoint',
    };
    const pKey = typeMap[commission_type];
    const pType = percentagesDoc?.v1?.[pKey];

    if (!pType) {
      return res.status(400).json({
        success: false, data: null,
        message: `Tipo de comisión no válido: ${commission_type}`, error: null,
      });
    }

    const now = new Date();
    const advisorKeys = ['advisor1', 'advisor2', 'advisor3'];
    const managerKeys = ['manager1', 'manager2', 'manager3'];

    const oldParticipantes = await db.collection('comisiones-participantes')
      .find({ comision_id: new ObjectId(id) }).toArray();

    // ── 3. Recalcular participantes con porcentajes frescos ───────────────────
    const buildParticipante = (userId, percentageKey, roleInComision, inputPercentage) => {
      const parsedPct = parseFloat(inputPercentage);
      if (isNaN(parsedPct) || parsedPct < 0 || parsedPct > 1) {
        throw new Error(`El porcentaje ingresado para el usuario no es válido o no está permitido.`);
      }

      let commAmount = sale_price * parsedPct;
      if (is_cancellation) {
        if (penalty_target === 'miembros') {
          commAmount = -Math.abs(commAmount);
        } else {
          commAmount = 0;
        }
      }

      const isComisionPastVerif = Boolean(comision.statusObj && comision.statusObj.order >= 2 && comision.statusObj.order !== 7);
      const oldP = oldParticipantes.find(op => op.user.toString() === userId.toString() && op.role_in_comision === roleInComision);
      const isVerified = (!effectiveResetVerifications)
        ? (oldP ? oldP.verification : isComisionPastVerif)
        : false;
      const statusToUse = (!effectiveResetVerifications)
        ? (oldP ? oldP.status : (isComisionPastVerif ? comision.status : statusInicial._id))
        : statusInicial._id;

      return {
        comision_id: new ObjectId(id),
        user: new ObjectId(userId),
        role_in_comision: roleInComision,
        percentage: parsedPct,
        commission_amount: commAmount,
        adjusted_commission: null,
        verification: isVerified,
        status: statusToUse,
        correction_comments: null,
        created_at: now,
        updated_at: now,
      };
    };

    let participanteDocs;
    try {
      participanteDocs = [
        ...(participants.advisors || [])
          .map((a, i) => buildParticipante(a.user, advisorKeys[i], 'asesor', a.percentage))
          .filter(Boolean),
        ...(participants.managers || [])
          .map((m, i) => buildParticipante(m.user, managerKeys[i], 'gerente', m.percentage))
          .filter(Boolean),
      ];
    } catch (validationError) {
      return res.status(400).json({
        success: false, data: null,
        message: validationError.message, error: null,
      });
    }

    // ── 3.5 Asignar comisión al Director ─────────────────────────────────────
    // Desarrollos de Querétaro: Directora María Begoña Urien (b.urien) cobra 0.125% en Contrato y 0.125% en Escritura (0% en Bono).
    // Otros desarrollos (CDMX, etc.): Director general cobra 0.10% (0.001) o Bono (0%).
    const developmentId = String(development?.id ?? '');
    const isQueretaroDesarrollo = await isQueretaroDevelopment(req.app.locals.mongoClient, developmentId, development);

    const conceptText = String(concept?.text ?? concept ?? '').toLowerCase();
    const isBono = conceptText.includes('bono');
    const isContratoOEscritura = conceptText.includes('contrato') || conceptText.includes('escritura');

    if ((participants.managers && participants.managers.length > 0) || isBono) {
      const directorIds = await getDirectorIdsForDevelopment(db, developmentId, isQueretaroDesarrollo, req.app.locals.mongoClient);
      for (const directorId of directorIds) {
        let pctDirector = 0.001; // 0.10% default
        if (isQueretaroDesarrollo) {
          pctDirector = isContratoOEscritura ? 0.00125 : 0;
        }

        if (isAdmin || req.user.roleName === 'Director') {
          if (director_percentage !== undefined && !isNaN(parseFloat(director_percentage))) {
            pctDirector = parseFloat(director_percentage);
          }
        }

        let commAmountDirector = sale_price * pctDirector;

        if (isBono) {
          pctDirector = 0;
          commAmountDirector = 0;
        } else {
          if (is_cancellation) {
            commAmountDirector = -Math.abs(commAmountDirector);
          } else {
            commAmountDirector = Math.abs(commAmountDirector);
          }
        }

        const isComisionPastVerif = Boolean(comision.statusObj && comision.statusObj.order >= 2 && comision.statusObj.order !== 7);
        const oldPDirector = oldParticipantes.find(op => op.user.toString() === directorId.toString() && op.role_in_comision === 'director');
        const isVerifiedDirector = (!effectiveResetVerifications)
          ? (oldPDirector ? oldPDirector.verification : isComisionPastVerif)
          : false;
        const statusToUseDirector = (!effectiveResetVerifications)
          ? (oldPDirector ? oldPDirector.status : (isComisionPastVerif ? comision.status : statusInicial._id))
          : statusInicial._id;

        participanteDocs.push({
          comision_id: new ObjectId(id),
          user: directorId,
          role_in_comision: 'director',
          percentage: pctDirector,
          commission_amount: commAmountDirector,
          adjusted_commission: null,
          verification: isVerifiedDirector,
          status: statusToUseDirector,
          correction_comments: null,
          created_at: now,
          updated_at: now,
        });
      }
    }

    const total_commission = participanteDocs.reduce(
      (sum, p) => sum + p.commission_amount, 0
    );

    const statusPendientePagoDoc = (isDevRole && isPaidEdit && paidEditMode === 'revert_pending_payment')
      ? await db.collection('estatus').findOne({ order: 5 })
      : null;
    const finalStatus = (isDevRole && isPaidEdit && paidEditMode === 'revert_pending_payment' && statusPendientePagoDoc)
      ? statusPendientePagoDoc._id
      : ((!effectiveResetVerifications) ? comision.status : statusInicial._id);

    // Comisión, participantes y cartera se guardan juntos: o todo, o nada.
    await runInTransaction(req.app.locals.mongoClient, async (session) => {
      // ── 4. Actualizar comisiones-ubicaciones ──────────────────────────────────
      // Solo se guarda si nadie cambió la comisión desde que se leyó (p. ej. la
      // Dirección la aprobó mientras tanto); si no, se perdería ese cambio.
      const ubiSet = {
        company, development, location, concept,
        commission_type, sale_price, total_commission,
        client_name: client_name ?? null,
        operation_date: new Date(operation_date),
        register_date: new Date(register_date),
        status: finalStatus,
        correction_comments: null,
        is_cancellation,
        penalty_target,
        updated_at: now,
      };
      if (validatedNewOwner) ubiSet.created_by = validatedNewOwner;
      const ubiUpdate = await db.collection('comisiones-ubicaciones').updateOne(
        { _id: new ObjectId(id), status: comision.status, updated_at: comision.updated_at ?? null },
        { $set: ubiSet },
        { session }
      );
      if (ubiUpdate.matchedCount === 0) throw new ComisionModificadaError();

      // ── 5. Sincronizar participantes ──────────────────────────────────────────
      // Los que siguen se actualizan en su lugar y conservan su _id. Sin reinicio, no
      // se escriben verification ni status: así no se pisa una verificación simultánea.
      const participantesCol = db.collection('comisiones-participantes');
      const sobrantes = await participantesCol
        .find({ comision_id: new ObjectId(id) }, { session }).toArray();
      const nuevos = [];

      for (const doc of participanteDocs) {
        const idx = sobrantes.findIndex(op =>
          op.user.toString() === doc.user.toString() && op.role_in_comision === doc.role_in_comision
        );
        if (idx === -1) {
          nuevos.push({ ...doc });
          continue;
        }
        const [actual] = sobrantes.splice(idx, 1);
        const cambios = {
          percentage: doc.percentage,
          commission_amount: doc.commission_amount,
          adjusted_commission: null,
          correction_comments: null,
          updated_at: now,
        };
        if (effectiveResetVerifications) {
          cambios.verification = false;
          cambios.status = statusInicial._id;
        } else if (isDevRole && isPaidEdit && paidEditMode === 'revert_pending_payment' && statusPendientePagoDoc) {
          cambios.verification = true;
          cambios.status = statusPendientePagoDoc._id;
        } else if (isDevRole && isPaidEdit && paidEditMode === 'keep_paid') {
          cambios.verification = true;
          cambios.status = finalStatus;
        }
        await participantesCol.updateOne({ _id: actual._id }, { $set: cambios }, { session });
      }

      if (sobrantes.length > 0) {
        await participantesCol.deleteMany({ _id: { $in: sobrantes.map(p => p._id) } }, { session });
      }
      if (nuevos.length > 0) {
        await participantesCol.insertMany(nuevos, { session });
      }

      // ── 5.5 Sincronizar Cartera y Billetera ───────────────────────────────────
      // 1. Obtener deudas previas para respaldar pagos ya hechos
      const oldDebts = await db.collection('debts').find({
        $or: [
          { comision_id: new ObjectId(id) },
          { description: `Penalización por cancelación - ${comision.location?.text || comision.location?.id}` }
        ]
      }, { session }).toArray();

      const userPaymentsMap = new Map();
      for (const debt of oldDebts) {
        const payments = await db.collection('walletTransactions').find({ debt_id: debt._id }, { session }).toArray();
        const totalPaid = payments.reduce((sum, p) => sum + parseFloat(p.amount.toString()), 0);
        userPaymentsMap.set(debt.user_id.toString(), {
          totalPaid,
          transactions: payments
        });
      }

      // Guardar fechas originales de movimientos directos antes de limpiarlos (para edición de Pagada)
      const prevDirectTxs = (isDevRole && isPaidEdit)
        ? await db.collection('walletTransactions').find({ comision_id: new ObjectId(id), debt_id: null }, { session }).toArray()
        : [];
      const origCreditDate = prevDirectTxs.find(t => t.type === 'credit')?.created_at || now;
      const origPayDate = prevDirectTxs.find(t => t.type === 'debit' && t.concept === 'payment')?.created_at || now;

      // 2. Borrar solo transacciones directas de la comisión (debt_id: null),
      // preservando los abonos a deudas/parcialidades que se re-asocian a la nueva deuda.
      await db.collection('walletTransactions').deleteMany({ comision_id: new ObjectId(id), debt_id: null }, { session });

      // Si el Desarrollador edita una cancelación Pagada en modo revert_pending_payment,
      // revertir también los abonos de parcialidades y restaurar deudas.
      if (isDevRole && isPaidEdit && paidEditMode === 'revert_pending_payment' && comision.is_cancellation) {
        await db.collection('walletTransactions').deleteMany({ comision_id: new ObjectId(id), type: 'debit', concept: 'payment' }, { session });
        await db.collection('cancellation_installments').updateMany(
          { comision_id: { $in: getIdMatches(new ObjectId(id)) } },
          { $set: { status: 'reverted', applied_wallet_tx_ids: [], updated_at: now } },
          { session }
        );
        userPaymentsMap.clear();
      }

      // 3. Borrar deudas viejas
      await db.collection('debts').deleteMany({
        $or: [
          { comision_id: new ObjectId(id) },
          { description: `Penalización por cancelación - ${comision.location?.text || comision.location?.id}` }
        ]
      }, { session });

      // 4. Si sigue siendo cancelación a miembros, regenerar las deudas solo si
      // ya estaba en Pendiente Pago (sin reinicio), si es edición de Pagada o si ya tenía pagos previos.
      if (is_cancellation && penalty_target === 'miembros') {
        const shouldRegenerateDebts = (!effectiveResetVerifications && comision.statusObj && (comision.statusObj.order === 5 || (isDevRole && isPaidEdit)))
          || userPaymentsMap.size > 0;

        if (shouldRegenerateDebts) {
          for (const p of participanteDocs) {
            if (p.commission_amount < 0) {
              const absAmount = Math.abs(p.commission_amount);
              const userIdStr = p.user.toString();
              const paymentData = userPaymentsMap.get(userIdStr) || { totalPaid: 0, transactions: [] };
              const alreadyPaid = paymentData.totalPaid;

              const remaining = Math.max(0, absAmount - alreadyPaid);
              const status = remaining === 0 ? 'paid' : 'active';

              const newDebtDoc = {
                user_id: p.user,
                comision_id: new ObjectId(id),
                type: 'penalty',
                description: `Penalización por cancelación - ${location.text}`,
                total_amount: toDecimal(absAmount),
                remaining_balance: toDecimal(remaining),
                status: status,
                created_by: new ObjectId(req.user.id),
                created_at: now,
                updated_at: now,
              };

              const { insertedId: newDebtId } = await db.collection('debts').insertOne(newDebtDoc, { session });

              // Re-asociar transacciones de pago existentes a la nueva deuda
              if (paymentData.transactions.length > 0) {
                const txIds = paymentData.transactions.map(t => t._id);
                await db.collection('walletTransactions').updateMany(
                  { _id: { $in: txIds } },
                  {
                    $set: {
                      debt_id: newDebtId,
                      description: `Pago a deuda — Penalización por cancelación - ${location.text}`
                    }
                  },
                  { session }
                );
              }

              // Si el asesor pagó de más, le reembolsamos la diferencia como crédito en su wallet
              if (alreadyPaid > absAmount) {
                const refundAmount = parseFloat((alreadyPaid - absAmount).toFixed(2));
                await db.collection('walletTransactions').insertOne({
                  user_id: p.user,
                  type: 'credit',
                  amount: toDecimal(refundAmount),
                  concept: 'payment',
                  description: `Ajuste por saldo a favor - Penalización por cancelación - ${location.text}`,
                  debt_id: newDebtId,
                  comision_id: null,
                  reference_date: now,
                  created_by: new ObjectId(req.user.id),
                  created_at: now
                }, { session });
              }
            }
          }
        }

        // Sincronizar parcialidad abierta (si existe) con los nuevos participantes / montos
        const comIdMatches = getIdMatches(new ObjectId(id));
        const openInst = await db.collection('cancellation_installments').findOne({
          comision_id: { $in: comIdMatches },
          status: { $in: ['pending_approval', 'correction'] },
        }, { session });

        const hasBodyInst = Array.isArray(req.body.initial_installment);
        const totalUnpaidPenalty = participanteDocs.reduce((sum, p) => {
          const absAmount = Math.abs(p.commission_amount || 0);
          const paid = userPaymentsMap.get(p.user.toString())?.totalPaid || 0;
          return sum + Math.max(0, absAmount - paid);
        }, 0);

        if (openInst || (hasBodyInst && totalUnpaidPenalty > 0.005)) {
          const partUserIds = participanteDocs.map(p => p.user);
          const userDocs = await db.collection('usuarios')
            .find({ _id: { $in: partUserIds } }, { session })
            .project({ _id: 1, name: 1 })
            .toArray();
          const userNameMap = new Map(userDocs.map(u => [u._id.toString(), u.name || 'Desconocido']));
          const prevItemsMap = new Map(((openInst && openInst.items) || []).map(i => [i.user_id.toString(), i]));
          const bodyInstMap = new Map();
          if (hasBodyInst) {
            for (const row of req.body.initial_installment) {
              if (row && row.user_id) bodyInstMap.set(row.user_id.toString(), row);
            }
          }

          const syncedItems = [];
          let syncedTotal = 0;
          let changed = false;

          for (const p of participanteDocs) {
            const uidStr = p.user.toString();
            const uName = userNameMap.get(uidStr) || 'Desconocido';
            const initialPenalty = parseFloat(Math.abs(p.commission_amount || 0).toFixed(2));
            const prevIt = prevItemsMap.get(uidStr);
            const inp = bodyInstMap.get(uidStr);

            let pct = prevIt ? parseFloat(prevIt.percentage || 0) : 0;
            let amt = parseFloat(((initialPenalty * pct) / 100).toFixed(2));

            if (p.role_in_comision === 'director' && req.user.roleName === 'Gerente') {
              pct = prevIt ? parseFloat(prevIt.percentage || 0) : 0;
              amt = prevIt ? parseFloat(prevIt.amount || 0) : 0;
            } else if (inp !== undefined) {
              const hasPct = inp.percentage !== undefined && inp.percentage !== null && inp.percentage !== '';
              const hasAmt = inp.amount !== undefined && inp.amount !== null && inp.amount !== '';
              if (hasPct && hasAmt) {
                const rawPct = Math.max(0, Math.min(100, parseFloat(inp.percentage) || 0));
                const rawAmt = Math.max(0, parseFloat(inp.amount) || 0);
                const pctRounded = parseFloat(rawPct.toFixed(2));
                const amtFromPct = parseFloat(((initialPenalty * pctRounded) / 100).toFixed(2));
                const amtRounded = parseFloat(rawAmt.toFixed(2));
                const roundingTol = Math.max(0.5, initialPenalty * 0.0001);

                if (Math.abs(amtRounded - amtFromPct) <= roundingTol) {
                  amt = Math.min(initialPenalty, amtRounded);
                  if (amt > 0 && Math.abs(amt - initialPenalty) <= 0.05) amt = initialPenalty;
                  pct = initialPenalty > 0 ? parseFloat(((amt / initialPenalty) * 100).toFixed(2)) : 0;
                  if (pct > 100 && amt <= initialPenalty + 0.05) pct = 100;
                } else {
                  pct = pctRounded;
                  amt = amtFromPct;
                  if (pct >= 99.95 && initialPenalty > 0) amt = initialPenalty;
                }
              } else if (hasPct) {
                pct = Math.max(0, Math.min(100, parseFloat(inp.percentage) || 0));
                amt = parseFloat(((initialPenalty * pct) / 100).toFixed(2));
                if (pct >= 99.95 && initialPenalty > 0) amt = initialPenalty;
              } else if (hasAmt) {
                amt = Math.max(0, Math.min(initialPenalty, parseFloat(inp.amount) || 0));
                if (amt > 0 && Math.abs(amt - initialPenalty) <= 0.05) amt = initialPenalty;
                pct = initialPenalty > 0 ? parseFloat(((amt / initialPenalty) * 100).toFixed(2)) : 0;
              }
            }

            if (amt > 0) {
              const walletBal = Math.max(0, await netBalanceHelper(db, p.user, session));
              if (amt > walletBal + 0.01) {
                amt = walletBal;
                pct = initialPenalty > 0 ? parseFloat(((amt / initialPenalty) * 100).toFixed(2)) : 0;
              }
            }

            amt = parseFloat(amt.toFixed(2));
            pct = parseFloat(pct.toFixed(2));
            if (!prevIt || Math.abs((prevIt.amount || 0) - amt) > 0.009 || Math.abs((prevIt.percentage || 0) - pct) > 0.01) {
              changed = true;
            }

            syncedItems.push({
              user_id: p.user,
              user_name: uName,
              role_in_comision: p.role_in_comision,
              initial_penalty: initialPenalty,
              percentage: pct,
              amount: amt,
            });
            syncedTotal += amt;
          }

          syncedTotal = parseFloat(syncedTotal.toFixed(2));

          if (openInst) {
            const updateInstSet = {
              items: syncedItems,
              total_amount: syncedTotal,
              updated_at: now,
            };
            if (changed) {
              updateInstSet.approvals = {
                director: { approved: false, user_id: null, user_name: null, approved_at: null },
                admin: { approved: false, user_id: null, user_name: null, approved_at: null },
              };
            }
            if (openInst.status === 'correction' && (changed || hasBodyInst)) {
              updateInstSet.status = 'pending_approval';
              updateInstSet.correction_comments = null;
            }
            await db.collection('cancellation_installments').updateOne(
              { _id: openInst._id },
              { $set: updateInstSet },
              { session }
            );
          } else {
            const lastInst = await db.collection('cancellation_installments')
              .find({ comision_id: { $in: comIdMatches } }, { session })
              .sort({ installment_number: -1 })
              .limit(1)
              .next();
            const nextNumber = (lastInst?.installment_number || 0) + 1;

            await db.collection('cancellation_installments').insertOne({
              comision_id: new ObjectId(id),
              installment_number: nextNumber,
              status: 'pending_approval',
              items: syncedItems,
              total_amount: syncedTotal,
              approvals: {
                director: { approved: false, user_id: null, user_name: null, approved_at: null },
                admin: { approved: false, user_id: null, user_name: null, approved_at: null },
              },
              approved_at: null,
              applied_wallet_tx_ids: [],
              correction_comments: null,
              correction_by: null,
              correction_by_name: null,
              correction_at: null,
              edit_history: [
                {
                  action: 'created',
                  by_id: new ObjectId(req.user.id),
                  by_name: req.user.name,
                  at: now,
                  changes: syncedItems
                    .filter(i => i.amount > 0)
                    .map(i => ({
                      user_id: i.user_id,
                      user_name: i.user_name,
                      role_in_comision: i.role_in_comision,
                      old_percentage: 0,
                      new_percentage: i.percentage,
                      old_amount: 0,
                      new_amount: i.amount,
                    })),
                  approvals_reset: false,
                  comments: syncedTotal > 0 ? 'Parcialidad definida al editar la cancelación' : 'Parcialidad abierta en 0% al editar la cancelación',
                }
              ],
              created_by: new ObjectId(req.user.id),
              created_by_name: req.user.name,
              created_at: now,
              updated_at: now,
            }, { session });
          }
        }
      }

      // 5. Si la comisión no es cancelación y ya estaba aprobada (en Pendiente Pago o Pagada editada por Desarrollador), reinsertar movimientos de wallet
      const reinsertCredits = !is_cancellation && !effectiveResetVerifications && comision.statusObj && (
        comision.statusObj.order === 5 ||
        (isDevRole && isPaidEdit && (paidEditMode === 'keep_paid' || paidEditMode === 'revert_pending_payment'))
      );
      if (reinsertCredits) {
        const locLabel = location?.text || comision.location?.text || 'Sin ubicación';
        const txs = [];
        for (const p of participanteDocs) {
          const monto = parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString());
          if (monto === 0) continue;
          txs.push({
            user_id: p.user,
            type: 'credit',
            amount: Decimal128.fromString(monto.toFixed(2)),
            concept: 'commission',
            description: `Comisión aprobada - ${locLabel}`,
            debt_id: null,
            comision_id: new ObjectId(id),
            reference_date: origCreditDate,
            created_by: validatedNewOwner || comision.created_by,
            created_at: origCreditDate
          });
          if (isDevRole && isPaidEdit && paidEditMode === 'keep_paid' && monto > 0) {
            txs.push({
              user_id: p.user,
              type: 'debit',
              amount: Decimal128.fromString(monto.toFixed(2)),
              concept: 'payment',
              description: `Retiro por comisión pagada - ${locLabel}`,
              debt_id: null,
              comision_id: new ObjectId(id),
              reference_date: origPayDate,
              created_by: new ObjectId(req.user.id),
              created_at: origPayDate
            });
          }
        }

        if (txs.length > 0) {
          await db.collection('walletTransactions').insertMany(txs, { session });
        }
      }
    });

    if (isDevRole && (isPaidEdit || validatedNewOwner || silentEdit || (audit_reason && String(audit_reason).trim()))) {
      await recordDevAudit(db, {
        actor: req.user,
        action: 'dev_edit_commission',
        target_type: 'comision',
        target_id: new ObjectId(id),
        reason: String(audit_reason || 'Edición avanzada por Desarrollador').trim(),
        before: { status: comision.statusObj?.name, total_commission: comision.total_commission, created_by: comision.created_by, participantes: oldParticipantes },
        after: { finalStatus, total_commission, paid_edit_mode: paidEditMode, created_by: validatedNewOwner || comision.created_by, silent: silentEdit },
      });
    }

    // ── 6. Notificar los cambios ──────────────────────────────────────────────
    // La edición ya se guardó: si falla el aviso, no se reporta como error.
    if (!silentEdit) {
      try {
        await notificarEdicion(db, req.app.locals.mongoClient, {
          antes: comision,
          despues: {
            company, development, location, concept, commission_type, sale_price,
            client_name, operation_date, is_cancellation, penalty_target,
          },
          partsAntes: oldParticipantes,
          partsDespues: participanteDocs,
          reinicio: effectiveResetVerifications,
          editor: req.user,
          now,
        });
      } catch (notifError) {
        console.error('[PATCH /api/comisiones/editar] No se pudo notificar la edición:', notifError);
      }
    }

    return res.status(200).json({
      success: true,
      data: { comision_id: id, total_commission, participantes: participanteDocs.length },
      message: (!effectiveResetVerifications)
        ? 'Comisión actualizada.'
        : 'Comisión actualizada. Estatus y verificaciones han sido reiniciados.',
      error: null,
    });

  } catch (error) {
    if (error instanceof ComisionModificadaError) {
      return res.status(409).json({
        success: false, data: null,
        message: 'La comisión cambió mientras la editabas (por ejemplo, fue verificada o aprobada). No se guardó nada; recarga la página y vuelve a intentarlo.',
        error: null,
      });
    }
    console.error('[PATCH /api/comisiones/:id]', error);
    return res.status(500).json({
      success: false, data: null,
      message: 'Error al actualizar la comisión', error: error.message,
    });
  }
});

// ── Endpoints de Soporte Avanzado (SOLO DESARROLLADOR) ───────────────────────

// GET /api/comisiones/dev-audit-logs
router.get('/dev-audit-logs', authenticate, authorize(['Desarrollador']), async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  try {
    const filter = {};
    if (req.query.target_id && ObjectId.isValid(req.query.target_id)) {
      filter.target_id = new ObjectId(req.query.target_id);
    }
    if (req.query.action) {
      filter.action = String(req.query.action);
    }
    const logs = await db.collection('dev_audit_logs')
      .find(filter)
      .sort({ created_at: -1 })
      .limit(60)
      .toArray();
    return res.status(200).json({ success: true, data: logs });
  } catch (error) {
    console.error('[GET /api/comisiones/dev-audit-logs]', error);
    return res.status(500).json({ success: false, message: 'Error al consultar bitácora', error: error.message });
  }
});

// GET /api/comisiones/:id/dev-impact
router.get('/:id/dev-impact', authenticate, authorize(['Desarrollador']), async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de comisión inválido.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const idMatches = getIdMatches(comisionId);
    const comision = await db.collection('comisiones-ubicaciones').aggregate([
      { $match: { _id: comisionId } },
      { $lookup: { from: 'estatus', localField: 'status', foreignField: '_id', as: 'status' } },
      { $unwind: { path: '$status', preserveNullAndEmptyArrays: true } },
    ]).next();
    if (!comision) {
      return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    }

    const [participantes, debts, installments] = await Promise.all([
      db.collection('comisiones-participantes').find({ comision_id: comisionId }).project({ _id: 1 }).toArray(),
      db.collection('debts').find({ comision_id: { $in: idMatches } }).project({ _id: 1, total_amount: 1 }).toArray(),
      db.collection('cancellation_installments').find({ comision_id: { $in: idMatches } }).project({ _id: 1, installment_number: 1, status: 1, approved_at: 1, total_amount: 1 }).toArray(),
    ]);
    const debtIds = debts.map(d => d._id);
    const instIds = installments.map(i => i._id);
    const txOr = [{ comision_id: { $in: idMatches } }];
    if (debtIds.length) txOr.push({ debt_id: { $in: debtIds } });
    if (instIds.length) txOr.push({ installment_id: { $in: instIds } });
    const walletTxs = await db.collection('walletTransactions').find({ $or: txOr }).project({ _id: 1, type: 1, concept: 1, amount: 1, created_at: 1 }).toArray();
    const paymentTx = walletTxs.find(t => t.type === 'debit' && t.concept === 'payment' && !t.debt_id);

    return res.status(200).json({
      success: true,
      data: {
        comision_id: comisionId,
        location: comision.location?.text || 'Sin ubicación',
        status: comision.status?.name || '—',
        status_order: comision.status?.order ?? null,
        is_cancellation: Boolean(comision.is_cancellation),
        created_by: comision.created_by,
        operation_date: comision.operation_date,
        register_date: comision.register_date,
        payment_date: paymentTx?.created_at || null,
        counts: {
          participantes: participantes.length,
          debts: debts.length,
          installments: installments.length,
          wallet_transactions: walletTxs.length,
        },
        installments: installments.map(i => ({
          _id: i._id,
          installment_number: i.installment_number,
          status: i.status,
          approved_at: i.approved_at || null,
          total_amount: Number(i.total_amount) || 0,
        })),
      },
    });
  } catch (error) {
    console.error('[GET /api/comisiones/:id/dev-impact]', error);
    return res.status(500).json({ success: false, message: 'Error al calcular impacto', error: error.message });
  }
});

// PATCH /api/comisiones/:id/dev-status
router.patch('/:id/dev-status', authenticate, authorize(['Desarrollador']), async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de comisión inválido.' });
    }
    const targetOrder = Number(req.body?.target_order);
    const reason = String(req.body?.reason || '').trim();
    const silent = Boolean(req.body?.silent);
    if (![1, 3, 5, 7, 8].includes(targetOrder)) {
      return res.status(400).json({ success: false, message: 'Estatus destino inválido (usa 1, 3, 5, 7 u 8).' });
    }
    if (reason.length < 3) {
      return res.status(400).json({ success: false, message: 'Debes indicar un motivo de al menos 3 caracteres.' });
    }

    const comisionId = new ObjectId(req.params.id);
    const idMatches = getIdMatches(comisionId);
    const comision = await db.collection('comisiones-ubicaciones').aggregate([
      { $match: { _id: comisionId } },
      { $lookup: { from: 'estatus', localField: 'status', foreignField: '_id', as: 'statusObj' } },
      { $unwind: { path: '$statusObj', preserveNullAndEmptyArrays: true } },
    ]).next();
    if (!comision) return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });

    const statusDestino = await db.collection('estatus').findOne({ order: targetOrder });
    if (!statusDestino) return res.status(500).json({ success: false, message: 'No se encontró el estatus destino.' });

    const now = new Date();
    const oldOrder = comision.statusObj?.order ?? 0;
    const locText = comision.location?.text || 'Sin ubicación';

    await runInTransaction(client, async (session) => {
      const partSet = { status: statusDestino._id, updated_at: now };
      if (targetOrder === 1 || targetOrder === 7) partSet.verification = false;
      else if (targetOrder === 3 || targetOrder === 5) partSet.verification = true;

      await db.collection('comisiones-ubicaciones').updateOne(
        { _id: comisionId },
        { $set: { status: statusDestino._id, correction_comments: targetOrder === 7 ? reason : null, updated_at: now } },
        { session }
      );
      await db.collection('comisiones-participantes').updateMany(
        { comision_id: comisionId },
        { $set: partSet },
        { session }
      );

      // Si sale de Pendiente Pago / Pagada hacia un estatus previo o Cancelada, limpiar wallet/debts
      if ([1, 3, 7, 8].includes(targetOrder) && [5, 6].includes(oldOrder)) {
        const oldDebts = await db.collection('debts').find({ comision_id: { $in: idMatches } }, { session }).toArray();
        const debtIds = oldDebts.map(d => d._id);
        const txOr = [{ comision_id: { $in: idMatches } }];
        if (debtIds.length) txOr.push({ debt_id: { $in: debtIds } });
        await db.collection('walletTransactions').deleteMany({ $or: txOr }, { session });
        await db.collection('debts').deleteMany({ comision_id: { $in: idMatches } }, { session });
        if (comision.is_cancellation) {
          await db.collection('cancellation_installments').updateMany(
            { comision_id: { $in: idMatches }, status: 'approved' },
            { $set: { status: 'pending_approval', approved_at: null, applied_wallet_tx_ids: [], 'approvals.director.approved': false, 'approvals.admin.approved': false, updated_at: now } },
            { session }
          );
        }
      }

      // Si pasa de Pagada a Pendiente Pago, revertir pagos de wallet / restaurar deudas
      if (targetOrder === 5 && oldOrder === 6) {
        await db.collection('walletTransactions').deleteMany({ comision_id: { $in: idMatches }, type: 'debit', concept: 'payment' }, { session });
        if (comision.is_cancellation) {
          const debtsToRestore = await db.collection('debts').find({ comision_id: { $in: idMatches } }, { session }).toArray();
          for (const d of debtsToRestore) {
            await db.collection('debts').updateOne(
              { _id: d._id },
              { $set: { remaining_balance: d.total_amount, status: 'active', updated_at: now } },
              { session }
            );
          }
          await db.collection('cancellation_installments').updateMany(
            { comision_id: { $in: idMatches } },
            { $set: { status: 'reverted', applied_wallet_tx_ids: [], updated_at: now } },
            { session }
          );
        }
      }

      // Si pasa de un estatus previo hacia Pendiente Pago, asegurar créditos o deudas
      if (targetOrder === 5 && ![5, 6].includes(oldOrder)) {
        const parts = await db.collection('comisiones-participantes').find({ comision_id: comisionId }, { session }).toArray();
        if (!comision.is_cancellation) {
          const existingCredits = await db.collection('walletTransactions').find({ comision_id: comisionId, type: 'credit', concept: 'commission' }, { session }).project({ user_id: 1 }).toArray();
          const creditedSet = new Set(existingCredits.map(t => t.user_id.toString()));
          const txs = parts
            .filter(p => !creditedSet.has(p.user.toString()))
            .map(p => ({
              user_id: p.user,
              type: 'credit',
              amount: Decimal128.fromString(Math.abs(parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString())).toFixed(2)),
              concept: 'commission',
              description: `Comisión aprobada - ${locText}`,
              debt_id: null,
              comision_id: comisionId,
              reference_date: now,
              created_by: new ObjectId(req.user.id),
              created_at: now,
            }))
            .filter(t => parseFloat(t.amount.toString()) > 0);
          if (txs.length) await db.collection('walletTransactions').insertMany(txs, { session });
        } else if (comision.penalty_target === 'miembros') {
          const existingDebts = await db.collection('debts').find({ comision_id: comisionId }, { session }).project({ user_id: 1 }).toArray();
          const debtedSet = new Set(existingDebts.map(d => d.user_id.toString()));
          const debtsToInsert = parts
            .filter(p => !debtedSet.has(p.user.toString()))
            .filter(p => parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()) < 0)
            .map(p => {
              const absAmount = Math.abs(parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()));
              return {
                user_id: p.user,
                comision_id: comisionId,
                type: 'penalty',
                description: `Penalización por cancelación - ${locText}`,
                total_amount: toDecimal(absAmount.toFixed(2)),
                remaining_balance: toDecimal(absAmount.toFixed(2)),
                status: 'active',
                created_by: new ObjectId(req.user.id),
                created_at: now,
                updated_at: now,
              };
            })
            .filter(d => parseFloat(d.total_amount.toString()) > 0);
          if (debtsToInsert.length) await db.collection('debts').insertMany(debtsToInsert, { session });
        }
      }

      await recordDevAudit(db, {
        actor: req.user,
        action: 'dev_change_status',
        target_type: 'comision',
        target_id: comisionId,
        reason,
        before: { status: comision.statusObj?.name, order: oldOrder },
        after: { status: statusDestino.name, order: targetOrder, silent },
        session,
      });
    });

    if (!silent) {
      const parts = await db.collection('comisiones-participantes').find({ comision_id: comisionId }).project({ user: 1 }).toArray();
      await notify(db, parts.map(p => p.user),
        `El estatus de la comisión ${locText} fue actualizado manualmente a "${statusDestino.name}".`,
        now, enlaceComision(comisionId));
    }

    return res.status(200).json({
      success: true,
      message: `Estatus actualizado a "${statusDestino.name}".`,
      data: { nuevo_status: statusDestino.name, order: targetOrder },
    });
  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/dev-status]', error);
    return res.status(500).json({ success: false, message: 'Error al cambiar estatus', error: error.message });
  }
});

// PATCH /api/comisiones/:id/dev-dates
router.patch('/:id/dev-dates', authenticate, authorize(['Desarrollador']), async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de comisión inválido.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const idMatches = getIdMatches(comisionId);
    const { operation_date, register_date, payment_date, installment_id, approved_at, reason } = req.body || {};
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ success: false, message: 'Debes indicar un motivo de al menos 3 caracteres.' });
    }

    const comision = await db.collection('comisiones-ubicaciones').findOne({ _id: comisionId });
    if (!comision) return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });

    const ubiSet = {};
    const after = {};
    const parseDate = (val) => {
      if (!val) return null;
      const d = new Date(val.length === 10 ? `${val}T12:00:00.000Z` : val);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    if (operation_date) {
      const d = parseDate(operation_date);
      if (!d) return res.status(400).json({ success: false, message: 'operation_date inválida.' });
      ubiSet.operation_date = d;
      after.operation_date = d;
    }
    if (register_date) {
      const d = parseDate(register_date);
      if (!d) return res.status(400).json({ success: false, message: 'register_date inválida.' });
      ubiSet.register_date = d;
      after.register_date = d;
    }
    if (Object.keys(ubiSet).length > 0) {
      ubiSet.updated_at = new Date();
      await db.collection('comisiones-ubicaciones').updateOne({ _id: comisionId }, { $set: ubiSet });
    }

    if (payment_date) {
      const d = parseDate(payment_date);
      if (!d) return res.status(400).json({ success: false, message: 'payment_date inválida.' });
      await db.collection('walletTransactions').updateMany(
        { comision_id: { $in: idMatches }, type: 'debit', concept: 'payment', debt_id: null },
        { $set: { created_at: d, reference_date: d } }
      );
      after.payment_date = d;
    }

    if (installment_id && approved_at) {
      if (!ObjectId.isValid(installment_id)) {
        return res.status(400).json({ success: false, message: 'ID de parcialidad inválido.' });
      }
      const d = parseDate(approved_at);
      if (!d) return res.status(400).json({ success: false, message: 'approved_at inválida.' });
      const instOid = new ObjectId(installment_id);
      await db.collection('cancellation_installments').updateOne(
        { _id: instOid, comision_id: { $in: idMatches } },
        { $set: { approved_at: d, updated_at: new Date() } }
      );
      await db.collection('walletTransactions').updateMany(
        { installment_id: instOid },
        { $set: { created_at: d, reference_date: d } }
      );
      after.installment_id = installment_id;
      after.approved_at = d;
    }

    await recordDevAudit(db, {
      actor: req.user,
      action: 'dev_adjust_dates',
      target_type: 'comision',
      target_id: comisionId,
      reason: cleanReason,
      before: { operation_date: comision.operation_date, register_date: comision.register_date },
      after,
    });

    return res.status(200).json({ success: true, message: 'Fechas actualizadas correctamente.', data: after });
  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/dev-dates]', error);
    return res.status(500).json({ success: false, message: 'Error al ajustar fechas', error: error.message });
  }
});

// PATCH /api/comisiones/:id/dev-owner
router.patch('/:id/dev-owner', authenticate, authorize(['Desarrollador']), async (req, res) => {
  const db = req.app.locals.mongoClient.db(DB_NAME);
  try {
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.body?.created_by)) {
      return res.status(400).json({ success: false, message: 'IDs inválidos.' });
    }
    const cleanReason = String(req.body?.reason || '').trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ success: false, message: 'Debes indicar un motivo de al menos 3 caracteres.' });
    }
    const comisionId = new ObjectId(req.params.id);
    const newOwnerId = new ObjectId(req.body.created_by);
    const [comision, newOwner] = await Promise.all([
      db.collection('comisiones-ubicaciones').findOne({ _id: comisionId }),
      db.collection('usuarios').findOne({ _id: newOwnerId }, { projection: { _id: 1, name: 1 } }),
    ]);
    if (!comision) return res.status(404).json({ success: false, message: 'Comisión no encontrada.' });
    if (!newOwner) return res.status(404).json({ success: false, message: 'Usuario destino no encontrado.' });

    await db.collection('comisiones-ubicaciones').updateOne(
      { _id: comisionId },
      { $set: { created_by: newOwnerId, updated_at: new Date() } }
    );
    await recordDevAudit(db, {
      actor: req.user,
      action: 'dev_reassign_owner',
      target_type: 'comision',
      target_id: comisionId,
      reason: cleanReason,
      before: { created_by: comision.created_by },
      after: { created_by: newOwnerId, owner_name: newOwner.name },
    });

    return res.status(200).json({
      success: true,
      message: `Creador reasignado a ${newOwner.name}.`,
      data: { created_by: newOwnerId, name: newOwner.name },
    });
  } catch (error) {
    console.error('[PATCH /api/comisiones/:id/dev-owner]', error);
    return res.status(500).json({ success: false, message: 'Error al reasignar creador', error: error.message });
  }
});

/**
 * GET /api/comisiones/:id
 */
router.get('/obtener/:id', authenticate, async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const { id } = req.params;

    // ── Validar ObjectId ──────────────────────────────────────────────────
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'El parámetro id no es un ObjectId válido',
        data: null,
        error: null,
      });
    }

    // ── 1. Traer la ubicación ─────────────────────────────────────────────
    const ubicacion = await db.collection('comisiones-ubicaciones').aggregate([
      {
        $match: { _id: new ObjectId(id) },
      },

      // Populate status
      {
        $lookup: {
          from: 'estatus',
          localField: 'status',
          foreignField: '_id',
          as: 'status',
        },
      },
      { $unwind: { path: '$status', preserveNullAndEmptyArrays: true } },

      // Populate created_by
      {
        $lookup: {
          from: 'usuarios',
          localField: 'created_by',
          foreignField: '_id',
          as: 'created_by',
          pipeline: [
            { $project: { password: 0 } },
          ],
        },
      },
      { $unwind: { path: '$created_by', preserveNullAndEmptyArrays: true } },

    ]).next();

    if (!ubicacion) {
      return res.status(404).json({
        success: false,
        message: 'Comisión no encontrada',
        data: null,
        error: null,
      });
    }

    // ── 2. Traer participantes ────────────────────────────────────────────
    const participantes = await db.collection('comisiones-participantes').aggregate([
      {
        $match: { comision_id: new ObjectId(id) },
      },

      // Populate user
      {
        $lookup: {
          from: 'usuarios',
          localField: 'user',
          foreignField: '_id',
          as: 'user',
          pipeline: [
            { $project: { name: 1, username: 1, picture: 1 } },
          ],
        },
      },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },

      // Populate status
      {
        $lookup: {
          from: 'estatus',
          localField: 'status',
          foreignField: '_id',
          as: 'status',
        },
      },
      { $unwind: { path: '$status', preserveNullAndEmptyArrays: true } },

    ]).toArray();

    // ── 3. Separar asesores y gerentes (mismo formato que al crear) ───────
    const roleName = req.user.roleName;
    const includeGerentes = !['Asesor'].includes(roleName);
    const includeDirector = ['Director', 'Administrador'].includes(roleName);

    const participants = {
      advisors: participantes
        .filter(p => p.role_in_comision === 'asesor')
        .map(({ role_in_comision, ...p }) => p),
      managers: includeGerentes
        ? participantes
          .filter(p => p.role_in_comision === 'gerente')
          .map(({ role_in_comision, ...p }) => p)
        : undefined,
      director: includeDirector
        ? (participantes.find(p => p.role_in_comision === 'director') || null)
        : undefined,
    };

    const visibleParticipants = [
      ...participants.advisors,
      ...(participants.managers || []),
      ...(participants.director ? [participants.director] : []),
    ];
    if (!includeDirector) {
      ubicacion.total_commission = visibleParticipants.reduce(
        (sum, p) => sum + parseFloat((p.adjusted_commission ?? p.commission_amount ?? 0).toString()),
        0
      );
    }

    let initial_installment = null;
    if (ubicacion.is_cancellation && ubicacion.penalty_target === 'miembros') {
      const inst = await db.collection('cancellation_installments')
        .find({ comision_id: { $in: getIdMatches(new ObjectId(id)) }, status: { $ne: 'reverted' } })
        .sort({ installment_number: 1 })
        .limit(1)
        .next();
      if (inst) {
        initial_installment = filterInstallmentByRole(inst, roleName);
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Comisión encontrada',
      data: {
        comision: {
          ...ubicacion,
          participants,
          initial_installment,
        },
      },
      error: null,
    });

  } catch (error) {
    console.error('[GET /api/comisiones/:id]', error);
    return res.status(500).json({
      success: false,
      message: 'Error en el servidor',
      data: null,
      error: error.message,
    });
  }
});

// DELETE /api/comisiones/eliminar/:id
router.delete('/eliminar/:id', authenticate, async (req, res) => {
  const client = req.app.locals.mongoClient;
  const db = client.db(DB_NAME);
  const userId = new ObjectId(req.user.id);
  const isDevRole = isDeveloper(req.user);
  const { id } = req.params;

  if (!ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false, data: null,
      message: 'ID de comisión no válido', error: null,
    });
  }

  try {
    const comisionId = new ObjectId(id);
    const idMatches = getIdMatches(comisionId);

    // ── 1. Verificar que existe y permisos ────────────────────────────────────
    const comision = await db
      .collection('comisiones-ubicaciones')
      .findOne({ _id: comisionId });

    if (!comision) {
      return res.status(404).json({
        success: false, data: null,
        message: 'Comisión no encontrada', error: null,
      });
    }

    if (!isDevRole && comision.created_by.toString() !== userId.toString()) {
      return res.status(403).json({
        success: false, data: null,
        message: 'Solo el creador puede eliminar esta comisión', error: null,
      });
    }

    // ── 2. No-Desarrollador: solo en Pendiente Verificacion o Cancelada ───────
    const statusActual = await db
      .collection('estatus')
      .findOne({ _id: comision.status });

    if (!isDevRole && statusActual?.order !== 1 && statusActual?.name !== 'Cancelada') {
      return res.status(400).json({
        success: false, data: null,
        message: `No se puede eliminar una comisión en estatus "${statusActual?.name}"`,
        error: null,
      });
    }

    const reason = String(req.body?.reason ?? req.query?.reason ?? '').trim();
    const silent = isDevRole && (req.body?.silent === true || req.query?.silent === 'true');
    if (isDevRole && reason.length < 3) {
      return res.status(400).json({
        success: false, data: null,
        message: 'Debes indicar un motivo de al menos 3 caracteres para eliminar la comisión.',
        error: null,
      });
    }

    const participantes = await db.collection('comisiones-participantes')
      .find({ comision_id: comisionId }).toArray();

    // ── 3. Eliminación en cascada y transacción ───────────────────────────────
    let deletedCounts = { participantes: 0, debts: 0, installments: 0, wallet_transactions: 0 };

    await runInTransaction(client, async (session) => {
      if (isDevRole) {
        const debts = await db.collection('debts').find({ comision_id: { $in: idMatches } }, { session }).toArray();
        const installments = await db.collection('cancellation_installments').find({ comision_id: { $in: idMatches } }, { session }).toArray();
        const debtIds = debts.map(d => d._id);
        const instIds = installments.map(i => i._id);
        const txOr = [{ comision_id: { $in: idMatches } }];
        if (debtIds.length) txOr.push({ debt_id: { $in: debtIds } });
        if (instIds.length) txOr.push({ installment_id: { $in: instIds } });
        const walletTxs = await db.collection('walletTransactions').find({ $or: txOr }, { session }).toArray();

        await recordDevAudit(db, {
          actor: req.user,
          action: 'delete_commission_cascade',
          target_type: 'comision',
          target_id: comisionId,
          reason,
          before: { comision, status: statusActual, participantes, debts, installments, wallet_transactions: walletTxs },
          after: null,
          session,
        });

        const [txDel, debtDel, instDel, partDel] = await Promise.all([
          db.collection('walletTransactions').deleteMany({ $or: txOr }, { session }),
          db.collection('debts').deleteMany({ comision_id: { $in: idMatches } }, { session }),
          db.collection('cancellation_installments').deleteMany({ comision_id: { $in: idMatches } }, { session }),
          db.collection('comisiones-participantes').deleteMany({ comision_id: comisionId }, { session }),
        ]);
        await db.collection('comisiones-ubicaciones').deleteOne({ _id: comisionId }, { session });

        deletedCounts = {
          participantes: partDel.deletedCount,
          debts: debtDel.deletedCount,
          installments: instDel.deletedCount,
          wallet_transactions: txDel.deletedCount,
        };
      } else {
        const [partDel, instDel] = await Promise.all([
          db.collection('comisiones-participantes').deleteMany({ comision_id: comisionId }, { session }),
          db.collection('cancellation_installments').deleteMany({ comision_id: { $in: idMatches } }, { session }),
        ]);
        await db.collection('comisiones-ubicaciones').deleteOne({ _id: comisionId }, { session });
        deletedCounts = {
          participantes: partDel.deletedCount,
          debts: 0,
          installments: instDel.deletedCount,
          wallet_transactions: 0,
        };
      }
    });

    // La comisión ya se eliminó: si falla el aviso, no se reporta como error.
    if (!silent) {
      try {
        await notify(db, excluirUsuarios(participantes.map(p => p.user), [userId]),
          `${req.user.name} eliminó la comisión de ${nombreComision(comision)}.`);
      } catch (notifError) {
        console.error('[DELETE /api/comisiones/eliminar] No se pudo notificar:', notifError);
      }
    }

    return res.status(200).json({
      success: true,
      data: { comision_id: id, deleted: deletedCounts },
      message: isDevRole
        ? `Comisión eliminada en cascada (${deletedCounts.wallet_transactions} mov. cartera, ${deletedCounts.debts} deuda(s), ${deletedCounts.installments} parc.).`
        : 'Comisión eliminada correctamente',
      error: null,
    });

  } catch (error) {
    console.error('[DELETE /api/comisiones/eliminar/:id]', error);
    return res.status(500).json({
      success: false, data: null,
      message: 'Error al eliminar la comisión', error: error.message,
    });
  }
});

/**
 * DELETE /api/comisiones/:id
 */
// router.delete('/:id', authenticate, async (req, res) => {
//   const client = req.app.locals.mongoClient;
//   const db     = client.db(DB_NAME);
//   const { id } = req.params;

//   // ── Validar ObjectId ────────────────────────────────────────────────────
//   if (!ObjectId.isValid(id)) {
//     return res.status(400).json({
//       success: false,
//       message: 'El parámetro id no es un ObjectId válido',
//       data:    null,
//       error:   null,
//     });
//   }

//   // ── Iniciar sesión para transacción ────────────────────────────────────
//   const session = client.startSession();

//   try {
//     const comisionId = new ObjectId(id);

//     // ── Verificar que la comisión existe ────────────────────────────────
//     const ubicacion = await db
//       .collection('comisiones-ubicaciones')
//       .findOne({ _id: comisionId }, { session });

//     if (!ubicacion) {
//       return res.status(404).json({
//         success: false,
//         message: 'Comisión no encontrada',
//         data:    null,
//         error:   null,
//       });
//     }

//     // ── Obtener participantes para borrar sus notificaciones ────────────
//     const participantes = await db
//       .collection('comisiones-participantes')
//       .find({ comision_id: comisionId }, { session })
//       .toArray();

//     const userIds = [...new Set(participantes.map(p => p.user.toString()))]
//       .map(uid => new ObjectId(uid));

//     // ── Ejecutar borrado en transacción ─────────────────────────────────
//     await session.withTransaction(async () => {

//       // 1. Eliminar participantes
//       const { deletedCount: participantesEliminados } = await db
//         .collection('comisiones-participantes')
//         .deleteMany({ comision_id: comisionId }, { session });

//       // 2. Eliminar notificaciones relacionadas
//       // Notificaciones que mencionen la ubicación de esta comisión
//       const { deletedCount: notificacionesEliminadas } = await db
//         .collection('notificaciones')
//         .deleteMany({
//           usuario_id: { $in: userIds },
//           descripcion: { $regex: ubicacion.location.text, $options: 'i' },
//         }, { session });

//       // 3. Eliminar la ubicación
//       await db
//         .collection('comisiones-ubicaciones')
//         .deleteOne({ _id: comisionId }, { session });

//     });

//     return res.status(200).json({
//       success: true,
//       message: `Comisión '${ubicacion.location.text}' eliminada correctamente`,
//       data: {
//         comision_id:   comisionId,
//         location:      ubicacion.location.text,
//         commission_type: ubicacion.commission_type,
//       },
//       error: null,
//     });

//   } catch (error) {
//     console.error('[DELETE /api/comisiones/:id]', error);
//     return res.status(500).json({
//       success: false,
//       message: 'Error al eliminar la comisión',
//       data:    null,
//       error:   error.message,
//     });
//   } finally {
//     await session.endSession();
//   }
// });







// // ─────────────────────────────────────────────────────────────────────────────
// // GET /api/comisiones
// // Retorna participantes con datos de ubicación aplanados
// // ─────────────────────────────────────────────────────────────────────────────
// router.get('/', authenticate, async (req, res) => {
//   const db = req.app.locals.mongoClient.db(DB_NAME);

//   try {
//     const filas = await db
//       .collection('comisiones-participantes')
//       .aggregate([
//         // ── Datos de la ubicación ────────────────────────────────────────────
//         {
//           $lookup: {
//             from:         'comisiones-ubicaciones',
//             localField:   'comision_id',
//             foreignField: '_id',
//             as:           'ubicacion',
//           },
//         },
//         { $unwind: '$ubicacion' },

//         // ── Datos del participante (usuario) ─────────────────────────────────
//         {
//           $lookup: {
//             from:         'usuarios',
//             localField:   'user',
//             foreignField: '_id',
//             as:           'usuario',
//             pipeline: [
//               { $project: { name: 1, username: 1, picture: 1 } },
//             ],
//           },
//         },
//         { $unwind: '$usuario' },

//         // ── Estatus del participante ──────────────────────────────────────────
//         {
//           $lookup: {
//             from:         'estatus',
//             localField:   'status',
//             foreignField: '_id',
//             as:           'status',
//           },
//         },
//         { $unwind: { path: '$status', preserveNullAndEmptyArrays: true } },

//         // ── Aplanar todo en un solo documento ────────────────────────────────
//         {
//           $project: {
//             // — identificadores clave —
//             _id:                 1,          // ID del participante (para PATCH de estatus)
//             comision_id:         1,

//             // — datos de ubicación —
//             company:             '$ubicacion.company',
//             development:         '$ubicacion.development',
//             location:            '$ubicacion.location',
//             concept:             '$ubicacion.concept',
//             commission_type:     '$ubicacion.commission_type',
//             sale_price:          '$ubicacion.sale_price',
//             total_commission:    '$ubicacion.total_commission',
//             client_name:         '$ubicacion.client_name',
//             operation_date:      '$ubicacion.operation_date',
//             register_date:       '$ubicacion.register_date',

//             // — datos del participante —
//             usuario:             1,
//             role_in_comision:    1,
//             percentage:          1,
//             commission_amount:   1,
//             adjusted_commission: 1,
//             verification:        1,
//             correction_comments: 1,

//             // — estatus del participante (el que se modifica) —
//             status:              1,

//             created_at:          1,
//             updated_at:          1,
//           },
//         },

//         { $sort: { 'ubicacion.created_at': -1, role_in_comision: 1 } },
//       ])
//       .toArray();

//     return res.status(200).json({
//       success: true,
//       data:    { filas, total: filas.length },
//       message: 'Comisiones obtenidas correctamente',
//       error:   null,
//     });

//   } catch (error) {
//     console.error('[GET /api/comisiones]', error);
//     return res.status(500).json({
//       success: false,
//       data:    null,
//       message: 'Error al obtener las comisiones',
//       error:   error.message,
//     });
//   }
// });


// // ─────────────────────────────────────────────────────────────────────────────
// // GET /api/comisiones/mis-comisiones
// // Mismo formato pero solo filas donde el usuario es participante
// // ─────────────────────────────────────────────────────────────────────────────
// router.get('/mis-comisiones', authenticate, async (req, res) => {
//   const db     = req.app.locals.mongoClient.db(DB_NAME);
//   const userId = new ObjectId(req.user.id);

//   try {
//     const filas = await db
//       .collection('comisiones-participantes')
//       .aggregate([
//         // ── Solo filas del usuario autenticado ───────────────────────────────
//         { $match: { user: userId } },

//         // ── Datos de la ubicación ────────────────────────────────────────────
//         {
//           $lookup: {
//             from:         'comisiones-ubicaciones',
//             localField:   'comision_id',
//             foreignField: '_id',
//             as:           'ubicacion',
//           },
//         },
//         { $unwind: '$ubicacion' },

//         // ── Datos del participante (usuario) ─────────────────────────────────
//         {
//           $lookup: {
//             from:         'usuarios',
//             localField:   'user',
//             foreignField: '_id',
//             as:           'usuario',
//             pipeline: [
//               { $project: { name: 1, username: 1, picture: 1 } },
//             ],
//           },
//         },
//         { $unwind: '$usuario' },

//         // ── Estatus del participante ──────────────────────────────────────────
//         {
//           $lookup: {
//             from:         'estatus',
//             localField:   'status',
//             foreignField: '_id',
//             as:           'status',
//           },
//         },
//         { $unwind: { path: '$status', preserveNullAndEmptyArrays: true } },

//         // ── Aplanar ───────────────────────────────────────────────────────────
//         {
//           $project: {
//             _id:                 1,
//             comision_id:         1,
//             company:             '$ubicacion.company',
//             development:         '$ubicacion.development',
//             location:            '$ubicacion.location',
//             concept:             '$ubicacion.concept',
//             commission_type:     '$ubicacion.commission_type',
//             sale_price:          '$ubicacion.sale_price',
//             total_commission:    '$ubicacion.total_commission',
//             client_name:         '$ubicacion.client_name',
//             operation_date:      '$ubicacion.operation_date',
//             register_date:       '$ubicacion.register_date',
//             usuario:             1,
//             role_in_comision:    1,
//             percentage:          1,
//             commission_amount:   1,
//             adjusted_commission: 1,
//             verification:        1,
//             correction_comments: 1,
//             status:              1,
//             created_at:          1,
//             updated_at:          1,
//           },
//         },

//         { $sort: { created_at: -1 } },
//       ])
//       .toArray();

//     return res.status(200).json({
//       success: true,
//       data:    { filas, total: filas.length },
//       message: 'Mis comisiones obtenidas correctamente',
//       error:   null,
//     });

//   } catch (error) {
//     console.error('[GET /api/comisiones/mis-comisiones]', error);
//     return res.status(500).json({
//       success: false,
//       data:    null,
//       message: 'Error al obtener mis comisiones',
//       error:   error.message,
//     });
//   }
// });

// // ─────────────────────────────────────────────────────────────────────────────
// // PATCH /api/comisiones/participantes/:id
// // Actualiza el estatus de un participante
// // ─────────────────────────────────────────────────────────────────────────────
// router.patch('/participantes/:id', authenticate, async (req, res) => {
//   const db  = req.app.locals.mongoClient.db(DB_NAME);
//   const { id } = req.params;
//   const { statusOrder } = req.body;

//   // ── 1. Validaciones ─────────────────────────────────────────────────────────
//   if (!ObjectId.isValid(id)) {
//     return res.status(400).json({
//       success: false,
//       data:    null,
//       message: 'ID de participante no válido',
//       error:   null,
//     });
//   }

//   if (statusOrder === undefined || statusOrder === null) {
//     return res.status(400).json({
//       success: false,
//       data:    null,
//       message: 'El campo statusOrder es requerido',
//       error:   null,
//     });
//   }

//   try {
//     // ── 2. Resolver ObjectId del estatus desde su order ──────────────────────
//     const estatus = await db.collection('estatus').findOne({ order: Number(statusOrder) });

//     if (!estatus) {
//       return res.status(404).json({
//         success: false,
//         data:    null,
//         message: `No existe un estatus con order: ${statusOrder}`,
//         error:   null,
//       });
//     }

//     // ── 3. Verificar que el participante existe ───────────────────────────────
//     const participante = await db
//       .collection('comisiones-participantes')
//       .findOne({ _id: new ObjectId(id) });

//     if (!participante) {
//       return res.status(404).json({
//         success: false,
//         data:    null,
//         message: 'Participante no encontrado',
//         error:   null,
//       });
//     }

//     // ── 4. Validar transición de estatus permitida ───────────────────────────
//     const statusActual = await db
//       .collection('estatus')
//       .findOne({ _id: participante.status });

//     const transicionesPermitidas = {
//       Director:       { desde: [1, 2], hacia: [2, 4] },  // Verifica y Aprueba
//       Administrador:  { desde: [5],    hacia: [6] },      // Marca pagada
//     };

//     const roleName = req.user.roleName;
//     const reglas   = transicionesPermitidas[roleName];

//     if (reglas) {
//       const desdeOk = reglas.desde.includes(statusActual?.order);
//       const haciaOk = reglas.hacia.includes(Number(statusOrder));

//       if (!desdeOk || !haciaOk) {
//         return res.status(403).json({
//           success: false,
//           data:    null,
//           message: `El rol ${roleName} no puede cambiar de "${statusActual?.name}" a "${estatus.name}"`,
//           error:   null,
//         });
//       }
//     }

//     // ── 5. Actualizar ─────────────────────────────────────────────────────────
//     await db.collection('comisiones-participantes').updateOne(
//       { _id: new ObjectId(id) },
//       {
//         $set: {
//           status:     estatus._id,
//           updated_at: new Date(),
//         },
//       }
//     );

//     // ── 6. Notificar al participante ──────────────────────────────────────────
//     await db.collection('notificaciones').insertOne({
//       usuario_id:  participante.user,
//       titulo:      `Comisión ${estatus.name}`,
//       descripcion: `Tu comisión ha sido actualizada al estatus: ${estatus.name}`,
//       fecha:       new Date(),
//     });

//     // ── 7. Respuesta ──────────────────────────────────────────────────────────
//     return res.status(200).json({
//       success: true,
//       data: {
//         participante_id: id,
//         status: {
//           _id:   estatus._id,
//           order: estatus.order,
//           name:  estatus.name,
//         },
//       },
//       message: `Estatus actualizado a "${estatus.name}"`,
//       error:   null,
//     });

//   } catch (error) {
//     console.error('[PATCH /api/comisiones/participantes/:id]', error);
//     return res.status(500).json({
//       success: false,
//       data:    null,
//       message: 'Error al actualizar el estatus',
//       error:   error.message,
//     });
//   }
// });


module.exports = router;
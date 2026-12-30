const express = require('express');
const { ObjectId, Decimal128 } = require('mongodb');
const router = express.Router();
const {
  authenticate,
  authorize,
  isDeveloper,
} = require('../JWT/authCookies');
const { recordDevAudit } = require('../services/devAuditService');
const { getSystemConfig } = require('../services/systemConfigService');

const DB_NAME = 'roles_usuarios';

// ── Helpers ───────────────────────────────────────────────────────────────────

const toDecimal = (v) => Decimal128.fromString((Number(v) || 0).toFixed(2));
const r2 = (v) => parseFloat((Number(v) || 0).toFixed(2));
const formatMXN = (v) => '$' + (Number(v) || 0).toLocaleString('es-MX', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const isAriDirector = (user) =>
  Boolean(user && user.roleName === 'Director' && user.username !== 'b.urien');

async function getAriDirectorIds(db) {
  const directors = await db.collection('usuarios').aggregate([
    { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
    { $unwind: '$r' },
    { $match: { 'r.name': 'Director', active: true, username: { $ne: 'b.urien' } } },
    { $project: { _id: 1 } },
  ]).toArray();
  return directors.map(d => d._id);
}

async function getAdminIds(db) {
  const admins = await db.collection('usuarios').aggregate([
    { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
    { $unwind: '$r' },
    { $match: { 'r.name': 'Administrador', active: true } },
    { $project: { _id: 1 } },
  ]).toArray();
  return admins.map(a => a._id);
}

async function notify(db, userIds, message, now = new Date(), link = '/prestamos') {
  const cfg = await getSystemConfig(db);
  if (cfg.notifications?.silent_mode) return;
  const ids = [...new Map(
    (Array.isArray(userIds) ? userIds : [userIds])
      .filter(Boolean)
      .map(uid => [uid.toString(), uid instanceof ObjectId ? uid : new ObjectId(uid)])
  ).values()];
  if (!ids.length) return;
  await db.collection('notificaciones').insertMany(
    ids.map(uid => ({ user_id: uid, message, link, read: false, created_at: now }))
  );
}

async function getNetWalletBalance(db, userId) {
  const uid = userId instanceof ObjectId ? userId : new ObjectId(userId);
  const res = await db.collection('walletTransactions').aggregate([
    { $match: { user_id: uid } },
    {
      $group: {
        _id: '$type',
        total: { $sum: { $toDouble: '$amount' } },
      },
    },
  ]).toArray();
  const credits = res.find(r => r._id === 'credit')?.total ?? 0;
  const debits = res.find(r => r._id === 'debit')?.total ?? 0;
  return r2(credits - debits);
}

async function getManagerAsesorIds(db, managerId) {
  const mid = managerId instanceof ObjectId ? managerId : new ObjectId(managerId);
  const asesores = await db.collection('usuarios').aggregate([
    { $match: { active: true, manager_ids: mid } },
    { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
    { $unwind: '$r' },
    { $match: { 'r.name': 'Asesor' } },
    { $project: { _id: 1 } },
  ]).toArray();
  return asesores.map(a => a._id);
}

async function canManagerAccessBeneficiary(db, managerUser, beneficiaryId) {
  if (isDeveloper(managerUser)) return true;
  if (beneficiaryId.toString() === managerUser.id.toString()) return true;
  const asesorIds = await getManagerAsesorIds(db, managerUser.id);
  return asesorIds.some(id => id.toString() === beneficiaryId.toString());
}

function parseUtcDate(str) {
  if (!str || typeof str !== 'string') {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d, 0, 0, 0, 0));
  if (isNaN(dt.getTime())) return null;
  return dt;
}

async function computeLoanPermissions(db, loan, user, { debt, openInstallment, is100Paid, myAsesorIdSet } = {}) {
  const role = user.roleName;
  const dev = isDeveloper(user);
  const me = user.id.toString();
  const isCreator = loan.created_by?.toString() === me;
  const isBeneficiary = loan.beneficiary_id?.toString() === me;
  const isMyAsesor = myAsesorIdSet ? myAsesorIdSet.has(loan.beneficiary_id?.toString()) : false;
  const isAri = isAriDirector(user);
  const isAdmin = role === 'Administrador';

  const canView = dev || isAdmin || role === 'Director' || isBeneficiary || (role === 'Gerente' && (isCreator || isMyAsesor));
  const canEditLoan = (loan.status === 'pending_verification' || loan.status === 'correction')
    && (dev || (role === 'Gerente' && isCreator));
  const canVerify = loan.status === 'pending_verification' && (dev || isAri);
  const canDeleteLoan = dev || (
    ['pending_verification', 'correction', 'rejected'].includes(loan.status)
    && !loan.debt_id
    && ((role === 'Gerente' && isCreator) || isAdmin || isAri)
  );

  const inPayment = loan.status === 'pending_payment' && Boolean(debt || loan.debt_id);
  const canProposeInstallment = inPayment
    && !is100Paid
    && !openInstallment
    && (dev || isAdmin || (role === 'Gerente' && (isCreator || isBeneficiary || isMyAsesor)));
  const canEditInstallment = inPayment
    && Boolean(openInstallment)
    && (dev || isAdmin || (role === 'Gerente' && (isCreator || isBeneficiary || isMyAsesor)));
  const canDeleteInstallment = inPayment
    && Boolean(openInstallment)
    && (dev || isAdmin || (role === 'Gerente' && (isCreator || isBeneficiary || isMyAsesor)));
  const canApproveInstallment = inPayment && Boolean(openInstallment) && (dev || isAdmin);
  const canCorrectInstallment = inPayment && Boolean(openInstallment) && (dev || isAdmin);
  const canApplyDirect = inPayment && !is100Paid && !openInstallment && (dev || isAdmin);
  const canMarkPaid = inPayment && is100Paid && !openInstallment && (dev || isAdmin);
  const canRevertPaid = loan.status === 'paid' && (dev || isAdmin || role === 'Director');

  return {
    can_view: canView,
    can_edit_loan: canEditLoan,
    can_verify: canVerify,
    can_delete_loan: canDeleteLoan,
    can_delete_cascade: dev,
    can_manage_payments: inPayment && (canProposeInstallment || canEditInstallment || canApproveInstallment || canApplyDirect || canMarkPaid || true),
    can_propose_installment: canProposeInstallment,
    can_edit_installment: canEditInstallment,
    can_delete_installment: canDeleteInstallment,
    can_approve_installment: canApproveInstallment,
    can_correct_installment: canCorrectInstallment,
    can_apply_direct: canApplyDirect,
    can_mark_paid: canMarkPaid,
    can_revert_paid: canRevertPaid,
  };
}

async function applyInstallmentPayment(db, loan, inst, actorUser, now) {
  const locked = await db.collection('loan_installments').findOneAndUpdate(
    { _id: inst._id, status: { $in: ['pending_approval', 'correction'] } },
    { $set: { status: 'applying', updated_at: now } },
    { returnDocument: 'before' }
  );

  if (!locked) {
    return {
      ok: false,
      status: 409,
      message: 'Esta parcialidad ya fue aplicada o modificada.',
    };
  }

  const prevStatus = locked.status;
  const revertLock = async () => {
    await db.collection('loan_installments').updateOne(
      { _id: inst._id, status: 'applying' },
      { $set: { status: prevStatus, updated_at: new Date() } }
    );
  };

  try {
    if (!loan.debt_id) {
      await revertLock();
      return { ok: false, status: 400, message: 'El préstamo no tiene deuda activa vinculada en cartera.' };
    }
    const debt = await db.collection('debts').findOne({ _id: loan.debt_id });
    if (!debt) {
      await revertLock();
      return { ok: false, status: 404, message: 'Deuda asociada no encontrada en cartera.' };
    }
    const remaining = r2(Math.max(0, parseFloat(debt.remaining_balance?.toString() || 0)));
    if (remaining <= 0.005) {
      await revertLock();
      return { ok: false, status: 400, message: 'La deuda de este préstamo ya está cubierta al 100%.' };
    }

    const walletAvailable = Math.max(0, await getNetWalletBalance(db, loan.beneficiary_id));
    const instAmount = r2(locked.amount);

    if (instAmount <= 0) {
      await revertLock();
      return { ok: false, status: 400, message: 'El monto de la parcialidad debe ser mayor a $0.00.' };
    }
    if (instAmount > remaining + 0.01) {
      await revertLock();
      return {
        ok: false,
        status: 400,
        message: `El monto (${formatMXN(instAmount)}) excede el saldo pendiente (${formatMXN(remaining)}).`,
      };
    }
    if (instAmount > walletAvailable + 0.01) {
      await revertLock();
      return {
        ok: false,
        status: 400,
        message: `El monto (${formatMXN(instAmount)}) excede el disponible en cartera (${formatMXN(walletAvailable)}).`,
      };
    }

    const applyAmount = r2(Math.min(instAmount, remaining));
    const newRemaining = r2(Math.max(0, remaining - applyAmount));
    const is100Paid = newRemaining <= 0.005;
    const newDebtStatus = is100Paid ? 'paid' : 'active';
    const pct = loan.amount > 0 ? r2((applyAmount / loan.amount) * 100) : 0;

    await db.collection('debts').updateOne(
      { _id: debt._id },
      {
        $set: {
          remaining_balance: toDecimal(newRemaining),
          status: newDebtStatus,
          updated_at: now,
        },
      }
    );

    const txInsert = await db.collection('walletTransactions').insertOne({
      user_id: loan.beneficiary_id,
      type: 'debit',
      amount: toDecimal(applyAmount),
      concept: 'payment',
      description: loan.description
        ? `Abono #${locked.installment_number} a préstamo — ${loan.description}`
        : `Abono #${locked.installment_number} a préstamo`,
      debt_id: debt._id,
      loan_id: loan._id,
      loan_installment_id: locked._id,
      comision_id: null,
      reference_date: now,
      created_by: new ObjectId(actorUser.id),
      created_at: now,
    });

    await db.collection('loan_installments').updateOne(
      { _id: locked._id },
      {
        $set: {
          status: 'approved',
          amount: applyAmount,
          percentage: pct,
          approved_by: {
            _id: new ObjectId(actorUser.id),
            name: actorUser.name,
            roleName: actorUser.roleName,
            at: now,
          },
          approved_at: now,
          wallet_tx_id: txInsert.insertedId,
          correction_reason: null,
          correction_by: null,
          updated_at: now,
        },
      }
    );

    await db.collection('loans').updateOne(
      { _id: loan._id },
      { $set: { updated_at: now } }
    );

    return { ok: true, applyAmount, newRemaining, is100Paid, walletTxId: txInsert.insertedId };
  } catch (err) {
    await revertLock();
    throw err;
  }
}

async function enrichLoans(db, loans, user, myAsesorIds = []) {
  if (!loans.length) return [];
  const myAsesorIdSet = new Set(myAsesorIds.map(id => id.toString()));

  const userIds = [...new Set(
    loans.flatMap(l => [l.beneficiary_id?.toString(), l.created_by?.toString()]).filter(Boolean)
  )].map(id => new ObjectId(id));

  const loanIds = loans.map(l => l._id);
  const debtIds = loans.map(l => l.debt_id).filter(Boolean);

  const [users, debts, installments] = await Promise.all([
    userIds.length
      ? db.collection('usuarios').aggregate([
          { $match: { _id: { $in: userIds } } },
          { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
          { $project: { name: 1, username: 1, roleName: { $first: '$r.name' } } },
        ]).toArray()
      : [],
    debtIds.length ? db.collection('debts').find({ _id: { $in: debtIds } }).toArray() : [],
    db.collection('loan_installments')
      .find({ loan_id: { $in: loanIds }, status: { $ne: 'reverted' } })
      .sort({ installment_number: 1 })
      .toArray(),
  ]);

  const userMap = new Map(users.map(u => [u._id.toString(), u]));
  const debtMap = new Map(debts.map(d => [d._id.toString(), d]));
  const instsByLoan = new Map();
  for (const inst of installments) {
    const k = inst.loan_id.toString();
    if (!instsByLoan.has(k)) instsByLoan.set(k, []);
    instsByLoan.get(k).push(inst);
  }

  // Wallet balance cache per beneficiary
  const walletCache = new Map();
  const uniqueBeneficiaries = [...new Set(loans.map(l => l.beneficiary_id?.toString()).filter(Boolean))];
  await Promise.all(uniqueBeneficiaries.map(async (uid) => {
    walletCache.set(uid, Math.max(0, await getNetWalletBalance(db, uid)));
  }));

  const results = [];
  for (const loan of loans) {
    const lid = loan._id.toString();
    const debt = loan.debt_id ? debtMap.get(loan.debt_id.toString()) : null;
    const loanInsts = instsByLoan.get(lid) || [];
    const openInstallment = loanInsts.find(i => i.status === 'pending_approval' || i.status === 'correction') || null;
    const totalAmount = r2(loan.amount);
    const remaining = debt
      ? r2(Math.max(0, parseFloat(debt.remaining_balance?.toString() || 0)))
      : (loan.status === 'paid' ? 0 : totalAmount);
    const paidAmount = debt
      ? r2(Math.max(0, totalAmount - remaining))
      : (loan.status === 'paid' ? totalAmount : 0);
    const percentPaid = totalAmount > 0 ? Math.min(100, Math.round((paidAmount / totalAmount) * 100)) : 0;
    const is100Paid = loan.status === 'paid' || (Boolean(debt) && remaining <= 0.005);
    const remainingPct = is100Paid
      ? 0
      : Math.max(0, r2(100 - (totalAmount > 0 ? r2((paidAmount / totalAmount) * 100) : 0)));
    const walletAvailable = walletCache.get(loan.beneficiary_id?.toString()) || 0;
    const maxAmountByWallet = r2(Math.min(remaining, walletAvailable));
    const maxPctByWallet = totalAmount > 0
      ? Math.min(remainingPct, Math.floor(((maxAmountByWallet / totalAmount) * 100) * 100) / 100)
      : 0;

    const ben = userMap.get(loan.beneficiary_id?.toString());
    const creator = userMap.get(loan.created_by?.toString());
    const permissions = await computeLoanPermissions(db, loan, user, {
      debt,
      openInstallment,
      is100Paid,
      myAsesorIdSet,
    });

    results.push({
      ...loan,
      amount: totalAmount,
      beneficiary: ben
        ? { _id: ben._id, name: ben.name, username: ben.username, roleName: ben.roleName || loan.beneficiary_role }
        : { _id: loan.beneficiary_id, name: 'Usuario', username: '', roleName: loan.beneficiary_role || '' },
      creator: creator
        ? { _id: creator._id, name: creator.name, username: creator.username, roleName: creator.roleName }
        : { _id: loan.created_by, name: 'Desconocido', username: '', roleName: '' },
      summary: {
        total_amount: totalAmount,
        paid_amount: paidAmount,
        remaining_balance: remaining,
        percent_paid: percentPaid,
        remaining_pct: remainingPct,
        is_100_paid: is100Paid,
        wallet_available: walletAvailable,
        max_amount_by_wallet: maxAmountByWallet,
        max_pct_by_wallet: maxPctByWallet,
        open_amount: openInstallment ? r2(openInstallment.amount) : 0,
      },
      installments: loanInsts,
      open_installment: openInstallment,
      permissions,
    });
  }
  return results;
}

async function getScopeFilterAndAsesores(db, user) {
  const role = user.roleName;
  if (isDeveloper(user) || role === 'Administrador' || role === 'Director') {
    return { filter: {}, myAsesorIds: [] };
  }
  const me = new ObjectId(user.id);
  if (role === 'Gerente') {
    const myAsesorIds = await getManagerAsesorIds(db, me);
    return {
      filter: {
        $or: [
          { created_by: me },
          { beneficiary_id: { $in: [me, ...myAsesorIds] } },
        ],
      },
      myAsesorIds,
    };
  }
  // Asesor: solo sus propios préstamos
  return {
    filter: { beneficiary_id: me },
    myAsesorIds: [],
  };
}

// ── GET /api/prestamos/beneficiarios ──────────────────────────────────────────
router.get('/beneficiarios', authenticate, authorize(['Gerente']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    let users;
    if (isDeveloper(req.user)) {
      users = await db.collection('usuarios').aggregate([
        { $match: { active: true } },
        { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
        { $unwind: '$r' },
        { $match: { 'r.name': { $in: ['Gerente', 'Asesor'] } } },
        { $project: { _id: 1, name: 1, username: 1, roleName: '$r.name' } },
        { $sort: { roleName: -1, name: 1 } },
      ]).toArray();
    } else {
      const me = new ObjectId(req.user.id);
      const myAsesorIds = await getManagerAsesorIds(db, me);
      users = await db.collection('usuarios').aggregate([
        { $match: { _id: { $in: [me, ...myAsesorIds] }, active: true } },
        { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
        { $unwind: '$r' },
        { $project: { _id: 1, name: 1, username: 1, roleName: '$r.name' } },
        { $sort: { roleName: -1, name: 1 } },
      ]).toArray();
    }

    const enriched = await Promise.all(users.map(async (u) => ({
      ...u,
      wallet_available: Math.max(0, await getNetWalletBalance(db, u._id)),
    })));

    return res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    console.error('[GET /api/prestamos/beneficiarios]', err);
    return res.status(500).json({ success: false, message: 'Error al consultar beneficiarios', error: err.message });
  }
});

// ── GET /api/prestamos/historial ──────────────────────────────────────────────
router.get('/historial', authenticate, async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const { filter, myAsesorIds } = await getScopeFilterAndAsesores(db, req.user);
    const query = { ...filter, status: 'paid' };
    const loans = await db.collection('loans').find(query).sort({ paid_at: -1, updated_at: -1 }).toArray();
    const enriched = await enrichLoans(db, loans, req.user, myAsesorIds);
    return res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    console.error('[GET /api/prestamos/historial]', err);
    return res.status(500).json({ success: false, message: 'Error al consultar historial de préstamos', error: err.message });
  }
});

// ── GET /api/prestamos ────────────────────────────────────────────────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const statusParam = String(req.query.status || 'active').toLowerCase();
    const { filter, myAsesorIds } = await getScopeFilterAndAsesores(db, req.user);

    let statusFilter = {};
    if (statusParam === 'active') {
      statusFilter = { status: { $in: ['pending_verification', 'correction', 'pending_payment', 'rejected'] } };
    } else if (statusParam === 'paid') {
      statusFilter = { status: 'paid' };
    } else if (['pending_verification', 'correction', 'pending_payment', 'rejected'].includes(statusParam)) {
      statusFilter = { status: statusParam };
    }

    const query = Object.keys(filter).length && Object.keys(statusFilter).length
      ? { $and: [filter, statusFilter] }
      : { ...filter, ...statusFilter };

    const loans = await db.collection('loans').find(query).sort({ created_at: -1 }).toArray();
    const enriched = await enrichLoans(db, loans, req.user, myAsesorIds);
    return res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    console.error('[GET /api/prestamos]', err);
    return res.status(500).json({ success: false, message: 'Error al consultar préstamos', error: err.message });
  }
});

// ── POST /api/prestamos ───────────────────────────────────────────────────────
router.post('/', authenticate, authorize(['Gerente']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    const { beneficiary_id, amount, description, loan_date } = req.body;

    if (!beneficiary_id || !ObjectId.isValid(beneficiary_id)) {
      return res.status(400).json({ success: false, message: 'Selecciona un beneficiario válido.' });
    }
    const parsedAmount = r2(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ success: false, message: 'El monto debe ser mayor a $0.00.' });
    }
    const desc = String(description || '').trim();
    const parsedDate = parseUtcDate(loan_date);
    if (!parsedDate) {
      return res.status(400).json({ success: false, message: 'Fecha de préstamo inválida.' });
    }

    const benId = new ObjectId(beneficiary_id);
    if (!(await canManagerAccessBeneficiary(db, req.user, benId))) {
      return res.status(403).json({
        success: false,
        message: 'Solo puedes registrar préstamos para ti o para asesores asignados a tu gerencia.',
      });
    }

    const benDoc = await db.collection('usuarios').aggregate([
      { $match: { _id: benId, active: true } },
      { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
      { $unwind: '$r' },
      { $project: { _id: 1, name: 1, roleName: '$r.name' } },
    ]).next();
    if (!benDoc) {
      return res.status(404).json({ success: false, message: 'Beneficiario no encontrado o inactivo.' });
    }

    const now = new Date();
    const doc = {
      beneficiary_id: benDoc._id,
      beneficiary_role: benDoc.roleName,
      amount: parsedAmount,
      description: desc,
      loan_date: parsedDate,
      status: 'pending_verification',
      debt_id: null,
      created_by: new ObjectId(req.user.id),
      verified_by: null,
      correction_reason: null,
      correction_by: null,
      rejected_reason: null,
      rejected_by: null,
      paid_by: null,
      paid_at: null,
      created_at: now,
      updated_at: now,
    };

    const { insertedId } = await db.collection('loans').insertOne(doc);

    const ariIds = await getAriDirectorIds(db);
    await notify(
      db,
      ariIds,
      `${req.user.name} registró un préstamo por ${formatMXN(parsedAmount)} para ${benDoc.name}. Pendiente de tu verificación.`,
      now,
      `/prestamos?loan=${insertedId}`
    );
    if (benDoc._id.toString() !== req.user.id.toString()) {
      await notify(
        db,
        [benDoc._id],
        `Se registró un préstamo a tu nombre por ${formatMXN(parsedAmount)}${desc ? ` ("${desc}")` : ''}. Pendiente de verificación de Dirección.`,
        now,
        `/prestamos?loan=${insertedId}`
      );
    }

    if (isDeveloper(req.user)) {
      await recordDevAudit(db, {
        actor: req.user,
        action: 'loan_create',
        target_type: 'loan',
        target_id: insertedId,
        reason: 'Registro manual por Desarrollador',
        after: doc,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Préstamo registrado y enviado a verificación de Dirección.',
      data: { _id: insertedId, ...doc },
    });
  } catch (err) {
    console.error('[POST /api/prestamos]', err);
    return res.status(500).json({ success: false, message: 'Error al registrar préstamo', error: err.message });
  }
});

// ── PATCH /api/prestamos/:id ──────────────────────────────────────────────────
router.patch('/:id', authenticate, authorize(['Gerente']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) {
      return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    }
    if (!isDeveloper(req.user) && loan.created_by.toString() !== req.user.id.toString()) {
      return res.status(403).json({ success: false, message: 'Solo quien registró este préstamo puede editarlo.' });
    }
    if (!['pending_verification', 'correction'].includes(loan.status)) {
      return res.status(400).json({
        success: false,
        message: 'Solo se pueden editar préstamos en Pendiente de Verificación o Corrección.',
      });
    }

    const { beneficiary_id, amount, description, loan_date } = req.body;
    const benId = beneficiary_id && ObjectId.isValid(beneficiary_id) ? new ObjectId(beneficiary_id) : loan.beneficiary_id;
    if (!(await canManagerAccessBeneficiary(db, req.user, benId))) {
      return res.status(403).json({ success: false, message: 'Beneficiario fuera de tu gerencia.' });
    }
    const benDoc = await db.collection('usuarios').aggregate([
      { $match: { _id: benId, active: true } },
      { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
      { $unwind: '$r' },
      { $project: { _id: 1, name: 1, roleName: '$r.name' } },
    ]).next();
    if (!benDoc) {
      return res.status(404).json({ success: false, message: 'Beneficiario no encontrado.' });
    }

    const parsedAmount = amount !== undefined ? r2(amount) : loan.amount;
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ success: false, message: 'El monto debe ser mayor a $0.00.' });
    }
    const desc = description !== undefined ? String(description).trim() : (loan.description || '');
    const parsedDate = loan_date !== undefined ? parseUtcDate(loan_date) : loan.loan_date;
    if (!parsedDate) {
      return res.status(400).json({ success: false, message: 'Fecha de préstamo inválida.' });
    }

    const now = new Date();
    const update = {
      beneficiary_id: benDoc._id,
      beneficiary_role: benDoc.roleName,
      amount: parsedAmount,
      description: desc,
      loan_date: parsedDate,
      status: 'pending_verification',
      correction_reason: null,
      correction_by: null,
      updated_at: now,
    };

    await db.collection('loans').updateOne({ _id: loanId }, { $set: update });

    const ariIds = await getAriDirectorIds(db);
    await notify(
      db,
      ariIds,
      `${req.user.name} actualizó el préstamo de ${benDoc.name} (${formatMXN(parsedAmount)}). Pendiente de verificación.`,
      now,
      `/prestamos?loan=${loanId}`
    );

    if (isDeveloper(req.user)) {
      await recordDevAudit(db, {
        actor: req.user,
        action: 'loan_edit',
        target_type: 'loan',
        target_id: loanId,
        reason: req.body.reason || 'Edición por Desarrollador',
        before: loan,
        after: { ...loan, ...update },
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Préstamo actualizado y reenviado a verificación.',
      data: { _id: loanId, ...update },
    });
  } catch (err) {
    console.error('[PATCH /api/prestamos/:id]', err);
    return res.status(500).json({ success: false, message: 'Error al editar préstamo', error: err.message });
  }
});

// ── PATCH /api/prestamos/:id/verificar ────────────────────────────────────────
router.patch('/:id/verificar', authenticate, authorize(['Director']), async (req, res) => {
  try {
    if (!isDeveloper(req.user) && !isAriDirector(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Únicamente la Dirección de CDMX (Ari) puede verificar préstamos.',
      });
    }
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const { accion, reason } = req.body;
    const cleanReason = String(reason || '').trim();
    const now = new Date();

    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) {
      return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    }
    if (loan.status !== 'pending_verification') {
      return res.status(400).json({
        success: false,
        message: 'Solo se pueden verificar préstamos en estatus Pendiente de Verificación.',
      });
    }

    if (accion === 'aprobar') {
      if (isDeveloper(req.user) && cleanReason.length < 3) {
        return res.status(400).json({
          success: false,
          message: 'Como Desarrollador, debes indicar el motivo de la verificación manual (mínimo 3 caracteres).',
        });
      }
      const benDoc = await db.collection('usuarios').findOne({ _id: loan.beneficiary_id }, { projection: { name: 1 } });
      const benName = benDoc?.name || 'Beneficiario';

      const locked = await db.collection('loans').findOneAndUpdate(
        { _id: loanId, status: 'pending_verification' },
        { $set: { status: 'verifying', updated_at: now } },
        { returnDocument: 'before' }
      );
      if (!locked) {
        return res.status(409).json({ success: false, message: 'El préstamo ya fue procesado por otro usuario.' });
      }

      try {
        const debtInsert = await db.collection('debts').insertOne({
          user_id: loan.beneficiary_id,
          type: 'loan',
          loan_id: loanId,
          comision_id: null,
          description: loan.description ? `Préstamo — ${loan.description}` : 'Préstamo',
          total_amount: toDecimal(loan.amount),
          remaining_balance: toDecimal(loan.amount),
          status: 'active',
          created_by: new ObjectId(req.user.id),
          created_at: now,
          updated_at: now,
        });

        await db.collection('loans').updateOne(
          { _id: loanId },
          {
            $set: {
              status: 'pending_payment',
              debt_id: debtInsert.insertedId,
              verified_by: {
                _id: new ObjectId(req.user.id),
                name: req.user.name,
                username: req.user.username,
                at: now,
              },
              updated_at: now,
            },
          }
        );

        if (isDeveloper(req.user)) {
          await recordDevAudit(db, {
            actor: req.user,
            action: 'loan_verify_dev',
            target_type: 'loan',
            target_id: loanId,
            reason: cleanReason,
            before: locked,
            after: { status: 'pending_payment', debt_id: debtInsert.insertedId },
          });
        }

        const adminIds = await getAdminIds(db);
        await notify(
          db,
          [loan.beneficiary_id, loan.created_by, ...adminIds],
          `Dirección verificó el préstamo de ${benName} por ${formatMXN(loan.amount)}. Pasó a Pendiente de Pago y se cargó a su deuda en cartera.`,
          now,
          `/prestamos?loan=${loanId}`
        );

        return res.status(200).json({
          success: true,
          message: 'Préstamo verificado. Pasó a Pendiente de Pago y se registró la deuda en cartera.',
          data: { _id: loanId, status: 'pending_payment', debt_id: debtInsert.insertedId },
        });
      } catch (err) {
        await db.collection('loans').updateOne(
          { _id: loanId, status: 'verifying' },
          { $set: { status: 'pending_verification', updated_at: new Date() } }
        );
        throw err;
      }
    }

    if (accion === 'correccion') {
      if (cleanReason.length < 3) {
        return res.status(400).json({ success: false, message: 'Indica el motivo de corrección (mínimo 3 caracteres).' });
      }
      await db.collection('loans').updateOne(
        { _id: loanId },
        {
          $set: {
            status: 'correction',
            correction_reason: cleanReason,
            correction_by: { _id: new ObjectId(req.user.id), name: req.user.name, at: now },
            updated_at: now,
          },
        }
      );
      await notify(
        db,
        [loan.created_by],
        `Dirección envió a corrección tu préstamo de ${formatMXN(loan.amount)}: "${cleanReason}".`,
        now,
        `/prestamos?loan=${loanId}`
      );
      return res.status(200).json({ success: true, message: 'Préstamo enviado a corrección.' });
    }

    if (accion === 'rechazar') {
      if (cleanReason.length < 3) {
        return res.status(400).json({ success: false, message: 'Indica el motivo del rechazo (mínimo 3 caracteres).' });
      }
      await db.collection('loans').updateOne(
        { _id: loanId },
        {
          $set: {
            status: 'rejected',
            rejected_reason: cleanReason,
            rejected_by: { _id: new ObjectId(req.user.id), name: req.user.name, at: now },
            updated_at: now,
          },
        }
      );
      await notify(
        db,
        [loan.created_by, loan.beneficiary_id],
        `Dirección rechazó el préstamo de ${formatMXN(loan.amount)}: "${cleanReason}".`,
        now,
        `/prestamos?loan=${loanId}`
      );
      return res.status(200).json({ success: true, message: 'Préstamo rechazado.' });
    }

    return res.status(400).json({ success: false, message: "Acción inválida. Usa 'aprobar', 'correccion' o 'rechazar'." });
  } catch (err) {
    console.error('[PATCH /api/prestamos/:id/verificar]', err);
    return res.status(500).json({ success: false, message: 'Error al verificar préstamo', error: err.message });
  }
});

// ── GET /api/prestamos/:id/parcialidades ──────────────────────────────────────
router.get('/:id/parcialidades', authenticate, async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) {
      return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    }

    const { myAsesorIds } = await getScopeFilterAndAsesores(db, req.user);
    const [enriched] = await enrichLoans(db, [loan], req.user, myAsesorIds);
    if (!enriched.permissions.can_view) {
      return res.status(403).json({ success: false, message: 'No tienes permiso para ver este préstamo.' });
    }
    return res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    console.error('[GET /api/prestamos/:id/parcialidades]', err);
    return res.status(500).json({ success: false, message: 'Error al consultar pagos del préstamo', error: err.message });
  }
});

// ── POST /api/prestamos/:id/parcialidades ─────────────────────────────────────
router.post('/:id/parcialidades', authenticate, authorize(['Gerente', 'Administrador']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) {
      return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    }
    if (loan.status !== 'pending_payment' || !loan.debt_id) {
      return res.status(400).json({ success: false, message: 'Solo puedes registrar abonos en préstamos en Pendiente de Pago.' });
    }

    if (req.user.roleName === 'Gerente') {
      const okBen = await canManagerAccessBeneficiary(db, req.user, loan.beneficiary_id);
      const isCreator = loan.created_by?.toString() === req.user.id.toString();
      if (!okBen && !isCreator) {
        return res.status(403).json({ success: false, message: 'No tienes permiso para abonar a este préstamo.' });
      }
    }

    const existingOpen = await db.collection('loan_installments').findOne({
      loan_id: loanId,
      status: { $in: ['pending_approval', 'correction', 'applying'] },
    });
    if (existingOpen) {
      return res.status(400).json({
        success: false,
        message: `Ya existe un abono abierto (#${existingOpen.installment_number}). Edítalo o resuélvelo antes de crear otro.`,
      });
    }

    const debt = await db.collection('debts').findOne({ _id: loan.debt_id });
    if (!debt) {
      return res.status(404).json({ success: false, message: 'Deuda vinculada no encontrada.' });
    }
    const remaining = r2(Math.max(0, parseFloat(debt.remaining_balance?.toString() || 0)));
    if (remaining <= 0.005) {
      return res.status(400).json({ success: false, message: 'Este préstamo ya está cubierto al 100%.' });
    }

    const amount = r2(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: 'El monto del abono debe ser mayor a $0.00.' });
    }
    if (amount > remaining + 0.01) {
      return res.status(400).json({
        success: false,
        message: `El monto (${formatMXN(amount)}) excede el saldo restante (${formatMXN(remaining)}).`,
      });
    }

    const walletAvailable = Math.max(0, await getNetWalletBalance(db, loan.beneficiary_id));
    if (amount > walletAvailable + 0.01) {
      return res.status(400).json({
        success: false,
        message: `El monto (${formatMXN(amount)}) excede el saldo disponible en cartera (${formatMXN(walletAvailable)}).`,
      });
    }

    const lastInst = await db.collection('loan_installments')
      .find({ loan_id: loanId })
      .sort({ installment_number: -1 })
      .limit(1)
      .next();
    const nextNumber = (lastInst?.installment_number || 0) + 1;
    const now = new Date();
    const finalAmt = r2(Math.min(amount, remaining));
    const pct = loan.amount > 0 ? r2((finalAmt / loan.amount) * 100) : 0;

    const instDoc = {
      loan_id: loanId,
      installment_number: nextNumber,
      amount: finalAmt,
      percentage: pct,
      status: 'pending_approval',
      proposed_by: { _id: new ObjectId(req.user.id), name: req.user.name, roleName: req.user.roleName },
      approved_by: null,
      approved_at: null,
      correction_reason: null,
      correction_by: null,
      wallet_tx_id: null,
      note: String(req.body.note || '').trim(),
      created_at: now,
      updated_at: now,
    };

    const { insertedId } = await db.collection('loan_installments').insertOne(instDoc);
    instDoc._id = insertedId;

    const canDirectApply = (req.user.roleName === 'Administrador' || isDeveloper(req.user)) && Boolean(req.body.apply_now);
    const benDoc = await db.collection('usuarios').findOne({ _id: loan.beneficiary_id }, { projection: { name: 1 } });
    const benName = benDoc?.name || 'Beneficiario';

    if (canDirectApply) {
      const applied = await applyInstallmentPayment(db, loan, instDoc, req.user, now);
      if (!applied.ok) {
        await db.collection('loan_installments').deleteOne({ _id: insertedId });
        return res.status(applied.status).json({ success: false, message: applied.message });
      }
      await notify(
        db,
        [loan.beneficiary_id, loan.created_by],
        `Administración aplicó el abono #${nextNumber} (${formatMXN(applied.applyAmount)}) al préstamo de ${benName}.${applied.is100Paid ? ' ¡Saldo cubierto al 100%! Pendiente visto bueno final.' : ''}`,
        now,
        `/prestamos?loan=${loanId}`
      );
      return res.status(201).json({
        success: true,
        message: applied.is100Paid
          ? 'Abono aplicado. El préstamo está cubierto al 100% y listo para dar el visto bueno.'
          : 'Abono aplicado correctamente a cartera.',
        data: { installment_id: insertedId, applied },
      });
    }

    const adminIds = await getAdminIds(db);
    await notify(
      db,
      adminIds,
      `${req.user.name} propuso el abono #${nextNumber} (${formatMXN(finalAmt)}) al préstamo de ${benName}. Pendiente de tu aprobación.`,
      now,
      `/prestamos?loan=${loanId}`
    );

    return res.status(201).json({
      success: true,
      message: `Abono #${nextNumber} propuesto. Pendiente de aprobación de Administración.`,
      data: instDoc,
    });
  } catch (err) {
    console.error('[POST /api/prestamos/:id/parcialidades]', err);
    return res.status(500).json({ success: false, message: 'Error al registrar abono', error: err.message });
  }
});

// ── PATCH /api/prestamos/:id/parcialidades/:instId ────────────────────────────
router.patch('/:id/parcialidades/:instId', authenticate, authorize(['Gerente', 'Administrador']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'ID inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    if (loan.status !== 'pending_payment' || !loan.debt_id) {
      return res.status(400).json({ success: false, message: 'El préstamo no está en Pendiente de Pago.' });
    }

    if (req.user.roleName === 'Gerente') {
      const okBen = await canManagerAccessBeneficiary(db, req.user, loan.beneficiary_id);
      const isCreator = loan.created_by?.toString() === req.user.id.toString();
      if (!okBen && !isCreator) {
        return res.status(403).json({ success: false, message: 'No tienes permiso para editar este abono.' });
      }
    }

    const inst = await db.collection('loan_installments').findOne({ _id: instId, loan_id: loanId });
    if (!inst) return res.status(404).json({ success: false, message: 'Abono no encontrado.' });
    if (!['pending_approval', 'correction'].includes(inst.status)) {
      return res.status(400).json({ success: false, message: 'Solo se pueden editar abonos pendientes o en corrección.' });
    }

    const debt = await db.collection('debts').findOne({ _id: loan.debt_id });
    const remaining = r2(Math.max(0, parseFloat(debt?.remaining_balance?.toString() || 0)));
    const amount = r2(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: 'El monto debe ser mayor a $0.00.' });
    }
    if (amount > remaining + 0.01) {
      return res.status(400).json({ success: false, message: `El monto excede el saldo restante (${formatMXN(remaining)}).` });
    }
    const walletAvailable = Math.max(0, await getNetWalletBalance(db, loan.beneficiary_id));
    if (amount > walletAvailable + 0.01) {
      return res.status(400).json({ success: false, message: `El monto excede el disponible en cartera (${formatMXN(walletAvailable)}).` });
    }

    const finalAmt = r2(Math.min(amount, remaining));
    const pct = loan.amount > 0 ? r2((finalAmt / loan.amount) * 100) : 0;
    const now = new Date();

    await db.collection('loan_installments').updateOne(
      { _id: instId },
      {
        $set: {
          amount: finalAmt,
          percentage: pct,
          note: req.body.note !== undefined ? String(req.body.note).trim() : (inst.note || ''),
          status: 'pending_approval',
          correction_reason: null,
          correction_by: null,
          updated_at: now,
        },
      }
    );

    if (req.user.roleName === 'Gerente') {
      const adminIds = await getAdminIds(db);
      const benDoc = await db.collection('usuarios').findOne({ _id: loan.beneficiary_id }, { projection: { name: 1 } });
      await notify(
        db,
        adminIds,
        `${req.user.name} actualizó el abono #${inst.installment_number} del préstamo de ${benDoc?.name || 'beneficiario'} a ${formatMXN(finalAmt)}. Pendiente de aprobación.`,
        now,
        `/prestamos?loan=${loanId}`
      );
    }

    return res.status(200).json({
      success: true,
      message: 'Abono actualizado correctamente.',
      data: { _id: instId, amount: finalAmt, percentage: pct, status: 'pending_approval' },
    });
  } catch (err) {
    console.error('[PATCH /api/prestamos/:id/parcialidades/:instId]', err);
    return res.status(500).json({ success: false, message: 'Error al editar abono', error: err.message });
  }
});

// ── PATCH /api/prestamos/:id/parcialidades/:instId/aprobar ────────────────────
router.patch('/:id/parcialidades/:instId/aprobar', authenticate, authorize(['Administrador']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'ID inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    if (loan.status !== 'pending_payment' || !loan.debt_id) {
      return res.status(400).json({ success: false, message: 'El préstamo no está en Pendiente de Pago.' });
    }

    const inst = await db.collection('loan_installments').findOne({ _id: instId, loan_id: loanId });
    if (!inst) return res.status(404).json({ success: false, message: 'Abono no encontrado.' });

    const now = new Date();
    const applied = await applyInstallmentPayment(db, loan, inst, req.user, now);
    if (!applied.ok) {
      return res.status(applied.status).json({ success: false, message: applied.message });
    }

    const benDoc = await db.collection('usuarios').findOne({ _id: loan.beneficiary_id }, { projection: { name: 1 } });
    await notify(
      db,
      [loan.beneficiary_id, loan.created_by],
      `Administración aprobó y descontó el abono #${inst.installment_number} (${formatMXN(applied.applyAmount)}) del préstamo de ${benDoc?.name || 'beneficiario'}.${applied.is100Paid ? ' ¡Cubierto al 100%! Pendiente visto bueno final.' : ''}`,
      now,
      `/prestamos?loan=${loanId}`
    );

    return res.status(200).json({
      success: true,
      message: applied.is100Paid
        ? 'Abono aplicado. El préstamo llegó al 100% y está listo para dar el visto bueno.'
        : `Abono #${inst.installment_number} aprobado y descontado de cartera.`,
      data: applied,
    });
  } catch (err) {
    console.error('[PATCH /api/prestamos/:id/parcialidades/:instId/aprobar]', err);
    return res.status(500).json({ success: false, message: 'Error al aprobar abono', error: err.message });
  }
});

// ── PATCH /api/prestamos/:id/parcialidades/:instId/corregir ───────────────────
router.patch('/:id/parcialidades/:instId/corregir', authenticate, authorize(['Administrador']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'ID inválido.' });
    }
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 3) {
      return res.status(400).json({ success: false, message: 'Indica el motivo de corrección (mínimo 3 caracteres).' });
    }
    const loanId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    const inst = await db.collection('loan_installments').findOne({ _id: instId, loan_id: loanId });
    if (!inst) return res.status(404).json({ success: false, message: 'Abono no encontrado.' });
    if (inst.status !== 'pending_approval') {
      return res.status(400).json({ success: false, message: 'Solo se pueden mandar a corregir abonos pendientes.' });
    }

    const now = new Date();
    await db.collection('loan_installments').updateOne(
      { _id: instId },
      {
        $set: {
          status: 'correction',
          correction_reason: reason,
          correction_by: { _id: new ObjectId(req.user.id), name: req.user.name, at: now },
          updated_at: now,
        },
      }
    );

    await notify(
      db,
      [loan.created_by, inst.proposed_by?._id].filter(Boolean),
      `Administración envió a corrección el abono #${inst.installment_number} del préstamo: "${reason}".`,
      now,
      `/prestamos?loan=${loanId}`
    );

    return res.status(200).json({ success: true, message: 'Abono enviado a corrección.' });
  } catch (err) {
    console.error('[PATCH /api/prestamos/:id/parcialidades/:instId/corregir]', err);
    return res.status(500).json({ success: false, message: 'Error al enviar abono a corrección', error: err.message });
  }
});

// ── DELETE /api/prestamos/:id/parcialidades/:instId ───────────────────────────
router.delete('/:id/parcialidades/:instId', authenticate, authorize(['Gerente', 'Administrador']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id) || !ObjectId.isValid(req.params.instId)) {
      return res.status(400).json({ success: false, message: 'ID inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const instId = new ObjectId(req.params.instId);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });

    if (req.user.roleName === 'Gerente') {
      const okBen = await canManagerAccessBeneficiary(db, req.user, loan.beneficiary_id);
      const isCreator = loan.created_by?.toString() === req.user.id.toString();
      if (!okBen && !isCreator) {
        return res.status(403).json({ success: false, message: 'No tienes permiso para descartar este abono.' });
      }
    }

    const del = await db.collection('loan_installments').deleteOne({
      _id: instId,
      loan_id: loanId,
      status: { $in: ['pending_approval', 'correction'] },
    });
    if (!del.deletedCount) {
      return res.status(400).json({ success: false, message: 'Solo se pueden descartar abonos pendientes o en corrección.' });
    }
    return res.status(200).json({ success: true, message: 'Abono descartado correctamente.' });
  } catch (err) {
    console.error('[DELETE /api/prestamos/:id/parcialidades/:instId]', err);
    return res.status(500).json({ success: false, message: 'Error al descartar abono', error: err.message });
  }
});

// ── PATCH /api/prestamos/:id/marcar-pagado ────────────────────────────────────
router.patch('/:id/marcar-pagado', authenticate, authorize(['Administrador']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    if (loan.status !== 'pending_payment' || !loan.debt_id) {
      return res.status(400).json({ success: false, message: 'Solo se puede marcar como pagado un préstamo en Pendiente de Pago.' });
    }

    const openInst = await db.collection('loan_installments').findOne({
      loan_id: loanId,
      status: { $in: ['pending_approval', 'correction', 'applying'] },
    });
    if (openInst) {
      return res.status(400).json({ success: false, message: 'Resuelve el abono pendiente antes de cerrar el préstamo.' });
    }

    const debt = await db.collection('debts').findOne({ _id: loan.debt_id });
    const remaining = r2(Math.max(0, parseFloat(debt?.remaining_balance?.toString() || 0)));
    if (remaining > 0.005) {
      return res.status(400).json({
        success: false,
        message: `El préstamo aún tiene un saldo pendiente de ${formatMXN(remaining)}. Debe cubrirse al 100% antes de marcarlo como pagado.`,
      });
    }

    const now = new Date();
    await db.collection('loans').updateOne(
      { _id: loanId },
      {
        $set: {
          status: 'paid',
          paid_by: {
            _id: new ObjectId(req.user.id),
            name: req.user.name,
            username: req.user.username,
            at: now,
          },
          paid_at: now,
          updated_at: now,
        },
      }
    );
    await db.collection('debts').updateOne(
      { _id: loan.debt_id },
      { $set: { status: 'paid', remaining_balance: toDecimal(0), updated_at: now } }
    );

    const ariIds = await getAriDirectorIds(db);
    const benDoc = await db.collection('usuarios').findOne({ _id: loan.beneficiary_id }, { projection: { name: 1 } });
    await notify(
      db,
      [loan.beneficiary_id, loan.created_by, ...ariIds],
      `Administración dio visto bueno al préstamo liquidado de ${benDoc?.name || 'beneficiario'} (${formatMXN(loan.amount)}). Ya aparece en Historial.`,
      now,
      `/historial-comisiones?prestamo=${loanId}`
    );

    return res.status(200).json({
      success: true,
      message: 'Préstamo marcado como pagado y movido al Historial.',
    });
  } catch (err) {
    console.error('[PATCH /api/prestamos/:id/marcar-pagado]', err);
    return res.status(500).json({ success: false, message: 'Error al marcar préstamo como pagado', error: err.message });
  }
});

// ── PATCH /api/prestamos/:id/revertir-pago ────────────────────────────────────
router.patch('/:id/revertir-pago', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
    if (loan.status !== 'paid') {
      return res.status(400).json({ success: false, message: 'El préstamo no está marcado como pagado.' });
    }

    const now = new Date();
    await db.collection('loans').updateOne(
      { _id: loanId },
      { $set: { status: 'pending_payment', paid_by: null, paid_at: null, updated_at: now } }
    );

    await notify(
      db,
      [loan.beneficiary_id, loan.created_by],
      `El préstamo de ${formatMXN(loan.amount)}${loan.description ? ` ("${loan.description}")` : ''} fue retornado a Pendiente de Pago.`,
      now,
      `/prestamos?loan=${loanId}`
    );

    return res.status(200).json({
      success: true,
      message: 'Préstamo retornado a Pendiente de Pago.',
    });
  } catch (err) {
    console.error('[PATCH /api/prestamos/:id/revertir-pago]', err);
    return res.status(500).json({ success: false, message: 'Error al retornar préstamo', error: err.message });
  }
});

// ── DELETE /api/prestamos/:id ─────────────────────────────────────────────────
router.delete('/:id', authenticate, authorize(['Gerente', 'Administrador', 'Director']), async (req, res) => {
  try {
    const db = req.app.locals.mongoClient.db(DB_NAME);
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID de préstamo inválido.' });
    }
    const loanId = new ObjectId(req.params.id);
    const loan = await db.collection('loans').findOne({ _id: loanId });
    if (!loan) return res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });

    const dev = isDeveloper(req.user);
    if (dev && (loan.debt_id || loan.status === 'pending_payment' || loan.status === 'paid')) {
      const reason = String(req.body?.reason || '').trim();
      if (reason.length < 3) {
        return res.status(400).json({ success: false, message: 'Debes indicar un motivo de auditoría (mínimo 3 caracteres).' });
      }
      const debtMatch = loan.debt_id ? [{ debt_id: loan.debt_id }] : [];
      const [delTxs, delInsts, delDebts] = await Promise.all([
        db.collection('walletTransactions').deleteMany({ $or: [{ loan_id: loanId }, ...debtMatch] }),
        db.collection('loan_installments').deleteMany({ loan_id: loanId }),
        db.collection('debts').deleteMany({ $or: [{ loan_id: loanId }, ...(loan.debt_id ? [{ _id: loan.debt_id }] : [])] }),
      ]);
      await db.collection('loans').deleteOne({ _id: loanId });
      await recordDevAudit(db, {
        actor: req.user,
        action: 'loan_cascade_delete',
        target_type: 'loan',
        target_id: loanId,
        reason,
        before: { loan, deleted_counts: { wallet_txs: delTxs.deletedCount, installments: delInsts.deletedCount, debts: delDebts.deletedCount } },
      });
      return res.status(200).json({
        success: true,
        message: 'Préstamo eliminado en cascada (Desarrollador).',
      });
    }

    if (!['pending_verification', 'correction', 'rejected'].includes(loan.status) || loan.debt_id) {
      return res.status(400).json({
        success: false,
        message: 'No se puede eliminar un préstamo que ya pasó a Pendiente de Pago o Pagado.',
      });
    }
    if (req.user.roleName === 'Gerente' && loan.created_by.toString() !== req.user.id.toString()) {
      return res.status(403).json({ success: false, message: 'Solo quien registró este préstamo puede eliminarlo.' });
    }
    if (req.user.roleName === 'Director' && !isAriDirector(req.user)) {
      return res.status(403).json({ success: false, message: 'Solo Dirección CDMX (Ari), Administración o el creador pueden eliminarlo.' });
    }

    await db.collection('loan_installments').deleteMany({ loan_id: loanId });
    await db.collection('loans').deleteOne({ _id: loanId });
    return res.status(200).json({ success: true, message: 'Préstamo eliminado correctamente.' });
  } catch (err) {
    console.error('[DELETE /api/prestamos/:id]', err);
    return res.status(500).json({ success: false, message: 'Error al eliminar préstamo', error: err.message });
  }
});

module.exports = router;

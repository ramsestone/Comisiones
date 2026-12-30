const express = require('express');
const { ObjectId, Decimal128 } = require('mongodb');
const router = express.Router();
const { authenticate, authorize } = require('../JWT/authCookies');
const { resumenCartera, detalleCartera } = require('../services/carteraService');
const { recordDevAudit } = require('../services/devAuditService');

const DB_NAME = 'roles_usuarios';

// ─── Resumen ──────────────────────────────────────────────────────────────────
// +--------+---------------------------------------------+-----------------------+-------------+
// | Método | Ruta                                        | Acción                | Transacción |
// +--------+---------------------------------------------+-----------------------+-------------+
// | POST   | /api/wallet/debts                           | Registrar deuda       |      ✓     |
// +--------+---------------------------------------------+-----------------------+-------------+
// | GET    | /api/wallet/debts/:user_id                  | Deudas de un usuario  |      —      |
// +--------+---------------------------------------------+-----------------------+-------------+
// | POST   | /api/wallet/debts/:debt_id/payment          | Pagar cuota           |      ✓     |
// +--------+---------------------------------------------+-----------------------+-------------+
// | PATCH  | /api/wallet/debts/:debt_id/cancel           | Cancelar deuda        |      —      |
// +--------+---------------------------------------------+-----------------------+-------------+
// | GET    | /api/wallet/:user_id/transactions           | Historial + Saldo     |      —      |
// +--------+---------------------------------------------+-----------------------+-------------+
// | POST   | /api/wallet/:user_id/transactions/credit    | Crédito manual        |      —      |
// +--------+---------------------------------------------+-----------------------+-------------+
// | GET    | /api/wallet/cartera                         | Estados de cuenta     |      —      |
// +--------+---------------------------------------------+-----------------------+-------------+
// | GET    | /api/wallet/cartera/:user_id                | Detalle de una cuenta |      —      |
// +--------+---------------------------------------------+-----------------------+-------------+

// ─── Helpers ──────────────────────────────────────────────────────────────────

const toDecimal = (value) => Decimal128.fromString(value.toString());

const netBalance = async (db, userId) => {
    const resultado = await db.collection('walletTransactions').aggregate([
        { $match: { user_id: new ObjectId(userId) } },
        {
            $group: {
                _id: '$type',
                total: { $sum: { $toDouble: '$amount' } },
            },
        },
    ]).toArray();

    const credits = resultado.find(r => r._id === 'credit')?.total ?? 0;
    const debits = resultado.find(r => r._id === 'debit')?.total ?? 0;
    return parseFloat((credits - debits).toFixed(2));
};

// =============================================================================
// DEBTS
// =============================================================================

/**
 * POST /api/wallet/debts
 * Registrar una deuda nueva (loan | penalty)
 */
router.post('/debts', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
    const client = req.app.locals.mongoClient;
    const db = client.db(DB_NAME);

    try {
        const { user_id, type, description, total_amount } = req.body;
        const created_by = req.user.id;

        // ── Validaciones ────────────────────────────────────────────────────────
        if (!user_id || !type || !description || !total_amount) {
            return res.status(400).json({
                success: false,
                message: 'Faltan campos requeridos: user_id, type, description, total_amount',
                data: null,
                error: null,
            });
        }

        if (!['loan', 'penalty'].includes(type)) {
            return res.status(400).json({
                success: false,
                message: "El campo type debe ser 'loan' o 'penalty'",
                data: null,
                error: null,
            });
        }

        // Corrección de decimales al recibir
        const parsedAmount = parseFloat(parseFloat(total_amount).toFixed(2));

        if (isNaN(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'El monto debe ser un número mayor a 0',
                data: null,
                error: null,
            });
        }

        const userDoc = await db.collection('usuarios').findOne({ _id: new ObjectId(user_id) });
        if (!userDoc) {
            return res.status(404).json({
                success: false,
                message: 'Usuario no encontrado',
                data: null,
                error: null,
            });
        }

        const remainingBalance = parsedAmount;
        const status = 'active';

        let debtId;
        const now = new Date();

        // 1. Insertar deuda
        const debtDoc = {
            user_id: new ObjectId(user_id),
            type,
            description,
            total_amount: toDecimal(parsedAmount),
            remaining_balance: toDecimal(remainingBalance),
            status: status,
            created_by: new ObjectId(created_by),
            created_at: now,
            updated_at: now,
        };

        const { insertedId } = await db.collection('debts').insertOne(debtDoc);
        debtId = insertedId;



        return res.status(201).json({
            success: true,
            message: 'Deuda registrada correctamente',
            data: { debt_id: debtId, user_id, type, total_amount: parsedAmount, remaining_balance: remainingBalance, status },
            error: null,
        });

    } catch (error) {
        console.error('[POST /api/wallet/debts]', error);
        return res.status(500).json({
            success: false,
            message: 'Error al registrar la deuda',
            data: null,
            error: error.message,
        });
    }
});

// -----------------------------------------------------------------------------

/**
 * GET /api/wallet/debts/:user_id
 * Deudas activas de un asesor
 */
router.get('/debts/:user_id', authenticate, async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const { user_id } = req.params;
        const { status } = req.query; // ?status=active | paid | cancelled

        if (!ObjectId.isValid(user_id)) {
            return res.status(400).json({
                success: false,
                message: 'El parámetro user_id no es un ObjectId válido',
                data: null,
                error: null,
            });
        }

        const match = { user_id: new ObjectId(user_id) };
        if (status) match.status = status;

        const debts = await db.collection('debts').aggregate([
            { $match: match },

            // Populate created_by
            {
                $lookup: {
                    from: 'usuarios',
                    localField: 'created_by',
                    foreignField: '_id',
                    as: 'created_by',
                    pipeline: [{ $project: { name: 1, username: 1 } }],
                },
            },
            { $unwind: { path: '$created_by', preserveNullAndEmptyArrays: true } },

            { $sort: { created_at: -1 } },
        ]).toArray();

        return res.status(200).json({
            success: true,
            message: `Se encontraron ${debts.length} deudas`,
            data: { debts },
            error: null,
        });

    } catch (error) {
        console.error('[GET /api/wallet/debts/:user_id]', error);
        return res.status(500).json({
            success: false,
            message: 'Error al consultar las deudas',
            data: null,
            error: error.message,
        });
    }
});

// -----------------------------------------------------------------------------

/**
 * POST /api/wallet/debts/:debt_id/payment
 * Aplicar un pago parcial o total a una deuda
 */
router.post('/debts/:debt_id/payment', authenticate, authorize(['Administrador']), async (req, res) => {
    const client = req.app.locals.mongoClient;
    const db = client.db(DB_NAME);

    try {
        const { debt_id } = req.params;
        const { amount, description } = req.body;
        const created_by = req.user.id;

        // ── Validaciones ────────────────────────────────────────────────────────
        if (!ObjectId.isValid(debt_id)) {
            return res.status(400).json({
                success: false,
                message: 'El parámetro debt_id no es un ObjectId válido',
                data: null,
                error: null,
            });
        }

        if (!amount || isNaN(amount) || amount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'El monto debe ser un número mayor a 0',
                data: null,
                error: null,
            });
        }

        const debt = await db.collection('debts').findOne({ _id: new ObjectId(debt_id) });

        if (!debt) {
            return res.status(404).json({
                success: false,
                message: 'Deuda no encontrada',
                data: null,
                error: null,
            });
        }

        if (debt.comision_id || debt.type === 'penalty') {
            return res.status(400).json({
                success: false,
                message: 'Los abonos a penalizaciones por cancelación están bloqueados en Cartera y deben gestionarse desde el módulo de Comisiones (flujo de Parcialidades).',
                data: null,
                error: null,
            });
        }

        if (debt.loan_id || debt.type === 'loan') {
            return res.status(400).json({
                success: false,
                message: 'Los abonos a préstamos están bloqueados en Cartera y deben gestionarse desde el módulo de Préstamos.',
                data: null,
                error: null,
            });
        }

        if (debt.status !== 'active') {
            return res.status(400).json({
                success: false,
                message: `No se puede abonar a una deuda con estatus '${debt.status}'`,
                data: null,
                error: null,
            });
        }

        const remaining = parseFloat(debt.remaining_balance.toString());

        if (amount > remaining) {
            return res.status(400).json({
                success: false,
                message: `El monto ($${amount}) excede el saldo restante ($${remaining})`,
                data: null,
                error: null,
            });
        }

        const newBalance = parseFloat((remaining - amount).toFixed(2));
        const newStatus = newBalance === 0 ? 'paid' : 'active';
        const now = new Date();

        // 1. Actualizar deuda
        await db.collection('debts').updateOne(
            { _id: new ObjectId(debt_id) },
            {
                $set: {
                    remaining_balance: toDecimal(newBalance),
                    status: newStatus,
                    updated_at: now,
                },
            }
        );

        // 2. Registrar transacción de pago
        await db.collection('walletTransactions').insertOne({
            user_id: debt.user_id,
            type: 'debit',
            amount: toDecimal(amount),
            concept: 'payment',
            description: description ?? `Pago a deuda — ${debt.description}`,
            debt_id: new ObjectId(debt_id),
            comision_id: debt.comision_id ? new ObjectId(debt.comision_id) : null,
            reference_date: now,
            created_by: new ObjectId(created_by),
            created_at: now,
        });

        // 3. Sincronización bidireccional con Comisiones si la deuda proviene de una cancelación
        if (debt.comision_id) {
            const comisionId = new ObjectId(debt.comision_id);
            const idMatches = [comisionId, comisionId.toString(), debt.comision_id];
            const statusPagada = await db.collection('estatus').findOne({ order: 6 });

            if (newStatus === 'paid' && statusPagada) {
                await db.collection('comisiones-participantes').updateOne(
                    { comision_id: { $in: idMatches }, user: debt.user_id },
                    { $set: { status: statusPagada._id, updated_at: now } }
                );
            }

            const allDebts = await db.collection('debts').find({ comision_id: { $in: idMatches } }).toArray();
            const allPaid = allDebts.length > 0 && allDebts.every(d =>
                d._id.toString() === debt_id ? newStatus === 'paid' : (d.status === 'paid' || parseFloat(d.remaining_balance?.toString() || 0) <= 0)
            );

            if (allPaid && statusPagada) {
                await db.collection('comisiones-ubicaciones').updateOne(
                    { _id: comisionId },
                    { $set: { status: statusPagada._id, updated_at: now } }
                );
                await db.collection('comisiones-participantes').updateMany(
                    { comision_id: { $in: idMatches } },
                    { $set: { status: statusPagada._id, updated_at: now } }
                );
            } else {
                await db.collection('comisiones-ubicaciones').updateOne(
                    { _id: comisionId },
                    { $set: { updated_at: now } }
                );
            }
        }

        return res.status(200).json({
            success: true,
            message: newStatus === 'paid'
                ? 'Deuda liquidada correctamente'
                : `Pago aplicado. Saldo restante: $${newBalance}`,
            data: {
                debt_id,
                amount_paid: amount,
                remaining_balance: newBalance,
                status: newStatus,
            },
            error: null,
        });

    } catch (error) {
        console.error('[POST /api/wallet/debts/:debt_id/payment]', error);
        return res.status(500).json({
            success: false,
            message: 'Error al aplicar el pago',
            data: null,
            error: error.message,
        });
    }
});

// -----------------------------------------------------------------------------

/**
 * PATCH /api/wallet/debts/:debt_id/cancel
 * Cancelar una deuda activa
 */
router.patch('/debts/:debt_id/cancel', authenticate, authorize(['Administrador', 'Director']), async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const { debt_id } = req.params;

        if (!ObjectId.isValid(debt_id)) {
            return res.status(400).json({
                success: false,
                message: 'El parámetro debt_id no es un ObjectId válido',
                data: null,
                error: null,
            });
        }

        const debt = await db.collection('debts').findOne({ _id: new ObjectId(debt_id) });

        if (!debt) {
            return res.status(404).json({
                success: false,
                message: 'Deuda no encontrada',
                data: null,
                error: null,
            });
        }

        if (debt.status !== 'active') {
            return res.status(400).json({
                success: false,
                message: `Solo se pueden cancelar deudas activas. Estatus actual: '${debt.status}'`,
                data: null,
                error: null,
            });
        }

        await db.collection('debts').updateOne(
            { _id: new ObjectId(debt_id) },
            { $set: { status: 'cancelled', updated_at: new Date() } }
        );

        return res.status(200).json({
            success: true,
            message: 'Deuda cancelada correctamente',
            data: { debt_id, status: 'cancelled' },
            error: null,
        });

    } catch (error) {
        console.error('[PATCH /api/wallet/debts/:debt_id/cancel]', error);
        return res.status(500).json({
            success: false,
            message: 'Error al cancelar la deuda',
            data: null,
            error: error.message,
        });
    }
});

// =============================================================================
// wallet TRANSACTIONS
// =============================================================================

/**
 * GET /api/wallet/:user_id/transactions
 * Historial de transacciones + saldo neto
 */
router.get('/:user_id/transactions', authenticate, async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const { user_id } = req.params;
        const page = parseInt(req.query.page ?? 1);
        const limit = parseInt(req.query.limit ?? 20);
        const concept = req.query.concept; // ?concept=commission|loan|penalty|payment
        const type = req.query.type;    // ?type=credit|debit
        const skip = (page - 1) * limit;

        if (!ObjectId.isValid(user_id)) {
            return res.status(400).json({
                success: false,
                message: 'El parámetro user_id no es un ObjectId válido',
                data: null,
                error: null,
            });
        }

        const targetUserId = user_id;
        const currentUserId = req.user.id;
        const roleName = req.user.roleName;

        const isAdminOrDirector = ['Administrador', 'Director', 'Desarrollador'].includes(roleName);
        const isSelf = currentUserId === targetUserId;
        let isAllowed = isAdminOrDirector || isSelf;

        if (!isAllowed && roleName === 'Gerente') {
            const sub = await db.collection('usuarios').findOne({
                _id: new ObjectId(targetUserId),
                manager_ids: new ObjectId(currentUserId)
            });
            if (sub) isAllowed = true;
        }

        if (!isAllowed) {
            return res.status(403).json({
                success: false,
                message: 'Acceso denegado a las transacciones de este usuario',
                data: null,
                error: 'Permiso denegado'
            });
        }

        const match = { user_id: new ObjectId(user_id) };
        if (concept) match.concept = concept;
        if (type) match.type = type;

        const [transactions, total, balance] = await Promise.all([

            // Transacciones paginadas
            db.collection('walletTransactions').aggregate([
                { $match: match },

                // Populate debt_id
                {
                    $lookup: {
                        from: 'debts',
                        localField: 'debt_id',
                        foreignField: '_id',
                        as: 'debt',
                        pipeline: [{ $project: { type: 1, description: 1, status: 1 } }],
                    },
                },
                { $unwind: { path: '$debt', preserveNullAndEmptyArrays: true } },

                // Populate comision_id
                {
                    $lookup: {
                        from: 'comisiones-ubicaciones',
                        localField: 'comision_id',
                        foreignField: '_id',
                        as: 'comision',
                        pipeline: [{ $project: { location: 1, commission_type: 1, sale_price: 1 } }],
                    },
                },
                { $unwind: { path: '$comision', preserveNullAndEmptyArrays: true } },

                { $sort: { created_at: -1 } },
                { $skip: skip },
                { $limit: limit },
            ]).toArray(),

            // Total de documentos para paginación
            db.collection('walletTransactions').countDocuments(match),

            // Saldo neto (siempre sobre todas las transacciones, sin filtros)
            netBalance(db, user_id),
        ]);

        return res.status(200).json({
            success: true,
            message: `Se encontraron ${total} transacciones`,
            data: {
                net_balance: balance,
                pagination: {
                    total,
                    page,
                    limit,
                    total_pages: Math.ceil(total / limit),
                },
                transactions,
            },
            error: null,
        });

    } catch (error) {
        console.error('[GET /api/wallet/:user_id/transactions]', error);
        return res.status(500).json({
            success: false,
            message: 'Error al consultar las transacciones',
            data: null,
            error: error.message,
        });
    }
});

// -----------------------------------------------------------------------------

/**
 * POST /api/wallet/:user_id/transactions/credit
 * Registrar un crédito manual (ej: comisión pagada)
 */
router.post('/:user_id/transactions/credit', authenticate, authorize(['Administrador']), async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const { user_id } = req.params;
        const { amount, concept, description, comision_id } = req.body;
        const created_by = req.user._id;

        if (!ObjectId.isValid(user_id)) {
            return res.status(400).json({
                success: false,
                message: 'El parámetro user_id no es un ObjectId válido',
                data: null,
                error: null,
            });
        }

        if (!amount || isNaN(amount) || amount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'El monto debe ser un número mayor a 0',
                data: null,
                error: null,
            });
        }

        if (!['commission', 'loan', 'penalty', 'payment'].includes(concept)) {
            return res.status(400).json({
                success: false,
                message: "El campo concept debe ser: commission | loan | penalty | payment",
                data: null,
                error: null,
            });
        }

        const now = new Date();

        const { insertedId } = await db.collection('walletTransactions').insertOne({
            user_id: new ObjectId(user_id),
            type: 'credit',
            amount: toDecimal(amount),
            concept,
            description: description ?? 'Crédito manual',
            debt_id: null,
            comision_id: comision_id ? new ObjectId(comision_id) : null,
            reference_date: now,
            created_by: new ObjectId(created_by),
            created_at: now,
        });

        const balance = await netBalance(db, user_id);

        return res.status(201).json({
            success: true,
            message: 'Crédito registrado correctamente',
            data: {
                transaction_id: insertedId,
                amount,
                concept,
                net_balance: balance,
            },
            error: null,
        });

    } catch (error) {
        console.error('[POST /api/wallet/:user_id/transactions/credit]', error);
        return res.status(500).json({
            success: false,
            message: 'Error al registrar el crédito',
            data: null,
            error: error.message,
        });
    }
});

// =============================================================================
// HERRAMIENTAS DE SOPORTE (SOLO DESARROLLADOR)
// =============================================================================

async function scanWalletIntegrity(db) {
    const [txs, debts, comisiones, usuarios] = await Promise.all([
        db.collection('walletTransactions').find({}).toArray(),
        db.collection('debts').find({}).toArray(),
        db.collection('comisiones-ubicaciones').find({}).project({ _id: 1, location: 1 }).toArray(),
        db.collection('usuarios').find({}).project({ _id: 1, name: 1 }).toArray(),
    ]);

    const comSet = new Map(comisiones.map(c => [c._id.toString(), c.location?.text || 'Sin ubicación']));
    const userMap = new Map(usuarios.map(u => [u._id.toString(), u.name || 'Desconocido']));
    const debtMap = new Map(debts.map(d => [d._id.toString(), d]));

    // 1. Créditos duplicados por (user_id, comision_id)
    const creditGroups = new Map();
    for (const t of txs) {
        if (t.type !== 'credit' || t.concept !== 'commission' || !t.comision_id) continue;
        const key = `${t.user_id?.toString()}_${t.comision_id.toString()}`;
        if (!creditGroups.has(key)) creditGroups.set(key, []);
        creditGroups.get(key).push(t);
    }
    const duplicate_credits = [];
    for (const [, list] of creditGroups.entries()) {
        if (list.length > 1) {
            list.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            duplicate_credits.push({
                user_id: list[0].user_id?.toString(),
                user_name: userMap.get(list[0].user_id?.toString()) || 'Desconocido',
                comision_id: list[0].comision_id?.toString(),
                location: comSet.get(list[0].comision_id?.toString()) || '(eliminada)',
                count: list.length,
                tx_ids: list.map(x => x._id.toString()),
                duplicate_tx_ids: list.slice(1).map(x => x._id.toString()),
                duplicate_amount: parseFloat(list.slice(1).reduce((s, x) => s + parseFloat(x.amount?.toString() || 0), 0).toFixed(2)),
            });
        }
    }

    // 2. Deudas huérfanas (sin comisión existente)
    const orphan_debts = [];
    for (const d of debts) {
        if (d.type === 'loan' || !d.comision_id) continue;
        if (!comSet.has(d.comision_id.toString())) {
            orphan_debts.push({
                debt_id: d._id.toString(),
                user_id: d.user_id?.toString(),
                user_name: userMap.get(d.user_id?.toString()) || 'Desconocido',
                comision_id: d.comision_id.toString(),
                description: d.description || '',
                total_amount: parseFloat(d.total_amount?.toString() || 0),
                remaining_balance: parseFloat(d.remaining_balance?.toString() || 0),
                status: d.status,
            });
        }
    }

    // 3. Transacciones huérfanas (comisión o deuda inexistente)
    const orphan_txs = [];
    for (const t of txs) {
        const missingCom = Boolean(t.comision_id && !comSet.has(t.comision_id.toString()));
        const missingDebt = Boolean(t.debt_id && !debtMap.has(t.debt_id.toString()));
        if (missingCom || missingDebt) {
            orphan_txs.push({
                tx_id: t._id.toString(),
                user_id: t.user_id?.toString(),
                user_name: userMap.get(t.user_id?.toString()) || 'Desconocido',
                type: t.type,
                concept: t.concept,
                amount: parseFloat(t.amount?.toString() || 0),
                reason: missingCom && missingDebt ? 'comision+deuda' : (missingCom ? 'comision_inexistente' : 'deuda_inexistente'),
                description: t.description || '',
            });
        }
    }

    // 4. Desfase entre debts y suma de abonos en walletTransactions
    const paidByDebt = new Map();
    for (const t of txs) {
        if (!t.debt_id || t.type !== 'debit') continue;
        const k = t.debt_id.toString();
        paidByDebt.set(k, (paidByDebt.get(k) || 0) + parseFloat(t.amount?.toString() || 0));
    }
    const debt_mismatches = [];
    for (const d of debts) {
        if (d.status === 'cancelled') continue;
        const tot = parseFloat(d.total_amount?.toString() || 0);
        const rem = parseFloat(d.remaining_balance?.toString() || 0);
        const paid = parseFloat((paidByDebt.get(d._id.toString()) || 0).toFixed(2));
        const expectedRem = Math.max(0, parseFloat((tot - paid).toFixed(2)));
        const expectedStatus = expectedRem <= 0.005 ? 'paid' : 'active';
        if (Math.abs(expectedRem - rem) > 0.02 || expectedStatus !== d.status) {
            debt_mismatches.push({
                debt_id: d._id.toString(),
                user_id: d.user_id?.toString(),
                user_name: userMap.get(d.user_id?.toString()) || 'Desconocido',
                description: d.description || '',
                total_amount: tot,
                paid_in_wallet: paid,
                current_remaining: rem,
                expected_remaining: expectedRem,
                current_status: d.status,
                expected_status: expectedStatus,
            });
        }
    }

    return {
        summary: {
            duplicate_credits: duplicate_credits.length,
            orphan_debts: orphan_debts.length,
            orphan_txs: orphan_txs.length,
            debt_mismatches: debt_mismatches.length,
            total_issues: duplicate_credits.length + orphan_debts.length + orphan_txs.length + debt_mismatches.length,
        },
        duplicate_credits,
        orphan_debts,
        orphan_txs,
        debt_mismatches,
    };
}

/**
 * GET /api/wallet/dev-integrity
 * Diagnóstico de integridad de Cartera (solo Desarrollador).
 */
router.get('/dev-integrity', authenticate, authorize(['Desarrollador']), async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const report = await scanWalletIntegrity(db);
        return res.status(200).json({ success: true, data: report });
    } catch (error) {
        console.error('[GET /api/wallet/dev-integrity]', error);
        return res.status(500).json({ success: false, message: 'Error al ejecutar diagnóstico de integridad', error: error.message });
    }
});

/**
 * POST /api/wallet/dev-integrity/fix
 * Repara inconsistencias detectadas por /dev-integrity (solo Desarrollador).
 */
router.post('/dev-integrity/fix', authenticate, authorize(['Desarrollador']), async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const { fix_type, reason } = req.body || {};
        const cleanReason = String(reason || '').trim();
        if (cleanReason.length < 3) {
            return res.status(400).json({ success: false, message: 'Debes indicar un motivo de al menos 3 caracteres.' });
        }
        const allowed = ['fix_debt_balances', 'remove_duplicate_credits', 'remove_orphan_debts', 'remove_orphan_txs'];
        if (!allowed.includes(fix_type)) {
            return res.status(400).json({ success: false, message: 'Tipo de reparación inválido.' });
        }

        const report = await scanWalletIntegrity(db);
        const now = new Date();
        let affected = 0;
        let before = null;
        let after = null;

        if (fix_type === 'fix_debt_balances') {
            before = report.debt_mismatches;
            for (const m of report.debt_mismatches) {
                await db.collection('debts').updateOne(
                    { _id: new ObjectId(m.debt_id) },
                    {
                        $set: {
                            remaining_balance: toDecimal(m.expected_remaining.toFixed(2)),
                            status: m.expected_status,
                            updated_at: now,
                        },
                    }
                );
                affected++;
            }
            after = { fixed: affected };
        } else if (fix_type === 'remove_duplicate_credits') {
            before = report.duplicate_credits;
            const idsToDelete = report.duplicate_credits.flatMap(g => g.duplicate_tx_ids.map(id => new ObjectId(id)));
            if (idsToDelete.length > 0) {
                const delRes = await db.collection('walletTransactions').deleteMany({ _id: { $in: idsToDelete } });
                affected = delRes.deletedCount;
            }
            after = { deleted: affected };
        } else if (fix_type === 'remove_orphan_debts') {
            before = report.orphan_debts;
            const idsToDelete = report.orphan_debts.map(d => new ObjectId(d.debt_id));
            if (idsToDelete.length > 0) {
                const delRes = await db.collection('debts').deleteMany({ _id: { $in: idsToDelete } });
                affected = delRes.deletedCount;
            }
            after = { deleted: affected };
        } else if (fix_type === 'remove_orphan_txs') {
            before = report.orphan_txs;
            const idsToDelete = report.orphan_txs.map(t => new ObjectId(t.tx_id));
            if (idsToDelete.length > 0) {
                const delRes = await db.collection('walletTransactions').deleteMany({ _id: { $in: idsToDelete } });
                affected = delRes.deletedCount;
            }
            after = { deleted: affected };
        }

        await recordDevAudit(db, {
            actor: req.user,
            action: `wallet_integrity_${fix_type}`,
            target_type: 'wallet_integrity',
            target_id: null,
            reason: cleanReason,
            before,
            after,
        });

        return res.status(200).json({
            success: true,
            message: `Reparación completada (${affected} registro(s) ajustado(s)).`,
            data: { fix_type, affected },
        });
    } catch (error) {
        console.error('[POST /api/wallet/dev-integrity/fix]', error);
        return res.status(500).json({ success: false, message: 'Error al reparar integridad de cartera', error: error.message });
    }
});

/**
 * POST /api/wallet/:user_id/dev-adjustment
 * Ajuste manual de cartera (crédito o débito con motivo obligatorio, solo Desarrollador).
 */
router.post('/:user_id/dev-adjustment', authenticate, authorize(['Desarrollador']), async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const { user_id } = req.params;
        if (!ObjectId.isValid(user_id)) {
            return res.status(400).json({ success: false, message: 'ID de usuario inválido.' });
        }
        const { type, amount, description, reference_date, reason } = req.body || {};
        if (!['credit', 'debit'].includes(type)) {
            return res.status(400).json({ success: false, message: 'Tipo inválido (usa credit o debit).' });
        }
        const numAmount = parseFloat(amount);
        if (!Number.isFinite(numAmount) || numAmount <= 0) {
            return res.status(400).json({ success: false, message: 'El monto debe ser mayor a 0.' });
        }
        const cleanDesc = String(description || '').trim();
        const cleanReason = String(reason || '').trim();
        if (!cleanDesc) {
            return res.status(400).json({ success: false, message: 'La descripción es obligatoria.' });
        }
        if (cleanReason.length < 3) {
            return res.status(400).json({ success: false, message: 'El motivo de auditoría debe tener al menos 3 caracteres.' });
        }

        const userOid = new ObjectId(user_id);
        const userDoc = await db.collection('usuarios').findOne({ _id: userOid }, { projection: { _id: 1, name: 1 } });
        if (!userDoc) {
            return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
        }

        const refDate = reference_date ? new Date(reference_date) : new Date();
        if (Number.isNaN(refDate.getTime())) {
            return res.status(400).json({ success: false, message: 'Fecha de referencia inválida.' });
        }

        const txDoc = {
            user_id: userOid,
            type,
            amount: toDecimal(numAmount.toFixed(2)),
            concept: 'adjustment',
            description: cleanDesc,
            debt_id: null,
            comision_id: null,
            reference_date: refDate,
            created_by: new ObjectId(req.user.id),
            audit_reason: cleanReason,
            created_at: refDate,
        };
        const ins = await db.collection('walletTransactions').insertOne(txDoc);
        txDoc._id = ins.insertedId;

        await recordDevAudit(db, {
            actor: req.user,
            action: 'wallet_adjustment',
            target_type: 'user',
            target_id: userOid,
            reason: cleanReason,
            after: { ...txDoc, amount: numAmount.toFixed(2), user_name: userDoc.name },
        });

        const newBalance = await netBalance(db, user_id);
        return res.status(201).json({
            success: true,
            message: `Ajuste (${type === 'credit' ? 'abono' : 'cargo'}) de $${numAmount.toLocaleString('es-MX', { minimumFractionDigits: 2 })} registrado para ${userDoc.name}.`,
            data: { transaction_id: ins.insertedId, new_balance: newBalance },
        });
    } catch (error) {
        console.error('[POST /api/wallet/:user_id/dev-adjustment]', error);
        return res.status(500).json({ success: false, message: 'Error al registrar ajuste manual', error: error.message });
    }
});

// =============================================================================
// CARTERA AGGREGATION
// =============================================================================

/**
 * GET /api/wallet/cartera?periodo=actual|todo|YYYY-MM-DD
 * Estado de cuenta de cada persona, agrupado por gerencia. Cada rol recibe solo
 * las cuentas que puede ver (ver services/carteraService.js).
 */
router.get('/cartera', authenticate, async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const data = await resumenCartera(db, req.user, req.query.periodo);
        return res.status(200).json({ success: true, data });
    } catch (error) {
        console.error('[GET /api/wallet/cartera]', error);
        return res.status(500).json({ success: false, message: 'Error al consultar la cartera', data: null });
    }
});

/**
 * GET /api/wallet/cartera/:user_id?periodo=
 * Movimientos, comisiones en proceso y deudas de una cuenta.
 */
router.get('/cartera/:user_id', authenticate, async (req, res) => {
    try {
        const db = req.app.locals.mongoClient.db(DB_NAME);
        const data = await detalleCartera(db, req.user, req.params.user_id, req.query.periodo);
        if (!data) {
            return res.status(404).json({ success: false, message: 'Cuenta no disponible', data: null });
        }
        return res.status(200).json({ success: true, data });
    } catch (error) {
        console.error('[GET /api/wallet/cartera/:user_id]', error);
        return res.status(500).json({ success: false, message: 'Error al consultar la cuenta', data: null });
    }
});

module.exports = router;
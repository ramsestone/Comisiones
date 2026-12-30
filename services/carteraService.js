const { ObjectId } = require('mongodb');
const { getSystemConfig } = require('./systemConfigService');

// La cartera funciona como una cuenta: las comisiones aprobadas entran, los abonos a
// descomisiones y préstamos se descuentan y los pagos de comisiones salen.
// Todo se lee de walletTransactions; aquí no se modifica nada.

const ZONA = 'America/Mexico_City';
const DIA = 24 * 60 * 60 * 1000;
// Pagos separados por menos días pertenecen al mismo corte
const DIAS_MISMO_CORTE = 5;

const num = (v) => parseFloat(v?.toString() || 0) || 0;
// Redondea igual los montos positivos y negativos
const r2 = (v) => (Math.sign(v) * Math.round((Math.abs(v) + 1e-9) * 100)) / 100 || 0;
const montoDe = (p) => num(p.adjusted_commission ?? p.commission_amount);

const diaClave = (f) => f.toLocaleDateString('sv-SE', { timeZone: ZONA });
const diaTexto = (f) => f.toLocaleDateString('es-MX', { timeZone: ZONA, day: 'numeric', month: 'long', year: 'numeric' });

// ─── Periodos ─────────────────────────────────────────────────────────────────

/**
 * Los periodos van de un corte de pago al siguiente. El corte se reconoce por los
 * pagos de comisiones registrados, porque no tiene una fecha fija en el calendario.
 * Cada periodo cubre (desde, hasta]; el actual no tiene fin.
 */
async function obtenerPeriodos(db) {
  const cfg = await getSystemConfig(db);
  const diasMismoCorte = Number(cfg.cartera?.dias_mismo_corte) || DIAS_MISMO_CORTE;
  const pagos = await db.collection('walletTransactions').aggregate([
    { $match: { type: 'debit', concept: 'payment', debt_id: null } },
    { $group: { _id: { $dateToString: { date: '$created_at', format: '%Y-%m-%d', timezone: ZONA } }, ultimo: { $max: '$created_at' }, primero: { $min: '$created_at' } } },
    { $sort: { _id: 1 } },
  ]).toArray();

  const cortes = [];
  for (const p of pagos) {
    const previo = cortes[cortes.length - 1];
    if (previo && p.primero - previo.ultimo <= diasMismoCorte * DIA) previo.ultimo = p.ultimo;
    else cortes.push({ ultimo: p.ultimo });
  }

  const cerrados = cortes.map((c, i) => ({
    id: diaClave(c.ultimo),
    nombre: `Corte del ${diaTexto(c.ultimo)}`,
    desde: cortes[i - 1]?.ultimo ?? null,
    hasta: c.ultimo,
    abierto: false,
  })).reverse();
  const ultimo = cortes[cortes.length - 1]?.ultimo ?? null;

  return [
    { id: 'actual', nombre: ultimo ? `Periodo actual (desde el ${diaTexto(ultimo)})` : 'Periodo actual', desde: ultimo, hasta: null, abierto: true },
    ...cerrados,
    { id: 'todo', nombre: 'Todo el histórico', desde: null, hasta: null, abierto: true },
  ];
}

const elegirPeriodo = (periodos, id) => periodos.find(p => p.id === id) || periodos[0];

// ─── Permisos ─────────────────────────────────────────────────────────────────

/**
 * Cuentas que puede ver cada rol: Dirección, Administración y Desarrollador, todas las
 * de directores, gerentes y asesores; Gerencia, la suya y las de su equipo; Asesor, solo la suya.
 */
async function cuentasVisibles(db, usuario) {
  const yo = new ObjectId(usuario.id);
  const filtro = { active: true };
  const verTodas = ['Director', 'Administrador', 'Desarrollador'].includes(usuario.roleName);
  if (usuario.roleName === 'Gerente') filtro.$or = [{ _id: yo }, { manager_ids: yo }];
  else if (!verTodas) filtro._id = yo;

  const rolesVisibles = verTodas
    ? ['Director', 'Gerente', 'Asesor']
    : ['Asesor', 'Gerente'];

  return db.collection('usuarios').aggregate([
    { $match: filtro },
    { $lookup: { from: 'roles', localField: 'role', foreignField: '_id', as: 'r' } },
    { $project: { name: 1, manager_ids: 1, rol: { $first: '$r.name' } } },
    { $match: { rol: { $in: rolesVisibles } } },
  ]).toArray();
}

// ─── Datos por cuenta ─────────────────────────────────────────────────────────

const enPeriodo = ({ desde, hasta }) => ({
  $and: [
    ...(desde ? [{ $gt: ['$created_at', desde] }] : []),
    ...(hasta ? [{ $lte: ['$created_at', hasta] }] : []),
  ],
});

// Saldo y movimientos del periodo, por persona
async function saldosDe(db, ids, periodo) {
  const monto = { $toDouble: '$amount' };
  const si = (...cond) => ({ $sum: { $cond: [{ $and: [enPeriodo(periodo), ...cond] }, monto, 0] } });
  const credito = { $eq: ['$type', 'credit'] };
  const debito = { $eq: ['$type', 'debit'] };
  const comision = { $eq: ['$concept', 'commission'] };
  const conDeuda = { $ne: [{ $ifNull: ['$debt_id', null] }, null] };

  const filas = await db.collection('walletTransactions').aggregate([
    { $match: { user_id: { $in: ids }, ...(periodo.hasta ? { created_at: { $lte: periodo.hasta } } : {}) } },
    {
      $group: {
        _id: '$user_id',
        saldo: { $sum: { $cond: [credito, monto, { $multiply: [monto, -1] }] } },
        comisiones: si(credito, comision),
        otros: si(credito, { $not: [comision] }),
        descuentos: si(debito, conDeuda),
        pagado: si(debito, { $not: [conDeuda] }),
      },
    },
  ]).toArray();
  return new Map(filas.map(f => [f._id.toString(), f]));
}

/**
 * Lo que aún no llega a la cuenta: comisiones sin aprobar, descuentos (parcialidades)
 * por autorizar y descomisiones por aprobar.
 */
async function pendientesDe(db, ids) {
  const estatus = await db.collection('estatus').find({ order: { $in: [1, 3, 7] } }).toArray();
  const nombreEstatus = new Map(estatus.map(e => [e._id.toString(), e.name]));
  const comisiones = await db.collection('comisiones-ubicaciones')
    .find({ status: { $in: estatus.map(e => e._id) } })
    .project({ location: 1, development: 1, concept: 1, status: 1, is_cancellation: 1, penalty_target: 1, register_date: 1 })
    .toArray();
  const porId = new Map(comisiones.map(c => [c._id.toString(), c]));

  const [participantes, parcialidades, abonosPrestamo] = await Promise.all([
    db.collection('comisiones-participantes')
      .find({ user: { $in: ids }, comision_id: { $in: comisiones.map(c => c._id) } })
      .project({ comision_id: 1, user: 1, commission_amount: 1, adjusted_commission: 1 }).toArray(),
    db.collection('cancellation_installments').find({ status: { $in: ['pending_approval', 'correction'] } }).toArray(),
    db.collection('loan_installments').find({ status: { $in: ['pending_approval', 'correction'] } }).toArray(),
  ]);

  const res = new Map(ids.map(id => [id.toString(), { comisiones: [], descuentos: [], descomisiones: [] }]));
  for (const p of participantes) {
    const c = porId.get(p.comision_id.toString());
    const monto = r2(montoDe(p));
    const fila = {
      ubicacion: c.location?.text || 'Sin ubicación',
      desarrollo: c.development?.text || '',
      concepto: c.concept?.text || '',
      estatus: nombreEstatus.get(c.status.toString()),
      fecha: c.register_date,
      monto: Math.abs(monto),
    };
    const destino = res.get(p.user.toString());
    if (!c.is_cancellation && monto > 0) destino.comisiones.push(fila);
    // Las cancelaciones con penalización al cliente no pasan por la cartera
    else if (c.is_cancellation && c.penalty_target === 'miembros' && monto < 0) destino.descomisiones.push(fila);
  }

  const idsParc = parcialidades.map(i => new ObjectId(String(i.comision_id)));
  const ubicaciones = new Map((await db.collection('comisiones-ubicaciones')
    .find({ _id: { $in: idsParc } }).project({ location: 1 }).toArray())
    .map(c => [c._id.toString(), c.location?.text]));
  for (const i of parcialidades) {
    for (const it of i.items || []) {
      const destino = res.get(String(it.user_id));
      if (!destino || !(num(it.amount) > 0)) continue;
      destino.descuentos.push({
        ubicacion: ubicaciones.get(String(i.comision_id)) || 'Sin ubicación',
        concepto: `Parcialidad ${i.installment_number}`,
        estatus: i.status === 'correction' ? 'En corrección' : 'Por autorizar',
        fecha: i.created_at,
        monto: r2(num(it.amount)),
      });
    }
  }

  if (abonosPrestamo.length) {
    const loanIds = [...new Set(abonosPrestamo.map(a => a.loan_id).filter(Boolean))];
    const prestamos = await db.collection('loans')
      .find({ _id: { $in: loanIds } })
      .project({ beneficiary_id: 1, description: 1 })
      .toArray();
    const prestamoPorId = new Map(prestamos.map(l => [l._id.toString(), l]));
    for (const a of abonosPrestamo) {
      const loan = prestamoPorId.get(String(a.loan_id));
      if (!loan) continue;
      const destino = res.get(String(loan.beneficiary_id));
      if (!destino || !(num(a.amount) > 0)) continue;
      destino.descuentos.push({
        ubicacion: 'Préstamo',
        desarrollo: loan.description || '',
        concepto: `Abono #${a.installment_number}`,
        estatus: a.status === 'correction' ? 'En corrección' : 'Por autorizar',
        fecha: a.created_at,
        monto: r2(num(a.amount)),
      });
    }
  }
  return res;
}

const deudasActivas = (db, ids) => db.collection('debts')
  .find({ user_id: { $in: ids }, status: 'active' }).sort({ created_at: 1 }).toArray();

const suma = (filas) => r2(filas.reduce((s, f) => s + f.monto, 0));

function armarCuenta(id, periodo, saldos, pendientes, deudas) {
  const s = saldos.get(id) || {};
  const cuenta = {
    saldo: r2(num(s.saldo)),
    comisiones: r2(num(s.comisiones)),
    otros: r2(num(s.otros)),
    descuentos: r2(num(s.descuentos)),
    pagado: r2(num(s.pagado)),
  };
  // Se obtiene por diferencia para que la suma cuadre al centavo
  cuenta.inicial = r2(cuenta.saldo - cuenta.comisiones - cuenta.otros + cuenta.descuentos + cuenta.pagado);

  if (periodo.abierto) {
    const p = pendientes.get(id);
    const total = (tipo) => r2(deudas
      .filter(d => d.user_id.toString() === id && (d.type === 'loan') === (tipo === 'loan'))
      .reduce((t, d) => t + num(d.remaining_balance), 0));
    cuenta.en_proceso = suma(p.comisiones);
    cuenta.por_autorizar = suma(p.descuentos);
    cuenta.estimado = r2(cuenta.saldo + cuenta.en_proceso - cuenta.por_autorizar);
    cuenta.deuda_descomisiones = total('penalty');
    cuenta.deuda_prestamos = total('loan');
    cuenta.descomisiones_por_aprobar = suma(p.descomisiones);
  }
  cuenta.con_movimientos = Object.values(cuenta).some(v => Math.abs(v) >= 0.005);
  return cuenta;
}

// ─── Consultas públicas ───────────────────────────────────────────────────────

const publico = ({ id, nombre, desde, hasta, abierto }) => ({ id, nombre, desde, hasta, abierto });

/** Resumen de todas las cuentas visibles, agrupadas por gerencia. */
async function resumenCartera(db, usuario, periodoId) {
  const [periodos, usuarios] = await Promise.all([obtenerPeriodos(db), cuentasVisibles(db, usuario)]);
  const periodo = elegirPeriodo(periodos, periodoId);
  const ids = usuarios.map(u => u._id);
  const [saldos, pendientes, deudas] = await Promise.all([
    saldosDe(db, ids, periodo),
    periodo.abierto ? pendientesDe(db, ids) : null,
    periodo.abierto ? deudasActivas(db, ids) : null,
  ]);

  const porNombre = (a, b) => a.name.localeCompare(b.name, 'es');
  usuarios.sort(porNombre);
  const cuentas = {};
  for (const u of usuarios) {
    const id = u._id.toString();
    cuentas[id] = { id, nombre: u.name, rol: u.rol, ...armarCuenta(id, periodo, saldos, pendientes, deudas) };
  }

  const yo = String(usuario.id);
  const idsDe = (lista) => lista.map(u => u._id.toString());
  const equipoDe = (gid) => idsDe(usuarios.filter(u =>
    u.rol === 'Asesor' && (u.manager_ids || []).some(m => m.toString() === gid)));
  let grupos;
  if (usuario.roleName === 'Asesor') {
    grupos = [{ id: 'propia', nombre: 'Mi cuenta', cuentas: idsDe(usuarios) }];
  } else if (usuario.roleName === 'Gerente') {
    grupos = [
      { id: 'propia', nombre: 'Mi cuenta', cuentas: idsDe(usuarios.filter(u => u._id.toString() === yo)) },
      { id: yo, nombre: 'Mi gerencia', cuentas: equipoDe(yo) },
    ];
  } else {
    const directores = usuarios.filter(u => u.rol === 'Director');
    const gerentes = usuarios.filter(u => u.rol === 'Gerente');
    grupos = [
      ...(directores.length ? [{ id: 'directores', nombre: 'Directores', cuentas: idsDe(directores) }] : []),
      { id: 'gerentes', nombre: 'Gerentes', cuentas: idsDe(gerentes) },
      ...gerentes.map(g => ({ id: g._id.toString(), nombre: `Gerencia de ${g.name}`, gerente: g.name, cuentas: equipoDe(g._id.toString()) })),
    ];
    const agrupados = new Set(grupos.flatMap(g => g.cuentas));
    const sueltos = Object.keys(cuentas).filter(id => !agrupados.has(id));
    if (sueltos.length) grupos.push({ id: 'sin-gerencia', nombre: 'Sin gerencia asignada', cuentas: sueltos });
  }

  return { periodos: periodos.map(publico), periodo: publico(periodo), grupos, cuentas };
}

function describirMovimiento(t, deuda) {
  if (t.type === 'credit') return t.concept === 'commission' ? ['comision', 'Comisión aprobada'] : ['otro', t.description || 'Abono a la cuenta'];
  if (!t.debt_id) return ['pago', 'Pago de comisión'];
  return deuda?.type === 'loan' ? ['prestamo', 'Abono a préstamo'] : ['descomision', 'Abono a descomisión'];
}

/** Detalle de una cuenta. Devuelve null si no existe o quien consulta no puede verla. */
async function detalleCartera(db, usuario, cuentaId, periodoId) {
  if (!ObjectId.isValid(cuentaId)) return null;
  const visible = (await cuentasVisibles(db, usuario)).find(u => u._id.toString() === cuentaId);
  if (!visible) return null;

  const ids = [visible._id];
  const periodo = elegirPeriodo(await obtenerPeriodos(db), periodoId);
  const [txs, deudas, pendientes] = await Promise.all([
    db.collection('walletTransactions').find({ user_id: visible._id }).sort({ created_at: 1, _id: 1 }).toArray(),
    db.collection('debts').find({ user_id: visible._id }).sort({ created_at: 1 }).toArray(),
    periodo.abierto ? pendientesDe(db, ids) : null,
  ]);

  const deudaPorId = new Map(deudas.map(d => [d._id.toString(), d]));
  const comisionIds = [...txs, ...deudas].map(d => d.comision_id).filter(Boolean);
  const comisiones = new Map((await db.collection('comisiones-ubicaciones')
    .find({ _id: { $in: comisionIds } }).project({ location: 1, development: 1, concept: 1 }).toArray())
    .map(c => [c._id.toString(), c]));
  const lugar = (d) => {
    const c = comisiones.get(String(d?.comision_id));
    return { ubicacion: c?.location?.text || '', desarrollo: c?.development?.text || '', concepto: c?.concept?.text || '' };
  };

  let saldo = 0;
  const movimientos = [];
  for (const t of txs) {
    const monto = (t.type === 'credit' ? 1 : -1) * num(t.amount);
    saldo += monto;
    if (periodo.hasta && t.created_at > periodo.hasta) break;
    if (periodo.desde && t.created_at <= periodo.desde) continue;
    const deuda = deudaPorId.get(String(t.debt_id));
    const [tipo, titulo] = describirMovimiento(t, deuda);
    const metaLugar = (!t.comision_id && deuda?.type === 'loan')
      ? { ubicacion: 'Préstamo', desarrollo: (deuda.description || '').replace(/^Préstamo — /, ''), concepto: '' }
      : lugar(t.comision_id ? t : deuda);
    movimientos.push({ id: t._id, fecha: t.created_at, tipo, titulo, ...metaLugar, monto: r2(monto), saldo: r2(saldo) });
  }

  const saldos = await saldosDe(db, ids, periodo);
  const activas = deudas.filter(d => d.status === 'active');
  const p = pendientes?.get(cuentaId);
  return {
    periodo: publico(periodo),
    cuenta: armarCuenta(cuentaId, periodo, saldos, pendientes, activas),
    movimientos: movimientos.reverse(),
    en_proceso: p?.comisiones ?? [],
    por_autorizar: p?.descuentos ?? [],
    descomisiones_por_aprobar: p?.descomisiones ?? [],
    deudas: periodo.abierto ? activas.map(d => ({
      tipo: d.type === 'loan' ? 'Préstamo' : 'Descomisión',
      ...lugar(d),
      descripcion: d.description || '',
      fecha: d.created_at,
      total: r2(num(d.total_amount)),
      restante: r2(num(d.remaining_balance)),
    })) : [],
  };
}

module.exports = { obtenerPeriodos, resumenCartera, detalleCartera };

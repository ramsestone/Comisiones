const jwt = require('jsonwebtoken');

const JWT_SECRET      = process.env.JWT_SECRET || 'tu_secreto_seguro';
const COOKIE_NAME     = 'auth_token';
const IMPERSONATE_COOKIE_NAME = 'dev_impersonate';
const COOKIE_MAX_AGE  = 1000 * 60 * 60 * 8; // 8 horas en ms
const JWT_EXPIRES_IN  = '8h';
const DEVELOPER_ROLE  = 'Desarrollador';

const isDeveloper = (user) => Boolean(user && user.roleName === DEVELOPER_ROLE);
const isFullAccessRole = (user) => Boolean(user && ['Administrador', 'Director', DEVELOPER_ROLE].includes(user.roleName));

// ─── Payload que se guarda en el token ───────────────────────────────────────
const buildPayload = (user) => ({
  id:       user._id.toString(),
  username: user.username,
  name:     user.name,
  picture:  user.picture  || '',
  roleId:   user.role?._id?.toString()  || null,
  roleName: user.role?.name || '',
});

// ─── Crea el JWT y lo guarda en cookie httpOnly ───────────────────────────────
const setAuthCookie = (res, user) => {
  const payload = buildPayload(user);
  const token   = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge:   COOKIE_MAX_AGE,
  });

  return payload; // por si el router lo necesita
};

// ─── Limpia la cookie ─────────────────────────────────────────────────────────
const clearAuthCookie = (res) => {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
  });
  res.clearCookie(IMPERSONATE_COOKIE_NAME, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
  });
};

const setImpersonateCookie = (res, targetUserPayload) => {
  const token = jwt.sign(
    { ...targetUserPayload, impersonated: true },
    JWT_SECRET,
    { expiresIn: '2h' }
  );
  res.cookie(IMPERSONATE_COOKIE_NAME, token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge:   1000 * 60 * 60 * 2,
  });
  return token;
};

const clearImpersonateCookie = (res) => {
  res.clearCookie(IMPERSONATE_COOKIE_NAME, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
  });
};

/**
 * injectUserLocals
 * Middleware GLOBAL (app.js, antes de las rutas).
 * Disponibiliza user y permissions en TODAS las vistas EJS sin pasar nada a mano.
 */
const injectUserLocals = (req, res, next) => {
  res.locals.isDev = process.env.NODE_ENV === 'development' || process.env.ENABLE_DEV_MODE === 'true';
  res.locals.isImpersonating = false;
  res.locals.realUser = null;
  const token = req.cookies?.[COOKIE_NAME];
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      res.locals.user = decoded;
      if (decoded.roleName === DEVELOPER_ROLE) {
        const impToken = req.cookies?.[IMPERSONATE_COOKIE_NAME];
        if (impToken) {
          try {
            const impDecoded = jwt.verify(impToken, JWT_SECRET);
            res.locals.realUser = decoded;
            res.locals.isImpersonating = true;
            res.locals.user = impDecoded;
          } catch {
            clearImpersonateCookie(res);
          }
        }
      }
    } catch {
      res.locals.user = null;
    }
  } else {
    res.locals.user = null;
  }
  next();
};

// ─── Middleware: verifica el token en cada request protegido ──────────────────
const authenticate = (req, res, next) => {
  const token = req.cookies?.[COOKIE_NAME];

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'No autenticado',
      data:    null,
      error:   'Token no encontrado',
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded; // disponible en req.user para los siguientes handlers
    req.realUser = null;
    req.isImpersonating = false;

    if (decoded.roleName === DEVELOPER_ROLE) {
      const impToken = req.cookies?.[IMPERSONATE_COOKIE_NAME];
      if (impToken) {
        try {
          const impDecoded = jwt.verify(impToken, JWT_SECRET);
          req.realUser = decoded;
          req.isImpersonating = true;
          req.user = impDecoded;
        } catch {
          clearImpersonateCookie(res);
        }
      }
    }

    if (
      req.isImpersonating &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
      req.originalUrl !== '/api/config/impersonate/stop' &&
      req.originalUrl !== '/logout'
    ) {
      return res.status(403).json({
        success: false,
        message: 'Modo simulación (solo lectura): sal de la vista simulada para realizar cambios.',
        data: null,
        error: 'Read-only impersonation',
      });
    }

    next();
  } catch (error) {
    clearAuthCookie(res); // limpia cookie inválida o expirada

    const isExpired = error.name === 'TokenExpiredError';
    return res.status(401).json({
      success: false,
      message: isExpired ? 'Sesión expirada' : 'Token inválido',
      data:    null,
      error:   error.message,
    });
  }
};

// ─── Middleware: valida que el rol del usuario esté permitido ─────────────────
const authorize = (allowedRoles) => {
  return (req, res, next) => {
    if (!req.user || (!isDeveloper(req.user) && !allowedRoles.includes(req.user.roleName))) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permiso para realizar esta acción',
        data:    null,
        error:   'Acceso denegado',
      });
    }
    next();
  };
};

module.exports = {
  DEVELOPER_ROLE,
  isDeveloper,
  isFullAccessRole,
  setAuthCookie,
  clearAuthCookie,
  setImpersonateCookie,
  clearImpersonateCookie,
  IMPERSONATE_COOKIE_NAME,
  authenticate,
  injectUserLocals,
  authorize,
};
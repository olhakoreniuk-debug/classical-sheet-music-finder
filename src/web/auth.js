// Authentication for the HTTP adapter (ADR-0008): session and sign-in cookies,
// actor resolution on every request, CSRF/origin guard, rate limits and the
// /auth/* routes. Business rules live in src/core/auth; tokens never appear in
// responses, Problem `instance` values or logs.
//
// Cookies are always `__Host-` prefixed, Secure, HttpOnly, SameSite=Lax and
// Path=/. There is no switch to weaken them: browsers already accept Secure
// cookies on http://localhost and http://127.0.0.1, which is all local
// development needs (see README).

import express from 'express';
import { SignInFailedError } from '../core/errors.js';
import { completeSignIn, LOGIN_TRANSACTION_TTL_MS, startSignIn } from '../core/auth/signIn.js';
import { createSession, endAllSessions, endSession, resolveSession, SESSION_LIFETIME_MS, toSessionInfo } from '../core/auth/sessions.js';
import { validateQuery } from './middleware.js';
import { problems } from './problems.js';

export const SESSION_COOKIE = '__Host-csmf_session';
export const OIDC_COOKIE = '__Host-csmf_oidc';
export const SIGN_IN_FAILED_PATH = '/login?error=sign-in-failed';

const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };

/** Rate limits per hashed client address (ADR-0008 PD-3; numbers: implementation detail I-1). */
export const RATE_LIMITS = {
  start: { bucket: 'auth.google_start', windowSeconds: 60, limit: 20 },
  callback: { bucket: 'auth.google_callback', windowSeconds: 60, limit: 20 },
};

/** Reads one cookie from the Cookie header (no cookie-parser dependency). */
export function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, { ...COOKIE_OPTIONS, maxAge: SESSION_LIFETIME_MS });
}

function clearCookie(res, name) {
  res.clearCookie(name, COOKIE_OPTIONS);
}

/** Paths whose query strings may contain codes or state and must never be echoed or logged. */
export function safeRequestPath(req) {
  return req.originalUrl.startsWith('/api/v1/auth/') ? req.originalUrl.split('?')[0] : req.originalUrl;
}

/**
 * Resolves the actor on every request (status and role are read again each
 * time). Sets res.locals.actor to { user, sessionId } or null, and clears a
 * session cookie that no longer works.
 */
export function actorMiddleware(sessionDeps) {
  return async (req, res, next) => {
    const token = readCookie(req, SESSION_COOKIE);
    res.locals.sessionToken = token;
    res.locals.actor = token ? await resolveSession(sessionDeps, token) : null;
    if (token && !res.locals.actor) clearCookie(res, SESSION_COOKIE);
    next();
  };
}

/** State-changing requests must come from an allowed origin (CSRF, ADR-0003/0008). */
export function originGuard(config) {
  return (req, _res, next) => {
    const origin = req.get('Origin');
    if (!origin || !config.allowedOrigins.includes(origin)) return next(problems.originNotAllowed());
    next();
  };
}

/** Fixed-window rate limit per hashed client address, stored in PostgreSQL. */
export function rateLimit({ identityRepository, hashSecret }, { bucket, windowSeconds, limit }) {
  return async (req, _res, next) => {
    // req.ip honours the app's 'trust proxy' setting (the real client behind Railway's proxy).
    const client = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const { allowed } = await identityRepository.hitRateLimit({ bucket, keyHash: hashSecret(`${bucket}|${client}`), windowSeconds, limit });
    if (!allowed) return next(problems.rateLimited(windowSeconds));
    next();
  };
}

/**
 * The /auth/* routes. `identityProvider` is null when Google sign-in is not
 * configured; the sign-in routes are then not mounted (404, like other
 * unavailable operations).
 * @param {{ sessionDeps: object, identityProvider: object | null, contract: object, config: object, logger: { error: Function, info?: Function } }} deps
 */
export function createAuthRouter({ sessionDeps, identityProvider, contract, config, logger }) {
  const router = express.Router();
  const signInDeps = { ...sessionDeps, identityProvider };
  const noStore = (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  };

  if (identityProvider) {
    router.get('/google/start', noStore, rateLimit(sessionDeps, RATE_LIMITS.start), validateQuery(contract, 'startGoogleSignIn'), async (_req, res) => {
      const { authorizationUrl, state } = await startSignIn(signInDeps, { returnTo: res.locals.query.returnTo });
      // Binds the sign-in to this browser; single use, cleared by the callback.
      res.cookie(OIDC_COOKIE, state, { ...COOKIE_OPTIONS, maxAge: LOGIN_TRANSACTION_TTL_MS });
      res.redirect(302, authorizationUrl.toString());
    });

    // Every outcome is a redirect; the query (code, state) is never logged or echoed.
    router.get('/google/callback', noStore, rateLimit(sessionDeps, RATE_LIMITS.callback), async (req, res) => {
      const cookieState = readCookie(req, OIDC_COOKIE);
      clearCookie(res, OIDC_COOKIE);
      const callbackQuery = new URLSearchParams(req.originalUrl.split('?')[1] ?? '');
      try {
        const { user, returnTo } = await completeSignIn(signInDeps, { callbackQuery, cookieState });
        // New session at every sign-in; an older session in this browser ends (no session fixation).
        const previous = readCookie(req, SESSION_COOKIE);
        if (previous) await endSession(sessionDeps, previous, 'replaced_by_sign_in');
        const { token } = await createSession(sessionDeps, user.id);
        setSessionCookie(res, token);
        res.redirect(302, returnTo);
      } catch (error) {
        const reason = error instanceof SignInFailedError ? error.reason : 'unexpected_error';
        logger.error(`Sign-in failed (${reason})${error?.cause?.message ? `: ${error.cause.message}` : ''}`);
        if (!(error instanceof SignInFailedError)) logger.error(error?.stack ?? String(error));
        res.redirect(302, SIGN_IN_FAILED_PATH);
      }
    });
  }

  router.get('/session', noStore, validateQuery(contract, 'none'), (_req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(toSessionInfo(res.locals.actor));
  });

  router.post('/logout', noStore, originGuard(config), validateQuery(contract, 'none', { malformed: true }), async (_req, res) => {
    if (res.locals.sessionToken) await endSession(sessionDeps, res.locals.sessionToken, 'logout');
    clearCookie(res, SESSION_COOKIE);
    res.status(204).end();
  });

  router.post('/logout-all', noStore, originGuard(config), validateQuery(contract, 'none', { malformed: true }), async (_req, res) => {
    if (!res.locals.actor) throw problems.authenticationRequired();
    await endAllSessions(sessionDeps, res.locals.actor.user);
    clearCookie(res, SESSION_COOKIE);
    res.status(204).end();
  });

  return router;
}

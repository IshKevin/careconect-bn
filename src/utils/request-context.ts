import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { APP_HEADER, appFromHeaders } from '../services/oversight/classify';

// Who is making the current request, available to services without passing it through every call.
// Used to stamp domain events with their actor and the request id (section 16.2).

interface RequestContext {
  requestId: string | null;
  user: { userId: string; userType: string } | null;
  /** Owner oversight: the app that sent the request, so audit rows written deep in services carry it too. */
  app?: string | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Placed after body parsing, so the context survives into every route handler. */
export const requestContext = (req: Request, _res: Response, next: NextFunction) => {
  const app = appFromHeaders(req.get?.('Origin') ?? req.get?.('Referer'), req.get?.('User-Agent'), req.get?.(APP_HEADER)) ?? null;
  storage.run({ requestId: (req as Request & { requestId?: string }).requestId ?? null, user: null, app }, next);
};

export const setContextUser = (user: { userId: string; userType: string }) => {
  const ctx = storage.getStore();
  if (ctx) ctx.user = { userId: user.userId, userType: user.userType };
};

export const currentContext = (): RequestContext => storage.getStore() ?? { requestId: null, user: null };

/** Adds the request's app to audit details that do not name one (rows written by services, not the route). */
export const withContextApp = <T extends Record<string, unknown>>(details: T): T => {
  if (details && typeof details.app === 'string') return details;
  const app = storage.getStore()?.app;
  return app ? { ...details, app } : details;
};

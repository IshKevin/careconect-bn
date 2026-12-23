import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';

// Who is making the current request, available to services without passing it through every call.
// Used to stamp domain events with their actor and the request id (section 16.2).

interface RequestContext {
  requestId: string | null;
  user: { userId: string; userType: string } | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Placed after body parsing, so the context survives into every route handler. */
export const requestContext = (req: Request, _res: Response, next: NextFunction) => {
  storage.run({ requestId: (req as Request & { requestId?: string }).requestId ?? null, user: null }, next);
};

export const setContextUser = (user: { userId: string; userType: string }) => {
  const ctx = storage.getStore();
  if (ctx) ctx.user = { userId: user.userId, userType: user.userType };
};

export const currentContext = (): RequestContext => storage.getStore() ?? { requestId: null, user: null };

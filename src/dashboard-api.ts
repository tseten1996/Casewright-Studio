import type { IncomingMessage } from 'node:http';
import { connectionStatuses, type ConnectionContext } from './connections.js';

const routes = new Map<string, (context: ConnectionContext) => unknown>([
  ['/api/dashboard/connections', async context => ({
    connections: await connectionStatuses(process.env, context),
  })],
]);

export function isDashboardApi(path: string) {
  return path.startsWith('/api/dashboard/');
}

export function assertDashboardRead(req: IncomingMessage, self: string) {
  if (req.method !== 'GET')
    throw Object.assign(new Error('Method not allowed.'), { status: 405 });
  const { origin, 'sec-fetch-site': site } = req.headers;
  if ((origin !== undefined && origin !== self) || (site !== undefined && site !== 'same-origin'))
    throw Object.assign(new Error('Read dashboard data from Studio.'), { status: 403 });
}

export function dashboardRead(req: IncomingMessage, self: string, context: ConnectionContext) {
  assertDashboardRead(req, self);
  const route = routes.get(req.url);
  if (!route) throw Object.assign(new Error('Page not found.'), { status: 404 });
  return route(context);
}

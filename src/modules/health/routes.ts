import { Hono } from 'hono';

export function healthRoutes(countApps: () => Promise<number>) {
  return new Hono().get('/', async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const configCount = await countApps();
      return c.json({ status: 'healthy', initialized: true, configCount });
    } catch {
      return c.json(
        { status: 'unhealthy', initialized: false, reason: 'database_unavailable' },
        503,
      );
    }
  });
}

import { createAdaptorServer } from '@hono/node-server';
import { Hono } from 'hono';
import { loadConfig } from './config.ts';
import { db } from './db.ts';
import { attachSocketProxy } from './modules/api-proxy/socket.ts';
import { createAppRepository } from './modules/apps/repository.ts';
import { registerRoutes } from './routes.ts';

export const config = loadConfig();
const app = registerRoutes(new Hono({ strict: false }), createAppRepository(db), config);

// Vercel 接管监听端口和进程生命周期。导出同一个 HTTP Server，保留 WebSocket 升级处理。
const server = createAdaptorServer({ fetch: app.fetch });
export const closeSockets = attachSocketProxy(server, config);
export default server;

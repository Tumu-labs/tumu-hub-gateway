import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { ServerType } from '@hono/node-server';
import { proxyUpgrade } from 'httpxy';
import type { Config } from '../../config.ts';
import { routingHeader } from '../../http/proxy.ts';

function sanitize(req: IncomingMessage) {
  const hop = new Set(
    req.headers.connection
      ?.toLowerCase()
      .split(',')
      .map((key) => key.trim()),
  );
  for (const key of Object.keys(req.headers)) {
    if (key === 'upgrade') continue;
    if (
      hop.has(key) ||
      routingHeader.test(key) ||
      /^(?:keep-alive|te|trailer|transfer-encoding|expect|proxy-authorization|proxy-authenticate)$/.test(
        key,
      )
    ) {
      delete req.headers[key];
    }
  }
  req.headers.connection = 'Upgrade';
  const trace = req.headers['x-trace-id'];
  if (typeof trace !== 'string' || !/^[\w=-]{1,255}$/.test(trace))
    req.headers['x-trace-id'] = randomUUID();
}

// HTTP 轮询由 Hono 处理；升级请求直接来自 Node，必须独立限制路径和上游。
export function attachSocketProxy(server: ServerType, config: Config) {
  const sockets = new Set<Duplex>();
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = req.url?.split('?')[0];
    socket.on('error', () => socket.destroy());
    if (!path || !/^\/socket\.io(?:\/|$)/.test(path) || /[\\#%]|\/\.{1,2}(?:\/|$)/.test(path)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!config.socketOrigin) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    if (
      req.method !== 'GET' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      req.headers['transfer-encoding'] ||
      Number(req.headers['content-length'] ?? '0') !== 0
    ) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    sanitize(req);
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void proxyUpgrade(config.socketOrigin, req, socket, head, {
      changeOrigin: true,
      xfwd: false,
      upgradeTimeout: config.upstreamTimeoutMs,
    })
      .then((upstream) => {
        if (socket.destroyed) upstream.destroy();
        else socket.once('close', () => upstream.destroy());
        upstream.once('close', () => socket.end());
      })
      .catch(() => {
        // httpxy 已处理非 101 响应或关闭失败的握手连接。
        console.warn('Socket.IO upgrade failed', { traceId: req.headers['x-trace-id'] });
      });
  });
  return () => {
    for (const socket of sockets) socket.destroy();
  };
}

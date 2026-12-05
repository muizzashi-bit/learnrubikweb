import 'dotenv/config';
import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'node:path';
import {
  formatVietnamTime,
  getAdminStatus,
  handleAdminBootstrap,
  handleAdminChangePassword,
  handleAdminLogin,
  verifySessionToken,
} from './server/adminAuth';

const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', timezone: 'Asia/Ho_Chi_Minh', serverTimeMs: Date.now() });
  });

  app.get('/api/time', (_req: Request, res: Response) => {
    const now = Date.now();
    res.json({
      serverTimeMs: now,
      timezone: 'Asia/Ho_Chi_Minh',
      formatted: formatVietnamTime(now),
    });
  });

  app.get('/api/admin/status', (_req: Request, res: Response) => {
    res.json(getAdminStatus());
  });

  app.post('/api/admin/bootstrap', (req: Request, res: Response) => {
    const result = handleAdminBootstrap(req.body);
    res.status(result.status).json(result.data);
  });

  app.post('/api/admin/login', (req: Request, res: Response) => {
    const result = handleAdminLogin(req.body);
    res.status(result.status).json(result.data);
  });

  app.post('/api/admin/change-password', (req: Request, res: Response) => {
    const result = handleAdminChangePassword(req.headers.authorization, req.body);
    res.status(result.status).json(result.data);
  });

  app.get('/api/admin/session', (req: Request, res: Response) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const verified = token ? verifySessionToken(token) : null;
    if (!verified || verified.role !== 'ADMIN') {
      res.status(401).json({ error: 'Phiên đăng nhập quản trị không hợp lệ hoặc đã hết hạn.' });
      return;
    }
    const statusInfo = getAdminStatus();
    res.json({
      authenticated: true,
      username: verified.sub || statusInfo.username,
      mustChangePassword: statusInfo.mustChangePassword,
    });
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PHUCRUBIKWEB server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Server startup failed:', err);
  process.exit(1);
});

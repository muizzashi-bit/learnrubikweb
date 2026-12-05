import type { ServerResponse } from 'node:http';
import { getAdminStatus, verifySessionToken } from '../../server/adminAuth';
import { ServerlessReq, sendJson } from '../../server/vercelHttp';

export default function handler(req: ServerlessReq, res: ServerResponse) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return;
  }
  const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const verified = token ? verifySessionToken(token) : null;
  if (!verified || verified.role !== 'ADMIN') {
    sendJson(res, 401, { error: 'Phiên đăng nhập quản trị không hợp lệ hoặc đã hết hạn.' });
    return;
  }
  const statusInfo = getAdminStatus();
  sendJson(res, 200, {
    authenticated: true,
    username: verified.sub || statusInfo.username,
    mustChangePassword: statusInfo.mustChangePassword,
  });
}

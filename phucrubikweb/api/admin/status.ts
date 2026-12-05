import type { ServerResponse } from 'node:http';
import { getAdminStatus } from '../../server/adminAuth';
import { ServerlessReq, sendJson } from '../../server/vercelHttp';

export default function handler(req: ServerlessReq, res: ServerResponse) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return;
  }
  sendJson(res, 200, getAdminStatus());
}

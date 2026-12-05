import type { ServerResponse } from 'node:http';
import { handleAdminChangePassword } from '../../server/adminAuth';
import { readJsonBody, ServerlessReq, sendJson } from '../../server/vercelHttp';

export default async function handler(req: ServerlessReq, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return;
  }
  const body = await readJsonBody(req);
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
  const result = handleAdminChangePassword(authHeader, body);
  sendJson(res, result.status, result.data);
}

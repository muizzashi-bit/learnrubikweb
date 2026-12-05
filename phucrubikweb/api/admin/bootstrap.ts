import type { ServerResponse } from 'node:http';
import { handleAdminBootstrap } from '../../server/adminAuth';
import { readJsonBody, ServerlessReq, sendJson } from '../../server/vercelHttp';

export default async function handler(req: ServerlessReq, res: ServerResponse) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed' });
    return;
  }
  const body = await readJsonBody(req);
  const result = handleAdminBootstrap(body);
  sendJson(res, result.status, result.data);
}

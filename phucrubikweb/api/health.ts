import type { ServerResponse } from 'node:http';
import { ServerlessReq, sendJson } from '../server/vercelHttp';

export default function handler(_req: ServerlessReq, res: ServerResponse) {
  sendJson(res, 200, {
    status: 'ok',
    timezone: 'Asia/Ho_Chi_Minh',
    serverTimeMs: Date.now(),
  });
}

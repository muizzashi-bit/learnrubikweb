import type { ServerResponse } from 'node:http';
import { formatVietnamTime } from '../server/adminAuth';
import { ServerlessReq, sendJson } from '../server/vercelHttp';

export default function handler(_req: ServerlessReq, res: ServerResponse) {
  const now = Date.now();
  sendJson(res, 200, {
    serverTimeMs: now,
    timezone: 'Asia/Ho_Chi_Minh',
    formatted: formatVietnamTime(now),
  });
}

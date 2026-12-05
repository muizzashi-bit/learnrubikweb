import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AdminCredentialStore {
  username: string;
  salt: string;
  passwordHash: string;
  mustChangePassword: boolean;
  updatedAt: string;
}

const SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || crypto.randomBytes(32).toString('hex');

export function getAdminUsername(): string {
  return (process.env.ADMIN_USERNAME || 'GIAMDOC').trim() || 'GIAMDOC';
}

export function getEnvInitialPassword(): string {
  return (process.env.ADMIN_INITIAL_PASSWORD || '').trim();
}

function getDataDir(): string {
  const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  return isServerless ? '/tmp/.phucrubik-data' : path.resolve(process.cwd(), '.data');
}

function getAdminStorePath(): string {
  return path.join(getDataDir(), 'admin-auth.json');
}

export function hashPassword(password: string, saltHex?: string): { salt: string; hash: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash: derived };
}

export function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function timingSafeComparePlain(input: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(input, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function readAdminStore(): AdminCredentialStore | null {
  try {
    const storePath = getAdminStorePath();
    if (fs.existsSync(storePath)) {
      const raw = fs.readFileSync(storePath, 'utf8');
      const parsed = JSON.parse(raw) as AdminCredentialStore;
      if (parsed && parsed.username && parsed.salt && parsed.passwordHash) {
        return parsed;
      }
    }
  } catch {
    // Ignore unreadable/corrupt store
  }
  return null;
}

export function writeAdminStore(store: AdminCredentialStore): boolean {
  try {
    const dir = getDataDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(getAdminStorePath(), JSON.stringify(store, null, 2), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function signSessionToken(username: string): string {
  const payload = {
    sub: username,
    role: 'ADMIN',
    iat: Date.now(),
    exp: Date.now() + 1000 * 60 * 60 * 8, // 8 hours
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySessionToken(token: string): { sub: string; role: string; exp: number } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function formatVietnamTime(ms: number): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  return `${get('day')}/${get('month')}/${get('year')} – ${get('hour')}:${get('minute')}:${get('second')}`;
}

export function getAdminStatus(): {
  configured: boolean;
  username: string;
  mustChangePassword: boolean;
  hasEnvPassword: boolean;
} {
  const envPw = getEnvInitialPassword();
  const store = readAdminStore();
  return {
    configured: Boolean(envPw) || Boolean(store),
    username: getAdminUsername(),
    mustChangePassword: envPw ? false : store ? store.mustChangePassword : false,
    hasEnvPassword: Boolean(envPw),
  };
}

export function handleAdminBootstrap(body: unknown): {
  status: number;
  data: Record<string, unknown>;
} {
  const adminUsername = getAdminUsername();
  const envPw = getEnvInitialPassword();
  const existing = readAdminStore();

  if (existing || envPw) {
    return {
      status: 409,
      data: { error: `Tài khoản quản trị ${adminUsername} đã được khởi tạo.` },
    };
  }

  const { username, initialPassword, forceChangeOnFirstLogin } = (body ?? {}) as Record<string, unknown>;
  if (typeof username !== 'string' || username.trim() !== adminUsername) {
    return {
      status: 400,
      data: { error: `Tên tài khoản quản trị phải là ${adminUsername}.` },
    };
  }
  if (typeof initialPassword !== 'string' || initialPassword.length < 8 || initialPassword.length > 128) {
    return {
      status: 400,
      data: { error: 'Mật khẩu phải từ 8 đến 128 ký tự.' },
    };
  }

  const { salt, hash } = hashPassword(initialPassword);
  const mustChange = forceChangeOnFirstLogin === true;
  writeAdminStore({
    username: adminUsername,
    salt,
    passwordHash: hash,
    mustChangePassword: mustChange,
    updatedAt: new Date().toISOString(),
  });

  const token = signSessionToken(adminUsername);
  return {
    status: 200,
    data: {
      token,
      username: adminUsername,
      mustChangePassword: mustChange,
    },
  };
}

export function handleAdminLogin(body: unknown): {
  status: number;
  data: Record<string, unknown>;
} {
  const adminUsername = getAdminUsername();
  const { username, password } = (body ?? {}) as Record<string, unknown>;
  if (typeof username !== 'string' || typeof password !== 'string') {
    return {
      status: 400,
      data: { error: 'Vui lòng nhập đầy đủ tên tài khoản và mật khẩu.' },
    };
  }
  if (username.trim().toUpperCase() !== adminUsername.toUpperCase()) {
    return {
      status: 401,
      data: { error: 'Thông tin đăng nhập quản trị không chính xác.' },
    };
  }

  const envPw = getEnvInitialPassword();
  if (envPw) {
    if (!timingSafeComparePlain(password, envPw)) {
      return {
        status: 401,
        data: { error: 'Thông tin đăng nhập quản trị không chính xác.' },
      };
    }
    const token = signSessionToken(adminUsername);
    return {
      status: 200,
      data: {
        token,
        username: adminUsername,
        mustChangePassword: false,
      },
    };
  }

  const store = readAdminStore();
  if (store) {
    if (!verifyPassword(password, store.salt, store.passwordHash)) {
      return {
        status: 401,
        data: { error: 'Thông tin đăng nhập quản trị không chính xác.' },
      };
    }
    const token = signSessionToken(adminUsername);
    return {
      status: 200,
      data: {
        token,
        username: adminUsername,
        mustChangePassword: store.mustChangePassword,
      },
    };
  }

  return {
    status: 428,
    data: { error: `Tài khoản ${adminUsername} chưa được khởi tạo mật khẩu lần đầu.` },
  };
}

export function handleAdminChangePassword(
  authHeader: string | undefined,
  body: unknown
): {
  status: number;
  data: Record<string, unknown>;
} {
  const header = authHeader || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const verified = token ? verifySessionToken(token) : null;
  if (!verified || verified.role !== 'ADMIN') {
    return {
      status: 401,
      data: { error: 'Phiên đăng nhập quản trị không hợp lệ hoặc đã hết hạn.' },
    };
  }

  const { currentPassword, newPassword } = (body ?? {}) as Record<string, unknown>;
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return { status: 400, data: { error: 'Thiếu mật khẩu hiện tại hoặc mật khẩu mới.' } };
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    return { status: 400, data: { error: 'Mật khẩu mới phải từ 8 đến 128 ký tự.' } };
  }
  if (newPassword === currentPassword) {
    return { status: 400, data: { error: 'Mật khẩu mới phải khác mật khẩu hiện tại.' } };
  }

  const adminUsername = getAdminUsername();
  const envPw = getEnvInitialPassword();
  const store = readAdminStore();

  const matchesEnv = Boolean(envPw) && timingSafeComparePlain(currentPassword, envPw);
  const matchesStore = Boolean(store) && verifyPassword(currentPassword, store!.salt, store!.passwordHash);
  if (!matchesEnv && !matchesStore) {
    return { status: 401, data: { error: 'Mật khẩu hiện tại không chính xác.' } };
  }

  const { salt, hash } = hashPassword(newPassword);
  writeAdminStore({
    username: adminUsername,
    salt,
    passwordHash: hash,
    mustChangePassword: false,
    updatedAt: new Date().toISOString(),
  });

  return { status: 200, data: { success: true, mustChangePassword: false } };
}

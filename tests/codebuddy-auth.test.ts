import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddySessionData } from '../shared/types';
import { CodeBuddyAuth, controlRootOf, type CodeBuddySessionStore } from '../electron/bridge/codebuddy-auth';

const root = 'https://copilot.example.com';
const base = `${root}/v2`;
const now = Date.UTC(2026, 0, 1, 0, 0, 0);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function store(initial: Record<string, CodeBuddySessionData> = {}): CodeBuddySessionStore & { data: Record<string, CodeBuddySessionData>; writes: number } {
  const data = { ...initial };
  const result = {
    data,
    writes: 0,
    read: (key: string) => data[key],
    write: async (key: string, session: CodeBuddySessionData | null) => {
      result.writes += 1;
      if (session) data[key] = session;
      else delete data[key];
    },
  };
  return result;
}

function session(overrides: Partial<CodeBuddySessionData> = {}): CodeBuddySessionData {
  return {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    accessExpiresAt: now + 3600_000,
    refreshExpiresAt: now + 30 * 24 * 3600_000,
    domain: 'sso.example',
    account: { uid: 'u-1', enterpriseId: 'ent-1', enterpriseUserName: '张三', departmentFullName: '示例公司/平台部/客户端组' },
    ...overrides,
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('control root', () => {
  it('strips the chat version segment and trailing slashes', () => {
    expect(controlRootOf('https://copilot.example.com/v2')).toBe('https://copilot.example.com');
    expect(controlRootOf('https://copilot.example.com/v2/')).toBe('https://copilot.example.com');
    expect(controlRootOf('https://gateway.example/api/v1')).toBe('https://gateway.example/api');
  });
});

describe('browser sign-in', () => {
  it('starts a handshake and only accepts http(s) auth URLs', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ code: 0, data: { state: 'state-1', authUrl: 'https://login.example.com/authorize?x=1' } }))
      .mockResolvedValueOnce(json({ code: 0, data: { state: 'state-2', authUrl: 'file:///etc/passwd' } }));
    vi.stubGlobal('fetch', fetchMock);
    const auth = new CodeBuddyAuth(store(), () => now);
    await expect(auth.startLogin(base)).resolves.toEqual({ state: 'state-1', authUrl: 'https://login.example.com/authorize?x=1' });
    await expect(auth.startLogin(base)).rejects.toMatchObject({ code: 'CODEBUDDY_LOGIN_FAILED' });
  });

  it('polls until the gateway issues tokens, then stores the account and refreshes with identity headers', async () => {
    const tokens = {
      accessToken: 'access-9', refreshToken: 'refresh-9', expiresIn: 3600, refreshExpiresIn: 2592000, domain: 'sso.example',
    };
    let tokenCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v2/plugin/auth/state')) {
        return json({ code: 0, data: { state: 'state-1', authUrl: 'https://login.example.com/authorize' } });
      }
      if (url.includes('/v2/plugin/auth/token?')) {
        tokenCalls += 1;
        return tokenCalls === 1 ? json({ code: 11217, msg: 'pending' }) : json({ code: 0, data: tokens });
      }
      if (url.endsWith('/v2/plugin/account')) {
        return json({ code: 0, data: { uid: 'u-9', enterpriseId: 'ent-9', enterpriseUserName: '李四', departmentFullName: '示例公司/平台部' } });
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const saved = store();
    const auth = new CodeBuddyAuth(saved, () => now);
    await auth.startLogin(base);
    await expect(auth.pollLogin('state-1')).resolves.toEqual({ status: 'pending' });
    const done = await auth.pollLogin('state-1');
    expect(done.status).toBe('ok');
    expect(saved.data[root]).toMatchObject({ accessToken: 'access-9', refreshToken: 'refresh-9', accessExpiresAt: now + 3600_000 });
    expect(saved.data[root]?.account).toMatchObject({ uid: 'u-9', enterpriseId: 'ent-9' });
    expect(auth.status(base)).toMatchObject({ loggedIn: true, name: '李四', department: '示例公司/平台部' });
  });

  it('reports an error for an unknown or expired handshake', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const auth = new CodeBuddyAuth(store(), () => now);
    await expect(auth.pollLogin('missing')).resolves.toMatchObject({ status: 'error', error: 'CODEBUDDY_LOGIN_FAILED' });
  });
});

describe('access tokens', () => {
  it('reuses a valid token without touching the network', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const auth = new CodeBuddyAuth(store({ [root]: session() }), () => now);
    await expect(auth.accessToken(base)).resolves.toBe('access-1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refreshes once for concurrent requests and keeps a rotated refresh token', async () => {
    let release: (() => void) | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${root}/v2/plugin/auth/token/refresh`);
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('x-refresh-token')).toBe('refresh-1');
      expect(new Headers(init?.headers).get('x-enterprise-id')).toBe('ent-1');
      await new Promise<void>((resolve) => { release = resolve; });
      return json({ code: 0, data: { accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 3600 } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const saved = store({ [root]: session({ accessExpiresAt: now + 1000 }) });
    const auth = new CodeBuddyAuth(saved, () => now);
    const first = auth.accessToken(base);
    const second = auth.accessToken(base);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    release?.();
    await expect(Promise.all([first, second])).resolves.toEqual(['access-2', 'access-2']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(saved.data[root]).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' });
  });

  it('clears the session and reports rejection when refresh is refused', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ code: 401, msg: 'invalid' }, 401)));
    const saved = store({ [root]: session({ accessExpiresAt: now + 1000 }) });
    const auth = new CodeBuddyAuth(saved, () => now);
    await expect(auth.accessToken(base)).rejects.toMatchObject({ code: 'CODEBUDDY_AUTH_REJECTED' });
    expect(saved.data[root]).toBeUndefined();
  });

  it('forces a refresh after the gateway rejects a token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ code: 0, data: { accessToken: 'access-3', expiresIn: 3600 } }));
    vi.stubGlobal('fetch', fetchMock);
    const saved = store({ [root]: session() });
    const auth = new CodeBuddyAuth(saved, () => now);
    auth.invalidate(base, 'access-1');
    await expect(auth.accessToken(base)).resolves.toBe('access-3');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('requires a sign-in when nothing is stored', async () => {
    const auth = new CodeBuddyAuth(store(), () => now);
    await expect(auth.accessToken(base)).rejects.toMatchObject({ code: 'CODEBUDDY_AUTH_REQUIRED' });
  });

  it('never hands a rejected token to a second caller after another request already refreshed', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ code: 0, data: { accessToken: 'access-2', expiresIn: 3600 } }));
    vi.stubGlobal('fetch', fetchMock);
    const auth = new CodeBuddyAuth(store({ [root]: session() }), () => now);
    // Two requests fail with the same token; both report it.
    auth.invalidate(base, 'access-1');
    await expect(auth.accessToken(base)).resolves.toBe('access-2');
    auth.invalidate(base, 'access-1');
    // The second report names a token that is no longer current: no extra refresh.
    await expect(auth.accessToken(base)).resolves.toBe('access-2');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect a session when sign-out happens during a refresh', async () => {
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return json({ code: 0, data: { accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 3600 } });
    }));
    const saved = store({ [root]: session({ accessExpiresAt: now + 1000 }) });
    const auth = new CodeBuddyAuth(saved, () => now);
    const pending = auth.accessToken(base);
    await vi.waitFor(() => expect(release).toBeDefined());
    await auth.logout(base);
    release?.();
    await expect(pending).rejects.toMatchObject({ code: 'CODEBUDDY_AUTH_REQUIRED' });
    expect(saved.data[root]).toBeUndefined();
  });

  it('keeps the session when the refresh service is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({}, 503)));
    const saved = store({ [root]: session({ accessExpiresAt: now + 1000 }) });
    const auth = new CodeBuddyAuth(saved, () => now);
    await expect(auth.accessToken(base)).rejects.toMatchObject({ code: 'CODEBUDDY_AUTH_UNAVAILABLE' });
    expect(saved.data[root]).toBeDefined();
  });

  it('uses a saved API key only when the sign-in lapsed, not during an outage', async () => {
    const auth = new CodeBuddyAuth(store({ [root]: session({ accessExpiresAt: now + 1000 }) }), () => now);
    const credentials = auth.credentialsFor({ protocol: 'codebuddy', baseUrl: base }, 'sk-fallback')!;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({}, 503)));
    await expect(credentials.get()).rejects.toMatchObject({ code: 'CODEBUDDY_AUTH_UNAVAILABLE' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ code: 401 }, 401)));
    await expect(credentials.get()).resolves.toEqual({ token: 'sk-fallback' });
  });
});

describe('sign-in identity', () => {
  it('retries the account endpoint until it returns enterprise fields, then fills gaps from the token', async () => {
    const claims = Buffer.from(JSON.stringify({ sub: 'u-jwt', enterprise_id: 'ent-jwt', nickname: 'jwt-user' })).toString('base64url');
    const accessToken = `h.${claims}.s`;
    let accountCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v2/plugin/auth/state')) return json({ code: 0, data: { state: 's', authUrl: 'https://login.example.com/a' } });
      if (url.includes('/v2/plugin/auth/token?')) return json({ code: 0, data: { accessToken, refreshToken: 'r', expiresIn: 3600 } });
      if (url.endsWith('/v2/plugin/account')) {
        accountCalls += 1;
        // Partial answers: never the enterprise id.
        return json({ code: 0, data: { nickname: 'partial' } });
      }
      throw new Error(url);
    }));
    const saved = store();
    const auth = new CodeBuddyAuth(saved, () => now);
    await auth.startLogin(base);
    await expect(auth.pollLogin('s')).resolves.toMatchObject({ status: 'ok' });
    expect(accountCalls).toBe(4);
    expect(saved.data[root]?.account).toMatchObject({ uid: 'u-jwt', enterpriseId: 'ent-jwt', nickname: 'partial' });
  });
});

describe('online catalog', () => {
  it('sends enterprise identity headers, keeps the chat allowlist, and uses the largest window', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${root}/v3/config`);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer access-1');
      expect(headers.get('x-domain')).toBe('sso.example');
      expect(headers.get('x-user-id')).toBe('u-1');
      expect(headers.get('x-enterprise-id')).toBe('ent-1');
      expect(headers.get('x-department-info')).toBe(encodeURIComponent('示例公司/平台部/客户端组'));
      return json({
        code: 0,
        data: {
          agents: [{ name: 'craft', models: ['gpt-6.2-sol', 'claude-sonnet-5.5', 'missing'] }, { name: 'CodeCompletion', models: ['completion-gf'] }],
          models: [
            { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', contextWindow: { defaultLength: 300_000, supportedLengths: [300_000, 1_000_000] }, supportsImages: true },
            { id: 'gpt-6.2-sol', contextWindow: 400_000 },
            { id: 'completion-gf', contextWindow: 8_000 },
            { id: 'bad id' },
            { nope: true },
          ],
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const auth = new CodeBuddyAuth(store({ [root]: session() }), () => now);
    await expect(auth.catalog(base)).resolves.toEqual([
      { id: 'gpt-6.2-sol', contextWindow: 400_000 },
      { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', contextWindow: 1_000_000, supportsImages: true },
    ]);
  });

  it('reports an incomplete identity instead of an empty list when the gateway hides the catalog', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ code: 0, data: { models: null } })));
    const auth = new CodeBuddyAuth(store({ [root]: session() }), () => now);
    await expect(auth.catalog(base)).rejects.toMatchObject({ code: 'CODEBUDDY_IDENTITY_INCOMPLETE' });
  });

  it('marks the session stale when the catalog reports an authorization failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: 'invalid_credentials' }, 401)));
    const auth = new CodeBuddyAuth(store({ [root]: session() }), () => now);
    await expect(auth.catalog(base)).rejects.toMatchObject({ code: 'CODEBUDDY_AUTH_REJECTED' });
  });
});

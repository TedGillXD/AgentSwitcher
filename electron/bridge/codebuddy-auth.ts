import type { ApiProfileConfig, CodeBuddyAccountInfo, CodeBuddyAuthStatus, CodeBuddyLoginPoll, CodeBuddySessionData } from '../../shared/types';
import { AppError } from '../errors';
import type { ProviderCredentials } from './index';

/**
 * Browser sign-in for CodeBuddy-compatible gateways.
 *
 * The gateway accepts two credential kinds on `Authorization: Bearer`:
 * a short-lived access token (refreshed with a long-lived refresh token) or
 * a static API key. Static keys can expire or be revoked, so the durable path
 * is the browser handshake implemented here; the refresh token is kept
 * encrypted on this device.
 */

const AUTH_PENDING_CODE = 11217;
const LOGIN_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
/** The gateway returns a different model list per client identity. */
const CATALOG_USER_AGENT = 'CodeBuddyIDE/4.12.0';
const DEFAULT_ACCESS_TTL_SECONDS = 3600;
const DEFAULT_REFRESH_TTL_SECONDS = 30 * 24 * 3600;

export interface CodeBuddyCatalogModel {
  id: string;
  name?: string;
  /** Largest window the gateway supports for this model, in tokens. */
  contextWindow?: number;
  supportsImages?: boolean;
}

export interface CodeBuddySessionStore {
  read(root: string): CodeBuddySessionData | undefined;
  write(root: string, session: CodeBuddySessionData | null): Promise<void>;
}

/** Chat base URL (`https://gateway.example/v2`) -> control root (`https://gateway.example`). */
export function controlRootOf(baseUrl: string): string {
  const trimmed = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  return trimmed.replace(/\/v\d+$/i, '');
}

/**
 * Header values must be ByteStrings. Department names are Chinese, so anything
 * outside Latin-1 is percent-encoded instead of making `fetch` throw.
 */
function headerValue(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  // eslint-disable-next-line no-control-regex
  return /^[\u0000-\u00ff]*$/.test(value) ? value : encodeURIComponent(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function seconds(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function accountOf(value: unknown): CodeBuddyAccountInfo {
  if (!object(value)) return {};
  const pick = (key: string): string | undefined => text(value[key]);
  return {
    ...(pick('uid') ? { uid: pick('uid') } : {}),
    ...(pick('nickname') ? { nickname: pick('nickname') } : {}),
    ...(pick('enterpriseId') ? { enterpriseId: pick('enterpriseId') } : {}),
    ...(pick('enterpriseUserName') ? { enterpriseUserName: pick('enterpriseUserName') } : {}),
    ...(pick('departmentFullName') ? { departmentFullName: pick('departmentFullName') } : {}),
    ...(pick('email') ? { email: pick('email') } : {}),
  };
}

function displayName(account: CodeBuddyAccountInfo): string | undefined {
  return account.enterpriseUserName ?? account.nickname ?? account.email;
}

/** JWT payload without verification; only used to fill identity fields the account API omitted. */
function claimsOf(token: string): Record<string, unknown> {
  const part = token.split('.')[1];
  if (!part) return {};
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return object(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * The catalog is scoped by `x-user-id` + `x-enterprise-id`; without both the
 * gateway silently returns a reduced or empty list. The access token carries
 * the same identity, so fill whatever the account endpoint left out.
 */
function completeAccount(account: CodeBuddyAccountInfo, accessToken: string): CodeBuddyAccountInfo {
  const claims = claimsOf(accessToken);
  return {
    ...account,
    ...(account.uid ? {} : text(claims.sub) ? { uid: text(claims.sub) } : {}),
    ...(account.enterpriseId ? {} : text(claims.enterprise_id) ? { enterpriseId: text(claims.enterprise_id) } : {}),
    ...(account.nickname ? {} : text(claims.nickname) ? { nickname: text(claims.nickname) } : {}),
    ...(account.email ? {} : text(claims.email) ? { email: text(claims.email) } : {}),
  };
}

function hasEnterpriseIdentity(account: CodeBuddyAccountInfo): boolean {
  return Boolean(account.uid && account.enterpriseId);
}

/** Largest supported window; `{defaultLength, supportedLengths}` or a scalar. */
function largestWindow(raw: unknown): number | undefined {
  const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  if (valid(raw)) return raw;
  if (!object(raw)) return undefined;
  const lengths = Array.isArray(raw.supportedLengths) ? raw.supportedLengths.filter(valid) : [];
  if (lengths.length) return Math.max(...lengths);
  return valid(raw.defaultLength) ? raw.defaultLength : undefined;
}

/** Models the gateway allows for agentic chat (the `craft` agent), in server order. */
function agentAllowlist(data: Record<string, unknown>): string[] | undefined {
  const agents = Array.isArray(data.agents) ? data.agents : object(data.agent) && Array.isArray(data.agent.agents) ? data.agent.agents : [];
  for (const name of ['craft', 'cli']) {
    const agent = agents.find((entry: unknown) => object(entry) && entry.name === name);
    if (object(agent) && Array.isArray(agent.models) && agent.models.length) {
      return agent.models.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
    }
  }
  return undefined;
}

function identityHeaders(session: CodeBuddySessionData): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': CATALOG_USER_AGENT,
    authorization: `Bearer ${session.accessToken}`,
  };
  const domain = headerValue(session.domain);
  const uid = headerValue(session.account.uid);
  const enterprise = headerValue(session.account.enterpriseId);
  const department = headerValue(session.account.departmentFullName);
  if (domain !== undefined) headers['x-domain'] = domain;
  if (uid !== undefined) headers['x-user-id'] = uid;
  if (enterprise !== undefined) headers['x-enterprise-id'] = enterprise;
  if (department !== undefined) headers['x-department-info'] = department;
  return headers;
}

async function jsonOf(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await response.json();
    return object(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

export class CodeBuddyAuth {
  private readonly pending = new Map<string, { startedAt: number; root: string }>();
  private readonly refreshes = new Map<string, Promise<CodeBuddySessionData>>();
  /** Access tokens the gateway rejected; never hand one out again. */
  private readonly rejected = new Map<string, string>();
  /** Bumped on sign-in and sign-out so an in-flight refresh cannot resurrect an old session. */
  private readonly generations = new Map<string, number>();

  constructor(
    private readonly store: CodeBuddySessionStore,
    private readonly now: () => number = Date.now,
  ) {}

  hasSession(baseUrl: string): boolean {
    return this.store.read(controlRootOf(baseUrl)) !== undefined;
  }

  status(baseUrl: string): CodeBuddyAuthStatus {
    const root = controlRootOf(baseUrl);
    const session = this.store.read(root);
    if (!session) return { loggedIn: false };
    if (this.now() >= session.refreshExpiresAt) return { loggedIn: false };
    const name = displayName(session.account);
    return {
      loggedIn: true,
      ...(name ? { name } : {}),
      ...(session.account.departmentFullName ? { department: session.account.departmentFullName } : {}),
      expiresAt: session.accessExpiresAt,
    };
  }

  /** Begin a browser handshake. The caller opens `authUrl` in the system browser. */
  async startLogin(baseUrl: string): Promise<{ state: string; authUrl: string }> {
    const root = controlRootOf(baseUrl);
    if (!/^https?:\/\//i.test(root)) throw new AppError('CONNECTION_FAILED');
    let response: Response;
    try {
      response = await fetch(`${root}/v2/plugin/auth/state?platform=CLI`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'x-no-authorization': 'true',
          'x-no-user-id': 'true',
          'x-no-enterprise-id': 'true',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new AppError('CODEBUDDY_AUTH_UNAVAILABLE');
    }
    const body = await jsonOf(response);
    const data = body?.data;
    if (!response.ok || !object(data) || typeof data.state !== 'string' || typeof data.authUrl !== 'string' || body?.code !== 0) {
      throw new AppError('CODEBUDDY_LOGIN_FAILED');
    }
    // Only hand an http(s) URL to the shell.
    let authUrl: URL;
    try {
      authUrl = new URL(data.authUrl);
    } catch {
      throw new AppError('CODEBUDDY_LOGIN_FAILED');
    }
    if (authUrl.protocol !== 'https:' && authUrl.protocol !== 'http:') throw new AppError('CODEBUDDY_LOGIN_FAILED');
    this.pending.set(data.state, { startedAt: this.now(), root });
    return { state: data.state, authUrl: authUrl.toString() };
  }

  async pollLogin(state: string): Promise<CodeBuddyLoginPoll> {
    if (typeof state !== 'string' || !state) return { status: 'error', error: 'CODEBUDDY_LOGIN_FAILED' };
    const pending = this.pending.get(state);
    if (pending === undefined) return { status: 'error', error: 'CODEBUDDY_LOGIN_FAILED' };
    const root = pending.root;
    if (this.now() - pending.startedAt > LOGIN_TTL_MS) {
      this.pending.delete(state);
      return { status: 'error', error: 'CODEBUDDY_LOGIN_TIMEOUT' };
    }

    let response: Response;
    try {
      response = await fetch(`${root}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
        method: 'GET',
        headers: { accept: 'application/json', 'x-no-authorization': 'true' },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { status: 'pending' };
    }
    if (!response.ok) {
      // A swatted handshake or a transient gateway error stays pending; a
      // definitive client error means the state is gone.
      return response.status === 408 || response.status === 429 || response.status >= 500
        ? { status: 'pending' }
        : { status: 'error', error: 'CODEBUDDY_LOGIN_FAILED' };
    }
    const body = await jsonOf(response);
    if (body === undefined) return { status: 'pending' };
    if (body.code === AUTH_PENDING_CODE) return { status: 'pending' };
    if (body.code !== 0 || !object(body.data)) {
      this.pending.delete(state);
      return { status: 'error', error: 'CODEBUDDY_LOGIN_FAILED' };
    }
    const data = body.data;
    if (typeof data.accessToken !== 'string' || !data.accessToken ||
        typeof data.refreshToken !== 'string' || !data.refreshToken) {
      this.pending.delete(state);
      return { status: 'error', error: 'CODEBUDDY_LOGIN_FAILED' };
    }

    const account = completeAccount(await this.fetchAccount(root, data.accessToken, text(data.domain)), data.accessToken);
    const session: CodeBuddySessionData = {
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      accessExpiresAt: this.now() + seconds(data.expiresIn, DEFAULT_ACCESS_TTL_SECONDS) * 1000,
      refreshExpiresAt: this.now() + seconds(data.refreshExpiresIn, DEFAULT_REFRESH_TTL_SECONDS) * 1000,
      ...(text(data.domain) ? { domain: text(data.domain) } : {}),
      account,
    };
    this.bump(root);
    await this.store.write(root, session);
    this.pending.delete(state);
    this.rejected.delete(root);
    return { status: 'ok', account };
  }

  async logout(baseUrl: string): Promise<void> {
    const root = controlRootOf(baseUrl);
    this.bump(root);
    this.rejected.delete(root);
    await this.store.write(root, null);
  }

  /**
   * Record that the gateway rejected `token`. Every caller still holding that
   * token gets a fresh one next time, even if several requests fail at once.
   */
  invalidate(baseUrl: string, token?: string): void {
    const root = controlRootOf(baseUrl);
    const current = token ?? this.store.read(root)?.accessToken;
    if (current) this.rejected.set(root, current);
  }

  /** A valid access token, refreshing it first when it is close to expiry or was rejected. */
  async accessToken(baseUrl: string): Promise<string> {
    const root = controlRootOf(baseUrl);
    const session = this.store.read(root);
    if (!session) throw new AppError('CODEBUDDY_AUTH_REQUIRED');
    const forced = this.rejected.get(root) === session.accessToken;
    if (!forced && this.now() < session.accessExpiresAt - REFRESH_SKEW_MS) return session.accessToken;
    if (this.now() >= session.refreshExpiresAt) {
      await this.clearIfCurrent(root, session);
      throw new AppError('CODEBUDDY_AUTH_EXPIRED');
    }
    return (await this.refresh(root, session)).accessToken;
  }

  /**
   * Bridge credentials for a CodeBuddy profile with a sign-in. A saved API key
   * is used only when the sign-in itself is gone or rejected, not when the
   * sign-in service is merely unreachable.
   */
  credentialsFor(profile: Pick<ApiProfileConfig, 'protocol' | 'baseUrl'>, apiKey?: string): ProviderCredentials | undefined {
    if (profile.protocol !== 'codebuddy' || !this.hasSession(profile.baseUrl)) return undefined;
    const baseUrl = profile.baseUrl;
    return {
      get: async () => {
        try { return { token: await this.accessToken(baseUrl) }; }
        catch (error) {
          const lapsed = error instanceof AppError && ['CODEBUDDY_AUTH_REQUIRED', 'CODEBUDDY_AUTH_EXPIRED', 'CODEBUDDY_AUTH_REJECTED'].includes(error.code);
          if (apiKey && lapsed) return { token: apiKey };
          throw error;
        }
      },
      invalidate: (token?: string) => { if (token !== apiKey) this.invalidate(baseUrl, token); },
    };
  }

  private generation(root: string): number { return this.generations.get(root) ?? 0; }
  private bump(root: string): void { this.generations.set(root, this.generation(root) + 1); }

  private refresh(root: string, session: CodeBuddySessionData): Promise<CodeBuddySessionData> {
    const running = this.refreshes.get(root);
    if (running) return running;
    const pending = this.refreshOnce(root, session, this.generation(root)).finally(() => this.refreshes.delete(root));
    this.refreshes.set(root, pending);
    return pending;
  }

  private async refreshOnce(root: string, session: CodeBuddySessionData, generation: number): Promise<CodeBuddySessionData> {
    let response: Response;
    try {
      response = await fetch(`${root}/v2/plugin/auth/token/refresh`, {
        method: 'POST',
        headers: {
          ...identityHeaders(session),
          'x-refresh-token': session.refreshToken,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new AppError('CODEBUDDY_AUTH_UNAVAILABLE');
    }
    // Sign-out or a new sign-in happened while this request was in flight.
    const superseded = (): boolean => this.generation(root) !== generation;
    if (!response.ok) {
      const transient = response.status === 408 || response.status === 429 || response.status >= 500;
      if (transient) throw new AppError('CODEBUDDY_AUTH_UNAVAILABLE');
      if (!superseded()) await this.clearIfCurrent(root, session);
      throw new AppError('CODEBUDDY_AUTH_REJECTED');
    }
    const body = await jsonOf(response);
    const data = body?.data;
    if (body === undefined) throw new AppError('CODEBUDDY_AUTH_UNAVAILABLE');
    if (body.code !== 0 || !object(data) || typeof data.accessToken !== 'string' || !data.accessToken) {
      if (!superseded()) await this.clearIfCurrent(root, session);
      throw new AppError('CODEBUDDY_AUTH_REJECTED');
    }
    if (superseded()) throw new AppError('CODEBUDDY_AUTH_REQUIRED');
    const next: CodeBuddySessionData = {
      ...session,
      accessToken: data.accessToken,
      refreshToken: text(data.refreshToken) ?? session.refreshToken,
      accessExpiresAt: this.now() + seconds(data.expiresIn, DEFAULT_ACCESS_TTL_SECONDS) * 1000,
      refreshExpiresAt: this.now() + seconds(data.refreshExpiresIn, DEFAULT_REFRESH_TTL_SECONDS) * 1000,
      ...(text(data.domain) ? { domain: text(data.domain) } : {}),
      account: completeAccount(session.account, data.accessToken),
    };
    // The refresh token may already be rotated server-side. Persisting must
    // not be skipped, or the next refresh replays a dead token.
    await this.store.write(root, next);
    this.rejected.delete(root);
    return next;
  }

  /** Clear the stored session only if it is still the one that failed. */
  private async clearIfCurrent(root: string, failed: CodeBuddySessionData): Promise<void> {
    const current = this.store.read(root);
    if (current !== undefined && current.refreshToken !== failed.refreshToken) return;
    await this.store.write(root, null);
  }

  /** Online model catalog. Requires enterprise identity headers; without them the gateway returns `models: null`. */
  async catalog(baseUrl: string): Promise<CodeBuddyCatalogModel[]> {
    const root = controlRootOf(baseUrl);
    const token = await this.accessToken(baseUrl);
    const session = this.store.read(root);
    if (!session) throw new AppError('CODEBUDDY_AUTH_REQUIRED');
    let response: Response;
    try {
      response = await fetch(`${root}/v3/config`, {
        method: 'GET',
        headers: identityHeaders({ ...session, accessToken: token }),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new AppError('CODEBUDDY_AUTH_UNAVAILABLE');
    }
    if (response.status === 401 || response.status === 403) {
      this.invalidate(baseUrl, token);
      throw new AppError('CODEBUDDY_AUTH_REJECTED');
    }
    if (!response.ok) throw new AppError('CODEBUDDY_AUTH_UNAVAILABLE');
    const body = await jsonOf(response);
    const data = body?.data;
    if (body?.code !== 0 || !object(data)) throw new AppError('CODEBUDDY_AUTH_UNAVAILABLE');
    // The gateway never rejects a bad identity here; it returns `models: null`.
    if (!Array.isArray(data.models)) throw new AppError('CODEBUDDY_IDENTITY_INCOMPLETE');
    const byId = new Map<string, Record<string, unknown>>();
    for (const entry of data.models) {
      if (object(entry) && typeof entry.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(entry.id) && !byId.has(entry.id)) {
        byId.set(entry.id, entry);
      }
    }
    // Completion/rewrite/image models share the list; keep the chat agent's set.
    const order = agentAllowlist(data) ?? [...byId.keys()];
    const out: CodeBuddyCatalogModel[] = [];
    for (const id of new Set(order)) {
      const entry = byId.get(id);
      if (!entry || entry.supportsToolCall === false) continue;
      const contextWindow = largestWindow(entry.contextWindow);
      out.push({
        id,
        ...(text(entry.name) ? { name: entry.name as string } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(typeof entry.supportsImages === 'boolean' ? { supportsImages: entry.supportsImages } : {}),
      });
    }
    if (!out.length) throw new AppError('CODEBUDDY_IDENTITY_INCOMPLETE');
    return out;
  }

  /** Best-effort account read; a missing profile must not fail the sign-in. */
  private async fetchAccount(root: string, accessToken: string, domain: string | undefined): Promise<CodeBuddyAccountInfo> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${accessToken}`,
      'x-no-user-id': 'true',
      'x-no-enterprise-id': 'true',
    };
    const safeDomain = headerValue(domain);
    if (safeDomain !== undefined) headers['x-domain'] = safeDomain;
    // Some gateway instances briefly answer without enterprise fields; keep
    // the best answer but retry until one carries a complete identity.
    let best: CodeBuddyAccountInfo = {};
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const response = await fetch(`${root}/v2/plugin/account`, {
          headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.ok) {
          const body = await jsonOf(response);
          if (body?.code === 0 && object(body.data)) {
            const account = accountOf(body.data);
            if (hasEnterpriseIdentity(account)) return account;
            best = { ...account, ...best };
          }
        }
      } catch {
        // Ignore and retry; the credential itself is already valid.
      }
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return best;
  }
}

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import { SecondaryInstanceManager } from '../electron/secondary-instance';
import { LocalBridge, type BridgeOptions } from '../electron/bridge';
import { listenOnLoopback } from '../electron/bridge/listen';
import { ALL_API_PROFILE_ID } from '../shared/models';
import { atomicWrite } from '../electron/files';
import { catalogFile, managedEndpoint, patchValues } from '../electron/config';
import { defaultSettings, LocalStore, type SecretCodec } from '../electron/store';
import type { CodexInstallation, LaunchOptions, StopOptions } from '../electron/platform/codex-process';

const directories: string[] = [];
const bridges: LocalBridge[] = [];
const managers: SecondaryInstanceManager[] = [];
const servers: Server[] = [];
const API_KEY = 'sk-secondary-test-secret';
const MAIN_TOKEN = 'main-instance-local-token-that-must-survive';
const MAIN_CONFIG = '# Main instance must stay untouched\nmodel_provider = "openai"\nmodel = "gpt-main-fixture"\n';
const codec: SecretCodec = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(Buffer.from(value).map((byte) => byte ^ 0xa5)),
  decryptString: (value) => Buffer.from(Buffer.from(value).map((byte) => byte ^ 0xa5)).toString('utf8'),
};

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'agent-switcher-secondary-'));
  directories.push(directory);
  const settings = { ...defaultSettings({}, directory), codexHome: join(directory, 'main-codex'), codexAppPath: join(directory, 'Codex.exe') };
  const storePath = join(directory, 'settings.json');
  const store = new LocalStore(storePath, codec, settings);
  await store.update(settings, { apiKey: API_KEY, bridgeToken: MAIN_TOKEN, bridgePort: 41200, activeProfileId: 'deepseek' });
  await atomicWrite(join(settings.codexHome, 'config.toml'), MAIN_CONFIG);
  await atomicWrite(join(settings.codexHome, 'auth.json'), 'main-auth-canary-do-not-copy');
  const installation: CodexInstallation = { kind: 'executable', path: settings.codexAppPath, label: 'Codex fixture' };
  let running = false;
  const processes = {
    detect: vi.fn(async (_preferred?: string): Promise<CodexInstallation | null> => installation),
    isRunning: vi.fn(async (_installation: CodexInstallation) => running),
    stop: vi.fn(async (_installation: CodexInstallation, _options?: StopOptions) => { running = false; }),
    launch: vi.fn(async (_installation: CodexInstallation, _env?: NodeJS.ProcessEnv, _options?: LaunchOptions) => { running = true; }),
  };
  const instanceDirectory = join(directory, 'instances');
  const makeManager = (overrides: Partial<ConstructorParameters<typeof SecondaryInstanceManager>[0]> = {}) => {
    const manager = new SecondaryInstanceManager({ store, processes, directory: instanceDirectory, ...overrides });
    managers.push(manager);
    return manager;
  };
  const manager = makeManager();
  const home = (id = 'deepseek') => join(instanceDirectory, id, 'codex');
  const desktop = (id = 'deepseek') => join(instanceDirectory, id, 'desktop');
  return { directory, settings, storePath, store, installation, processes, instanceDirectory, makeManager, manager, home, desktop };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve()); server.closeAllConnections();
  })));
  for (const directory of directories.splice(0)) {
    const target = resolve(directory);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('agent-switcher-secondary-')) throw new Error('Unsafe fixture cleanup');
    await rm(target, { recursive: true, force: true });
  }
});

async function health(port: number, token: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${token}` } });
  await response.body?.cancel();
  return response.status;
}

describe('isolated secondary Codex instance', () => {
  it('records usage for a single-profile independent instance', async () => {
    const f = await fixture();
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: 'resp-single', object: 'response', output: [],
        usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 25 } } }));
    });
    servers.push(server);
    const port = await listenOnLoopback(server);
    await f.store.update(f.settings, f.store.getSecrets(), null, [{ ...f.store.profiles[0]!, baseUrl: `http://127.0.0.1:${port}` }]);
    const onUsage = vi.fn();
    const manager = f.makeManager({ onUsage });
    await manager.start('deepseek');
    const record = f.store.getSecrets().secondaryInstance!;
    const result = await fetch(`http://127.0.0.1:${record.bridgePort}/v1/responses`, {
      method: 'POST', headers: { Authorization: `Bearer ${record.bridgeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'fixture', model: 'deepseek-flash' }),
    });
    expect(result.status).toBe(200);
    await result.body?.cancel();
    await vi.waitFor(() => expect(onUsage).toHaveBeenCalledWith({
      profileId: 'deepseek', model: 'deepseek-flash', inputTokens: 100, outputTokens: 10, cachedInputTokens: 25,
    }));
  });

  it('routes an independent aggregate by profile and preserves its limits, usage and continuation key across restarts', async () => {
    const f = await fixture();
    const received: { url?: string; authorization?: string; model?: string; input: unknown }[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ url: request.url, authorization: request.headers.authorization, model: body.model, input: body.input });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: 'resp-aggregate', object: 'response', output: [{ type: 'compaction', encrypted_content: 'opaque-fixture' }],
        usage: { input_tokens: 30, output_tokens: 4, input_tokens_details: { cached_tokens: 8 } } }));
    });
    servers.push(server);
    const port = await listenOnLoopback(server);
    const first = { ...f.store.profiles[0]!, baseUrl: `http://127.0.0.1:${port}/first`, modelIds: ['shared-code'], defaultModel: 'shared-code',
      modelContextSettings: { 'shared-code': { contextWindow: 262144, autoCompactTokenLimit: 220000 } } };
    const second = { ...first, id: 'another-api', name: 'Another API', baseUrl: `http://127.0.0.1:${port}/second`,
      modelContextSettings: { 'shared-code': { contextWindow: 524288, autoCompactTokenLimit: 440000 } } };
    const primaryKey = 'primary-aggregate-continuation-key';
    await f.store.update(f.settings, { ...f.store.getSecrets(), aggregateContinuationKey: primaryKey, apiKeys: { 'another-api': 'sk-second-fixture' } }, null, [first, second]);
    const onUsage = vi.fn();
    const manager = f.makeManager({ onUsage });
    await manager.start(ALL_API_PROFILE_ID);
    const record = f.store.getSecrets().secondaryInstance!;
    const secondaryKey = f.store.getSecrets().secondaryAggregateContinuationKey;
    expect(secondaryKey).toBeTruthy();
    expect(secondaryKey).not.toBe(primaryKey);
    expect(manager.usesProfile(first.id)).toBe(true);
    expect(manager.usesProfile(second.id)).toBe(true);
    expect(manager.usesProfile('chatgpt')).toBe(false);
    const models = JSON.parse(await readFile(catalogFile(f.home(ALL_API_PROFILE_ID), ALL_API_PROFILE_ID), 'utf8')).models;
    expect(models).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug: 'deepseek/shared-code', context_window: 262144, auto_compact_token_limit: 220000 }),
      expect.objectContaining({ slug: 'another-api/shared-code', context_window: 524288, auto_compact_token_limit: 440000 }),
    ]));
    const post = (record: NonNullable<ReturnType<LocalStore['getSecrets']>['secondaryInstance']>, model: string, input: unknown = 'fixture') =>
      fetch(`http://127.0.0.1:${record.bridgePort}/v1/responses`, {
        method: 'POST', headers: { Authorization: `Bearer ${record.bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input, model }),
      });
    const firstResult = await post(record, 'deepseek/shared-code');
    expect(firstResult.status).toBe(200);
    const firstBody = await firstResult.json();
    const secondResult = await post(record, 'another-api/shared-code');
    expect(secondResult.status).toBe(200);
    await secondResult.body?.cancel();
    expect(received).toEqual([
      { url: '/first/responses', authorization: `Bearer ${API_KEY}`, model: 'shared-code', input: 'fixture' },
      { url: '/second/responses', authorization: 'Bearer sk-second-fixture', model: 'shared-code', input: 'fixture' },
    ]);
    await vi.waitFor(() => expect(onUsage).toHaveBeenCalledTimes(2));
    expect(onUsage.mock.calls.map(([sample]) => sample)).toEqual([
      { profileId: 'deepseek', model: 'shared-code', inputTokens: 30, outputTokens: 4, cachedInputTokens: 8 },
      { profileId: 'another-api', model: 'shared-code', inputTokens: 30, outputTokens: 4, cachedInputTokens: 8 },
    ]);
    await manager.stop();
    expect(f.store.getSecrets().secondaryAggregateContinuationKey).toBe(secondaryKey);
    await manager.start(ALL_API_PROFILE_ID);
    const restarted = f.store.getSecrets().secondaryInstance!;
    expect(restarted.bridgeToken).not.toBe(record.bridgeToken);
    const resumed = await post(restarted, 'deepseek/shared-code', firstBody.output);
    expect(resumed.status).toBe(200);
    await resumed.body?.cancel();
    expect(received.at(-1)?.input).toEqual([{ type: 'compaction', encrypted_content: 'opaque-fixture' }]);
    expect(f.store.getSecrets().aggregateContinuationKey).toBe(primaryKey);
    expect(await readFile(join(f.settings.codexHome, 'config.toml'), 'utf8')).toBe(MAIN_CONFIG);
  });

  it('keeps the primary proxy, configuration and credentials isolated from the secondary instance', async () => {
    const f = await fixture();
    const primaryBridge = new LocalBridge();
    bridges.push(primaryBridge);
    const primary = await primaryBridge.start({ token: MAIN_TOKEN, apiKey: 'sk-primary-private', baseUrl: 'https://primary.example', model: 'primary' });
    vi.stubEnv('OPENAI_API_KEY', 'sk-inherited-openai');
    vi.stubEnv('CODEX_API_KEY', 'sk-inherited-codex');
    await f.manager.start('deepseek');
    const record = f.store.getSecrets().secondaryInstance!;
    expect(record.bridgePort).not.toBe(primary.port);
    expect(record.bridgeToken).not.toBe(MAIN_TOKEN);
    expect(await health(primary.port, MAIN_TOKEN)).toBe(200);
    expect(await health(record.bridgePort!, record.bridgeToken!)).toBe(200);
    expect(await health(record.bridgePort!, MAIN_TOKEN)).toBe(401);
    expect(await health(primary.port, record.bridgeToken!)).toBe(401);
    expect(await readFile(join(f.settings.codexHome, 'config.toml'), 'utf8')).toBe(MAIN_CONFIG);
    expect(await readFile(join(f.settings.codexHome, 'auth.json'), 'utf8')).toBe('main-auth-canary-do-not-copy');
    const config = await readFile(join(f.home(), 'config.toml'), 'utf8');
    expect(config).not.toContain(API_KEY);
    expect(managedEndpoint(config)).toMatchObject({ port: record.bridgePort, token: record.bridgeToken });
    expect(JSON.parse(await readFile(catalogFile(f.home()), 'utf8'))).toHaveProperty('models');
    expect(f.store.getSecrets()).toMatchObject({ apiKey: API_KEY, bridgeToken: MAIN_TOKEN, bridgePort: 41200, activeProfileId: 'deepseek' });
    const [target, env] = f.processes.launch.mock.calls[0]!;
    expect(target).toMatchObject({ ...f.installation, userDataPath: f.desktop() });
    expect(f.installation).not.toHaveProperty('userDataPath');
    expect(env?.CODEX_HOME).toBe(f.home());
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('CODEX_API_KEY');
    expect(f.processes.stop).not.toHaveBeenCalled();
    expect(f.manager.usesProfile('deepseek')).toBe(true);
    expect(f.manager.hasInstance()).toBe(true);
    await f.manager.shutdown();
    expect(f.manager.hasInstance()).toBe(true);
    expect(f.processes.stop).not.toHaveBeenCalled();
    expect(await health(primary.port, MAIN_TOKEN)).toBe(200);
  });

  it('persists the marker before launch and retains it and the bridge after launch failure', async () => {
    const f = await fixture();
    f.processes.launch.mockImplementation(async (installation) => {
      expect(installation.userDataPath).toBe(f.desktop());
      expect(f.store.getSecrets().secondaryInstance?.profileId).toBe('deepseek');
      throw new Error('native startup failure with unsafe details');
    });
    await expect(f.manager.start('deepseek')).rejects.toThrow('SECONDARY_START_FAILED');
    expect(await f.manager.getState()).toMatchObject({ profileId: 'deepseek', bridgeRunning: true, lastError: 'SECONDARY_START_FAILED' });
    await expect(f.manager.start('chatgpt')).rejects.toThrow('SECONDARY_INSTANCE_RUNNING');
    expect(f.processes.stop).not.toHaveBeenCalled();
    const record = f.store.getSecrets().secondaryInstance!;
    expect(await health(record.bridgePort!, record.bridgeToken!)).toBe(200);
    await f.manager.stop();
    expect(f.processes.stop).toHaveBeenCalledWith(expect.objectContaining({ userDataPath: f.desktop() }), { force: true });
    expect(f.store.getSecrets()).not.toHaveProperty('secondaryInstance');
    expect(await f.manager.getState()).toBeNull();
    expect(await readdir(f.home())).toContain('config.toml');
  });

  it('keeps a marker and proxy active when stopping the secondary GUI fails', async () => {
    const f = await fixture();
    await f.manager.start('deepseek');
    const record = f.store.getSecrets().secondaryInstance;
    f.processes.stop.mockRejectedValue(new Error('OS denied stop'));
    await expect(f.manager.stop()).rejects.toThrow('SECONDARY_STOP_FAILED');
    expect(f.store.getSecrets().secondaryInstance).toEqual(record);
    expect(await f.manager.getState()).toEqual({ profileId: 'deepseek', running: true, bridgeRunning: true, lastError: 'SECONDARY_STOP_FAILED' });
    expect(f.manager.usesProfile('deepseek')).toBe(true);
  });

  it('restores the exact secondary endpoint after AgentSwitcher restarts without relaunching a desktop', async () => {
    const f = await fixture();
    await f.manager.start('deepseek');
    const record = f.store.getSecrets().secondaryInstance!;
    await f.manager.shutdown();
    const reloadedStore = new LocalStore(f.storePath, codec, f.settings);
    await reloadedStore.load();
    const restored = f.makeManager({ store: reloadedStore });
    await restored.initialize();
    expect(await health(record.bridgePort!, record.bridgeToken!)).toBe(200);
    expect(await restored.getState()).toEqual({ profileId: 'deepseek', running: true, bridgeRunning: true, lastError: null });
    expect(f.processes.launch).toHaveBeenCalledTimes(1);
    expect(f.processes.stop).not.toHaveBeenCalled();
    expect(reloadedStore.getSecrets().secondaryInstance).toEqual(record);
  });

  it('reports proxy restoration failure while keeping the saved instance available to stop', async () => {
    const f = await fixture();
    await f.manager.start('deepseek');
    await f.manager.shutdown();
    const bridge = { isRunning: vi.fn(() => false), start: vi.fn(async (_options: BridgeOptions): Promise<{ port: number }> => { throw new Error('port occupied'); }), stop: vi.fn(async () => undefined) };
    const restored = f.makeManager({ createBridge: () => bridge });
    await restored.initialize();
    expect(await restored.getState()).toMatchObject({ profileId: 'deepseek', running: true, bridgeRunning: false, lastError: 'SECONDARY_BRIDGE_FAILED' });
    expect(f.store.getSecrets().secondaryInstance).toBeDefined();
    await restored.stop();
    expect(f.store.getSecrets().secondaryInstance).toBeUndefined();
  });

  it('refuses to restore an externally redirected proxy configuration', async () => {
    const f = await fixture();
    await f.manager.start('deepseek');
    const record = f.store.getSecrets().secondaryInstance!;
    await f.manager.shutdown();
    await atomicWrite(join(f.home(), 'config.toml'), (await readFile(join(f.home(), 'config.toml'), 'utf8')).replace(record.bridgeToken!, 'changed-token-not-owned-by-this-manager'));
    const restored = f.makeManager();
    await restored.initialize();
    expect(await restored.getState()).toMatchObject({ bridgeRunning: false, lastError: 'CONFIG_CONFLICT' });
    expect(f.store.getSecrets().secondaryInstance).toEqual(record);
  });

  it('generates an independent ChatGPT home without reading or copying primary auth or settings', async () => {
    const f = await fixture();
    await atomicWrite(join(f.settings.codexHome, 'config.toml'), 'not valid TOML [');
    const bridge = { isRunning: vi.fn(() => false), start: vi.fn(async (_options: BridgeOptions) => ({ port: 41999 })), stop: vi.fn(async () => undefined) };
    const manager = f.makeManager({ createBridge: () => bridge });
    await manager.start('chatgpt');
    expect(parse(await readFile(join(f.home('chatgpt'), 'config.toml'), 'utf8'))).toMatchObject({ model_provider: 'openai', forced_login_method: 'chatgpt' });
    expect(await readdir(f.home('chatgpt'))).toEqual(['config.toml']);
    expect(f.store.getSecrets().secondaryInstance).toEqual({ profileId: 'chatgpt' });
    expect(bridge.start).not.toHaveBeenCalled();
    expect(await manager.getState()).toMatchObject({ profileId: 'chatgpt', running: true, bridgeRunning: false });
  });

  it('rejects Store installs before saving a marker or writing instance configuration', async () => {
    const f = await fixture();
    f.processes.detect.mockResolvedValue({ ...f.installation, kind: 'store', aumid: 'Fixture_Codex!App' });
    await expect(f.manager.start('deepseek')).rejects.toThrow('SECONDARY_STORE_UNSUPPORTED');
    expect(f.store.getSecrets()).not.toHaveProperty('secondaryInstance');
    expect(f.processes.launch).not.toHaveBeenCalled();
    expect(f.manager.isBridgeRunning()).toBe(false);
    expect(await readdir(f.directory)).not.toContain('instances');
  });

  it('displays process-query errors in secondary state without failing the application state read', async () => {
    const f = await fixture();
    await f.manager.start('chatgpt');
    f.processes.detect.mockResolvedValue(null);
    expect(await f.manager.getState()).toEqual({ profileId: 'chatgpt', running: false, bridgeRunning: false, lastError: 'CODEX_NOT_FOUND' });
    expect(f.manager.hasInstance()).toBe(true);
  });

  it('never launches an app or leaves a live proxy if saving its marker fails', async () => {
    const f = await fixture();
    vi.spyOn(f.store, 'update').mockRejectedValue(new Error('STORAGE_WRITE_FAILED'));
    await expect(f.manager.start('deepseek')).rejects.toThrow('STORAGE_WRITE_FAILED');
    expect(f.manager.hasInstance()).toBe(false);
    expect(f.manager.isBridgeRunning()).toBe(false);
    expect(f.processes.launch).not.toHaveBeenCalled();
    expect(f.store.getSecrets().secondaryInstance).toBeUndefined();
  });

  it('retains the secondary model choice and unrelated settings across stop and start', async () => {
    const f = await fixture();
    await f.manager.start('deepseek');
    await f.manager.stop();
    const configPath = join(f.home(), 'config.toml');
    const previous = patchValues(await readFile(configPath, 'utf8'), {
      model: '"deepseek-v4-pro"', model_reasoning_effort: '"medium"',
      'desktop.theme': '"dark"', 'mcp_servers.fixture.command': '"secondary-mcp-fixture"',
    });
    await atomicWrite(configPath, previous);
    await atomicWrite(join(f.home(), 'auth.json'), 'secondary-native-login-fixture');
    await f.manager.start('deepseek');
    const config = parse(await readFile(configPath, 'utf8'));
    expect(config).toMatchObject({ model: 'deepseek-v4-pro', model_reasoning_effort: 'medium', desktop: { theme: 'dark' }, mcp_servers: { fixture: { command: 'secondary-mcp-fixture' } } });
    expect(await readFile(join(f.home(), 'auth.json'), 'utf8')).toBe('secondary-native-login-fixture');
    expect(await readFile(join(f.settings.codexHome, 'config.toml'), 'utf8')).toBe(MAIN_CONFIG);
  });

  it('does not overwrite a secondary directory already opened manually without a saved marker', async () => {
    const f = await fixture();
    const configPath = join(f.home(), 'config.toml');
    await atomicWrite(configPath, '# live manually started secondary config\n');
    f.processes.isRunning.mockResolvedValue(true);
    await expect(f.manager.start('deepseek')).rejects.toThrow('SECONDARY_INSTANCE_RUNNING');
    expect(await readFile(configPath, 'utf8')).toBe('# live manually started secondary config\n');
    expect(f.store.getSecrets().secondaryInstance).toBeUndefined();
    expect(f.processes.launch).not.toHaveBeenCalled();
  });

  it('keeps an external edit made while preparing the secondary endpoint', async () => {
    const f = await fixture();
    const configPath = join(f.home(), 'config.toml');
    await atomicWrite(configPath, '# original secondary config\n');
    let bridgeRunning = false;
    const bridge = {
      isRunning: () => bridgeRunning,
      start: vi.fn(async (_options: BridgeOptions) => {
        bridgeRunning = true;
        await atomicWrite(configPath, '# concurrently edited config\n');
        return { port: 41999 };
      }),
      stop: vi.fn(async () => { bridgeRunning = false; }),
    };
    const manager = f.makeManager({ createBridge: () => bridge });
    await expect(manager.start('deepseek')).rejects.toThrow('CONFIG_CONFLICT');
    expect(await readFile(configPath, 'utf8')).toBe('# concurrently edited config\n');
    expect(bridgeRunning).toBe(false);
    expect(f.store.getSecrets().secondaryInstance).toBeUndefined();
    expect(f.processes.launch).not.toHaveBeenCalled();
  });

  it('protects the managed root and descendants without matching neighboring directory names', async () => {
    const f = await fixture();
    expect(f.manager.isManagedHome(f.instanceDirectory)).toBe(true);
    expect(f.manager.isManagedHome(f.home())).toBe(true);
    expect(f.manager.isManagedHome(join(f.instanceDirectory, '..', 'instances-other'))).toBe(false);
    await f.store.update({ ...f.settings, codexHome: f.home() });
    await expect(f.manager.start('deepseek')).rejects.toThrow('CONFIG_CONFLICT');
    expect(f.processes.launch).not.toHaveBeenCalled();
  });
});

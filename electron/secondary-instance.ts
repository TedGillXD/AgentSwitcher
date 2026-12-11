import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ApiProfileConfig, ApiUsageSample, SecondaryInstanceState } from '../shared/types';
import { ALL_API_PROFILE_ID } from '../shared/models';
import { LocalBridge, type BridgeModelRoute, type BridgeOptions } from './bridge';
import type { CodeBuddyAuth } from './bridge/codebuddy-auth';
import { codexApiProfile, codexModelCatalog, type CatalogModelSource, type CodexApiProfile } from './catalog';
import { activeProfile, catalogFile, chatgptConfig, configHash, managedApiConfig, managedEndpoint, snapshotModelSelection, usesManagedCatalog } from './config';
import { AppError, errorCode } from './errors';
import { atomicWrite, readOptional } from './files';
import type { CodexInstallation, CodexProcess } from './platform/codex-process';
import { LocalStore, profileApiKey, type SecretData } from './store';

type InstanceRecord = NonNullable<SecretData['secondaryInstance']>;
type InstanceBridge = Pick<LocalBridge, 'start' | 'stop' | 'isRunning'>;
type ManagedInstanceProfile = { catalog: CodexApiProfile } & (
  { profile: ApiProfileConfig } | { routes: BridgeModelRoute[] }
);

export interface SecondaryInstanceOptions {
  store: LocalStore;
  processes: Pick<CodexProcess, 'detect' | 'isRunning' | 'stop' | 'launch'>;
  directory: string;
  createBridge?: () => InstanceBridge;
  onUsage?: (sample: ApiUsageSample) => void;
  /** Shared gateway sign-in sessions; profiles signed in this way need no API key. */
  codeBuddy?: CodeBuddyAuth;
}

/** The caller serializes mutations with the main profile service's store lock. */
export class SecondaryInstanceManager {
  private readonly bridge: InstanceBridge;
  private record: InstanceRecord | undefined;
  private lastError: string | null = null;

  constructor(private readonly options: SecondaryInstanceOptions) {
    this.bridge = options.createBridge?.() ?? new LocalBridge(options.onUsage);
  }

  hasInstance(): boolean { return Boolean(this.record); }
  usesProfile(id: string): boolean {
    return this.record?.profileId === id || this.record?.profileId === ALL_API_PROFILE_ID && id !== 'chatgpt' && id !== 'external';
  }
  isBridgeRunning(): boolean { return this.bridge.isRunning(); }
  isManagedHome(home: string): boolean {
    const root = resolve(this.options.directory);
    const target = resolve(home);
    const child = relative(root, target);
    return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
  }

  async initialize(): Promise<void> {
    try {
      this.record = this.options.store.getSecrets().secondaryInstance;
      if (!this.record) return;
      this.validateRecord(this.record);
      await this.installation(this.record.profileId);
      if (this.record.profileId !== 'chatgpt') {
        const profile = this.managedProfile(this.record.profileId);
        const home = this.home(profile.catalog.id);
        const text = await readOptional(join(home, 'config.toml'));
        const endpoint = text ? managedEndpoint(text) : null;
        if (!text || activeProfile(text) !== profile.catalog.id || endpoint?.port !== this.record.bridgePort ||
            endpoint?.token !== this.record.bridgeToken) throw new AppError('CONFIG_CONFLICT');
        if (usesManagedCatalog(text, home)) await atomicWrite(catalogFile(home, profile.catalog.id), codexModelCatalog(profile.catalog));
        if (!this.bridge.isRunning()) await this.startBridge(profile, this.record);
      }
      this.lastError = null;
    } catch (error) { this.lastError = errorCode(error); }
  }

  async getState(): Promise<SecondaryInstanceState | null> {
    if (!this.record) return null;
    let running = false;
    try {
      this.validateRecord(this.record);
      const installation = await this.installation(this.record.profileId);
      running = await this.options.processes.isRunning(installation);
    } catch (error) { this.lastError = errorCode(error); }
    return { profileId: this.record.profileId, running, bridgeRunning: this.bridge.isRunning(), lastError: this.lastError };
  }

  async start(profileId: string): Promise<void> {
    if (this.record || this.options.store.getSecrets().secondaryInstance) throw new AppError('SECONDARY_INSTANCE_RUNNING');
    let markerSaved = false;
    try {
      this.validateId(profileId);
      const profile = profileId === 'chatgpt' ? undefined : this.managedProfile(profileId);
      const installation = await this.installation(profileId);
      if (await this.options.processes.isRunning(installation)) throw new AppError('SECONDARY_INSTANCE_RUNNING');
      const home = this.home(profileId);
      if (this.isManagedHome(this.options.store.settings.codexHome)) throw new AppError('CONFIG_CONFLICT');
      const configPath = join(home, 'config.toml');
      const original = await readOptional(configPath);
      const originalHash = configHash(original);
      await mkdir(installation.userDataPath!, { recursive: true, mode: 0o700 });
      const record: InstanceRecord = { profileId };
      const secrets = this.options.store.getSecrets();
      const continuationKey = profile && 'routes' in profile
        ? secrets.secondaryAggregateContinuationKey ?? randomBytes(32).toString('hex') : undefined;
      let config: string;
      if (profile) {
        record.bridgeToken = randomBytes(32).toString('hex');
        const result = await this.startBridge(profile, record, continuationKey);
        record.bridgePort = result.port;
        await atomicWrite(catalogFile(home, profile.catalog.id), codexModelCatalog(profile.catalog));
        config = managedApiConfig(original ?? '', home, result.port, record.bridgeToken, profile.catalog,
          original ? snapshotModelSelection(original, home) : undefined);
      } else config = chatgptConfig(original ?? '');
      if (configHash(await readOptional(configPath)) !== originalHash) throw new AppError('CONFIG_CONFLICT');
      await atomicWrite(configPath, config);
      secrets.secondaryInstance = record;
      if (continuationKey) secrets.secondaryAggregateContinuationKey = continuationKey;
      await this.options.store.update(this.options.store.settings, secrets);
      this.record = record;
      markerSaved = true;
      const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home };
      delete env.OPENAI_API_KEY;
      delete env.CODEX_API_KEY;
      try { await this.options.processes.launch(installation, env, { newThread: true }); }
      catch { throw new AppError('SECONDARY_START_FAILED'); }
      this.lastError = null;
    } catch (error) {
      // A failed launch may still have spawned the GUI. Keep its marker and
      // credential proxy until the user explicitly stops this exact instance.
      if (!markerSaved) await this.bridge.stop().catch(() => undefined);
      this.lastError = errorCode(error);
      throw new AppError(this.lastError);
    }
  }

  async stop(): Promise<void> {
    if (!this.record) return;
    try {
      this.validateRecord(this.record);
      const installation = await this.installation(this.record.profileId);
      try { await this.options.processes.stop(installation, { force: true }); }
      catch { throw new AppError('SECONDARY_STOP_FAILED'); }
      await this.bridge.stop();
      const secrets = this.options.store.getSecrets();
      delete secrets.secondaryInstance;
      await this.options.store.update(this.options.store.settings, secrets);
      this.record = undefined;
      this.lastError = null;
    } catch (error) {
      this.lastError = errorCode(error);
      throw new AppError(this.lastError);
    }
  }

  async shutdown(): Promise<void> { await this.bridge.stop(); }

  private validateId(id: string): void {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(id) || id === 'external') throw new AppError('INVALID_PROFILE');
  }

  private validateRecord(record: InstanceRecord): void {
    this.validateId(record.profileId);
    if (record.profileId !== 'chatgpt' && (!Number.isInteger(record.bridgePort) || record.bridgePort! < 1 || record.bridgePort! > 65535 ||
        typeof record.bridgeToken !== 'string' || record.bridgeToken.length < 16)) throw new AppError('STORAGE_INVALID');
  }

  private home(id: string): string {
    this.validateId(id);
    return join(this.options.directory, id, 'codex');
  }

  private profile(id: string): ApiProfileConfig {
    const profile = this.options.store.profiles.find((item) => item.id === id);
    if (!profile) throw new AppError('PROFILE_NOT_FOUND');
    return profile;
  }

  private managedProfile(id: string): ManagedInstanceProfile {
    if (id !== ALL_API_PROFILE_ID) {
      const profile = this.profile(id);
      return { catalog: codexApiProfile(profile), profile };
    }
    const models: CatalogModelSource[] = [];
    const routes: BridgeModelRoute[] = [];
    const secrets = this.options.store.getSecrets();
    for (const profile of this.options.store.profiles) {
      const apiKey = profileApiKey(secrets, profile.id);
      const credentials = this.options.codeBuddy?.credentialsFor(profile, apiKey);
      if (!apiKey && !credentials) continue;
      for (const { upstreamId } of codexApiProfile(profile).models) {
        const slug = `${profile.id}/${upstreamId}`;
        models.push({ slug, upstreamId, profile });
        routes.push({
          slug, upstreamModel: upstreamId, baseUrl: profile.baseUrl, protocol: profile.protocol, profileId: profile.id,
          ...(apiKey ? { apiKey } : {}), ...(credentials ? { credentials } : {}),
        });
      }
    }
    if (!routes.length) throw new AppError('API_KEY_REQUIRED');
    return { catalog: { id, name: 'All third-party APIs', models }, routes };
  }

  private async installation(id: string): Promise<CodexInstallation> {
    this.validateId(id);
    const detected = await this.options.processes.detect(this.options.store.settings.codexAppPath || undefined);
    if (!detected) throw new AppError('CODEX_NOT_FOUND');
    if (detected.kind === 'store') throw new AppError('SECONDARY_STORE_UNSUPPORTED');
    return { ...detected, userDataPath: join(this.options.directory, id, 'desktop') };
  }

  private async startBridge(target: ManagedInstanceProfile, record: InstanceRecord, continuationKey?: string): Promise<{ port: number }> {
    const secrets = this.options.store.getSecrets();
    let options: BridgeOptions;
    if ('routes' in target) {
      options = { token: record.bridgeToken!, port: record.bridgePort, model: target.catalog.models[0]!.slug,
        routes: target.routes, continuationKey: continuationKey ?? secrets.secondaryAggregateContinuationKey };
    } else {
      const { profile } = target;
      const apiKey = profileApiKey(secrets, profile.id);
      const credentials = this.options.codeBuddy?.credentialsFor(profile, apiKey);
      if (!apiKey && !credentials) throw new AppError('API_KEY_REQUIRED');
      options = { token: record.bridgeToken!, port: record.bridgePort, baseUrl: profile.baseUrl,
        model: profile.defaultModel, models: profile.modelIds, protocol: profile.protocol, usageProfileId: profile.id,
        ...(apiKey ? { apiKey } : {}), ...(credentials ? { credentials } : {}) };
    }
    try { return await this.bridge.start(options); }
    catch { throw new AppError('SECONDARY_BRIDGE_FAILED'); }
  }
}

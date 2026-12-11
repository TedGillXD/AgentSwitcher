import type { ReasoningEffort } from './models';

export type Language = 'zh-CN' | 'en';
export type Theme = 'system' | 'light' | 'dark';
export type ProfileId = string;
export type View = 'profiles' | 'settings';
export type ApiProtocol = 'auto' | 'responses' | 'chat_completions' | 'codebuddy';
export type ProviderPreset = 'deepseek' | 'glm' | 'kimi' | 'custom';

export interface ModelContextSettings {
  /** Provider-supported context window, in tokens. Omit to use the catalog default. */
  contextWindow?: number;
  /** Omit to let Codex choose its automatic compaction threshold. */
  autoCompactTokenLimit?: number;
}

export interface ApiProfileConfig {
  id: string;
  name: string;
  preset: ProviderPreset;
  baseUrl: string;
  protocol: ApiProtocol;
  modelIds: string[];
  defaultModel: string;
  /** Supported Codex reasoning levels keyed by model ID. */
  reasoningEfforts?: Partial<Record<string, ReasoningEffort[]>>;
  /** Explicit image input support keyed by the upstream model ID. */
  imageInputOverrides?: Record<string, boolean>;
  /** Overrides are scoped to a model ID within this connection. */
  modelContextSettings?: Record<string, ModelContextSettings>;
}

export interface CodeBuddyAccountInfo {
  uid?: string;
  nickname?: string;
  enterpriseId?: string;
  enterpriseUserName?: string;
  departmentFullName?: string;
  email?: string;
}

/** Encrypted on disk; never sent to the renderer. */
export interface CodeBuddySessionData {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
  domain?: string;
  account: CodeBuddyAccountInfo;
}

export interface CodeBuddyAuthStatus {
  loggedIn: boolean;
  name?: string;
  department?: string;
  expiresAt?: number;
}

export interface CodeBuddyLoginPoll {
  status: 'pending' | 'ok' | 'error';
  account?: CodeBuddyAccountInfo;
  error?: string;
}

export interface ApiProfile extends ApiProfileConfig { hasApiKey: boolean; codeBuddy?: CodeBuddyAuthStatus }

export interface SaveProfileInput {
  id?: string;
  name: string;
  preset: ProviderPreset;
  baseUrl: string;
  protocol: ApiProtocol;
  /** Omit to discover models using the API URL and key. */
  modelIds?: string[];
  defaultModel?: string;
  /** Omit to keep existing levels, or pass an empty object to clear them. */
  reasoningEfforts?: ApiProfileConfig['reasoningEfforts'];
  /** Omit to keep existing support on the same endpoint, or pass {} to reset it. */
  imageInputOverrides?: ApiProfileConfig['imageInputOverrides'];
  modelContextSettings?: Record<string, ModelContextSettings>;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface ConnectionInput {
  profileId?: string;
  apiKey?: string;
  baseUrl?: string;
  protocol?: ApiProtocol;
  model?: string;
}

export interface Settings {
  language: Language;
  /** Interface appearance; `system` follows the OS light/dark setting. */
  theme: Theme;
  codexHome: string;
  codexAppPath: string;
  deepseekBaseUrl: string;
  /** Initial/default model; Codex can choose any model in the generated catalog. */
  deepseekModel: string;
  launchAtLogin: boolean;
  /** Legacy storage field. Panels now stay open on blur; always false. */
  hideOnBlur: boolean;
}

export interface SecondaryInstanceState {
  profileId: ProfileId;
  running: boolean;
  bridgeRunning: boolean;
  lastError: string | null;
}

export interface AppState {
  version: string;
  platform: string;
  settings: Settings;
  profiles: ApiProfile[];
  activeProfile: ProfileId | 'external';
  hasApiKey: boolean;
  encryptionAvailable: boolean;
  codexInstalled: boolean;
  codexRunning: boolean;
  detectedAppPath: string | null;
  bridgeRunning: boolean;
  primaryBridgeRunning?: boolean;
  secondarySupported?: boolean;
  secondaryInstance?: SecondaryInstanceState | null;
  lastSwitchedAt: string | null;
  lastError: string | null;
}

export interface SaveSettingsInput extends Settings {
  /** Undefined/empty keeps the stored key. Use clearApiKey to delete it. */
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface SwitchResult {
  state: AppState;
  restarted: boolean;
}

export interface ConnectionResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  models?: string[];
  modelsSource?: 'configured';
  /** Provider-declared limits and capabilities for discovered models. */
  modelDetails?: Record<string, { contextWindow?: number; supportsImages?: boolean }>;
}

export interface ApiUsageSample {
  profileId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
}

export interface ApiUsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Input tokens from requests that explicitly reported a cached-token count. */
  cacheReportedInputTokens: number;
}

export interface ApiModelUsage extends ApiUsageTotals {
  profileId: string;
  model: string;
}

export interface ApiUsageStats extends ApiUsageTotals {
  models: ApiModelUsage[];
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error' | 'unsupported';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  downloadedBytes: number;
  totalBytes: number;
  error: string | null;
  canInstall: boolean;
}

export interface AgentSwitcherApi {
  getState(): Promise<AppState>;
  getUsageStats(): Promise<ApiUsageStats>;
  saveSettings(input: SaveSettingsInput): Promise<AppState>;
  saveProfile(input: SaveProfileInput): Promise<AppState>;
  deleteProfile(id: string): Promise<AppState>;
  openSettings(profileId?: string): Promise<void>;
  closeSettings(): Promise<void>;
  switchProfile(profile: ProfileId): Promise<SwitchResult>;
  restartCodex(): Promise<AppState>;
  startSecondaryInstance(profile: ProfileId): Promise<AppState>;
  stopSecondaryInstance(): Promise<AppState>;
  testConnection(input?: ConnectionInput): Promise<ConnectionResult>;
  codeBuddyStatus(baseUrl: string): Promise<CodeBuddyAuthStatus>;
  codeBuddyLogin(baseUrl: string): Promise<{ state: string }>;
  codeBuddyLoginPoll(state: string): Promise<CodeBuddyLoginPoll>;
  codeBuddyLogout(baseUrl: string): Promise<void>;
  chooseCodexApp(): Promise<string | null>;
  chooseCodexHome(): Promise<string | null>;
  openConfigFolder(): Promise<void>;
  hideWindow(): Promise<void>;
  quit(confirmed?: boolean): Promise<void>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdates(): Promise<UpdateState>;
  downloadUpdate(): Promise<UpdateState>;
  installUpdate(): Promise<UpdateState>;
  openUpdateRelease(): Promise<void>;
  onUpdateStateChanged(callback: (state: UpdateState) => void): () => void;
  onStateChanged(callback: (state: AppState) => void): () => void;
  onNavigate(callback: (view: View) => void): () => void;
  onEditProfile(callback: (id: string | null) => void): () => void;
}

declare global {
  interface Window { agentSwitcher?: AgentSwitcherApi }
}

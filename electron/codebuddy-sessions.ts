import type { CodeBuddySessionData } from '../shared/types';
import type { CodeBuddySessionStore } from './bridge/codebuddy-auth';
import { AppError } from './errors';
import { atomicWrite, readOptional } from './files';
import type { SecretCodec } from './store';

/**
 * Sign-in sessions live in their own encrypted file, not in the main settings
 * secrets. Token refreshes happen in the background (during a switch, while a
 * request streams) and must never race the settings journal or be rejected by
 * its lock: a refresh token the server already rotated cannot be replayed.
 */
export class CodeBuddySessionFile implements CodeBuddySessionStore {
  private sessions: Record<string, CodeBuddySessionData> = {};
  private queue: Promise<void> = Promise.resolve();
  private locked = false;

  constructor(private readonly path: string, private readonly codec: SecretCodec) {}

  async load(): Promise<void> {
    const text = await readOptional(this.path);
    if (!text) return;
    try {
      if (!this.codec.isEncryptionAvailable()) throw new Error('unavailable');
      const parsed: unknown = JSON.parse(this.codec.decryptString(Buffer.from(text.trim(), 'base64')));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      this.sessions = parsed as Record<string, CodeBuddySessionData>;
    } catch {
      // Keep the file; a locked keychain must not erase a valid sign-in.
      this.locked = true;
    }
  }

  read(root: string): CodeBuddySessionData | undefined {
    return Object.hasOwn(this.sessions, root) ? structuredClone(this.sessions[root]) : undefined;
  }

  write(root: string, session: CodeBuddySessionData | null): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.locked || !this.codec.isEncryptionAvailable()) throw new AppError('ENCRYPTION_UNAVAILABLE');
      const next = { ...this.sessions };
      if (session) next[root] = structuredClone(session);
      else delete next[root];
      await atomicWrite(this.path, this.codec.encryptString(JSON.stringify(next)).toString('base64') + '\n');
      this.sessions = next;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** Process-local store for tests and environments without a session file. */
export class MemoryCodeBuddySessions implements CodeBuddySessionStore {
  private readonly sessions = new Map<string, CodeBuddySessionData>();
  read(root: string): CodeBuddySessionData | undefined {
    const value = this.sessions.get(root);
    return value ? structuredClone(value) : undefined;
  }
  async write(root: string, session: CodeBuddySessionData | null): Promise<void> {
    if (session) this.sessions.set(root, structuredClone(session));
    else this.sessions.delete(root);
  }
}

// Manual live check against a real CodeBuddy gateway. Not part of `pnpm test`
// (vitest only includes *.test.ts). Run with:
//   CODEBUDDY_LIVE_SESSION=<path to a session JSON> npx vitest run tests/live-codebuddy.manual.ts --config vitest.live.config.ts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LocalBridge } from '../electron/bridge';
import { CodeBuddyAuth } from '../electron/bridge/codebuddy-auth';
import { probeCodeBuddy } from '../electron/bridge/codebuddy-probe';
import { MemoryCodeBuddySessions } from '../electron/codebuddy-sessions';

const path = process.env.CODEBUDDY_LIVE_SESSION;
const baseUrl = process.env.CODEBUDDY_LIVE_BASE_URL;

describe.skipIf(!path || !baseUrl)('live CodeBuddy gateway', () => {
  it('lists models, verifies Claude and GPT, and streams a chat through the local bridge', async () => {
    const raw = JSON.parse(readFileSync(path!, 'utf8'));
    const sessions = new MemoryCodeBuddySessions();
    const root = baseUrl!.replace(/\/+$/, '').replace(/\/v\d+$/i, '');
    await sessions.write(root, {
      accessToken: raw.auth.accessToken, refreshToken: raw.auth.refreshToken,
      accessExpiresAt: raw.auth.expiresAt, refreshExpiresAt: raw.auth.refreshExpiresAt,
      domain: raw.auth.domain, account: { uid: raw.account.uid, enterpriseId: raw.account.enterpriseId, departmentFullName: raw.account.departmentFullName },
    });
    const auth = new CodeBuddyAuth(sessions);

    const catalog = await auth.catalog(baseUrl!);
    const ids = catalog.map((entry) => entry.id);
    console.log(`catalog: ${ids.length} models; claude=${ids.filter((id) => id.startsWith('claude-')).length}`);
    console.log('windows:', catalog.filter((entry) => /claude-sonnet-5.5|gpt-6.2-sol|hy4std/.test(entry.id)).map((entry) => `${entry.id}=${entry.contextWindow}`).join(' '));
    expect(ids).toContain('claude-sonnet-5.5');
    expect(ids).not.toContain('completion-gf');

    const token = await auth.accessToken(baseUrl!);
    for (const model of ['claude-sonnet-5.5', 'gpt-6.2-sol']) {
      await probeCodeBuddy(baseUrl!, token, model);
      console.log(`probe ${model}: ok`);
    }

    const bridge = new LocalBridge();
    const credentials = auth.credentialsFor({ protocol: 'codebuddy', baseUrl: baseUrl! })!;
    const { port } = await bridge.start({
      token: 'live-local-token-at-least-16', baseUrl: baseUrl!, protocol: 'codebuddy',
      model: 'claude-sonnet-5.5', models: ['claude-sonnet-5.5'], credentials,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: { Authorization: 'Bearer live-local-token-at-least-16', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-5.5', input: 'Reply with exactly: bridge-ok', stream: true }),
      });
      const text = await response.text();
      console.log(`bridge status=${response.status} completed=${text.includes('response.completed')} said=${/bridge-ok/.test(text)}`);
      expect(response.status).toBe(200);
      expect(text).toContain('response.completed');

      // Codex always sends instructions and tools; the model must be able to call one.
      const toolResponse = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: { Authorization: 'Bearer live-local-token-at-least-16', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5.5', stream: true,
          instructions: 'You are a coding agent. Use tools when asked.',
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Call the list_files tool for the path "src". Do not answer in text.' }] }],
          tools: [{ type: 'function', name: 'list_files', description: 'List files in a directory.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
        }),
      });
      const toolText = await toolResponse.text();
      const called = /"type":"function_call"/.test(toolText) && /list_files/.test(toolText);
      console.log(`tool call status=${toolResponse.status} completed=${toolText.includes('response.completed')} function_call=${called}`);
      expect(toolResponse.status).toBe(200);
      expect(called).toBe(true);

      // Every Codex reasoning level must be accepted (ultra is sent as the gateway's max).
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'ultra']) {
        const effortResponse = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { Authorization: 'Bearer live-local-token-at-least-16', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-5.5', input: 'Reply with: ok', stream: true, reasoning: { effort } }),
        });
        const body = await effortResponse.text();
        console.log(`effort ${effort}: status=${effortResponse.status} completed=${body.includes('response.completed')}`);
        expect(effortResponse.status).toBe(200);
      }
    } finally {
      await bridge.stop();
    }
  }, 120_000);
});

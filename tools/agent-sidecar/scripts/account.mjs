// One short-lived Pi login. Pi owns state, PKCE, callback and token refresh.
// stdout carries only the public authorization URL, never a credential.
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

setGlobalDispatcher(new EnvHttpProxyAgent());
const timeout = setTimeout(() => process.exit(1), 180_000);
try {
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  await runtime.login('openai-codex', 'oauth', {
    signal: AbortSignal.timeout(175_000),
    async prompt(prompt) {
      if (prompt.type === 'select') return 'browser';
      // Wait for the SDK's local callback. Never ask Studio to collect codes.
      return new Promise(() => {});
    },
    notify(event) {
      if (event.type === 'auth_url' && new URL(event.url).origin === 'https://auth.openai.com') {
        process.stdout.write(event.url + '\n');
      }
    },
  });
  await runtime.settleCredentialWrites();
} catch {
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
}

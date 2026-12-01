import type { Computer } from '../../ports/computer.ts';

export type BrowserBackendChoice =
  | { backend: 'nod'; fallbackReason?: string }
  | { backend: 'kasmvnc'; cdpUrl: string; viewerUrl: string };

const defaultCdpUrl = 'http://127.0.0.1:9222';
const defaultViewerUrl = 'http://localhost:6901';

function loopbackUrl(name: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`${name} must use http or https.`);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new Error(`${name} must point at this computer (127.0.0.1 or localhost).`);
  if (url.username || url.password) throw new Error(`${name} must not contain credentials.`);
  return url;
}

export function resolveBrowserBackend(
  env: Record<string, string | undefined>,
): BrowserBackendChoice {
  const requested = env.NOD_BROWSER_BACKEND?.trim().toLowerCase();
  if (!requested || requested === 'nod') return { backend: 'nod' };
  if (requested !== 'kasmvnc')
    return {
      backend: 'nod',
      fallbackReason: `NOD_BROWSER_BACKEND "${requested.slice(0, 40)}" is not one of nod or kasmvnc.`,
    };
  try {
    const cdp = loopbackUrl('KASMVNC_CDP_URL', env.KASMVNC_CDP_URL?.trim() || defaultCdpUrl);
    const viewer = loopbackUrl(
      'KASMVNC_VIEW_URL',
      env.KASMVNC_VIEW_URL?.trim() || defaultViewerUrl,
    );
    return { backend: 'kasmvnc', cdpUrl: cdp.origin, viewerUrl: viewer.origin };
  } catch (error) {
    return {
      backend: 'nod',
      fallbackReason: error instanceof Error ? error.message : 'The KasmVNC settings are invalid.',
    };
  }
}

export async function probeKasmvncBrowser(
  cdpUrl: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const request = options.fetch ?? fetch;
  try {
    const response = await request(`${cdpUrl}/json/version`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 2000),
    });
    if (!response.ok)
      return { ok: false, reason: `The KasmVNC browser answered with status ${response.status}.` };
    const body = (await response.json()) as { webSocketDebuggerUrl?: unknown };
    return typeof body.webSocketDebuggerUrl === 'string'
      ? { ok: true }
      : { ok: false, reason: 'The KasmVNC browser did not offer a debugging connection.' };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    return {
      ok: false,
      reason: `The KasmVNC browser is not running or not reachable at ${cdpUrl} (${detail}).`,
    };
  }
}

export function createSelectableBrowserComputer(options: {
  nod: Computer;
  kasmvnc: Computer;
  probe: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  onFallback?: (reason: string) => void;
}): Computer {
  const { nod, kasmvnc } = options;
  const chosen = new Map<string, Promise<Computer>>();
  const resolved = new Map<string, Computer>();
  const choose = (threadId: string) => {
    let pick = chosen.get(threadId);
    if (!pick) {
      pick = options
        .probe()
        .then((result) => {
          if (!result.ok) options.onFallback?.(result.reason);
          return result.ok ? kasmvnc : nod;
        })
        .catch((error: unknown) => {
          options.onFallback?.(
            error instanceof Error ? error.message : 'The KasmVNC check failed.',
          );
          return nod;
        });
      pick = pick.then((computer) => {
        if (chosen.has(threadId)) resolved.set(threadId, computer);
        return computer;
      });
      chosen.set(threadId, pick);
    }
    return pick;
  };
  const current = async (threadId: string) => (await chosen.get(threadId)) ?? nod;
  const release = async (
    threadId: string,
    action: 'close' | 'clear' | 'discard',
  ): Promise<void> => {
    const computer = await current(threadId);
    chosen.delete(threadId);
    resolved.delete(threadId);
    await computer[action](threadId);
  };
  const signIn =
    nod.signInMethods &&
    kasmvnc.signInMethods &&
    nod.selectSignInMethod &&
    kasmvnc.selectSignInMethod
      ? {
          signInMethods: async (...args: Parameters<NonNullable<Computer['signInMethods']>>) =>
            (await current(args[0])).signInMethods!(...args),
          selectSignInMethod: async (
            ...args: Parameters<NonNullable<Computer['selectSignInMethod']>>
          ) => (await current(args[0])).selectSignInMethod!(...args),
        }
      : {};
  return {
    bindProfile: async (threadId, profileId) => {
      await nod.bindProfile(threadId, profileId);
      await kasmvnc.bindProfile(threadId, profileId);
    },
    deleteProfile: async (profileId) => {
      await nod.deleteProfile(profileId);
      await kasmvnc.deleteProfile(profileId);
    },
    act: async (threadId, input, signal) => (await choose(threadId)).act(threadId, input, signal),
    download: async (threadId, input, signal) =>
      (await current(threadId)).download(threadId, input, signal),
    upload: async (threadId, input, signal) =>
      (await current(threadId)).upload(threadId, input, signal),
    screenshot: async (threadId, signal) => (await current(threadId)).screenshot(threadId, signal),
    control: async (threadId, input, signal) =>
      (await current(threadId)).control(threadId, input, signal),
    view: async function* (threadId, signal) {
      yield* (await current(threadId)).view(threadId, signal);
    },
    screenStatus: (threadId) => (resolved.get(threadId) ?? nod).screenStatus(threadId),
    injectCredentials: async (input, signal) =>
      (await current(input.threadId)).injectCredentials(input, signal),
    fillCard: async (input, signal) => (await current(input.threadId)).fillCard(input, signal),
    cardDestinations: async (threadId, fields) =>
      (await current(threadId)).cardDestinations(threadId, fields),
    checkoutImage: async (threadId) => (await current(threadId)).checkoutImage(threadId),
    currentPage: async (threadId, step) => (await current(threadId)).currentPage(threadId, step),
    ...signIn,
    hold: async (threadId, held) => (await current(threadId)).hold(threadId, held),
    close: (threadId) => release(threadId, 'close'),
    clear: (threadId) => release(threadId, 'clear'),
    discard: (threadId) => release(threadId, 'discard'),
    dispose: async () => {
      await Promise.allSettled([nod.dispose(), kasmvnc.dispose()]);
    },
  };
}

import { applicationBase } from "./application-base";

const authorizeEndpoint = "https://www.fflogs.com/oauth/authorize";
const tokenEndpoint = "https://www.fflogs.com/oauth/token";
const tokenPattern = /^[A-Za-z0-9._~+/\-]+=*$/;
const channelPrefix = "ffxiv-gearing-calc:fflogs-callback:";

export interface FflogsAuthorization {
  accessToken: string;
  expiresAt: number;
}

export function fflogsCallbackUrl(): string {
  return new URL(`${applicationBase()}fflogs-callback.html`, window.location.origin).href;
}

function storageKey() {
  return `ffxiv-gearing-calc:fflogs-auth:v1:${applicationBase()}`;
}

function validAuthorization(value: unknown): value is FflogsAuthorization {
  if (!value || typeof value !== "object") return false;
  const { accessToken, expiresAt } = value as Partial<FflogsAuthorization>;
  return typeof accessToken === "string" && tokenPattern.test(accessToken) &&
    typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > Date.now();
}

export function readFflogsAuthorization(): FflogsAuthorization | undefined {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey()) ?? "null");
    return validAuthorization(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function storeFflogsAuthorization(value: FflogsAuthorization) {
  try {
    const { accessToken, expiresAt } = value;
    window.localStorage.setItem(storageKey(), JSON.stringify({ accessToken, expiresAt }));
  } catch {
    throw new Error("浏览器无法保存 FFLogs 授权。请允许此站点使用本地存储后重试。");
  }
}

export function clearFflogsAuthorization() {
  try {
    window.localStorage.removeItem(storageKey());
  } catch {
    throw new Error("浏览器无法清除 FFLogs 授权。请在站点设置中清除此站点的数据。");
  }
}

function randomHex(bytes: number) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (part) =>
    part.toString(16).padStart(2, "0")).join("");
}

function waitForCode(popup: Window, authorizationUrl: URL, state: string, signal: AbortSignal) {
  // A same-origin channel also works when cross-origin navigation severs window.opener.
  const channel = new BroadcastChannel(channelPrefix + state);
  return new Promise<string>((resolve, reject) => {
    const timer = window.setTimeout(() => fail(new Error("FFLogs 授权超时，请重新授权。")), 180_000);

    function cleanup() {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      channel.onmessage = null;
      channel.close();
    }

    function fail(error: unknown) {
      cleanup();
      reject(error);
    }

    function abort() {
      fail(signal.reason);
    }

    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin || !event.data || typeof event.data !== "object") return;
      const { type, state: receivedState, code, denied } = event.data as Record<string, unknown>;
      if (type !== "fflogs-callback" || receivedState !== state) return;
      if (typeof code === "string" && code.length > 0 && code.length <= 8192 && denied !== true) {
        channel.postMessage({ type: "fflogs-callback-received" });
        cleanup();
        resolve(code);
      } else if (denied === true) {
        channel.postMessage({ type: "fflogs-callback-received" });
        fail(new Error("FFLogs 未授予访问权限。"));
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      popup.location.replace(authorizationUrl.href);
    } catch {
      fail(new Error("无法打开 FFLogs 授权窗口。"));
    }
  });
}

/** Call directly from the user's button event so browsers allow the popup. */
export async function authorizeFflogs(clientIdInput: string, signal: AbortSignal): Promise<FflogsAuthorization> {
  const clientId = clientIdInput.trim();
  if (!/^[A-Za-z0-9._-]{1,256}$/.test(clientId)) throw new Error("请输入有效的 FFLogs 公开客户端 ID。");
  if (!globalThis.crypto?.subtle || typeof BroadcastChannel === "undefined") {
    throw new Error("请在支持安全授权的浏览器中，通过 HTTPS 打开配装器。");
  }
  signal.throwIfAborted();
  const popup = window.open("about:blank", "_blank", "popup,width=540,height=690");
  if (!popup) throw new Error("浏览器拦截了授权窗口。请允许弹出窗口后重试。");

  try {
    popup.opener = null;
    const verifier = randomHex(48);
    const state = randomHex(32);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    signal.throwIfAborted();
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const redirectUri = fflogsCallbackUrl();
    const url = new URL(authorizeEndpoint);
    url.search = new URLSearchParams({
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
      response_type: "code",
      state,
    }).toString();
    const code = await waitForCode(popup, url, state, signal);
    signal.throwIfAborted();

    let payload: { access_token?: unknown; expires_in?: unknown; token_type?: unknown } | undefined;
    try {
      const response = await fetch(tokenEndpoint, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code_verifier: verifier,
          redirect_uri: redirectUri,
          code,
        }),
      });
      if (response.ok) payload = await response.json();
    } catch {
      signal.throwIfAborted();
      throw new Error("无法连接 FFLogs 令牌端点。请重新授权。");
    }
    signal.throwIfAborted();
    const expiresIn = payload?.expires_in;
    const authorization = {
      accessToken: payload?.access_token,
      expiresAt: typeof expiresIn === "number" && Number.isSafeInteger(expiresIn)
        ? Date.now() + expiresIn * 1000 : 0,
    };
    if (!validAuthorization(authorization) ||
        (typeof payload?.token_type !== "string" || payload.token_type.toLowerCase() !== "bearer")) {
      throw new Error("FFLogs 未返回有效的访问令牌。请核对客户端 ID 和回跳地址后重试。");
    }
    return authorization;
  } finally {
    popup.close();
  }
}

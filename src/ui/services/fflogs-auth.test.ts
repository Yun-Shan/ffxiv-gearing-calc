// @vitest-environment jsdom
import { createHash, webcrypto } from "node:crypto";
import { TextEncoder } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeFflogs,
  clearFflogsAuthorization,
  fflogsCallbackUrl,
  readFflogsAuthorization,
  storeFflogsAuthorization,
} from "./fflogs-auth";

class TestChannel {
  static instances: TestChannel[] = [];
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly close = vi.fn();
  readonly postMessage = vi.fn();

  constructor(readonly name: string) {
    TestChannel.instances.push(this);
  }

  send(data: unknown, origin = window.location.origin) {
    this.onmessage?.(new MessageEvent("message", { data, origin }));
  }
}

let popup: { opener: unknown; close: ReturnType<typeof vi.fn>; location: { replace: ReturnType<typeof vi.fn> } };
let fetchStub: ReturnType<typeof vi.fn>;
beforeEach(() => {
  TestChannel.instances = [];
  popup = { opener: window, close: vi.fn(), location: { replace: vi.fn() } };
  vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("TextEncoder", TextEncoder);
  vi.stubGlobal("BroadcastChannel", TestChannel);
  fetchStub = vi.fn();
  vi.stubGlobal("fetch", fetchStub);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.head.querySelector("base")?.remove();
});

async function started() {
  await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalledOnce());
  const authorizationUrl = new URL(popup.location.replace.mock.calls[0]![0]);
  const state = authorizationUrl.searchParams.get("state");
  expect(state).toMatch(/^[a-f0-9]{64}$/);
  const callback = TestChannel.instances[0]!;
  expect(callback.name.endsWith(state!)).toBe(true);
  return { authorizationUrl, state, callback };
}

describe("FFLogs browser authorization", () => {
  it("exchanges one matching same-origin callback using PKCE S256 and persists only the access token and expiry", async () => {
    const base = document.createElement("base");
    base.setAttribute("href", "/tools/");
    document.head.append(base);
    const callbackUrl = `${window.location.origin}/tools/fflogs-callback.html`;
    expect(fflogsCallbackUrl()).toBe(callbackUrl);
    fetchStub.mockResolvedValue(new Response(JSON.stringify({
      access_token: "mock.access-token", expires_in: 3600, token_type: "Bearer", refresh_token: "unused-mock-value",
    })));
    const result = authorizeFflogs(" public-client-id ", new AbortController().signal);
    expect(window.open).toHaveBeenCalledOnce();
    const { state, authorizationUrl, callback } = await started();
    expect(popup.opener).toBeNull();
    expect(`${authorizationUrl.origin}${authorizationUrl.pathname}`).toBe("https://www.fflogs.com/oauth/authorize");
    expect(Object.fromEntries(authorizationUrl.searchParams)).toMatchObject({
      client_id: "public-client-id", redirect_uri: callbackUrl, response_type: "code", code_challenge_method: "S256",
    });
    const complete = { type: "fflogs-callback", state, code: "mock-code" };
    callback.send({ ...complete, state: "another-state" });
    callback.send(complete, "https://www.fflogs.com");
    expect(fetchStub).not.toHaveBeenCalled();
    callback.send(complete);
    callback.send(complete);
    const token = await result;
    expect(fetchStub).toHaveBeenCalledOnce();
    const [endpoint, options] = fetchStub.mock.calls[0]!;
    const body = Object.fromEntries(options.body);
    expect(endpoint).toBe("https://www.fflogs.com/oauth/token");
    expect(options).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
    expect(body).toStrictEqual({
      grant_type: "authorization_code", code: "mock-code", code_verifier: expect.stringMatching(/^[a-f0-9]{96}$/),
      client_id: "public-client-id", redirect_uri: callbackUrl,
    });
    expect(authorizationUrl.searchParams.get("code_challenge"))
      .toBe(createHash("sha256").update(body.code_verifier as string).digest("base64url"));
    expect(callback.close).toHaveBeenCalledOnce();
    expect(popup.close).toHaveBeenCalledOnce();
    expect(readFflogsAuthorization()).toBeUndefined();
    storeFflogsAuthorization(token);
    expect(readFflogsAuthorization()).toEqual(token);
    expect(window.localStorage.length).toBe(1);
    expect(JSON.parse(window.localStorage.getItem(window.localStorage.key(0)!)!)).toStrictEqual({
      accessToken: "mock.access-token",
      expiresAt: token.expiresAt,
    });
    clearFflogsAuthorization();
    expect(window.localStorage.length).toBe(0);
  });

  it("cleans up when a popup is blocked or consent is denied", async () => {
    vi.mocked(window.open).mockReturnValueOnce(null);
    await expect(authorizeFflogs("test-client-id", new AbortController().signal)).rejects.toThrow("拦截");
    const rejection = expect(authorizeFflogs("test-client-id", new AbortController().signal)).rejects.toThrow("未授予");
    const { callback, state } = await started();
    callback.send({ type: "fflogs-callback", state, denied: true });
    await rejection;
    expect(callback.close).toHaveBeenCalledOnce();
    expect(popup.close).toHaveBeenCalledOnce();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("discards a callback received after cancellation", async () => {
    const controller = new AbortController();
    const rejection = expect(authorizeFflogs("test-client-id", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    const { callback, state } = await started();
    controller.abort();
    callback.send({ type: "fflogs-callback", state, code: "late-mock-code" });
    await rejection;
    expect(callback.close).toHaveBeenCalledOnce();
    expect(popup.close).toHaveBeenCalledOnce();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("ignores expired and malformed saved entries", () => {
    storeFflogsAuthorization({ accessToken: "mock.expired", expiresAt: Date.now() - 100 });
    expect(readFflogsAuthorization()).toBeUndefined();
    const key = window.localStorage.key(0)!;
    for (const value of ["{", "null", '{"accessToken":"header\r\nvalue"}']) {
      window.localStorage.setItem(key, value);
      expect(readFflogsAuthorization()).toBeUndefined();
    }
  });
});

export type FflogsEndpoint = "client" | "user";

const endpointUrls: Record<FflogsEndpoint, string> = {
  client: "https://www.fflogs.com/api/v2/client",
  user: "https://www.fflogs.com/api/v2/user",
};

export interface FflogsClient {
  query<T>(
    query: string,
    variables?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<T>;
}

export class FflogsError extends Error {
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(message: string, status?: number, retryAfterSeconds?: number) {
    super(message);
    this.name = "FflogsError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function createFflogsClient({
  accessToken,
  endpoint = "client",
  fetch: request = globalThis.fetch,
}: {
  accessToken: string;
  endpoint?: FflogsEndpoint;
  fetch?: typeof globalThis.fetch;
}): FflogsClient {
  const token = accessToken.trim().replace(/^Bearer\s+/i, "");
  if (!/^[A-Za-z0-9._~+/\-]+=*$/.test(token))
    throw new FflogsError("请输入有效的 FFLogs 访问令牌。");
  if (!Object.hasOwn(endpointUrls, endpoint))
    throw new FflogsError("FFLogs 接口类型无效。");
  const url = endpointUrls[endpoint];

  return {
    async query<T>(
      query: string,
      variables: Readonly<Record<string, unknown>> = {},
      signal?: AbortSignal,
    ): Promise<T> {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(45_000);
      let response: Response;
      try {
        response = await request(url, {
          method: "POST",
          mode: "cors",
          credentials: "omit",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ query, variables }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch {
        signal?.throwIfAborted();
        if (timeout.aborted) throw new FflogsError("FFLogs 请求超时。");
        throw new FflogsError("无法连接 FFLogs。");
      }
      if (response.status === 401 || response.status === 403)
        throw new FflogsError("FFLogs 拒绝访问。请核对令牌类型、有效期或报告访问权限。", response.status);
      if (response.status === 429) {
        const retry = response.headers.get("Retry-After");
        const seconds = retry !== null && /^\d+$/.test(retry) ? Number(retry) : undefined;
        throw new FflogsError("FFLogs 查询额度已用尽。", 429, seconds);
      }
      if (!response.ok) throw new FflogsError(`FFLogs 请求失败（HTTP ${response.status}）。`, response.status);

      let payload: { data?: T; error?: unknown; errors?: { message?: unknown }[] } | null;
      try {
        payload = await response.json();
      } catch {
        signal?.throwIfAborted();
        if (timeout.aborted) throw new FflogsError("FFLogs 响应超时。");
        throw new FflogsError("FFLogs 返回了无法读取的响应。");
      }
      signal?.throwIfAborted();
      const message = Array.isArray(payload?.errors)
        ? payload.errors.find((entry) => typeof entry?.message === "string")?.message
        : payload?.error;
      if (payload?.errors?.length || payload?.error !== undefined) {
        const detail = typeof message === "string" ? message.replaceAll(token, "[已隐藏]").slice(0, 260) : "";
        throw new FflogsError(detail ? `FFLogs 查询失败。${detail}` : "FFLogs 查询失败。");
      }
      if (!payload?.data) throw new FflogsError("FFLogs 响应缺少查询数据。");
      return payload.data;
    },
  };
}

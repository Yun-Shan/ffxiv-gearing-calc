import { describe, expect, it, vi } from "vitest";
import { createFflogsClient, type FflogsEndpoint } from "./client";

describe("FFLogs GraphQL transport", () => {
  it.each(["client", "user"] as const)("posts queries only to the official %s endpoint", async (endpoint) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { ok: true } }));
    const client = createFflogsClient({ accessToken: " Bearer example-token ", endpoint, fetch: request });
    await expect(client.query("query Info { ok }", { fight: 7 })).resolves.toEqual({ ok: true });
    const [url, options] = request.mock.calls[0]!;
    expect(url).toBe("https://www.fflogs.com/api/v2/" + endpoint);
    expect(options).toMatchObject({
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { Authorization: "Bearer example-token", "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(options?.body))).toEqual({ query: "query Info { ok }", variables: { fight: 7 } });
  });

  it("rejects a non-official destination before the token can be sent", () => {
    const request = vi.fn<typeof fetch>();
    expect(() => createFflogsClient({
      accessToken: "example-token", endpoint: "https://example.test" as FflogsEndpoint, fetch: request,
    })).toThrow(/接口类型/);
    expect(request).not.toHaveBeenCalled();
  });

  it("preserves API status and a numeric retry time without exposing provider bodies", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("example-token", { status: 401 }))
      .mockResolvedValueOnce(new Response("example-token", { status: 429, headers: { "Retry-After": "12" } }));
    const client = createFflogsClient({ accessToken: "example-token", fetch: request });
    await expect(client.query("{ example }")).rejects.toMatchObject({ status: 401, message: expect.not.stringContaining("example-token") });
    await expect(client.query("{ example }")).rejects.toMatchObject({ status: 429, retryAfterSeconds: 12 });
  });

  it("rejects GraphQL partial data and removes bearer values from errors", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      data: { partial: true }, errors: [{ message: "an error involving example-token" }],
    }));
    const client = createFflogsClient({ accessToken: "example-token", fetch: request });
    await expect(client.query("{ example }")).rejects.toThrow("FFLogs 查询失败。an error involving [已隐藏]");
  });

  it("honors cancellation before publishing a provider response", async () => {
    const request = vi.fn<typeof fetch>();
    const controller = new AbortController();
    request.mockImplementation(async () => {
      controller.abort();
      return Response.json({ data: { ok: true } });
    });
    const client = createFflogsClient({ accessToken: "example-token", fetch: request });
    await expect(client.query("{ example }", {}, controller.signal)).rejects.toHaveProperty("name", "AbortError");
    await expect(client.query("{ example }", {}, controller.signal)).rejects.toHaveProperty("name", "AbortError");
    expect(request).toHaveBeenCalledOnce();
  });
});

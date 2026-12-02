import { readFile } from "node:fs/promises";
import { createFflogsClient } from "../../src/fflogs/client.ts";

const repositoryToken = new URL("../../fflogs-access-token.txt", import.meta.url);

/** Connect using an existing token. CLI commands never authorize or refresh it. */
export async function createCliClient(
  endpoint = "user",
  tokenFile = process.env.FFLOGS_TOKEN_FILE ?? repositoryToken,
) {
  if (endpoint !== "user" && endpoint !== "client")
    throw new Error("FFLogs 接口必须为 user 或 client。");
  let token;
  try {
    token = (await readFile(tokenFile, "utf8")).trim();
  } catch {
    throw new Error("无法读取 FFLogs 访问令牌文件。");
  }
  if (token.startsWith("{")) {
    try {
      token = JSON.parse(token).access_token;
    } catch {
      throw new Error("FFLogs 令牌文件的 JSON 无效。");
    }
  }
  if (typeof token !== "string" || !token.trim())
    throw new Error("FFLogs 令牌文件缺少 access_token。");
  return createFflogsClient({ accessToken: token, endpoint });
}

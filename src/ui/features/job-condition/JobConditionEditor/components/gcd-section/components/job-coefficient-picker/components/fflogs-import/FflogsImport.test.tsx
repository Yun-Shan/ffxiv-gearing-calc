// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/fflogs/analyze";
import { storeFflogsAuthorization } from "@/ui/services/fflogs-auth";
import { FflogsImport } from "./FflogsImport";

const mockCode = "TestFFLogsReport";
const report = {
  code: mockCode,
  revision: 2,
  startTime: 1_750_000_000_000,
  fights: [
    { id: 5, name: "绝境战", encounterID: 1085, startTime: 0, endTime: 150_000,
      friendlyPlayers: [1, 2, 3], enemyNPCs: [{ id: 4 }] },
    { id: 7, name: "另一场战斗", encounterID: 1074, startTime: 200_000, endTime: 220_000,
      friendlyPlayers: [2], enemyNPCs: [{ id: 4 }] },
  ],
  masterData: {
    actors: [
      { id: 1, gameID: 101, name: "所选骑士", type: "Player", subType: "Paladin", server: "示例" },
      { id: 2, gameID: 102, name: "另一职业", type: "Player", subType: "Warrior" },
      { id: 3, gameID: 103, name: "另一骑士", type: "Player", subType: "Paladin" },
      { id: 4, gameID: 104, name: "目标", type: "NPC" },
    ],
  },
};
const ownPanel = {
  type: "combatantinfo", sourceID: 1, level: 100, timestamp: 0,
  criticalHit: 3038, directHit: 2100, determination: 2301, skillSpeed: 420,
};
const swings = Array.from({ length: 31 }, (_, i) => [
  { type: "cast", timestamp: 500 + i * 2480, sourceID: 1, targetID: 4, abilityGameID: 9 },
  { type: "damage", timestamp: 600 + i * 2480, sourceID: 1, targetID: 4,
    abilityGameID: 9, amount: 1206, hitType: 1 },
]).flat();

function respond(payload: unknown) {
  return new Response(JSON.stringify({ data: { reportData: { report: payload } } }));
}

function mockReportWorkflow({ withSpeed = true, withPanel = true } = {}) {
  fetchStub.mockImplementation(async (_url, options) => {
    const { query } = JSON.parse(options.body);
    if (query.includes("query FflogsReport")) return respond(report);
    if (query.includes("query FflogsFightEvents")) return respond({
      revision: report.revision,
      events: { data: withPanel ? [{ ...ownPanel, skillSpeed: withSpeed ? ownPanel.skillSpeed : undefined }, ...swings] : swings,
        nextPageTimestamp: null },
    });
    throw new Error("未模拟的 FFLogs 读取请求");
  });
}

let host: HTMLDivElement;
let root: Root;
let fetchStub: ReturnType<typeof vi.fn>;
const mockApply = vi.fn();
const parentSubmit = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  fetchStub = vi.fn();
  vi.stubGlobal("fetch", fetchStub);
  storeFflogsAuthorization({ accessToken: "mock.local-token", expiresAt: Date.now() + 300_000 });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mockApply.mockClear();
  parentSubmit.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function render(availableGcds: number[]) {
  act(() => root.render(
    <form onSubmit={(event) => { event.preventDefault(); parentSubmit(); }}>
      <FflogsImport jobId="PLD" level={100} availableGcds={availableGcds} onApply={mockApply} />
    </form>,
  ));
}

async function click(label: string) {
  await act(async () => button(label).click());
}

function button(label: string) {
  const found = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  expect(found, label).toBeDefined();
  return found!;
}

function input(label: string) {
  const found = [...host.querySelectorAll("label")].find((item) => item.textContent?.trim() === label);
  expect(found, label).toBeDefined();
  return document.getElementById(found!.htmlFor) as HTMLInputElement;
}

function fill(label: string, value: string) {
  const element = input(label);
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    element.focus();
    setValue.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("FFLogs import form", () => {
  it("filters a deep link to the current job, analyzes via the user endpoint and adds a numeric pair to the draft", async () => {
    mockReportWorkflow();
    render([2.5, 2.48]);
    await click("从 FFLogs 导入");
    fill("FFLogs 报告", `https://www.fflogs.com/reports/${mockCode}#fight=5&source=1`);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => { input("FFLogs 报告").dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(true);
    expect(parentSubmit).not.toHaveBeenCalled();
    expect(host.textContent).toContain("#5 绝境战");
    expect(host.textContent).toContain("所选骑士");
    expect(host.textContent).not.toContain("另一职业");
    await click("分析职业系数");
    expect(host.textContent).toContain("实战 GCD 2.50 秒（角色面板）");
    expect(host.textContent).toContain("100 级 · 日志同步等级");
    expect(host.textContent).toContain("暴击 3038（角色面板）");
    await click("加入系数组");
    expect(mockApply).toHaveBeenCalledExactlyOnceWith({ critical: 1, directHit: 1, gcdChoices: [2.5] });
    expect(fetchStub).toHaveBeenCalledTimes(2);
    for (const [endpoint, options] of fetchStub.mock.calls) {
      expect(endpoint).toBe("https://www.fflogs.com/api/v2/user");
      expect(options.headers.Authorization).toBe("Bearer mock.local-token");
    }
    await click("从 FFLogs 导入");
    await click("清除授权");
    expect(window.localStorage.length).toBe(0);
    const panel = document.getElementById(button("从 FFLogs 导入").getAttribute("aria-controls")!)!;
    expect(panel.textContent).toBe("授权 FFLogs");
    expect(panel.querySelector("input")).toBeNull();
    expect(button("授权 FFLogs").disabled).toBe(false);
  });

  it("makes an estimate visible and requires an explicit choice when no feasible GCD matches it", async () => {
    mockReportWorkflow({ withSpeed: false });
    render([2.5]);
    await click("从 FFLogs 导入");
    fill("FFLogs 报告", `https://www.fflogs.com/reports/${mockCode}#fight=5&source=1`);
    await click("读取报告");
    await click("分析职业系数");
    expect(host.textContent).toContain("实战 GCD 2.48 秒（日志估算 · 30 个施法间隔）");
    expect(button("加入系数组").disabled).toBe(true);
    await act(async () => input("应用到实战 GCD").click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((item) => item.textContent?.trim() === "2.50 秒");
    expect(option).toBeDefined();
    await act(async () => option!.click());
    await click("加入系数组");
    expect(mockApply).toHaveBeenCalledExactlyOnceWith({ critical: 1, directHit: 1, gcdChoices: [2.5] });
  });

  it("uses known duty sync and lets the user supply missing attributes without reloading the timeline", async () => {
    mockReportWorkflow({ withPanel: false });
    render([2.48]);
    await click("从 FFLogs 导入");
    fill("FFLogs 报告", `https://www.fflogs.com/reports/${mockCode}#fight=5&source=1`);
    await click("读取报告");
    await click("分析职业系数");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("请提供角色同步后的");
    await click("手动填写参考面板");
    fill("暴击", "3038");
    fill("直击", "2100");
    fill("信念", "2301");
    await click("分析职业系数");
    expect(host.textContent).toContain("100 级 · 副本同步等级");
    expect(host.textContent).toContain("信念 2301（手动输入）");
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(parentSubmit).not.toHaveBeenCalled();
  });

  it("aborts an in-flight report when closed and ignores its late response", async () => {
    let resolveReport!: (value: Response) => void;
    fetchStub.mockReturnValue(new Promise<Response>((resolve) => { resolveReport = resolve; }));
    render([2.5]);
    await click("从 FFLogs 导入");
    fill("FFLogs 报告", mockCode);
    await click("读取报告");
    const signal = fetchStub.mock.calls[0]![1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    await click("从 FFLogs 导入");
    expect(signal.aborted).toBe(true);
    await act(async () => resolveReport(respond(report)));
    await click("从 FFLogs 导入");
    expect(host.textContent).not.toContain("#5 绝境战");
    expect(input("FFLogs 报告").value).toBe("");
  });
});

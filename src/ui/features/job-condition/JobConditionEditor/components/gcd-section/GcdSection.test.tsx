// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobId } from "@/domain/types";
import { JobConditionScopeProvider } from "../../../scope";
import { jobConditionDraftFromConfig } from "../../../draft";
import { makeConfig } from "@/ui/services/app-config";
import type { GcdAnalysisState, GcdDraft, JobCoefficientGroup, JobConditionDraft, JobValidation } from "../../../types";
import { GcdSection } from "./GcdSection";

let host: HTMLDivElement;
let root: Root;
function Harness({
  analysis,
  initialTiers = [],
  initialGcd,
  initialGroups,
  initialRange,
  validation,
  readOnly = false,
  jobId = "SAM",
}: {
  analysis: GcdAnalysisState;
  initialTiers?: number[];
  initialGcd?: GcdDraft;
  initialGroups?: JobCoefficientGroup[];
  initialRange?: JobConditionDraft["range"];
  validation?: JobValidation;
  readOnly?: boolean;
  jobId?: JobId;
}) {
  const [draft, setDraft] = useState<JobConditionDraft>({
    range: initialRange ?? {
      minItemLevel: 780,
      maxItemLevel: 795,
      sync: undefined,
      clanIndex: 0,
    },
    gcd: initialGcd ?? { mode: "tiers", tiers: initialTiers },
    jobCoefficientGroups: initialGroups,
    food: { mode: "auto" },
    tank: { strategy: "any" },
  });
  return (
    <JobConditionScopeProvider
      jobId={jobId}
      draft={draft}
      onChange={setDraft}
      runtime={{ gcdAnalysis: analysis }}
      validation={validation}
      readOnly={readOnly}
    >
      <GcdSection />
      <output data-coefficient-groups={JSON.stringify(draft.jobCoefficientGroups)}>
        {JSON.stringify(draft.gcd)}
      </output>
    </JobConditionScopeProvider>
  );
}
const selected = () =>
  JSON.parse(host.querySelector("output")!.textContent!).tiers;
const gcdValue = () => JSON.parse(host.querySelector("output")!.textContent!);
function trigger(labelText: string): HTMLButtonElement {
  const label = [...document.querySelectorAll("label")].find(
    (element) => element.textContent === labelText,
  )!;
  return document.getElementById(label.htmlFor) as HTMLButtonElement;
}
async function click(element: HTMLElement) {
  await act(async () => element.click());
}
function optionsFor(label: string): HTMLElement[] {
  const listId = trigger(label).getAttribute("aria-controls");
  return [...document.getElementById(listId!)!.querySelectorAll<HTMLElement>('[role="option"]')];
}
function optionLabels(label: string): string[] {
  return optionsFor(label).map((item) => item.textContent!.replace("✓", "").trim());
}
async function choose(text: string) {
  const active = document.querySelector('[role="combobox"][aria-expanded="true"]');
  const list = document.getElementById(active!.getAttribute("aria-controls")!);
  const option = [...list!.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((element) => element.textContent?.replace("✓", "").trim() === text)!;
  await click(option);
}
function dialogButton(text: string): HTMLButtonElement {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent?.trim() === text)!;
}
function groups(): JobCoefficientGroup[] | undefined {
  const saved = host.querySelector("output")!.dataset.coefficientGroups;
  return saved ? JSON.parse(saved) : undefined;
}
const readyAnalysis: GcdAnalysisState = {
  status: "ready", key: "test", feasibleTiers: [2.5, 2.48, 2.46],
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("GCD single and multiple selection", () => {
  it.each([
    { tiers: [], expected: "选择单个档位" },
    { tiers: [2.5], expected: "选择单个档位" },
    { tiers: [2.5, 2.48], expected: "选择多个档位" },
  ])("infers $expected from rebuilt choices $tiers", ({ tiers, expected }) => {
    const initialGcd = jobConditionDraftFromConfig({
      ...makeConfig("SAM"), gcdChoices: tiers,
    }).gcd;
    act(() => root.render(<Harness analysis={readyAnalysis} initialGcd={initialGcd} />));
    expect(trigger("GCD 条件").textContent).toContain(expected);
    expect(selected()).toEqual(tiers);
  });

  it("replaces the chosen tier in single mode", async () => {
    act(() => root.render(<Harness analysis={readyAnalysis} />));
    await click(trigger("可行 GCD 档位"));
    await choose("2.50 秒");
    expect(selected()).toEqual([2.5]);
    await click(trigger("可行 GCD 档位"));
    await choose("2.48 秒");
    expect(gcdValue()).toEqual({ mode: "tiers", tiers: [2.48], multiple: false });
  });

  it("clears choices when switching modes and keeps multiple mode with one or no tiers", async () => {
    act(() => root.render(<Harness analysis={readyAnalysis} initialTiers={[2.5]} />));
    await click(trigger("GCD 条件"));
    await choose("选择多个档位");
    expect(gcdValue()).toEqual({ mode: "tiers", tiers: [], multiple: true });
    await click(trigger("可行 GCD 档位"));
    await choose("2.50 秒");
    expect(selected()).toEqual([2.5]);
    expect(trigger("GCD 条件").textContent).toContain("选择多个档位");
    await choose("2.50 秒");
    expect(selected()).toEqual([]);
    expect(trigger("GCD 条件").textContent).toContain("选择多个档位");
    await choose("2.48 秒");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await click(trigger("GCD 条件"));
    await choose("选择单个档位");
    expect(gcdValue()).toEqual({ mode: "tiers", tiers: [], multiple: false });
    expect(host.textContent).toContain("目标模式：待选择");
  });
});

it("keeps a confirmed neutral coefficient group until the user removes it", async () => {
  act(() => root.render(<Harness analysis={{ ...readyAnalysis, feasibleTiers: [2.5] }} initialTiers={[2.5]} />));
  const coefficientTrigger = trigger("职业系数");
  expect(coefficientTrigger.textContent).toContain("默认");
  await click(coefficientTrigger);
  await click(dialogButton("添加系数组"));
  await click(dialogButton("确认"));
  expect(coefficientTrigger.textContent).toContain("1 组");
  expect(JSON.parse(host.querySelector("output")!.dataset.coefficientGroups!)).toEqual([
    { critical: 1, directHit: 1, gcdChoices: [2.5] },
  ]);
  await click(coefficientTrigger);
  await click(document.querySelector<HTMLButtonElement>('[aria-label="删除第 1 组系数"]')!);
  await click(dialogButton("确认"));
  expect(coefficientTrigger.textContent).toContain("默认");
});

describe("coefficient choices", () => {
  it("requires a selected tier to add a group and allows every feasible tier in unrestricted mode", async () => {
    act(() => root.render(<Harness analysis={readyAnalysis} />));
    await click(trigger("职业系数"));
    expect(dialogButton("添加系数组").disabled).toBe(true);
    expect(document.body.textContent).not.toContain("添加预设");
    expect(document.body.textContent).toContain("未选择任何 GCD 档位，请先在 GCD 条件中选择。");
    await click(dialogButton("取消"));

    await click(trigger("GCD 条件"));
    await choose("不限");
    await click(trigger("职业系数"));
    expect(dialogButton("添加系数组").disabled).toBe(false);
    expect(document.body.textContent).not.toContain("未选择任何 GCD 档位");
    await click(dialogButton("添加系数组"));
    await click(trigger("GCD 档位"));
    expect(optionLabels("GCD 档位")).toEqual(["2.50 秒", "2.48 秒", "2.46 秒"]);
    await choose("2.46 秒");
    await click(dialogButton("确认"));
    expect(groups()?.[0].gcdChoices).toEqual([2.46]);
  });

  it("requires a specified speed range before allowing groups", async () => {
    act(() => root.render(<Harness analysis={readyAnalysis} initialGcd={{ mode: "speed" }} />));
    await click(trigger("职业系数"));
    expect(dialogButton("添加系数组").disabled).toBe(true);
  });

  it("uses feasible tiers for a specified speed range and rejects stale analysis", async () => {
    const initialGcd: GcdDraft = { mode: "speed", min: 400 };
    const initialGroups = [{ gcdChoices: [2.5], critical: 1.1, directHit: 1 }];
    const render = (analysis: GcdAnalysisState, validation?: JobValidation) => act(() => root.render(
      <Harness analysis={analysis} initialGcd={initialGcd} initialGroups={initialGroups} validation={validation} />,
    ));
    render(readyAnalysis);
    await click(trigger("职业系数"));
    expect(document.body.textContent).not.toContain("未选择任何 GCD 档位");
    await click(trigger("GCD 档位"));
    expect(optionLabels("GCD 档位")).toEqual(["2.50 秒", "2.48 秒", "2.46 秒"]);
    render({ status: "loading", key: "updated" });
    expect(dialogButton("添加系数组").disabled).toBe(true);
    if (trigger("GCD 档位").getAttribute("aria-expanded") !== "true") await click(trigger("GCD 档位"));
    expect(optionLabels("GCD 档位")).toEqual(["2.50 秒"]);
    const pending = { status: "pending" as const, issues: [] };
    render(readyAnalysis, {
      status: "pending", valid: false, issues: [],
      sections: { range: pending, gcd: pending, jobCoefficientGroups: pending, tank: pending },
    });
    expect(dialogButton("添加系数组").disabled).toBe(true);
    if (trigger("GCD 档位").getAttribute("aria-expanded") !== "true") await click(trigger("GCD 档位"));
    expect(optionLabels("GCD 档位")).toEqual(["2.50 秒"]);
    render(readyAnalysis);
    expect(dialogButton("添加系数组").disabled).toBe(false);
  });

  it("shows only the selected duty's encounter presets", async () => {
    act(() => root.render(<Harness
      analysis={{ status: "ready", key: "sam70", feasibleTiers: [2.2] }}
      initialTiers={[2.2]}
      initialRange={{
        minItemLevel: 340,
        maxItemLevel: 795,
        sync: { kind: "jobLevel", value: 70 },
        syncDuty: "巴哈姆特绝境战",
        clanIndex: 0,
      }}
    />));
    await click(trigger("职业系数"));
    await click(trigger("添加预设"));
    const choices = optionLabels("添加预设");
    expect(choices.some((label) => label.includes("巴哈姆特绝境战"))).toBe(true);
    expect(choices.some((label) => label.includes("究极神兵绝境战"))).toBe(false);
  });

  it("retains an inactive selected tier but prevents restoring it until the main GCD is selected again", async () => {
    act(() => root.render(<Harness
      analysis={readyAnalysis}
      initialGcd={{ mode: "tiers", tiers: [2.5, 2.48], multiple: true }}
      initialGroups={[{ gcdChoices: [2.5, 2.48], critical: 1.1, directHit: 1 }]}
    />));
    await click(trigger("可行 GCD 档位"));
    await choose("2.48 秒");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await click(trigger("职业系数"));
    expect(trigger("GCD 档位").textContent).toContain("2.48 秒");
    expect(document.body.textContent).toContain("本次搜索仅应用与搜索条件相符的档位。");
    await click(trigger("GCD 档位"));
    await choose("2.48 秒");
    if (trigger("GCD 档位").getAttribute("aria-expanded") !== "true") await click(trigger("GCD 档位"));
    expect(optionLabels("GCD 档位")).toEqual(["2.50 秒"]);
    const critical = document.getElementById([...document.querySelectorAll("label")].find((item) => item.textContent === "暴击系数")!.htmlFor) as HTMLInputElement;
    expect(critical.disabled).toBe(false);
    await act(async () => {
      critical.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(critical, "1.25");
      critical.dispatchEvent(new Event("input", { bubbles: true }));
      critical.blur();
    });
    await click(dialogButton("确认"));
    expect(groups()?.[0].gcdChoices).toEqual([2.5]);
    expect(groups()?.[0].critical).toBe(1.25);

    await click(trigger("可行 GCD 档位"));
    await choose("2.48 秒");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await click(trigger("职业系数"));
    await click(trigger("GCD 档位"));
    await choose("2.48 秒");
    await click(dialogButton("确认"));
    expect(groups()?.[0].gcdChoices).toEqual([2.5, 2.48]);
  });

  it("removes a manual group when its last inactive tier is deselected", async () => {
    act(() => root.render(<Harness
      analysis={readyAnalysis}
      initialGcd={{ mode: "tiers", tiers: [], multiple: true }}
      initialGroups={[{ gcdChoices: [2.5], critical: 1.1, directHit: 1 }]}
    />));
    await click(trigger("职业系数"));
    expect(trigger("GCD 档位").textContent).toContain("2.50 秒");
    await click(trigger("GCD 档位"));
    await choose("2.50 秒");
    await click(dialogButton("确认"));
    expect(groups()).toBeUndefined();

    await click(trigger("职业系数"));
    expect(dialogButton("添加系数组").disabled).toBe(true);
    await click(dialogButton("取消"));
    await click(trigger("可行 GCD 档位"));
    await choose("2.50 秒");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await click(trigger("职业系数"));
    expect(dialogButton("添加系数组").disabled).toBe(false);
  });

  it.each([
    { status: "ready" as const, key: "ready", feasibleTiers: [2.5] },
    { status: "loading" as const, key: "loading" },
  ])("keeps an empty group when the last tier is active or analysis is $status", async (analysis) => {
    act(() => root.render(<Harness
      analysis={analysis}
      initialTiers={[2.5]}
      initialGroups={[{ gcdChoices: [2.5], critical: 1.1, directHit: 1 }]}
    />));
    await click(trigger("职业系数"));
    await click(trigger("GCD 档位"));
    await choose("2.50 秒");
    expect(document.querySelector('[aria-label="第 1 组系数"]')).not.toBeNull();
    expect(dialogButton("确认").disabled).toBe(true);
  });

  it.each([
    { initialGcd: { mode: "tiers" as const, tiers: [2.5] }, analysis: { status: "loading" as const, key: "loading" } },
    { initialGcd: { mode: "tiers" as const, tiers: [2.5] }, analysis: { status: "error" as const, key: "error", message: "GCD 暂不可用" } },
    { initialGcd: { mode: "speed" as const }, analysis: { status: "loading" as const, key: "loading" } },
    { initialGcd: { mode: "speed" as const }, analysis: { status: "error" as const, key: "error", message: "GCD 暂不可用" } },
  ])("removes a known inactive tier with $initialGcd.mode during $analysis.status", async ({ initialGcd, analysis }) => {
    act(() => root.render(<Harness
      analysis={analysis}
      initialGcd={initialGcd}
      initialGroups={[{ gcdChoices: [2.48], critical: 1.1, directHit: 1 }]}
    />));
    await click(trigger("职业系数"));
    expect(document.body.textContent).toContain("本次搜索仅应用与搜索条件相符的档位。");
    await click(trigger("GCD 档位"));
    await choose("2.48 秒");
    expect(dialogButton("确认").disabled).toBe(false);
    await click(dialogButton("确认"));
    expect(groups()).toBeUndefined();
  });

  it.each([
    { mode: "any" as const },
    { mode: "speed" as const, min: 400 },
  ])("keeps an empty group when analysis cannot exclude an unrestricted or speed tier", async (initialGcd) => {
    act(() => root.render(<Harness
      analysis={{ status: "loading", key: "loading" }}
      initialGcd={initialGcd}
      initialGroups={[{ gcdChoices: [2.48], critical: 1.1, directHit: 1 }]}
    />));
    await click(trigger("职业系数"));
    await click(trigger("GCD 档位"));
    await choose("2.48 秒");
    expect(document.querySelector('[aria-label="第 1 组系数"]')).not.toBeNull();
    expect(dialogButton("确认").disabled).toBe(true);
  });

  it("only lists selected presets and keeps an added preset immutable after reopening", async () => {
    const analysis: GcdAnalysisState = { status: "ready", key: "sam", feasibleTiers: [2.14, 2.08] };
    act(() => root.render(<Harness analysis={analysis} initialGcd={{ mode: "tiers", tiers: [2.14], multiple: true }} />));
    await click(trigger("职业系数"));
    await click(trigger("添加预设"));
    const choices = optionLabels("添加预设");
    expect(choices.filter((label) => /^\d/.test(label))).toEqual(["2.14 秒（100 级）"]);
    expect(choices.some((label) => label.includes("全体样本"))).toBe(true);
    expect(choices.some((label) => label.includes("2.08 秒"))).toBe(false);
    await choose("2.14 秒（100 级）");
    expect(trigger("GCD 档位").disabled).toBe(true);
    for (const label of ["暴击系数", "直击系数"]) {
      const control = document.getElementById([...document.querySelectorAll("label")].find((item) => item.textContent === label)!.htmlFor) as HTMLInputElement;
      expect(control.disabled).toBe(true);
    }
    expect(document.body.textContent).not.toContain("改为自定义");
    await click(dialogButton("确认"));
    expect(groups()).toEqual([{ gcdChoices: [2.14], critical: 0.9063, directHit: 1, preset: { level: 100, gcd: 2.14 } }]);
    await click(trigger("可行 GCD 档位"));
    await choose("2.14 秒");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await click(trigger("职业系数"));
    expect(trigger("GCD 档位").disabled).toBe(true);
    expect(trigger("GCD 档位").textContent).toContain("2.14 秒");
    expect(dialogButton("添加系数组").disabled).toBe(true);
    await click(document.querySelector<HTMLButtonElement>('[aria-label="删除第 1 组系数"]')!);
    await click(dialogButton("确认"));
    expect(groups()).toBeUndefined();
    await click(trigger("可行 GCD 档位"));
    await choose("2.14 秒");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await click(trigger("职业系数"));
    expect(trigger("添加预设")).toBeDefined();
  });

  it("notes when a rotation preset increases holdout error", async () => {
    const analysis: GcdAnalysisState = { status: "ready", key: "mnk", feasibleTiers: [1.94, 1.93] };
    act(() => root.render(<Harness jobId="MNK" analysis={analysis} initialTiers={[1.94, 1.93]} />));
    await click(trigger("职业系数"));
    await click(trigger("添加预设"));
    expect(optionLabels("添加预设").filter((label) => /^\d/.test(label))).toEqual([
      "1.94 秒（100 级，留出误差未优于 1/1）",
      "1.93 秒（100 级）",
    ]);
  });
});

describe("GCD selection after analysis", () => {
  it("retains inferred multiple mode when recalculation leaves one tier or clears all tiers", () => {
    const render = (key: string, feasibleTiers: number[]) => act(() => root.render(
      <Harness analysis={{ status: "ready", key, feasibleTiers }} initialTiers={[2.5, 2.48]} />,
    ));
    render("one", [2.48]);
    expect(gcdValue()).toEqual({ mode: "tiers", tiers: [2.48], multiple: true });
    expect(trigger("GCD 条件").textContent).toContain("选择多个档位");
    render("none", [2.46]);
    expect(gcdValue()).toEqual({ mode: "tiers", tiers: [], multiple: true });
    expect(trigger("GCD 条件").textContent).toContain("选择多个档位");
  });

  it.each([[2.5], [2.5, 2.48, 2.46]])(
    "retains available selections from %j through recalculation",
    (...tiers) => {
      const initialTiers = tiers as number[];
      const render = (analysis: GcdAnalysisState) =>
        act(() =>
          root.render(
            <Harness analysis={analysis} initialTiers={initialTiers} />,
          ),
        );
      render({
        status: "ready",
        key: "first",
        feasibleTiers: [2.5, 2.48, 2.46],
      });
      expect(selected()).toEqual(initialTiers);
      render({ status: "loading", key: "next" });
      expect(selected()).toEqual(initialTiers);
      render({
        status: "ready",
        key: "next",
        feasibleTiers: [2.5, 2.46, 2.44],
      });
      expect(selected()).toEqual(initialTiers.filter((tier) => tier !== 2.48));
    },
  );
  it("drops all unavailable tiers without choosing a replacement or restoring dropped tiers later", () => {
    const render = (key: string, feasibleTiers: number[]) =>
      act(() =>
        root.render(
          <Harness
            analysis={{ status: "ready", key, feasibleTiers }}
            initialTiers={[2.5, 2.48]}
          />,
        ),
      );
    render("first", [2.46]);
    expect(selected()).toEqual([]);
    render("next", [2.5, 2.48]);
    expect(selected()).toEqual([]);
    expect(host.textContent).toContain("目标模式：待选择");
  });
  it("does not change a read-only selection", () => {
    act(() =>
      root.render(
        <Harness
          readOnly
          analysis={{ status: "ready", key: "readonly", feasibleTiers: [2.46] }}
          initialTiers={[2.5]}
        />,
      ),
    );
    expect(selected()).toEqual([2.5]);
  });
  it("updates the empty-tier error when a ready result becomes nonempty", () => {
    const render = (key: string, feasibleTiers: number[]) =>
      act(() =>
        root.render(
          <Harness
            analysis={{ status: "ready", key, feasibleTiers }}
            initialTiers={[]}
          />,
        ),
      );
    render("empty", []);
    expect(host.textContent).toContain("当前条件下没有可行 GCD 档位。");
    render("available", [2.5]);
    expect(host.textContent).not.toContain("当前条件下没有可行 GCD 档位。");
  });
});

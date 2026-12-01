import { ShareResultButton } from "@/ui/components/results/core-metric-bar/components/share-result-button/ShareResultButton";
import type { ShareInput } from "@/share/types";
import type { JointResultView } from "@/ui/services/workbench-result";
import { resultReferenceUrl } from "@/ui/services/reference-gearset-share";
import { GameIcon } from "@/ui/components/game-icon/GameIcon";
import { useEffect, useRef } from "react";
import { Tabs } from "@base-ui/react/tabs";
import {
  jobSchemas,
  type JobId,
  type JointOptimizationConfig,
  type OptimizationConfig,
} from "@/domain";
import {
  JobSelection,
  type JointJobSelectionState,
} from "@/ui/components/job-selection/JobSelection";
import { SidePanel } from "@/ui/components/side-panel/SidePanel";
import {
  JointJobConditionScope,
  analyzeFeasibleGcds,
  gcdAnalysisInputFromConfig,
  gcdAnalysisKey,
  useGcdAnalysisController,
} from "@/ui/features/job-condition";
import type {
  GcdAnalysisInput,
  GcdAnalysisState,
  WorkbenchValidation,
} from "@/ui/features/job-condition";
import { SearchRangeSectionFields } from "@/ui/features/job-condition/JobConditionEditor/components/search-range-section/SearchRangeSection";
import { isSlotShared } from "@/ui/features/equipment";
import type {
  EquipmentAction,
  JointEquipmentDraft,
} from "@/ui/features/equipment";
import { JointFoodStrategySection } from "../joint-food-strategy-section/JointFoodStrategySection";
import { JointJobConditionEditor } from "../joint-job-condition-editor/JointJobConditionEditor";
import { JointJobEquipmentRestrictions } from "../joint-job-equipment-restrictions/JointJobEquipmentRestrictions";
import { JointSharedEquipmentRestrictions } from "../joint-shared-equipment-restrictions/JointSharedEquipmentRestrictions";
import { SharedSlotsSection } from "../shared-slots-section/SharedSlotsSection";
import { JointProgressPhaseDetail } from "../search-progress/components/joint-progress-phase-detail/JointProgressPhaseDetail";
import type {
  JointSearchPhase,
  JointSearchProgressState,
} from "../../joint-workbench-progress-types";
import {
  CoreMetricBar,
  buildResultMetricEntry,
} from "@/ui/components/results/core-metric-bar/CoreMetricBar";
import {
  GearTable,
  buildResultGearTableRows,
} from "@/ui/components/results/gear-table/GearTable";
import type { SearchHistoryRecord } from "@/ui/services/search-history";
import {
  SearchHistory,
  HistoryOverlay,
} from "@/ui/features/search-history/SearchHistory";
import { useJointWorkbench } from "../../useJointWorkbenchController";
import { makeConfig } from "@/ui/services/app-config";
import {
  jobConditionForEffectiveFood,
  jointJobConditionFromEffectiveDraft,
} from "../../joint-workbench-state";
import type {
  FoodDraft,
  JointEditorTarget,
  JointJobConditionDraftChange,
  JointWorkbenchDraft,
  JointWorkbenchRuntime,
  SearchRangeDraft,
} from "../../joint-workbench-types";
import styles from "./JointWorkbench.module.scss";

import {
  effectiveConfigRows,
  objectiveLabel,
  resultSummaryRows,
  sharedGearRows,
} from "../../joint-workbench-model";
function SharedResultContent({
  config,
  result,
}: {
  config: JointOptimizationConfig;
  result: JointResultView;
}) {
  const summaries = resultSummaryRows(config, result);
  const rows = sharedGearRows(result, config);
  if (result.commonFood) {
    rows.push({
      key: "shared-food",
      slotLabel: "食物",
      marker: "共享",
      item: {
        kind: "food",
        key: "shared-food",
        itemId: result.commonFood.id,
        name: result.commonFood.name,
        level: result.commonFood.level,
        actualStats: {},
        utilization: 0,
        stats: {},
      },
    });
  }
  return (
    <div className={styles.sharedResult}>
      <section aria-label="联合结果概览" className={styles.overview}>
        <header>
          <h2>联合结果概览</h2>
          <p>
            目标：{objectiveLabel(config.objective)} · 归一化联合值{" "}
            {result.value.approximate.toFixed(8)}
          </p>
        </header>
        <div className={styles.overviewTableWrap}>
          <table className={styles.overviewTable}>
            <thead>
              <tr>
                <th scope="col">职业</th>
                <th scope="col">单职业基线</th>
                <th scope="col">联合目标</th>
                <th scope="col">基线保留</th>
              </tr>
            </thead>
            <tbody>
              {summaries.map((row) => (
                <tr key={row.jobId}>
                  <th scope="row">{jobSchemas[row.jobId].name}</th>
                  <td>{row.baseline?.score.toFixed(7) ?? "—"}</td>
                  <td>{row.joint?.score.toFixed(7) ?? "—"}</td>
                  <td>{row.retention}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section aria-label="共享装备" className={styles.sharedGear}>
        {rows.length ? (
          <GearTable rows={rows} jobId={config.jobs[0]!.jobId} mobileResult />
        ) : (
          <p>本次结果没有共享装备部位。</p>
        )}
      </section>
    </div>
  );
}

function jobMetricEntries(
  jobId: JobId,
  result: JointResultView,
): ReturnType<typeof buildResultMetricEntry>[] {
  const joint = result.jobResults[jobId];
  return joint
    ? [buildResultMetricEntry(joint, "joint-" + jobId, "联合配装")]
    : [];
}


function JointGcdRuntime({
  runtimeState,
  jobId,
  input,
  onAnalysis,
}: {
  jobId: JobId;
  input: GcdAnalysisInput;
  runtimeState: GcdAnalysisState;
  onAnalysis(jobId: JobId, key: string, state: GcdAnalysisState): void;
}) {
  const state = useGcdAnalysisController({
    input,
    analyze: analyzeFeasibleGcds,
  });
  const key = gcdAnalysisKey(input);
  const callbackRef = useRef(onAnalysis);
  callbackRef.current = onAnalysis;
  // A new editor runtime may reuse the same analysis key and mounted observer.
  useEffect(() => {
    callbackRef.current(jobId, key, state);
  }, [jobId, key, state, runtimeState]);
  return null;
}

export function SideRows({
  rows,
}: {
  rows: readonly { label: string; value: string }[];
}) {
  return (
    <SidePanel.Rows>
      {rows.map((row) => (
        <SidePanel.Row key={row.label} label={row.label}>
          {row.value}
        </SidePanel.Row>
      ))}
    </SidePanel.Rows>
  );
}

export function SideFooter({ onHistory }: { onHistory(): void }) {
  return (
    <SidePanel.Footer>
      <button type="button" onClick={onHistory}>
        搜索记录
      </button>
    </SidePanel.Footer>
  );
}

export function HistoryDialog({
  open,
  onOpenChange,
  onLoadConfig,
  onLoadResult,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onLoadConfig(record: SearchHistoryRecord): void;
  onLoadResult(record: SearchHistoryRecord): void;
}) {
  return (
    <HistoryOverlay
      open={open}
      onOpenChange={onOpenChange}
      kind="joint"
      onLoadConfig={onLoadConfig}
      onLoadResult={onLoadResult}
    />
  );
}

function JobTab({
  commonSlots,
  jobId,
  config,
  result,
  linkShareData,
  isMobileResult,
}: {
  commonSlots: JointOptimizationConfig["commonSlots"];
  jobId: JobId;
  config: OptimizationConfig;
  result: JointResultView;
  linkShareData: ShareInput;
  isMobileResult: boolean;
}) {
  const jobResult = result.jobResults[jobId];
  if (!jobResult) return <p>结果没有包含该职业的配装明细。</p>;
  const rows = buildResultGearTableRows(jobResult, config).map((row) => {
    if (row.item.kind !== "gear" || !isSlotShared(row.item.slot, commonSlots))
      return row;
    return { ...row, marker: "共享" };
  });
  return (
    <div className={styles.jobResult}>
      <CoreMetricBar
        mobileResult
        floatingActions={isMobileResult}
        linkShareData={linkShareData}
        shareData={{
          jobId,
          effects: jobResult.effects,
          rows,
          summaryRows: effectiveConfigRows(config, jobResult.calculationLevel, jobResult.effects.gcd),
        }}
        objective={config.objective}
        entries={jobMetricEntries(jobId, result).map((entry) => ({
          ...entry,
          clanIndex: config.clanIndex,
          referenceUrl: isMobileResult ? undefined : resultReferenceUrl(jobResult, config),
        }))}
        showTenacity={jobSchemas[jobId].role === "tank"}
      />
      <GearTable rows={rows} jobId={jobId} mobileResult />
    </div>
  );
}


export function SelectionMain({
  selectedJobs,
  selectionState,
  onSelectionChange,
  onContinue,
  historyProps,
}: {
  selectedJobs: readonly JobId[];
  selectionState?: JointJobSelectionState;
  onSelectionChange(state: JointJobSelectionState): void;
  onContinue(): void;
  historyProps: {
    onLoadConfig(record: SearchHistoryRecord): void;
    onLoadResult(record: SearchHistoryRecord): void;
  };
}) {
  const valid = selectionState?.valid ?? false;
  return (
    <section
      className={styles.selectionMain}
      aria-labelledby="joint-selection-title"
    >
      <header className={styles.pageHeading}>
        <h1 id="joint-selection-title">选择参与联合搜索的职业</h1>
      </header>
      <JobSelection
        mode="joint"
        initialJobs={selectedJobs}
        onSelectionChange={onSelectionChange}
      />
      <div className={styles.selectionAction}>
        <span style={{flex: 1}}></span>
        <button type="button" disabled={!valid} onClick={onContinue}>
          前往条件设置
        </button>
      </div>
      <div className={styles.selectionHistory}>
        <SearchHistory kind="joint" {...historyProps} />
      </div>
    </section>
  );
}

export function ConditionsMain({
  draft,
  runtime,
  validation,
  target,
  setTarget,
  compiledConfig,
  onConditionChange,
  onSharedRangeChange,
  onSharedFoodStrategy,
  onSharedFood,
  onSharedEquipmentChange,
  onJobEquipmentChange,
  onSharedSlotsChange,
  onRuntimeAnalysis,
  onReturnSelection,
}: {
  onReturnSelection(): void;
  draft: JointWorkbenchDraft;
  runtime: JointWorkbenchRuntime;
  validation: WorkbenchValidation;
  target: JointEditorTarget;
  setTarget(target: JointEditorTarget): void;
  compiledConfig: JointOptimizationConfig;
  onConditionChange(jobId: JobId, change: JointJobConditionDraftChange): void;
  onSharedRangeChange(range: SearchRangeDraft): void;
  onSharedFoodStrategy(strategy: "shared" | "independent"): void;
  onSharedFood(food: FoodDraft): void;
  onSharedEquipmentChange(action: EquipmentAction): void;
  onJobEquipmentChange(jobId: JobId, action: EquipmentAction): void;
  onSharedSlotsChange(next: JointEquipmentDraft): void;
  onRuntimeAnalysis(jobId: JobId, key: string, state: GcdAnalysisState): void;
}) {
  const jobConfigMap = Object.fromEntries(
    compiledConfig.jobs.map((job) => [job.jobId, job]),
  ) as Record<JobId, OptimizationConfig>;
  return (
    <section
      className={styles.conditionsMain}
      aria-labelledby="joint-conditions-title"
    >
      <header className={`${styles.pageHeading} ${styles.conditionsHeading}`}>
        <h1 id="joint-conditions-title">设置联合条件</h1>
        <button className={styles.returnButton} type="button" onClick={onReturnSelection}>返回职业选择</button>
      </header>
      <Tabs.Root
        className={styles.conditionsTabs}
        value={target}
        onValueChange={(value) => setTarget(value as JointEditorTarget)}
      >
        <Tabs.List className={styles.editorTargets} aria-label="条件编辑范围">
          <Tabs.Tab value="shared">共享设置</Tabs.Tab>
          {draft.jobs.map((jobId) => (
            <Tabs.Tab key={jobId} value={jobId}>
              <GameIcon jobId={jobId} className={styles.jobIcon} />
              {jobSchemas[jobId].name}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel value="shared" className={styles.conditionsBody}>
          <div className={styles.sharedEditor}>
            <div className={styles.sharedBasics}>
              <SearchRangeSectionFields
                range={draft.shared.range}
                onChange={onSharedRangeChange}
                issues={
                  validation.shared?.issues.filter(
                    (issue) =>
                      issue.path[0] === "shared" && issue.path[1] === "range",
                  ) ?? []
                }
              />
              <SharedSlotsSection
                jobs={draft.jobs}
                equipment={draft.shared.equipment}
                onChange={onSharedSlotsChange}
                issues={validation.shared?.issues.filter(issue => issue.code === "shared.slot.unsupported") ?? []}
              />
              <JointFoodStrategySection
                strategy={draft.shared.foodStrategy}
                food={draft.shared.food}
                onStrategyChange={onSharedFoodStrategy}
                onFoodChange={onSharedFood}
              />
            </div>
            <JointSharedEquipmentRestrictions
              jobs={draft.jobs}
              configs={jobConfigMap}
              equipment={draft.shared.equipment}
              onAction={onSharedEquipmentChange}
            />
          </div>
        </Tabs.Panel>
        {draft.jobs.map((activeJob) => (
          <Tabs.Panel
            key={activeJob}
            value={activeJob}
            className={styles.conditionsBody}
          >
            <div className={styles.jobEditor}>
              <JointJobConditionScope
                jobId={activeJob}
                draft={jobConditionForEffectiveFood(draft, activeJob)}
                onChange={(change) => {
                  const current = jobConditionForEffectiveFood(draft, activeJob);
                  const next =
                    typeof change === "function" ? change(current) : change;
                  onConditionChange(
                    activeJob,
                    jointJobConditionFromEffectiveDraft(draft, activeJob, next),
                  );
                }}
                runtime={
                  runtime[activeJob] ?? { gcdAnalysis: { status: "idle" } }
                }
                validation={validation.jobs[activeJob]}
                foodDisabled={draft.shared.foodStrategy === "shared"}
              >
                <JointJobConditionEditor />
              </JointJobConditionScope>
              <JointJobEquipmentRestrictions
                jobId={activeJob}
                config={jobConfigMap[activeJob] ?? makeConfig(activeJob)}
                equipment={draft.shared.equipment}
                onAction={(action) => onJobEquipmentChange(activeJob, action)}
              />
            </div>
          </Tabs.Panel>
        ))}
      </Tabs.Root>
      <div className={styles.runtimeObservers} aria-hidden="true">
        {draft.jobs.map((jobId) => {
          const config = jobConfigMap[jobId] ?? makeConfig(jobId);
          return (
            <JointGcdRuntime
              key={jobId}
              jobId={jobId}
              runtimeState={runtime[jobId]!.gcdAnalysis}
              input={gcdAnalysisInputFromConfig(config)}
              onAnalysis={onRuntimeAnalysis}
            />
          );
        })}
      </div>
    </section>
  );
}

export function ProgressMain({
  progress,
}: {
  progress: JointSearchProgressState;
}) {
  const stageIndex =
    progress.phase === "prepare" ? 0 : progress.phase === "verify" ? 2 : 1;
  const stages: { phase: JointSearchPhase; label: string }[] = [
    { phase: "prepare", label: "准备候选与搜索模型" },
    { phase: "baseline", label: "求解单职业基线与联合方案" },
    { phase: "verify", label: "核验候选与最优性" },
  ];
  return (
    <section
      className={styles.progressMain}
      aria-labelledby="joint-progress-title"
    >
      <header className={styles.pageHeading}>
        <h1 id="joint-progress-title">搜索进度</h1>
      </header>
      <ol className={styles.stageTrack} aria-label="搜索阶段">
        {stages.map((stage, index) => (
          <li
            key={stage.phase}
            aria-current={stageIndex === index ? "step" : undefined}
            data-state={
              index === stageIndex
                ? "current"
                : index < stageIndex
                  ? "complete"
                  : "upcoming"
            }
          >
            <span>{index < stageIndex ? "✓" : index + 1}</span>
            {stage.label}
          </li>
        ))}
      </ol>
      <JointProgressPhaseDetail progress={progress} />
    </section>
  );
}

export function ResultMain({
  config,
  result,
  dataVersion,
  selectedTab,
  setSelectedTab,
  onReturnSelection,
  isMobileResult,
}: {
  config: JointOptimizationConfig;
  result: JointResultView;
  dataVersion: string;
  selectedTab: string;
  setSelectedTab(value: string): void;
  onReturnSelection(): void;
  isMobileResult: boolean;
}) {
  const tabList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isMobileResult) return;
    const list = tabList.current;
    const selected = list?.querySelector<HTMLElement>(
      '[data-value="' + selectedTab + '"]',
    );
    if (!list || !selected) return;
    const selectedStart =
      selected.getBoundingClientRect().left -
      list.getBoundingClientRect().left +
      list.scrollLeft;
    const selectedEnd = selectedStart + selected.offsetWidth;
    const visibleStart = list.scrollLeft;
    const visibleEnd = visibleStart + list.clientWidth;
    if (selectedStart < visibleStart) list.scrollTo({ left: selectedStart });
    else if (selectedEnd > visibleEnd)
      list.scrollTo({ left: selectedEnd - list.clientWidth });
  }, [selectedTab, isMobileResult]);
  const linkShareData: ShareInput = {
    mode: "joint",
    config,
    results: config.jobs.map((c) => result.jobResults[c.jobId]!),
    baselines: config.jobs.map((c) => result.optima[c.jobId]!.score),
    jointValue: result.value.approximate,
    dataVersion,
    elapsedMs: result.statistics.elapsedMs,
  };
  return (
    <section className={styles.resultMain} aria-labelledby="joint-result-title">
      <header className={styles.resultHeading}>
        <div className={styles.titleRow}>
          <h1 id="joint-result-title">联合配装结果</h1>
          <span className={styles.durationBadge}>
            耗时 {(result.statistics.elapsedMs / 1000).toFixed(1)} 秒
          </span>
          {selectedTab === "shared" && (
            <ShareResultButton
              floating={isMobileResult}
              className={styles.returnButton}
              linkData={linkShareData}
              images={config.jobs.map((c) => ({
                label: jobSchemas[c.jobId].name,
                data: {
                  jobId: c.jobId,
                  effects: result.jobResults[c.jobId]!.effects,
                  rows: buildResultGearTableRows(
                    result.jobResults[c.jobId]!,
                    c,
                  ),
                  summaryRows: effectiveConfigRows(
                    c,
                    result.jobResults[c.jobId]!.calculationLevel,
                    result.jobResults[c.jobId]!.effects.gcd,
                  ),
                },
              }))}
            />
          )}
        </div>
        <button
          className={styles.returnButton}
          type="button"
          onClick={onReturnSelection}
        >
          重新选择职业
        </button>
      </header>
      <Tabs.Root
        value={selectedTab}
        onValueChange={(value) => setSelectedTab(String(value))}
        className={styles.resultTabs}
      >
        <Tabs.List
          ref={tabList}
          className={styles.resultTabList}
          aria-label="联合结果职业"
        >
          <Tabs.Tab
            className={styles.resultTab}
            value="shared"
            data-value="shared"
          >
            共享装备
          </Tabs.Tab>
          {config.jobs.map(({ jobId }) => (
            <Tabs.Tab
              className={styles.resultTab}
              value={jobId}
              data-value={jobId}
              key={jobId}
            >
              <GameIcon jobId={jobId} className={styles.jobIcon} />
              {jobSchemas[jobId].name}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel className={styles.resultPanel} value="shared">
          <SharedResultContent
            config={config}
            result={result}
          />
        </Tabs.Panel>
        {config.jobs.map(({ jobId }) => (
          <Tabs.Panel className={styles.resultPanel} value={jobId} key={jobId}>
            <JobTab
              commonSlots={config.commonSlots}
              jobId={jobId}
              config={
                config.jobs.find((job) => job.jobId === jobId) ??
                makeConfig(jobId)
              }
              result={result}
              linkShareData={linkShareData}
              isMobileResult={isMobileResult}
            />
          </Tabs.Panel>
        ))}
      </Tabs.Root>
    </section>
  );
}

export function JointWorkbenchMain() {
  const controller = useJointWorkbench();
  const { phase } = controller;
  if (phase.phase === "selection") {
    return (
      <SelectionMain
        selectedJobs={
          controller.selectionState?.jobs ?? controller.selectedJobs
        }
        selectionState={controller.selectionState}
        onSelectionChange={controller.onSelectionChange}
        onContinue={controller.continueSelection}
        historyProps={controller.historyProps}
      />
    );
  }
  if (
    phase.phase === "conditions" &&
    controller.currentConfig &&
    controller.currentValidation
  ) {
    return (
      <ConditionsMain
        draft={phase.draft}
        runtime={phase.runtime}
        validation={controller.currentValidation}
        target={controller.editorTarget}
        setTarget={controller.setEditorTarget}
        compiledConfig={controller.currentConfig}
        onConditionChange={controller.updateCondition}
        onSharedRangeChange={controller.updateSharedRange}
        onSharedFoodStrategy={controller.updateSharedFoodStrategy}
        onSharedFood={controller.updateSharedFood}
        onSharedEquipmentChange={controller.updateSharedEquipmentAction}
        onJobEquipmentChange={controller.updateJobEquipmentAction}
        onSharedSlotsChange={controller.updateSharedSlots}
        onRuntimeAnalysis={controller.updateGcdRuntime}
        onReturnSelection={controller.returnToSelection}
      />
    );
  }
  if (phase.phase === "progress")
    return <ProgressMain progress={phase.progress} />;
  if (phase.phase === "result") {
    return (
      <ResultMain
        config={phase.snapshot.config}
        result={phase.result}
        dataVersion={phase.snapshot.dataVersion}
        selectedTab={controller.resultTab}
        setSelectedTab={controller.setResultTab}
        onReturnSelection={controller.returnToSelection}
        isMobileResult={controller.isMobileResult}
      />
    );
  }
  return null;
}

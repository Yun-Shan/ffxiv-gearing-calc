import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { DamageCoefficients, JobId } from "@/domain/types";
import type { analyzeFflogsTimeline } from "@/fflogs/analyze";
import { createFflogsClient, FflogsError } from "@/fflogs/client";
import {
  fflogsFightPlayers,
  parseFflogsReportReference,
  readFflogsFightTimeline,
  readFflogsReport,
  type FflogsReport,
  type FflogsReportReference,
  type FflogsTimeline,
} from "@/fflogs/report";
import { LabeledSelect } from "@/ui/components/form-controls/labeled-select/LabeledSelect";
import { NumberInput } from "@/ui/components/form-controls/number-input/NumberInput";
import { TextInput } from "@/ui/components/form-controls/text-input/TextInput";
import {
  authorizeFflogs,
  clearFflogsAuthorization,
  fflogsCallbackUrl,
  readFflogsAuthorization,
  storeFflogsAuthorization,
} from "@/ui/services/fflogs-auth";
import styles from "./FflogsImport.module.scss";

interface FflogsImportProps {
  jobId: JobId;
  level: number;
  availableGcds: readonly number[];
  onApply(entry: DamageCoefficients & { gcdChoices: number[] }): void;
}

interface Selection {
  report: FflogsReport;
  fightId?: number;
  actorId?: number;
}

type Analysis = ReturnType<typeof analyzeFflogsTimeline>;
type RequestKind = "authorization" | "report" | "analysis";

const requestLabels: Record<RequestKind, string> = {
  authorization: "正在等待 FFLogs 授权…",
  report: "正在读取 FFLogs 报告…",
  analysis: "正在读取时间轴并计算系数…",
};
const statLabels = {
  criticalHit: "暴击",
  directHit: "直击",
  determination: "信念",
} as const;
const statKeys = ["criticalHit", "directHit", "determination"] as const;
const statOrigins = {
  actor: "角色面板",
  input: "手动输入",
  hits: "命中率估算",
  party: "同场队员面板",
  cohort: "同期样本面板",
} as const;
const levelSources = {
  actor: "日志同步等级",
  encounter: "副本同步等级",
  input: "按当前条件等级",
} as const;
const emptyReference: Record<(typeof statKeys)[number], number | null> = {
  criticalHit: null, directHit: null, determination: null,
};
const configuredClientId = import.meta.env.VITE_FFLOGS_CLIENT_ID?.trim();

function fightsForJob(report: FflogsReport, jobId: JobId) {
  const actors = new Set(report.actors.filter((actor) => actor.jobId === jobId).map(({ id }) => id));
  return report.fights.filter((fight) => fight.friendlyPlayerIds.some((id) => actors.has(id)));
}

function chooseFight(
  report: FflogsReport,
  jobId: JobId,
  { fightId, actorId }: Omit<FflogsReportReference, "reportCode">,
): Selection {
  const fights = fightsForJob(report, jobId);
  const lastFight = report.fights.reduce<number | undefined>((last, fight) => Math.max(last ?? 0, fight.id), undefined);
  const requested = fightId === "last" ? lastFight : fightId;
  const fight = requested === undefined && fights.length === 1
    ? fights[0]
    : fights.find(({ id }) => id === requested);
  if (!fight) return { report };
  const players = fflogsFightPlayers(report, fight.id).filter((actor) => actor.jobId === jobId);
  const actor = actorId === undefined && players.length === 1
    ? players[0]
    : players.find(({ id }) => id === actorId);
  return { report, fightId: fight.id, actorId: actor?.id };
}

function fightLabel(fight: FflogsReport["fights"][number]) {
  const duration = Math.max(0, Math.floor((fight.endTime - fight.combatStartTime) / 1000));
  const elapsed = `${Math.floor(duration / 60)}:${String(duration % 60).padStart(2, "0")}`;
  const clear = fight.kill === true ? " · 通关" : "";
  return `#${fight.id} ${fight.name} · ${elapsed}${clear}`;
}

function preventParentSubmit(event: KeyboardEvent) {
  if (event.key === "Enter" && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing) {
    event.preventDefault();
  }
}

function FflogsAnalysisDetails({ analysis }: { analysis: Analysis }) {
  const { reference, sensitivity } = analysis;
  return (
    <details className={styles.details}>
      <summary>面板来源与拟合范围</summary>
      <ul>
        <li>{analysis.level} 级 · {levelSources[analysis.levelSource]} · 7.5 系列 PvE 技能规则</li>
        <li>{analysis.diagnostics.totalPotency === undefined
          ? "所有有效命中共用相同的暴击和直击收益，系数均为 1。"
          : `按 XIV in the Shell 技能威力回放，身位按正确计算，仅计自身施加的职业增益。累计有效威力 ${analysis.diagnostics.totalPotency.toLocaleString("zh-CN", { maximumFractionDigits: 1 })}。`}</li>
        {statKeys.map((key) => (
          <li key={key}>
            {statLabels[key]} {reference.stats[key]}（{statOrigins[reference.origins[key]]}）
          </li>
        ))}
        <li>暴击系数范围 {sensitivity.critical.join("–")} · 直击系数范围 {sensitivity.directHit.join("–")}</li>
        <li>留出样本的相对伤害均方根误差 {analysis.validation.corrected.rmsPercent.toFixed(3)}%</li>
      </ul>
      {analysis.diagnostics.warnings.length > 0 && (
        <ul>{analysis.diagnostics.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
      )}
    </details>
  );
}

export function FflogsImport(props: FflogsImportProps) {
  const [open, setOpen] = useState(false);
  const supported = props.jobId !== "BLU" && props.jobId !== "BST";
  return (
    <Collapsible.Root className={styles.root} open={open} onOpenChange={setOpen}>
      <Collapsible.Trigger type="button" className={styles.toggle}>
        <ChevronDown size={14} aria-hidden="true" /> 从 FFLogs 导入
      </Collapsible.Trigger>
      <Collapsible.Panel className={styles.panel}>
        {open && (supported ? (
          <FflogsImportFields
            {...props}
            key={`${props.jobId}:${props.level}`}
            onApply={(entry) => {
              props.onApply(entry);
              setOpen(false);
            }}
          />
        ) : (
          <p className={styles.note}>该限定职业的时间轴伤害收益模型尚未验证。</p>
        ))}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

function FflogsImportFields({ jobId, level, availableGcds, onApply }: FflogsImportProps) {
  const [authorization, setAuthorization] = useState(readFflogsAuthorization);
  const [clientId, setClientId] = useState("");
  const [reportInput, setReportInput] = useState("");
  const [selection, setSelection] = useState<Selection>();
  const [timeline, setTimeline] = useState<FflogsTimeline>();
  const [referenceInput, setReferenceInput] = useState(emptyReference);
  const [useManualReference, setUseManualReference] = useState(false);
  const [analysis, setAnalysis] = useState<Analysis>();
  const [selectedGcd, setSelectedGcd] = useState<number>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<RequestKind>();
  const request = useRef<AbortController | undefined>(undefined);
  const busy = pending !== undefined;

  useEffect(() => () => request.current?.abort(), []);

  const players = selection?.fightId === undefined ? [] :
    fflogsFightPlayers(selection.report, selection.fightId).filter((actor) => actor.jobId === jobId);
  const requestedGcd = selectedGcd ?? analysis?.gcd;
  const gcdChoice = requestedGcd !== undefined && availableGcds.includes(requestedGcd) ? requestedGcd : undefined;
  const reference = !useManualReference ? undefined : {
    criticalHit: referenceInput.criticalHit ?? NaN,
    directHit: referenceInput.directHit ?? NaN,
    determination: referenceInput.determination ?? NaN,
  };
  const canReadTimeline = selection?.fightId !== undefined && selection.actorId !== undefined &&
    (!reference || Object.values(reference).every((value) => Number.isSafeInteger(value) && value > 0));

  function clearAnalysis() {
    setAnalysis(undefined);
    setSelectedGcd(undefined);
  }

  function changeSelection(next: Selection | undefined) {
    setSelection(next);
    setTimeline(undefined);
    setReferenceInput(emptyReference);
    setUseManualReference(false);
    setError(undefined);
    clearAnalysis();
  }

  function cancelRequest() {
    request.current?.abort();
    request.current = undefined;
    setPending(undefined);
  }

  async function run(kind: RequestKind, operation: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const current = new AbortController();
    request.current = current;
    setPending(kind);
    setError(undefined);
    try {
      await operation(current.signal);
    } catch (cause) {
      if (current.signal.aborted) return;
      if (cause instanceof FflogsError && cause.status === 401) {
        changeSelection(undefined);
        const latest = readFflogsAuthorization();
        if (latest && latest.accessToken === authorization?.accessToken) {
          try {
            clearFflogsAuthorization();
          } catch {
            // Offer a new grant even if storage was disabled after authorization.
          }
          setAuthorization(undefined);
        } else {
          setAuthorization(latest);
        }
      }
      setError(cause instanceof Error ? cause.message : "FFLogs 操作失败，请重试。");
    } finally {
      if (request.current === current) {
        request.current = undefined;
        setPending(undefined);
      }
    }
  }

  function client() {
    const saved = readFflogsAuthorization();
    if (!saved) {
      changeSelection(undefined);
      setAuthorization(undefined);
      throw new Error("FFLogs 授权已失效，请重新授权。");
    }
    if (saved.accessToken !== authorization?.accessToken) {
      changeSelection(undefined);
      setAuthorization(saved);
      throw new Error("FFLogs 授权已更新，请重新读取报告。");
    }
    return createFflogsClient({ accessToken: saved.accessToken, endpoint: "user" });
  }

  function connect() {
    void run("authorization", async (signal) => {
      const value = await authorizeFflogs(configuredClientId || clientId, signal);
      signal.throwIfAborted();
      storeFflogsAuthorization(value);
      setAuthorization(value);
    });
  }

  function disconnect() {
    try {
      clearFflogsAuthorization();
      changeSelection(undefined);
      setAuthorization(undefined);
      setReportInput("");
    } catch (cause) {
      if (cause instanceof Error) setError(cause.message);
    }
  }

  function loadReport() {
    if (request.current) return;
    changeSelection(undefined);
    void run("report", async (signal) => {
      const source = parseFflogsReportReference(reportInput);
      const report = await readFflogsReport(client(), source.reportCode, signal);
      signal.throwIfAborted();
      if (!fightsForJob(report, jobId).length) throw new Error("此报告没有当前职业参与的战斗。");
      const next = chooseFight(report, jobId, source);
      setSelection(next);
      if (source.fightId !== undefined && next.fightId === undefined)
        setError("链接指定的战斗不可选，请选择当前职业参与的战斗。");
      else if (source.actorId !== undefined && next.actorId !== source.actorId)
        setError("链接指定的角色不可选，请选择当前职业的角色。");
    });
  }

  function analyze() {
    const report = selection?.report;
    const fightId = selection?.fightId;
    const actorId = selection?.actorId;
    if (!canReadTimeline || !report || fightId === undefined || actorId === undefined) return;
    clearAnalysis();
    void run("analysis", async (signal) => {
      const [{ analyzeFflogsTimeline }, events] = await Promise.all([
        import("@/fflogs/analyze"),
        timeline ?? readFflogsFightTimeline(client(), report, fightId, actorId, signal),
      ]);
      signal.throwIfAborted();
      setTimeline(events);
      const result = analyzeFflogsTimeline(events, { level, reference });
      setAnalysis(result);
    });
  }

  function onReportKeyDown(event: KeyboardEvent) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!busy && reportInput.trim()) loadReport();
  }

  function toggleManualReference(open: boolean) {
    if (open) {
      const source = analysis?.reference.stats ?? timeline?.combatantInfo;
      setReferenceInput({
        criticalHit: source?.criticalHit ?? null,
        directHit: source?.directHit ?? null,
        determination: source?.determination ?? null,
      });
    }
    setUseManualReference(open);
    setError(undefined);
    clearAnalysis();
  }

  return (
    <div className={styles.fields} onKeyDown={preventParentSubmit}>
      {authorization ? (
        <div className={styles.row}>
          <span>已授权 FFLogs</span>
          <button type="button" className={styles.button} disabled={busy} onClick={disconnect}>清除授权</button>
        </div>
      ) : (
        <>
          {!configuredClientId && (
            <>
              <TextInput
                label="FFLogs 公开客户端 ID"
                value={clientId}
                disabled={busy}
                autoComplete="off"
                onChange={(event) => setClientId(event.currentTarget.value)}
              />
              <p className={styles.note}>在 FFLogs 注册公开客户端时，使用此回跳地址。</p>
              <code className={styles.callback}>{fflogsCallbackUrl()}</code>
            </>
          )}
          <button
            type="button"
            className={styles.button}
            disabled={busy || (!configuredClientId && !clientId.trim())}
            onClick={connect}
          >授权 FFLogs</button>
        </>
      )}
      {authorization && (
        <>
          <TextInput
            label="FFLogs 报告"
            placeholder="报告链接或编号"
            value={reportInput}
            disabled={busy}
            autoComplete="off"
            onChange={(event) => {
              setReportInput(event.currentTarget.value);
              changeSelection(undefined);
            }}
            onKeyDown={onReportKeyDown}
          />
          <button type="button" className={styles.button} disabled={busy || !reportInput.trim()} onClick={loadReport}>
            读取报告
          </button>
        </>
      )}
      {selection && (
        <>
          <LabeledSelect
            label="战斗"
            value={selection.fightId?.toString() ?? null}
            options={fightsForJob(selection.report, jobId).map((fight) => ({
              value: String(fight.id), label: fightLabel(fight),
            }))}
            disabled={busy}
            onChange={(value) => changeSelection(chooseFight(selection.report, jobId, { fightId: Number(value) }))}
          />
          <LabeledSelect
            label="角色"
            value={selection.actorId?.toString() ?? null}
            options={players.map(({ id, name, server }) => ({ value: String(id), label: server ? `${name} · ${server}` : name }))}
            disabled={busy || players.length === 0}
            onChange={(value) => changeSelection({ ...selection, actorId: Number(value) })}
          />
          {timeline && (
            <button type="button" className={styles.button} disabled={busy} onClick={() => toggleManualReference(!useManualReference)}>
              {useManualReference ? "使用自动参考面板" : "手动填写参考面板"}
            </button>
          )}
          {useManualReference && (
            <div className={styles.reference}>
              <p className={styles.note}>填写角色在该场战斗同步后的属性。</p>
              {statKeys.map((key) => (
                <NumberInput
                  key={key}
                  label={statLabels[key]}
                  value={referenceInput[key]}
                  min={1}
                  maximumFractionDigits={0}
                  disabled={busy}
                  onChange={(value) => {
                    setReferenceInput((current) => ({ ...current, [key]: value }));
                    setError(undefined);
                    clearAnalysis();
                  }}
                />
              ))}
            </div>
          )}
          <button type="button" className={styles.button} disabled={busy || !canReadTimeline} onClick={analyze}>分析职业系数</button>
        </>
      )}
      {pending && (
        <div className={styles.row}>
          <span role="status">{requestLabels[pending]}</span>
          <button type="button" className={styles.button} onClick={cancelRequest}>取消请求</button>
        </div>
      )}
      {error && <p className={styles.error} role="alert">{error}</p>}
      {analysis && (
        <div className={styles.result}>
          <strong>暴击 ×{analysis.coefficients.critical} · 直击 ×{analysis.coefficients.directHit}</strong>
          {analysis.gcd === undefined ? (
            <p className={styles.note}>日志无法确定实战 GCD，请选择适用档位。</p>
          ) : (
            <p className={styles.note}>
              实战 GCD {analysis.gcd.toFixed(2)} 秒
              {analysis.gcdEstimate
                ? `（日志估算 · ${analysis.gcdEstimate.modalCount} 个${analysis.gcdEstimate.method === "cast-duration" ? "读条" : "施法间隔"}）`
                : "（角色面板）"}
            </p>
          )}
          <FflogsAnalysisDetails analysis={analysis} />
          <LabeledSelect
            label="应用到实战 GCD"
            value={gcdChoice?.toString() ?? null}
            options={availableGcds.map((gcd) => ({ value: String(gcd), label: `${gcd.toFixed(2)} 秒` }))}
            disabled={busy || availableGcds.length === 0}
            onChange={(value) => setSelectedGcd(Number(value))}
          />
          {availableGcds.length === 0 && <p className={styles.note}>当前条件没有可分配的 GCD 档位。</p>}
          {availableGcds.length > 0 && analysis.gcd !== undefined && !availableGcds.includes(analysis.gcd) && (
            <p className={styles.note}>日志档位不在当前可分配范围内，请选择适用档位。</p>
          )}
          <button
            type="button"
            className={styles.apply}
            disabled={busy || gcdChoice === undefined}
            onClick={() => {
              if (gcdChoice !== undefined && availableGcds.includes(gcdChoice))
                onApply({ ...analysis.coefficients, gcdChoices: [gcdChoice] });
            }}
          >加入系数组</button>
        </div>
      )}
    </div>
  );
}

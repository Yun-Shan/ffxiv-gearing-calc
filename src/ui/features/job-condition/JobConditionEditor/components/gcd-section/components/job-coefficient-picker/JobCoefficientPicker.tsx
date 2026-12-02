import { Popover } from "@base-ui/react/popover";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import {
  damageCoefficientGroupsError,
  damageCoefficientsError,
  MAX_DAMAGE_COEFFICIENT,
} from "@/domain/damage-coefficients";
import {
  availableCoefficientPresets, coefficientPresetKey, coefficientPresetLabel, coefficientPresetTag,
} from "../../../../../coefficient-presets";
import { FflogsImport } from "./components/fflogs-import/FflogsImport";
import { FormField } from "@/ui/components/form-controls/form-field/FormField";
import { LabeledSelect } from "@/ui/components/form-controls/labeled-select/LabeledSelect";
import { NumberInput } from "@/ui/components/form-controls/number-input/NumberInput";
import {
  coefficientCalculationLevel,
  combatGcdNote,
  coefficientGcdsInRange,
  coefficientPresetLevelError,
  coefficientSearchGcdChoices,
} from "../../../../../job-coefficients";
import { useJobConditionScope } from "../../../../../scope";
import type { JobCoefficientGroup } from "../../../../../types";
import styles from "./JobCoefficientPicker.module.scss";

interface EditingGroup {
  id: number;
  gcdChoices: number[];
  critical: number | null;
  directHit: number | null;
  preset?: JobCoefficientGroup["preset"];
}

interface EditingGroups {
  groups: EditingGroup[];
  nextId: number;
}

const NO_TIERS: readonly number[] = [];

export function JobCoefficientPicker() {
  const { jobId, draft, runtime, readOnly, updateDraft, validation } =
    useJobConditionScope();
  const id = useId();
  const [editing, setEditing] = useState<EditingGroups>();
  const committed = draft.jobCoefficientGroups;
  const committedError =
    validation?.sections.jobCoefficientGroups?.issues[0]?.message;
  const level = coefficientCalculationLevel(jobId, draft.range.sync);
  const currentAnalysis = validation?.sections.gcd.status !== "pending";
  const searchedGcds = currentAnalysis
    ? coefficientSearchGcdChoices(draft.gcd, runtime.gcdAnalysis)
    : undefined;
  const availableGcds = searchedGcds ?? NO_TIERS;
  const groups = editing?.groups ?? [];
  const assignedGcds = new Set(groups.flatMap(({ gcdChoices }) => gcdChoices));
  const remainingGcds = availableGcds.filter((gcd) => !assignedGcds.has(gcd));
  const allPresets = availableCoefficientPresets(jobId, level, draft.range.syncDuty);
  const presets = remainingGcds.length === 0 ? [] : allPresets.filter(
    (preset) => preset.gcd === undefined || remainingGcds.includes(preset.gcd));
  const allErrors = groups.map((group) => {
    if (group.gcdChoices.length === 0) return "请选择至少一个 GCD 档位。";
    const error = damageCoefficientsError({
      critical: group.critical,
      directHit: group.directHit,
    });
    return error ?? coefficientPresetLevelError(group, level, searchedGcds);
  });
  const configured: JobCoefficientGroup[] = groups.flatMap(
    ({ critical, directHit, gcdChoices, preset }) =>
      critical === null || directHit === null
        ? []
        : [{ critical, directHit, gcdChoices, ...(preset ? { preset } : {}) }],
  );
  const groupError = allErrors.every((error) => error === undefined)
    ? damageCoefficientGroupsError(
        configured.length
          ? configured.map(({ critical, directHit, gcdChoices }) => ({
              critical,
              directHit,
              gcdChoices,
            }))
          : undefined,
      )
    : undefined;
  const hasErrors = Boolean(groupError) || allErrors.some(Boolean);

  function setOpen(open: boolean) {
    setEditing(
      open
        ? {
            groups: (committed ?? []).map((group, index) => ({
              ...group,
              gcdChoices: [...group.gcdChoices],
              id: index,
            })),
            nextId: committed?.length ?? 0,
          }
        : undefined,
    );
  }

  function addGroup(group: Omit<EditingGroup, "id">) {
    setEditing(
      (current) =>
        current && {
          groups: [...current.groups, { ...group, id: current.nextId }],
          nextId: current.nextId + 1,
        },
    );
  }

  function updateGroup(groupId: number, update: Partial<EditingGroup>) {
    setEditing(
      (current) =>
        current && {
          ...current,
          groups: current.groups.map((group) =>
            group.id === groupId ? { ...group, ...update } : group,
          ),
        },
    );
  }

  function removeGroup(groupId: number) {
    setEditing(
      (current) =>
        current && {
          ...current,
          groups: current.groups.filter((group) => group.id !== groupId),
        },
    );
  }

  function apply() {
    if (readOnly || hasErrors) return;
    updateDraft((current) => ({
      ...current,
      jobCoefficientGroups: configured.length ? configured : undefined,
    }));
    setOpen(false);
  }

  return (
    <div className={styles.field}>
      <FormField id={id} label="职业系数" layout="inline">
        <Popover.Root open={editing !== undefined} onOpenChange={setOpen}>
          <Popover.Trigger
            id={id}
            className={styles.trigger}
            disabled={readOnly}
            aria-invalid={committedError !== undefined || undefined}
            aria-describedby={committedError ? `${id}-error` : undefined}
          >
            {committed?.length ? `${committed.length} 组` : "默认"}
            <ChevronDown size={14} aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner
              side="bottom"
              align="start"
              sideOffset={6}
              className={styles.positioner}
            >
              <Popover.Popup className={styles.popup}>
                <Popover.Title className={styles.title}>职业系数</Popover.Title>
                <Popover.Description className={styles.description}>
                  每组分别缩放所选 GCD
                  的暴击和直击额外期望伤害。未设置的档位使用默认系数 1。
                  {combatGcdNote(jobId, level)}
                </Popover.Description>
                {editing && (
                  <form
                    className={styles.controls}
                    noValidate
                    onSubmit={(event) => {
                      event.preventDefault();
                      apply();
                    }}
                  >
                    <div className={styles.addGroup}>
                      {presets.length > 0 && (
                        <LabeledSelect
                          label="添加预设"
                          layout="inline"
                          placeholder="选择 GCD 预设"
                          value={null}
                          options={presets.map((preset) => ({
                            value: coefficientPresetKey(preset),
                            label: coefficientPresetLabel(preset),
                          }))}
                          onChange={(value) => {
                            const preset = presets.find(
                              (entry) => coefficientPresetKey(entry) === value,
                            );
                            if (preset)
                              addGroup({
                                critical: preset.critical,
                                directHit: preset.directHit,
                                gcdChoices: preset.gcd !== undefined ? [preset.gcd] : [...remainingGcds],
                                preset: coefficientPresetTag(preset),
                              });
                          }}
                        />
                      )}
                      <button
                        type="button"
                        className={styles.cancel}
                        disabled={
                          !remainingGcds.length ||
                          groups.some(({ gcdChoices }) => !gcdChoices.length)
                        }
                        onClick={() =>
                          addGroup({
                            critical: 1,
                            directHit: 1,
                            gcdChoices:
                              remainingGcds.length === 1
                                ? [...remainingGcds]
                                : [],
                          })
                        }
                      >
                        <Plus size={14} aria-hidden="true" /> 添加系数组
                      </button>
                    </div>
                    {draft.gcd.mode === "tiers" && draft.gcd.tiers.length === 0 && (
                      <p className={styles.note} role="status">
                        未选择任何 GCD 档位，请先在 GCD 条件中选择。
                      </p>
                    )}
                    <p className={styles.note}>
                      FFLogs 分析职业系数目前是实验性功能，从 FFLogs 中推断出来的职业系数不一定合适。
                    </p>
                    {level !== undefined && (
                      <FflogsImport jobId={jobId} level={level} availableGcds={remainingGcds} onApply={addGroup} />
                    )}
                    {runtime.gcdAnalysis.status === "loading" && (
                      <p className={styles.description}>
                        正在计算可用 GCD 档位…
                      </p>
                    )}
                    <div className={styles.groups}>
                      {groups.map((group, index) => {
                        const activePreset = group.preset && allPresets.find((preset) =>
                          preset.encounterId === group.preset!.encounterId && preset.level === group.preset!.level &&
                          preset.gcd === group.preset!.gcd && preset.critical === group.critical && preset.directHit === group.directHit);
                        const groupGcds = new Set(group.gcdChoices);
                        const options = [
                          ...new Set([...availableGcds, ...group.gcdChoices]),
                        ]
                          .filter(
                            (gcd) =>
                              groupGcds.has(gcd) || !assignedGcds.has(gcd),
                          )
                          .sort((a, b) => b - a)
                          .map((gcd) => ({
                            value: String(gcd),
                            label: `${gcd.toFixed(2)} 秒`,
                          }));
                        const gcdsInDraftRange = coefficientGcdsInRange(
                          draft.gcd,
                          group.gcdChoices,
                        );
                        const hasInactiveGcd = group.gcdChoices.some(
                          (gcd) =>
                            !gcdsInDraftRange.includes(gcd) ||
                            (searchedGcds !== undefined && !searchedGcds.includes(gcd)),
                        );
                        return (
                          <div
                            key={group.id}
                            className={styles.group}
                            role="group"
                            aria-label={`第 ${index + 1} 组系数`}
                          >
                            <div className={styles.groupGcd}>
                              <LabeledSelect
                                label="GCD 档位"
                                layout="inline"
                                multiple
                                value={group.gcdChoices.map(String)}
                                options={options}
                                disabled={group.preset?.gcd !== undefined}
                                onChange={(values) => {
                                  if (
                                    values.length === 0 &&
                                    group.gcdChoices.length === 1 &&
                                    hasInactiveGcd
                                  ) {
                                    removeGroup(group.id);
                                    return;
                                  }
                                  updateGroup(group.id, {
                                    gcdChoices: values
                                      .map(Number)
                                      .sort((a, b) => b - a),
                                  });
                                }}
                              />
                              <button
                                type="button"
                                className={styles.remove}
                                aria-label={`删除第 ${index + 1} 组系数`}
                                onClick={() => removeGroup(group.id)}
                              >
                                <Trash2 size={15} aria-hidden="true" />
                              </button>
                            </div>
                            <div className={styles.inputs}>
                              <NumberInput
                                label="暴击系数"
                                min={0}
                                max={MAX_DAMAGE_COEFFICIENT}
                                step={0.0001}
                                maximumFractionDigits={4}
                                minDigits={7}
                                value={group.critical}
                                disabled={Boolean(group.preset)}
                                onChange={(critical) => updateGroup(group.id, { critical })}
                              />
                              <NumberInput
                                label="直击系数"
                                min={0}
                                max={MAX_DAMAGE_COEFFICIENT}
                                step={0.0001}
                                maximumFractionDigits={4}
                                minDigits={7}
                                value={group.directHit}
                                disabled={Boolean(group.preset)}
                                onChange={(directHit) => updateGroup(group.id, { directHit })}
                              />
                            </div>
                            {group.preset && (
                              <div className={styles.preset}>
                                <span>
                                  {activePreset?.encounterId ? `匹配预设 · ${coefficientPresetLabel(activePreset)}` :
                                    `${group.preset.level} 级 · ${group.preset.gcd?.toFixed(2) ?? "全体样本"}${group.preset.gcd ? " 秒" : ""}预设`}
                                </span>
                              </div>
                            )}
                            {hasInactiveGcd && (
                              <p className={styles.note}>
                                本次搜索仅应用与搜索条件相符的档位。
                              </p>
                            )}
                            {allErrors[index] && (
                              <p className={styles.error} role="status">
                                {allErrors[index]}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    {groupError && (
                      <p className={styles.error} role="status">
                        {groupError}
                      </p>
                    )}
                    <div className={styles.actions}>
                      <Popover.Close type="button" className={styles.cancel}>
                        取消
                      </Popover.Close>
                      <button
                        type="submit"
                        className={styles.confirm}
                        disabled={hasErrors}
                      >
                        确认
                      </button>
                    </div>
                  </form>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </FormField>
      {committedError && (
        <p className={styles.error} id={`${id}-error`}>
          {committedError}
        </p>
      )}
    </div>
  );
}

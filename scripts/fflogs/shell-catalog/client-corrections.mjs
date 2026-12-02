// The pinned Shell release remains the main source. These exceptions are
// verified against Action and ActionTransient in the 7.5 Chinese client.
export const clientVersion = "2026.11.03.0000.0000";

const actionRows = [
  { jobs: ["WAR"], key: "HOLMGANG", id: 43, unlock: [45, 42] },
  { jobs: ["PLD", "WAR", "DRK", "GNB"], key: "LOW_BLOW", id: 7540, unlock: [25, 12] },
  { jobs: ["MNK", "DRG", "NIN", "SAM", "RPR", "VPR", "BRD", "MCH", "DNC"], key: "SECOND_WIND", id: 7541, unlock: [12, 8] },
  { jobs: ["MNK", "DRG", "NIN", "SAM", "RPR", "VPR"], key: "BLOODBATH", id: 7542, unlock: [8, 12] },
  { jobs: ["SAM"], key: "OKA", id: 7485, unlock: [35, 45] },
  { jobs: ["SAM"], key: "MIDARE_SETSUGEKKA", id: 7487, unlock: [30, 50] },
  { jobs: ["SAM"], key: "TENKA_GOKEN", id: 7488, unlock: [30, 40] },
  { jobs: ["SAM"], key: "TENDO_KAESHI_SETSUGEKKA", id: 36968, unlock: [74, 100] },
  { jobs: ["BRD"], key: "QUICK_NOCK", id: 100, clientId: 106, unlock: [18, 18] },
  { jobs: ["BRD"], key: "WIDE_VOLLEY", id: 111, clientId: 36974, unlock: [18, 25] },
  { jobs: ["BRD"], key: "TROUBADOUR", id: 7405, unlock: [56, 62] },
  { jobs: ["BRD"], key: "CAUSTIC_BITE", id: 7406, unlock: [1, 64] },
  { jobs: ["BRD"], key: "STORMBITE", id: 7407, unlock: [1, 64] },
  { jobs: ["BRD"], key: "NATURES_MINNE", id: 7408, unlock: [35, 66] },
  { jobs: ["BRD"], key: "BURST_SHOT", id: 16495, unlock: [1, 76] },
  { jobs: ["MCH"], key: "BIOBLASTER", id: 16499, unlock: [58, 72] },
  { jobs: ["MCH"], key: "EXCAVATOR", id: 36981, unlock: [90, 96] },
  { jobs: ["DNC"], key: "TECHNICAL_STEP", id: 15998, falloff: [0.75, undefined] },
  { jobs: ["DNC"], key: "FAN_DANCE_II", id: 16008, unlock: [30, 50] },
  { jobs: ["PCT"], key: "COMET_IN_BLACK", id: 34663, falloff: [0.6, 0.65] },
  { jobs: ["PCT"], key: "RETRIBUTION_OF_THE_MADEEN", id: 34677, unlock: [30, 96] },
  { jobs: ["PCT"], key: "LIVING_MUSE", id: 35347, falloff: [0.7, undefined] },
];

const potencyRows = [
  { job: "WAR", id: 7387, levels: [70, 80, 90], fields: { base: [420, 400] } },
  { job: "SCH", id: 17870, levels: [70], fields: { base: [200, 180] } },
  { job: "MNK", id: 25769, levels: [90], fields: { base: [1500, 1400] } },
  { job: "DRG", id: 75, levels: [70], fields: { base: [200, 170] } },
  { job: "DRG", id: 87, levels: [70], fields: { combo: [220, 210] } },
  { job: "DRG", id: 25772, levels: [90], fields: {
    base: [140, 100], combo: [300, 260], positional: [180, 140], comboPositional: [340, 300],
  } },
  { job: "BRD", id: 25784, levels: [90], fields: { base: [600, 700] } },
];

function checkedReplacement(identity, field, source, [expected, value]) {
  if (source !== expected) {
    throw new Error(`${identity} 的上游 ${field} 应为 ${expected}，实际为 ${source}，请重新核对客户端修正。`);
  }
  return value;
}

export function createClientCorrections() {
  const actions = new Map(actionRows.flatMap((row) => row.jobs.map((job) => [`${job}/${row.key}`, row])));
  const potencies = new Map(potencyRows.flatMap((row) => row.levels.map((level) => [`${row.job}/${row.id}/${level}`, row.fields])));
  return {
    correctAction(job, id, registration) {
      const identity = `${job}/${registration.key}`;
      const row = actions.get(identity);
      if (!row) return { id, registration };

      const actionId = checkedReplacement(identity, "Action ID", id, [row.id, row.clientId ?? row.id]);
      const unlockLevel = row.unlock
        ? checkedReplacement(identity, "解锁等级", registration.unlockLevel, row.unlock)
        : registration.unlockLevel;
      const params = row.falloff
        ? { ...registration.params, falloff: checkedReplacement(identity, "目标衰减", registration.params.falloff, row.falloff) }
        : registration.params;
      actions.delete(identity);
      return { id: actionId, registration: { ...registration, unlockLevel, params } };
    },
    correctPotency(job, id, level, variant) {
      const identity = `${job}/${id}/${level}`;
      const fields = potencies.get(identity);
      if (!fields) return variant;

      const corrected = { ...variant };
      for (const [field, values] of Object.entries(fields)) {
        corrected[field] = checkedReplacement(identity, field, variant[field], values);
      }
      potencies.delete(identity);
      return corrected;
    },
    assertComplete() {
      const missing = [...actions.keys(), ...potencies.keys()];
      if (missing.length) throw new Error(`以下客户端修正未匹配上游技能或同步档位：${missing.join("、")}。`);
    },
  };
}

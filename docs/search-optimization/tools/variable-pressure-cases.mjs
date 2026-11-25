const paladinPair = { jobId: "PLD", minItemLevel: 750, maxItemLevel: 795, gcdChoices: [2.47, 2.50] };
const equipmentDefaults = { excludedSources: [], excludedGearIds: [], forcedGear: {} };

const inputs = [
  ["pld-pair-dps", "骑士双档 DPS 对照", { ...paladinPair, objective: "dps" }],
  ["pld-pair-damage", "骑士双档伤害期望对照", { ...paladinPair, objective: "damage" }],
  ["brd-free", "吟游诗人宽域不限 GCD", {
    jobId: "BRD", minItemLevel: 715, maxItemLevel: 795, objective: "dps",
  }],
  ["pld375-dense", "骑士低品级同步、连续多档与减伤下限", {
    jobId: "PLD", minItemLevel: 350, maxItemLevel: 415, objective: "damage",
    sync: { kind: "itemLevel", value: 375 }, gcdChoices: [2.47, 2.48, 2.49, 2.50], toughnessMinPercent: 15,
  }],
  ["gnb405-sparse", "绝枪战士低品级同步、离散多档与坚韧下限", {
    jobId: "GNB", minItemLevel: 350, maxItemLevel: 480, objective: "damage",
    sync: { kind: "itemLevel", value: 405 }, gcdChoices: [2.45, 2.47, 2.50], minTenacity: 1050,
  }],
  ["gnb625-free", "绝枪战士同步、坚韧下限与不限 GCD", {
    jobId: "GNB", minItemLevel: 580, maxItemLevel: 655, objective: "damage",
    sync: { kind: "itemLevel", value: 625 }, minTenacity: 1750,
  }],
  ["war785-max", "战士高品级同步、多档与最高坚韧", {
    jobId: "WAR", minItemLevel: 715, maxItemLevel: 795, objective: "damage",
    sync: { kind: "itemLevel", value: 785 }, gcdChoices: [2.46, 2.47, 2.48, 2.49, 2.50], maximizeTenacity: true,
  }],
  ["war-free-max", "战士不限 GCD 与最高坚韧", {
    jobId: "WAR", minItemLevel: 750, maxItemLevel: 795, objective: "damage", maximizeTenacity: true,
  }],
  ["whm785-dense", "白魔法师高品级同步与连续咏速档", {
    jobId: "WHM", minItemLevel: 715, maxItemLevel: 795, objective: "damage",
    sync: { kind: "itemLevel", value: 785 }, gcdChoices: [2.41, 2.42, 2.43, 2.44, 2.45, 2.46, 2.47],
  }],
  ["vpr735-sparse", "蝰蛇剑士同步与离散职业 GCD 档", {
    jobId: "VPR", minItemLevel: 715, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 735 }, gcdChoices: [2.04, 2.08, 2.12, 2.50],
  }],
  ["blm80-relic", "黑魔法师仅等级同步、多档与义军武器自由分配", {
    jobId: "BLM", minItemLevel: 500, maxItemLevel: 535, objective: "damage",
    sync: { kind: "jobLevel", value: 80 }, gcdChoices: [2.43, 2.45, 2.47], forcedGear: { weapon: 33471 },
  }],
  ["war-catalog-free", "战士完整品级范围与不限 GCD", {
    jobId: "WAR", minItemLevel: 90, maxItemLevel: 795, objective: "dps",
  }],
  ["rdm665-speed-window", "赤魔法师同步与咏速范围", {
    jobId: "RDM", minItemLevel: 580, maxItemLevel: 695, objective: "dps",
    sync: { kind: "itemLevel", value: 665 }, speedMin: 940, speedMax: 1310,
  }],
  ["pld550-ten-speed", "骑士宽域同步、技速与坚韧下限", {
    jobId: "PLD", minItemLevel: 430, maxItemLevel: 795, objective: "damage",
    sync: { kind: "itemLevel", value: 550 }, speedMin: 570, minTenacity: 1220,
  }],
  ["pld595-disjoint-ten", "骑士同步 595、非连续双档与坚韧下限", {
    jobId: "PLD", minItemLevel: 515, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 595 }, gcdChoices: [2.43, 2.48], minTenacity: 1580,
  }],
  ["pld585-disjoint-ten-control", "骑士同步 585、非连续双档与坚韧下限，高压力对照", {
    jobId: "PLD", minItemLevel: 505, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 585 }, gcdChoices: [2.42, 2.48], minTenacity: 1490,
  }],
  ["pld645-disjoint-ten", "骑士同步 645、非连续双档与坚韧下限", {
    jobId: "PLD", minItemLevel: 570, maxItemLevel: 775, objective: "damage",
    sync: { kind: "itemLevel", value: 645 }, gcdChoices: [2.40, 2.47], minTenacity: 1780,
  }],
  ["drk555-disjoint-ten-control", "暗黑骑士同步 555、非连续双档与坚韧下限，高压力对照", {
    jobId: "DRK", minItemLevel: 480, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 555 }, gcdChoices: [2.43, 2.49], minTenacity: 1320,
  }],
  ["gnb710-raw-speed-window", "绝枪战士同步 710、技速范围与坚韧下限", {
    jobId: "GNB", minItemLevel: 595, maxItemLevel: 795, objective: "damage",
    sync: { kind: "itemLevel", value: 710 }, speedMin: 790, speedMax: 1150, minTenacity: 2020,
  }],
  ["war-i765-speed-ten2750", "战士同步 765，选装 715–795，技速 528–1049，面板坚韧至少 2750", {
    ...equipmentDefaults, jobId: "WAR", minItemLevel: 715, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 765 }, speedMin: 528, speedMax: 1049, minTenacity: 2750,
  }],
  ["pld-i345-multi-p15", "骑士同步 345，选装 320–795，四个离散 GCD 档位，最低减伤 15%", {
    ...equipmentDefaults, jobId: "PLD", minItemLevel: 320, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 345 }, gcdChoices: [2.42, 2.44, 2.46, 2.48], toughnessMinPercent: 15,
  }],
  ["drk-i790-any-ten2900", "暗黑骑士同步 790，选装 760–790，不限 GCD，面板坚韧至少 2900", {
    ...equipmentDefaults, jobId: "DRK", minItemLevel: 760, maxItemLevel: 790, objective: "dps",
    sync: { kind: "itemLevel", value: 790 }, minTenacity: 2900,
  }],
  ["brd-i795-speed", "吟游诗人同步 795，选装 765–795，技速 1982–2067", {
    ...equipmentDefaults, jobId: "BRD", minItemLevel: 765, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 795 }, speedMin: 1982, speedMax: 2067,
  }],
  ["gnb705-window", "绝枪战士同步 705，选装 590–795，技速 820–1120，面板坚韧至少 1940，伤害期望", {
    jobId: "GNB", minItemLevel: 590, maxItemLevel: 795, objective: "damage",
    sync: { kind: "itemLevel", value: 705 }, speedMin: 820, speedMax: 1120, minTenacity: 1940,
  }],
  ["drk-615-window-ten1590", "暗黑骑士同步 615，选装 535–785，技速 640–1070，面板坚韧至少 1590", {
    ...equipmentDefaults, jobId: "DRK", minItemLevel: 535, maxItemLevel: 785, objective: "dps",
    sync: { kind: "itemLevel", value: 615 }, speedMin: 640, speedMax: 1070, minTenacity: 1590,
  }],
  ["pld-i345-speed550-980-ten715", "骑士同步 345，选装 90–795，技速 550–980，面板坚韧至少 715", {
    ...equipmentDefaults, jobId: "PLD", minItemLevel: 90, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 345 }, speedMin: 550, speedMax: 980, minTenacity: 715,
  }],
  ["pld-i535-any-ten1480-relics", "骑士同步 535，选装 90–535，不限 GCD，面板坚韧至少 1480，义军主手和盾牌自动分配", {
    ...equipmentDefaults, jobId: "PLD", minItemLevel: 90, maxItemLevel: 535, objective: "dps",
    sync: { kind: "itemLevel", value: 535 }, minTenacity: 1480, forcedGear: { weapon: 33462, offhand: 33479 },
  }],
  ["drk-i795-speed3265-3274-ten2550", "暗黑骑士红焰之民，同步 795，选装 90–795，技速 3265–3274，面板坚韧至少 2550", {
    ...equipmentDefaults, jobId: "DRK", minItemLevel: 90, maxItemLevel: 795, objective: "damage", clanIndex: 9,
    sync: { kind: "itemLevel", value: 795 }, speedMin: 3265, speedMax: 3274, minTenacity: 2550,
  }],
  ["gnb-i795-speed3349-3368-ten2850", "绝枪战士同步 795，选装 90–795，技速 3349–3368，面板坚韧至少 2850", {
    ...equipmentDefaults, jobId: "GNB", minItemLevel: 90, maxItemLevel: 795, objective: "dps", clanIndex: 11,
    sync: { kind: "itemLevel", value: 795 }, speedMin: 3349, speedMax: 3368, minTenacity: 2850,
  }],
  ["drk-i790-speed3171-3187-ten2510", "暗黑骑士同步 790，选装 90–795，技速 3171–3187 跨两个档位，面板坚韧至少 2510", {
    ...equipmentDefaults, jobId: "DRK", minItemLevel: 90, maxItemLevel: 795, objective: "dps", clanIndex: 9,
    sync: { kind: "itemLevel", value: 790 }, speedMin: 3171, speedMax: 3187, minTenacity: 2510,
  }],
  ["war-i785-speed2916-2928-ten2580", "战士同步 785，选装 100–795，技速 2916–2928 跨两个档位，面板坚韧至少 2580", {
    ...equipmentDefaults, jobId: "WAR", minItemLevel: 100, maxItemLevel: 795, objective: "dps", clanIndex: 4,
    sync: { kind: "itemLevel", value: 785 }, speedMin: 2916, speedMax: 2928, minTenacity: 2580,
  }],
  ["war-unsynced-speed1848-1902-max-tenacity", "战士无同步，选装 90–795，技速 1848–1902，最高坚韧", {
    ...equipmentDefaults, jobId: "WAR", minItemLevel: 90, maxItemLevel: 795, objective: "damage",
    speedMin: 1848, speedMax: 1902, maximizeTenacity: true,
  }],
  ["gnb-lv90-gcd236-241-246-max-tenacity", "绝枪战士仅等级 90 同步，选装 320–795，离散三档，最高坚韧", {
    ...equipmentDefaults, jobId: "GNB", minItemLevel: 320, maxItemLevel: 795, objective: "dps",
    sync: { kind: "jobLevel", value: 90 }, gcdChoices: [2.36, 2.41, 2.46], maximizeTenacity: true,
  }],
  ["drk-i795-gcd216-218-ten2550", "暗黑骑士红焰之民，同步 795，选装 90–795，GCD 2.16 或 2.18，面板坚韧至少 2550", {
    ...equipmentDefaults, jobId: "DRK", minItemLevel: 90, maxItemLevel: 795, objective: "dps", clanIndex: 9,
    sync: { kind: "itemLevel", value: 795 }, gcdChoices: [2.16, 2.18], minTenacity: 2550,
  }],
  ["pld-i535-speed1950-1980-max-tenacity-relics", "骑士同步 535，选装 90–535，双义军自动分配，技速 1950–1980，最高坚韧", {
    ...equipmentDefaults, jobId: "PLD", minItemLevel: 90, maxItemLevel: 535, objective: "damage",
    sync: { kind: "itemLevel", value: 535 }, speedMin: 1950, speedMax: 1980, maximizeTenacity: true,
    forcedGear: { weapon: 33462, offhand: 33479 },
  }],
  ["gnb-i795-speed3265-3349-max-tenacity", "绝枪战士同步 795，选装 90–795，技速 3265–3349，最高坚韧", {
    ...equipmentDefaults, jobId: "GNB", minItemLevel: 90, maxItemLevel: 795, objective: "damage",
    sync: { kind: "itemLevel", value: 795 }, speedMin: 3265, speedMax: 3349, maximizeTenacity: true,
  }],
  ["blu-lv80-sps1633-1641", "青魔法师仅等级 80 同步，选装 90–795，咏速 1633–1641，伤害期望", {
    ...equipmentDefaults, jobId: "BLU", minItemLevel: 90, maxItemLevel: 795, objective: "damage",
    sync: { kind: "jobLevel", value: 80 }, speedMin: 1633, speedMax: 1641,
  }],
  ["war-i375-six-gcd-ten860-no-pewter", "战士同步 375，选装 90–795，六个离散 GCD 档位，面板坚韧至少 860，排除白镴御敌指环", {
    ...equipmentDefaults, jobId: "WAR", minItemLevel: 90, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 375 }, gcdChoices: [2.27, 2.32, 2.38, 2.42, 2.48, 2.50], minTenacity: 860,
    excludedGearIds: [34300],
  }],
  ["gnb-i480-speed550-980-ten1270", "绝枪战士同步 480，选装 90–795，技速 550–980，面板坚韧至少 1270", {
    ...equipmentDefaults, jobId: "GNB", minItemLevel: 90, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 480 }, speedMin: 550, speedMax: 980, minTenacity: 1270,
  }],
  ["pld-i535-speed550-980-ten1480", "骑士同步 535，选装 90–795，技速 550–980，面板坚韧至少 1480", {
    ...equipmentDefaults, jobId: "PLD", minItemLevel: 90, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 535 }, speedMin: 550, speedMax: 980, minTenacity: 1480,
  }],
];

export const VARIABLE_PRESSURE_CASES = inputs.map(([id, title, settings]) => {
  const singleConfig = { clanIndex: 0, maximizeTenacity: false, foodId: 0, ...settings };
  const { jobId, minItemLevel, maxItemLevel, sync, objective, gcdChoices, speedMin, speedMax } = singleConfig;
  const speedTag = gcdChoices !== undefined ? "gcd-constrained"
    : speedMin !== undefined || speedMax !== undefined ? "speed-constrained" : "gcd-unrestricted";
  return {
    id, title, singleConfig, variablePressure: true,
    jobs: [jobId], minItemLevel, maxItemLevel, objective,
    ...(sync?.kind === "itemLevel" && { syncLevel: sync.value }),
    ...(sync?.kind === "jobLevel" && { syncJobLevel: sync.value }),
    commonSlots: [],
    foodStrategy: "independent",
    strategyTags: ["single", "job-count-1", "stress", speedTag, sync ? "sync" : "unsynced", `objective-${objective}`],
  };
});

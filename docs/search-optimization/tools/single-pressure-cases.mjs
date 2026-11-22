import { MIP_CASES } from "./mip-acceptance-cases.mjs";

export function singleCase(id, title, settings, coverage = "stress") {
  const singleConfig = { clanIndex: 0, maximizeTenacity: false, foodId: 0, ...settings };
  const { jobId, minItemLevel, maxItemLevel, sync, objective } = singleConfig;
  if (singleConfig.gcdChoices?.length !== 1)
    throw new Error(`单职业压力场景必须指定一个 GCD 档位：${id}`);
  return {
    id,
    title,
    singleConfig,
    jobs: [jobId],
    minItemLevel,
    maxItemLevel,
    ...(sync?.kind === "itemLevel" ? { syncLevel: sync.value } : {}),
    ...(sync?.kind === "jobLevel" ? { syncJobLevel: sync.value } : {}),
    objective,
    commonSlots: [],
    foodStrategy: "independent",
    strategyTags: [
      "single", "job-count-1", coverage, "gcd-constrained",
      sync ? "sync" : "unsynced", `objective-${objective}`,
    ],
  };
}

const customB = MIP_CASES.find(({ id }) => id === "custom-b");

const archiveProductDefaults = {
  maxItemLevel: 795,
  objective: "damage",
  excludedGearIds: [],
  excludedSources: [],
  forcedGear: {},
};
const archiveProductPaladin = {
  ...archiveProductDefaults,
  jobId: "PLD", minItemLevel: 580, sync: { kind: "itemLevel", value: 605 }, gcdChoices: [2.45],
};
const archiveProductWarrior = {
  ...archiveProductDefaults,
  jobId: "WAR", minItemLevel: 350, sync: { kind: "itemLevel", value: 375 }, gcdChoices: [2.48],
};
const warriorSync345 = {
  ...archiveProductWarrior, sync: { kind: "itemLevel", value: 345 }, toughnessMinPercent: 15,
};
const warriorLevel80RawTenacity = {
  ...archiveProductDefaults,
  jobId: "WAR", minItemLevel: 450, gcdChoices: [2.47], objective: "dps", minTenacity: 900,
};
const warriorLevel100MaximumTenacity = {
  ...archiveProductDefaults,
  jobId: "WAR", minItemLevel: 715, gcdChoices: [2.47], maximizeTenacity: true,
};

export const SINGLE_PRESSURE_CASES = [
  singleCase("pld-unsynced-wide-gcd", "骑士宽装备范围，固定技速档与独立盾牌，DPS", {
    jobId: "PLD", minItemLevel: 750, maxItemLevel: 795, objective: "dps", gcdChoices: [2.47],
  }),
  singleCase("war-unsynced-wide-gcd", "战士宽装备范围，固定技速档，伤害期望", {
    jobId: "WAR", minItemLevel: 750, maxItemLevel: 795, objective: "damage", gcdChoices: [2.47],
  }),
  singleCase("pld-unsynced-slowest-gcd", "骑士宽装备范围，基础技速上限与独立盾牌，伤害期望", {
    jobId: "PLD", minItemLevel: 750, maxItemLevel: 795, objective: "damage", gcdChoices: [2.50],
  }),
  singleCase("brd-unsynced-wide-gcd", "吟游诗人跨多套禁断装备，较快技速档，DPS", {
    jobId: "BRD", minItemLevel: 715, maxItemLevel: 795, objective: "dps", gcdChoices: [2.32],
  }),
  singleCase("war-unsynced-max-tenacity", "战士宽装备范围，先求最高坚韧，再优化伤害期望", {
    jobId: "WAR", minItemLevel: 750, maxItemLevel: 795, objective: "damage",
    gcdChoices: [2.50], maximizeTenacity: true,
  }),
  singleCase("whm-sync785-wide-gcd", "白魔法师高品级同步，保留较多镶嵌方案与固定咏速档，伤害期望", {
    jobId: "WHM", minItemLevel: 715, maxItemLevel: 795, objective: "damage",
    sync: { kind: "itemLevel", value: 785 }, gcdChoices: [2.43],
  }),
  singleCase("vpr-sync735-wide-gcd", "蝰蛇剑士宽装备范围，较低品级同步与职业 GCD 修正，DPS", {
    jobId: "VPR", minItemLevel: 715, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 735 }, gcdChoices: [2.08],
  }),
  singleCase("sam-unsynced-wide-gcd", "武士宽装备范围，受职业 GCD 修正与固定技速档，伤害期望", {
    jobId: "SAM", minItemLevel: 750, maxItemLevel: 795, objective: "damage", gcdChoices: [2.14],
  }),
  singleCase("war-unsynced-catalog-gcd", "战士从 90 品级开始，跨多个装备世代与武器类型，DPS", {
    jobId: "WAR", minItemLevel: 90, maxItemLevel: 795, objective: "dps", gcdChoices: [2.48],
  }),
  singleCase("blm-unsynced-relic-era", "黑魔法师 500–535 装备范围，义军武器参与自动选择，伤害期望", {
    jobId: "BLM", minItemLevel: 500, maxItemLevel: 535, objective: "damage", gcdChoices: [2.45],
  }),
  singleCase("blm-level80-resistance", "黑魔法师等级 80 同步，锁定义军武器物品并优化整数分配，固定 GCD", {
    jobId: "BLM", minItemLevel: 500, maxItemLevel: 535, objective: "damage",
    sync: { kind: "jobLevel", value: 80 }, gcdChoices: [2.45], forcedGear: { weapon: 33471 },
  }),
  singleCase("rdm-level90-manderville", "赤魔法师等级 90 同步，曼德维尔武器参数参与自动选择，伤害期望", {
    jobId: "RDM", minItemLevel: 600, maxItemLevel: 665, objective: "damage",
    sync: { kind: "jobLevel", value: 90 }, gcdChoices: [2.42],
  }),
  singleCase("custom-b", customB.title, {
    jobId: "BLM", minItemLevel: customB.minItemLevel, maxItemLevel: customB.maxItemLevel, objective: customB.objective,
    sync: { kind: "itemLevel", value: customB.syncLevel }, ...customB.jobConstraints.BLM,
  }),
  singleCase("archive-product-p10", "P10 产品宽域，骑士同步 605，固定 GCD 2.45，最低减伤 10%", {
    ...archiveProductPaladin, toughnessMinPercent: 10,
  }),
  singleCase("archive-product-p15", "P15 产品宽域，骑士同步 605，固定 GCD 2.45，最低减伤 15%", {
    ...archiveProductPaladin, toughnessMinPercent: 15,
  }),
  singleCase("archive-product-w15", "W15 产品宽域，战士同步 375，固定 GCD 2.48，最低减伤 15%", {
    ...archiveProductWarrior, toughnessMinPercent: 15,
  }),
  singleCase("archive-product-w10", "W10 产品宽域，战士同步 375，固定 GCD 2.48，最低减伤 10%", {
    ...archiveProductWarrior, toughnessMinPercent: 10,
  }),
  singleCase("archive-product-n20", "N20 产品宽域，战士同步 375，固定 GCD 2.50，最低减伤 20%", {
    ...archiveProductWarrior, gcdChoices: [2.50], toughnessMinPercent: 20,
  }),
  singleCase("pld-sync130-wide-tenacity20", "骑士同步 130 宽域，固定 GCD 2.48，最低减伤 20%", {
    ...archiveProductDefaults, jobId: "PLD", minItemLevel: 100, sync: { kind: "itemLevel", value: 130 },
    gcdChoices: [2.48], toughnessMinPercent: 20,
  }, "control"),
  singleCase("war-sync275-wide-tenacity20", "战士同步 275 宽域，固定 GCD 2.48，最低减伤 20%", {
    ...archiveProductDefaults, jobId: "WAR", minItemLevel: 240, sync: { kind: "itemLevel", value: 275 },
    gcdChoices: [2.48], toughnessMinPercent: 20,
  }, "control"),
  singleCase("war-sync345-melded-tenacity15", "战士同步 345，选装 320–795，固定 GCD 2.48，最低减伤 15%", {
    ...warriorSync345, minItemLevel: 320,
  }),
  singleCase("war-sync345-wide-tenacity", "战士同步 345，选装下限改为 350，同条件范围对照", {
    ...warriorSync345,
  }, "control"),
  singleCase("pld-345-320-795-246-p15", "骑士同步 345，选装 320–795，GCD 2.46，最低减伤 15%", {
    ...archiveProductDefaults, jobId: "PLD", minItemLevel: 320,
    sync: { kind: "itemLevel", value: 345 }, gcdChoices: [2.46], toughnessMinPercent: 15,
  }),
  singleCase("war-sync375-medium-tenacity", "与 W15 同条件，搜索品级上限改为 415", {
    ...archiveProductWarrior, maxItemLevel: 415, toughnessMinPercent: 15,
  }),
  singleCase("pld-sync375-medium-tenacity", "骑士同步 375，选装 350–415，GCD 2.48，最低减伤 15%", {
    ...archiveProductWarrior, jobId: "PLD", maxItemLevel: 415, toughnessMinPercent: 15,
  }),
  singleCase("pld-sync375-medium-tenacity-fixed-food", "同步 375 的骑士只把食物改为焦糖爆米花", {
    ...archiveProductWarrior, jobId: "PLD", maxItemLevel: 415, toughnessMinPercent: 15, foodId: 49240,
  }),
  singleCase("drk-375-320-415-p14-5", "暗黑骑士同步 375，选装 320–415，GCD 2.46，最低减伤 14.5%，DPS", {
    ...archiveProductDefaults, jobId: "DRK", minItemLevel: 320, maxItemLevel: 415, objective: "dps",
    sync: { kind: "itemLevel", value: 375 }, gcdChoices: [2.46], toughnessMinPercent: 14.5,
  }),
  singleCase("gnb-405-350-480-ten1050", "绝枪战士同步 405，选装 350–480，GCD 2.47，面板坚韧至少 1050", {
    ...archiveProductDefaults, jobId: "GNB", minItemLevel: 350, maxItemLevel: 480,
    sync: { kind: "itemLevel", value: 405 }, gcdChoices: [2.47], minTenacity: 1050,
  }),
  singleCase("gnb-420-350-795-245-ten1000", "绝枪战士同步 420，选装 350–795，GCD 2.45，面板坚韧至少 1000，DPS", {
    ...archiveProductDefaults, jobId: "GNB", minItemLevel: 350, objective: "dps",
    sync: { kind: "itemLevel", value: 420 }, gcdChoices: [2.45], minTenacity: 1000,
  }),
  singleCase("war-sync475-wide-integer-tenacity", "战士同步 475，固定 GCD 2.47 与原始坚韧下限，DPS", {
    ...warriorLevel80RawTenacity, sync: { kind: "itemLevel", value: 475 },
  }),
  singleCase("drk-510-420-795-245-ten1235", "暗黑骑士同步 510，选装 420–795，GCD 2.45，面板坚韧至少 1235，DPS", {
    ...archiveProductDefaults, jobId: "DRK", minItemLevel: 420, objective: "dps",
    sync: { kind: "itemLevel", value: 510 }, gcdChoices: [2.45], minTenacity: 1235,
  }),
  singleCase("war-sync530-wide-integer-tenacity", "与同步 475 的战士宽域只改变同步品级", {
    ...warriorLevel80RawTenacity, sync: { kind: "itemLevel", value: 530 },
  }),
  singleCase("drk-555-480-795-243-ten1320", "暗黑骑士同步 555，选装 480–795，GCD 2.43，面板坚韧至少 1320，DPS", {
    jobId: "DRK", minItemLevel: 480, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 555 }, gcdChoices: [2.43], minTenacity: 1320,
  }),
  singleCase("pld-585-505-795-242-ten1490", "骑士同步 585，选装 505–795，GCD 2.42，面板坚韧至少 1490，DPS", {
    jobId: "PLD", minItemLevel: 505, maxItemLevel: 795, objective: "dps",
    sync: { kind: "itemLevel", value: 585 }, gcdChoices: [2.42], minTenacity: 1490,
  }),
  singleCase("pld-sync605-fixed-food-integer-tenacity", "骑士同步 605，固定圆蛤羹及等价原始坚韧门槛，DPS", {
    ...archiveProductPaladin, objective: "dps", foodId: 49248, minTenacity: 1825,
  }, "control"),
  singleCase("gnb-625-580-655-ten1750", "绝枪战士同步 625，选装 580–655，GCD 2.44，面板坚韧至少 1750", {
    ...archiveProductDefaults, jobId: "GNB", minItemLevel: 580, maxItemLevel: 655,
    sync: { kind: "itemLevel", value: 625 }, gcdChoices: [2.44], minTenacity: 1750,
  }),
  singleCase("pld-sync635-wide-tenacity", "与 P15 同条件，只将同步品级改为 635", {
    ...archiveProductPaladin, sync: { kind: "itemLevel", value: 635 }, toughnessMinPercent: 15,
  }),
  singleCase("pld-645-570-775-247-ten1780", "骑士同步 645，选装 570–775，GCD 2.47，面板坚韧至少 1780，伤害期望", {
    jobId: "PLD", minItemLevel: 570, maxItemLevel: 775, objective: "damage",
    sync: { kind: "itemLevel", value: 645 }, gcdChoices: [2.47], minTenacity: 1780,
  }),
  singleCase("repair-mch-655-540-795-235", "机工士同步 655，选装 540–795，GCD 2.35，DPS", {
    ...archiveProductDefaults, jobId: "MCH", minItemLevel: 540, objective: "dps",
    sync: { kind: "itemLevel", value: 655 }, gcdChoices: [2.35],
  }),
  singleCase("pld-sync660-wide-tenacity", "与 P15 同条件，只将同步品级改为 660", {
    ...archiveProductPaladin, sync: { kind: "itemLevel", value: 660 }, toughnessMinPercent: 15,
  }),
  singleCase("pld-680-540-795-244-ten2100", "骑士同步 680，选装 540–795，GCD 2.44，面板坚韧至少 2100", {
    ...archiveProductDefaults, jobId: "PLD", minItemLevel: 540,
    sync: { kind: "itemLevel", value: 680 }, gcdChoices: [2.44], minTenacity: 2100,
  }),
  singleCase("war-sync765-wide-max-tenacity", "战士同步 765，固定 GCD 2.47，求最高坚韧后优化伤害", {
    ...warriorLevel100MaximumTenacity, sync: { kind: "itemLevel", value: 765 },
  }),
  singleCase("war-sync785-wide-max-tenacity", "与同步 765 最高坚韧案只改变同步品级", {
    ...warriorLevel100MaximumTenacity, sync: { kind: "itemLevel", value: 785 },
  }),
  singleCase("gnb-sync785-medium-integer-tenacity", "绝枪战士同步 785，原始坚韧下限与非默认族群，DPS", {
    ...archiveProductDefaults, jobId: "GNB", minItemLevel: 740, sync: { kind: "itemLevel", value: 785 },
    gcdChoices: [2.45], objective: "dps", minTenacity: 1800, clanIndex: 9,
  }),
  singleCase("pld-i795-fixed-ten2800", "骑士同步 795，选装 90–795，GCD 2.43，面板坚韧至少 2800", {
    ...archiveProductDefaults, jobId: "PLD", minItemLevel: 90, sync: { kind: "itemLevel", value: 795 },
    gcdChoices: [2.43], minTenacity: 2800,
  }),
  singleCase("pld-i535-auto-relic-fixed-p15", "骑士同步 535，选装 90–795，GCD 2.47，最低减伤 15%，只锁定义军主手", {
    ...archiveProductDefaults, jobId: "PLD", minItemLevel: 90, sync: { kind: "itemLevel", value: 535 },
    gcdChoices: [2.47], toughnessMinPercent: 15, forcedGear: { weapon: 33462 },
  }),
  singleCase("drk-i795-gcd217-ten2550-hellsguard", "暗黑骑士鲁加族红焰之民，同步 795，选装 90–795，GCD 2.17，面板坚韧至少 2550", {
    ...archiveProductDefaults, jobId: "DRK", minItemLevel: 90, sync: { kind: "itemLevel", value: 795 },
    gcdChoices: [2.17], minTenacity: 2550, clanIndex: 9,
  }),
  singleCase("drk-i785-gcd219-ten2450", "暗黑骑士同步 785，选装 90–795，GCD 2.19，面板坚韧至少 2450", {
    ...archiveProductDefaults, jobId: "DRK", minItemLevel: 90, sync: { kind: "itemLevel", value: 785 },
    gcdChoices: [2.19], minTenacity: 2450, clanIndex: 3,
  }),
  singleCase("gnb-i795-gcd223-ten2550", "绝枪战士同步 795，选装 90–795，GCD 2.23，面板坚韧至少 2550", {
    ...archiveProductDefaults, jobId: "GNB", minItemLevel: 90, sync: { kind: "itemLevel", value: 795 },
    gcdChoices: [2.23], minTenacity: 2550, clanIndex: 11,
  }),
];

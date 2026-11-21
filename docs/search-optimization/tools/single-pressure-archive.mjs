import { singleCase } from "./single-pressure-cases.mjs";

const archiveSha256 = "dc702f726f359fba550b000c125b46e7fa29b94fe893104755ccf5d6a01dfe38";
const dataSha256 = "1207891e70a28006357c32cb21bc0672e95899d14e2777eae1a80e61e81952ec";
const archiveName = "配装器同条件耗时对比证据-20261103.zip";
const tankFoodIds = [49239, 49240, 49245, 49246, 49247, 49248];
const war350Equipment = {
  jobId: "WAR", minItemLevel: 350, maxItemLevel: 375, sync: { kind: "itemLevel", value: 375 },
  excludedGearIds: [21323, 21337, 21338, 21339, 21340, 21341, 21379, 21384, 21389, 21394],
};

function archiveTankCase(sourceName, title, settings, fixtureSha256, numerator) {
  const item = singleCase(`archive-${sourceName.toLowerCase()}`, title, { objective: "damage", ...settings });
  return {
    ...item,
    pressureFoodIds: tankFoodIds,
    archiveExpectedObjective: { numerator, denominator: "1" },
    baselineEvidence: {
      record: `${archiveName}/comparison/${sourceName}.result.json`,
      archiveSha256,
      fixture: `archived-inputs/${sourceName}.json`,
      fixtureSha256,
      dataSha256,
    },
  };
}

export const ARCHIVED_SINGLE_PRESSURE_CASES = [
  archiveTankCase("P15", "归档 P15，骑士同步 605，GCD 2.45，最低减伤 15%", {
    jobId: "PLD", minItemLevel: 580, maxItemLevel: 605, sync: { kind: "itemLevel", value: 605 },
    gcdChoices: [2.45], toughnessMinPercent: 15,
    excludedGearIds: [35095, 35114, 35115, 35116, 35117, 35118, 35119, 35150, 35155, 35160, 35165],
  }, "d5f22a79e0cb26f93c67fa9785b5cf064b5940701062d287add48c8385a9fe55", "841184911393486732800"),
  archiveTankCase("N20", "归档 N20，战士同步 375，GCD 2.50，最低减伤 20%", {
    ...war350Equipment, gcdChoices: [2.50], toughnessMinPercent: 20,
  }, "52bd9e7f0c5b7d91176fc0a6e1e59c8777a53e35ffa76f88e4dc07861a00f0dc", "312600630130453463040"),
  archiveTankCase("W15", "归档 W15，战士同步 375，GCD 2.48，最低减伤 15%", {
    ...war350Equipment, gcdChoices: [2.48], toughnessMinPercent: 15,
  }, "f3c754508ba46fef2d31d0da0314badca7479595bb8b171fb571b5aeab874467", "314382895655983372800"),
];

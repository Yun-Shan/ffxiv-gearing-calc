import { describe, expect, it, vi } from "vitest";
import {
  fflogsFightPlayers, normalizeFflogsTimeline, parseFflogsReport, parseFflogsReportReference,
  readFflogsFightEvents,
} from "./report";

const reportCode = "AbCDef1234567890";
const report = parseFflogsReport({
  data: {
    reportData: {
      report: {
        code: reportCode, revision: 1, startTime: 1_600_000_000_000,
        fights: [{
          id: 3, name: "Test fight", encounterID: 1079, startTime: 100, endTime: 10_000,
          combatTime: 9_000, friendlyPlayers: [11, 12, 13], enemyNPCs: [{ id: 21 }],
        }],
        masterData: {
          actors: [
            { id: 11, gameID: 1000011, name: "Player", type: "Player", subType: "Scholar" },
            { id: 12, gameID: 1000012, name: "Partner", type: "Player", subType: "Dancer" },
            { id: 13, gameID: 1000013, name: "Limit Break", type: "Player", subType: "LimitBreak" },
            { id: 14, gameID: 10004, name: "Pet", type: "Pet", petOwner: 11 },
            { id: 15, gameID: 10005, name: "Nested pet", type: "Pet", petOwner: 14 },
            { id: 16, gameID: 10004, name: "Unrelated pet", type: "Pet", petOwner: 12 },
            { id: 21, gameID: 3560, name: "Boss", type: "NPC" },
          ],
          abilities: [{ gameID: 16540, name: "Biolysis" }],
        },
      },
    },
  },
});

const page = (data: unknown[], nextPageTimestamp: number | null) => ({
  reportData: { report: { revision: 1, events: { data, nextPageTimestamp } } },
});

describe("FFLogs report links", () => {
  it("accepts report codes and preserves fight/player selections in real link variants", () => {
    expect(parseFflogsReportReference(reportCode)).toEqual({ reportCode });
    expect(parseFflogsReportReference(
      "https://ja.fflogs.com/reports/" + reportCode + "?fight=12#fight=3&source=11",
    )).toEqual({ reportCode, fightId: 3, actorId: 11 });
    expect(parseFflogsReportReference("https://www.fflogs.com/reports/" + reportCode + "#fight=last"))
      .toMatchObject({ reportCode, fightId: "last" });
    expect(parseFflogsReportReference("https://www.fflogs.com/reports/" + reportCode + "#fight=9junk&source=-1"))
      .toEqual({ reportCode, fightId: undefined, actorId: undefined });
  });

  it.each([
    "https://www.fflogs.com.example.com/reports/",
    "http://www.fflogs.com/reports/",
    "https://user@example.com/reports/",
    "https://www.fflogs.com/other/",
  ])("rejects URLs outside the report origin/path %s", (prefix) => {
    expect(() => parseFflogsReportReference(prefix + reportCode)).toThrow(/报告链接/);
  });
});

describe("FFLogs opening Damnation counterattack", () => {
  const warriorReport: typeof report = {
    ...report,
    actors: report.actors.map((actor) => actor.id === 11 ? { ...actor, jobId: "WAR", subType: "Warrior" } :
      actor.id === 21 ? { ...actor, gameId: 17819 } : actor),
  };
  const attack = { abilityGameID: 40116, packetID: 40425 };
  const swing = { ...attack, type: "cast", timestamp: 1693, sourceID: 21, targetID: 11, melee: true };
  const confirmation = { ...attack, type: "calculateddamage", timestamp: 1693, sourceID: 11, targetID: 21 };
  const hit = { ...confirmation, type: "damage", timestamp: 2528 };
  const status = { type: "applybuff", timestamp: 1730, sourceID: 11, targetID: 11, abilityGameID: 1003832, duration: 10810 };

  it("keeps the owned hit and its snapshot under the verified retaliation ID", () => {
    const normal = { ...confirmation, abilityGameID: 1003832, packetID: 40458, timestamp: 4713 };
    const timeline = normalizeFflogsTimeline(warriorReport, 3, 11, [
      swing, confirmation, status, hit,
      { ...swing, type: "damage", timestamp: 2528 },
      { ...swing, packetID: 40458, timestamp: 4713 }, normal,
      { ...normal, type: "damage", timestamp: 5513 },
    ]);
    expect(timeline.damage).toMatchObject([
      { abilityId: 1003832, packetId: 40425, sourceId: 11, targetId: 21, snapshotTime: 1693, snapshotOrder: 1 },
      { abilityId: 1003832, packetId: 40458, sourceId: 11, targetId: 21, snapshotTime: 4713 },
    ]);
    expect(timeline.damageConfirmations?.map((event) => event.abilityId)).toEqual([1003832, 1003832]);
    expect(timeline.statuses).toMatchObject([{ abilityId: 1003832, timestamp: 1730 }]);
    expect(timeline.casts).toEqual([]);
    expect(hit.abilityGameID).toBe(40116);
  });

  it.each([
    ["the triggering cast is absent", [confirmation, status]],
    ["the triggering cast is fake", [{ ...swing, fake: true }, confirmation, status]],
    ["the triggering cast is ambiguous", [swing, swing, confirmation, status]],
    ["the cast is in another packet", [{ ...swing, packetID: 40426 }, confirmation, status]],
    ["the cast is in another instance", [{ ...swing, sourceInstance: 2 }, confirmation, status]],
    ["the cast lacks melee evidence", [{ ...swing, melee: false }, confirmation, status]],
    ["the cast has a different snapshot time", [{ ...swing, timestamp: 1692 }, confirmation, status]],
    ["the outgoing confirmation is missing", [swing, status]],
    ["the outgoing confirmation is unpaired", [swing, { ...confirmation, unpaired: true }, status]],
    ["the outgoing confirmation is ambiguous", [swing, confirmation, confirmation, status]],
    ["the retaliation is already recorded", [swing, confirmation, { ...confirmation, abilityGameID: 1003832 }, status]],
    ["the opening status is absent", [swing, confirmation]],
    ["the status duration indicates an in-combat use", [swing, confirmation, { ...status, duration: 14900 }]],
    ["the status has an application packet", [swing, confirmation, { ...status, packetID: 40426 }]],
    ["the status comes from another actor", [swing, confirmation, { ...status, sourceID: 12 }]],
    ["the status is observed before the hit snapshot", [swing, confirmation, { ...status, timestamp: 1550 }]],
  ] as const)("preserves the original action when %s", (_test, evidence) => {
    const timeline = normalizeFflogsTimeline(warriorReport, 3, 11, [...evidence, hit]);
    expect(timeline.damage).toMatchObject([{ abilityId: 40116 }]);
  });

  it("preserves the alias when the packet already has a canonical hit without a confirmation", () => {
    const timeline = normalizeFflogsTimeline(warriorReport, 3, 11,
      [swing, confirmation, status, hit, { ...hit, abilityGameID: 1003832 }]);
    expect(timeline.damage.map((event) => event.abilityId)).toEqual([40116, 1003832]);
  });

  it("limits the ID correction to the verified encounter, boss, job and action", () => {
    const evidence = [swing, confirmation, status, hit];
    expect(normalizeFflogsTimeline(report, 3, 11, evidence).damage[0]?.abilityId).toBe(40116);
    const differentBoss = { ...warriorReport, actors: warriorReport.actors.map((actor) =>
      actor.id === 21 ? { ...actor, gameId: 3560 } : actor) };
    expect(normalizeFflogsTimeline(differentBoss, 3, 11, evidence).damage[0]?.abilityId).toBe(40116);
    const differentEncounter = { ...warriorReport, fights: report.fights.map((fight) => ({ ...fight, encounterId: 1085 })) };
    expect(normalizeFflogsTimeline(differentEncounter, 3, 11, evidence).damage[0]?.abilityId).toBe(40116);
    const unknown = evidence.map((event) => event.abilityGameID === 40116 ? { ...event, abilityGameID: 40117 } : event);
    expect(normalizeFflogsTimeline(warriorReport, 3, 11, unknown).damage[0]?.abilityId).toBe(40117);
  });
});

describe("FFLogs report events", () => {
  it("loads every page with the same fight boundary and official game-ID filter", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce(page([{ timestamp: 100 }], 350))
      .mockResolvedValueOnce(page([], 420))
      .mockResolvedValueOnce(page([{ timestamp: 420 }], null));
    await expect(readFflogsFightEvents({ query }, report, 3, undefined, [11])).resolves.toEqual([
      { timestamp: 100 }, { timestamp: 420 },
    ]);
    expect(query.mock.calls.map(([, variables]) => variables)).toEqual([100, 350, 420].map((startTime) => ({
      startTime, endTime: 10000, reportCode, fightId: 3,
      filterExpression: expect.stringContaining("source.id in (1000011,10004,10005)"),
    })));
    expect(query.mock.calls[0]![1]!.filterExpression).toContain("\"combatantinfo\"");
    expect(query.mock.calls[0]![1]!.filterExpression).toContain("\"cast\"");
    expect(query.mock.calls[0]![1]!.filterExpression).toContain("\"applydebuff\"");
    expect(query.mock.calls[0]![1]!.filterExpression).toContain(
      "(source.id in (1000011,10004,10005) or target.id in (1000011,10004,10005) or ability.id in (1221,1001221)) and type in ",
    );
    expect(query.mock.calls[0]![1]!.filterExpression).toContain(
      '(target.id in (1000011,10004,10005) or ability.id = 7436) and type = "cast"',
    );
  });

  it("rejects stalled or missing-page cursors and inaccessible archives", async () => {
    const query = vi.fn().mockResolvedValue(page([], 100));
    await expect(readFflogsFightEvents({ query }, report, 3)).rejects.toThrow(/停止前进/);
    query.mockResolvedValue({ reportData: { report: { revision: 1, events: { data: [] } } } });
    await expect(readFflogsFightEvents({ query }, report, 3)).rejects.toThrow(/停止前进/);
    query.mockClear();
    await expect(readFflogsFightEvents({ query }, { ...report, archiveAccessible: false }, 3)).rejects.toThrow(/归档/);
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects a report revision change during pagination", async () => {
    const withRevision = (revision: number, nextPageTimestamp: number | null) => ({
      reportData: { report: { revision, events: { data: [], nextPageTimestamp } } },
    });
    const query = vi.fn()
      .mockResolvedValueOnce(withRevision(2, 350))
      .mockResolvedValueOnce(withRevision(3, null));
    await expect(readFflogsFightEvents({ query }, { ...report, revision: 2 }, 3)).rejects.toThrow(/已更新/);
  });

  it("distinguishes an explicitly inaccessible report from malformed data and unversioned pages", async () => {
    for (const value of [{ data: {} }, { reportData: {} }, { reportData: { report: [] } }]) {
      expect(() => parseFflogsReport(value)).toThrow(/数据结构无效/);
    }
    expect(() => parseFflogsReport({ reportData: { report: null } })).toThrow(/不存在或当前令牌无权/);
    expect(() => parseFflogsReport({ reportData: { report: {} } })).toThrow(/版本号/);
    const query = vi.fn().mockResolvedValue({ reportData: { report: { events: { data: [], nextPageTimestamp: null } } } });
    await expect(readFflogsFightEvents({ query }, report, 3)).rejects.toThrow(/事件页缺少有效版本号/);
  });

  it("uses the fight's real players and report-relative combat start", () => {
    expect(fflogsFightPlayers(report, 3).map(({ id, jobId }) => [id, jobId])).toEqual([[11, "SCH"], [12, "DNC"]]);
    expect(report.fights[0]).toMatchObject({ startTime: 100, combatStartTime: 1000, enemyActorIds: [21] });
  });

  it("recovers delayed landed packets without creating hits from isolated confirmations", () => {
    const common = { fight: 3, sourceID: 11, targetID: 21, abilityGameID: 3550, packetID: 42 };
    const probe = (at: number, type: string, override = {}) => ({ ...common, timestamp: at, type, ...override });
    const events = [
      probe(1100, "cast", { targetID: -1 }),
      probe(1100, "calculateddamage", { unpaired: true, targetInstance: 8, bonusPercent: 41 }),
      probe(1150, "calculateddamage", { unpaired: true, targetInstance: 9, bonusPercent: 77 }),
      probe(3400, "damage", { targetInstance: 8 }), // observed late on this instance
      probe(3500, "damage", { targetInstance: 3 }), // cast only
      probe(3600, "damage", { packetID: 43, targetInstance: 8 }), // separate action
    ];
    const { damage } = normalizeFflogsTimeline(report, 3, 11, events);
    expect(damage.map((row) => [row.snapshotTime, row.bonusPercent])).toEqual([
      [1100, 41], [1100, undefined], [undefined, undefined],
    ]);
  });

  it("snapshots Flamethrower from its self-channel including ticks at removal", () => {
    const common = { sourceID: 11, targetID: 11, abilityGameID: 1001205 };
    const ticks = [420, 1410, 2390, 3390].map((timestamp) => ({ ...common, timestamp, targetID: 21,
      type: "damage", tick: true, simulated: true }));
    const { damage } = normalizeFflogsTimeline(report, 3, 11, [
      { ...common, timestamp: 110, type: "cast", abilityGameID: 7418, packetID: 15 },
      { ...common, timestamp: 420, type: "applybuff", extraAbilityGameID: 7418, packetID: 15, duration: 10000 },
      { ...common, timestamp: 580, type: "refreshbuff", extraAbilityGameID: 7418, packetID: 15, duration: 9840 },
      { ...common, timestamp: 2390, type: "removebuff" }, ...ticks,
    ]);
    expect(damage.map((event) => event.snapshotTime)).toEqual([110, 110, 110, undefined]);
  });

  it("retains action confirmations even when a later damage packet did not land", () => {
    const packet = { timestamp: 340, fight: 3, sourceID: 11, targetID: 21, abilityGameID: 7413,
      packetID: 7, hitType: 1, bonusPercent: 72, type: "calculateddamage", unpaired: true, amount: 999 };
    const timeline = normalizeFflogsTimeline(report, 3, 11, [
      packet, { ...packet, timestamp: 350, sourceID: 12 }, { ...packet, timestamp: 360, hitType: 10 },
    ]);
    expect(timeline.damageConfirmations).toMatchObject([
      { timestamp: 340, sourceId: 11, packetId: 7, hitType: 1, bonusPercent: 72, unpaired: true },
      { timestamp: 360, sourceId: 11, packetId: 7, hitType: 10, bonusPercent: 72, unpaired: true },
    ]);
    expect(timeline.damageConfirmations?.[0]).not.toHaveProperty("amount");
    expect(timeline.damage).toEqual([]);
  });

  it("associates hex gauge updates with a unique uploader and compatible job", () => {
    const info = { type: "combatantinfo", timestamp: 110, sourceID: 12, skillSpeed: 430 };
    const gauge = { type: "gaugeupdate", timestamp: 150, gaugeID: "100ABCDE",
      data1: "AFC80026", data2: "BB8", data3: "F00", data4: "00" };
    const rows = [info, gauge, { ...gauge, timestamp: 170, data1: "17" }];
    const load = (values: unknown[], actorId = 12) => normalizeFflogsTimeline(report, 3, actorId, values).gaugeUpdates;
    expect(load(rows)).toEqual([{ timestamp: 150, order: 1, data1: 0xafc80026, data2: 0xbb8, data3: 0xf00, data4: 0 }]);
    expect(load(rows, 11)).toBeUndefined();
    expect(load([...rows, { ...info, sourceID: 11 }])).toBeUndefined();
    expect(load([...rows, { ...gauge, gaugeID: "another" }])).toBeUndefined();
  });

  it("keeps only owned damage, recovers begin casts and pairs packet and DoT snapshots", () => {
    const action = (type: string, timestamp: number, abilityGameID: number, fields = {}) => ({
      fight: 3, type, timestamp, sourceID: 11, targetID: 21, abilityGameID, ...fields,
    });
    const timeline = normalizeFflogsTimeline(report, 3, 11, [
      action("combatantinfo", 100, 0, { level: 100, simulatedCrit: 0.28, auras: [{ ability: 1001825, source: 12, stacks: 1 }] }),
      action("combatantinfo", 100, 0, { sourceID: 12, level: 100, criticalHit: 2100, directHit: 1220, determination: 1800 }),
      action("begincast", 800, 100, { duration: 1000 }),
      action("cast", 1790, 100, { packetID: 40 }),
      action("calculateddamage", 1790, 100, { packetID: 40, targetInstance: 2, bonusPercent: 37 }),
      action("calculateddamage", 1790, 100, { packetID: 40, targetInstance: 4, unpaired: true }),
      action("damage", 2400, 100, { packetID: 40, targetInstance: 2, amount: 110, hitType: 2, directHit: true }),
      action("cast", 2500, 16540, { packetID: 42 }),
      action("applydebuff", 2600, 1001895, { packetID: 42, extraAbilityGameID: 16540, duration: 5000 }),
      action("damage", 3700, 1001895, { amount: 55, expectedAmount: 50, tick: true, simulated: true }),
      action("damage", 5700, 1001895, { amount: 55, expectedAmount: 50, tick: true, simulated: true }),
      action("removedebuff", 5700, 1001895),
      action("damage", 5700, 1001895, { amount: 55, expectedAmount: 50, tick: true, simulated: true }),
      action("damage", 6500, 200, { sourceID: 15, amount: 90 }),
      action("damage", 6500, 200, { sourceID: 16, amount: 90 }),
      action("damage", 7000, 200, { fight: 4, amount: 90 }),
      action("begincast", 7600, 100, { duration: 1500 }),
      action("cast", 7800, 7, { melee: true, fake: true }),
      action("targetabilityupdate", 8000, 0, { targetable: false }),
      action("death", 8900, 0, { targetID: 11 }),
    ]);
    expect(timeline.casts.map(({ abilityId, timestamp, completedAt, castDuration }) => [abilityId, timestamp, completedAt, castDuration]))
      .toEqual([[100, 800, 1790, 1000], [16540, 2500, 2500, undefined]]);
    expect(timeline.damage.map(({ sourceId, timestamp, snapshotTime }) => [sourceId, timestamp, snapshotTime]))
      .toEqual([[11, 2400, 1790], [11, 3700, 2500], [11, 5700, 2500], [11, 5700, undefined], [15, 6500, undefined]]);
    expect(timeline.damage[0]).toMatchObject({ hitType: 2, directHit: true, targetInstance: 2, bonusPercent: 37 });
    expect(timeline.ownedActorIds).toEqual([14, 15]);
    expect(timeline.combatantInfo).toMatchObject({
      level: 100, simulatedCrit: 0.28, criticalHit: undefined,
      auras: [{ abilityId: 1001825, sourceId: 12, stacks: 1 }],
    });
    expect(timeline.partyCombatantInfo[1]).toMatchObject({ actorId: 12, info: { determination: 1800 } });
    expect(timeline.deaths).toEqual([{ timestamp: 8900, actorId: 11 }]);
    expect(timeline.targetability).toEqual([{ timestamp: 8000, targetId: 21, targetable: false }]);
  });
});

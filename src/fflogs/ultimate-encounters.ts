// FFLogs encounter 与 Lumina ContentFinderCondition 的对应记录见 docs/research/绝境战榜单取样.md。
export const ultimateBoard = ([
  [1073, 59, 280, "巴哈姆特绝境战", "The Unending Coil of Bahamut", 70, 345],
  [1074, 59, 539, "究极神兵绝境战", "The Weapon's Refrain", 70, 375],
  [1075, 59, 694, "亚历山大绝境战", "The Epic of Alexander", 80, 475],
  [1076, 59, 788, "幻想龙诗绝境战", "Dragonsong's Reprise", 90, 605],
  [1077, 59, 908, "欧米茄绝境验证战", "The Omega Protocol", 90, 635],
  [1079, 65, 1006, "光暗未来绝境战", "Futures Rewritten", 100, 735],
  [1085, 76, 1094, "妖星乱舞绝境战", "Dancing Mad", 100, undefined],
] as const).map(([encounterId, zoneId, dutyId, name, englishName, level, itemLevelSync]) => ({
  encounterId, zoneId, dutyId, name, englishName, level, itemLevelSync,
}));

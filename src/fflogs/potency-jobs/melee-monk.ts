import type { TimelinePotencyContext } from "../potency-context.ts";
import type { FflogsCast, FflogsDamage } from "../report.ts";
import { shellSkillPotency, type ShellPotencySkill } from "../shell-potencies.ts";
import { comparePoints, statusId, type StatusPoint } from "../status-windows.ts";
import { weaponskillIds } from "../weaponskills.generated.ts";

type Form = "opo" | "raptor" | "coeurl";
type GaugeRange = { minimum: number; maximum: number };
type ActionBonus = { potency: number; known: boolean };
type ChakraGain = { point: StatusPoint; confirmed: boolean };

const furyForms = new Map<string | undefined, Form>([
  ["OPO_OPOS_FURY", "opo"], ["RAPTORS_FURY", "raptor"], ["COEURLS_FURY", "coeurl"],
]);
const opoForm = [107, 110, 2513]; // Opo-opo Form, Perfect Balance, Formless Fist
const armOfTheDestroyer = 62;
const meditativeBrotherhood = 1182;
const sixSidedStar = 16476;
const meditationActions = new Set([36941, 36942, 36943]);
const chakraSpenders = new Set([25761, 3547, 25763, 16474]);
const knownMisses = new Set([0, 7, 10, 14]);

function furyAfterReset(possiblyRetained: boolean): Record<Form, GaugeRange> {
  return {
    opo: { minimum: 0, maximum: possiblyRetained ? 1 : 0 },
    raptor: { minimum: 0, maximum: possiblyRetained ? 1 : 0 },
    coeurl: { minimum: 0, maximum: possiblyRetained ? 2 : 0 },
  };
}

function spendGauge(gauge: GaugeRange, cost: number) {
  gauge.minimum = Math.max(0, gauge.minimum - cost);
  gauge.maximum = Math.max(0, gauge.maximum - cost);
}

function castPoint(cast: FflogsCast) {
  return { timestamp: cast.completedAt, order: cast.order };
}

function furyBonuses(context: TimelinePotencyContext, casts: readonly FflogsCast[]) {
  const owner = context.timeline.actor.id;
  const deaths = context.timeline.deaths.filter(({ actorId }) => actorId === owner);
  const empowered = new Map<FflogsCast, boolean | undefined>();
  let fury = furyAfterReset(false);
  let death = 0;
  for (const cast of casts) {
    const point = castPoint(cast);
    while (deaths[death] && deaths[death]!.timestamp < point.timestamp) {
      fury = furyAfterReset(true);
      death++;
    }
    if (cast.abilityId === 74 && opoForm.some((id) => context.statusAt(id, owner, point, cast.sourceInstance)))
      fury.opo = { minimum: 1, maximum: 1 };
    if (cast.abilityId === 61) fury.raptor = { minimum: 1, maximum: 1 };
    if (cast.abilityId === 66) fury.coeurl = { minimum: 2, maximum: 2 };
    const form = furyForms.get(shellSkillPotency("MNK", context.level, cast.abilityId)?.resourceName);
    if (form) {
      const gauge = fury[form];
      empowered.set(cast, gauge.minimum > 0 ? true : gauge.maximum === 0 ? false : undefined);
      spendGauge(gauge, 1);
    }
  }
  return empowered;
}

// FFLogs gauge records are uploader-only. xivanalysis's legacy FFLogs adapter
// identifies MNK as byte 0 = 20 and offsets the chakra byte after patch 7.4.
function loggedChakra(timeline: TimelinePotencyContext["timeline"]) {
  const early74 = Date.UTC(2025, 11, 16, 8);
  const last74 = Date.UTC(2026, 1, 3, 8);
  const shift = timeline.reportStartTime >= last74 ? 16 : timeline.reportStartTime < early74 ? 8 : undefined;
  if (shift === undefined) return [];
  return (timeline.gaugeUpdates ?? []).flatMap(({ timestamp, order, data1 }) => {
    if ((data1 & 0xff) !== 20) return [];
    const chakra = (data1 >>> shift) & 0xff;
    return chakra <= 10 ? [{ timestamp, order, chakra }] : [];
  }).toSorted(comparePoints);
}

function ownsMeditativeBrotherhood(context: TimelinePotencyContext, point: StatusPoint, instance?: number) {
  return context.statusAt(meditativeBrotherhood, context.timeline.actor.id, point, instance) > 0;
}

function chakraFromHits(context: TimelinePotencyContext): ChakraGain[] {
  const { timeline, level } = context;
  const owner = timeline.actor.id;
  const enemy = new Set(timeline.fight.enemyActorIds);
  const hits = new Map<FflogsCast, { landed?: FflogsDamage; critical?: FflogsDamage; unknown?: FflogsDamage }>();
  for (const event of timeline.damage) {
    if (event.sourceId !== owner || event.tick || event.simulated ||
        !enemy.has(event.targetId ?? -1) || !weaponskillIds.has(event.abilityId) ||
        (event.hitType !== undefined && knownMisses.has(event.hitType))) continue;
    const cast = context.castFor(event);
    if (!cast || cast.abilityId !== event.abilityId) continue;
    const summary = hits.get(cast) ?? {};
    if (event.hitType === 1 || event.hitType === 2) summary.landed ??= event;
    if (event.hitType === 2) summary.critical ??= event;
    if (event.hitType !== 1 && event.hitType !== 2) summary.unknown ??= event;
    hits.set(cast, summary);
  }
  const spenders = timeline.casts.filter((cast) => cast.sourceId === owner &&
    (cast.abilityId === sixSidedStar || chakraSpenders.has(cast.abilityId)));
  const deaths = timeline.deaths.filter(({ actorId }) => actorId === owner);
  const gains: ChakraGain[] = [];
  for (const [cast, { landed, critical, unknown }] of hits) {
    const point = castPoint(cast);
    // Deep Meditation is credited at confirmation, once even for an AoE
    // critical hit. Six-sided Star does not get this gain.
    if (cast.abilityId !== sixSidedStar && (critical || unknown))
      gains.push({ point, confirmed: critical !== undefined });

    const impact = landed ?? unknown;
    if (level < 88 || !impact) continue;
    const atCast = ownsMeditativeBrotherhood(context, point, cast.sourceInstance);
    const atImpact = ownsMeditativeBrotherhood(context, impact, cast.sourceInstance);
    if (!atCast && !atImpact) continue;
    // The second gain is recorded next to the landed hit. Its precise order
    // relative to a weave is not guaranteed without the actor's gauge stream.
    // Six-sided Star may refund one chakra only after emptying the gauge.
    const crossedSpend = spenders.some((spender) => spender.completedAt > point.timestamp &&
      spender.completedAt <= impact.timestamp) ||
      deaths.some(({ timestamp }) => timestamp > point.timestamp && timestamp <= impact.timestamp);
    const confirmed = landed !== undefined && atCast && atImpact && !crossedSpend;
    if (crossedSpend) {
      gains.push({ point, confirmed: false });
    }
    gains.push({ point: impact, confirmed });
  }
  return gains;
}

function chakraBonuses(context: TimelinePotencyContext, casts: readonly FflogsCast[]) {
  const bonuses = new Map<FflogsCast, ActionBonus>();
  if (!casts.some(({ abilityId }) => abilityId === sixSidedStar)) return bonuses;
  const { timeline, level } = context;
  const owner = timeline.actor.id;
  const deaths = timeline.deaths.filter(({ actorId }) => actorId === owner);
  const gaugeUpdates = loggedChakra(timeline);
  const canReceivePartyChakra = timeline.fight.friendlyPlayerIds.some((id) => id !== owner);
  const meditativeStatuses = timeline.statuses.filter((status) =>
    status.sourceId === owner && status.targetId === owner && statusId(status.abilityId) === meditativeBrotherhood);
  const meditations = meditativeStatuses.filter(({ type }) => type === "applybuff" || type === "refreshbuff");
  type Transition = { point: StatusPoint; cast: FflogsCast } | ChakraGain | { point: StatusPoint; resetCap: true };
  const transitions: Transition[] = [
    ...casts.map((cast) => ({ point: castPoint(cast), cast })),
    ...chakraFromHits(context),
    ...meditativeStatuses.filter(({ type }) => type === "removebuff")
      .map((point) => ({ point, resetCap: true as const })),
  ];
  transitions.sort((left, right) => comparePoints(left.point, right.point));

  // A targetless pre-pull Meditation can fall outside the report. Until a
  // definite spend or gauge update, the opening amount can be anywhere in 0–5.
  const count: GaugeRange = { minimum: 0, maximum: 5 };
  let death = 0;
  let update = 0;
  let meditativeStart = 0;
  for (const transition of transitions) {
    const { point } = transition;
    while (deaths[death] && deaths[death]!.timestamp < point.timestamp) {
      count.minimum = 0;
      count.maximum = 5;
      death++;
    }
    const meditative = ownsMeditativeBrotherhood(context, point);
    const cap = meditative ? 10 : 5;
    count.minimum = Math.min(cap, count.minimum);
    const previousMeditativeStart = meditativeStart;
    while (meditations[meditativeStart] && comparePoints(meditations[meditativeStart]!, point) < 0) meditativeStart++;
    // Random party contributions cannot be reconstructed from another client's log.
    count.maximum = canReceivePartyChakra && (meditative || meditativeStart > previousMeditativeStart)
      ? cap : Math.min(cap, count.maximum);

    if ("resetCap" in transition) {
      count.minimum = Math.min(5, count.minimum);
      count.maximum = Math.min(5, count.maximum);
      continue;
    }
    if ("confirmed" in transition) {
      if (transition.confirmed) count.minimum = Math.min(cap, count.minimum + 1);
      count.maximum = Math.min(cap, count.maximum + 1);
      continue;
    }
    const { cast } = transition;
    if (cast.abilityId === sixSidedStar) {
      // Actual uploader logs record the reset at the same millisecond as the
      // cast. The state from before that timestamp is the one used for damage.
      while (gaugeUpdates[update] && gaugeUpdates[update]!.timestamp < point.timestamp) update++;
      const logged = gaugeUpdates[update - 1];
      if (logged && (!death || logged.timestamp > deaths[death - 1]!.timestamp)) {
        count.minimum = logged.chakra;
        count.maximum = logged.chakra;
      }
      bonuses.set(cast, { potency: 80 * count.minimum, known: count.minimum === count.maximum });
      count.minimum = count.maximum = 0;
    } else if (meditationActions.has(cast.abilityId)) {
      const gain = point.timestamp < timeline.fight.combatStartTime ? 5 : 1;
      count.minimum = Math.min(cap, count.minimum + gain);
      count.maximum = Math.min(cap, count.maximum + gain);
    } else if (chakraSpenders.has(cast.abilityId)) {
      spendGauge(count, 5);
    }
  }
  return bonuses;
}

export function monkActionPotencyBonuses(context: TimelinePotencyContext) {
  const { actor, casts } = context.timeline;
  const ownCasts = casts.filter(({ sourceId }) => sourceId === actor.id)
    .toSorted((left, right) => comparePoints(castPoint(left), castPoint(right)));
  const fury = furyBonuses(context, ownCasts);
  const chakra = chakraBonuses(context, ownCasts);
  return (event: FflogsDamage, skill: ShellPotencySkill | undefined, standard: number): number => {
    // Lumina ActionTransient 62: Opo-opo form raises this AoE from 110 to 120.
    if (event.abilityId === armOfTheDestroyer && opoForm.some((id) => context.ownStatus(id, event)))
      return 120 - standard;
    if (event.abilityId !== sixSidedStar && !furyForms.has(skill?.resourceName)) return 0;
    const cast = context.castFor(event);
    const matchingCast = cast?.abilityId === event.abilityId ? cast : undefined;
    if (event.abilityId === sixSidedStar) {
      const bonus = matchingCast && chakra.get(matchingCast);
      if (!bonus?.known) context.note("武僧六合星导脚的斗气记录不完整，按可确定的最低斗气计算", "resource");
      return bonus?.potency ?? 0;
    }
    const empowered = matchingCast && fury.get(matchingCast);
    if (empowered === undefined) context.note("武僧功力状态不完整，按可确定的最低加成计算", "resource");
    if (!empowered) return 0;
    const potency = standard === skill?.positional ? skill.resourcePositional : skill?.resourcePotency;
    if (potency === undefined) throw new Error(`缺少武僧动作 ${event.abilityId} 的功力威力资料。`);
    return potency - standard;
  };
}

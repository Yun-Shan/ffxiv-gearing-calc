import type { JointMipJob } from "./ring-domain.ts";
import type { JointRingSplit } from "./ring-domain.ts";
import type { prepareExactMipModel } from "./model-preparation.ts";
import type { SharedSlotProjection } from "../types.ts";
import type { EquipInfo } from "../types.ts";
import type { FoodInfo } from "../types.ts";
import type { ExactMipResult } from "./types.ts";
import type { LinearMipProgress } from "../linear-mip.ts";
import type { HighsCallbackTrace } from "../linear-mip.ts";

export type JointPreparedJob = {
  /** 仅供联合求解使用的槽位布局；公开结果会根据 originalJob 重建。 */
  job: JointMipJob;
  originalJob: JointMipJob;
  ringSplit?: JointRingSplit;
  prepared: NonNullable<Awaited<ReturnType<typeof prepareExactMipModel>>>;
};

export type JointSearchOptions = {
  strategies?: import("../strategies.ts").SearchStrategies;
  jobs: readonly JointMipJob[];
  commonSlots: readonly string[];
  commonSlotProjections?: readonly SharedSlotProjection[];
  sharedFood: boolean;
  equipmentIdentity: (equipment: EquipInfo) => string;
  foodIdentity: (food: FoodInfo) => string;
  objective: "damage" | "dps";
  /** 调用方证书。两槽同时共享且没有位置约束，各职业按共享身份互换的候选须保留物理变体、求解属性和唯一性。 */
  canonicalSharedRingPair?: boolean;
  /** 默认为当前精确松弛；禁用时跳过可选的配对上界约束行。 */
  ratioUpperPairPolicy?: "default" | "disabled";
  initialResults?: readonly ExactMipResult[];
  maxSearchMs?: number;
  onProgress?: (message: string) => void;
  onSolverProgress?: (event: LinearMipProgress) => void;
  onSolverCallback?: (event: HighsCallbackTrace) => void;
  isCancelled?: () => boolean;
};

export type ExactRatio = { numerator: bigint; denominator: bigint };

export type JointMipStatus = "Optimal" | "DualBound" | "Infeasible" | "FeasibleSignature" | "ExactSignatureEnumeration" | "ExactStateEnumeration";
export type JointMipTermination = "remaining-domain-infeasible" | "ratio-envelope-bound" | "ratio-dual-bound" | "theoretical-score" | "exact-signatures" | "exact-attributes";

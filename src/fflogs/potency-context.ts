import type { FflogsCast, FflogsDamage, FflogsTimeline } from "./report.ts";
import type { StatusPoint } from "./status-windows.ts";

export interface TimelinePotencyContext {
  timeline: FflogsTimeline;
  level: number;
  castFor(event: FflogsDamage): FflogsCast | undefined;
  ownStatus(id: number, event: FflogsDamage, targetId?: number): number;
  statusAt(id: number, targetId: number, point: StatusPoint, instance?: number): number;
  note(message: string, category?: "resource"): void;
}

export interface PotencyOverride {
  base?: number;
  multiplier?: number;
  falloff?: number;
  speedScaled?: boolean;
}

import type { StatsEngine } from "@expilot/contracts";
import { computeReport } from "./report.js";
import { sampleSize } from "./samplesize.js";

export function createStatsEngine(): StatsEngine {
  return { sampleSize, computeReport };
}

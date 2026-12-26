import type { ModelCost, PriceRates } from './policy-types.ts';
import type { Preset } from './presets.ts';

export type PriceTier = ModelCost & { inputTokensAbove: number };
export type PriceBoundary = { threshold: number; gain: number };

// Only the base rates and provider metadata travel with a model. Never save the
// active tier or its inferred boundaries in the host's persistent options.
export class TieredCost implements ModelCost {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite?: number;
  readonly output: number;
  readonly tiers: readonly PriceTier[];
  readonly enableLatest: boolean;

  constructor(base: ModelCost, tiers: readonly PriceTier[], enableLatest: boolean) {
    this.input = base.input;
    this.cacheRead = base.cacheRead;
    this.cacheWrite = base.cacheWrite;
    this.output = base.output;
    this.tiers = tiers;
    this.enableLatest = enableLatest;
  }
}

export type TierSchedule = { cost: TieredCost; threshold?: number; writeMultiplier?: number };

/** Normalize each adjacent price difference in the same units as the active costs. */
export function tierPricing(schedule: TierSchedule, preset: Preset, input: number) {
  const { cost, threshold, writeMultiplier } = schedule;
  if (preset === 'paper-v1' || (preset === 'latest' && !cost.enableLatest)) return;
  const tiers = cost.tiers;
  let index = 0;
  while (index < tiers.length && input > tiers[index].inputTokensAbove) index++;
  const current = tiers[index - 1] ?? cost;
  const rates: PriceRates = [current.input, current.cacheRead, current.output];
  const boundaries: PriceBoundary[] = [];
  function consider(i: number, at = tiers[i]?.inputTokensAbove) {
    const upper = tiers[i];
    if (!upper || !at) return;
    const lower = tiers[i - 1] ?? cost;
    // Above: (H-L)/H = 1-L/H. Below: (H-L)/L = H/L-1.
    const gain = (upper.cacheRead - lower.cacheRead) / Math.max(1e-9, current.cacheRead);
    if (Number.isFinite(gain) && gain > 0) boundaries.push({ threshold: at, gain });
  }
  if (threshold !== undefined) {
    // An override moves the advisory, not the host's billing boundary.
    // Tiers are sorted, so an equal distance favors the lower threshold.
    let nearest = 0;
    for (let i = 1; i < tiers.length; i++) {
      if (Math.abs(tiers[i].inputTokensAbove - threshold) < Math.abs(tiers[nearest].inputTokensAbove - threshold))
        nearest = i;
    }
    consider(nearest, threshold);
  } else {
    consider(index - 1); // return to the cheaper tier
    consider(index);     // avoid the upcoming increase
  }
  function writeRate() {
    return writeMultiplier ?? (current.cacheWrite && current.input > 0 ? current.cacheWrite / current.input : 1);
  }
  return { rates, cacheWriteMultiplier: writeRate(), boundaries, cliff: undefined };
}

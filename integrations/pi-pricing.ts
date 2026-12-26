import type { HostOptions } from '../src/spi.ts';
import { TieredCost, type PriceTier } from '../src/tier-pricing.ts';

type Cost = NonNullable<HostOptions['cost']>;

function valid(cost: Cost) {
  return cost && Number.isFinite(cost.input) && Number.isFinite(cost.output) && cost.output >= 0 &&
    Number.isFinite(cost.cacheRead) && cost.cacheRead >= 0 && cost.input >= cost.cacheRead &&
    (cost.cacheWrite === undefined || (Number.isFinite(cost.cacheWrite) && cost.cacheWrite >= 0));
}

/** Translate Pi metadata only. The core selects rates and evaluates boundaries. */
export function piPricing(
  options: HostOptions & { useModelCostTiers?: boolean },
  cost?: Cost & { tiers?: PriceTier[] },
): Cost | undefined {
  if (!cost) return options.cost;
  if (options.priceRates || options.useModelCostTiers === false || !Array.isArray(cost.tiers) || !valid(cost))
    return cost;
  const tiers = new Map<number, PriceTier>();
  for (const tier of cost.tiers) {
    if (!valid(tier) || tier.cacheWrite === undefined || !Number.isSafeInteger(tier.inputTokensAbove) ||
        tier.inputTokensAbove < 0 || tiers.has(tier.inputTokensAbove)) continue;
    tiers.set(tier.inputTokensAbove, tier); // Pi keeps the first match on ties.
  }
  if (!tiers.size) return cost;
  const sorted = [...tiers.values()].sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
  return new TieredCost(cost, sorted, options.useModelCostTiers === true);
}

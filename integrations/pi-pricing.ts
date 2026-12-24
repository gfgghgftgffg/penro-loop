import { resolvePreset, type HostOptions, type PenroLoop } from '../src/spi.ts';

type Cost = NonNullable<HostOptions['cost']>;
type Tier = Cost & { inputTokensAbove: number };
type Pricing = Pick<HostOptions, 'cost' | 'pricingCliffTokens'> & { pricingCliffMultiplier?: number };

function valid(cost: Cost) {
  return cost && Number.isFinite(cost.input) && Number.isFinite(cost.output) && cost.output >= 0 &&
    Number.isFinite(cost.cacheRead) && cost.cacheRead > 0 && cost.input >= cost.cacheRead &&
    (cost.cacheWrite === undefined || (Number.isFinite(cost.cacheWrite) && cost.cacheWrite >= 0));
}

/** Pi prices the entire request at the highest strictly exceeded threshold. */
export function piPricing(
  options: HostOptions & { useModelCostTiers?: boolean },
  cost: (Cost & { tiers?: Tier[] }) | undefined,
  session?: PenroLoop,
) {
  // Always reset inferred settings when the model, preset or provider changes.
  const base: Pricing = {
    cost: cost ?? options.cost,
    pricingCliffTokens: options.pricingCliffTokens,
    pricingCliffMultiplier: undefined,
  };
  if (options.priceRates || !Array.isArray(cost?.tiers) || !cost.tiers.length || !valid(cost)) return base;
  const preset = session?.preset ?? resolvePreset(options.preset);
  if (preset === 'paper-v1' || !(options.useModelCostTiers ?? (preset === 'experimental'))) return base;

  // Decisions precede billing: use the last measured total input, never peak or output.
  const input = session?.status().input ?? 0;
  let current: Tier | undefined, previous: Tier | undefined, next: Tier | undefined;
  for (const tier of cost.tiers) {
    if (!valid(tier) || !Number.isSafeInteger(tier.inputTokensAbove) || tier.inputTokensAbove < 0 ||
        tier.cacheWrite === undefined) continue;
    const threshold = tier.inputTokensAbove;
    if (threshold >= input) {
      if (!next || threshold < next.inputTokensAbove) next = tier;
    } else if (!current || threshold > current.inputTokensAbove) {
      previous = current;
      current = tier;
    } else if (threshold < current.inputTokensAbove && (!previous || threshold > previous.inputTokensAbove)) {
      previous = tier;
    }
  }
  const selected = current ?? cost;
  if (!current && !next) return base;
  if (options.pricingCliffTokens !== undefined) return { ...base, cost: selected };

  // The controller has one cliff. Prefer the next cache-read increase, then
  // the current tier's lower boundary so a fold can still return below it.
  const ahead = next && next.cacheRead > selected.cacheRead;
  const boundary = ahead ? next : current;
  const lower = ahead ? selected : previous ?? cost;
  const ratio = boundary ? boundary.cacheRead / lower.cacheRead : 1;
  // A flat or discounted tier must not revive a catalog cliff for the same ID.
  if (!boundary?.inputTokensAbove || !Number.isFinite(ratio) || ratio <= 1)
    return { ...base, cost: selected, pricingCliffMultiplier: 1 };
  return { cost: selected, pricingCliffTokens: boundary.inputTokensAbove, pricingCliffMultiplier: ratio };
}

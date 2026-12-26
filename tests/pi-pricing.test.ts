import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createPiExtension, type PiOptions } from '../integrations/pi.ts';
import type { PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

const base = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const long = { inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 };

function fixture(t: TestContext, options: PiOptions = {}, cost: unknown = { ...base, tiers: [long] }) {
  const o = session(t);
  let core!: PenroLoop;
  const hooks: Record<string, Function> = {};
  const ctx = { cwd: o.workspace, sessionManager: { getSessionId: () => o.session },
    model: { id: 'test', contextWindow: 500000, cost } };
  createPiExtension({ preset: 'experimental', agentDir: o.workspace, ...options, onCore: c => core = c })({
    on: (name: string, fn: Function) => hooks[name] = fn, registerTool() {},
  });
  hooks.session_start({}, ctx);
  const config = () => {
    hooks.before_agent_start({ systemPrompt: '' }, ctx);
    core.status();
    return core['engine']['policy']!['cfg'];
  };
  return { config, ctx, hooks, core };
}

test('Pi applies the whole-request tier strictly above the threshold, including cached input', t => {
  const { config, ctx, hooks, core } = fixture(t);
  assert.deepEqual(config().boundaries, [{ threshold: 272000, gain: 1 }]);
  const send = (input: number) => hooks.message_end({ message: { role: 'assistant', content: 'ok',
    usage: { input, cacheRead: 200000, cacheWrite: 2000, output: 100, cost: { total: 3 } } } }, ctx);
  send(70000);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
  send(70001);
  assert.deepEqual(config().rates, [4, 0.2, 15]);
  assert.deepEqual(config().boundaries, [{ threshold: 272000, gain: 0.5 }]);
  assert.equal(core.status().reportedCost, 6);
  send(1);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
  send(70001);
  ctx.sessionManager.getSessionId = () => 'other';
  hooks.session_start({}, ctx);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
});

test('Pi honors unsorted tiers, rejects malformed rows, and clears derived settings', t => {
  const upper = { ...long, inputTokensAbove: 350000, input: 8, cacheRead: 0.5, cacheWrite: 12 };
  const tiers = Object.freeze([upper, null, { ...long, inputTokensAbove: 10, cacheRead: -1 },
    { ...long, inputTokensAbove: 20, cacheWrite: -1 }, long, { ...long, inputTokensAbove: 1.5 }]);
  const { config, ctx, core, hooks } = fixture(t, {}, { ...base, tiers });
  assert.deepEqual(config().boundaries, [{ threshold: 272000, gain: 1 }]);
  core.recordUsage({ input: 350000, output: 1 });
  assert.deepEqual(config().rates, [4, 0.2, 15]);
  const adjacent = config().boundaries!;
  assert.deepEqual(adjacent.map(b => b.threshold), [272000, 350000]);
  assert.equal(adjacent[0].gain, 0.5);
  assert.ok(Math.abs(adjacent[1].gain - 1.5) < 1e-12);
  core.recordUsage({ input: 350001, output: 1 });
  assert.deepEqual(config().rates, [8, 0.5, 15]);
  assert.equal(config().cacheWriteMultiplier, 1.5);
  assert.deepEqual(config().boundaries, [{ threshold: 350000, gain: 0.6 }]);
  hooks.model_select({ model: { ...ctx.model, cost: base } }, ctx);
  assert.equal(core['engine']['policy']!['cfg'].cliff, undefined);
  assert.equal(core['engine']['policy']!['cfg'].boundaries, undefined);
  ctx.model.id = 'gemini-2.5-pro'; // normally has a catalog cliff
  ctx.model.cost = { ...base, tiers: [{ ...long, cacheRead: 0.05 }] };
  assert.equal(config().cliff, undefined);
  assert.deepEqual(config().boundaries, []);
  assert.deepEqual(config().rates, [4, 0.05, 15]);
  ctx.model.cost = base;
  assert.equal(config().cliff, 200000);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
});

test('Pi pricing respects preset boundaries and explicit overrides', t => {
  const plain = fixture(t, { preset: 'latest' });
  plain.core.recordUsage({ input: 300000, output: 1 });
  assert.deepEqual(plain.config().rates, [2, 0.1, 10]);
  plain.core.setPreset('experimental');
  assert.deepEqual(plain.config().rates, [4, 0.2, 15]);
  plain.core.setPreset('paper-v1');
  assert.equal(plain.config().cliff, undefined);
  assert.deepEqual(plain.config().rates, [2, 0.1, 10]);
  const opted = fixture(t, { preset: 'latest', useModelCostTiers: true, pricingCliffTokens: 123456, cacheWriteMultiplier: 3 });
  opted.core.recordUsage({ input: 300000, output: 1 });
  assert.deepEqual(opted.config().rates, [4, 0.2, 15]);
  assert.deepEqual(opted.config().boundaries, [{ threshold: 123456, gain: 0.5 }]);
  assert.equal(opted.config().cacheWriteMultiplier, 3);
  const explicit = fixture(t, { priceRates: [5, 1, 10] });
  assert.deepEqual(explicit.config().rates, [5, 1, 10]);
  assert.equal(explicit.config().cliff, undefined);
});

function decide(core: PenroLoop, input: number, done: number) {
  core.status();
  return core['engine']['policy']!.decide([
    { id: 'work', kind: 'work', tokens: done, complete: true },
    { id: 'user', kind: 'user', tokens: 100, complete: true },
  ], input);
}

const multi = {
  input: 0.195, output: 0.975, cacheRead: 0.039, cacheWrite: 0.24375,
  tiers: [
    { inputTokensAbove: 32000, input: 0.325, output: 1.625, cacheRead: 0.065, cacheWrite: 0.40625 },
    { inputTokensAbove: 128000, input: 0.52, output: 2.6, cacheRead: 0.104, cacheWrite: 0.65 },
  ],
};

test('recovery uses upper-tier units: 219971 saved cannot pay the 363801 cost', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 272001, output: 1 });
  f.config();
  assert.equal(decide(f.core, 272001, 2200).mode, 'none');
});

test('a distant next tier does not hide profitable recovery at 32k', t => {
  const f = fixture(t, {}, multi);
  f.core.recordUsage({ input: 32001, output: 1 });
  f.config();
  const result = decide(f.core, 32001, 10000);
  assert.equal(result.mode, 'cliff');
  assert.equal(result.pricingBoundary, 32000);
});

test('direct preset changes discard inferred prices before any Pi hook', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 300000, output: 1 });
  f.config();
  f.core.setPreset('paper-v1');
  f.core.status();
  const cfg = f.core['engine']['policy']!['cfg'];
  assert.deepEqual(cfg.rates, [2, 0.1, 10]);
  assert.equal(cfg.cliff, undefined);
  assert.equal(cfg.boundaries, undefined);
  f.core.setPreset('experimental');
  f.core.status();
  assert.deepEqual(f.core['engine']['policy']!['cfg'].rates, [4, 0.2, 15]);
});

test('direct model changes do not inherit inferred cliffs or prices', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 300000, output: 1 });
  f.config();
  f.core.updateModel({ model: 'gpt-4o' });
  const cfg = f.core['engine']['policy']!['cfg'];
  assert.equal(cfg.cliff, undefined);
  assert.equal(cfg.boundaries, undefined);
  assert.deepEqual(cfg.rates, [2.5, 1.25, 10]);
});

test('zero cache prices still select request-wide rates', t => {
  const f = fixture(t, {}, { ...base, cacheRead: 0, cacheWrite: 0,
    tiers: [{ ...long, cacheRead: 0, cacheWrite: 0 }] });
  f.core.recordUsage({ input: 300000, output: 1 });
  assert.deepEqual(f.config().rates, [4, 0, 15]);
  assert.equal(f.config().cliff, undefined);
  assert.deepEqual(f.config().boundaries, []);
  assert.ok(Number.isFinite(f.core['engine'].getBashIngressThresholdTokens()));
});

test('explicit threshold retains the matching non-2x rate difference', t => {
  const f = fixture(t, { pricingCliffTokens: 32000 }, multi);
  f.core.recordUsage({ input: 32001, output: 1 });
  f.config();
  // A 2x default would pay for this fold; the actual 0.039 -> 0.065 jump does not.
  assert.equal(decide(f.core, 32001, 6000).mode, 'none');
  assert.ok(Math.abs(f.config().boundaries![0].gain - 0.4) < 1e-12);
});

test('an offset manual cliff keeps the nearest actual jump, not an assumed doubling', t => {
  const f = fixture(t, { pricingCliffTokens: 127000 }, multi);
  f.core.recordUsage({ input: 126999, output: 1 });
  const cfg = f.config();
  assert.equal(cfg.boundaries?.length, 1);
  assert.equal(cfg.boundaries[0].threshold, 127000);
  assert.ok(Math.abs(cfg.boundaries[0].gain - 0.6) < 1e-12);
  // The threshold moves the advisory, not the request's rate table.
  f.core.recordUsage({ input: 127001, output: 1 });
  assert.deepEqual(f.config().rates, [0.325, 0.065, 1.625]);
});

test('the next increase remains eligible when recovery is out of reach', t => {
  const f = fixture(t, {}, multi);
  f.core.recordUsage({ input: 127999, output: 1 });
  const result = decide(f.core, 127999, 10000);
  assert.equal(result.mode, 'cliff');
  assert.equal(result.pricingBoundary, 128000);
});

test('a smaller recovery gain still triggers when the removable work pays for it', t => {
  const f = fixture(t);
  f.core.recordUsage({ input: 272001, output: 1 });
  const result = decide(f.core, 272001, 4000);
  assert.equal(result.mode, 'cliff');
  assert.equal(result.pricingBoundary, 272000);
});

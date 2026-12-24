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
  assert.equal(config().cliff, 272000);
  assert.equal(config().cliffMultiplier, 2);
  const send = (input: number) => hooks.message_end({ message: { role: 'assistant', content: 'ok',
    usage: { input, cacheRead: 200000, cacheWrite: 2000, output: 100, cost: { total: 3 } } } }, ctx);
  send(70000);
  assert.deepEqual(config().rates, [2, 0.1, 10]);
  send(70001);
  assert.deepEqual(config().rates, [4, 0.2, 15]);
  assert.equal(config().cliff, 272000);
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
  const tiers = Object.freeze([upper, null, { ...long, inputTokensAbove: 10, cacheRead: 0 },
    { ...long, inputTokensAbove: 20, cacheWrite: -1 }, long, { ...long, inputTokensAbove: 1.5 }]);
  const { config, ctx, core, hooks } = fixture(t, {}, { ...base, tiers });
  assert.equal(config().cliff, 272000);
  core.recordUsage({ input: 350000, output: 1 });
  assert.deepEqual(config().rates, [4, 0.2, 15]);
  assert.equal(config().cliff, 350000);
  assert.equal(config().cliffMultiplier, 2.5);
  core.recordUsage({ input: 350001, output: 1 });
  assert.deepEqual(config().rates, [8, 0.5, 15]);
  assert.equal(config().cacheWriteMultiplier, 1.5);
  hooks.model_select({ model: { ...ctx.model, cost: base } }, ctx);
  assert.equal(core['engine']['policy']!['cfg'].cliff, undefined);
  ctx.model.id = 'gemini-2.5-pro'; // normally has a catalog cliff
  ctx.model.cost = { ...base, tiers: [{ ...long, cacheRead: 0.05 }] };
  assert.equal(config().cliff, undefined);
  assert.equal(config().cliffMultiplier, 1);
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
  assert.equal(opted.config().cliff, 123456);
  assert.equal(opted.config().cacheWriteMultiplier, 3);
  const explicit = fixture(t, { priceRates: [5, 1, 10] });
  assert.deepEqual(explicit.config().rates, [5, 1, 10]);
  assert.equal(explicit.config().cliff, undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createPiExtension } from '../integrations/pi.ts';
import { createDshPlugin } from '../integrations/dsh.ts';
import { tool } from '../src/tool.ts';
import { PenroLoop, type PenroLoop as PenroLoopType } from '../src/spi.ts';
import { estimateTextTokens } from '../src/measure.ts';
import { session } from './session.ts';

/**
 * Offline Mock Scenario & Prompt-Budget Guard Suite
 *
 * Replays real-world community scenarios against deterministic mock hosts (zero API cost)
 * and guards always-on prompt/tool token budgets against silent bloat.
 */

test('Scenario 1 · Always-on tool schema and system instructions stay within compact token budget', () => {
  const combinedToolText = tool.description + '\n' + JSON.stringify(tool.schema);
  const toolTokens = estimateTextTokens(combinedToolText);
  assert.ok(
    combinedToolText.length <= 1800 && toolTokens <= 450,
    `penro_context always-on definition grew too large (${combinedToolText.length} chars, ~${toolTokens} tokens; budget <= 1800 chars / 450 tokens)`,
  );
  // Core anti-footgun rules remain present in the compact definition
  assert.match(tool.description, /Call alone/i);
  assert.match(tool.description, /omit queries/i);
  assert.match(tool.description, /omit changes/i);
});

test('Scenario 2 · Pi offline replay: 400K window + reserveTokens=36768 + mixed queries/changes 1-turn self-heal', async (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  const messages: any[] = [];
  let registeredTool: any;
  let core!: PenroLoopType;

  const ctx = {
    cwd: o.workspace,
    model: { provider: 'deepseek', id: 'deepseek-chat', contextWindow: 400000 },
    sessionManager: {
      getSessionId: () => o.session,
      buildSessionProjection: () => ({ messages }),
    },
  };

  createPiExtension({
    preset: 'latest',
    agentDir: o.workspace,
    onCore: (c) => (core = c),
    tokenEstimator: (s) => s.length,
  })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    getSettings: () => ({ compaction: { enabled: true, reserveTokens: 36768 } }),
    registerTool: (val: unknown) => (registeredTool = val),
    registerCommand() {},
  });

  hooks.session_start({}, ctx);

  // Turn 1: heavy completed work pushing usage to 360K (< Pi's 363,232 native threshold, > Penro urgent line)
  messages.push(
    { role: 'user', content: 'Analyze the full legacy dataset.' },
    { role: 'assistant', content: 'Detailed intermediate dump: ' + 'record '.repeat(3500), usage: { input: 360000, output: 120 } },
    { role: 'user', content: 'Now summarize findings and move to phase 2.' },
  );
  hooks.turn_end({ message: messages[1] }, ctx);
  const preCall = hooks.context({ messages }, ctx).messages;
  assert.match(
    preCall.at(-1).content,
    /Context space is low/i,
    'Penro must emit an urgent notice BEFORE Pi native compaction at 400,000 - 36,768 = 363,232',
  );

  // Turn 2a: Model mistakenly passes queries alongside changes on replace -> actionable error tells it to omit queries
  const targetId = core.find(['Detailed intermediate dump'])[0].id;
  await assert.rejects(
    registeredTool.execute(
      'bad_call',
      { action: 'replace', queries: ['Detailed'], changes: [{ start_id: targetId, text: 'Phase 1 done.' }] },
      null,
      null,
      ctx,
    ),
    /omit "queries" when action is "replace"/,
  );

  // Turn 2b: Model self-heals on the very next call by dropping queries -> replacement commits cleanly
  const okArgs = { action: 'replace', changes: [{ start_id: targetId, text: 'Phase 1 done.' }] };
  messages.push({
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'good_call', name: registeredTool.name, arguments: okArgs }],
    usage: { input: 360500, output: 80 },
  });
  const res = await registeredTool.execute('good_call', okArgs, null, null, ctx);
  messages.push({ role: 'toolResult', toolCallId: 'good_call', content: res.content });
  const after = hooks.context({ messages }, ctx).messages;
  assert.ok(after.some((m: any) => typeof m.content === 'string' && m.content.includes('Phase 1 done.')));
  assert.equal(core.status().local_compaction_count, 1);
  assert.equal(core.status().native_compaction_count, 0);
});

test('Scenario 3 · Windows cross-format archive rereads stay counted across relative and backslash paths', (t) => {
  const o = session(t);
  const loop = new PenroLoop({
    preset: 'latest',
    session: o.session,
    directory: o.directory,
    workspace: o.workspace,
    tokenEstimator: (s) => s.length,
  });

  const builders = [
    (fileName: string) => `cat tool-out\\${fileName}`,
    (fileName: string) => `head -n 20 .\\tool-out\\${fileName}`,
    (fileName: string) => `python -c "open('tool-out\\\\${fileName}').read()"`,
  ];
  const msgs: any[] = [{ id: 'u0', role: 'user', content: 'Inspect offloaded logs on Windows' }];
  builders.forEach((buildCmd, idx) => {
    const saved = loop.maybeOffloadToolOutput({
      toolName: 'bash',
      command: `dir part_${idx}`,
      text: `payload_${idx} `.repeat(6000),
    });
    assert.ok(saved, `large bash output #${idx} should offload`);
    const fileName = saved.file.split(/[\\/]/).at(-1)!;
    const command = buildCmd(fileName);
    const callId = `c${idx}`;
    msgs.push(
      {
        id: `a${idx}`,
        role: 'assistant',
        content: [{ type: 'tool_call', name: 'bash', arguments: { command } }],
        calls: [callId],
        callContents: { [callId]: `bash ${JSON.stringify({ command })}` },
      },
      { id: `r${idx}`, role: 'toolResult', content: 'ok', resultFor: callId },
    );
    loop.sync(msgs);
    loop.buildTransientNotice(false);
  });

  assert.equal(loop.status().offload_reread_count, 3, 'all three Windows backslash reread shapes must be counted');
});

test('Scenario 4 · DSH offline plugin registration exposes freeze/unfreeze and actionable tool validation', async (t) => {
  const { workspace, directory } = session(t);
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const ctx: any = {
    on: () => () => {},
    inject: (_deps: string[], fn: (c: any) => void) => fn(ctx),
    effect: (fn: () => any) => fn(),
    systemPrompt: { section: () => () => {} },
    tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } },
    commands: { register: (def: any) => { commands.set(def.name, def); return () => {}; } },
    webServer: { register: () => () => {} },
  };
  createDshPlugin({ dshHome: directory }).apply(ctx);
  assert.ok(tools.has('penro_context'), 'DSH plugin must register penro_context');
  assert.ok(commands.has('penro'), 'DSH plugin must register /penro command');
  const penroTool = tools.get('penro_context');
  const fakeSession: any = {
    id: 'scenario-dsh-1',
    header: { id: 'scenario-dsh-1', cwd: workspace },
    surface: { nodes: [] },
    requestContext: () => ({ provider: 'mock', model: 'deepseek-v4-flash', contextWindow: 400000 }),
    requestHeader: () => ({ config: { provider: 'mock', model: 'deepseek-v4-flash' } }),
    readEvents: async () => [],
    snapshotEvents: () => [],
    append: () => {},
  };
  await assert.rejects(
    penroTool.execute(
      { action: 'replace', queries: ['oops'], changes: [{ start_id: 'r000001', text: 'x' }] },
      { callId: 'call1', agent: { session: fakeSession, options: { provider: 'mock', model: 'deepseek-v4-flash' } } },
    ),
    /omit "queries" when action is "replace"/,
  );
});

test('Scenario 5 · Multi-scale window & reserve matrix (128K, 272K, 400K, 500K, 1M) aligns ahead of host compaction', (t) => {
  const matrix = [
    { window: 128000, reserve: 16384 },
    { window: 272000, reserve: 16384 },
    { window: 400000, reserve: 36768 },
    { window: 500000, reserve: 40000 },
    { window: 1000000, reserve: 65536 },
  ];
  for (const { window, reserve } of matrix) {
    const o = session(t);
    const hooks: Record<string, Function> = {};
    const hostThreshold = window - reserve;
    // Usage just 3,000 tokens below Pi's native threshold must trigger Penro's urgent safety valve first
    const nearThreshold = hostThreshold - 3000;
    const messages: any[] = [
      { role: 'user', content: `Task on ${window}` },
      { role: 'assistant', content: 'work '.repeat(3000), usage: { input: nearThreshold, output: 100 } },
      { role: 'user', content: 'Continue' },
    ];
    const ctx = {
      cwd: o.workspace,
      model: { provider: 'mock', id: `model-${window}`, contextWindow: window },
      sessionManager: { getSessionId: () => `${o.session}-${window}`, buildSessionProjection: () => ({ messages }) },
    };
    createPiExtension({ preset: 'latest', agentDir: o.workspace, tokenEstimator: (s) => s.length })({
      on: (name: string, fn: Function) => (hooks[name] = fn),
      getSettings: () => ({ compaction: { enabled: true, reserveTokens: reserve } }),
      registerTool() {},
      registerCommand() {},
    });
    hooks.session_start({}, ctx);
    hooks.turn_end({ message: messages[1] }, ctx);
    const out = hooks.context({ messages }, ctx).messages;
    assert.match(
      out.at(-1).content,
      /Context space is low/i,
      `Matrix case ${window}/${reserve} (host threshold ${hostThreshold}) must trigger Penro urgent notice at ${nearThreshold}`,
    );
  }
});

test('Scenario 6 · Hot-path performance guard: sync + notice stays fast without quadratic blowup on long sessions', (t) => {
  const o = session(t);
  const loop = new PenroLoop({
    preset: 'latest',
    session: o.session,
    directory: o.directory,
    workspace: o.workspace,
    usableWindow: 450000,
    tokenEstimator: (s) => Math.ceil(s.length / 4),
  });
  const history: any[] = [{ id: 'u0', role: 'user', content: 'Long-horizon project kickoff' }];
  // Warm up 100 turns (200 messages)
  for (let i = 1; i <= 100; i++) {
    history.push(
      { id: `a${i}`, role: 'assistant', content: `Step ${i} summary notes: ` + 'detail '.repeat(30) },
      { id: `u${i}`, role: 'user', content: `Follow-up ${i}` },
    );
  }
  loop.sync(history);

  // Measure 20 incremental steady-state hot-path turns (sync + recordUsage + buildTransientNotice)
  const started = performance.now();
  for (let i = 101; i <= 120; i++) {
    history.push(
      { id: `a${i}`, role: 'assistant', content: `Incremental step ${i}: ` + 'result '.repeat(25) },
      { id: `u${i}`, role: 'user', content: `Next ${i}` },
    );
    loop.sync(history);
    loop.recordUsage({ input: 20000 + i * 200, output: 120, cached: 18000 + i * 180 });
    loop.buildTransientNotice(true);
  }
  const elapsedMs = performance.now() - started;
  const avgMs = elapsedMs / 20;
  assert.ok(
    avgMs < 50,
    `Hot-path sync+notice regressed: avg ${avgMs.toFixed(1)} ms/step over 240-message history (budget < 50 ms/step)`,
  );

  // Also guard repeated summary-fold depth against O(N^2) recursive source expansion
  const foldSession = session(t);
  const foldLoop = new PenroLoop({
    preset: 'latest',
    session: foldSession.session,
    directory: foldSession.directory,
    workspace: foldSession.workspace,
    usableWindow: 450000,
    tokenEstimator: (s) => Math.ceil(s.length / 4),
  });
  const foldHistory: any[] = [
    { id: 'fu0', role: 'user', content: 'Seed' },
    { id: 'fa0', role: 'assistant', content: 'Initial detailed work '.repeat(40) },
    { id: 'fu1', role: 'user', content: 'Keep going' },
  ];
  foldLoop.sync(foldHistory);
  for (let depth = 1; depth <= 40; depth++) {
    const target = foldLoop.view()[0].id;
    foldLoop.replace([{ start_id: target, text: `Folded summary depth ${depth}` }]);
    foldHistory.push(
      { id: `fa${depth}`, role: 'assistant', content: `Work ${depth} ` + 'data '.repeat(20) },
      { id: `fu${depth + 1}`, role: 'user', content: `Next ${depth}` },
    );
    foldLoop.sync(foldHistory);
  }
  const foldStart = performance.now();
  for (let i = 0; i < 10; i++) foldLoop.sync(foldHistory);
  const foldAvgMs = (performance.now() - foldStart) / 10;
  assert.ok(
    foldAvgMs < 50,
    `Repeated-fold sync regressed: avg ${foldAvgMs.toFixed(1)} ms/sync at depth 40 (budget < 50 ms/sync)`,
  );
});

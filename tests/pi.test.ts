import test from 'node:test';
import assert from 'node:assert/strict';
import { createPiExtension, deferStaleThreshold, phantomLengthThreshold } from '../integrations/pi.ts';
import type { HostOptions, PenroLoop } from '../src/spi.ts';
import { session } from './session.ts';

for (const modern of [true, false])
  test('Pi lifecycle with ' + (modern ? 'session projection' : 'branch fallback'), async (t) => {
    const o = session(t),
      hooks: Record<string, Function> = {},
      messages: any[] = [];
    let core!: PenroLoop, tool: any, command: any;
    const sessionManager = {
      getSessionId: () => o.session,
      getBranch: () => messages.map((message) => ({ type: 'message', message })),
      ...(modern ? { buildSessionProjection: () => ({ messages }) } : {}),
    };
    const ctx = {
      cwd: o.workspace,
      sessionManager,
      ...(modern
        ? { model: { id: 'some-model', contextWindow: 128000, cost: { input: 4, cacheRead: 1, output: 10 } } }
        : {}),
    };
    createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c), tokenEstimator: (s) => s.length })({
      on: (name: string, fn: Function) => {
        hooks[name] = fn;
      },
      registerTool: (value: unknown) => (tool = value),
      registerCommand: (name: string, value: unknown) => {
        assert.equal(name, 'penro');
        command = value;
      },
    });
    const fire = (name: string, e: any = {}) => hooks[name](e, ctx);
    fire('session_start');
    assert.match(fire('before_agent_start', { systemPrompt: 'base' }).systemPrompt, /base[\s\S]*Penro Loop/);
    assert.equal(tool.name, 'penro_context');
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"(oneOf|const|not)":/);
    assert.deepEqual(tool.parameters.properties.changes.items.properties.text, {
      anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
    });
    for (const invalid of [
      { action: 'find' },
      { action: 'find', queries: ['x'], extra: true },
      { action: 'replace' },
      { action: 'find', queries: ['x'], changes: [] },
      { action: 'replace', queries: ['x'], changes: [] },
    ]) await assert.rejects(tool.execute('bad', invalid, null, null, ctx));
    messages.push(
      { role: 'system', content: 'prefix' },
      { role: 'user', content: 'old' },
      { role: 'assistant', content: [{ type: 'text', text: 'facts' }] },
      { role: 'user', content: 'latest' },
    );
    const view = fire('context', { messages }).messages;
    assert.deepEqual(view, messages);
    const id = core.find(['facts'])[0].id;
    const args = { action: 'replace', changes: [{ start_id: id, text: 'summary' }] };
    const message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call', name: tool.name, arguments: args }],
      usage: { input: 200, cacheRead: 50, cacheWrite: 10, output: 40, cost: { total: 0.01 } },
    };
    messages.push(message);
    if (modern) fire('message_end', { message });
    const response = await tool.execute('call', args, null, null, ctx);
    messages.push({ role: 'toolResult', toolCallId: 'call', content: response.content });
    fire('turn_end', { message });
    assert.equal(core.status().requests, 1);
    assert.equal(core.status().input, 260);
    assert.equal(core.status().reportedCost, 0.01);
    const projected = fire('context', { messages }).messages;
    assert.equal(projected[0], messages[0]);
    assert.match(projected[2].content, /<penro_summary/);
    assert.match(projected.at(-1).content, /<penro_receipt>/);
    assert.equal(projected.length, 5);
    const threshold = { reason: 'threshold', branchEntries: sessionManager.getBranch() };
    assert.deepEqual(fire('session_before_compact', threshold), { cancel: true });
    assert.equal(fire('session_before_compact', { ...threshold, reason: 'overflow' }), undefined);
    assert.equal(
      deferStaleThreshold(
        { ...threshold, branchEntries: [...threshold.branchEntries, { type: 'compaction' }] },
        core.receipts,
      ),
      false,
    );
    const image = { type: 'image', data: 'abc' };
    const output = fire('tool_result', {
      toolName: 'bash',
      content: [{ type: 'text', text: 'test'.repeat(10000) }, image],
    });
    assert.equal(output.content[1], image);
    assert.match(output.content[0].text, /tool-out/);
    fire('session_compact');
    fire('agent_settled');
    assert.equal(core.status().native_compaction_count, 1);
    assert.match(await command.handler('status', ctx), /paper-v1/);
    assert.match(await command.handler('preset paper-v1', ctx), /active/);
  });
test('phantom length only for small interrupted replies with real headroom', () => {
  const message = { role: 'assistant', content: [], stopReason: 'length' };
  assert.ok(phantomLengthThreshold([message], 128000));
  assert.ok(!phantomLengthThreshold([message], 128000, () => 120000));
  assert.ok(
    !phantomLengthThreshold([{ ...message, content: [{ type: 'text', text: 'x'.repeat(64) }] }], 128000),
  );
});
test('fork uses stable entry boundaries and preserves a prior edit', async (t) => {
  const { writeFileSync } = await import('node:fs');
  const o = session(t),
    hooks: Record<string, Function> = {};
  let loop!: PenroLoop,
    sessionId = 'parent';
  const messages = ['a', 'b', 'c'].map((content) => ({ role: 'user', content }));
  const entries = messages.map((message, i) => ({ sourceEntry: { id: 'entry' + i }, messages: [message] }));
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => sessionId, buildSessionProjection: () => ({ entries, messages }) },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (loop = c) })({
    on: (n: string, f: Function) => (hooks[n] = f),
    registerTool: () => {},
  });
  hooks.context({ messages }, ctx);
  loop.replace([{ start_id: loop.view()[0].id, text: 'prior' }]);
  messages.push({ role: 'user', content: 'd' });
  entries.push({ sourceEntry: { id: 'entry3' }, messages: [messages[3]] });
  hooks.agent_settled({}, ctx);
  const path = o.workspace + '/parent.jsonl';
  writeFileSync(path, JSON.stringify({ type: 'session', id: sessionId }) + '\n');
  sessionId = 'child';
  hooks.session_start({ reason: 'fork', previousSessionFile: path }, ctx);
  const result = hooks.context({ messages }, ctx);
  assert.match(result.messages[0].content, /<penro_summary/);
  assert.equal(loop.recover(loop.view()[0].id)[0].content, 'a');
  assert.equal(loop.status().archive_miss_count, 1);
});
test('a persisted native compaction remains linked to the original groups', (t) => {
  const o = session(t),
    hooks: Record<string, Function> = {};
  let loop!: PenroLoop;
  const messages: any[] = ['prior', 'kept'].map((content) => ({ role: 'user', content }));
  const entries = messages.map((message, i) => ({ sourceEntry: { id: 'id' + i }, messages: [message] }));
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session, buildSessionProjection: () => ({ entries, messages }) },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (loop = c) })({
    on: (n: string, f: Function) => (hooks[n] = f),
    registerTool: () => {},
  });
  hooks.session_before_compact({ reason: 'manual', preparation: { firstKeptEntryId: 'id1' } }, ctx);
  assert.equal(loop.history().length, 0);
  const compactionEntry = { id: 'saved', firstKeptEntryId: 'id1', summary: 'native summary' };
  messages[0] = { role: 'compactionSummary', summary: compactionEntry.summary };
  entries[0] = { sourceEntry: compactionEntry, messages: [messages[0]] };
  hooks.session_compact({ compactionEntry }, ctx);
  assert.equal(loop.history().length, 1);
  assert.equal(loop.view()[0].text, 'native summary');
  assert.equal(loop.sources(loop.view()[0].id)[0].content, 'prior');
});

test('Pi refreshes model, prices and capacity while keeping learned session state', (t) => {
  const o = session(t);
  const hooks: Record<string, Function> = {};
  let core!: PenroLoop;
  const ctx = {
    cwd: o.workspace,
    sessionManager: { getSessionId: () => o.session },
    model: { id: 'gpt-4o', contextWindow: 128000, cost: undefined as HostOptions['cost'] },
  };
  createPiExtension({ agentDir: o.workspace, onCore: (c) => (core = c), tokenEstimator: (s) => s.length })({
    on: (name: string, fn: Function) => (hooks[name] = fn),
    registerTool: () => {},
  });
  hooks.session_start({}, ctx);
  const original = core;
  const initial = core.status();
  const [old] = core.sync([
    { id: 'old', role: 'user', content: 'a'.repeat(5000) },
    { id: 'current', role: 'user', content: 'next' },
  ]);
  core.replace([{ start_id: old.id, text: 'short summary' }]);
  const message = { role: 'assistant', content: 'ok', usage: { input: 3000, output: 100 } };
  hooks.message_end({ message }, ctx);
  const saved = core.maybeOffloadToolOutput({ toolName: 'bash', text: 'x'.repeat(40000) })!;
  const learned = core.status();
  assert.notEqual(learned.ewma_compact_out, initial.ewma_compact_out);
  const policy = core['engine']['policy']!;
  ctx.model.id = 'google/Gemini-2.5-Pro-2025-06-17';
  hooks.turn_end({ message }, ctx);
  assert.equal(core, original);
  assert.equal(core['engine']['policy'], policy);
  assert.equal(policy['cfg'].cliff, 200000);
  assert.deepEqual(policy['cfg'].rates, [1.25, 0.125, 10]);
  ctx.model.contextWindow = 300000;
  hooks.session_start({}, ctx);
  assert.equal(policy['cfg'].usableWindow, 284000);
  ctx.model.cost = { input: 4, cacheRead: 1, output: 9, cacheWrite: 6 };
  hooks.session_start({}, ctx);
  assert.deepEqual(policy['cfg'].rates, [4, 1, 9]);
  assert.equal(policy['cfg'].cacheWriteMultiplier, 1.5);
  ctx.model.id = 'gpt-4o';
  ctx.model.cost = undefined;
  hooks.session_start({}, ctx);
  assert.equal(policy['cfg'].cliff, undefined);
  assert.equal(policy['cfg'].cacheWriteMultiplier, 1);
  assert.deepEqual(core.status(), learned);
  core.sync([
    { id: 'old', role: 'user', content: 'a'.repeat(5000) },
    { id: 'current', role: 'user', content: 'next' },
    { id: 'read', role: 'assistant', content: '', callContents: { a: 'read ' + JSON.stringify({ path: saved.file }) } },
  ]);
  core.buildTransientNotice();
  assert.equal(core.status().offload_reread_count, 1);
  assert.ok(core.status().offload_q > learned.offload_q);
});

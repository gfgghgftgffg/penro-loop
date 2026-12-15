import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { Runtime, PenroLoop, type Message } from '../src/index.ts';
import { session } from './session.ts';

test('parallel tools stay indivisible and incomplete until the final result', (t) => {
  const loop = new PenroLoop(session(t));
  const raw: Message[] = [
    { id: 'a', role: 'assistant', content: 'calls', calls: ['c', 'd'] },
    { id: 'b', role: 'toolResult', resultFor: 'd', content: 'done' },
  ];
  const [pending] = loop.sync(raw);
  assert.equal(pending.complete, false);
  assert.throws(() => loop.replace([{ start_id: pending.id, text: null }]), /incomplete/);
  raw.push({ id: 'c', role: 'toolResult', resultFor: 'c', content: 'done' });
  const groups = loop.sync(raw);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, pending.id);
  assert.ok(groups[0].complete);
  assert.throws(() => loop.at({ through: 'b' }), /inside/);
});
test('batched edits reject invalid ranges without publishing partial results', (t) => {
  const loop = new PenroLoop(session(t));
  const [a, b, c] = loop.sync(['a', 'b', 'c'].map((id) => ({ id, role: 'user', content: id })));
  const before = loop.view();
  for (const edit of [
    { start_id: b.id, end_id: a.id, text: null },
    { start_id: c.id, text: null },
    { start_id: a.id, text: 'dup' },
    { start_id: 'r123456', text: null },
    { start_id: b.id, text: ' ' },
  ])
    assert.throws(() => loop.replace([{ start_id: a.id, text: 'first' }, edit]));
  assert.deepEqual(loop.view(), before);
  assert.deepEqual(loop.history(), []);
});
test('immutable snapshots, file capture, restart, fork and source recovery', (t) => {
  const o = session(t),
    runtime = new Runtime(o.session, o.directory, o.workspace);
  const [a, b] = runtime.sync(['a', 'b', 'c'].map((id) => ({ id, role: 'user', content: id })));
  const file = join(o.workspace, 'note');
  writeFileSync(file, 'before');
  const first = runtime.replace([{ start_id: a.id, end_id: b.id, replacement_file: file }]);
  writeFileSync(file, 'after');
  const id = first.messages[0].id;
  runtime.replace([{ start_id: id, end_id: id, replacement_markdown: 'new' }]);
  const loop = new PenroLoop(o);
  assert.equal(loop.at({ commit: first.commit })[0].text, 'before');
  const child = loop.fork({
    ...o,
    session: 'two',
    directory: join(o.workspace, 'two'),
    point: { commit: first.commit },
  });
  assert.deepEqual(
    child.sources(id).map((m) => m.content),
    ['a', 'b'],
  );
  assert.equal(child.view()[0].text, 'before');
  assert.equal(loop.view()[0].text, 'new');
  assert.throws(() => runtime.prepare([{ start_id: 'missing', end_id: b.id, replacement_file: null }]));
});

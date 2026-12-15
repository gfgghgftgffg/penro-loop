import { applyEdit, currentIds, type Edit, type State } from './messages.ts';
import type { Storage } from './storage.ts';

export interface HistoryPoint {
  commit?: string;
  through?: string;
}

/** Read a saved version, or the moment a message first entered the conversation. */
export function readPoint(current: State, storage: Storage, point: HistoryPoint): State {
  let state = point.commit ? storage.readVersion(point.commit) : structuredClone(current);
  if (!point.through) return state;
  let id = point.through;
  if (!state.nodes[id]) {
    const matches = Object.values(state.nodes).filter((node) =>
      node.messages?.some((message) => message.id === id),
    );
    const node = matches.find((node) =>
      node.messages?.some((message) => message.id === id && !message.calls?.length),
    );
    if (!node && matches.length)
      throw new Error(
        'This assistant message starts tool calls. Choose a completed tool-result message or its current pair ID as the history boundary.',
      );
    if (!node) throw new Error(`Unknown historical message: ${id}`);
    if (node.messages!.at(-1)!.id !== id)
      throw new Error(
        'History boundary is inside a contiguous tool block; choose its last result or complete block ID.',
      );
    id = node.id;
  }
  if (!state.nodes[id].complete) throw new Error('Select a completed message or complete tool group.');

  if (!point.commit && state.nodes[id].messages) {
    const commit = storage.versionAtNode(id, false);
    const prior = commit ? storage.readVersion(commit) : undefined;
    if (prior) Object.assign(state.nodes, prior.nodes);
    state.base = storage.baseThrough(id);
    state.edits = prior?.edits ?? [];
    state.omittedCalls = prior?.omittedCalls;
    state.receipts = prior?.receipts;
    state.commit = prior?.commit;
  } else if (!point.commit) {
    const commit = storage.versionAtNode(id, true);
    if (!commit) throw new Error(`No version contains summary: ${id}`);
    state = storage.readVersion(commit);
  }

  const visible = currentIds(state);
  const end = visible.indexOf(id);
  if (end < 0) throw new Error('The selected message is not visible at this version.');
  const prefix = visible.slice(0, end + 1);
  const basePositions = new Map(state.base.map((id, index) => [id, index]));
  const positions = (id: string): number[] =>
    basePositions.has(id) ? [basePositions.get(id)!] : state.nodes[id].sources.flatMap(positions);
  const last = Math.max(...prefix.flatMap(positions));
  state.base = state.base.slice(0, last + 1);
  return retainedState(state);
}

/** Copy only the selected past and its sources; the parent's future stays there. */
export function retainedState(state: State): State {
  let flow = [...state.base];
  const edits: Edit[] = [];
  for (const edit of state.edits) {
    const next = applyEdit(flow, edit);
    if (next === flow) continue;
    flow = next;
    edits.push(edit);
  }
  const keep = new Set<string>();
  function include(id: string): void {
    if (keep.has(id)) return;
    keep.add(id);
    state.nodes[id].sources.forEach(include);
  }
  state.base.forEach(include);
  edits.forEach((edit) => {
    edit.sources.forEach(include);
    if (edit.replacement) include(edit.replacement);
  });
  const nodes = Object.fromEntries([...keep].map((id) => [id, state.nodes[id]]));
  const calls = new Set(
    Object.values(nodes).flatMap((node) => node.messages?.flatMap((message) => message.calls ?? []) ?? []),
  );
  const receipts = Object.fromEntries(
    Object.entries(state.receipts ?? {}).filter(([call]) => calls.has(call)),
  );
  return { ...state, nodes, edits, receipts };
}

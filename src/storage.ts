import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { currentIds, type Node, type State } from './messages.ts';

type Meta = Omit<State, 'nodes' | 'commit'>;
type Version = { id: string; parent?: string; meta: Meta; refs: Record<string, string> };
type Live = { session: string; nextId: number; base: string[] };
type Event =
  | { kind: 'fact'; key: string; node: Node }
  | { kind: 'original'; id: string; key: string }
  | { kind: 'live'; value: Live }
  | { kind: 'version'; value: Version }
  | { kind: 'adopt'; version: string };

export class Storage {
  readonly directory: string;
  private facts = new Map<string, Node>();
  private originals = new Map<string, string>();
  private saved = new Map<string, Version>();
  private live: Live | undefined;
  private liveHistory: Live[] = [];
  private active: string | undefined;
  private sequence = 0;

  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true });
    const file = join(this.directory, 'history.jsonl');
    if (existsSync(file))
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line) this.accept(JSON.parse(line));
      }
    if (this.live && !existsSync(join(this.directory, 'active.json'))) this.publishCache(this.live.session);
  }

  private accept(event: Event): void {
    this.sequence++;
    if (event.kind === 'fact') this.facts.set(event.key, event.node);
    else if (event.kind === 'original') this.originals.set(event.id, event.key);
    else if (event.kind === 'version') this.saved.set(event.value.id, event.value);
    else if (event.kind === 'adopt') this.active = event.version;
    else {
      this.live = event.value;
      this.liveHistory.push(event.value);
    }
  }

  private appendEvent(event: Event): void {
    appendFileSync(join(this.directory, 'history.jsonl'), JSON.stringify(event) + '\n');
    this.accept(structuredClone(event));
  }

  private remember(node: Node): string {
    const { commit, ...withoutCommit } = node;
    const encoded = JSON.stringify(withoutCommit);
    const key = createHash('sha256').update(encoded).digest('hex');
    if (!this.facts.has(key)) this.appendEvent({ kind: 'fact', key, node: JSON.parse(encoded) });
    return key;
  }

  private originalNodes(): Record<string, Node> {
    return Object.fromEntries(
      [...this.originals].map(([id, key]) => [id, structuredClone(this.facts.get(key)!)]),
    );
  }

  load(session: string): State {
    if (this.live && this.live.session !== session)
      throw new Error('Use a separate Penro Loop directory for each conversation.');
    const state: State = this.active
      ? this.readVersion(this.active)
      : { session, nextId: 1, base: [], edits: [], nodes: {} };
    Object.assign(state.nodes, this.originalNodes());
    if (this.live) {
      state.base = [...this.live.base];
      state.nextId = Math.max(state.nextId, this.live.nextId);
    }
    return state;
  }

  append(state: State, added: Node[]): void {
    for (const node of added) {
      const key = this.remember(node);
      if (this.originals.get(node.id) !== key) this.appendEvent({ kind: 'original', id: node.id, key });
    }
    this.publish(state);
  }

  publish(state: State): void {
    const value = { session: state.session, nextId: state.nextId, base: [...state.base] };
    if (JSON.stringify(value) !== JSON.stringify(this.live)) this.appendEvent({ kind: 'live', value });
    this.publishCache(state.session);
  }

  private publishCache(session: string): void {
    const state = this.load(session);
    const value = {
      schema_version: 1,
      session,
      through_sequence: this.sequence,
      adopted_version: this.active ?? null,
      next_id: state.nextId,
      active_ids: currentIds(state),
    };
    const text = JSON.stringify(value, null, 2) + '\n',
      file = join(this.directory, 'active.json');
    if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeFileSync(file, text);
  }

  commit(candidate: State, _summaries: Node[], _message = 'Replace context'): string {
    const { nodes, commit, ...meta } = candidate;
    const refs = Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, this.remember(node)]));
    const largest = Math.max(0, ...[...this.saved.keys()].map((id) => Number(id.slice(1))));
    const id = `v${String(largest + 1).padStart(6, '0')}`;
    this.appendEvent({
      kind: 'version',
      value: { id, parent: this.active, meta: structuredClone(meta), refs },
    });
    return id;
  }

  activate(commit: string): void {
    const value = this.saved.get(commit);
    if (!value) throw new Error(`Unknown saved version: ${commit}`);
    this.appendEvent({ kind: 'adopt', version: commit });
    this.publishCache(this.live?.session ?? value.meta.session);
  }

  readVersion(commit: string): State {
    const version = this.saved.get(commit);
    if (!version) throw new Error(`Unknown saved version: ${commit}`);
    const nodes = this.originalNodes();
    for (const [id, key] of Object.entries(version.refs)) {
      const node = this.facts.get(key)!;
      if (node.text !== undefined || !nodes[id]) nodes[id] = structuredClone(node);
    }
    const state: State = { ...structuredClone(version.meta), nodes, commit };
    for (const id of currentIds(state)) {
      const key = version.refs[id];
      if (key) state.nodes[id] = structuredClone(this.facts.get(key)!);
    }
    return state;
  }

  private chain(commit?: string): string[] {
    const ids: string[] = [];
    for (let id = commit; id; id = this.saved.get(id)?.parent) ids.push(id);
    return ids.reverse();
  }

  versions(): string[] {
    return this.chain(this.active);
  }

  versionAtNode(id: string, summary: boolean): string | undefined {
    const versions = this.versions();
    if (summary)
      return versions.find((version) => {
        const key = this.saved.get(version)!.refs[id];
        return key && this.facts.get(key)?.text !== undefined;
      });
    let prior: string | undefined;
    for (const version of versions) {
      if (this.saved.get(version)!.meta.nextId > Number(id.slice(1))) break;
      prior = version;
    }
    return prior;
  }

  baseThrough(id: string): string[] {
    for (const live of this.liveHistory) {
      const position = live.base.indexOf(id);
      if (position >= 0) return live.base.slice(0, position + 1);
    }
    throw new Error(`No historical message position: ${id}`);
  }

  seed(state: State): string {
    if (state.origin?.commit) {
      const parent = new Storage(state.origin.directory);
      for (const versionId of parent.chain(state.origin.commit)) {
        const version = parent.saved.get(versionId)!;
        for (const key of Object.values(version.refs)) {
          if (!this.facts.has(key)) this.appendEvent({ kind: 'fact', key, node: parent.facts.get(key)! });
        }
        this.appendEvent({ kind: 'version', value: structuredClone(version) });
      }
      // Keep the selected parent's past, not its later versions.
      this.appendEvent({ kind: 'adopt', version: state.origin.commit });
    }
    this.append(
      state,
      Object.values(state.nodes).filter((node) => node.messages),
    );
    const commit = this.commit(state, [], 'Start historical conversation');
    this.activate(commit);
    return commit;
  }
}

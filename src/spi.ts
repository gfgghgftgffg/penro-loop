import { resolve } from 'node:path';
import { Runtime } from './runtime.ts';
import type { Message, Node } from './messages.ts';
import type { HistoryPoint } from './history.ts';
import { bindArchive, replaceRanges, type Replacement } from './archive.ts';
import { refreshOrganization, currentRows } from './readable.ts';
import { searchCurrent } from './lookup.ts';
import { replacementReceipt } from './prompts.ts';
import { estimateNodeTokens, estimateTextTokens, estimators, type TokenEstimator } from './measure.ts';
import { UnifiedExpectedValueEngine } from './engine.ts';
import { normalizeModelId, resolvePriceRates, type ModelCost, type PriceRates } from './policy-types.ts';
import { isReceiptContent } from './context-map.ts';
import { offload, type ToolOutput } from './offload.ts';
export type { Message, Node, Replacement, ToolOutput, HistoryPoint, TokenEstimator };

export interface HostOptions {
  preset?: 'paper-v1';
  /** Usable input after reserving the host's output budget. */
  usableWindow?: number;
  model?: string;
  cost?: ModelCost;
  priceRates?: PriceRates;
  pricingCliffTokens?: number;
  cacheWriteMultiplier?: number;
  tokenEstimator?: TokenEstimator;
  workspaceLink?: boolean;
}
export interface ContextOptions extends HostOptions {
  /** One persistent directory and one writer per session. */
  session: string;
  directory: string;
  workspace: string;
}
/** input includes cached tokens. cost is the provider's total USD for this request. */
export interface Usage {
  input: number;
  output: number;
  cached?: number;
  cost?: number;
}
export function sessionDirectory(agentDir: string, session: string, storageRoot?: string) {
  if (!session || /[\\/]/.test(session) || session === '.' || session === '..')
    throw Error('Invalid session ID');
  return resolve(agentDir, storageRoot ?? '.penro', session);
}

function modelSettings(options: HostOptions) {
  const window = options.usableWindow ?? 112000;
  if (!Number.isSafeInteger(window) || window <= 0) throw Error('Invalid usable window');
  const rates = resolvePriceRates(options.model, options.priceRates, options.cost);
  const pricingCliffTokens =
    options.pricingCliffTokens ??
    (normalizeModelId(options.model) === 'gemini-2.5-pro' ? 200000 : undefined);
  const cacheWriteMultiplier =
    options.cacheWriteMultiplier ??
    (options.cost?.cacheWrite && options.cost.input > 0 ? options.cost.cacheWrite / options.cost.input : 1);
  if (
    !Number.isFinite(cacheWriteMultiplier) ||
    cacheWriteMultiplier <= 0 ||
    (pricingCliffTokens !== undefined &&
      (!Number.isSafeInteger(pricingCliffTokens) || pricingCliffTokens <= 0))
  )
    throw Error('Invalid pricing configuration');
  return { window, unified: { priceRates: rates, pricingCliffTokens, cacheWriteMultiplier } };
}

export class PenroLoop {
  private readonly runtime: Runtime;
  private readonly options: ContextOptions;
  private readonly engine: UnifiedExpectedValueEngine;
  readonly archive: string;
  private billed = 0;
  private requests = 0;
  constructor(options: ContextOptions) {
    if (options.preset !== undefined && options.preset !== 'paper-v1') throw Error('Unknown preset');
    this.options = { ...options };
    const settings = modelSettings(options);
    this.runtime = new Runtime(options.session, options.directory, options.workspace);
    this.archive = bindArchive(this.runtime.storage.directory, options.workspace, options.workspaceLink);
    this.engine = new UnifiedExpectedValueEngine({
      archiveRoot: this.runtime.storage.directory,
      ...settings,
    });
    this.engine.model = options.model;
    this.engine.setActiveNodesProvider(() => this.view());
  }
  /** Refresh host pricing and capacity without resetting the session's observations. */
  updateModel(change: Pick<HostOptions, 'model' | 'cost' | 'usableWindow'>) {
    const next = { ...this.options, ...change };
    const settings = modelSettings(next);
    this.engine.updateModel(next.model, settings);
    Object.assign(this.options, change);
  }
  private measured<T>(fn: () => T) {
    return estimators.run(this.options.tokenEstimator, fn);
  }
  /** Supply the entire ordered host projection with stable IDs, excluding transient notices. */
  sync(messages: Message[]) {
    if (new Set(messages.map((m) => m.id)).size !== messages.length || messages.some((m) => !m.id))
      throw Error('Expected unique stable message IDs');
    const nodes = this.runtime.sync(messages);
    this.measured(() => refreshOrganization(this.runtime));
    return nodes;
  }
  /** Literal lookup over complete visible groups. */
  find(queries: string[]) {
    return this.measured(() => searchCurrent(currentRows(this.runtime), queries));
  }
  /** Submit all disjoint edits together. A hosted call must be the sole pending final call. */
  replace(changes: Replacement[], callId?: string) {
    return this.measured(() => {
      const before = this.view();
      const newSummaryTokens: number[] = [];
      const sizes = new Map<string, number>();
      const result = replaceRanges(this.runtime, this.archive, changes, callId, (chosen, text) => {
        for (const node of chosen) sizes.set(node.id, Math.max(1, estimateNodeTokens(node)));
        if (text !== null) newSummaryTokens.push(estimateTextTokens(text.trim()));
      });
      const after = new Set(result.messages.map((n) => n.id));
      const removed = before.filter((n) => n.complete && !after.has(n.id));
      const removedSummaryCount = removed.filter((n) => n.text !== undefined).length;
      const latest = before.findLastIndex((n) =>
        n.messages?.some((m) => m.role === 'user' && !isReceiptContent(m.content)),
      );
      const active = before
        .slice(latest + 1)
        .some((n) => removed.includes(n) && n.messages?.some((m) => !isReceiptContent(m.content)));

      this.engine.compacted({
        kind: !newSummaryTokens.length ? 'delete' : removedSummaryCount ? 'fold' : 'append',
        pool: removedSummaryCount === removed.length ? 'fold' : active ? 'active' : 'done',
        newSummaryTokens,
        removedSummaryCount,
        removedNodeCount: removed.length,
        removedTokens: removed.reduce((sum, n) => sum + sizes.get(n.id)!, 0),
      });
      refreshOrganization(this.runtime);
      return { ...result, receipt: callId ? this.receipts[callId] : replacementReceipt(result.changes) };
    });
  }
  /** Report exactly once per completed inference, before executing any requested tools. */
  recordUsage(usage: Usage) {
    const { input, output, cached = 0, cost = 0 } = usage;
    if (
      ![input, output, cached].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      cached > input ||
      !Number.isFinite(cost) ||
      cost < 0
    )
      throw Error('Invalid provider usage');
    this.billed += cost;
    this.engine.input(input, ++this.requests, cached, output);
  }
  /** Append only to the outgoing request. Set newTurn on the first request after user input. */
  buildTransientNotice(newTurn = false) {
    return this.measured(() => {
      if (newTurn) this.engine.userTurn();
      return this.engine.buildTransientNotice();
    });
  }
  /** Replace text only when a preview is returned. Preserve non-text blocks. */
  maybeOffloadToolOutput(event: ToolOutput) {
    return this.measured(() =>
      offload(this.engine, this.runtime.storage.directory, this.archive, this.options.workspace, event),
    );
  }
  /** Track a host summary only after the host has persisted it. */
  nativeCompacted(saved?: { key: string; summary: string; prefixIds: string[] }) {
    if (saved && !this.runtime.replacementFor(saved.key)) {
      const selected = this.runtime.project(
        saved.prefixIds.map((id) => ({
          id,
          role: 'user',
          content: '',
          replacement: this.runtime.replacementFor(id),
        })),
      );
      if (selected.length) {
        const candidate = this.runtime.prepare(
          [{ start_id: selected[0].id, end_id: selected.at(-1)!.id, replacement_markdown: saved.summary }],
          saved.key,
        );
        this.runtime.adopt(candidate.commit);
      }
    }
    this.engine.compacted({
      kind: 'native',
      newSummaryTokens: [],
      removedNodeCount: 0,
      removedSummaryCount: 0,
    });
  }
  replacementFor(hostKey: string) {
    return this.runtime.replacementFor(hostKey);
  }
  status() {
    return {
      ...this.engine.onlineStats(),
      input: this.engine.latest,
      requests: this.requests,
      reportedCost: this.billed,
    };
  }
  get receipts() {
    return { ...this.runtime.receipts };
  }
  view() {
    return this.runtime.view();
  }
  sources(id: string) {
    return this.runtime.sources(id);
  }
  /** Explicit recovery counts as a miss. Ordinary inspection stays side-effect free. */
  recover(id: string) {
    const originals = this.sources(id);
    this.engine.recordArchiveMiss();
    return originals;
  }
  historicalNode(id: string) {
    return this.runtime.historicalNode(id);
  }
  history() {
    return this.runtime.history();
  }
  at(point: HistoryPoint) {
    return this.runtime.at(point);
  }
  fork(options: Pick<ContextOptions, 'session' | 'directory' | 'workspace'> & { point: HistoryPoint }) {
    this.runtime.fork(options);
    return new PenroLoop({ ...this.options, ...options, workspaceLink: false });
  }
}
/** Reassemble neighboring raw units in host order, emitting each shared envelope once. */
export function renderMessages<T>(
  nodes: Node[],
  originals: Map<string, T>,
  summary: (node: Node) => T,
  slice: (original: T, selected: Message[], first: boolean) => T = (original) => original,
): T[] {
  const output: T[] = [];
  const emitted = new Set<string>();
  let selected = new Map<string, Message[]>();
  function flush() {
    for (const [id, original] of originals) {
      const parts = selected.get(id);
      if (parts) {
        output.push(slice(original, parts, !emitted.has(id)));
        emitted.add(id);
      }
    }
    selected = new Map();
  }
  for (const node of nodes) {
    if (!node.messages) {
      flush();
      output.push(summary(node));
    } else
      for (const message of node.messages) {
        const parts = selected.get(message.id) ?? [];
        parts.push(message);
        selected.set(message.id, parts);
      }
  }
  flush();
  return output;
}

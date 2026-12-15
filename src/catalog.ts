import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { estimateTextTokens as tokens } from './measure.ts';

export type Entry = { cue: string; count: number; ref: string };
const cue = (text: string) => Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 95).join('');
export const label = (entry: Entry) => `- ${cue(entry.cue)} [${entry.count}] → ${entry.ref}`;
export function fixed(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (existsSync(file)) {
    if (readFileSync(file, 'utf8') !== text) throw Error('Immutable artifact collision: ' + file);
    return;
  }
  writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
}
export function catalog(
  root: string,
  id: string,
  entries: Entry[],
  prefix: string,
  publish = fixed,
  inline = 800,
  page = 2048,
) {
  const ref = `${prefix}/catalog/${id}.md`,
    lines: string[] = [];
  if (tokens(entries.map(label).join('\n')) > inline) {
    if (!entries.length) return { text: '', depth: 0 };
    let group: Entry[] = [];
    let size = 0;
    let sec = 0;
    const flush = () => {
      if (!group.length) return;
      sec++;
      lines.push(`## ${sec}: ${cue(group[0].cue)}`, ...group.map(label));
      group = [];
      size = 0;
    };
    for (const entry of entries) {
      const cost = tokens(label(entry) + '\n');
      if (group.length && size + cost + 120 > page) flush();
      group.push(entry);
      size += cost;
    }
    flush();
    if (!lines.length) return { text: '', depth: 0 };
    publish(join(root, 'catalog', id + '.md'), lines.join('\n') + '\n');
    const totalMsgs = entries.reduce((s, e) => s + e.count, 0);
    const ptrLine = label({ cue: `Archive catalog (${entries.length} spans)`, count: totalMsgs, ref });
    return { text: `<penro_directory>\n${ptrLine}\n</penro_directory>`, depth: 1 };
  }
  return {
    text: entries.length
      ? '<penro_directory>\n' + entries.map(label).join('\n') + '\n</penro_directory>'
      : '',
    depth: 0,
  };
}

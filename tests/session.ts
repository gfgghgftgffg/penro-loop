import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
export function session(t: TestContext) {
  const workspace = mkdtempSync(join(process.cwd(), '.test-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return { session: 'one', workspace, directory: join(workspace, 'agent', '.penro', 'one') };
}

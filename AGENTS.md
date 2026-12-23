# Penro Loop

- **Always** keep the `paper-v1` controller and its offline checks aligned. Use Node.js 22.18+ with native TypeScript execution, TypeScript 5.9, and Python 3.10+.
- **Ask first** before changing the frozen `paper-v1` preset or public SPI host contract.
- **Never** add runtime imports of Pi or TypeBox. Keep session archives out of the package.
- **Never** push directly to `main`. Always cut a new branch and land GitHub changes via PR or merge.

## Open-source maintenance, `ai-preview` track & publication boundary

- **Two-track branching**:
  - **`main`**: conservative, human-reviewed stable release branch (never push directly; promote from `ai-preview` or approved PRs only after maintainer review).
  - **`ai-preview`**: bold, fast-moving AI-reviewed preview branch (easily revertible if regressions appear). Land verified bug fixes, actionable errors, docs, adapter/UX enhancements, and disposable auxiliary session caches directly onto `ai-preview` once dual-AI review finds 0 blocking bugs and `npm run verify:all` passes, tagging each change by priority (`[🔴 重点审核]` / `[🟡 需关注]` / `[🟢 普通修复]`) for periodic human promotion into `main`. Hold back for explicit maintainer design approval **only** on high-risk boundaries: core policy math or frozen `paper-v1` changes, always-on system prompt or tool-schema structural changes, backward-incompatible archive/history format migrations, or security / public-SPI-breaking changes.
- **Engineering principles**:
  - **Root-cause & sibling-class discovery**: never stop at patching a single reported issue or PR symptom. Always identify the underlying root cause, enumerate sibling failure classes across every supported host (Pi, DSH, SPI, future proxies), and design the general fix plus sibling regression coverage (e.g., all Windows path shapes + POSIX escapes, or all host in-place content mutation classes beyond a single `image/offload` trigger).
  - **Clear 4-layer responsibility split**: core economics & archive integrity live in `src/`; host protocol/settings/UI translation lives in `integrations/`; filesystem sandboxing, auth, and execution isolation belong to the host harness; third-party provider quirks belong upstream (or, if temporary shims are unavoidable, in a dedicated removable compatibility module—never hardcoded into main adapters).
  - **Lean always-on prompts, self-healing errors**: keep always-sent tool schemas and system instructions compact (guarded by `tests/scenarios.test.ts`), and put detailed corrective guidance in on-error messages where normal turns pay zero token overhead.
  - **No casual hardcoded numbers or caps**: treat every hardcoded limit, byte/token cap, cutoff, or default threshold as high-scrutiny—justify it with measured data or physical bounds and validate across a multi-scale test matrix (`128K` / `272K` / `400K` / `500K` / `1M` windows, varying reserves, short vs. long sessions) before merging.
  - **Hot-path performance budget (no full-repo / full-history rescans)**: evaluate runtime overhead on every change. Never introduce full-repository scans, redundant full-history disk rereads, or super-linear per-turn loops in hot paths (`sync`, `context`, `pre-step`, `tool_result`) for minor features; enforce latency bounds in `tests/scenarios.test.ts`.
  - **Regression-first offline verification**: every confirmed community/runtime bug must add a deterministic offline mock scenario or regression test before landing.
- **Transparent AI-assistant replies**:
  - **Author-confirmed replies (Tier A)**: end with an explicit disclosure that the reply was drafted/posted by the author’s AI assistant based on the author’s confirmed direction.
  - **Automated triage replies (Tier B)**: reserved strictly for verifiable factual/usage questions, confirmed bug triage, or clear host/third-party boundary notes; end with an explicit disclosure that it is an automated triage reply pending the author’s review. Leave architecture decisions, roadmap commitments, and large PR rejections as drafts for the maintainer.
- **Keep public**: verified code/SPI/adapters, user-facing usage/support/exit guidance (`README.md`), published paper metrics and offline verification, `SECURITY.md`, `CHANGELOG.md`, and high-level `Roadmap` items.
- **Keep out of this public repo**: internal engineering TODOs, unvalidated architecture drafts, unpublished research tracks or internal codenames, raw private experiment logs, local paths, and internal infrastructure details.
- **Promotion bar**: keep unvalidated behavioral changes out of the default `latest` preset until measured on real trajectories.

Run `npm install` to build the ESM exports. During iteration run `node --test tests/runtime.test.ts` or the affected test file. Before merging to `ai-preview` or promoting to `main`, run `npm run verify:all` (covers `build`, `typecheck`, `test` including offline mock scenarios, `verify:paper`, `verify:latest`, `examples/custom-agent-loop.ts`, and `security_audit.py` with `0 hits`) and manually review the diff against the public boundary above.

## Authoritative record index

| Record | Scope | Update trigger | Closeout |
| --- | --- | --- | --- |
| [Public guide](README.md) and [example](examples/custom-agent-loop.ts) | Installation, harness support & exit matrix, presets, integration and published results | Release or host change | Superseded versions in Git |
| [Security](SECURITY.md) | Trust boundaries and reporting | Storage or reporting change | Superseded versions in Git |
| [Changelog](CHANGELOG.md) | Public release history | Version change | Retain version entries in place |
| [Host contract](src/spi.ts) | Session operations, usage, and archive ownership | Public API change | Superseded versions in Git |
| [Message vocabulary](src/messages.ts) | Group IDs, edits, and visible tool names | Schema or command change | Superseded versions in Git |
| [Presets](src/presets.ts), [policy](src/context-policy.ts) and [estimators](src/policy-estimators.ts) | Expected costs, decisions, and priors | Approved preset revision | Preserve released rules in Git |
| [Replay data](scripts/fixtures/) | Numeric observations for the [offline checks](scripts/verify_paper_v1_invariants.ts) | New independent trace | Preserve original observations in place |

No persistent task record is active. Source modules use descriptive lowercase names and tests use `*.test.ts`. The Pi adapter lives in `integrations/pi.ts`, and the DeepSeek Harness (`dsh >=0.3.0-rc.4`) Cordis bundle adapter lives in `integrations/dsh.ts` with `cordis.patch.yml`.

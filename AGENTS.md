# Penro Loop

- **Always** keep the paper-v1 controller and its offline checks aligned. Use Node.js 22.18+ with native TypeScript execution, TypeScript 5.9, and Python 3.10+.
- **Ask first** before changing the frozen preset or public host contract.
- **Never** add runtime imports of Pi or TypeBox. Keep session archives out of the package.

Run `npm install` to build the ESM exports. During iteration run `node --test tests/runtime.test.ts` or the affected test file. For delivery run `npm run typecheck`, `npm test`, `npm run verify:paper`, and `python3 scripts/security_audit.py`.

## Authoritative record index

| Record | Scope | Update trigger | Closeout |
| --- | --- | --- | --- |
| [Host contract](src/spi.ts) | Session operations, usage, and archive ownership | Public API change | Superseded versions in Git |
| [Message vocabulary](src/messages.ts) and [Pi skill](skills/penro-loop/SKILL.md) | Group IDs, edits, and visible tool names | Schema or command change | Superseded versions in Git |
| [Policy](src/context-policy.ts) and [estimators](src/policy-estimators.ts) | Expected costs, decisions, and priors | Approved preset revision | Preserve released rules in Git |
| [Replay data](scripts/fixtures/) | Numeric observations for the [offline checks](scripts/verify_paper_v1_invariants.ts) | New independent trace | Preserve original observations in place |

No persistent task record is active. Source modules use descriptive lowercase names and tests use `*.test.ts`. The Pi adapter lives in `integrations/pi.ts`.

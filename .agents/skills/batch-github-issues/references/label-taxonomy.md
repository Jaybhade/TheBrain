# Label taxonomy

Canonical labels for batched issues. Reuse these exact names and colours so the
tracker stays consistent across batches. The script upserts them (`gh label
create --force`), so re-declaring them in a plan is safe.

Every issue should carry **one label per axis** (priority, size, scope, module,
type) so it's filterable and the "badges" the team relies on are visible.

## priority — urgency / how load-bearing

| name | color | meaning |
| --- | --- | --- |
| `priority: P0` | `b60205` | Must-have. Blocks the critical path; nothing ships without it. |
| `priority: P1` | `d93f0b` | Important. Needed for the phase, but not blocking the loop. |
| `priority: P2` | `fbca04` | Nice-to-have / can slip to a later phase. |

## size — t-shirt estimate of effort

| name | color | rough effort |
| --- | --- | --- |
| `size: XS` | `c2e0c6` | < half a day |
| `size: S` | `bfdadc` | ~1 day |
| `size: M` | `bfd4f2` | 2–4 days |
| `size: L` | `d4c5f9` | ~1 week |
| `size: XL` | `e99695` | multi-week; consider splitting |

## scope — which layer of the stack

| name | color |
| --- | --- |
| `scope: backend` | `1d76db` |
| `scope: frontend` | `0e8a16` |
| `scope: mobile` | `5319e7` |
| `scope: shared` | `006b75` |
| `scope: infra` | `5a5a5a` |
| `scope: docs` | `0075ca` |

## module — the area of code touched

Free-form but kept tight. For TheBrain the common ones are:

| name | color |
| --- | --- |
| `module: auth` | `fef2c0` |
| `module: memory` | `fef2c0` |
| `module: persistence` | `fef2c0` |
| `module: capture` | `fef2c0` |
| `module: recall` | `fef2c0` |
| `module: notifications` | `fef2c0` |
| `module: admin` | `fef2c0` |
| `module: platform` | `fef2c0` |

## type — kind of work

| name | color |
| --- | --- |
| `type: feature` | `a2eeef` |
| `type: chore` | `ededed` |
| `type: spike` | `cccccc` |
| `type: epic` | `3e1f92` |
| `type: bug` | `d73a4a` |

## Phases → milestones (not labels)

The phase a piece of work belongs to is expressed as a **milestone**, not a
label, so issues roll up under it and progress is visible:

- `Phase 0 · Prove the loop`
- `Phase 1 · Make it a brain`
- `Phase 2 · Make it a company`

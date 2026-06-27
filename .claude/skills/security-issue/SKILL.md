---
name: security-issue
description: >-
  File GitHub issues from a Security Review perspective: threat model, attack
  surface, specific mitigations required as acceptance criteria, and testing
  approach. Use this whenever a change touches auth, user data, JWT handling,
  input validation, secrets management, or any security-sensitive flow — "do a
  security review of X", "write a security issue for Y", "what are the security
  concerns with Z", "harden this before we ship", or "file the security work
  for this feature".
---

# Security Issue — Security Review Lens

Surfaces threats before they become vulnerabilities. Produces a GitHub issue
that engineers can act on: specific attack vectors, concrete mitigations, and
testable acceptance criteria — not vague warnings.

## When to Use

- New auth flows, JWT changes, session management
- Any endpoint that accepts user-controlled input
- Secrets or credentials handling (env vars, key rotation)
- New data stored about users (PII, memory content)
- Third-party integrations (LLM APIs, embedding providers)
- Before shipping anything to production that wasn't previously reviewed

## TheBrain-Specific Attack Surface

Keep these areas in mind when threat-modelling:

| Area | Key risks |
|---|---|
| **JWT auth** (`apps/api/src/modules/auth`) | Token forgery, algorithm confusion (RS256 vs HS256), refresh token theft, missing expiry checks |
| **Memory content** | Prompt injection via stored memories, data leakage across users, PII in embeddings |
| **LLM/embedding APIs** | API key exposure, SSRF via user-controlled prompts, cost exhaustion |
| **File upload / STT** | Path traversal, MIME-type spoofing, malicious audio payloads |
| **Admin panel** (`apps/admin`) | Missing auth on admin routes, CSRF, sensitive data in client-side state |
| **NATS messaging** | Unauthorised subject publishing, message replay attacks |
| **Drizzle / Postgres** | SQL injection via raw query fragments, connection string in logs |

## Workflow

### 1 · Identify the Threat Surface

For the area being reviewed, enumerate:

1. **Entry points** — where does untrusted input enter the system?
2. **Trust boundaries** — where does data cross from one trust zone to another?
3. **Sensitive assets** — what data or capabilities could an attacker target?
4. **Existing controls** — what's already in place (helmet, CORS, zod validation)?

Use STRIDE as a checklist: Spoofing, Tampering, Repudiation, Information Disclosure, Denial of Service, Elevation of Privilege.

### 2 · Draft the Issue

```markdown
## Area Under Review

<Module path(s), endpoint(s), or flow being reviewed.>

## Threat Model Summary

| Threat | STRIDE category | Severity | Likelihood |
|---|---|---|---|
| <e.g. JWT algorithm confusion attack> | Spoofing | High | Low |
| <e.g. stored memory leaks across users> | Info Disclosure | Critical | Medium |

## Attack Scenarios

### Scenario 1: <Name>

**Vector:** <How an attacker reaches this — unauthenticated? authenticated user? admin?>
**Steps:** <Numbered steps to reproduce the attack>
**Impact:** <What the attacker gains or breaks>
**Current control:** <What (if anything) currently prevents this>

### Scenario 2: …

## Required Mitigations

- [ ] <Specific code change with file path — e.g. "Enforce `algorithm: ['RS256']` in jsonwebtoken verify call in `apps/api/src/modules/auth/auth.service.ts`">
- [ ] <Input sanitised at boundary X before reaching Y>
- [ ] <Secret rotated / moved to env var / removed from logs>

## Acceptance Criteria

- [ ] All mitigations above implemented and code-reviewed
- [ ] Penetration test / manual exploit attempt confirms scenario N is no longer reproducible
- [ ] No secrets appear in application logs (tested with log capture)
- [ ] Zod schema rejects malformed inputs at the API boundary (unit test exists)
- [ ] OWASP Top 10 checklist reviewed for this area — no new findings

## Testing Approach

- **Unit** — test that validation rejects malformed/malicious inputs
- **Integration** — test that auth middleware blocks unauthenticated/unauthorised requests
- **Manual** — steps to attempt each attack scenario and confirm it fails

## References

- OWASP relevant section (link if useful)
- CVE / advisory if this is based on a known vulnerability
```

### 3 · Labels and Priority

- `type: security`
- `priority: P0` for Critical/High severity — security issues should rarely be P2
- Affected module labels

**Never** file a security issue with vague severity. If you're unsure, default to
one severity higher and justify in the issue — under-rating is worse than over-rating.

### 4 · File the Issue

```bash
gh issue create \
  --title "security(<module>): <concise threat title>" \
  --body-file /tmp/security-issue.md \
  --label "type: security,priority: P0,module: auth"
```

> For truly sensitive findings (0-day, active exploit), discuss with the team
> before filing a public issue. Consider a private security advisory via
> GitHub's Security tab instead.

## Quality Bar

- [ ] Every threat has a severity + likelihood — no hand-waving
- [ ] Every mitigation names a specific file or code location
- [ ] Acceptance criteria are testable — someone can run a check and say "pass/fail"
- [ ] Attack scenarios are reproducible steps, not vague descriptions

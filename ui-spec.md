# TheBrain — UI Specification (for UI generation)

Two clients talk to one Express API. They are **deliberately different visual worlds**:

|         | **Mobile app** (`apps/mobile`)                        | **Admin web** (`apps/admin`)                          |
| ------- | ----------------------------------------------------- | ----------------------------------------------------- |
| Stack   | Expo / React Native, `expo-router`                    | Next.js (App Router), React                           |
| Purpose | **Capture-first.** One thing: get a thought in, fast. | **Ops & insight.** Ask, browse, monitor.              |
| Mood    | Monochrome, near-black, zero chrome, gestural         | Dark navy "console", orange accent, dense, data-first |
| Screens | Login · Capture                                       | Login · Home · Ask · Memories (+ detail) · Ops        |

The product is **four verbs over one memory substrate**: **capture · remember · inform · ask**.
Mobile owns _capture_; admin owns _ask_ + browse/ops. _Remember_ (encode) and _inform_
(reminders) are backend/async.

---

## PART 1 — DESIGN TOKENS

### 1A. Mobile theme (`src/theme.ts`) — monochrome, restraint is the whole point

```
COLORS
  bg        #0a0a0a   near-black field (the canvas)
  surface   #161616   raised surface for inputs / cards
  border    rgba(255,255,255,0.12)   hairline borders
  ink       #f5f5f5   primary white text
  inkMuted  #7a7a7a   hints / placeholders
  accent    #e8e8e8   the single accent (recording pulse, ACK) — near-white, used sparingly
  onAccent  #0a0a0a   text on accent / mic
  danger    #d96459   desaturated failure tone (stays in the monochrome world)

RADIUS    md 14   ·   pill 999
SPACING   xs 8 · sm 12 · md 16 · lg 24 · xl 32
```

Rule: **no nav chrome, no second palette, no icon fonts** (the mic is drawn from two `View`s).
Status bar is light. Screen transitions = `fade`.

### 1B. Admin theme (`src/app/globals.css`) — dark console, one hot accent

```
CSS VARIABLES
  --void    #080b0f   page background (deepest)
  --panel   #10171f   cards, nav bar, inputs-on-void
  --ink     #e9f0f6   primary text
  --muted   #8595a3   secondary text, labels, borders
  --accent  #ff6a3d   hot orange — primary buttons, active state, "hot" tier, brand
  --live    #48e5a0   green — healthy status, "warm" tier, private badge

FONT      'Hanken Grotesk', system-ui, sans-serif   ·   line-height 1.6
BORDERS   hairlines use rgba(255,255,255,0.06–0.12)
RADIUS    cards/inputs 4–8px   ·   chips/pills 999px
```

Recurring patterns: an **uppercase eyebrow label** in orange with `.2em` letter-spacing above
every page title (e.g. `MNEMO://OPS`, `ASK`, `MEMORIES`); cards = `--panel` + hairline border +
8px radius; section headings are tiny (11px) uppercase muted with wide tracking.

### 1C. Tier & heat color language (shared meaning across both)

- **hot** → `--accent` (orange) · **warm** → `--live` (green) · **cool / cold / frozen** → `--muted` (grey)
- Five tiers exist (`TIERS = hot · warm · cool · cold · frozen`, thresholds 0.60/0.30/0.12/0.04);
  the UI gives the bottom three the same muted grey — cold/frozen are computed bands that stay
  physically in COOL until object storage lands (Phase 2).
- HeatBar fill: `>0.6` orange, `>0.3` green, else grey.

---

## PART 2 — MOBILE APP

Auth gate (`app/_layout.tsx`): logged in → Capture (`/`); logged out → Login (`/login`).
Headers never shown. Wrapped in `GestureHandlerRootView` + `AuthProvider`.

### Screen M1 — Login (`app/login.tsx`)

Vertically centered column, 24px horizontal padding, `gap: sm`.

| Element         | Spec                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wordmark        | "the brain", 34px, weight 700, ink, letter-spacing −0.5                                                                                                                           |
| Subtitle        | "Sign in to capture.", 15px, inkMuted, margin-bottom lg                                                                                                                           |
| Email input     | surface bg, hairline border, radius md, ink text, 16px; `email-address` keyboard, no autocapitalize, autocomplete email                                                           |
| Password input  | same style; `secureTextEntry`; submits on return (`returnKeyType: go`)                                                                                                            |
| Error line      | danger color, 14px, only when present                                                                                                                                             |
| Continue button | ink bg, onAccent text, weight 700, radius md, full-width, `pad-y md`; **disabled (opacity 0.35)** until email+password non-empty; shows `ActivityIndicator` (onAccent) while busy |

States: idle · busy (spinner, inputs `editable={false}`) · error (message above button).

### Screen M2 — Capture (`app/index.tsx`) — the reason the app exists

A single centered **microphone** on the near-black field. Everything is gesture-driven.

**Layout**

- Full-screen `KeyboardAvoidingView`, bg `bg`.
- Centered column (`gap: xl`): the mic wrap (232×232 touch area) + a hint line below.
- Mic = **116px circle**, surface bg, hairline border. Active state borders with accent.
- Mic glyph drawn from two Views: a 26×40 rounded capsule (ink) + a stem arc — no icon font.
- A **pulse ring** sits behind the mic (116px circle, accent), animating while recording.

**The four interactions**

1. **Hold the mic (long-press ≥180ms)** → start recording. Medium haptic. Hint flips to
   "listening…". Ring pulses (opacity 0.15→0.45, scale 1→1.6, 850ms loop); mic scales +12%.
2. **Release** → stop + upload voice. Light haptic. Phase → `sending`.
3. **Slide the mic up (drag past −90px)** → reveals the **text composer**; mic fades out.
4. **Tap send / cancel** in the composer.

**Phases** (`idle · recording · sending · ack · error`) drive the visuals:

- `idle` hint: **"hold to talk · slide up to type"** (inkMuted, 14px, tracked).
- `recording` hint: **"listening…"**.
- `sending`: `ActivityIndicator` (inkMuted) pinned near bottom; UI non-interactive.
- `ack`: a pill badge **"caught it"** (ink bg, onAccent text, weight 700) pops at ~42% height
  via spring-in then fades — fires the instant the API returns 202. Success haptic.
- `error`: toast, brief.

**Text composer** (slides up over the mic, absolute, left/right `lg`, bottom `xl`):

- Multiline `TextInput`, surface bg, hairline border, radius md, min-height 96, 17px, top-aligned;
  placeholder "type a thought…" (inkMuted); autofocus.
- Row below: **cancel** (inkMuted text, left) ·· **send** (ink pill, onAccent text, weight 700,
  right) — send is **disabled (opacity 0.35)** until trimmed text is non-empty.
- Sending text capture posts `{ text, source:'text', idempotencyKey, isPrivate:false }`, then ACK.

**Toast** (transient, ~1.6s): surface bg, hairline border, pill, ink text, bottom-centered.
Used for: "Microphone access denied", "Could not start recording", "Nothing recorded",
"Upload failed — try again", "Send failed — try again".

> Generation note: this screen lives or dies on **restraint and motion**. Keep it monochrome,
> animate the ring/scale/ack, and resist adding buttons, lists, or chrome.

---

## PART 3 — ADMIN WEB

Global chrome = **top nav bar** (`components/shell.tsx`), present on every page.

### Nav bar (`Nav`)

- 52px tall, `--panel` bg, bottom hairline, horizontal padding 24, `gap 24`.
- Left: brand **"TheBrain"** in `--accent`, weight 700, letter-spacing `.1em` → links to `/`.
- Spacer pushes the rest right.
- Links: **Ask** (`/ask`) · **Memories** (`/memories`) · **Ops** (`/ops`). Active link =
  `--ink` + weight 600; inactive = `--muted` + weight 400; 14px, `.04em` tracking, color transition.
- **Logout** button (only when authed): transparent, hairline border, muted text, small radius 4.

### Screen A1 — Login (`/login`)

Centered card (`min-height: 100vh − 52px`).

- Card: `--panel`, hairline border, radius 8, padding `40px 36px`, max-width 380.
- Eyebrow: **`MNEMO://ADMIN`** (accent, 11px, `.2em`).
- Title: **"Sign in"**, 24px/700.
- Form (gap 16): **Email** + **Password** labeled fields. Inputs = `--void` bg, hairline border,
  radius 4, ink text, 14px, `10px 12px` pad. Labels are 13px muted, stacked above each input.
- Error: accent-colored 13px line (leak-free message via `lib/errors`).
- Submit: full-width **accent** button, white text, weight 600, radius 4; disabled/0.7 + label
  "Signing in…" while loading, else "Sign in".
- On success → redirect `/ask`. Already-authed visitors are bounced to `/ask`.

### Screen A2 — Home / landing (`/page.tsx`)

Static marketing/orientation page, max-width 880, padding `64px 24px`.

- Eyebrow `MNEMO://ADMIN`; huge title **"TheBrain — Admin"** (48px, line-height 1).
- Intro paragraph (muted, max-width 560) referencing `@thebrain/types` / `@thebrain/core` (use `<code>`).
- Section **"Storage tiers"**: tiny uppercase muted heading; the tiers joined by `·`; a line
  "A memory at heat 0.72 buckets into **hot**." (computed live via `tierForHeat` — 0.72 clears
  the 0.60 hot threshold).
- Section **"Memory types"**: same heading style; the 5 types joined by `·`.

### Screen A3 — Ask (`/ask`) — recall with citations

Max-width 760, padding `48px 24px`. Auth-guarded (redirects to `/login`).

- Eyebrow **`ASK`**; title **"Ask your memory"** (32px/700).
- **Composer form**: a 3-row `textarea` (panel bg, hairline border, radius 6, ink, 15px,
  vertical-resize, placeholder "What do you want to recall?") + a right-aligned **Ask** button
  (accent, white, weight 600; disabled/0.6 when empty or loading; label "Thinking…" while loading).
- **Error**: `ErrorBanner` with a **Try again** that re-runs the last question.
- **Loading**: an answer-shaped **skeleton card** (panel card with a 120px label bar + two text
  bars at 100%/80%) — show structure, not a blank flash.
- **No-results**: `EmptyState` (icon 🔍, "No memories found for this query", "Try capturing more
  context first, then ask again.") — shown when the latest answer cited zero memories.
- **History** (per-session, newest at bottom, scrollable `max-height 60vh`): heading
  "History (N)". Each **HistoryItem** card (panel, hairline, radius 8, pad `18px 20px`):
  - Row: **"You"** eyebrow (accent, 11px, `.2em`) + right-aligned timestamp (muted 11px, HH:MM).
  - Question text (15px, ink).
  - **"Answer"** label (muted 11px uppercase) + answer prose (15px, line-height 1.7).
  - Footer: "N citation(s)" (muted 11px).
- Data contract: `POST /memory/ask { query, limit:8, conversationHistory[] }` →
  `{ answer, confidence 0..1, citations:[{ memory, score }] }`. (Confidence is available to show
  but currently the UI surfaces citation **count**.)

### Screen A4 — Memories (`/memories`) — browse the store

Max-width 1000, padding `48px 24px`. Auth-guarded.

- Eyebrow **`MEMORIES`**; title **"Memory store"** (32px/700); subline = total count
  ("1,234 memories", muted 13px) from `/admin/stats`.
- **Filter bar** (wrap, gap 12):
  - **Search** input (`type=search`, flex-grow, faint bg, hairline, radius 6, 13px,
    placeholder "Search text…") — **debounced 300ms** into the query.
  - **Type** `<select>`: "All types" + the 5 memory types.
- **Tier chip group** (pills): **All · hot · warm · cool · cold · frozen** (`['', ...TIERS]`). Active chip =
  accent bg + dark text + accent border; inactive = transparent + muted text + hairline.
  Uppercase, 12px, weight 600.
- **Active-filter chips**: one removable chip per active axis (label + `×` button that clears
  just that axis). Subtle bg, hairline.
- **Loading**: `SkeletonRows count={8}`.
- **Error**: `ErrorBanner` with **Try again** (resets to page 1, refetches).
- **Empty states**: filtered → 🔍 "No memories match your filters" + contextual message;
  unfiltered → 🧠 "No memories yet" + "Capture your first one from the mobile app or API." +
  a **"Read the docs"** action linking the README.
- **Table** (full-width, 13px, horizontal scroll on overflow):
  - Columns: **Text · Type · Tier · Heat · Created** (header row = muted 11px uppercase `.08em`).
  - Row: text truncated to 80 chars + "…"; type (muted); **tier** colored uppercase label;
    **HeatBar** (60×5 track, colored fill by heat); created date ("Mar 3, 2026"). Zebra striping
    (every other row faint bg). **Whole row is clickable** → opens detail slide-over. Cursor pointer.
  - **Infinite scroll**: an IntersectionObserver sentinel at the bottom pulls the next page
    (PAGE_SIZE 20). "Loading more…" while fetching; "You've reached the end." at the tail.
- Data: `GET /memory?limit&cursor&q&tier&type` → `Paginated<Memory>`; filters AND-compose and
  ride every page fetch.

### Screen A4b — Memory detail slide-over (`components/memory-detail.tsx`)

Right-side overlay over the still-mounted list (NOT a route — closing keeps scroll position).

- Backdrop: `rgba(0,0,0,0.5)`, click to close. Panel: `min(520px,100%)` wide, full height,
  `--panel` bg, left hairline, big left shadow, scrollable, padding 24. `role=dialog`,
  closes on **Esc**.
- Header row: left = **`MEMORY`** eyebrow, OR **"← Back"** (accent) when drilled into a link;
  right = **`×`** close button (muted, 22px).
- **Badges row**: encodeState pill (color: encoded=accent, encoding=live, pending=muted) ·
  tier label (colored) · **"Private"** pill (live border/text) when `isPrivate`.
- **Raw text** field (pre-wrap). **Summary** field (only if present).
- **Scalar facts grid** (auto-fit, min 120px): Type · Source · **Heat** (numeric `0.xxx` + a
  120×6 HeatBar) · Salience · Confidence · Access count · Created · Last accessed.
- **Tags** (chip row) and **Entities** (chip row) — only when non-empty.
- **Linked memories**: list of **LinkCard** buttons — each shows `relation` (accent),
  `weight x.xx` (muted), and the target id (monospace, ellipsized). Clicking **drills in**:
  fetches that memory by id (`GET /memory/:id`), pushes onto a nav stack, swaps content; "← Back"
  pops. A 404 (not owned / tombstoned) shows an inline note: "Linked memory not found — it may
  have been removed." Loading shows "Loading linked memory…".

### Screen A5 — Ops (`/ops`) — operations console

Max-width 960, padding `48px 24px`. Auth-guarded.

- Eyebrow **`MNEMO://OPS`**; title **"Operations Console"** (36px); subline "Service health and
  live system statistics." Top-level `ErrorBanner` + **Try again** on failure.
- **Service Health** section (tiny uppercase muted heading): responsive grid of **service cards**
  (`auto-fill, minmax(220px,1fr)`, gap 16). Known services: **Postgres**, **Encode Queue** (pg-boss),
  **Redis** (reserved), **NATS** (reserved); unknown services from the API still render.
  Each card (panel, hairline, radius 8): a **status dot** (color by health: green/up, etc.) + label;
  a muted description; a footer row with the status word (uppercase, colored; "checking…" while
  loading) and an optional **"Dashboard →"** outbound link.
- **Live Statistics** section: two **StatCards** (panel, radius 8) — **Total Users** and
  **Total Memories** (label = muted 11px uppercase; value = 32px/700). Below, a **"Memories by
  Tier"** card showing **hot / warm / cool** each as a colored uppercase label + a big 28px count.
- Data: `GET /admin/health` → `{ services: { [k]: { status } } }`; `GET /admin/stats` →
  `{ userCount, memoryCount, memoriesByTier }`.

---

## PART 4 — SHARED ADMIN COMPONENTS (build these first)

| Component                       | Props                                                   | Look                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ErrorBanner**                 | `message`, `onRetry?`                                   | `role=alert`; red-tinted bg `rgba(255,77,77,0.1)`, red border, red text 14px; optional accent-outlined **"Try again"** button. Always a friendly, leak-free string.                                         |
| **EmptyState**                  | `icon?`, `title`, `description?`, `action?{label,href}` | Centered panel card, pad `56px 24px`; 32px icon (0.7 opacity); 16px/600 title; muted 14px description (max-width 420); optional accent-outlined button (internal `<Link>` or external `<a target=_blank>`). |
| **Skeleton** / **SkeletonRows** | `width,height,radius` / `count`                         | Shimmer bars: left-to-right gradient sweep, `tb-skeleton-shimmer` keyframes, 1.2s loop. `SkeletonRows` = N full-width 20px bars, `role=status`.                                                             |
| **HeatBar** (inline in pages)   | `heat 0..1`                                             | Track 60×5 (or 120×6 in detail), `rgba(255,255,255,0.1)`; fill width `heat*100%`, color by threshold.                                                                                                       |
| **StatCard** (inline in ops)    | `label`, `value`                                        | Panel card; muted 11px uppercase label; 32px/700 value.                                                                                                                                                     |
| **MemoryDetail**                | `memory`, `token`, `onClose`                            | The slide-over above.                                                                                                                                                                                       |

---

## PART 5 — DATA MODEL (drives every memory view)

`Memory` (shared `@thebrain/types`): `id`, `userId`, `type` (episodic·semantic·prospective·
emotional·procedural), `status` (active·tombstoned), `encodeState` (pending·encoding·encoded),
`source` (voice·text·import·derived), `rawText`, `text`, `summary|null`, `heat 0..1`,
`tier` (hot·warm·cool·cold·frozen by `tierForHeat`), `salience`, `confidence`, `accessCount`, `entities[]`,
`tags[]`, `links[]` (`{toId, relation, weight}`), `isPrivate`, `createdAt`, `updatedAt`,
`lastAccessedAt`, `version`, `provenance`, `typeAttrs`.

**API surface used by the UIs**

- Auth: `POST /auth/login` · `/auth/refresh` (httpOnly cookie, silent retry on 401) · `/auth/logout`.
- Capture (mobile): `POST /memory/capture` (text, 202) · `POST /memory/capture-voice`
  (multipart `audio` + `idempotencyKey`, 202).
- Browse (admin): `GET /memory?limit&cursor&q&tier&type` · `GET /memory/:id` (owner-scoped, 404 if not yours).
- Ask (admin): `POST /memory/ask` → `{ answer, confidence, citations[] }`.
- Ops (admin): `GET /admin/stats` · `GET /admin/health`.
- Push (mobile): `POST /notifications/register-token`.

All responses are `{ ok:true, data }` or `{ ok:false, error:{ message } }`; clients throw
`error.message` and render via `toUserMessage` (leak-free).

---

## PART 6 — FUTURE / NOT-YET-BUILT SURFACES (optional to design)

These exist in the architecture but have **no UI yet** — design only if asked:

- **Reminders / "Inform"** feed on mobile (push notifications land via Expo; no in-app list yet).
- **Delete affordance** (soft-delete tombstone exists API-side; admin/mobile UX is a later ticket).
- **Private-capture toggle** on mobile (the field exists; capture currently sends `isPrivate:false`).
- **Heat timeline / editing** in the detail panel (explicitly out of scope today).

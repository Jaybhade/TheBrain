#!/usr/bin/env python3
"""Select the issue fix-issue should work on next.

Selection rules (when no explicit issue is given):
  • only OPEN issues
  • not already picked (no `status: in-progress` / `status: in-review` label)
  • not an epic (`type: epic`) unless --include-epics
  • READY: every issue named on its "Blocked by:" line is already CLOSED
  • ordered by priority (P0 > P1 > P2 > none), then fewest blockers, then number

With an explicit issue (number or URL) it returns that issue and flags whether
it's blocked / already picked, so the caller can decide — an explicit ask wins.

Usage:
  pick_issue.py [ISSUE] [--repo owner/name] [--include-epics] [--json]

Requires an authenticated `gh` CLI.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys

PRIORITY_RANK = {"priority: P0": 0, "priority: P1": 1, "priority: P2": 2}
PICKED_LABELS = {"status: in-progress", "status: in-review"}
BLOCKED_BY_RE = re.compile(r"Blocked by:\*\*\s*([^\n]+)")
ISSUE_REF_RE = re.compile(r"#(\d+)")


def run(cmd: list[str]) -> str:
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"command failed: {' '.join(cmd)}\n{r.stderr or r.stdout}")
    return (r.stdout or "").strip()


def slugify(title: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    return s[:48].rstrip("-")


def label_names(issue: dict) -> set[str]:
    return {l["name"] for l in issue.get("labels", [])}


def priority_rank(labels: set[str]) -> int:
    return min((PRIORITY_RANK[l] for l in labels if l in PRIORITY_RANK), default=3)


def blockers_of(issue: dict) -> list[int]:
    m = BLOCKED_BY_RE.search(issue.get("body") or "")
    if not m:
        return []
    return [int(n) for n in ISSUE_REF_RE.findall(m.group(1))]


def describe(issue: dict, state_by_num: dict[int, str]) -> dict:
    labels = label_names(issue)
    blockers = blockers_of(issue)
    open_blockers = [b for b in blockers if state_by_num.get(b, "OPEN") != "CLOSED"]
    prio = next((l for l in labels if l in PRIORITY_RANK), None)
    return {
        "number": issue["number"],
        "title": issue["title"],
        "priority": prio,
        "labels": sorted(labels),
        "blockers": blockers,
        "open_blockers": open_blockers,
        "picked": bool(labels & PICKED_LABELS),
        "is_epic": "type: epic" in labels,
        "branch": f"fix/{issue['number']}-{slugify(issue['title'])}",
        "url": issue.get("url"),
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Pick the next issue to fix.")
    ap.add_argument("issue", nargs="?", help="explicit issue number or URL (optional)")
    ap.add_argument("--repo", help="owner/name (defaults to current repo)")
    ap.add_argument("--include-epics", action="store_true")
    ap.add_argument("--json", action="store_true", help="emit machine JSON")
    args = ap.parse_args()

    repo_args = ["-R", args.repo] if args.repo else []

    # state map for readiness checks (open + closed)
    all_issues = json.loads(run(["gh", "issue", "list", *repo_args,
                                 "--state", "all", "--limit", "500",
                                 "--json", "number,state"]))
    state_by_num = {i["number"]: i["state"] for i in all_issues}

    open_issues = json.loads(run(["gh", "issue", "list", *repo_args,
                                  "--state", "open", "--limit", "500",
                                  "--json", "number,title,labels,body,url"]))
    by_num = {i["number"]: i for i in open_issues}

    # explicit issue wins — return it with advisory flags
    if args.issue:
        num = int(ISSUE_REF_RE.search(args.issue).group(1)) if "#" in args.issue or "/" in args.issue else int(args.issue)
        issue = by_num.get(num)
        if not issue:
            # might be closed or not in the open list; fetch directly
            raw = run(["gh", "issue", "view", str(num), *repo_args,
                       "--json", "number,title,labels,body,url,state"])
            issue = json.loads(raw)
            if issue.get("state") == "CLOSED":
                sys.exit(f"issue #{num} is closed — nothing to fix.")
        chosen = describe(issue, state_by_num)
        chosen["explicit"] = True
        emit(chosen, args.json)
        return

    # auto-pick
    candidates = []
    for issue in open_issues:
        d = describe(issue, state_by_num)
        if d["picked"]:
            continue
        if d["is_epic"] and not args.include_epics:
            continue
        if d["open_blockers"]:
            continue
        candidates.append(d)

    if not candidates:
        sys.exit("No ready, unpicked issue found. (All are picked, blocked, or epics.)")

    candidates.sort(key=lambda d: (priority_rank(set(d["labels"])), len(d["blockers"]), d["number"]))
    emit(candidates[0], args.json, alternatives=candidates[1:4])


def emit(chosen: dict, as_json: bool, alternatives: list[dict] | None = None) -> None:
    if as_json:
        print(json.dumps(chosen, indent=2))
        return
    print(f"Selected #{chosen['number']}: {chosen['title']}")
    print(f"  priority: {chosen['priority'] or '—'}")
    print(f"  labels:   {', '.join(chosen['labels'])}")
    print(f"  branch:   {chosen['branch']}")
    if chosen.get("blockers"):
        print(f"  blockers: {chosen['blockers']} (open: {chosen['open_blockers'] or 'none'})")
    if chosen.get("picked"):
        print("  ⚠ already has a status label (picked/in-review)")
    if chosen.get("is_epic"):
        print("  ⚠ this is an epic — consider splitting before working it")
    if alternatives:
        print("\nNext in line:")
        for a in alternatives:
            print(f"  #{a['number']} [{a['priority'] or '—'}] {a['title']}")


if __name__ == "__main__":
    main()

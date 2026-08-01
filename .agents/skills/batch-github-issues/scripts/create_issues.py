#!/usr/bin/env python3
"""Batch-create GitHub issues from a TOML plan.

Reads a plan describing labels, milestones, and issues (with priority/size/scope
labels and `blocked_by` sequencing), then creates everything on a repo via the
`gh` CLI in dependency order. Idempotent: a lock file records which keys were
already created so re-running only fills gaps. Supports --dry-run.

Usage:
    python create_issues.py plan.toml [--dry-run] [--repo owner/name] [--state path]

Requires: Python 3.11+ (stdlib tomllib) and an authenticated `gh` CLI.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path


def run(cmd: list[str], *, capture: bool = True) -> str:
    """Run a command, returning stdout. Raises with stderr on failure."""
    result = subprocess.run(cmd, capture_output=capture, text=True)
    if result.returncode != 0:
        sys.exit(f"command failed: {' '.join(cmd)}\n{result.stderr or result.stdout}")
    return (result.stdout or "").strip()


def resolve_repo(plan_meta: dict, override: str | None) -> str:
    if override:
        return override
    if plan_meta.get("repo"):
        return plan_meta["repo"]
    return run(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])


def topo_sort(issues: list[dict]) -> list[dict]:
    """Order issues so every blocker precedes the issues it blocks."""
    by_key = {i["key"]: i for i in issues}
    ordered: list[dict] = []
    state: dict[str, int] = {}  # 0 = visiting, 1 = done

    def visit(key: str, trail: list[str]) -> None:
        if state.get(key) == 1:
            return
        if state.get(key) == 0:
            cycle = " -> ".join(trail + [key])
            sys.exit(f"dependency cycle detected: {cycle}")
        if key not in by_key:
            sys.exit(f"blocked_by references unknown key: {key}")
        state[key] = 0
        for dep in by_key[key].get("blocked_by", []):
            visit(dep, trail + [key])
        state[key] = 1
        ordered.append(by_key[key])

    for issue in issues:
        visit(issue["key"], [])
    return ordered


def validate(plan: dict) -> None:
    issues = plan.get("issues", [])
    keys = [i["key"] for i in issues]
    if len(keys) != len(set(keys)):
        dupes = {k for k in keys if keys.count(k) > 1}
        sys.exit(f"duplicate issue keys: {', '.join(sorted(dupes))}")
    label_names = {l["name"] for l in plan.get("labels", [])}
    milestone_titles = {m["title"] for m in plan.get("milestones", [])}
    for issue in issues:
        for label in issue.get("labels", []):
            if label_names and label not in label_names:
                print(f"  ! warning: issue '{issue['key']}' uses undeclared label '{label}'")
        ms = issue.get("milestone")
        if ms and milestone_titles and ms not in milestone_titles:
            print(f"  ! warning: issue '{issue['key']}' uses undeclared milestone '{ms}'")


def ensure_labels(repo: str, labels: list[dict]) -> None:
    for label in labels:
        cmd = [
            "gh", "label", "create", label["name"], "-R", repo,
            "--color", label.get("color", "ededed").lstrip("#"),
            "--force",
        ]
        if label.get("description"):
            cmd += ["--description", label["description"]]
        run(cmd)
        print(f"  label ✓ {label['name']}")


def ensure_milestones(repo: str, milestones: list[dict]) -> dict[str, int]:
    existing_raw = run(["gh", "api", "-X", "GET",
                        f"repos/{repo}/milestones", "-f", "state=all", "--paginate"])
    title_to_number: dict[str, int] = {}
    if existing_raw:
        for m in json.loads(existing_raw):
            title_to_number[m["title"]] = m["number"]
    for ms in milestones:
        if ms["title"] in title_to_number:
            print(f"  milestone ✓ {ms['title']} (exists)")
            continue
        cmd = ["gh", "api", "-X", "POST", f"repos/{repo}/milestones",
               "-f", f"title={ms['title']}"]
        if ms.get("description"):
            cmd += ["-f", f"description={ms['description']}"]
        if ms.get("due_on"):
            cmd += ["-f", f"due_on={ms['due_on']}"]
        created = json.loads(run(cmd))
        title_to_number[ms["title"]] = created["number"]
        print(f"  milestone + {ms['title']} (created #{created['number']})")
    return title_to_number


def sequencing_block(issue: dict, numbers: dict[str, int], blocks_map: dict[str, list[str]]) -> str:
    """Render a human + machine readable dependency footer."""
    lines: list[str] = []
    blocked_by = [k for k in issue.get("blocked_by", []) if k in numbers]
    blocks = [k for k in blocks_map.get(issue["key"], []) if k in numbers]
    if not blocked_by and not blocks:
        return ""
    lines.append("\n\n---\n\n### 🔗 Sequencing")
    if blocked_by:
        refs = ", ".join(f"#{numbers[k]}" for k in blocked_by)
        lines.append(f"- ⛔ **Blocked by:** {refs} — do these first.")
    if blocks:
        refs = ", ".join(f"#{numbers[k]}" for k in blocks)
        lines.append(f"- 🚧 **Blocks:** {refs} — these wait on this one.")
    return "\n".join(lines)


def create_issue(repo: str, issue: dict, milestone_numbers: dict[str, int]) -> int:
    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
        fh.write(issue["body"])
        body_path = fh.name
    cmd = ["gh", "issue", "create", "-R", repo,
           "--title", issue["title"], "--body-file", body_path]
    for label in issue.get("labels", []):
        cmd += ["--label", label]
    if issue.get("milestone"):
        cmd += ["--milestone", issue["milestone"]]
    url = run(cmd)
    Path(body_path).unlink(missing_ok=True)
    match = re.search(r"/issues/(\d+)", url)
    if not match:
        sys.exit(f"could not parse issue number from: {url}")
    return int(match.group(1))


def update_body(repo: str, number: int, body: str) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as fh:
        fh.write(body)
        body_path = fh.name
    run(["gh", "issue", "edit", str(number), "-R", repo, "--body-file", body_path])
    Path(body_path).unlink(missing_ok=True)


def main() -> None:
    ap = argparse.ArgumentParser(description="Batch-create GitHub issues from a TOML plan.")
    ap.add_argument("plan", help="path to the TOML plan file")
    ap.add_argument("--repo", help="owner/name (overrides plan + current repo)")
    ap.add_argument("--dry-run", action="store_true", help="print the plan without creating anything")
    ap.add_argument("--state", help="lock file path (default: <plan>.lock.json)")
    args = ap.parse_args()

    plan_path = Path(args.plan)
    plan = tomllib.loads(plan_path.read_text())
    meta = plan.get("meta", {})
    issues = plan.get("issues", [])

    print("Validating plan…")
    validate(plan)
    ordered = topo_sort(issues)

    # reverse dependency map: blocker_key -> [keys it blocks]
    blocks_map: dict[str, list[str]] = {}
    for issue in issues:
        for dep in issue.get("blocked_by", []):
            blocks_map.setdefault(dep, []).append(issue["key"])

    if args.dry_run:
        print(f"\nDRY RUN — would target repo: {meta.get('repo') or args.repo or '(current)'}")
        print(f"\nLabels ({len(plan.get('labels', []))}):")
        for l in plan.get("labels", []):
            print(f"  • {l['name']}")
        print(f"\nMilestones ({len(plan.get('milestones', []))}):")
        for m in plan.get("milestones", []):
            print(f"  • {m['title']}")
        print(f"\nIssues in creation order ({len(ordered)}):")
        for n, issue in enumerate(ordered, 1):
            deps = issue.get("blocked_by", [])
            dep_str = f"  ⛔ blocked_by: {', '.join(deps)}" if deps else ""
            print(f"  {n:>2}. [{issue['key']}] {issue['title']}")
            print(f"      {' · '.join(issue.get('labels', []))} | {issue.get('milestone', '—')}{dep_str}")
        print("\n(no changes made — drop --dry-run to create)")
        return

    repo = resolve_repo(meta, args.repo)
    print(f"\nTarget repo: {repo}")

    state_path = Path(args.state) if args.state else plan_path.with_suffix(".lock.json")
    state: dict[str, dict] = {}
    if state_path.exists():
        state = json.loads(state_path.read_text())
    numbers: dict[str, int] = {k: v["number"] for k, v in state.items()}

    print("\nEnsuring labels…")
    ensure_labels(repo, plan.get("labels", []))
    print("\nEnsuring milestones…")
    milestone_numbers = ensure_milestones(repo, plan.get("milestones", []))

    print("\nCreating issues (dependency order)…")
    for issue in ordered:
        key = issue["key"]
        if key in state:
            print(f"  skip ✓ [{key}] already created as #{state[key]['number']}")
            continue
        number = create_issue(repo, issue, milestone_numbers)
        numbers[key] = number
        url = f"https://github.com/{repo}/issues/{number}"
        state[key] = {"number": number, "url": url, "title": issue["title"]}
        state_path.write_text(json.dumps(state, indent=2))
        print(f"  + #{number} [{key}] {issue['title']}")

    print("\nWiring sequencing footers…")
    for issue in ordered:
        block = sequencing_block(issue, numbers, blocks_map)
        if not block:
            continue
        update_body(repo, numbers[issue["key"]], issue["body"] + block)
        print(f"  ↳ #{numbers[issue['key']]} dependencies linked")

    print(f"\nDone. {len(numbers)} issues tracked in {state_path}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Safe, idempotent storage hygiene for a T3 Code AI coding server.

Only removes clearly orphaned/stale temporary and cache files:
  1. Orphaned /var/tmp/t3-tmp/claude-1000/* dirs whose worktree no longer exists (>30m old)
  2. Stale /var/tmp/t3-tmp/node-compile-cache files (>24h old)
  3. Stale top-level /var/tmp/t3-tmp scratch/temp entries (>7d old, not active in ps)
  4. /var/tmp/go-cache when no `go` build process is running
  5. npm cache (~/.npm/_cacache) when no `npm` process is running
"""

import argparse
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

HOME = Path.home()
WORKTREES_ROOT = HOME / ".t3" / "worktrees"
T3_TMP = Path("/var/tmp/t3-tmp")
CLAUDE_TMP = T3_TMP / "claude-1000"
NODE_COMPILE_CACHE = T3_TMP / "node-compile-cache"
GO_CACHE = Path("/var/tmp/go-cache")
NPM_CACACHE = HOME / ".npm" / "_cacache"


def dir_size(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    if path.is_file() or path.is_symlink():
        try:
            return path.lstat().st_size
        except OSError:
            return 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total


def get_running_commands() -> list[str]:
    try:
        out = subprocess.check_output(["ps", "-eo", "args="], text=True)
        return [line.strip() for line in out.splitlines() if line.strip()]
    except Exception:
        return []


def has_process(cmds: list[str], needle: str) -> bool:
    for line in cmds:
        if "storage-hygiene.py" in line:
            continue
        if needle in line:
            return True
    return False


def get_existing_encoded_worktrees() -> set[str]:
    encoded = set()
    if WORKTREES_ROOT.is_dir():
        for proj in WORKTREES_ROOT.iterdir():
            if not proj.is_dir():
                continue
            for wt in proj.iterdir():
                if wt.is_dir():
                    enc = str(wt).replace("/", "-").replace(".", "-")
                    encoded.add(enc)
    return encoded


def run_hygiene(dry_run: bool = False) -> dict:
    now = time.time()
    cmds = get_running_commands()
    existing_wts = get_existing_encoded_worktrees()
    actions = []
    total_freed = 0

    # 1. Orphaned claude-1000 worktree temp directories
    if CLAUDE_TMP.is_dir():
        prefix = str(WORKTREES_ROOT).replace("/", "-").replace(".", "-") + "-"
        for entry in CLAUDE_TMP.iterdir():
            if not entry.name.startswith(prefix) or not entry.is_dir():
                continue
            if entry.name in existing_wts:
                continue
            if has_process(cmds, entry.name):
                continue
            try:
                age_sec = now - entry.stat().st_mtime
            except OSError:
                continue
            if age_sec < 1800:
                continue
            sz = dir_size(entry)
            if not dry_run:
                shutil.rmtree(entry, ignore_errors=True)
            total_freed += sz
            actions.append({"category": "orphaned-claude-tmp", "path": str(entry), "bytes": sz})

    # 2. Stale node-compile-cache files (>24h old)
    if NODE_COMPILE_CACHE.is_dir():
        ncc_freed = 0
        for root, dirs, files in os.walk(NODE_COMPILE_CACHE, topdown=False):
            for f in files:
                fp = os.path.join(root, f)
                try:
                    st = os.lstat(fp)
                    if (now - st.st_mtime) > 86400:
                        if not dry_run:
                            os.unlink(fp)
                        ncc_freed += st.st_size
                except OSError:
                    pass
            if not dry_run:
                for d in dirs:
                    try:
                        os.rmdir(os.path.join(root, d))
                    except OSError:
                        pass
        if ncc_freed > 0:
            total_freed += ncc_freed
            actions.append({
                "category": "node-compile-cache",
                "path": str(NODE_COMPILE_CACHE),
                "bytes": ncc_freed,
            })

    # 3. Stale top-level /var/tmp/t3-tmp entries (>7 days old)
    keep_names = {"claude-1000", "node-compile-cache", "tsx-1000", "gh-cli-cache", "playwright-transform-cache-1000"}
    if T3_TMP.is_dir():
        for entry in T3_TMP.iterdir():
            if entry.name in keep_names:
                continue
            if has_process(cmds, entry.name):
                continue
            try:
                st = entry.lstat()
            except OSError:
                continue
            if (now - st.st_mtime) < 7 * 86400:
                continue
            sz = dir_size(entry)
            if not dry_run:
                if entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry, ignore_errors=True)
                else:
                    try:
                        entry.unlink()
                    except OSError:
                        pass
            total_freed += sz
            actions.append({"category": "stale-t3-tmp", "path": str(entry), "bytes": sz})

    # 4. /var/tmp/go-cache when no go build is active
    go_running = any(
        (line.split()[0].endswith("/go") or line.split()[0] == "go")
        for line in cmds
        if line.split() and "storage-hygiene.py" not in line
    )
    if GO_CACHE.is_dir() and not go_running:
        sz = dir_size(GO_CACHE)
        if sz > 10 * 1024 * 1024:
            if not dry_run:
                for child in GO_CACHE.iterdir():
                    if child.is_dir() and not child.is_symlink():
                        shutil.rmtree(child, ignore_errors=True)
                    else:
                        try:
                            child.unlink()
                        except OSError:
                            pass
            total_freed += sz
            actions.append({"category": "go-cache", "path": str(GO_CACHE), "bytes": sz})

    # 5. npm cache when no npm process is active
    npm_running = any("npm" in line.split()[0] for line in cmds if line.split() and "storage-hygiene.py" not in line)
    if NPM_CACACHE.is_dir() and not npm_running:
        sz = dir_size(NPM_CACACHE)
        if sz > 50 * 1024 * 1024:
            if not dry_run:
                shutil.rmtree(NPM_CACACHE, ignore_errors=True)
            total_freed += sz
            actions.append({"category": "npm-cache", "path": str(NPM_CACACHE), "bytes": sz})

    return {
        "dryRun": dry_run,
        "freedBytes": total_freed,
        "freedMB": round(total_freed / (1024 * 1024), 1),
        "actionCount": len(actions),
        "actions": sorted(actions, key=lambda a: -a["bytes"])[:25],
        "timestamp": int(now * 1000),
    }


def main():
    parser = argparse.ArgumentParser(description="Safe storage hygiene for T3 Code server")
    parser.add_argument("--dry-run", action="store_true", help="Report what would be cleaned without deleting")
    parser.add_argument("--json", action="store_true", help="Output JSON summary")
    args = parser.parse_args()

    result = run_hygiene(dry_run=args.dry_run)
    if args.json:
        print(json.dumps(result))
    else:
        mode = "[DRY RUN] " if result["dryRun"] else ""
        print(f"{mode}Cleaned {result['actionCount']} targets, freed {result['freedMB']} MB")
        for a in result["actions"]:
            print(f"  {a['bytes'] / (1024 * 1024):7.1f} MB  [{a['category']}] {a['path']}")


if __name__ == "__main__":
    main()

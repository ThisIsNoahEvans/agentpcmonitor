#!/usr/bin/env python3
"""Safe, idempotent storage hygiene for a T3 Code + GitHub Runners server.

Only removes clearly orphaned/stale temporary and cache files:
  1. Orphaned /var/tmp/t3-tmp/claude-1000/* dirs whose worktree no longer exists (>30m old)
  2. Stale /var/tmp/t3-tmp/node-compile-cache files (>24h old)
  3. Stale top-level /var/tmp/t3-tmp scratch/temp entries (>7d old, not active in ps)
  4. /var/tmp/go-cache when no `go` build process is running
  5. npm cache (~/.npm/_cacache) when no `npm` process is running
  6. Idle GitHub Actions self-hosted runners (~/actions-runner/*/.runner):
     - NEVER touches a runner while busy (Runner.Worker active in cmdline or cwd)
     - NEVER touches .runner, .credentials*, bin/, externals/, config.sh, or today's _diag/
     - Cleans _work/<repo>/ checkouts and _work/_temp/* when idle
     - Cleans _work/_tool/* ONLY when root disk usage >= 80%
     - Cleans _diag/*.log older than 14 days (never current day)
     - Cleans ~/actions-runner/_dl/*.tar.gz strictly older than installed runner version
  7. Docker (only when NO runner is busy):
     - Runs `docker builder prune -f --filter until=72h` and `docker image prune -f`
     - NEVER runs `docker system prune -a` or volume pruning
  Never touches ~/Android/Sdk or ~/.local/share/jdk.
"""

import argparse
import datetime
import json
import os
import re
import shutil
import stat
import subprocess
import time
from pathlib import Path

def load_dotenv() -> None:
    env_path = Path(__file__).resolve().parent.parent / ".env"
    try:
        raw = env_path.read_text(encoding="utf-8")
    except OSError:
        return
    for line in raw.splitlines():
        trimmed = line.strip()
        if not trimmed or trimmed.startswith("#") or "=" not in trimmed:
            continue
        key, val = trimmed.split("=", 1)
        key = key.strip()
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key):
            continue
        if key in os.environ:
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        os.environ[key] = val


HYGIENE_HOME_ENV = os.environ.get("APM_HYGIENE_HOME", "").strip()
ISOLATED_HYGIENE_HOME = bool(HYGIENE_HOME_ENV)

if not ISOLATED_HYGIENE_HOME:
    load_dotenv()

if ISOLATED_HYGIENE_HOME:
    HOME = Path(HYGIENE_HOME_ENV).expanduser()
    T3_HOME = HOME / ".t3"
    WORKTREES_ROOT = T3_HOME / "worktrees"
    RUNNERS_ROOT = HOME / "actions-runner"
    T3_TMP = HOME / "t3-tmp"
    GO_CACHE = HOME / "go-cache"
    NPM_CACACHE = HOME / ".npm" / "_cacache"
else:
    HOME = Path.home()
    T3_HOME = Path(os.environ.get("T3CODE_HOME") or (HOME / ".t3")).expanduser()
    WORKTREES_ROOT = T3_HOME / "worktrees"
    RUNNERS_ROOT = Path(os.environ.get("APM_RUNNERS_DIR") or (HOME / "actions-runner")).expanduser()
    T3_TMP = Path(os.environ.get("APM_T3_TMP_DIR") or "/var/tmp/t3-tmp").expanduser()
    GO_CACHE = Path(os.environ.get("APM_GO_CACHE_DIR") or "/var/tmp/go-cache").expanduser()
    NPM_CACACHE = HOME / ".npm" / "_cacache"

CLAUDE_TMP = T3_TMP / f"claude-{os.getuid()}"
NODE_COMPILE_CACHE = T3_TMP / "node-compile-cache"

RUNNER_WORK_RESERVED = {"_actions", "_PipelineMapping", "_temp", "_tool", "_update"}
TOOL_PRUNE_DISK_PCT = 80.0
DIAG_RETENTION_DAYS = 14


def dir_size(path: Path) -> int:
    try:
        st = os.lstat(path)
    except OSError:
        return 0
    if not stat.S_ISDIR(st.st_mode):
        return st.st_size

    root_dev = st.st_dev
    total = 0
    stack = [os.fspath(path)]
    visited_dirs: set[tuple[int, int]] = {(st.st_dev, st.st_ino)}

    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        if entry.is_symlink():
                            total += entry.stat(follow_symlinks=False).st_size
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            dir_st = entry.stat(follow_symlinks=False)
                            if dir_st.st_dev != root_dev:
                                continue
                            key = (dir_st.st_dev, dir_st.st_ino)
                            if key not in visited_dirs:
                                visited_dirs.add(key)
                                stack.append(entry.path)
                        else:
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        pass
        except OSError:
            pass
    return total


def get_running_processes() -> list[tuple[int, str]]:
    try:
        out = subprocess.check_output(["ps", "-eo", "pid=,args="], text=True)
        procs = []
        for line in out.splitlines():
            m = re.match(r"^\s*(\d+)\s+(.*)$", line)
            if m:
                procs.append((int(m.group(1)), m.group(2).strip()))
        return procs
    except Exception:
        return []


def has_process(cmds: list[str], needle: str) -> bool:
    for line in cmds:
        if "storage-hygiene.py" in line:
            continue
        if needle in line:
            return True
    return False


def get_root_disk_used_pct() -> float:
    try:
        usage = shutil.disk_usage("/")
        if usage.total > 0:
            return (usage.used / usage.total) * 100.0
    except OSError:
        pass
    return 0.0


def parse_semver(ver: str) -> tuple[int, ...] | None:
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", ver)
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def is_runner_busy(runner_dir: Path, procs: list[tuple[int, str]]) -> bool:
    prefix = str(runner_dir.resolve()) + os.sep
    work_prefix = str((runner_dir / "_work").resolve())
    for pid, args in procs:
        if "storage-hygiene.py" in args:
            continue
        if "Runner.Worker" in args and prefix in args:
            return True
        if work_prefix in args:
            return True
        if "Runner.Worker" in args:
            try:
                cwd = os.readlink(f"/proc/{pid}/cwd")
                if cwd == str(runner_dir.resolve()) or cwd.startswith(prefix):
                    return True
            except OSError:
                pass
    return False


def get_installed_runner_version(runner_dir: Path) -> tuple[int, ...] | None:
    deps_file = runner_dir / "bin" / "Runner.Listener.deps.json"
    if deps_file.is_file():
        try:
            text = deps_file.read_text(encoding="utf-8", errors="ignore")
            m = re.search(r'"Runner\.Listener/(\d+\.\d+\.\d+)"', text)
            if m:
                return parse_semver(m.group(1))
        except OSError:
            pass
    return None


def get_existing_encoded_worktrees() -> set[str]:
    encoded = set()
    if WORKTREES_ROOT.is_dir() and not WORKTREES_ROOT.is_symlink():
        try:
            projs = list(WORKTREES_ROOT.iterdir())
        except OSError:
            return encoded
        for proj in projs:
            if proj.is_symlink() or not proj.is_dir():
                continue
            try:
                wts = list(proj.iterdir())
            except OSError:
                continue
            for wt in wts:
                if not wt.is_symlink() and wt.is_dir():
                    enc = str(wt).replace("/", "-").replace(".", "-")
                    encoded.add(enc)
    return encoded


def clean_github_runners(
    dry_run: bool,
    now: float,
    procs: list[tuple[int, str]],
    actions: list[dict],
) -> int:
    if not RUNNERS_ROOT.is_dir():
        return 0

    freed = 0
    root_pct = get_root_disk_used_pct()
    disk_tight = root_pct >= TOOL_PRUNE_DISK_PCT
    today_utc = datetime.datetime.fromtimestamp(now, tz=datetime.timezone.utc).date()
    today_local = datetime.datetime.fromtimestamp(now).date()
    installed_versions: list[tuple[int, ...]] = []

    for entry in sorted(RUNNERS_ROOT.iterdir()):
        if not entry.is_dir() or entry.name.startswith("_"):
            continue
        runner_cfg = entry / ".runner"
        if not runner_cfg.is_file():
            continue

        ver = get_installed_runner_version(entry)
        if ver:
            installed_versions.append(ver)

        # NEVER touch a runner directory while it is busy
        if is_runner_busy(entry, procs):
            continue

        work_dir = entry / "_work"
        if work_dir.is_dir():
            # 1. Clean _work/<repo>/ checkouts
            for child in work_dir.iterdir():
                if child.name in RUNNER_WORK_RESERVED:
                    continue
                sz = dir_size(child)
                if sz == 0 and not child.exists():
                    continue
                if not dry_run:
                    if child.is_dir() and not child.is_symlink():
                        shutil.rmtree(child, ignore_errors=True)
                    else:
                        try:
                            child.unlink()
                        except OSError:
                            pass
                freed += sz
                actions.append({"category": "gh-runner-work", "path": str(child), "bytes": sz})

            # 2. Clean _work/_temp/*
            temp_dir = work_dir / "_temp"
            if temp_dir.is_dir():
                temp_freed = 0
                for child in temp_dir.iterdir():
                    sz = dir_size(child)
                    if not dry_run:
                        if child.is_dir() and not child.is_symlink():
                            shutil.rmtree(child, ignore_errors=True)
                        else:
                            try:
                                child.unlink()
                            except OSError:
                                pass
                    temp_freed += sz
                if temp_freed > 0:
                    freed += temp_freed
                    actions.append({"category": "gh-runner-temp", "path": str(temp_dir), "bytes": temp_freed})

            # 3. Prune _work/_tool/* ONLY when root disk is tight (>= 80%)
            tool_dir = work_dir / "_tool"
            if disk_tight and tool_dir.is_dir():
                tool_freed = 0
                for child in tool_dir.iterdir():
                    sz = dir_size(child)
                    if not dry_run:
                        if child.is_dir() and not child.is_symlink():
                            shutil.rmtree(child, ignore_errors=True)
                        else:
                            try:
                                child.unlink()
                            except OSError:
                                pass
                    tool_freed += sz
                if tool_freed > 0:
                    freed += tool_freed
                    actions.append({"category": "gh-runner-tool-cache", "path": str(tool_dir), "bytes": tool_freed})

        # 4. Clean _diag logs older than 14 days (never current day)
        diag_dir = entry / "_diag"
        if diag_dir.is_dir():
            diag_freed = 0
            cutoff = now - (DIAG_RETENTION_DAYS * 86400)
            for child in diag_dir.iterdir():
                if not child.is_file() or not child.name.endswith(".log"):
                    continue
                try:
                    st = child.lstat()
                except OSError:
                    continue
                file_utc_date = datetime.datetime.fromtimestamp(st.st_mtime, tz=datetime.timezone.utc).date()
                file_local_date = datetime.datetime.fromtimestamp(st.st_mtime).date()
                if file_utc_date == today_utc or file_local_date == today_local:
                    continue
                if st.st_mtime >= cutoff:
                    continue
                if not dry_run:
                    try:
                        child.unlink()
                    except OSError:
                        pass
                diag_freed += st.st_size
            if diag_freed > 0:
                freed += diag_freed
                actions.append({"category": "gh-runner-diag", "path": str(diag_dir), "bytes": diag_freed})

    # 5. Clean ~/actions-runner/_dl/*.tar.gz strictly older than the installed version
    dl_dir = RUNNERS_ROOT / "_dl"
    if dl_dir.is_dir() and installed_versions:
        min_installed = min(installed_versions)
        for tarball in dl_dir.glob("*.tar.gz"):
            if not tarball.is_file():
                continue
            ver = parse_semver(tarball.name)
            if not ver or ver >= min_installed:
                continue
            try:
                sz = tarball.lstat().st_size
            except OSError:
                continue
            if not dry_run:
                try:
                    tarball.unlink()
                except OSError:
                    pass
            freed += sz
            actions.append({"category": "gh-runner-dl", "path": str(tarball), "bytes": sz})

    return freed


def parse_docker_size(text: str) -> int:
    m = re.search(r"Total reclaimed space:\s*([\d.]+)\s*([kKmMgGtT]?i?[bB])", text)
    if not m:
        return 0
    val = float(m.group(1))
    unit = m.group(2).upper()
    mult = {
        "B": 1,
        "KB": 1000,
        "KIB": 1024,
        "MB": 1000**2,
        "MIB": 1024**2,
        "GB": 1000**3,
        "GIB": 1024**3,
        "TB": 1000**4,
        "TIB": 1024**4,
    }.get(unit, 1)
    return int(val * mult)


def any_runner_busy(procs: list[tuple[int, str]]) -> bool:
    if not RUNNERS_ROOT.is_dir():
        return False
    for entry in RUNNERS_ROOT.iterdir():
        if entry.is_dir() and not entry.name.startswith("_") and (entry / ".runner").is_file():
            if is_runner_busy(entry, procs):
                return True
    return False


def clean_docker(
    dry_run: bool,
    procs: list[tuple[int, str]],
    actions: list[dict],
) -> int:
    if ISOLATED_HYGIENE_HOME:
        return 0
    if not shutil.which("docker"):
        return 0
    if any_runner_busy(procs):
        return 0

    if dry_run:
        return 0

    freed = 0
    for cat, cmd in (
        ("docker-builder-prune", ["docker", "builder", "prune", "-f", "--filter", "until=72h"]),
        ("docker-image-prune", ["docker", "image", "prune", "-f"]),
    ):
        try:
            out = subprocess.check_output(cmd, text=True, stderr=subprocess.STDOUT, timeout=60)
            sz = parse_docker_size(out)
            if sz > 0:
                freed += sz
                actions.append({"category": cat, "path": " ".join(cmd), "bytes": sz})
        except Exception:
            pass
    return freed


def run_hygiene(dry_run: bool = False) -> dict:
    now = time.time()
    procs = get_running_processes()
    cmds = [args for _, args in procs]
    existing_wts = get_existing_encoded_worktrees()
    actions = []
    total_freed = 0

    # 1. Orphaned claude-1000 worktree temp directories
    if CLAUDE_TMP.is_dir() and not CLAUDE_TMP.is_symlink():
        prefix = str(WORKTREES_ROOT).replace("/", "-").replace(".", "-") + "-"
        for entry in CLAUDE_TMP.iterdir():
            if entry.is_symlink() or not entry.name.startswith(prefix) or not entry.is_dir():
                continue
            if entry.name in existing_wts:
                continue
            if has_process(cmds, entry.name):
                continue
            try:
                age_sec = now - entry.lstat().st_mtime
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
    if NODE_COMPILE_CACHE.is_dir() and not NODE_COMPILE_CACHE.is_symlink():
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
    uid = os.getuid()
    keep_names = {
        "claude-1000",
        CLAUDE_TMP.name,
        "node-compile-cache",
        "tsx-1000",
        f"tsx-{uid}",
        "gh-cli-cache",
        "playwright-transform-cache-1000",
        f"playwright-transform-cache-{uid}",
    }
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

    # 6. Idle GitHub Actions self-hosted runners
    total_freed += clean_github_runners(dry_run, now, procs, actions)

    # 7. Safe Docker prune (only when NO runner is busy; never -a or volumes)
    total_freed += clean_docker(dry_run, procs, actions)

    return {
        "dryRun": dry_run,
        "freedBytes": total_freed,
        "freedMB": round(total_freed / (1024 * 1024), 1),
        "actionCount": len(actions),
        "actions": sorted(actions, key=lambda a: -a["bytes"])[:25],
        "timestamp": int(now * 1000),
    }


def main():
    parser = argparse.ArgumentParser(description="Safe storage hygiene for T3 Code + GitHub Runners server")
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

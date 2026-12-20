#!/usr/bin/env -S python3 -IBS
"""Rehearse a committed local tree with this checkout's controller."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "packages/docs-harness/scripts"
CONFIG = ".docs-harness/config.json"
BLOCKS = {"AGENTS.md": "managed-entry", "CLAUDE.md": "claude-bridge"}


class Stop(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Stop(reason)


def environment(base):
    home = base / "home"
    home.mkdir()
    binaries = base / "bin"
    binaries.mkdir()
    (binaries / "git").symlink_to("/usr/bin/git")
    return dict(PATH=str(binaries), HOME=str(home), TMPDIR=str(base), LC_ALL="C",
                GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0",
                GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1",
                GIT_CONFIG_COUNT="3", GIT_CONFIG_KEY_0="core.hooksPath",
                GIT_CONFIG_VALUE_0=os.devnull,
                # Fixture commits must settle before taking filesystem inventories.
                GIT_CONFIG_KEY_1="maintenance.auto", GIT_CONFIG_VALUE_1="false",
                GIT_CONFIG_KEY_2="gc.auto", GIT_CONFIG_VALUE_2="0",
                DO_NOT_TRACK="1", NO_UPDATE_NOTIFIER="1")


def git(repo, env, *args, data=b""):
    return subprocess.run(["git", *args], cwd=repo, env=env, input=data,
                          capture_output=True, check=True, timeout=120).stdout


def objects(source):
    require(source.is_absolute() and source.resolve() == source, "local_path_required")
    meta = source / ".git"
    require(not meta.is_symlink(), "unsafe_metadata")
    if meta.is_file():
        line = meta.read_text().rstrip("\n")
        link = Path(line.removeprefix("gitdir: "))
        require(line.startswith("gitdir: ") and link.is_absolute() and link.resolve() == link
                and link.parent.name == "worktrees" and link.parent.parent.name == ".git"
                and not (link / "gitdir").is_symlink()
                and (link / "gitdir").read_text().strip() == str(meta), "unsafe_worktree")
        meta = link.parent.parent
    db = meta / "objects"
    require(db.is_dir() and db.resolve() == db and (meta / "HEAD").is_file()
            and not (db / "info/alternates").exists(), "unsupported_repository")
    return db


def export(repo, env, db, oid):
    # Read objects from a fresh Git context. Never load the source config or index.
    reader_dir = repo.parent / "reader"
    reader_dir.mkdir()
    git(reader_dir, env, "init", "-q", "--template=")
    reader = dict(env, GIT_OBJECT_DIRECTORY=str(db))
    require(git(reader_dir, reader, "cat-file", "-t", oid) == b"commit\n", "not_commit")
    tree = git(reader_dir, reader, "ls-tree", "-rz", oid)
    files = []
    for record in tree.split(b"\0")[:-1]:
        header, name = record.split(b"\t", 1)
        mode, kind, blob = header.split()
        require(mode in (b"100644", b"100755") and kind == b"blob", "link_or_submodule")
        parts = name.decode().split("/")
        require(all(p.casefold() not in ("", ".", "..", ".git") and "\\" not in p
                    for p in parts), "unsafe_path")
        files.append((repo.joinpath(*parts), mode, blob))
    stream = io.BytesIO(git(reader_dir, reader, "cat-file", "--batch",
                            data=b"".join(blob + b"\n" for _, _, blob in files)))
    for path, mode, blob in files:
        actual, kind, size = stream.readline().split()
        require(actual == blob and kind == b"blob", "invalid_object")
        path.parent.mkdir(exist_ok=True, parents=True)
        require(path.resolve().is_relative_to(repo), "unsafe_path")
        with path.open("xb") as out:
            out.write(stream.read(int(size)))
        require(stream.read(1) == b"\n", "invalid_object")
        path.chmod(int(mode, 8) & 0o777)
    # Also catch filesystem aliases of .git before Git sees any exported file.
    require(not (repo / ".git").exists(), "unsafe_path")
    git(repo, env, "init", "-q", "--template=")
    # Disable attribute-driven transformations in the disposable repository.
    info = repo / ".git/info"
    info.mkdir(exist_ok=True)
    (info / "attributes").write_text("* -text -filter -ident !working-tree-encoding -diff\n")
    git(repo, env, "add", "-f", ".")
    git(repo, env, "-c", "user.name=Local", "-c", "user.email=local@invalid",
        "commit", "--allow-empty", "-qm", "baseline")
    require(git(repo, env, "ls-tree", "-rz", "HEAD") == tree, "export_mismatch")


def snapshot(repo, *, watch_writes=False):
    result = {}
    for parent, dirs, names in os.walk(repo):
        if watch_writes:
            info = Path(parent).stat()
            result[Path(parent).relative_to(repo).as_posix()] = (
                info.st_mode, info.st_mtime_ns, info.st_ctime_ns)
        elif Path(parent) == repo:
            dirs.remove(".git")
        for name in dirs + names:
            path = Path(parent) / name
            require(not path.is_symlink(), "unexpected_link")
            if path.is_file():
                info = path.stat()
                state = (info.st_mode, hashlib.sha256(path.read_bytes()).digest())
                if watch_writes:
                    state += (info.st_mtime_ns, info.st_ctime_ns)
                result[path.relative_to(repo).as_posix()] = state
    return result


def controller(repo, env, *args):
    # Only non-preview operations normally append local usage events.
    preview = args[0] == "project" and "--apply" not in args
    bootstrap = ("import sys; sys.path.insert(0,sys.argv.pop(1)); import harness; "
                 "harness.record_usage_invoke=lambda *args:None; sys.exit(harness.main())")
    if preview:
        before = snapshot(repo, watch_writes=True)
        entry = [str(ROOT / "scripts/harness.py")]
    else:
        entry = ["-c", bootstrap, str(SCRIPTS)]
    try:
        proc = subprocess.run([sys.executable, "-IBS", *entry, *args,
                               "--target", str(repo), "--json"], cwd=repo.parent,
                              env=env, input=b"", capture_output=True, timeout=180)
    finally:
        if preview:
            require(snapshot(repo, watch_writes=True) == before, "preview_wrote")
    result = json.loads(proc.stdout)
    if result.get("code") == "install_conflict":
        raise Stop("install_conflict")
    return proc.returncode, result


def upgrade(repo, env, apply=False):
    code, result = controller(repo, env, "project", "upgrade", "--host", "skip",
                              *(["--apply"] if apply else []))
    require(result.get("source_is_target") is False and result["source"] == str(SCRIPTS.parent)
            and result["host_hook"]["selected_host"] == "skip", "controller_refused")
    if apply:
        require((code, result["status"], result["delivery_status"]) in (
            (3, "needs_delivery", "pending_commit"), (0, "upgraded", "in_head")), "apply_failed")
    else:
        require(code == 0 and result["write_performed"] is False and not result["manual_migrations"]
                and result["apply_completion_possible"], "preview_conflict")
    return result


def assets(repo, env):
    code, data = controller(repo, env, "assets-check")
    require((code, data["status"]) in ((0, "passed"), (1, "failed")), "assets_error")
    return dict(passed=code == 0, failures=len(data["failures"]), warnings=len(data["warnings"]))


def plan(changes, before):
    paths = set()
    for item in changes:
        path, action = item["path"], item["action"]
        require((action == "create" and path not in before)
                or (action == "update" and path in before and
                    (path == CONFIG or path.startswith(("scripts/", "plan-templates/"))))
                or (path in BLOCKS and action in ("create_or_merge", "update_managed_block"))
                or (path == "docs/INDEX.md" and re.fullmatch(
                    "create_(plan|adr|knowledge|acceptance)_index_block", action)), "unknown_change")
        paths.add(path)
    return paths


def preserve(old, repo, paths):
    for name in paths:
        if not (old / name).exists():
            continue
        if name == CONFIG:
            original = json.loads((old / name).read_bytes())
            updated = json.loads((repo / name).read_bytes())
            for key in ("direct_mode", "knowledge", "migration"):
                require(original.get(key, {}).keys() <= updated[key].keys(), "config_conflict")
            require(original.keys() <= updated.keys() and
                    all(original.get(k, updated[k]) == updated[k] for k in
                        ("usage_log", "installed_at")), "config_conflict")
        if name not in BLOCKS and name != "docs/INDEX.md":
            continue
        before, after = (base.joinpath(name).read_bytes() for base in (old, repo))
        if name in BLOCKS:
            marker = b"<!-- docs-harness:" + BLOCKS[name].encode()
            start, end = marker + b":start -->", marker + b":end -->"
            require(after.count(start) == after.count(end) == 1, "invalid_block")
            if start in before:
                require(before.partition(start)[0] == after.partition(start)[0]
                        and before.partition(end)[2] == after.partition(end)[2], "outside_block")
                continue
        require(after.startswith(before), "outside_block")


def mode_changes(before, after):
    # Git tracks the owner execute bit. Never emit arbitrary input paths.
    changes = []
    for path in sorted(before.keys() & after.keys()):
        old, new = ("100755" if tree[path][0] & 0o100 else "100644"
                    for tree in (before, after))
        if old != new:
            changes.append(dict(file=path if path == "scripts/harness.py" else "other",
                                previous=old, current=new,
                                content_changed=before[path][1] != after[path][1]))
    return changes


def rehearse(source, oid, base, report):
    db = objects(source)
    require(re.fullmatch("[0-9a-f]{40}", oid), "full_commit_required")
    env = environment(base)
    repo, old = base / "consumer", base / "backup"
    repo.mkdir()
    report["stage"] = "export"
    export(repo, env, db, oid)
    report["commit"] = oid[:12]
    before = snapshot(repo)
    shutil.copytree(repo, old)
    try:
        report["stage"] = "assets_before"
        report["before"] = assets(repo, env)
        report["stage"] = "preview"
        changes = upgrade(repo, env)["changes"]
        paths = plan(changes, before)
        report["planned_files"] = len(paths)
        require(snapshot(repo) == before, "preview_wrote")
        report["stage"] = "apply"
        result = upgrade(repo, env, True)
        report.update(status=result["status"], delivery=result["delivery_status"])
        after = snapshot(repo)
        report["mode_changes"] = mode_changes(before, after)
        delta = {p for p in before.keys() | after.keys() if before.get(p) != after.get(p)}
        require(changes == result["planned_changes"] and paths == set(result["changed"]) == delta,
                "manifest_mismatch")
        preserve(old, repo, paths)
        report.update(matched_files=len(delta), outside_preserved=True)
        report["stage"] = "repeat"
        require(not upgrade(repo, env)["changes"], "unstable")
        report["stable"] = True
        report["stage"] = "assets_after"
        report["after"] = assets(repo, env)
        report["asset_delta"] = {k: report["after"][k] - report["before"][k]
                                 for k in ("failures", "warnings")}
        require(snapshot(repo) == after and not any((base / "home").iterdir()), "side_effect")
        require(report["after"]["passed"], "assets_failed")
    finally:
        shutil.rmtree(repo)
        old.rename(repo)
        report["rollback"] = (snapshot(repo) == before and
                              not git(repo, env, "status", "--porcelain", "--ignored"))
        require(report["rollback"], "rollback_failed")
    report["stage"] = "complete"


def main(args):
    report = dict(ok=False, stage="input", host="skip", remote_verified=False)
    try:
        require(len(args) == 2, "expected_absolute_source_and_commit")
        with tempfile.TemporaryDirectory(dir="/tmp") as folder:
            rehearse(Path(args[0]), args[1], Path(folder).resolve(), report)
        report["ok"] = True
    except Stop as exc:
        report["error"] = str(exc)
    except Exception:
        report["error"] = "invalid_input_or_tool_failure"
    print(json.dumps(report, sort_keys=True))
    return int(not report["ok"])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

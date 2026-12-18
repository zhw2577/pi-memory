"""Preview or copy pi-memory files with hash verification; never switch configuration."""

import argparse
import hashlib
import json
import os
import pathlib
import shutil
import sys


def snapshot(directory):
    result = {}
    for current, directories, files in os.walk(directory, followlinks=False):
        for name in directories + files:
            item = pathlib.Path(current) / name
            if item.is_symlink() or (hasattr(item, "is_junction") and item.is_junction()):
                raise ValueError("Memory tree contains a link; resolve it before migration")
        for name in files:
            item = pathlib.Path(current) / name
            with item.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            result[item.relative_to(directory).as_posix()] = {"sha256": digest, "bytes": item.stat().st_size}
    return result


def migrate(source, target, apply=False, pi_paused=False):
    source = source.expanduser().resolve(strict=True)
    target = target.expanduser().resolve()
    if not source.is_dir():
        raise ValueError("Source must be a directory")
    if source == target or source in target.parents or target in source.parents:
        raise ValueError("Source and target must be separate, non-nested directories")
    if target.exists():
        raise ValueError("Target already exists; no files will be overwritten")
    before = snapshot(source)
    digest = hashlib.sha256(json.dumps(before, sort_keys=True).encode()).hexdigest()
    report = {
        "status": "preview", "source": str(source), "target": str(target),
        "files": len(before), "bytes": sum(item["bytes"] for item in before.values()),
        "tree_sha256": digest,
        "next": "Pause Pi memory writes, copy/verify, then switch Pi and qmd paths and enable the Codex plugin.",
    }
    if apply:
        if not pi_paused:
            raise ValueError("--apply requires --pi-paused after Pi writers have been paused")
        shutil.copytree(source, target, copy_function=shutil.copy2, dirs_exist_ok=False)
        if snapshot(source) != before or snapshot(target) != before:
            raise ValueError("Files changed during copy; configuration was not switched. Keep source and inspect the new target.")
        report["status"] = "copied_verified"
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=pathlib.Path, default=pathlib.Path.home() / ".pi/agent/memory")
    parser.add_argument("--target", type=pathlib.Path, default=pathlib.Path.home() / ".agent-memory")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--pi-paused", action="store_true")
    args = parser.parse_args()
    try:
        print(json.dumps(migrate(args.source, args.target, args.apply, args.pi_paused), ensure_ascii=True))
    except (OSError, ValueError) as error:
        print(json.dumps({"status": "failed", "error": str(error)}, ensure_ascii=True), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

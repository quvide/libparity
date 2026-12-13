#!/usr/bin/env python3
"""Tags and publishes libparity releases.

`tag` is run by hand and is the only way release tags are made.
`publish` is run by .github/workflows/release.yml for a pushed tag.
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Optional, Sequence

ROOT = Path(__file__).resolve().parent
ENGINES = ROOT / "engines"
BRANCH = "main"
TAG_CORPORA = ("public", "private")
PUBLISH_CORPORA = ("public",)
ENGINE_VERSION_SOURCE = "engines/typescript/src/Analysis.ts"


class ReleaseError(Exception):
    pass


def git(*args: str, check: bool = True) -> str:
    out = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)
    if check and out.returncode != 0:
        raise ReleaseError(f"git {' '.join(args)}: {out.stderr.strip()}")
    return out.stdout.strip()


def search(path: Path, pattern: str) -> Optional[str]:
    match = re.search(pattern, path.read_text(), re.MULTILINE | re.DOTALL)
    return match.group(1) if match else None


def manifest_versions() -> dict[str, Optional[str]]:
    ts = ENGINES / "typescript"
    lock = json.loads((ts / "package-lock.json").read_text())
    cargo_lock = ENGINES / "rust" / "Cargo.lock"
    versions = {
        "engines/typescript/package.json": json.loads((ts / "package.json").read_text()).get("version"),
        "engines/typescript/package-lock.json": lock.get("version"),
        "engines/typescript/package-lock.json (packages)": lock.get("packages", {}).get("", {}).get("version"),
        "engines/cpp/CMakeLists.txt": search(ENGINES / "cpp" / "CMakeLists.txt", r"^project\(\s*libparity\s+VERSION\s+(\S+)"),
    }
    for crate in ("libparity", "conform-port"):
        versions[f"engines/rust/{crate}/Cargo.toml"] = search(
            ENGINES / "rust" / crate / "Cargo.toml", r'^\[package\].*?^version\s*=\s*"([^"]+)"')
        versions[f"engines/rust/Cargo.lock ({crate})"] = search(
            cargo_lock, rf'^name = "{crate}"\nversion = "([^"]+)"')
    return versions


def check_manifests(version: str) -> None:
    wrong = [f"  {name}: {found or 'no version'}" for name, found in manifest_versions().items() if found != version]
    if wrong:
        raise ReleaseError(f"manifests that are not at {version}:\n" + "\n".join(wrong))


def check_tree(version: str) -> None:
    if git("status", "--porcelain"):
        raise ReleaseError("the working tree has uncommitted changes")
    branch = git("branch", "--show-current")
    if branch != BRANCH:
        raise ReleaseError(f"releases are tagged on {BRANCH}, not {branch or 'a detached HEAD'}")
    if git("tag", "--list", version):
        raise ReleaseError(f"tag {version} exists")


def run_checks(corpora: Sequence[str]) -> None:
    for corpus in corpora:
        for args in (["corpus", "reference"], ["test"]):
            print(f"== ./run.py --corpus {corpus} {' '.join(args)}", flush=True)
            if subprocess.run([str(ROOT / "run.py"), "--corpus", corpus, *args], cwd=ROOT).returncode != 0:
                raise ReleaseError(f"{' '.join(args)} failed on the {corpus} corpus; see .logs/")


def engine_version(source: str) -> Optional[str]:
    match = re.search(r"^export const ENGINE_VERSION = (\d+)", source, re.MULTILINE)
    return match.group(1) if match else None


def engine_version_line() -> str:
    current = engine_version((ROOT / ENGINE_VERSION_SOURCE).read_text())
    if current is None:
        raise ReleaseError(f"no ENGINE_VERSION in {ENGINE_VERSION_SOURCE}")
    previous_tag = git("describe", "--tags", "--abbrev=0", check=False)
    if not previous_tag:
        return f"ENGINE_VERSION {current}."
    previous = engine_version(git("show", f"{previous_tag}:{ENGINE_VERSION_SOURCE}", check=False))
    if previous == current:
        return f"ENGINE_VERSION {current}, unchanged since {previous_tag}."
    return f"ENGINE_VERSION {current}, was {previous or 'unknown'} in {previous_tag}."


def create_tag(version: str) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".txt") as message:
        message.write(f"libparity {version}\n\n{engine_version_line()}\n\n")
        message.flush()
        # --cleanup=whitespace keeps lines that start with #, so Markdown headings survive
        rc = subprocess.run(["git", "tag", "--annotate", "--edit", "--cleanup=whitespace",
                             "--file", message.name, version], cwd=ROOT).returncode
    if rc != 0 or not git("tag", "--list", version):
        raise ReleaseError("no tag created")


def tag(version: str) -> None:
    check_tree(version)
    check_manifests(version)
    run_checks(TAG_CORPORA)
    create_tag(version)
    print(f"\nTagged {version}. Publish it with:\n  git push --atomic origin {BRANCH} {version}\n"
          f"Before pushing, the message can be redone with:\n  git tag -a -f --cleanup=whitespace {version} {version}^{{}}")


def tag_message(version: str, part: str) -> str:
    return git("tag", "--list", f"--format=%(contents:{part})", version)


def pack() -> Path:
    ts = ENGINES / "typescript"
    out = subprocess.run(["npm", "pack", "--json"], cwd=ts, stdout=subprocess.PIPE, text=True)
    if out.returncode != 0:
        raise ReleaseError("npm pack failed")
    return ts / json.loads(out.stdout)[0]["filename"]


def publish(version: str, dry_run: bool) -> None:
    if git("cat-file", "-t", f"refs/tags/{version}", check=False) != "tag":
        raise ReleaseError(f"{version} is not an annotated tag; tags are created with ./release.py tag")
    if git("rev-parse", "HEAD") != git("rev-parse", f"{version}^{{commit}}"):
        raise ReleaseError(f"HEAD is not the commit tagged {version}")
    check_manifests(version)
    run_checks(PUBLISH_CORPORA)
    tarball = pack()
    with tempfile.NamedTemporaryFile("w", suffix=".md") as notes:
        notes.write(tag_message(version, "body") + "\n")
        notes.flush()
        cmd = ["gh", "release", "create", version, str(tarball), "--verify-tag",
               "--title", tag_message(version, "subject"), "--notes-file", notes.name]
        if dry_run:
            print(f"\ndry run, not running: {shlex.join(cmd)}\n\n{Path(notes.name).read_text()}", end="")
        elif subprocess.run(cmd, cwd=ROOT).returncode != 0:
            raise ReleaseError("gh release create failed")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", metavar="<command>", required=True)
    tag_parser = commands.add_parser("tag", help="check the release and create its annotated tag")
    publish_parser = commands.add_parser("publish", help="create the GitHub release of a tag (run by the release workflow)")
    publish_parser.add_argument("--dry-run", action="store_true", help="everything except creating the release")
    for sub in (tag_parser, publish_parser):
        sub.add_argument("version", help="major.minor.patch, also the tag name")
    ns = parser.parse_args()
    if not re.fullmatch(r"\d+\.\d+\.\d+", ns.version):
        parser.error(f"{ns.version!r} is not major.minor.patch")
    try:
        if ns.command == "tag":
            tag(ns.version)
        else:
            publish(ns.version, ns.dry_run)
    except ReleaseError as e:
        print(f"release.py: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

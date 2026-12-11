#!/usr/bin/env python3
"""Validate instruction-fidelity repo artifacts.

Hard failures (exit 1):
- SKILL.md frontmatter: name present, version is semver (X.Y.Z)
- evals/evals.json: valid JSON, skill_name matches frontmatter,
  ids are exactly 1..N unique/contiguous, every eval is an object with
  prompt, expected_output, and at least one non-blank expectation
- Local markdown links in SKILL.md, README.md, references/*.md resolve
  (http(s)/file/mailto/anchor/absolute targets are skipped as
  external/examples)
- Coverage map in references/verification-protocols-and-evidence-ledger.md:
  bidirectional eval-ID consistency (every eval mapped, no unknown IDs),
  heading range matches the max eval ID, no empty Eval(s) cell marked Full,
  no unclassified coverage rows, and the coverage section must exist
  before the Evidence section
- README version tokens (vX.Y.Z), if any, match the frontmatter version
- Tier 1 section of the verification-protocols reference exists before
  Tier 2 and references scripts/validate.py (validator self-guard)
- Trap headings in the rationalization reference are exactly 1..N
  contiguous/unique, their count matches the README claim, and the
  coverage map references the last trap
- CHANGELOG.md contains a heading for the current frontmatter version
- ASCII box rows have uniform width within each box (SKILL.md, references/)
- With --embedded <path>: payload file hashes match the embedded copy
  byte-for-byte (missing embedded path/files, missing standalone
  payload files, extra/missing references, or drift fail)
- With --release: standalone checks plus the embedded drift-check against
  the sibling superagent copy in one command (missing sibling fails;
  --embedded overrides its path)

Warnings (exit stays 0): coverage rows classified Partial or Gap.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
failures: list[str] = []
warnings: list[str] = []
_failed_reads: set[Path] = set()


def fail(msg: str) -> None:
    failures.append(msg)
    print(f"FAIL {msg}")


def ok(msg: str) -> None:
    print(f"PASS {msg}")


def warn(msg: str) -> None:
    warnings.append(msg)
    print(f"WARN {msg}")


def read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        if path not in _failed_reads:
            _failed_reads.add(path)
            try:
                label = str(path.relative_to(ROOT))
            except ValueError:
                label = str(path)
            fail(f"missing/unreadable file: {label} ({exc})")
        return ""


# --- CLI arguments (parsed first so --help exits before checks) -------------
parser = argparse.ArgumentParser(description="Validate instruction-fidelity repo artifacts.")
parser.add_argument("--embedded", metavar="PATH",
                    help="embedded copy root; byte-compare payload hashes against this repo")
parser.add_argument("--release", action="store_true",
                    help="also drift-check the sibling superagent embedded copy (../superagent/.agents/skills/instruction-fidelity) unless --embedded overrides the path")
args = parser.parse_args()


# --- Frontmatter -----------------------------------------------------------
skill_text = read(ROOT / "SKILL.md")
skill_lines = skill_text.splitlines()
fm_text = ""
if skill_lines and skill_lines[0].strip() == "---":
    for idx in range(1, len(skill_lines)):
        if skill_lines[idx].strip() == "---":
            fm_text = "\n".join(skill_lines[1:idx])
            break
m = re.search(r"^name:\s*(.+)$", fm_text, re.MULTILINE)
name = m.group(1).strip() if m else ""
if name:
    ok(f"frontmatter name={name!r}")
else:
    fail("SKILL.md frontmatter missing name")

m = re.search(r"^version:\s*(\d+\.\d+\.\d+)\s*$", fm_text, re.MULTILINE)
version = m.group(1) if m else ""
if version:
    ok(f"frontmatter version={version}")
else:
    fail("SKILL.md frontmatter missing/invalid semver version")

# --- Evals JSON ------------------------------------------------------------
eval_ids: list[int] = []
evals_path = ROOT / "evals" / "evals.json"
try:
    raw_evals = read(evals_path)
    data = {} if evals_path in _failed_reads else json.loads(raw_evals)
except Exception as exc:  # noqa: BLE001 - report any parse failure as FAIL
    fail(f"evals/evals.json invalid JSON: {exc}")
    data = {}

eval_failures_before = len(failures)
if data:
    if data.get("skill_name") == name and name:
        ok(f"evals skill_name matches frontmatter ({name!r})")
    else:
        fail(f"evals skill_name={data.get('skill_name')!r} != frontmatter name={name!r}")
    evals = data.get("evals", [])
    eval_ids = [e.get("id") for e in evals if isinstance(e, dict)]
    expected_ids = list(range(1, len(evals) + 1))
    if not evals:
        fail("eval ids: evals list is empty")
    elif eval_ids == expected_ids:
        ok(f"eval ids exactly 1..{len(evals)} contiguous/unique")
    else:
        fail(f"eval ids {eval_ids} != expected {expected_ids}")
    for ev in evals:
        if not isinstance(ev, dict):
            fail(f"eval entry not an object: {ev!r}")
            continue
        if not str(ev.get("prompt", "")).strip():
            fail(f"eval {ev.get('id')}: empty prompt")
        if not str(ev.get("expected_output", "")).strip():
            fail(f"eval {ev.get('id')}: empty expected_output")
        exps = ev.get("expectations") or []
        if not exps or not all(str(x).strip() for x in exps):
            fail(f"eval {ev.get('id')}: expectations missing/empty")
    if evals and len(failures) == eval_failures_before:
        ok(f"all {len(evals)} evals have prompt/expected_output/expectations")

# --- Local links -----------------------------------------------------------
LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
md_files = [ROOT / "SKILL.md", ROOT / "README.md"] + sorted(
    (ROOT / "references").glob("*.md")
)
checked = 0
broken: list[str] = []
for path in md_files:
    for target in LINK_RE.findall(read(path)):
        t = target.strip()
        if t.startswith(("http://", "https://", "file://", "mailto:", "#")):
            continue
        if re.match(r"^[a-zA-Z]:[\\/]", t):
            continue
        t = unquote(t.split("#", 1)[0]).strip()
        if not t:
            continue
        checked += 1
        if not (path.parent / t).exists():
            broken.append(f"{path.relative_to(ROOT)} -> {t}")
if checked == 0:
    fail("local markdown links: none checked")
elif broken:
    for b in broken:
        fail(f"broken local link: {b}")
else:
    ok(f"local markdown links resolve ({checked} checked)")

# --- Coverage map <-> eval IDs (bidirectional) -----------------------------
vpath = ROOT / "references" / "verification-protocols-and-evidence-ledger.md"
vtext = read(vpath)
v_ok = vpath not in _failed_reads
s = vtext.find("Rule-to-Eval Coverage Map")
e = vtext.find("## 3. Evidence")
if not v_ok:
    pass
elif s == -1 or e == -1 or e <= s:
    fail("coverage map section not found in verification-protocols reference")
else:
    section = vtext[s:e]
    hm = re.search(r"evals 1[–-](\d+)", section)
    if hm and eval_ids and int(hm.group(1)) == max(eval_ids):
        ok(f"coverage heading range 1-{hm.group(1)} matches max eval id")
    else:
        fail(f"coverage heading range {hm.group(1) if hm else None!r} != max eval id {max(eval_ids) if eval_ids else None}")
    mapped: set[int] = set()
    full_rows = partial_rows = gap_rows = 0
    for line in section.splitlines():
        if not line.startswith("|"):
            continue
        cells = [c.strip() for c in line.split("|")]
        if len(cells) < 5:
            continue
        rule, eval_cell, coverage = cells[1], cells[2], cells[3]
        if rule == "Rule" or set(rule) <= set(":- "):
            continue
        ids = [int(x) for x in re.findall(r"\d+", eval_cell)] if eval_cell not in ("—", "-", "") else []
        mapped.update(ids)
        if coverage.startswith("Full"):
            full_rows += 1
            if not ids:
                fail(f"coverage row marked Full with empty Eval(s) cell: {rule}")
        elif coverage.startswith("Partial"):
            partial_rows += 1
            warn(f"coverage row Partial: {rule} (evals {ids})")
        elif "Gap" in coverage:
            gap_rows += 1
            warn(f"coverage row Gap: {rule}")
        else:
            fail(f"coverage row unclassified ({coverage!r}): {rule}")
    missing = sorted(set(eval_ids) - mapped)
    unknown = sorted(mapped - set(eval_ids))
    if missing:
        fail(f"evals not mapped in coverage map: {missing}")
    if unknown:
        fail(f"coverage map references unknown eval ids: {unknown}")
    if not missing and not unknown and eval_ids:
        ok(f"coverage map <-> evals bidirectional consistent ({len(eval_ids)} evals, "
           f"{full_rows} Full rows, {partial_rows} Partial, {gap_rows} Gap)")

# --- Tier 1 self-reference ---------------------------------------------------
t1s = vtext.find("### Tier 1:")
t1e = vtext.find("### Tier 2:", t1s) if t1s != -1 else -1
if not v_ok:
    pass
elif t1s == -1 or t1e == -1 or t1e <= t1s:
    fail("Tier 1 section not found in verification-protocols reference")
elif "scripts/validate.py" in vtext[t1s:t1e]:
    ok("Tier 1 section references scripts/validate.py")
else:
    fail("Tier 1 section does not reference scripts/validate.py")

# --- Version consistency (README tokens) -----------------------------------
readme_text = read(ROOT / "README.md")
tokens = re.findall(r"\bv(\d+\.\d+\.\d+)\b", readme_text)
stale = [t for t in tokens if t != version]
if stale:
    fail(f"README version tokens {stale} != frontmatter version {version}")
elif version:
    ok(f"README version tokens consistent with frontmatter ({version}; tokens={tokens})")
else:
    fail("README version tokens unchecked: frontmatter version missing")

# --- Trap catalog count consistency ------------------------------------------
tpath = ROOT / "references" / "rationalization-defense-and-failure-modes.md"
trap_text = read(tpath)
t_ok = tpath not in _failed_reads
trap_nums = [int(x) for x in re.findall(r"^### Trap (\d+):", trap_text, re.MULTILINE)]
if not t_ok:
    pass
elif trap_nums and trap_nums == list(range(1, len(trap_nums) + 1)):
    ok(f"trap headings exactly 1..{len(trap_nums)} contiguous/unique")
else:
    fail(f"trap heading numbers {trap_nums} are not exactly 1..{len(trap_nums)} contiguous/unique")
trap_n = len(trap_nums)
rm = re.search(r"(\d+) common AI rationalization traps", readme_text)
if not t_ok:
    pass
elif rm and int(rm.group(1)) == trap_n:
    ok(f"README trap count matches headings ({trap_n})")
else:
    fail(f"README trap count claim {rm.group(1) if rm else None!r} != trap headings {trap_n}")
map_refs = [int(x) for x in re.findall(r"Trap (\d+)", vtext[s:e])] if s != -1 and e > s else []
if trap_n in map_refs:
    ok(f"coverage map references Trap {trap_n}")
elif v_ok and t_ok:
    fail(f"coverage map does not reference Trap {trap_n} (refs={map_refs})")

# --- Changelog current-version heading ---------------------------------------
changelog_text = read(ROOT / "CHANGELOG.md")
if version and re.search(rf"^## \[{re.escape(version)}\]", changelog_text, re.MULTILINE):
    ok(f"CHANGELOG contains heading for current version ({version})")
else:
    fail(f"CHANGELOG missing heading for current version ({version})")

# --- ASCII box width consistency ---------------------------------------------
def _box_groups(lines: list[str]) -> list[list[tuple[int, str]]]:
    groups: list[list[tuple[int, str]]] = []
    current: list[tuple[int, str]] = []
    for idx, line in enumerate(lines, start=1):
        if line.lstrip(" ").startswith(("┌", "├", "│", "└")):
            current.append((idx, line))
        elif current:
            groups.append(current)
            current = []
    if current:
        groups.append(current)
    return groups


box_failures_before = len(failures)
groups_checked = 0
for path in [ROOT / "SKILL.md"] + sorted((ROOT / "references").glob("*.md")):
    for group in _box_groups(read(path).splitlines()):
        groups_checked += 1
        widths = sorted({len(line) for _, line in group})
        if len(widths) != 1:
            fail(f"ASCII box width mismatch in {path.relative_to(ROOT)} lines {group[0][0]}-{group[-1][0]}: widths={widths}")
if groups_checked == 0:
    fail("ASCII box widths: none checked")
elif len(failures) == box_failures_before:
    ok(f"ASCII box widths consistent ({groups_checked} groups checked)")

# --- Embedded copy drift (--embedded) --------------------------------------
emb_arg = args.embedded
if args.release and not emb_arg:
    emb_arg = str(ROOT.parent / "superagent" / ".agents" / "skills" / "instruction-fidelity")
if emb_arg:
    emb = Path(emb_arg)
    if not emb.is_dir():
        if args.release and not args.embedded:
            fail(f"--release embedded sibling not found: {emb} (pass --embedded <path> to override)")
        else:
            fail(f"--embedded path not a directory: {emb}")
    else:
        def sha256(p: Path) -> str:
            h = hashlib.sha256()
            with p.open("rb") as fh:
                for chunk in iter(lambda: fh.read(65536), b""):
                    h.update(chunk)
            return h.hexdigest()

        rel_files = ["SKILL.md", "README.md", "LICENSE", "CHANGELOG.md", "evals/evals.json", "scripts/validate.py"]
        rel_files += [f"references/{p.name}" for p in sorted((ROOT / "references").glob("*.md"))]
        src_ref_names = sorted(p.name for p in (ROOT / "references").glob("*.md"))
        emb_ref_names = sorted(p.name for p in (emb / "references").glob("*.md")) if (emb / "references").is_dir() else []
        if emb_ref_names != src_ref_names:
            fail(f"embedded references set differs: embedded={emb_ref_names} standalone={src_ref_names}")
        same = 0
        missing: list[str] = []
        drift: list[str] = []
        for rel in rel_files:
            sp, dp = ROOT / rel, emb / rel
            if not sp.exists():
                fail(f"standalone payload file missing: {rel}")
            elif not dp.exists():
                missing.append(rel)
            elif sha256(sp) == sha256(dp):
                same += 1
            else:
                drift.append(rel)
        for rel in missing:
            fail(f"embedded missing payload file: {rel}")
        for rel in drift:
            fail(f"embedded drift (hash mismatch): {rel}")
        if not missing and not drift and emb_ref_names == src_ref_names:
            ok(f"embedded payload identical ({same}/{len(rel_files)} files sha256 match: {emb})")
        else:
            print(f"embedded identical {same}/{len(rel_files)} files; drifting={drift + missing}; references_match={emb_ref_names == src_ref_names}")

print(f"SUMMARY failures={len(failures)} warnings={len(warnings)}")
sys.exit(1 if failures else 0)

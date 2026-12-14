#!/usr/bin/env python3
"""
Standalone CLI Film Scan & Lightroom Classic (.lrcat) Auditor.
Walks FILM_ROOT (including inside .zip archives without extracting), queries
read-only copies of .lrcat catalogs, and outputs CSV or JSON audit reports.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import urllib.parse
import zipfile
from dataclasses import asdict, dataclass
from pathlib import Path

YMP_YEAR_RE = re.compile(r"(?:^|/)(ymp[\s_-]*20\d{2}/.+)$", re.IGNORECASE)

IMAGE_EXTENSIONS = {
    ".dng", ".cr2", ".cr3", ".nef", ".arw", ".raf",
    ".orf", ".rw2", ".pef", ".srw", ".tif", ".tiff",
    ".jpg", ".jpeg", ".png", ".webp",
}

LIGHTROOM_QUERY = """
SELECT
    rf.absolutePath || f.pathFromRoot || lf.idx_filename AS full_path,
    lf.idx_filename AS filename,
    (
        SELECT COUNT(*)
        FROM Adobe_libraryImageDevelopHistoryStep h
        WHERE h.image = img.id_local AND h.name LIKE 'Export%'
    ) AS export_steps,
    (
        SELECT COUNT(*)
        FROM AgLibraryPublishedCollectionImage pci
        WHERE pci.image = img.id_local
    ) AS published_count
FROM AgLibraryFile lf
JOIN AgLibraryFolder f ON lf.folder = f.id_local
JOIN AgLibraryRootFolder rf ON f.rootFolder = rf.id_local
JOIN Adobe_images img ON img.rootFile = lf.id_local;
"""


@dataclass
class AuditRecord:
    roll_name: str
    filename: str
    rel_path: str
    normalized_path: str
    in_zip: bool
    zip_archive: str
    size_bytes: int
    lr_status: str  # exported | imported | unimported
    export_count: int
    catalog: str


def normalize_path(raw_path: str, anchor: str) -> str:
    clean = raw_path.replace("\\", "/").strip()
    lower_clean = clean.lower()
    for part in anchor.split(","):
        clean_anchor = part.replace("\\", "/").strip().strip("/")
        if clean_anchor:
            idx = lower_clean.find(clean_anchor.lower())
            if idx != -1:
                return clean[idx + len(clean_anchor):].lstrip("/").lower()
    ymp_match = YMP_YEAR_RE.search(clean)
    if ymp_match:
        return ymp_match.group(1).lstrip("/").lower()
    return clean.lstrip("/").lower()


def open_lrcat_readonly(lrcat_path: Path) -> tuple[sqlite3.Connection, Path | None]:
    encoded = urllib.parse.quote(str(lrcat_path.resolve()))
    uri = f"file:{encoded}?mode=ro&immutable=1"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        conn.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return conn, None
    except sqlite3.Error:
        tmp_dir = Path(tempfile.mkdtemp(prefix="lrcat_audit_"))
        tmp_copy = tmp_dir / lrcat_path.name
        shutil.copy2(lrcat_path, tmp_copy)
        conn = sqlite3.connect(str(tmp_copy), timeout=5.0)
        return conn, tmp_dir


def load_lightroom_index(catalog_dir: Path, anchor: str) -> dict[str, tuple[int, str]]:
    """
    Returns dict[normalized_path -> (export_count, catalog_filename)].
    """
    index: dict[str, tuple[int, str]] = {}
    if not catalog_dir.exists():
        return index

    for lrcat_path in sorted(catalog_dir.rglob("*.lrcat")):
        tmp_dir: Path | None = None
        conn: sqlite3.Connection | None = None
        try:
            conn, tmp_dir = open_lrcat_readonly(lrcat_path)
            cursor = conn.execute(LIGHTROOM_QUERY)
            for full_path, _filename, export_steps, published_count in cursor:
                if not full_path:
                    continue
                norm = normalize_path(str(full_path), anchor)
                exports = int(export_steps or 0) + int(published_count or 0)
                prev = index.get(norm)
                if prev is None or exports > prev[0]:
                    index[norm] = (exports, lrcat_path.name)
        except sqlite3.Error as exc:
            print(f"[warn] Failed to query {lrcat_path.name}: {exc}", file=sys.stderr)
        finally:
            if conn is not None:
                conn.close()
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)

    return index


def is_ignored_name(name: str) -> bool:
    p = Path(name)
    base = p.name
    return (
        base.startswith("._")
        or base in {".DS_Store", "Thumbs.db"}
        or base.lower().endswith(".lrdata")
        or "__MACOSX" in p.parts
    )


def scan_filesystem(
    film_root: Path,
    lr_index: dict[str, tuple[int, str]],
    anchor: str,
    folder_keyword: str = "FILM",
) -> list[AuditRecord]:
    records: list[AuditRecord] = []
    if not film_root.exists():
        raise FileNotFoundError(f"FILM_ROOT does not exist: {film_root}")

    keywords = [k.strip().lower() for k in folder_keyword.split(",") if k.strip()]
    root_has_kw = any(kw in film_root.name.lower() for kw in keywords)

    for root, dirs, files in os.walk(film_root):
        dirs[:] = sorted(
            d
            for d in dirs
            if not d.startswith(".")
            and d != "__MACOSX"
            and not d.lower().endswith(".lrdata")
        )
        root_path = Path(root)

        for fname in sorted(files):
            fpath = root_path / fname
            if is_ignored_name(fname):
                continue

            ext = fpath.suffix.lower()
            rel_from_root = fpath.relative_to(film_root).as_posix()
            if keywords and not root_has_kw:
                parts = [p.lower() for p in Path(rel_from_root).parent.parts]
                if not any(kw in part for part in parts for kw in keywords):
                    continue

            if ext == ".zip":
                roll_name = fpath.parent.relative_to(film_root).as_posix()
                if roll_name == ".":
                    roll_name = fpath.stem
                try:
                    with zipfile.ZipFile(fpath, "r") as zf:
                        for info in zf.infolist():
                            if info.is_dir() or is_ignored_name(info.filename):
                                continue
                            m_ext = Path(info.filename).suffix.lower()
                            if m_ext not in IMAGE_EXTENSIONS:
                                continue
                            member_name = Path(info.filename).name
                            zip_dir_rel = fpath.parent.relative_to(film_root).as_posix()
                            candidate_a = (
                                f"{zip_dir_rel}/{member_name}"
                                if zip_dir_rel != "."
                                else member_name
                            )
                            candidate_b = (
                                f"{zip_dir_rel}/{fpath.stem}/{info.filename}"
                                if zip_dir_rel != "."
                                else f"{fpath.stem}/{info.filename}"
                            )
                            norm_a = normalize_path(candidate_a, anchor)
                            norm_b = normalize_path(candidate_b, anchor)
                            match = lr_index.get(norm_a) or lr_index.get(norm_b)
                            if match:
                                status = "exported" if match[0] > 0 else "imported"
                                exp_cnt, cat_name = match
                            else:
                                status = "unimported"
                                exp_cnt, cat_name = 0, ""

                            records.append(
                                AuditRecord(
                                    roll_name=roll_name,
                                    filename=member_name,
                                    rel_path=f"{rel_from_root}!{info.filename}",
                                    normalized_path=norm_a,
                                    in_zip=True,
                                    zip_archive=rel_from_root,
                                    size_bytes=info.file_size,
                                    lr_status=status,
                                    export_count=exp_cnt,
                                    catalog=cat_name,
                                )
                            )
                except zipfile.BadZipFile:
                    print(f"[warn] Corrupt zip skipped: {fpath}", file=sys.stderr)
                continue

            if ext not in IMAGE_EXTENSIONS:
                continue

            roll_name = fpath.parent.relative_to(film_root).as_posix()
            if roll_name == ".":
                roll_name = "(Root)"

            norm = normalize_path(str(fpath), anchor)
            if norm == str(fpath).lstrip("/").lower():
                norm = rel_from_root.lower()

            match = lr_index.get(norm)
            if match:
                status = "exported" if match[0] > 0 else "imported"
                exp_cnt, cat_name = match
            else:
                status = "unimported"
                exp_cnt, cat_name = 0, ""

            records.append(
                AuditRecord(
                    roll_name=roll_name,
                    filename=fname,
                    rel_path=rel_from_root,
                    normalized_path=norm,
                    in_zip=False,
                    zip_archive="",
                    size_bytes=fpath.stat().st_size,
                    lr_status=status,
                    export_count=exp_cnt,
                    catalog=cat_name,
                )
            )

    return records


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit film scans against Lightroom .lrcat files.")
    parser.add_argument("--film", default=os.getenv("FILM_ROOT", "/film"), help="Film root directory")
    parser.add_argument("--catalogs", default=os.getenv("CATALOG_DIR", "/catalogs"), help="Directory containing .lrcat copies")
    parser.add_argument("--anchor", default=os.getenv("PATH_ANCHOR", "BACKUPS/"), help="Shared path anchor for normalization")
    parser.add_argument("--folder-keyword", default=os.getenv("FILM_FOLDER_FILTER", "FILM"), help="Only audit folders containing this keyword (empty = all)")
    parser.add_argument("--format", choices=["summary", "csv", "json"], default="summary", help="Output format")
    parser.add_argument("--out", default="", help="Optional output file path (defaults to stdout)")
    parser.add_argument("--only-gaps", action="store_true", help="Only output unimported or never-exported files")
    args = parser.parse_args()

    lr_index = load_lightroom_index(Path(args.catalogs), args.anchor)
    records = scan_filesystem(Path(args.film), lr_index, args.anchor, args.folder_keyword)

    if args.only_gaps:
        output_records = [r for r in records if r.lr_status != "exported"]
    else:
        output_records = records

    if args.format == "summary":
        total = len(records)
        exported = sum(1 for r in records if r.lr_status == "exported")
        imported = sum(1 for r in records if r.lr_status == "imported")
        unimported = sum(1 for r in records if r.lr_status == "unimported")
        in_zip = sum(1 for r in records if r.in_zip)
        print(f"Indexed {len(lr_index)} Lightroom catalog entries.")
        print(f"Scanned {total} film files ({in_zip} inside .zip archives):")
        print(f"  Exported:               {exported}")
        print(f"  Imported (Not Exported):{imported}")
        print(f"  Missing from Lightroom: {unimported}")
        return 0

    stream = open(args.out, "w", newline="", encoding="utf-8") if args.out else sys.stdout
    try:
        if args.format == "json":
            json.dump([asdict(r) for r in output_records], stream, indent=2)
            stream.write("\n")
        elif args.format == "csv":
            fieldnames = list(AuditRecord.__dataclass_fields__.keys())
            writer = csv.DictWriter(stream, fieldnames=fieldnames)
            writer.writeheader()
            for rec in output_records:
                writer.writerow(asdict(rec))
    finally:
        if args.out:
            stream.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.parse
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import rawpy
from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, StreamingResponse
from PIL import Image, ImageOps

FILM_ROOT = Path(os.getenv("FILM_ROOT", "/film"))
CATALOG_DIR = Path(os.getenv("CATALOG_DIR", "/catalogs"))
CACHE_DIR = Path(os.getenv("CACHE_DIR", "/cache"))
OFFLINE_CSV_DIR = Path(os.getenv("OFFLINE_CSV_DIR", "/offline-csv"))
CACHE_CSV_DIR = CACHE_DIR / "offline_csv"
CACHE_CATALOG_DIR = CACHE_DIR / "catalogs"
THUMBS_DIR = CACHE_DIR / "thumbs"
INDEX_DB_PATH = CACHE_DIR / "film_audit.db"
PATH_ANCHOR = os.getenv("PATH_ANCHOR", "BACKUPS/")
FILM_FOLDER_FILTER = os.getenv("FILM_FOLDER_FILTER", "FILM").strip()
CSV_FOLDER_KEYWORD = os.getenv("CSV_FOLDER_KEYWORD", "FILM").strip().lower()
THUMB_SIZE = int(os.getenv("THUMB_SIZE", "400"))
SCAN_ON_STARTUP = os.getenv("SCAN_ON_STARTUP", "true").lower() == "true"

MAX_ZIP_MEMBER_BYTES = 300 * 1024 * 1024  # 300 MB safety cap per archive member
THUMB_NAME_RE = re.compile(r"^[a-f0-9]{32}\.jpg$")
CSV_NAME_RE = re.compile(r"^[A-Za-z0-9._ -]+\.(csv|tsv|txt)$", re.IGNORECASE)
LRCAT_NAME_RE = re.compile(r"^[A-Za-z0-9._ -]+\.lrcat$", re.IGNORECASE)
YMP_YEAR_RE = re.compile(r"(?:^|/)(ymp[\s_-]*20\d{2}/.+)$", re.IGNORECASE)

RAW_EXTENSIONS = {
    ".dng", ".cr2", ".cr3", ".nef", ".arw", ".raf",
    ".orf", ".rw2", ".pef", ".srw",
}
RASTER_EXTENSIONS = {".tif", ".tiff", ".jpg", ".jpeg", ".png", ".webp"}
IMAGE_EXTENSIONS = RAW_EXTENSIONS | RASTER_EXTENSIONS
DEFAULT_SCAN_EXTENSIONS = [".tif", ".tiff"]

scan_lock = threading.Lock()
scan_pause_event = threading.Event()
scan_pause_event.set()
scan_cancel_event = threading.Event()
thumb_locks_guard = threading.Lock()
thumb_locks: dict[str, threading.Lock] = {}
thumb_size_lock = threading.Lock()
_active_thumb_size: int = max(160, min(2400, THUMB_SIZE))
scan_state: dict[str, Any] = {
    "running": False,
    "paused": False,
    "phase": "idle",
    "processed": 0,
    "total": 0,
    "percent": 0,
    "current_file": "",
    "last_finished_at": None,
    "last_error": None,
    "scan_mode": "full_walk",
    "csv_matched_dirs": 0,
    "matched_film_roots": [],
}


class _ScanCancelled(Exception):
    pass


def _check_scan_control() -> None:
    if scan_cancel_event.is_set():
        raise _ScanCancelled()
    while not scan_pause_event.is_set():
        scan_state["paused"] = True
        if scan_cancel_event.is_set():
            raise _ScanCancelled()
        time.sleep(0.2)
    scan_state["paused"] = False


def get_active_thumb_size() -> int:
    with thumb_size_lock:
        return _active_thumb_size


def _get_thumb_lock(thumb_hash: str) -> threading.Lock:
    with thumb_locks_guard:
        lock = thumb_locks.get(thumb_hash)
        if lock is None:
            if len(thumb_locks) > 4096:
                thumb_locks.clear()
            lock = threading.Lock()
            thumb_locks[thumb_hash] = lock
        return lock


def _clear_cached_thumbs(conn: sqlite3.Connection) -> int:
    removed = 0
    if THUMBS_DIR.exists():
        for thumb_file in THUMBS_DIR.glob("*.jpg"):
            try:
                thumb_file.unlink()
                removed += 1
            except OSError:
                pass
    conn.execute("UPDATE files SET thumb_ready = 0")
    conn.execute("UPDATE rolls SET cover_thumb = ''")
    return removed


def _sync_thumb_size_state(conn: sqlite3.Connection) -> None:
    global _active_thumb_size
    rows = {
        r["key"]: r["value"]
        for r in conn.execute(
            "SELECT key, value FROM scan_meta WHERE key IN ('active_thumb_size', 'last_env_thumb_size')"
        ).fetchall()
    }
    env_size = max(160, min(2400, THUMB_SIZE))
    last_env = int(rows["last_env_thumb_size"]) if "last_env_thumb_size" in rows else None
    saved_active = int(rows["active_thumb_size"]) if "active_thumb_size" in rows else None

    if last_env is not None and last_env != env_size:
        # Compose/env THUMB_SIZE changed -> clear old thumbs so they regenerate at the new size
        _clear_cached_thumbs(conn)
        resolved_size = env_size
    elif saved_active is not None:
        resolved_size = saved_active
    else:
        # First time recording thumb size -> preserve any already-cached thumbs
        resolved_size = env_size

    conn.execute(
        """
        INSERT INTO scan_meta (key, value) VALUES ('last_env_thumb_size', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (str(env_size),),
    )
    conn.execute(
        """
        INSERT INTO scan_meta (key, value) VALUES ('active_thumb_size', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (str(resolved_size),),
    )
    conn.commit()
    with thumb_size_lock:
        _active_thumb_size = resolved_size


def update_active_thumb_size(new_size: int) -> dict[str, Any]:
    global _active_thumb_size
    clamped = max(160, min(2400, int(new_size)))
    with thumb_size_lock:
        prev = _active_thumb_size
        changed = clamped != prev
        _active_thumb_size = clamped

    removed = 0
    with get_db() as conn:
        if changed:
            removed = _clear_cached_thumbs(conn)
        conn.execute(
            """
            INSERT INTO scan_meta (key, value) VALUES ('active_thumb_size', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (str(clamped),),
        )
        conn.commit()
    return {
        "thumb_size": clamped,
        "previous_size": prev,
        "cleared_old_thumbs": changed,
        "removed_count": removed,
    }


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(INDEX_DB_PATH), check_same_thread=False, timeout=15.0)
    conn.row_factory = sqlite3.Row
    return conn


def _normalize_extensions(raw_exts: Any) -> list[str]:
    if not isinstance(raw_exts, (list, tuple, set)):
        return list(DEFAULT_SCAN_EXTENSIONS)
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw_exts:
        ext = str(item or "").strip().lower()
        if not ext:
            continue
        if not ext.startswith("."):
            ext = "." + ext
        if ext in IMAGE_EXTENSIONS and ext not in seen:
            seen.add(ext)
            cleaned.append(ext)
    return cleaned


def _default_scan_config() -> dict[str, Any]:
    return {
        "folder_keyword": FILM_FOLDER_FILTER or CSV_FOLDER_KEYWORD.upper() or "FILM",
        "path_anchor": PATH_ANCHOR,
        "extensions": list(DEFAULT_SCAN_EXTENSIONS),
        "smart_match": True,
        "skip_jpg_dups": True,
    }


def get_scan_config() -> dict[str, Any]:
    defaults = _default_scan_config()
    try:
        with get_db() as conn:
            row = conn.execute(
                "SELECT value FROM scan_meta WHERE key = 'scan_config'"
            ).fetchone()
        if row and row["value"]:
            parsed = json.loads(row["value"])
            if isinstance(parsed, dict):
                exts = _normalize_extensions(parsed.get("extensions"))
                return {
                    "folder_keyword": str(parsed.get("folder_keyword", defaults["folder_keyword"])).strip(),
                    "path_anchor": str(parsed.get("path_anchor", defaults["path_anchor"])).strip(),
                    "extensions": exts if exts else list(DEFAULT_SCAN_EXTENSIONS),
                    "smart_match": bool(parsed.get("smart_match", True)),
                    "skip_jpg_dups": bool(parsed.get("skip_jpg_dups", True)),
                }
    except (sqlite3.Error, ValueError, TypeError):
        pass
    return defaults


def save_scan_config(payload: dict[str, Any]) -> dict[str, Any]:
    current = get_scan_config()
    folder_keyword = str(payload.get("folder_keyword", current["folder_keyword"])).strip()
    path_anchor = str(payload.get("path_anchor", current["path_anchor"])).strip()
    if "extensions" in payload:
        extensions = _normalize_extensions(payload.get("extensions"))
        if not extensions:
            raise HTTPException(
                status_code=400,
                detail="Select at least one valid image extension (such as .tif / .tiff).",
            )
    else:
        extensions = current["extensions"]
    smart_match = bool(payload.get("smart_match", current["smart_match"]))
    skip_jpg_dups = bool(payload.get("skip_jpg_dups", current["skip_jpg_dups"]))

    updated = {
        "folder_keyword": folder_keyword,
        "path_anchor": path_anchor,
        "extensions": extensions,
        "smart_match": smart_match,
        "skip_jpg_dups": skip_jpg_dups,
    }
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO scan_meta (key, value) VALUES ('scan_config', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (json.dumps(updated),),
        )
        conn.commit()
    return updated


def init_db() -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    CACHE_CSV_DIR.mkdir(parents=True, exist_ok=True)
    CACHE_CATALOG_DIR.mkdir(parents=True, exist_ok=True)
    THUMBS_DIR.mkdir(parents=True, exist_ok=True)
    with get_db() as conn:
        conn.executescript(
            """
            PRAGMA journal_mode=DELETE;

            CREATE TABLE IF NOT EXISTS rolls (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                roll_name TEXT UNIQUE NOT NULL,
                total_files INTEGER NOT NULL DEFAULT 0,
                exported_count INTEGER NOT NULL DEFAULT 0,
                imported_count INTEGER NOT NULL DEFAULT 0,
                unimported_count INTEGER NOT NULL DEFAULT 0,
                zip_count INTEGER NOT NULL DEFAULT 0,
                cover_thumb TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                roll_id INTEGER NOT NULL,
                roll_name TEXT NOT NULL,
                filename TEXT NOT NULL,
                rel_path TEXT UNIQUE NOT NULL,
                normalized_path TEXT NOT NULL,
                ext TEXT NOT NULL,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                mtime INTEGER NOT NULL DEFAULT 0,
                in_zip INTEGER NOT NULL DEFAULT 0,
                zip_path TEXT NOT NULL DEFAULT '',
                zip_member TEXT NOT NULL DEFAULT '',
                thumb_hash TEXT NOT NULL,
                thumb_ready INTEGER NOT NULL DEFAULT 0,
                lr_status TEXT NOT NULL,
                lr_flag TEXT NOT NULL DEFAULT 'unknown',
                is_jpg_dup INTEGER NOT NULL DEFAULT 0,
                match_confidence TEXT NOT NULL DEFAULT 'none',
                lr_catalog TEXT NOT NULL DEFAULT '',
                export_count INTEGER NOT NULL DEFAULT 0,
                last_seen INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (roll_id) REFERENCES rolls(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_files_roll_id ON files(roll_id);
            CREATE INDEX IF NOT EXISTS idx_files_status ON files(lr_status);

            CREATE TABLE IF NOT EXISTS file_flags (
                rel_path TEXT PRIMARY KEY,
                user_checked INTEGER NOT NULL DEFAULT 0,
                needs_edit INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS catalogs (
                filename TEXT PRIMARY KEY,
                file_count INTEGER NOT NULL DEFAULT 0,
                exported_count INTEGER NOT NULL DEFAULT 0,
                mtime INTEGER NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS scan_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """
        )
        # Safe migrations for pre-existing /cache/film_audit.db databases
        cols = {
            str(r[1]).lower()
            for r in conn.execute("PRAGMA table_info(files)").fetchall()
        }
        if "lr_flag" not in cols:
            conn.execute("ALTER TABLE files ADD COLUMN lr_flag TEXT NOT NULL DEFAULT 'unknown'")
        if "is_jpg_dup" not in cols:
            conn.execute("ALTER TABLE files ADD COLUMN is_jpg_dup INTEGER NOT NULL DEFAULT 0")
        if "match_confidence" not in cols:
            conn.execute("ALTER TABLE files ADD COLUMN match_confidence TEXT NOT NULL DEFAULT 'none'")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_files_flag ON files(lr_flag)")
        conn.commit()
        _sync_thumb_size_state(conn)


def _parse_anchors(anchor_str: str) -> list[str]:
    return [
        a.replace("\\", "/").strip().strip("/")
        for a in anchor_str.split(",")
        if a.strip()
    ]


def _parse_folder_keywords(keyword_str: str) -> list[str]:
    return [k.strip().lower() for k in keyword_str.split(",") if k.strip()]


def normalize_path(
    raw_path: str, anchor: str = PATH_ANCHOR, folder_keyword: str = ""
) -> str:
    clean = raw_path.replace("\\", "/").strip()
    lower_clean = clean.lower()
    for clean_anchor in _parse_anchors(anchor):
        idx = lower_clean.find(clean_anchor.lower())
        if idx != -1:
            return clean[idx + len(clean_anchor):].lstrip("/").lower()
    for kw in _parse_folder_keywords(folder_keyword):
        seg_marker = f"/{kw}/"
        idx = lower_clean.find(seg_marker)
        if idx != -1:
            return clean[idx + len(seg_marker):].lstrip("/").lower()
    # Fallback: align multi-year YMP folders (YMP 2022, YMP 2023, ..., YMP 2026) even across drives
    ymp_match = YMP_YEAR_RE.search(clean)
    if ymp_match:
        return ymp_match.group(1).lstrip("/").lower()
    return clean.lstrip("/").lower()


def _clean_folder_token(folder_name: str) -> str:
    token = folder_name.strip()
    token = re.sub(r"\s*\(\d+\)\s*$", "", token, flags=re.IGNORECASE)
    token = re.sub(r"\s+copy(\s+\d+)?$", "", token, flags=re.IGNORECASE)
    return token.lower()


def _clean_media_folder_token(folder_name: str) -> str:
    token = _clean_folder_token(folder_name)
    token = re.sub(r"[\s_-]*(jpe?g|tiff?|dng|raw|lowres|hires|web|scans?)$", "", token, flags=re.IGNORECASE)
    return re.sub(r"[\s_-]+$", "", token)


def _strip_ext(filename: str) -> str:
    dot = filename.rfind(".")
    return filename[:dot] if dot > 0 else filename


def _is_jpg_ext(ext: str) -> bool:
    return ext.lower() in {".jpg", ".jpeg"}


def _get_folder_file_key(full_path: str, override_filename: str | None = None) -> str:
    parts = [p for p in full_path.replace("\\", "/").split("/") if p]
    if len(parts) < 2:
        return (override_filename or (parts[0] if parts else "")).lower()
    folder = _clean_folder_token(parts[-2])
    fname = (override_filename or parts[-1]).lower()
    return f"{folder}/{fname}"


def _get_folder_stem_key(full_path: str, override_filename: str | None = None) -> str:
    parts = [p for p in full_path.replace("\\", "/").split("/") if p]
    fname = (override_filename or (parts[-1] if parts else "")).lower()
    stem = _strip_ext(fname)
    if len(parts) < 2:
        return stem
    folder = _clean_folder_token(parts[-2])
    return f"{folder}/{stem}"


def _get_media_folder_stem_key(full_path: str, override_filename: str | None = None) -> str:
    parts = [p for p in full_path.replace("\\", "/").split("/") if p]
    fname = (override_filename or (parts[-1] if parts else "")).lower()
    stem = _strip_ext(fname)
    if len(parts) < 2:
        return stem
    folder = _clean_media_folder_token(parts[-2])
    return f"{folder}/{stem}"


def is_ignored_name(name: str) -> bool:
    p = Path(name)
    base = p.name
    return (
        base.startswith("._")
        or base in {".DS_Store", "Thumbs.db"}
        or base.lower().endswith(".lrdata")
        or "__MACOSX" in p.parts
    )


def is_film_scan_relpath(rel_path: str, folder_keyword: str | None = None) -> bool:
    raw_kw = FILM_FOLDER_FILTER if folder_keyword is None else folder_keyword
    keywords = _parse_folder_keywords(raw_kw)
    if not keywords:
        return True
    root_name = FILM_ROOT.name.lower()
    if any(kw in root_name for kw in keywords):
        return True
    parent_parts = [p.lower() for p in Path(rel_path).parent.parts]
    return any(kw in part for part in parent_parts for kw in keywords)


def _should_skip_dir(dirname: str) -> bool:
    return (
        dirname.startswith(".")
        or dirname == "__MACOSX"
        or dirname.lower().endswith(".lrdata")
    )


def _walk_safe(base_dir: Path):
    """
    os.walk with followlinks=True and realpath cycle detection so symlinked
    NAS/mergerfs folders are traversed without infinite loops or FUSE inode issues.
    """
    visited_realpaths: set[str] = set()
    try:
        visited_realpaths.add(os.path.realpath(base_dir))
    except OSError:
        pass

    for root, dirs, files in os.walk(base_dir, followlinks=True):
        _check_scan_control()
        kept_dirs: list[str] = []
        for d in sorted(dirs):
            if _should_skip_dir(d):
                continue
            cand = Path(root) / d
            try:
                real = os.path.realpath(cand)
                if real in visited_realpaths:
                    continue
                visited_realpaths.add(real)
                kept_dirs.append(d)
            except OSError:
                continue
        dirs[:] = kept_dirs
        yield root, dirs, files


def find_film_root_dirs(max_depth: int = 4, folder_keyword: str | None = None) -> list[Path]:
    """
    Shallowly locate folders matching folder_keyword (e.g. 'FILM') up to
    `max_depth` levels under FILM_ROOT so we don't crawl unrelated multi-TB
    digital/export directories across the NAS pool.
    """
    if not FILM_ROOT.exists() or not FILM_ROOT.is_dir():
        return []

    raw_kw = FILM_FOLDER_FILTER if folder_keyword is None else folder_keyword
    keywords = _parse_folder_keywords(raw_kw)
    if not keywords:
        return [FILM_ROOT]

    root_name = FILM_ROOT.name.lower()
    if any(kw in root_name for kw in keywords):
        return [FILM_ROOT]

    matched: list[Path] = []
    visited_realpaths: set[str] = set()
    try:
        visited_realpaths.add(os.path.realpath(FILM_ROOT))
    except OSError:
        return []

    queue: list[tuple[Path, int]] = [(FILM_ROOT, 0)]
    while queue:
        _check_scan_control()
        cur_dir, depth = queue.pop(0)
        if depth >= max_depth:
            continue
        try:
            children = sorted(cur_dir.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            continue

        for child in children:
            if _should_skip_dir(child.name):
                continue
            try:
                if not child.is_dir():
                    continue
                real = os.path.realpath(child)
                if real in visited_realpaths:
                    continue
                visited_realpaths.add(real)
            except OSError:
                continue

            lower_name = child.name.lower()
            if any(kw in lower_name for kw in keywords):
                matched.append(child)
            elif depth + 1 < max_depth:
                queue.append((child, depth + 1))

    return matched


def get_film_root_diagnostics() -> dict[str, Any]:
    exists = FILM_ROOT.exists()
    readable = False
    entries: list[str] = []
    if exists and FILM_ROOT.is_dir():
        try:
            children = sorted(FILM_ROOT.iterdir(), key=lambda p: p.name.lower())
            readable = True
            for child in children[:25]:
                if child.name.startswith("."):
                    continue
                suffix = "/" if child.is_dir() else ""
                entries.append(f"{child.name}{suffix}")
        except OSError:
            readable = False

    cfg = get_scan_config()
    return {
        "film_root": str(FILM_ROOT),
        "film_root_exists": exists,
        "film_root_readable": readable,
        "film_root_entries": entries,
        "film_folder_filter": cfg["folder_keyword"],
        "matched_film_roots": list(scan_state.get("matched_film_roots") or []),
    }


def open_lrcat_readonly(lrcat_path: Path) -> tuple[sqlite3.Connection, Path | None]:
    encoded = urllib.parse.quote(str(lrcat_path.resolve()))
    uri = f"file:{encoded}?mode=ro&immutable=1"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        conn.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return conn, None
    except sqlite3.Error:
        tmp_dir = Path(tempfile.mkdtemp(prefix="lrcat_ro_"))
        tmp_copy = tmp_dir / lrcat_path.name
        shutil.copy2(lrcat_path, tmp_copy)
        conn = sqlite3.connect(str(tmp_copy), timeout=5.0)
        return conn, tmp_dir


def list_available_catalogs() -> list[dict[str, Any]]:
    """Discover all .lrcat catalogs from both CATALOG_DIR (mounted from host) and CACHE_CATALOG_DIR (uploaded)."""
    found: list[dict[str, Any]] = []
    seen: set[str] = set()
    for base_dir, source in ((CATALOG_DIR, "mounted"), (CACHE_CATALOG_DIR, "uploaded")):
        if not base_dir.exists():
            continue
        for p in sorted(base_dir.rglob("*.lrcat")):
            if not p.is_file() or is_ignored_name(p.name):
                continue
            canonical = str(p.resolve())
            if canonical in seen:
                continue
            seen.add(canonical)
            try:
                stat = p.stat()
                found.append(
                    {
                        "name": p.name,
                        "rel_path": str(p.relative_to(base_dir)),
                        "source": source,
                        "size_bytes": stat.st_size,
                        "mtime": int(stat.st_mtime),
                    }
                )
            except OSError:
                continue
    return found


def list_uploaded_catalogs() -> list[dict[str, Any]]:
    """Return only user-uploaded catalogs in CACHE_CATALOG_DIR."""
    return [c for c in list_available_catalogs() if c["source"] == "uploaded"]


def _build_lightroom_query(conn: sqlite3.Connection) -> str:
    file_cols = {
        str(r[1]).lower()
        for r in conn.execute('PRAGMA table_info("AgLibraryFile")').fetchall()
    }
    orig_select = (
        "lf.originalFilename AS original_filename,"
        if "originalfilename" in file_cols
        else "NULL AS original_filename,"
    )

    img_cols = {
        str(r[1]).lower()
        for r in conn.execute('PRAGMA table_info("Adobe_images")').fetchall()
    }
    pick_select = (
        "COALESCE(img.pick, 0) AS pick_flag"
        if "pick" in img_cols
        else "0 AS pick_flag"
    )

    return f"""
    SELECT
        rf.absolutePath || f.pathFromRoot || lf.idx_filename AS full_path,
        lf.idx_filename AS filename,
        {orig_select}
        (
            SELECT COUNT(*)
            FROM Adobe_images img2
            JOIN Adobe_libraryImageDevelopHistoryStep h ON h.image = img2.id_local
            WHERE img2.rootFile = lf.id_local
              AND (h.name LIKE 'Export%' OR h.name LIKE 'Publish%')
        ) AS export_steps,
        (
            SELECT COUNT(*)
            FROM Adobe_images img3
            JOIN AgLibraryPublishedCollectionImage pci ON pci.image = img3.id_local
            WHERE img3.rootFile = lf.id_local
        ) AS published_count,
        {pick_select}
    FROM AgLibraryFile lf
    JOIN AgLibraryFolder f ON lf.folder = f.id_local
    JOIN AgLibraryRootFolder rf ON f.rootFolder = rf.id_local
    JOIN Adobe_images img ON img.rootFile = lf.id_local;
    """


def _upsert_lr_agg(
    index: dict[str, dict[str, Any]],
    key: str,
    exports: int,
    catalog_name: str,
    full_path: str,
    pick_flag: float,
) -> None:
    if not key:
        return
    rec = index.get(key)
    if rec is None:
        rec = {
            "export_count": 0,
            "catalog": catalog_name,
            "matched_paths": set(),
            "has_picked": False,
            "has_unflagged": False,
            "has_rejected": False,
        }
        index[key] = rec
    if exports > rec["export_count"]:
        rec["export_count"] = exports
        rec["catalog"] = catalog_name
    rec["matched_paths"].add(full_path)
    if pick_flag > 0:
        rec["has_picked"] = True
    elif pick_flag < 0:
        rec["has_rejected"] = True
    else:
        rec["has_unflagged"] = True


def _resolve_lr_flag(rec: dict[str, Any] | None) -> str:
    if not rec:
        return "unknown"
    if rec.get("has_picked"):
        return "picked"
    if rec.get("has_unflagged"):
        return "unflagged"
    if rec.get("has_rejected"):
        return "rejected"
    return "unflagged"


def load_lightroom_catalogs(
    path_anchor: str = PATH_ANCHOR, folder_keyword: str = ""
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    lr_bundle: dict[str, Any] = {
        "by_exact_norm": {},
        "by_folder_file": {},
        "by_folder_stem": {},
        "by_orig_folder_file": {},
        "by_filename": {},
        "exported_master_folder_stems": set(),
        "exported_master_media_folder_stems": set(),
        "exported_master_stems": set(),
    }
    catalog_meta: list[dict[str, Any]] = []

    lrcat_paths: list[Path] = []
    seen_resolved: set[str] = set()
    for base_dir in (CATALOG_DIR, CACHE_CATALOG_DIR):
        if not base_dir.exists():
            continue
        for lrcat_path in sorted(base_dir.rglob("*.lrcat")):
            if is_ignored_name(lrcat_path.name):
                continue
            key = str(lrcat_path.resolve())
            if key in seen_resolved:
                continue
            seen_resolved.add(key)
            lrcat_paths.append(lrcat_path)

    for lrcat_path in lrcat_paths:
        _check_scan_control()
        tmp_dir: Path | None = None
        conn: sqlite3.Connection | None = None
        row_count = 0
        exported_rows = 0
        err_msg = ""
        try:
            conn, tmp_dir = open_lrcat_readonly(lrcat_path)
            query_sql = _build_lightroom_query(conn)
            for idx, (full_path, fname, orig_fname, export_steps, published_count, pick_flag) in enumerate(
                conn.execute(query_sql), start=1
            ):
                if idx % 500 == 0:
                    _check_scan_control()
                if not full_path:
                    continue
                row_count += 1
                exports = int(export_steps or 0) + int(published_count or 0)
                if exports > 0:
                    exported_rows += 1
                pick_val = float(pick_flag or 0)
                full_str = str(full_path)
                fname_str = str(fname or Path(full_str).name)
                orig_str = str(orig_fname or "")

                norm = normalize_path(full_str, path_anchor, folder_keyword)
                _upsert_lr_agg(lr_bundle["by_exact_norm"], norm, exports, lrcat_path.name, full_str, pick_val)
                _upsert_lr_agg(
                    lr_bundle["by_folder_file"],
                    _get_folder_file_key(full_str, fname_str),
                    exports,
                    lrcat_path.name,
                    full_str,
                    pick_val,
                )
                folder_stem_key = _get_folder_stem_key(full_str, fname_str)
                _upsert_lr_agg(
                    lr_bundle["by_folder_stem"],
                    folder_stem_key,
                    exports,
                    lrcat_path.name,
                    full_str,
                    pick_val,
                )
                if orig_str:
                    _upsert_lr_agg(
                        lr_bundle["by_orig_folder_file"],
                        _get_folder_file_key(full_str, orig_str),
                        exports,
                        lrcat_path.name,
                        full_str,
                        pick_val,
                    )
                if fname_str:
                    _upsert_lr_agg(
                        lr_bundle["by_filename"],
                        fname_str.lower(),
                        exports,
                        lrcat_path.name,
                        full_str,
                        pick_val,
                    )
                lr_ext = Path(fname_str or full_str).suffix.lower()
                if exports > 0 and lr_ext and not _is_jpg_ext(lr_ext):
                    lr_bundle["exported_master_folder_stems"].add(folder_stem_key)
                    lr_bundle["exported_master_media_folder_stems"].add(
                        _get_media_folder_stem_key(full_str, fname_str)
                    )
                    lr_bundle["exported_master_stems"].add(_strip_ext((fname_str or full_str).lower()))
        except _ScanCancelled:
            raise
        except sqlite3.Error as exc:
            err_msg = str(exc)
        finally:
            if conn is not None:
                conn.close()
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)

        catalog_meta.append(
            {
                "filename": lrcat_path.name,
                "file_count": row_count,
                "exported_count": exported_rows,
                "mtime": int(lrcat_path.stat().st_mtime),
                "error": err_msg,
            }
        )

    return lr_bundle, catalog_meta


def list_offline_csv_paths() -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    seen: set[str] = set()
    for base_dir, source in ((OFFLINE_CSV_DIR, "mounted"), (CACHE_CSV_DIR, "uploaded")):
        if not base_dir.exists():
            continue
        for p in sorted(base_dir.iterdir()):
            if not p.is_file() or is_ignored_name(p.name):
                continue
            if p.suffix.lower() not in {".csv", ".tsv", ".txt"}:
                continue
            key = str(p.resolve())
            if key in seen:
                continue
            seen.add(key)
            stat = p.stat()
            found.append(
                {
                    "name": p.name,
                    "source": source,
                    "size_bytes": stat.st_size,
                    "mtime": int(stat.st_mtime),
                    "path": p,
                }
            )
    return found


def _detect_csv_delimiter(sample_line: str) -> str:
    tabs = sample_line.count("\t")
    semis = sample_line.count(";")
    commas = sample_line.count(",")
    if tabs > commas and tabs >= semis:
        return "\t"
    if semis > commas:
        return ";"
    return ","


def resolve_csv_target_dirs(
    folder_keyword: str | None = None,
    path_anchor: str = PATH_ANCHOR,
    active_extensions: set[str] | None = None,
) -> tuple[list[Path], dict[str, Any]]:
    """
    Reads Offline Files .csv/.tsv exports (from /offline-csv or /cache/offline_csv)
    to locate directories on FILM_ROOT containing matching film scans without walking the
    entire mergerfs tree from scratch.
    """
    csv_entries = list_offline_csv_paths()
    meta: dict[str, Any] = {
        "csv_files": [
            {
                "name": e["name"],
                "source": e["source"],
                "size_bytes": e["size_bytes"],
                "mtime": e["mtime"],
            }
            for e in csv_entries
        ],
        "rows_scanned": 0,
        "candidate_dirs": 0,
        "matched_nas_dirs": 0,
        "mode": "full_walk",
    }

    if not csv_entries or not FILM_ROOT.exists():
        return [], meta

    allowed_exts = active_extensions if active_extensions is not None else set(DEFAULT_SCAN_EXTENSIONS)
    raw_kw = CSV_FOLDER_KEYWORD if folder_keyword is None else folder_keyword
    kw_list = _parse_folder_keywords(raw_kw)
    anchors = _parse_anchors(path_anchor)
    film_root_name = FILM_ROOT.name.lower()
    candidate_rel_dirs: set[str] = set()

    for entry in csv_entries:
        _check_scan_control()
        csv_path: Path = entry["path"]
        try:
            with csv_path.open("r", encoding="utf-8-sig", errors="replace", newline="") as fh:
                first_line = fh.readline()
                if not first_line:
                    continue
                delim = _detect_csv_delimiter(first_line)
                fh.seek(0)
                reader = csv.reader(fh, delimiter=delim)
                headers = next(reader, None)
                if not headers:
                    continue

                norm_headers = [h.strip().lower() for h in headers]

                def find_col(names: tuple[str, ...]) -> int:
                    for n in names:
                        if n in norm_headers:
                            return norm_headers.index(n)
                    for idx, h in enumerate(norm_headers):
                        if any(n in h for n in names):
                            return idx
                    return -1

                path_idx = find_col(("full path", "full_path", "filepath", "path"))
                folder_idx = find_col(("folder", "directory", "parent", "dir"))
                name_idx = find_col(("filename", "file name", "name"))
                type_idx = find_col(("type", "kind", "is directory", "is_dir"))

                if path_idx == -1 and folder_idx == -1 and name_idx == -1:
                    continue

                for row in reader:
                    meta["rows_scanned"] += 1
                    if meta["rows_scanned"] % 2000 == 0:
                        _check_scan_control()
                    raw_full = row[path_idx].strip() if path_idx != -1 and path_idx < len(row) else ""
                    raw_folder = row[folder_idx].strip() if folder_idx != -1 and folder_idx < len(row) else ""
                    raw_name = row[name_idx].strip() if name_idx != -1 and name_idx < len(row) else ""
                    raw_type = row[type_idx].strip().lower() if type_idx != -1 and type_idx < len(row) else ""

                    combined = raw_full
                    if not combined:
                        if raw_folder and raw_name:
                            combined = f"{raw_folder.rstrip('/')}/{raw_name}"
                        else:
                            combined = raw_folder or raw_name
                    if not combined:
                        continue

                    clean = combined.replace("\\", "/")
                    lower_clean = clean.lower()

                    if kw_list and not any(kw in lower_clean for kw in kw_list):
                        continue

                    ext = Path(clean).suffix.lower()
                    is_dir_row = raw_type in {"dir", "directory", "folder", "1", "true"}
                    if not is_dir_row and ext and ext not in allowed_exts and ext != ".zip":
                        continue

                    rel_part = ""
                    for clean_anchor in anchors:
                        idx = lower_clean.find(clean_anchor.lower())
                        if idx != -1:
                            rel_part = clean[idx + len(clean_anchor):].strip("/")
                            break
                    if not rel_part:
                        ymp_match = YMP_YEAR_RE.search(clean)
                        if ymp_match:
                            rel_part = ymp_match.group(1).strip("/")
                    if not rel_part and f"/{film_root_name}/" in lower_clean:
                        idx = lower_clean.find(f"/{film_root_name}/")
                        rel_part = clean[idx + len(film_root_name) + 2:].strip("/")
                    if not rel_part:
                        for kw in kw_list:
                            seg = f"/{kw}/"
                            if seg in lower_clean:
                                idx = lower_clean.find(seg)
                                rel_part = clean[idx + len(seg):].strip("/")
                                break

                    if not rel_part:
                        continue

                    if is_dir_row:
                        candidate_rel_dirs.add(rel_part)
                    else:
                        parent_rel = Path(rel_part).parent.as_posix()
                        if parent_rel == ".":
                            candidate_rel_dirs.add("")
                        else:
                            candidate_rel_dirs.add(parent_rel)
        except OSError:
            continue

    meta["candidate_dirs"] = len(candidate_rel_dirs)

    resolved_dirs: list[Path] = []
    seen_resolved: set[Path] = set()
    include_root_files = False

    for rel_dir in sorted(candidate_rel_dirs):
        _check_scan_control()
        if rel_dir == "":
            include_root_files = True
            continue
        candidate_path = FILM_ROOT / rel_dir
        if candidate_path.is_dir():
            resolved = candidate_path.resolve()
            if resolved not in seen_resolved:
                seen_resolved.add(resolved)
                resolved_dirs.append(candidate_path)

    if include_root_files and FILM_ROOT.resolve() not in seen_resolved:
        # Walk FILM_ROOT non-recursively when CSV matched top-level files
        resolved_dirs.insert(0, FILM_ROOT)

    meta["matched_nas_dirs"] = len(resolved_dirs)
    if resolved_dirs:
        meta["mode"] = "csv_accelerated"
    return resolved_dirs, meta


def _save_jpeg_thumb(img: Image.Image, dest: Path) -> bool:
    target_size = get_active_thumb_size()
    img = ImageOps.exif_transpose(img)
    if img.mode in ("I;16", "I;16B", "I;16L", "I"):
        img = img.point(lambda p: p * (1.0 / 256.0)).convert("RGB")
    elif img.mode != "RGB":
        img = img.convert("RGB")
    img.thumbnail((target_size, target_size), Image.Resampling.LANCZOS)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = dest.with_name(f".{dest.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        img.save(tmp_dest, format="JPEG", quality=82, optimize=True)
        os.replace(tmp_dest, dest)
    finally:
        if tmp_dest.exists():
            try:
                tmp_dest.unlink()
            except OSError:
                pass
    return True


def _extract_with_exiftool(path: Path) -> bytes | None:
    for tag in ("-PreviewImage", "-JpgFromRaw", "-ThumbnailImage"):
        proc = subprocess.run(
            ["exiftool", "-b", tag, str(path)],
            capture_output=True,
            timeout=15,
            check=False,
        )
        if proc.returncode == 0 and len(proc.stdout) > 512:
            return proc.stdout
    return None


def generate_thumbnail_from_file(src_path: Path, ext: str, dest: Path) -> bool:
    try:
        if ext in RASTER_EXTENSIONS:
            with Image.open(src_path) as img:
                return _save_jpeg_thumb(img, dest)

        if ext in RAW_EXTENSIONS:
            try:
                with rawpy.imread(str(src_path)) as raw:
                    try:
                        thumb = raw.extract_thumb()
                        if thumb.format == rawpy.ThumbFormat.JPEG:
                            with Image.open(io.BytesIO(thumb.data)) as img:
                                return _save_jpeg_thumb(img, dest)
                        if thumb.format == rawpy.ThumbFormat.BITMAP:
                            img = Image.fromarray(thumb.data)
                            return _save_jpeg_thumb(img, dest)
                    except rawpy.LibRawNoThumbnailError:
                        pass
            except Exception:
                pass

            preview_bytes = _extract_with_exiftool(src_path)
            if preview_bytes:
                with Image.open(io.BytesIO(preview_bytes)) as img:
                    return _save_jpeg_thumb(img, dest)

            with rawpy.imread(str(src_path)) as raw:
                rgb = raw.postprocess(half_size=True, use_camera_wb=True)
                return _save_jpeg_thumb(Image.fromarray(rgb), dest)
    except Exception:
        return False

    return False


def generate_thumbnail_from_zip(
    zip_path: Path, member: str, ext: str, dest: Path
) -> bool:
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            info = zf.getinfo(member)
            if info.file_size > MAX_ZIP_MEMBER_BYTES:
                return False
            data = zf.read(member)

        if ext in RASTER_EXTENSIONS:
            with Image.open(io.BytesIO(data)) as img:
                return _save_jpeg_thumb(img, dest)

        if ext in RAW_EXTENSIONS:
            with tempfile.NamedTemporaryFile(suffix=ext, delete=True) as tmp:
                tmp.write(data)
                tmp.flush()
                return generate_thumbnail_from_file(Path(tmp.name), ext, dest)
    except Exception:
        return False

    return False


def _match_lr_record(
    full_path: str,
    filename: str,
    lr_bundle: dict[str, Any],
    path_anchor: str,
    folder_keyword: str,
    smart_match: bool,
    fallback_rel_norm: str = "",
) -> tuple[dict[str, Any] | None, str]:
    norm = normalize_path(full_path, path_anchor, folder_keyword)
    if norm == full_path.lstrip("/").lower() and fallback_rel_norm:
        norm = fallback_rel_norm

    match = lr_bundle["by_exact_norm"].get(norm)
    if match is not None:
        return match, "exact_path"

    if not smart_match:
        return None, "none"

    ff_key = _get_folder_file_key(full_path, filename)
    fs_key = _get_folder_stem_key(full_path, filename)
    f_only = filename.lower()

    if ff_key in lr_bundle["by_folder_file"]:
        return lr_bundle["by_folder_file"][ff_key], "folder_filename"
    if ff_key in lr_bundle["by_orig_folder_file"]:
        return lr_bundle["by_orig_folder_file"][ff_key], "original_filename"
    if fs_key in lr_bundle["by_folder_stem"]:
        return lr_bundle["by_folder_stem"][fs_key], "folder_filename"
    if f_only in lr_bundle["by_filename"]:
        cand = lr_bundle["by_filename"][f_only]
        if len(cand["matched_paths"]) <= 3 or cand["export_count"] > 0:
            return cand, "filename_only"

    return None, "none"


def _collect_file_into_discovered(
    fpath: Path,
    lr_bundle: dict[str, Any],
    active_extensions: set[str],
    folder_keyword: str,
    path_anchor: str,
    smart_match: bool,
    discovered: list[dict[str, Any]],
    seen_rel_paths: set[str],
) -> None:
    ext = fpath.suffix.lower()
    rel_from_root = fpath.relative_to(FILM_ROOT).as_posix()
    if not is_film_scan_relpath(rel_from_root, folder_keyword):
        return

    if ext == ".zip":
        roll_name = fpath.parent.relative_to(FILM_ROOT).as_posix()
        if roll_name == ".":
            roll_name = fpath.stem
        try:
            zip_mtime = int(fpath.stat().st_mtime)
            with zipfile.ZipFile(fpath, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir() or is_ignored_name(info.filename):
                        continue
                    m_ext = Path(info.filename).suffix.lower()
                    if m_ext not in active_extensions:
                        continue
                    rel_key = f"{rel_from_root}!{info.filename}"
                    if rel_key in seen_rel_paths:
                        continue
                    seen_rel_paths.add(rel_key)
                    member_name = Path(info.filename).name
                    zip_dir_rel = fpath.parent.relative_to(FILM_ROOT).as_posix()
                    cand_a = (
                        f"{zip_dir_rel}/{member_name}"
                        if zip_dir_rel != "."
                        else member_name
                    )
                    cand_b = (
                        f"{zip_dir_rel}/{fpath.stem}/{info.filename}"
                        if zip_dir_rel != "."
                        else f"{fpath.stem}/{info.filename}"
                    )
                    norm_a = normalize_path(cand_a, path_anchor, folder_keyword)
                    match, confidence = _match_lr_record(
                        cand_a, member_name, lr_bundle, path_anchor, folder_keyword, smart_match
                    )
                    if match is None:
                        match, confidence = _match_lr_record(
                            cand_b, member_name, lr_bundle, path_anchor, folder_keyword, smart_match
                        )
                    lr_status = (
                        ("exported" if match["export_count"] > 0 else "imported")
                        if match
                        else "unimported"
                    )
                    discovered.append(
                        {
                            "roll_name": roll_name,
                            "filename": member_name,
                            "rel_path": rel_key,
                            "normalized_path": norm_a,
                            "ext": m_ext,
                            "size_bytes": info.file_size,
                            "mtime": zip_mtime,
                            "in_zip": 1,
                            "zip_path": str(fpath),
                            "zip_member": info.filename,
                            "src_path": str(fpath),
                            "thumb_hash": hashlib.md5(
                                rel_key.encode("utf-8")
                            ).hexdigest(),
                            "lr_status": lr_status,
                            "lr_flag": _resolve_lr_flag(match),
                            "is_jpg_dup": 0,
                            "match_confidence": confidence,
                            "lr_catalog": match["catalog"] if match else "",
                            "export_count": match["export_count"] if match else 0,
                        }
                    )
        except (zipfile.BadZipFile, OSError):
            return
        return

    if ext not in active_extensions or rel_from_root in seen_rel_paths:
        return
    seen_rel_paths.add(rel_from_root)

    roll_name = fpath.parent.relative_to(FILM_ROOT).as_posix()
    if roll_name == ".":
        roll_name = "(Root)"

    norm = normalize_path(str(fpath), path_anchor, folder_keyword)
    if norm == str(fpath).lstrip("/").lower():
        norm = rel_from_root.lower()

    match, confidence = _match_lr_record(
        str(fpath),
        fpath.name,
        lr_bundle,
        path_anchor,
        folder_keyword,
        smart_match,
        fallback_rel_norm=rel_from_root.lower(),
    )
    lr_status = (
        ("exported" if match["export_count"] > 0 else "imported")
        if match
        else "unimported"
    )
    stat = fpath.stat()
    discovered.append(
        {
            "roll_name": roll_name,
            "filename": fpath.name,
            "rel_path": rel_from_root,
            "normalized_path": norm,
            "ext": ext,
            "size_bytes": stat.st_size,
            "mtime": int(stat.st_mtime),
            "in_zip": 0,
            "zip_path": "",
            "zip_member": "",
            "src_path": str(fpath),
            "thumb_hash": hashlib.md5(
                rel_from_root.encode("utf-8")
            ).hexdigest(),
            "lr_status": lr_status,
            "lr_flag": _resolve_lr_flag(match),
            "is_jpg_dup": 0,
            "match_confidence": confidence,
            "lr_catalog": match["catalog"] if match else "",
            "export_count": match["export_count"] if match else 0,
        }
    )


def _ensure_thumbnail(
    thumb_hash: str,
    src_path: Path,
    ext: str,
    in_zip: int,
    zip_path: str,
    zip_member: str,
    force: bool = False,
) -> bool:
    thumb_file = THUMBS_DIR / f"{thumb_hash}.jpg"
    if not force and thumb_file.exists():
        return True
    lock = _get_thumb_lock(thumb_hash)
    with lock:
        if not force and thumb_file.exists():
            return True
        if in_zip:
            ok = generate_thumbnail_from_zip(
                Path(zip_path), zip_member, ext, thumb_file
            )
        else:
            ok = generate_thumbnail_from_file(src_path, ext, thumb_file)
        return bool(ok and thumb_file.exists())


def _flush_ready_thumb_batch(ready_batch: list[tuple[str, int]]) -> None:
    if not ready_batch:
        return
    with get_db() as conn:
        conn.executemany(
            "UPDATE files SET thumb_ready = 1 WHERE thumb_hash = ?",
            [(th,) for th, _ in ready_batch],
        )
        conn.executemany(
            "UPDATE rolls SET cover_thumb = ? WHERE id = ? AND cover_thumb = ''",
            [(f"{th}.jpg", rid) for th, rid in ready_batch],
        )
        conn.commit()
    ready_batch.clear()


def run_scan_job(force_thumbs: bool = False, use_csv: bool = True) -> None:
    if not scan_lock.acquire(blocking=False):
        return

    ready_batch: list[tuple[str, int]] = []
    try:
        scan_cancel_event.clear()
        scan_pause_event.set()
        scan_config = get_scan_config()
        active_extensions = set(scan_config["extensions"])
        folder_keyword = scan_config["folder_keyword"]
        path_anchor = scan_config["path_anchor"]
        smart_match = scan_config["smart_match"]

        scan_state.update(
            {
                "running": True,
                "paused": False,
                "phase": "reading_catalogs",
                "processed": 0,
                "total": 0,
                "percent": 0,
                "current_file": "",
                "last_error": None,
                "scan_mode": "full_walk",
                "csv_matched_dirs": 0,
                "matched_film_roots": [],
            }
        )

        lr_bundle, catalog_meta = load_lightroom_catalogs(path_anchor, folder_keyword)
        _check_scan_control()

        if not FILM_ROOT.exists():
            raise FileNotFoundError(f"FILM_ROOT does not exist: {FILM_ROOT}")

        target_dirs: list[Path] = []
        csv_meta: dict[str, Any] = {
            "csv_files": [],
            "rows_scanned": 0,
            "candidate_dirs": 0,
            "matched_nas_dirs": 0,
            "mode": "full_walk",
        }
        if use_csv:
            scan_state["phase"] = "reading_offline_csv"
            target_dirs, csv_meta = resolve_csv_target_dirs(
                folder_keyword=folder_keyword,
                path_anchor=path_anchor,
                active_extensions=active_extensions,
            )
            _check_scan_control()

        if target_dirs:
            scan_state["scan_mode"] = csv_meta["mode"]
            scan_state["csv_matched_dirs"] = len(target_dirs)
            walk_roots = target_dirs
            scan_state["matched_film_roots"] = [
                d.relative_to(FILM_ROOT).as_posix() if d != FILM_ROOT else "."
                for d in target_dirs[:25]
            ]
        else:
            scan_state["phase"] = "locating_film_folders"
            film_dirs = find_film_root_dirs(max_depth=4, folder_keyword=folder_keyword)
            _check_scan_control()
            if film_dirs:
                walk_roots = film_dirs
                scan_state["scan_mode"] = "film_dir_pruned"
                scan_state["matched_film_roots"] = [
                    d.relative_to(FILM_ROOT).as_posix() if d != FILM_ROOT else "."
                    for d in film_dirs[:25]
                ]
            else:
                walk_roots = [FILM_ROOT]
                scan_state["scan_mode"] = "full_walk"

        scan_state["phase"] = "walking_filesystem"

        discovered: list[dict[str, Any]] = []
        seen_rel_paths: set[str] = set()

        for walk_root in walk_roots:
            _check_scan_control()
            scan_state["current_file"] = str(walk_root)
            if target_dirs and walk_root == FILM_ROOT:
                try:
                    children = sorted(walk_root.iterdir())
                except OSError:
                    children = []
                for idx, child in enumerate(children, start=1):
                    if idx % 50 == 0:
                        _check_scan_control()
                    if child.is_file() and not is_ignored_name(child.name):
                        _collect_file_into_discovered(
                            child,
                            lr_bundle,
                            active_extensions,
                            folder_keyword,
                            path_anchor,
                            smart_match,
                            discovered,
                            seen_rel_paths,
                        )
                scan_state["processed"] = len(discovered)
                continue

            for root, _dirs, files in _walk_safe(walk_root):
                _check_scan_control()
                root_path = Path(root)
                scan_state["current_file"] = root
                for idx, fname in enumerate(sorted(files), start=1):
                    if idx % 50 == 0:
                        _check_scan_control()
                    if is_ignored_name(fname):
                        continue
                    _collect_file_into_discovered(
                        root_path / fname,
                        lr_bundle,
                        active_extensions,
                        folder_keyword,
                        path_anchor,
                        smart_match,
                        discovered,
                        seen_rel_paths,
                    )
                scan_state["processed"] = len(discovered)

        _check_scan_control()

        # Second pass: detect JPGs that duplicate an already-exported non-JPG master (TIFF/DNG/RAW)
        exported_offline_folder_stems: set[str] = set()
        exported_offline_media_stems: set[str] = set()
        exported_offline_stems: set[str] = set()
        for item in discovered:
            if item["lr_status"] == "exported" and not _is_jpg_ext(item["ext"]):
                exported_offline_folder_stems.add(_get_folder_stem_key(item["rel_path"], item["filename"]))
                exported_offline_media_stems.add(_get_media_folder_stem_key(item["rel_path"], item["filename"]))
                exported_offline_stems.add(_strip_ext(item["filename"].lower()))

        for item in discovered:
            if not _is_jpg_ext(item["ext"]):
                continue
            stem = _strip_ext(item["filename"].lower())
            folder_stem_key = _get_folder_stem_key(item["rel_path"], item["filename"])
            media_stem_key = _get_media_folder_stem_key(item["rel_path"], item["filename"])
            is_specific_stem = len(stem) >= 7 and not stem.isdigit()
            if (
                folder_stem_key in lr_bundle["exported_master_folder_stems"]
                or media_stem_key in lr_bundle["exported_master_media_folder_stems"]
                or folder_stem_key in exported_offline_folder_stems
                or media_stem_key in exported_offline_media_stems
                or (is_specific_stem and (stem in lr_bundle["exported_master_stems"] or stem in exported_offline_stems))
            ):
                item["is_jpg_dup"] = 1

        # Commit rolls & files to SQLite immediately BEFORE thumbnailing so the UI
        # can show rolls & start serving on-demand thumbnails right away.
        scan_state["phase"] = "updating_index"
        now_ts = int(time.time())

        rolls_agg: dict[str, dict[str, Any]] = {}
        for item in discovered:
            thumb_file = THUMBS_DIR / f"{item['thumb_hash']}.jpg"
            item["thumb_ready"] = 1 if (not force_thumbs and thumb_file.exists()) else 0
            rname = item["roll_name"]
            agg = rolls_agg.setdefault(
                rname,
                {
                    "total_files": 0,
                    "exported_count": 0,
                    "imported_count": 0,
                    "unimported_count": 0,
                    "zip_count": 0,
                    "cover_thumb": "",
                },
            )
            agg["total_files"] += 1
            if item["lr_status"] == "exported":
                agg["exported_count"] += 1
            elif item["lr_status"] == "imported":
                agg["imported_count"] += 1
            else:
                agg["unimported_count"] += 1
            if item["in_zip"]:
                agg["zip_count"] += 1
            if not agg["cover_thumb"] and item["thumb_ready"]:
                agg["cover_thumb"] = f"{item['thumb_hash']}.jpg"

        roll_ids: dict[str, int] = {}
        with get_db() as conn:
            conn.execute("DELETE FROM files")
            conn.execute("DELETE FROM rolls")
            conn.execute("DELETE FROM catalogs")

            for cat in catalog_meta:
                conn.execute(
                    """
                    INSERT INTO catalogs (filename, file_count, exported_count, mtime, error)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (
                        cat["filename"],
                        cat["file_count"],
                        cat["exported_count"],
                        cat["mtime"],
                        cat["error"],
                    ),
                )

            conn.execute(
                """
                INSERT INTO scan_meta (key, value) VALUES ('csv_meta', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (json.dumps(csv_meta),),
            )

            for rname, agg in sorted(rolls_agg.items()):
                cur = conn.execute(
                    """
                    INSERT INTO rolls (
                        roll_name, total_files, exported_count, imported_count,
                        unimported_count, zip_count, cover_thumb, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        rname,
                        agg["total_files"],
                        agg["exported_count"],
                        agg["imported_count"],
                        agg["unimported_count"],
                        agg["zip_count"],
                        agg["cover_thumb"],
                        now_ts,
                    ),
                )
                roll_ids[rname] = int(cur.lastrowid)

            conn.executemany(
                """
                INSERT INTO files (
                    roll_id, roll_name, filename, rel_path, normalized_path, ext,
                    size_bytes, mtime, in_zip, zip_path, zip_member, thumb_hash,
                    thumb_ready, lr_status, lr_flag, is_jpg_dup, match_confidence,
                    lr_catalog, export_count, last_seen
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        roll_ids[item["roll_name"]],
                        item["roll_name"],
                        item["filename"],
                        item["rel_path"],
                        item["normalized_path"],
                        item["ext"],
                        item["size_bytes"],
                        item["mtime"],
                        item["in_zip"],
                        item["zip_path"],
                        item["zip_member"],
                        item["thumb_hash"],
                        item["thumb_ready"],
                        item["lr_status"],
                        item["lr_flag"],
                        item["is_jpg_dup"],
                        item["match_confidence"],
                        item["lr_catalog"],
                        item["export_count"],
                        now_ts,
                    )
                    for item in discovered
                ],
            )
            conn.commit()

        # Background pre-caching of remaining thumbnails (prioritizing gaps first)
        status_priority = {"unimported": 0, "imported": 1, "exported": 2}
        pending_thumbs = [
            item for item in discovered if item["thumb_ready"] == 0
        ]
        pending_thumbs.sort(
            key=lambda x: (status_priority.get(x["lr_status"], 2), x["roll_name"], x["filename"])
        )

        scan_state["phase"] = "caching_thumbnails"
        scan_state["total"] = len(pending_thumbs)
        scan_state["processed"] = 0
        scan_state["percent"] = 100 if len(pending_thumbs) == 0 else 0

        for idx, item in enumerate(pending_thumbs, start=1):
            _check_scan_control()
            scan_state["processed"] = idx
            scan_state["percent"] = int(round((idx / len(pending_thumbs)) * 100))
            scan_state["current_file"] = item["rel_path"]
            ok = _ensure_thumbnail(
                thumb_hash=item["thumb_hash"],
                src_path=Path(item["src_path"]),
                ext=item["ext"],
                in_zip=item["in_zip"],
                zip_path=item["zip_path"],
                zip_member=item["zip_member"],
                force=force_thumbs,
            )
            if ok:
                ready_batch.append((item["thumb_hash"], roll_ids[item["roll_name"]]))
            if len(ready_batch) >= 25 or idx == len(pending_thumbs):
                _flush_ready_thumb_batch(ready_batch)

        scan_state["phase"] = "complete"
        scan_state["percent"] = 100
        scan_state["last_finished_at"] = int(time.time())
    except _ScanCancelled:
        _flush_ready_thumb_batch(ready_batch)
        scan_state["phase"] = "cancelled"
        scan_state["last_error"] = None
        scan_state["current_file"] = ""
    except Exception as exc:
        scan_state["phase"] = "error"
        scan_state["last_error"] = str(exc)
    finally:
        scan_state["running"] = False
        scan_state["paused"] = False
        scan_pause_event.set()
        scan_cancel_event.clear()
        scan_lock.release()


def trigger_background_scan(force_thumbs: bool = False, use_csv: bool = True) -> bool:
    if scan_state["running"]:
        return False
    thread = threading.Thread(
        target=run_scan_job, args=(force_thumbs, use_csv), daemon=True
    )
    thread.start()
    return True


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    # Only auto-scan at startup if an Offline CSV index is already available;
    # otherwise wait until the user uploads a CSV or clicks "Scan Without Index".
    if SCAN_ON_STARTUP and list_offline_csv_paths():
        trigger_background_scan(force_thumbs=False, use_csv=True)
    else:
        scan_state["phase"] = "awaiting_csv"
    yield


app = FastAPI(title="Film Scan & Lightroom Auditor", lifespan=lifespan)


@app.get("/")
def serve_ui() -> FileResponse:
    return FileResponse(Path(__file__).parent / "index.html")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/thumbs/{thumb_name}")
def serve_thumb(thumb_name: str) -> FileResponse:
    if not THUMB_NAME_RE.match(thumb_name):
        raise HTTPException(status_code=400, detail="Invalid thumbnail identifier")
    target = THUMBS_DIR / thumb_name
    if not target.exists():
        thumb_hash = thumb_name[:-4]
        with get_db() as conn:
            row = conn.execute(
                """
                SELECT roll_id, rel_path, ext, in_zip, zip_path, zip_member
                FROM files
                WHERE thumb_hash = ?
                LIMIT 1
                """,
                (thumb_hash,),
            ).fetchone()
        if row:
            ok = _ensure_thumbnail(
                thumb_hash=thumb_hash,
                src_path=FILM_ROOT / row["rel_path"],
                ext=row["ext"],
                in_zip=int(row["in_zip"]),
                zip_path=row["zip_path"],
                zip_member=row["zip_member"],
                force=False,
            )
            if ok:
                with get_db() as conn:
                    conn.execute(
                        "UPDATE files SET thumb_ready = 1 WHERE thumb_hash = ?",
                        (thumb_hash,),
                    )
                    conn.execute(
                        "UPDATE rolls SET cover_thumb = ? WHERE id = ? AND cover_thumb = ''",
                        (thumb_name, row["roll_id"]),
                    )
                    conn.commit()

    if not target.exists():
        raise HTTPException(status_code=404, detail="Thumbnail not available")
    return FileResponse(
        target,
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=604800"},
    )


@app.get("/api/scan/status")
def get_scan_status() -> dict[str, Any]:
    return {
        **scan_state,
        "thumb_size": get_active_thumb_size(),
        "scan_config": get_scan_config(),
    }


@app.post("/api/scan")
def start_scan(
    force_thumbs: bool = Query(False),
    use_csv: bool = Query(True),
    allow_no_csv: bool = Query(False),
) -> dict[str, Any]:
    has_csv = bool(list_offline_csv_paths())
    if use_csv and not has_csv and not allow_no_csv:
        return {
            "started": False,
            "needs_csv_or_confirm": True,
            "status": {
                **scan_state,
                "thumb_size": get_active_thumb_size(),
                "scan_config": get_scan_config(),
            },
        }
    started = trigger_background_scan(force_thumbs=force_thumbs, use_csv=use_csv and has_csv)
    return {
        "started": started,
        "needs_csv_or_confirm": False,
        "status": {
            **scan_state,
            "thumb_size": get_active_thumb_size(),
            "scan_config": get_scan_config(),
        },
    }


@app.post("/api/scan/pause")
def pause_scan() -> dict[str, Any]:
    if scan_state["running"]:
        scan_pause_event.clear()
        scan_state["paused"] = True
    return {
        "paused": bool(scan_state["paused"]),
        "status": {**scan_state, "thumb_size": get_active_thumb_size()},
    }


@app.post("/api/scan/resume")
def resume_scan() -> dict[str, Any]:
    if scan_state["running"]:
        scan_pause_event.set()
        scan_state["paused"] = False
    return {
        "paused": bool(scan_state["paused"]),
        "status": {**scan_state, "thumb_size": get_active_thumb_size()},
    }


@app.post("/api/scan/cancel")
def cancel_scan() -> dict[str, Any]:
    if scan_state["running"]:
        scan_cancel_event.set()
        scan_pause_event.set()
    return {
        "cancelling": bool(scan_state["running"]),
        "status": {**scan_state, "thumb_size": get_active_thumb_size()},
    }


@app.get("/api/settings/scan-config")
def read_scan_config() -> dict[str, Any]:
    return {
        "scan_config": get_scan_config(),
        "thumb_size": get_active_thumb_size(),
        "supported_extensions": sorted(IMAGE_EXTENSIONS),
    }


@app.post("/api/settings/scan-config")
def update_scan_config_endpoint(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    updated = save_scan_config(payload)
    return {
        "scan_config": updated,
        "thumb_size": get_active_thumb_size(),
    }


@app.post("/api/settings/thumb-size")
def set_thumb_size(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    raw_size = payload.get("thumb_size")
    try:
        parsed = int(raw_size)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="thumb_size must be an integer between 160 and 2400")
    result = update_active_thumb_size(parsed)
    return result


@app.get("/api/offline-csv")
def get_offline_csv_list() -> dict[str, Any]:
    entries = list_offline_csv_paths()
    return {
        "files": [
            {
                "name": e["name"],
                "source": e["source"],
                "size_bytes": e["size_bytes"],
                "mtime": e["mtime"],
            }
            for e in entries
        ]
    }


async def _stream_request_to_file(request: Request, dest: Path) -> int:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = dest.with_name(f".{dest.name}.{os.getpid()}.{threading.get_ident()}.uploading")
    total_bytes = 0
    try:
        with tmp_dest.open("wb") as fh:
            async for chunk in request.stream():
                if chunk:
                    fh.write(chunk)
                    total_bytes += len(chunk)
        if total_bytes == 0:
            raise HTTPException(status_code=400, detail="Uploaded file payload is empty")
        os.replace(tmp_dest, dest)
        return total_bytes
    except HTTPException:
        if tmp_dest.exists():
            tmp_dest.unlink(missing_ok=True)
        raise
    except Exception as exc:
        if tmp_dest.exists():
            tmp_dest.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"Failed to write file: {exc}") from exc


@app.post("/api/offline-csv")
async def upload_offline_csv(
    request: Request,
    filename: str = Query("offline_files.csv"),
) -> dict[str, Any]:
    safe_name = Path(filename).name.strip()
    if not safe_name or not CSV_NAME_RE.match(safe_name):
        raise HTTPException(
            status_code=400,
            detail="Invalid filename. Upload a .csv, .tsv, or .txt Offline Files export.",
        )
    dest = CACHE_CSV_DIR / safe_name
    total_bytes = await _stream_request_to_file(request, dest)
    return {
        "saved": safe_name,
        "size_bytes": total_bytes,
        "files": get_offline_csv_list()["files"],
    }


@app.delete("/api/offline-csv/{filename}")
def delete_uploaded_csv(filename: str) -> dict[str, Any]:
    safe_name = Path(filename).name.strip()
    if not safe_name or not CSV_NAME_RE.match(safe_name):
        raise HTTPException(status_code=400, detail="Invalid filename")
    target = CACHE_CSV_DIR / safe_name
    if target.exists() and target.is_file():
        target.unlink()
    return {"files": get_offline_csv_list()["files"]}


@app.get("/api/catalogs")
def get_uploaded_catalogs() -> dict[str, Any]:
    return {
        "files": list_available_catalogs(),
        "uploaded": list_uploaded_catalogs(),
    }


@app.post("/api/catalogs")
async def upload_catalog(
    request: Request,
    filename: str = Query("catalog.lrcat"),
) -> dict[str, Any]:
    safe_name = Path(filename).name.strip()
    if not safe_name or not LRCAT_NAME_RE.match(safe_name):
        raise HTTPException(
            status_code=400,
            detail="Invalid filename. Upload a Lightroom Classic .lrcat file.",
        )
    dest = CACHE_CATALOG_DIR / safe_name
    total_bytes = await _stream_request_to_file(request, dest)
    return {
        "saved": safe_name,
        "size_bytes": total_bytes,
        "files": list_available_catalogs(),
        "uploaded": list_uploaded_catalogs(),
    }


@app.delete("/api/catalogs/{filename}")
def delete_uploaded_catalog(filename: str) -> dict[str, Any]:
    safe_name = Path(filename).name.strip()
    if not safe_name or not LRCAT_NAME_RE.match(safe_name):
        raise HTTPException(status_code=400, detail="Invalid filename")
    target = CACHE_CATALOG_DIR / safe_name
    if target.exists() and target.is_file():
        target.unlink()
    return {
        "files": list_available_catalogs(),
        "uploaded": list_uploaded_catalogs(),
    }


def _upsert_flag_rows(
    conn: sqlite3.Connection,
    rel_paths: list[str],
    user_checked: bool | None,
    needs_edit: bool | None,
) -> list[dict[str, Any]]:
    now_ts = int(time.time())
    updated: list[dict[str, Any]] = []
    for rel_path in rel_paths:
        existing = conn.execute(
            "SELECT user_checked, needs_edit FROM file_flags WHERE rel_path = ?",
            (rel_path,),
        ).fetchone()
        cur_checked = bool(existing["user_checked"]) if existing else False
        cur_edit = bool(existing["needs_edit"]) if existing else False

        next_checked = cur_checked if user_checked is None else bool(user_checked)
        next_edit = cur_edit if needs_edit is None else bool(needs_edit)

        # Keep "Needs Photo Edit" strictly distinct from "Checked (confirmed exported)"
        if needs_edit is True:
            next_checked = False
        elif user_checked is True:
            next_edit = False

        if not next_checked and not next_edit:
            conn.execute("DELETE FROM file_flags WHERE rel_path = ?", (rel_path,))
        else:
            conn.execute(
                """
                INSERT INTO file_flags (rel_path, user_checked, needs_edit, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(rel_path) DO UPDATE SET
                    user_checked = excluded.user_checked,
                    needs_edit = excluded.needs_edit,
                    updated_at = excluded.updated_at
                """,
                (rel_path, 1 if next_checked else 0, 1 if next_edit else 0, now_ts),
            )
        updated.append(
            {
                "rel_path": rel_path,
                "user_checked": next_checked,
                "needs_edit": next_edit,
            }
        )
    conn.commit()
    return updated


@app.post("/api/files/{file_id}/flags")
def update_file_flags(
    file_id: int,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute(
            "SELECT id, rel_path FROM files WHERE id = ?", (file_id,)
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="File not found")
        res = _upsert_flag_rows(
            conn,
            [row["rel_path"]],
            payload.get("user_checked") if "user_checked" in payload else None,
            payload.get("needs_edit") if "needs_edit" in payload else None,
        )
    return {"id": file_id, **res[0]}


@app.post("/api/rolls/{roll_id}/flags")
def update_roll_flags(
    roll_id: str,
    payload: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    with get_db() as conn:
        raw_rel_paths = payload.get("rel_paths")
        if isinstance(raw_rel_paths, list):
            rel_paths = [str(p) for p in raw_rel_paths if p]
        elif str(roll_id).strip().lower() in ("all", "0"):
            rows = conn.execute("SELECT rel_path FROM files").fetchall()
            rel_paths = [r["rel_path"] for r in rows]
        else:
            try:
                r_id = int(roll_id)
            except ValueError:
                raise HTTPException(status_code=400, detail="Invalid roll_id")
            rows = conn.execute(
                "SELECT rel_path FROM files WHERE roll_id = ?", (r_id,)
            ).fetchall()
            rel_paths = [r["rel_path"] for r in rows]
        if not rel_paths:
            raise HTTPException(status_code=404, detail="Roll not found or empty")
        _upsert_flag_rows(
            conn,
            rel_paths,
            payload.get("user_checked") if "user_checked" in payload else None,
            payload.get("needs_edit") if "needs_edit" in payload else None,
        )
    return {"roll_id": roll_id, "updated_count": len(rel_paths)}


def _build_file_filter_clauses(
    flag_filter: str,
    skip_jpg_dups: bool,
    ext_filter: str,
) -> tuple[list[str], list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []

    if flag_filter == "exclude_rejected":
        clauses.append("f.lr_flag != 'rejected'")
    elif flag_filter == "unflagged":
        clauses.append("f.lr_flag = 'unflagged'")
    elif flag_filter == "picked":
        clauses.append("f.lr_flag = 'picked'")
    elif flag_filter == "rejected":
        clauses.append("f.lr_flag = 'rejected'")

    if skip_jpg_dups:
        clauses.append("f.is_jpg_dup = 0")

    ext_clean = ext_filter.strip().lower()
    if ext_clean and ext_clean != "all":
        exts = [
            e.strip() if e.strip().startswith(".") else "." + e.strip()
            for e in ext_clean.split(",")
            if e.strip()
        ]
        if exts:
            placeholders = ", ".join("?" for _ in exts)
            clauses.append(f"LOWER(f.ext) IN ({placeholders})")
            params.extend(exts)

    return clauses, params


@app.get("/api/audit/summary")
def get_audit_summary(
    flag_filter: str = Query("exclude_rejected"),
    skip_jpg_dups: bool = Query(True),
    ext_filter: str = Query("all"),
) -> dict[str, Any]:
    scan_config = get_scan_config()
    f_clauses, f_params = _build_file_filter_clauses(flag_filter, skip_jpg_dups, ext_filter)
    where_sql = f"WHERE {' AND '.join(f_clauses)}" if f_clauses else ""

    with get_db() as conn:
        totals = conn.execute(
            f"""
            SELECT
                COUNT(*) AS total_files,
                COUNT(DISTINCT f.roll_id) AS total_rolls,
                COALESCE(SUM(CASE WHEN f.lr_status = 'exported' THEN 1 ELSE 0 END), 0) AS exported,
                COALESCE(SUM(CASE WHEN f.lr_status = 'imported' THEN 1 ELSE 0 END), 0) AS imported,
                COALESCE(SUM(CASE WHEN f.lr_status = 'unimported' AND COALESCE(ff.user_checked, 0) = 0 THEN 1 ELSE 0 END), 0) AS unimported,
                COALESCE(SUM(CASE WHEN f.lr_status != 'exported' AND COALESCE(ff.user_checked, 0) = 0 THEN 1 ELSE 0 END), 0) AS unexported,
                COALESCE(SUM(CASE WHEN f.in_zip = 1 THEN 1 ELSE 0 END), 0) AS in_zip,
                COALESCE(SUM(CASE WHEN COALESCE(ff.user_checked, 0) = 1 THEN 1 ELSE 0 END), 0) AS checked_count,
                COALESCE(SUM(CASE WHEN COALESCE(ff.needs_edit, 0) = 1 THEN 1 ELSE 0 END), 0) AS needs_edit_count,
                COALESCE(SUM(f.size_bytes), 0) AS total_bytes
            FROM files f
            LEFT JOIN file_flags ff ON ff.rel_path = f.rel_path
            {where_sql}
            """,
            f_params,
        ).fetchone()
        global_stats = conn.execute(
            """
            SELECT
                COUNT(*) AS raw_total_files,
                COALESCE(SUM(CASE WHEN lr_flag = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected_count,
                COALESCE(SUM(CASE WHEN is_jpg_dup = 1 THEN 1 ELSE 0 END), 0) AS jpg_dup_count
            FROM files
            """
        ).fetchone()
        ext_rows = conn.execute(
            "SELECT LOWER(ext) AS ext, COUNT(*) AS cnt FROM files GROUP BY LOWER(ext) ORDER BY cnt DESC"
        ).fetchall()
        catalogs = [
            dict(r)
            for r in conn.execute(
                "SELECT filename, file_count, exported_count, mtime, error FROM catalogs ORDER BY filename"
            ).fetchall()
        ]
        available_catalogs = list_available_catalogs()
        # If DB scan has not populated 'catalogs' table yet, surface discovered disk catalogs
        if not catalogs and available_catalogs:
            catalogs = [
                {
                    "filename": c["name"],
                    "file_count": 0,
                    "exported_count": 0,
                    "mtime": c["mtime"],
                    "error": None,
                    "source": c["source"],
                    "pending_scan": True,
                }
                for c in available_catalogs
            ]
        meta_row = conn.execute(
            "SELECT value FROM scan_meta WHERE key = 'csv_meta'"
        ).fetchone()
        csv_meta = json.loads(meta_row["value"]) if meta_row else None

    return {
        "total_rolls": totals["total_rolls"],
        "total_files": totals["total_files"],
        "raw_total_files": global_stats["raw_total_files"],
        "rejected_count": global_stats["rejected_count"],
        "jpg_dup_count": global_stats["jpg_dup_count"],
        "available_extensions": [{"ext": r["ext"], "count": r["cnt"]} for r in ext_rows],
        "exported": totals["exported"],
        "imported": totals["imported"],
        "unimported": totals["unimported"],
        "unexported": totals["unexported"],
        "in_zip": totals["in_zip"],
        "checked_count": totals["checked_count"],
        "needs_edit_count": totals["needs_edit_count"],
        "total_bytes": totals["total_bytes"],
        "catalogs": catalogs,
        "available_catalogs": available_catalogs,
        "uploaded_catalogs": [c for c in available_catalogs if c["source"] == "uploaded"],
        "offline_csv": get_offline_csv_list()["files"],
        "csv_meta": csv_meta,
        "thumb_size": get_active_thumb_size(),
        "scan_config": scan_config,
        "scan": dict(scan_state),
        "diagnostics": get_film_root_diagnostics(),
    }


@app.get("/api/rolls")
def list_rolls(
    status: str = Query("all"),
    q: str = Query(""),
    hide_checked: bool = Query(False),
    flag_filter: str = Query("exclude_rejected"),
    skip_jpg_dups: bool = Query(True),
    ext_filter: str = Query("all"),
) -> list[dict[str, Any]]:
    where_clauses, params = _build_file_filter_clauses(flag_filter, skip_jpg_dups, ext_filter)
    having_clauses: list[str] = ["COUNT(f.id) > 0"]

    if q.strip():
        where_clauses.append("(r.roll_name LIKE ? OR f.filename LIKE ? OR f.rel_path LIKE ?)")
        like = f"%{q.strip()}%"
        params.extend([like, like, like])

    match_conditions: list[str] = []
    status_tokens = [s.strip().lower() for s in status.split(",") if s.strip()]
    if "all" not in status_tokens and status_tokens:
        lr_conditions: list[str] = []
        flag_conditions: list[str] = []
        for st in status_tokens:
            if st == "unexported":
                lr_conditions.append("f.lr_status != 'exported'")
            elif st == "unimported":
                lr_conditions.append("f.lr_status = 'unimported'")
            elif st == "imported":
                lr_conditions.append("f.lr_status = 'imported'")
            elif st == "exported":
                lr_conditions.append("f.lr_status = 'exported'")
            elif st == "zip":
                flag_conditions.append("f.in_zip = 1")
            elif st == "needs_edit":
                flag_conditions.append("COALESCE(ff.needs_edit, 0) = 1")
            elif st == "checked":
                flag_conditions.append("COALESCE(ff.user_checked, 0) = 1")
        if lr_conditions:
            match_conditions.append(f"({' OR '.join(lr_conditions)})")
        match_conditions.extend(flag_conditions)

    if hide_checked:
        match_conditions.append("COALESCE(ff.user_checked, 0) = 0")
        having_clauses.append("visible_files_count > 0")

    matched_expr = " AND ".join(match_conditions) if match_conditions else "1=1"
    if match_conditions:
        having_clauses.append("matched_status_count > 0")

    where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""
    having_sql = f"HAVING {' AND '.join(having_clauses)}" if having_clauses else ""

    with get_db() as conn:
        rows = conn.execute(
            f"""
            SELECT
                r.id,
                r.roll_name,
                COUNT(f.id) AS total_files,
                COALESCE(SUM(CASE WHEN f.lr_status = 'exported' THEN 1 ELSE 0 END), 0) AS exported_count,
                COALESCE(SUM(CASE WHEN f.lr_status = 'imported' THEN 1 ELSE 0 END), 0) AS imported_count,
                COALESCE(SUM(CASE WHEN f.lr_status = 'unimported' AND COALESCE(ff.user_checked, 0) = 0 THEN 1 ELSE 0 END), 0) AS unimported_count,
                COALESCE(SUM(CASE WHEN f.lr_status != 'exported' AND COALESCE(ff.user_checked, 0) = 0 THEN 1 ELSE 0 END), 0) AS unexported_count,
                COALESCE(SUM(CASE WHEN f.in_zip = 1 THEN 1 ELSE 0 END), 0) AS zip_count,
                r.cover_thumb,
                r.updated_at,
                COALESCE(SUM(CASE WHEN COALESCE(ff.user_checked, 0) = 1 THEN 1 ELSE 0 END), 0) AS checked_count,
                COALESCE(SUM(CASE WHEN COALESCE(ff.needs_edit, 0) = 1 THEN 1 ELSE 0 END), 0) AS needs_edit_count,
                COALESCE(SUM(CASE WHEN COALESCE(ff.user_checked, 0) = 0 THEN 1 ELSE 0 END), 0) AS visible_files_count,
                COALESCE(SUM(CASE WHEN {matched_expr} THEN 1 ELSE 0 END), 0) AS matched_status_count
            FROM rolls r
            JOIN files f ON f.roll_id = r.id
            LEFT JOIN file_flags ff ON ff.rel_path = f.rel_path
            {where_sql}
            GROUP BY r.id
            {having_sql}
            ORDER BY r.roll_name DESC
            """,
            params,
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/rolls/{roll_id}/files")
def list_roll_files(
    roll_id: str,
    status: str = Query("all"),
    q: str = Query(""),
    hide_checked: bool = Query(False),
    flag_filter: str = Query("exclude_rejected"),
    skip_jpg_dups: bool = Query(True),
    ext_filter: str = Query("all"),
) -> list[dict[str, Any]]:
    f_clauses, f_params = _build_file_filter_clauses(flag_filter, skip_jpg_dups, ext_filter)
    clauses: list[str] = [*f_clauses]
    params: list[Any] = [*f_params]

    is_all_rolls = str(roll_id).strip().lower() in ("all", "0")
    if not is_all_rolls:
        try:
            r_id = int(roll_id)
            clauses.append("f.roll_id = ?")
            params.append(r_id)
        except ValueError:
            pass

    status_tokens = [s.strip().lower() for s in status.split(",") if s.strip()]
    if "all" not in status_tokens and status_tokens:
        lr_conditions: list[str] = []
        flag_conditions: list[str] = []
        for st in status_tokens:
            if st == "unexported":
                lr_conditions.append("f.lr_status != 'exported'")
            elif st == "unimported":
                lr_conditions.append("f.lr_status = 'unimported'")
            elif st == "imported":
                lr_conditions.append("f.lr_status = 'imported'")
            elif st == "exported":
                lr_conditions.append("f.lr_status = 'exported'")
            elif st == "zip":
                flag_conditions.append("f.in_zip = 1")
            elif st == "needs_edit":
                flag_conditions.append("COALESCE(ff.needs_edit, 0) = 1")
            elif st == "checked":
                flag_conditions.append("COALESCE(ff.user_checked, 0) = 1")

        if lr_conditions:
            clauses.append(f"({' OR '.join(lr_conditions)})")
        for fc in flag_conditions:
            clauses.append(fc)

    if hide_checked:
        clauses.append("COALESCE(ff.user_checked, 0) = 0")

    if q.strip():
        clauses.append("(f.filename LIKE ? OR f.rel_path LIKE ? OR f.roll_name LIKE ?)")
        like = f"%{q.strip()}%"
        params.extend([like, like, like])

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    order_sql = "ORDER BY f.roll_name DESC, f.filename ASC" if is_all_rolls else "ORDER BY f.filename ASC"

    with get_db() as conn:
        rows = conn.execute(
            f"""
            SELECT
                f.id, f.roll_id, f.roll_name, f.filename, f.rel_path,
                f.normalized_path, f.ext, f.size_bytes, f.mtime, f.in_zip,
                f.zip_member, f.thumb_hash, f.thumb_ready, f.lr_status,
                f.lr_flag, f.is_jpg_dup, f.match_confidence,
                f.lr_catalog, f.export_count,
                COALESCE(ff.user_checked, 0) AS user_checked,
                COALESCE(ff.needs_edit, 0) AS needs_edit
            FROM files f
            LEFT JOIN file_flags ff ON ff.rel_path = f.rel_path
            {where_sql}
            {order_sql}
            """,
            params,
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/export/report.csv")
def export_csv(
    only_gaps: bool = Query(True),
    flag_filter: str = Query("exclude_rejected"),
    skip_jpg_dups: bool = Query(True),
    ext_filter: str = Query("all"),
) -> StreamingResponse:
    clauses, params = _build_file_filter_clauses(flag_filter, skip_jpg_dups, ext_filter)
    if only_gaps:
        clauses.append(
            "((f.lr_status != 'exported' AND COALESCE(ff.user_checked, 0) = 0) OR COALESCE(ff.needs_edit, 0) = 1)"
        )
    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""

    with get_db() as conn:
        rows = conn.execute(
            f"""
            SELECT
                f.roll_name, f.filename, f.rel_path, f.normalized_path, f.ext,
                f.in_zip, f.size_bytes, f.lr_status, f.lr_flag, f.is_jpg_dup,
                f.match_confidence, f.export_count, f.lr_catalog,
                COALESCE(ff.user_checked, 0) AS user_checked,
                COALESCE(ff.needs_edit, 0) AS needs_edit
            FROM files f
            LEFT JOIN file_flags ff ON ff.rel_path = f.rel_path
            {where_sql}
            ORDER BY f.roll_name ASC, f.filename ASC
            """,
            params,
        ).fetchall()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "roll_name",
            "filename",
            "rel_path",
            "normalized_path",
            "ext",
            "in_zip",
            "size_bytes",
            "lr_status",
            "lr_flag",
            "is_jpg_dup",
            "match_confidence",
            "user_checked",
            "needs_photo_edit",
            "export_count",
            "lr_catalog",
        ]
    )
    for r in rows:
        writer.writerow(
            [
                r["roll_name"],
                r["filename"],
                r["rel_path"],
                r["normalized_path"],
                r["ext"],
                bool(r["in_zip"]),
                r["size_bytes"],
                r["lr_status"],
                r["lr_flag"],
                bool(r["is_jpg_dup"]),
                r["match_confidence"],
                bool(r["user_checked"]),
                bool(r["needs_edit"]),
                r["export_count"],
                r["lr_catalog"],
            ]
        )

    buf.seek(0)
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="film_audit_report.csv"'},
    )

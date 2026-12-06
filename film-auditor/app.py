from __future__ import annotations

import csv
import hashlib
import io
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
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, StreamingResponse
from PIL import Image, ImageOps

FILM_ROOT = Path(os.getenv("FILM_ROOT", "/film"))
CATALOG_DIR = Path(os.getenv("CATALOG_DIR", "/catalogs"))
CACHE_DIR = Path(os.getenv("CACHE_DIR", "/cache"))
THUMBS_DIR = CACHE_DIR / "thumbs"
INDEX_DB_PATH = CACHE_DIR / "film_audit.db"
PATH_ANCHOR = os.getenv("PATH_ANCHOR", "YMP 2026/FILM/")
THUMB_SIZE = int(os.getenv("THUMB_SIZE", "400"))
SCAN_ON_STARTUP = os.getenv("SCAN_ON_STARTUP", "true").lower() == "true"

MAX_ZIP_MEMBER_BYTES = 300 * 1024 * 1024  # 300 MB safety cap per archive member
THUMB_NAME_RE = re.compile(r"^[a-f0-9]{32}\.jpg$")

RAW_EXTENSIONS = {
    ".dng", ".cr2", ".cr3", ".nef", ".arw", ".raf",
    ".orf", ".rw2", ".pef", ".srw",
}
RASTER_EXTENSIONS = {".tif", ".tiff", ".jpg", ".jpeg", ".png", ".webp"}
IMAGE_EXTENSIONS = RAW_EXTENSIONS | RASTER_EXTENSIONS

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

scan_lock = threading.Lock()
scan_state: dict[str, Any] = {
    "running": False,
    "phase": "idle",
    "processed": 0,
    "total": 0,
    "current_file": "",
    "last_finished_at": None,
    "last_error": None,
}


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(INDEX_DB_PATH), check_same_thread=False, timeout=15.0)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    THUMBS_DIR.mkdir(parents=True, exist_ok=True)
    with get_db() as conn:
        conn.executescript(
            """
            PRAGMA journal_mode=WAL;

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
                lr_catalog TEXT NOT NULL DEFAULT '',
                export_count INTEGER NOT NULL DEFAULT 0,
                last_seen INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (roll_id) REFERENCES rolls(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_files_roll_id ON files(roll_id);
            CREATE INDEX IF NOT EXISTS idx_files_status ON files(lr_status);

            CREATE TABLE IF NOT EXISTS catalogs (
                filename TEXT PRIMARY KEY,
                file_count INTEGER NOT NULL DEFAULT 0,
                exported_count INTEGER NOT NULL DEFAULT 0,
                mtime INTEGER NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT ''
            );
            """
        )


def normalize_path(raw_path: str, anchor: str = PATH_ANCHOR) -> str:
    clean = raw_path.replace("\\", "/").strip()
    clean_anchor = anchor.replace("\\", "/").strip().strip("/")
    if clean_anchor:
        idx = clean.lower().find(clean_anchor.lower())
        if idx != -1:
            return clean[idx + len(clean_anchor):].lstrip("/").lower()
    return clean.lstrip("/").lower()


def is_ignored_name(name: str) -> bool:
    p = Path(name)
    base = p.name
    return (
        base.startswith("._")
        or base in {".DS_Store", "Thumbs.db"}
        or "__MACOSX" in p.parts
    )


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


def load_lightroom_catalogs() -> tuple[dict[str, tuple[int, str]], list[dict[str, Any]]]:
    lr_index: dict[str, tuple[int, str]] = {}
    catalog_meta: list[dict[str, Any]] = []

    if not CATALOG_DIR.exists():
        return lr_index, catalog_meta

    for lrcat_path in sorted(CATALOG_DIR.rglob("*.lrcat")):
        if is_ignored_name(lrcat_path.name):
            continue
        tmp_dir: Path | None = None
        conn: sqlite3.Connection | None = None
        row_count = 0
        exported_rows = 0
        err_msg = ""
        try:
            conn, tmp_dir = open_lrcat_readonly(lrcat_path)
            for full_path, _fname, export_steps, published_count in conn.execute(LIGHTROOM_QUERY):
                if not full_path:
                    continue
                row_count += 1
                exports = int(export_steps or 0) + int(published_count or 0)
                if exports > 0:
                    exported_rows += 1
                norm = normalize_path(str(full_path), PATH_ANCHOR)
                prev = lr_index.get(norm)
                if prev is None or exports > prev[0]:
                    lr_index[norm] = (exports, lrcat_path.name)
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

    return lr_index, catalog_meta


def _save_jpeg_thumb(img: Image.Image, dest: Path) -> bool:
    img = ImageOps.exif_transpose(img)
    if img.mode in ("I;16", "I;16B", "I;16L", "I"):
        img = img.point(lambda p: p * (1.0 / 256.0)).convert("RGB")
    elif img.mode != "RGB":
        img = img.convert("RGB")
    img.thumbnail((THUMB_SIZE, THUMB_SIZE), Image.Resampling.LANCZOS)
    img.save(dest, format="JPEG", quality=82, optimize=True)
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


def run_scan_job(force_thumbs: bool = False) -> None:
    if not scan_lock.acquire(blocking=False):
        return

    try:
        scan_state.update(
            {
                "running": True,
                "phase": "reading_catalogs",
                "processed": 0,
                "total": 0,
                "current_file": "",
                "last_error": None,
            }
        )

        lr_index, catalog_meta = load_lightroom_catalogs()

        scan_state["phase"] = "walking_filesystem"
        discovered: list[dict[str, Any]] = []

        if not FILM_ROOT.exists():
            raise FileNotFoundError(f"FILM_ROOT does not exist: {FILM_ROOT}")

        for root, dirs, files in os.walk(FILM_ROOT):
            dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "__MACOSX")
            root_path = Path(root)

            for fname in sorted(files):
                if is_ignored_name(fname):
                    continue
                fpath = root_path / fname
                ext = fpath.suffix.lower()
                rel_from_root = fpath.relative_to(FILM_ROOT).as_posix()

                if ext == ".zip":
                    roll_name = fpath.parent.relative_to(FILM_ROOT).as_posix()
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
                                norm_a = normalize_path(cand_a, PATH_ANCHOR)
                                norm_b = normalize_path(cand_b, PATH_ANCHOR)
                                match = lr_index.get(norm_a) or lr_index.get(norm_b)
                                lr_status = (
                                    ("exported" if match[0] > 0 else "imported")
                                    if match
                                    else "unimported"
                                )
                                rel_key = f"{rel_from_root}!{info.filename}"
                                discovered.append(
                                    {
                                        "roll_name": roll_name,
                                        "filename": member_name,
                                        "rel_path": rel_key,
                                        "normalized_path": norm_a,
                                        "ext": m_ext,
                                        "size_bytes": info.file_size,
                                        "mtime": int(fpath.stat().st_mtime),
                                        "in_zip": 1,
                                        "zip_path": str(fpath),
                                        "zip_member": info.filename,
                                        "src_path": str(fpath),
                                        "thumb_hash": hashlib.md5(
                                            rel_key.encode("utf-8")
                                        ).hexdigest(),
                                        "lr_status": lr_status,
                                        "lr_catalog": match[1] if match else "",
                                        "export_count": match[0] if match else 0,
                                    }
                                )
                    except zipfile.BadZipFile:
                        continue
                    continue

                if ext not in IMAGE_EXTENSIONS:
                    continue

                roll_name = fpath.parent.relative_to(FILM_ROOT).as_posix()
                if roll_name == ".":
                    roll_name = "(Root)"

                norm = normalize_path(str(fpath), PATH_ANCHOR)
                if norm == str(fpath).lstrip("/").lower():
                    norm = rel_from_root.lower()

                match = lr_index.get(norm)
                lr_status = (
                    ("exported" if match[0] > 0 else "imported")
                    if match
                    else "unimported"
                )
                stat = fpath.stat()
                discovered.append(
                    {
                        "roll_name": roll_name,
                        "filename": fname,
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
                        "lr_catalog": match[1] if match else "",
                        "export_count": match[0] if match else 0,
                    }
                )

        scan_state["phase"] = "caching_thumbnails"
        scan_state["total"] = len(discovered)

        for idx, item in enumerate(discovered, start=1):
            scan_state["processed"] = idx
            scan_state["current_file"] = item["rel_path"]
            thumb_file = THUMBS_DIR / f"{item['thumb_hash']}.jpg"
            if force_thumbs or not thumb_file.exists():
                if item["in_zip"]:
                    ok = generate_thumbnail_from_zip(
                        Path(item["zip_path"]),
                        item["zip_member"],
                        item["ext"],
                        thumb_file,
                    )
                else:
                    ok = generate_thumbnail_from_file(
                        Path(item["src_path"]),
                        item["ext"],
                        thumb_file,
                    )
                item["thumb_ready"] = 1 if ok and thumb_file.exists() else 0
            else:
                item["thumb_ready"] = 1

        scan_state["phase"] = "updating_index"
        now_ts = int(time.time())

        rolls_agg: dict[str, dict[str, Any]] = {}
        for item in discovered:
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

            roll_ids: dict[str, int] = {}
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
                    thumb_ready, lr_status, lr_catalog, export_count, last_seen
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                        item["lr_catalog"],
                        item["export_count"],
                        now_ts,
                    )
                    for item in discovered
                ],
            )
            conn.commit()

        scan_state["phase"] = "complete"
        scan_state["last_finished_at"] = now_ts
    except Exception as exc:
        scan_state["phase"] = "error"
        scan_state["last_error"] = str(exc)
    finally:
        scan_state["running"] = False
        scan_lock.release()


def trigger_background_scan(force_thumbs: bool = False) -> bool:
    if scan_state["running"]:
        return False
    thread = threading.Thread(target=run_scan_job, args=(force_thumbs,), daemon=True)
    thread.start()
    return True


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    if SCAN_ON_STARTUP:
        trigger_background_scan(force_thumbs=False)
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
        raise HTTPException(status_code=404, detail="Thumbnail not cached")
    return FileResponse(
        target,
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=604800"},
    )


@app.get("/api/scan/status")
def get_scan_status() -> dict[str, Any]:
    return dict(scan_state)


@app.post("/api/scan")
def start_scan(force_thumbs: bool = Query(False)) -> dict[str, Any]:
    started = trigger_background_scan(force_thumbs=force_thumbs)
    return {"started": started, "status": dict(scan_state)}


@app.get("/api/audit/summary")
def get_audit_summary() -> dict[str, Any]:
    with get_db() as conn:
        totals = conn.execute(
            """
            SELECT
                COUNT(*) AS total_files,
                COALESCE(SUM(CASE WHEN lr_status = 'exported' THEN 1 ELSE 0 END), 0) AS exported,
                COALESCE(SUM(CASE WHEN lr_status = 'imported' THEN 1 ELSE 0 END), 0) AS imported,
                COALESCE(SUM(CASE WHEN lr_status = 'unimported' THEN 1 ELSE 0 END), 0) AS unimported,
                COALESCE(SUM(CASE WHEN in_zip = 1 THEN 1 ELSE 0 END), 0) AS in_zip,
                COALESCE(SUM(size_bytes), 0) AS total_bytes
            FROM files
            """
        ).fetchone()
        roll_count = conn.execute("SELECT COUNT(*) AS cnt FROM rolls").fetchone()["cnt"]
        catalogs = [
            dict(r)
            for r in conn.execute(
                "SELECT filename, file_count, exported_count, mtime, error FROM catalogs ORDER BY filename"
            ).fetchall()
        ]
    return {
        "total_rolls": roll_count,
        "total_files": totals["total_files"],
        "exported": totals["exported"],
        "imported": totals["imported"],
        "unimported": totals["unimported"],
        "in_zip": totals["in_zip"],
        "total_bytes": totals["total_bytes"],
        "catalogs": catalogs,
        "scan": dict(scan_state),
    }


@app.get("/api/rolls")
def list_rolls(
    status: str = Query("all"),
    q: str = Query(""),
) -> list[dict[str, Any]]:
    clauses: list[str] = []
    params: list[Any] = []

    if status == "unimported":
        clauses.append("unimported_count > 0")
    elif status == "imported":
        clauses.append("imported_count > 0")
    elif status == "exported":
        clauses.append("exported_count > 0")
    elif status == "zip":
        clauses.append("zip_count > 0")

    if q.strip():
        clauses.append("roll_name LIKE ?")
        params.append(f"%{q.strip()}%")

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    with get_db() as conn:
        rows = conn.execute(
            f"""
            SELECT id, roll_name, total_files, exported_count, imported_count,
                   unimported_count, zip_count, cover_thumb, updated_at
            FROM rolls
            {where_sql}
            ORDER BY roll_name DESC
            """,
            params,
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/rolls/{roll_id}/files")
def list_roll_files(
    roll_id: int,
    status: str = Query("all"),
    q: str = Query(""),
) -> list[dict[str, Any]]:
    clauses = ["roll_id = ?"]
    params: list[Any] = [roll_id]

    if status in ("exported", "imported", "unimported"):
        clauses.append("lr_status = ?")
        params.append(status)
    elif status == "zip":
        clauses.append("in_zip = 1")

    if q.strip():
        clauses.append("(filename LIKE ? OR rel_path LIKE ?)")
        like = f"%{q.strip()}%"
        params.extend([like, like])

    with get_db() as conn:
        rows = conn.execute(
            f"""
            SELECT id, roll_id, roll_name, filename, rel_path, normalized_path,
                   ext, size_bytes, mtime, in_zip, zip_member, thumb_hash,
                   thumb_ready, lr_status, lr_catalog, export_count
            FROM files
            WHERE {' AND '.join(clauses)}
            ORDER BY filename ASC
            """,
            params,
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/export/report.csv")
def export_csv(only_gaps: bool = Query(True)) -> StreamingResponse:
    with get_db() as conn:
        where_sql = "WHERE lr_status != 'exported'" if only_gaps else ""
        rows = conn.execute(
            f"""
            SELECT roll_name, filename, rel_path, normalized_path,
                   in_zip, size_bytes, lr_status, export_count, lr_catalog
            FROM files
            {where_sql}
            ORDER BY roll_name ASC, filename ASC
            """
        ).fetchall()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "roll_name",
            "filename",
            "rel_path",
            "normalized_path",
            "in_zip",
            "size_bytes",
            "lr_status",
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
                bool(r["in_zip"]),
                r["size_bytes"],
                r["lr_status"],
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

# Film Auditor (`github.com/yannym/filmaudit`)

Lightweight FastAPI + SQLite web service designed to run in **Docker Compose directly on your OpenMediaVault (OMV) NAS** against a local `mergerfs` mount. It inspects loose film scans and `.zip` archives without extracting them, generates 400px JPEG previews on SSD, and audits every frame against read-only copies of your Lightroom Classic `.lrcat` catalogs.

## Why It Runs on the NAS

Running the container on your OMV NAS keeps all multi-gigabyte RAW/TIFF/`zip` reads on local disk and serves lightweight 400px JPEG contact sheets to your Mac browser at `http://omv.local:4220`—avoiding SMB bottlenecks completely.

## 1. Copy-Paste Compose for OMV (Pulls Directly from GitHub)

In **OpenMediaVault -> Services -> Compose -> Files -> Add**, paste this standalone `compose.yml` (update `/srv/...` paths to match your pool and SSD UUID):

```yaml
services:
  film-auditor:
    build: https://github.com/yannym/filmaudit.git#main:film-auditor
    container_name: film-auditor
    ports:
      - "4220:8080"
    environment:
      FILM_ROOT: "/film"
      CATALOG_DIR: "/catalogs"
      CACHE_DIR: "/cache"
      OFFLINE_CSV_DIR: "/offline-csv"
      PATH_ANCHOR: "BACKUPS/"
      FILM_FOLDER_FILTER: "FILM"
      CSV_FOLDER_KEYWORD: "FILM"
      THUMB_SIZE: "400"
      SCAN_ON_STARTUP: "true"
      TZ: "America/Los_Angeles"
    volumes:
      - "/srv/mergerfs/YMP/YMP/BACKUPS:/film:ro"
      - "/srv/mergerfs/YMP/YMP/docker/film-auditor/catalogs:/catalogs:ro"
      - "/srv/mergerfs/YMP/YMP/docker/film-auditor/cache:/cache"
      - "/srv/mergerfs/YMP/YMP/docker/film-auditor/offline-csv:/offline-csv:ro"
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://localhost:8080/api/health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
```

To pull updates from GitHub later in OMV Compose, click **Build** (or run `docker compose build --no-cache && docker compose up -d`).

## 2. Optional Offline Files `.csv` Acceleration

Drop Offline Files `.csv` exports into `/offline-csv` (or upload them inside **Redo Setup** in the web UI). During a scan, Film Auditor reads the CSV index first to target only matching `FILM` folders on your NAS instead of walking every unrelated folder over `mergerfs`, while still generating live thumbnails and inspecting `.zip` archives.

## 3. Sync Lightroom Catalogs (`.lrcat`)

Never mount a live `.lrcat` while Lightroom Classic is open. Sync copies from your Mac to the NAS `catalogs/` folder:

```bash
rsync -av --delete ~/Pictures/Lightroom/*.lrcat omv.local:/srv/mergerfs/YMP/YMP/docker/film-auditor/catalogs/
```

## 4. Standalone CLI Audit

```bash
docker compose exec film-auditor python audit_cli.py --format summary
docker compose exec film-auditor python audit_cli.py --only-gaps --format csv > missing_or_unexported.csv
```

# Film Auditor (`github.com/yannym/filmaudit`)

Lightweight FastAPI + SQLite web service designed to run in **Docker Compose directly on your OpenMediaVault (OMV) NAS** against a local `mergerfs` mount. It inspects loose film scans and `.zip` archives without extracting them, caches 400px JPEG previews on SSD, and audits every frame against read-only copies of your Lightroom Classic `.lrcat` catalogs.

## Why It Runs on the NAS

Running the container on your OMV NAS keeps all multi-gigabyte RAW/TIFF/`zip` reads on local disk and serves lightweight 400px JPEG contact sheets to your Mac browser at `http://omv.local:8080`—avoiding SMB bottlenecks completely.

## 1. Publish to GitHub (`github.com/yannym/filmaudit`)

From your Mac (inside the unpacked `film-auditor/` folder):

```bash
git init
git add .
git commit -m "Initial Film Auditor Docker Compose stack"
git branch -M main
git remote add origin https://github.com/yannym/filmaudit.git
git push -u origin main
```

## 2. Pull & Run on the OMV NAS

SSH into your OMV NAS and clone into your SSD appdata folder:

```bash
cd /srv/dev-disk-by-uuid-YOUR-SSD
git clone https://github.com/yannym/filmaudit.git
cd filmaudit
cp .env.example .env
nano .env   # Set FILM_HOST_PATH, CATALOG_HOST_PATH, CACHE_HOST_PATH
```

Create the cache and catalog directories, then start the container:

```bash
mkdir -p catalogs cache
docker compose up -d --build
```

Open `http://omv.local:8080` from your Mac browser.

> **Using the OMV Compose Plugin?** You can also copy `docker-compose.yml` and `.env` directly into **Services -> Compose -> Files** in the OMV web UI.

## 3. Sync Lightroom Catalogs (`.lrcat`)

Never mount a live `.lrcat` while Lightroom Classic is open. Sync copies from your Mac to the NAS `catalogs/` folder:

```bash
rsync -av --delete ~/Pictures/Lightroom/*.lrcat omv.local:/srv/dev-disk-by-uuid-YOUR-SSD/filmaudit/catalogs/
```

## 4. Updating from GitHub Later

Because your NAS paths live in `.env` (which is gitignored), pulling updates never causes merge conflicts:

```bash
cd /srv/dev-disk-by-uuid-YOUR-SSD/filmaudit
git pull
docker compose up -d --build
```

## 5. Standalone CLI Audit

```bash
docker compose exec film-auditor python audit_cli.py --format summary
docker compose exec film-auditor python audit_cli.py --only-gaps --format csv > missing_or_unexported.csv
```

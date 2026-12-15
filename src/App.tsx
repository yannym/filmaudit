import { useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Download,
  EyeOff,
  Film,
  FolderOpen,
  Info,
  Moon,
  Pencil,
  Search,
  Sun,
  X,
} from 'lucide-react';
import { SqliteSetupSlides } from './components/SqliteSetupSlides';
import {
  SqliteAuditWorkspace,
  type SqliteFilterMode,
} from './components/SqliteAuditWorkspace';
import type {
  OfflineSchemaInfo,
  OfflineSchemaMapping,
  SqliteAuditOptions,
  SqliteAuditResult,
} from './sqlite/types';

import composeRaw from '../film-auditor/docker-compose.yml?raw';
import envExampleRaw from '../film-auditor/.env.example?raw';
import gitignoreRaw from '../film-auditor/.gitignore?raw';
import dockerfileRaw from '../film-auditor/Dockerfile?raw';
import requirementsRaw from '../film-auditor/requirements.txt?raw';
import appPyRaw from '../film-auditor/app.py?raw';
import auditCliPyRaw from '../film-auditor/audit_cli.py?raw';
import webUiHtmlRaw from '../film-auditor/index.html?raw';
import readmeRaw from '../film-auditor/README.md?raw';

type LrStatus = 'exported' | 'imported' | 'unimported';
type FilterMode = 'all' | 'unexported' | 'unimported' | 'imported' | 'exported' | 'zip';
type SourceFileKey =
  | 'docker-compose.yml'
  | '.env'
  | '.env.example'
  | '.gitignore'
  | 'Dockerfile'
  | 'requirements.txt'
  | 'app.py'
  | 'audit_cli.py'
  | 'index.html'
  | 'README.md';

interface PreviewFrame {
  id: string;
  rollName: string;
  filename: string;
  relPath: string;
  ext: string;
  sizeMb: string;
  inZip: boolean;
  zipArchive?: string;
  lrStatus: LrStatus;
  lrCatalog: string;
  exportCount: number;
  imageUrl: string;
  stockNote: string;
}

interface ComposeConfig {
  filmHostPath: string;
  catalogHostPath: string;
  cacheHostPath: string;
  offlineCsvHostPath: string;
  pathAnchor: string;
  port: string;
  thumbSize: string;
  scanOnStartup: boolean;
  timezone: string;
}

interface SetupWarning {
  slide: number;
  severity: 'error' | 'warn';
  message: string;
}

interface ChangelogEntry {
  version: string;
  date: string;
  notes: string[];
}

interface WindowWithDirPicker {
  showDirectoryPicker?: (opts?: { mode?: 'read' }) => Promise<FileSystemDirectoryHandle>;
}

const CHANGELOG_ENTRIES: ChangelogEntry[] = [
  {
    version: 'v1.10',
    date: '2026-12-14',
    notes: [
      'Added copy-paste OMV Docker Compose YAML pulling directly from github.com/yannym/filmaudit.',
      'Added Offline Files .csv scan acceleration inside the NAS scanner (/offline-csv mount or browser upload) to jump straight to FILM folders while still generating live thumbnails.',
      'Added the "Needs Photo Edit" flag (distinct from Checked) across NAS Web UI, SQLite/CSV Mode, Folder Bundles, Lightbox, and CSV exports.',
    ],
  },
  {
    version: 'v1.9',
    date: '2026-12-14',
    notes: [
      'Added persistent "Mark as Checked" actions on individual files, film roll headers, and Similar Folder Bundles to record files and folders confirmed as exported.',
      'Added a "Hide Checked" filter toggle, checked counters in bundle verdicts, and user_checked_exported status in CSV exports.',
    ],
  },
  {
    version: 'v1.8',
    date: '2026-12-14',
    notes: [
      'Added automatic Skip JPG Dups filter to ignore JPG scan folders when matching TIFF/RAW masters were already exported.',
      'Added Lightroom Pick/Reject flag filtering (defaults to Exclude Rejected / Bad shots, with Unflagged Only, Picked, and Rejected modes).',
      'Replaced 60,000-file .lrdata folder upload prompt with direct scan-file previews (JPG/TIFF/DNG) and on-demand .lrdata folder handle linking.',
    ],
  },
  {
    version: 'v1.7',
    date: '2026-12-14',
    notes: [
      'Added streaming support for Offline Files .csv / .tsv exports (single or multiple per-drive CSVs) alongside .sqlite databases.',
      'Auto-detects CSV delimiters, file paths, folders, human-readable sizes, drive names, and folder/file types in 2MB chunks.',
    ],
  },
  {
    version: 'v1.6',
    date: '2026-12-14',
    notes: [
      'Added Smart Duplicate & Cross-Folder Matching (matches files imported from Downloads or alternate folders, renamed originals, and Virtual Copy exports).',
      'Added one-click "+ Add .lrcat & Re-scan" and "Re-scan" toolbar actions to immediately cross-check all files when adding catalogs.',
      'Added local Lightroom Previews.lrdata / Smart Previews.lrdata thumbnail extraction inside the browser worker.',
    ],
  },
  {
    version: 'v1.5',
    date: '2026-12-13',
    notes: [
      'Added Drive Name filter (auto-extracted from Offline Files volume columns/tables or mount paths like Extreme 1, Extreme 2, PM, YMP, Local).',
      'Added Date Imported filter (from Lightroom AgLibraryImport) and a dedicated Unexported Flag toggle.',
      'Added Group by Similar Folder view to bundle matching lab/roll folders and spot whole-folder vs partial-file gaps.',
    ],
  },
  {
    version: 'v1.4',
    date: '2026-12-13',
    notes: [
      'Added local SQLite Mode ("Use SQLite Mode" on the first setup page) powered by in-browser SQLite WebAssembly.',
      'Supports 1 Offline Files .sqlite database + multiple .lrcat catalogs sequentially with zero cloud uploads.',
      'Filters TIFF film scans inside FILM folders, auto-detects Offline Files schemas, and exports CSV gap reports.',
    ],
  },
  {
    version: 'v1.3',
    date: '2026-12-06',
    notes: [
      'Parameterized docker-compose.yml with .env overrides and .gitignore so OMV NAS git pulls stay conflict-free.',
      'Added GitHub (github.com/yannym/filmaudit) publish and NAS clone/rebuild instructions to setup slides.',
    ],
  },
  {
    version: 'v1.2',
    date: '2026-12-06',
    notes: [
      'Elevated film contact-sheet previews as the primary workspace with smaller, quieter typography.',
      'Moved Docker & OMV installation instructions into first-open setup slides with live path/mount validation warnings.',
      'Added Redo Setup modal access, darkroom dark mode toggle, and changelog viewer.',
    ],
  },
  {
    version: 'v1.1',
    date: '2026-12-06',
    notes: [
      'Added interactive Lightroom path normalizer and zip archive member matching.',
      'Added configurable OMV Docker Compose builder and one-click ZIP bundle export.',
    ],
  },
  {
    version: 'v1.0',
    date: '2026-12-06',
    notes: [
      'Initial FastAPI + SQLite cache backend, standalone CLI auditor, and single-file Alpine.js gallery.',
    ],
  },
];

const PREVIEW_FRAMES: PreviewFrame[] = [
  {
    id: 'kyoto-01',
    rollName: '2026-03_Kyoto_Portra400',
    filename: 'R01_004_Pontocho.dng',
    relPath: '2026-03_Kyoto_Portra400/R01_004_Pontocho.dng',
    ext: '.DNG',
    sizeMb: '42.8 MB',
    inZip: false,
    lrStatus: 'exported',
    lrCatalog: 'YMP_2026_Master.lrcat',
    exportCount: 2,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_kyoto_alley_1796586864412.jpg`,
    stockNote: 'Portra 400 · 35mm',
  },
  {
    id: 'kyoto-02',
    rollName: '2026-03_Kyoto_Portra400',
    filename: 'R01_011_Kamikita_Platform.dng',
    relPath: '2026-03_Kyoto_Portra400/R01_011_Kamikita_Platform.dng',
    ext: '.DNG',
    sizeMb: '43.2 MB',
    inZip: false,
    lrStatus: 'exported',
    lrCatalog: 'YMP_2026_Master.lrcat',
    exportCount: 1,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_train_station_1796587295679.jpg`,
    stockNote: 'Portra 400 · 35mm',
  },
  {
    id: 'kyoto-03',
    rollName: '2026-03_Kyoto_Portra400',
    filename: 'R01_019_Kissa_Dusk.dng',
    relPath: '2026-03_Kyoto_Portra400/Kyoto_Night_Scans.zip!R01_019_Kissa_Dusk.dng',
    ext: '.DNG',
    sizeMb: '44.1 MB',
    inZip: true,
    zipArchive: 'Kyoto_Night_Scans.zip',
    lrStatus: 'imported',
    lrCatalog: 'YMP_2026_Master.lrcat',
    exportCount: 0,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_cafe_window_1796586865382.jpg`,
    stockNote: 'CineStill 800T · 35mm',
  },
  {
    id: 'coast-01',
    rollName: '2026-02_PacificCoast_HP5',
    filename: 'HP5_014_Crosswalk_Rain.dng',
    relPath: '2026-02_PacificCoast_HP5/HP5_014_Crosswalk_Rain.dng',
    ext: '.DNG',
    sizeMb: '39.6 MB',
    inZip: false,
    lrStatus: 'imported',
    lrCatalog: 'YMP_2026_Master.lrcat',
    exportCount: 0,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_street_trix_1796587296409.jpg`,
    stockNote: 'Tri-X 400 · 35mm',
  },
  {
    id: 'coast-02',
    rollName: '2026-02_PacificCoast_HP5',
    filename: 'HP5_022_Bandon_Mist.tif',
    relPath: '2026-02_PacificCoast_HP5/HP5_022_Bandon_Mist.tif',
    ext: '.TIF',
    sizeMb: '118.4 MB',
    inZip: false,
    lrStatus: 'unimported',
    lrCatalog: '',
    exportCount: 0,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_coast_fog_1796586864393.jpg`,
    stockNote: 'HP5 Plus · 35mm',
  },
  {
    id: 'coast-03',
    rollName: '2026-02_PacificCoast_HP5',
    filename: '120_004_Hoh_Pines.tif',
    relPath: '2026-02_PacificCoast_HP5/Lab_120_Scans.zip!120_004_Hoh_Pines.tif',
    ext: '.TIF',
    sizeMb: '158.9 MB',
    inZip: true,
    zipArchive: 'Lab_120_Scans.zip',
    lrStatus: 'exported',
    lrCatalog: 'YMP_2026_Master.lrcat',
    exportCount: 3,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_pine_mist_1796587296798.jpg`,
    stockNote: 'Pro 400H · 120',
  },
  {
    id: 'studio-01',
    rollName: '2026-01_Southwest_Ektar',
    filename: 'EK100_009_Oasis_Motel.dng',
    relPath: '2026-01_Southwest_Ektar/EK100_009_Oasis_Motel.dng',
    ext: '.DNG',
    sizeMb: '41.5 MB',
    inZip: false,
    lrStatus: 'exported',
    lrCatalog: 'YMP_2026_Master.lrcat',
    exportCount: 1,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_desert_motel_1796587295641.jpg`,
    stockNote: 'Ektar 100 · 35mm',
  },
  {
    id: 'studio-02',
    rollName: '2026-01_Southwest_Ektar',
    filename: '120_007_Ceramics.tif',
    relPath: '2026-01_Southwest_Ektar/Lab_Delivery_120.zip!120_007_Ceramics.tif',
    ext: '.TIF',
    sizeMb: '164.0 MB',
    inZip: true,
    zipArchive: 'Lab_Delivery_120.zip',
    lrStatus: 'unimported',
    lrCatalog: '',
    exportCount: 0,
    imageUrl: `${import.meta.env.BASE_URL}src/assets/images/film_studio_still_1796586866682.jpg`,
    stockNote: 'Gold 200 · 120',
  },
];

const DEFAULT_CONFIG: ComposeConfig = {
  filmHostPath: '/srv/mergerfs/YMP/YMP/BACKUPS',
  catalogHostPath: '/srv/mergerfs/YMP/YMP/docker/film-auditor/catalogs',
  cacheHostPath: '/srv/mergerfs/YMP/YMP/docker/film-auditor/cache',
  offlineCsvHostPath: '/srv/mergerfs/YMP/YMP/docker/film-auditor/offline-csv',
  pathAnchor: 'BACKUPS/',
  port: '4220',
  thumbSize: '400',
  scanOnStartup: true,
  timezone: 'America/Los_Angeles',
};

function normalizePathClient(rawPath: string, anchor: string): string {
  const clean = rawPath.replace(/\\/g, '/').trim();
  const lowerClean = clean.toLowerCase();
  for (const part of anchor.split(',')) {
    const cleanAnchor = part.replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '');
    if (cleanAnchor) {
      const idx = lowerClean.indexOf(cleanAnchor.toLowerCase());
      if (idx !== -1) {
        return clean.slice(idx + cleanAnchor.length).replace(/^\/+/, '').toLowerCase();
      }
    }
  }
  const ympMatch = clean.match(/(?:^|\/)(ymp[\s_-]*20\d{2}\/.+)$/i);
  if (ympMatch) {
    return ympMatch[1].replace(/^\/+/, '').toLowerCase();
  }
  return clean.replace(/^\/+/, '').toLowerCase();
}

function normalizeNasPathClient(nasPath: string, anchor: string): string {
  const clean = nasPath.replace(/\\/g, '/').trim();
  if (clean.includes('!')) {
    const [zipPart, memberPart] = clean.split('!');
    const zipFolder = zipPart.split('/').slice(0, -1).join('/');
    const memberName = memberPart.split('/').pop() || memberPart;
    const reconstructed = zipFolder ? `${zipFolder}/${memberName}` : memberName;
    return normalizePathClient(reconstructed, anchor).replace(/^film\//, '');
  }
  return normalizePathClient(clean, anchor).replace(/^film\//, '');
}

function statusLabel(status: LrStatus): string {
  if (status === 'exported') return 'Exported';
  if (status === 'imported') return 'Imported';
  return 'Unimported';
}

function statusTextClass(status: LrStatus): string {
  if (status === 'exported') return 'text-[#15803D] dark:text-[#4ADE80]';
  if (status === 'imported') return 'text-[#B45309] dark:text-[#FBBF24]';
  return 'text-[#B91C1C] dark:text-[#F87171] font-medium';
}

export default function App() {
  const [config, setConfig] = useState<ComposeConfig>(() => {
    try {
      const saved = localStorage.getItem('film_auditor_config');
      return saved ? { ...DEFAULT_CONFIG, ...JSON.parse(saved) } : DEFAULT_CONFIG;
    } catch {
      return DEFAULT_CONFIG;
    }
  });

  const [darkMode, setDarkMode] = useState<boolean>(() => {
    return localStorage.getItem('film_auditor_dark') === 'true';
  });

  const [appMode, setAppMode] = useState<'nas' | 'sqlite'>(() => {
    return localStorage.getItem('film_auditor_mode') === 'sqlite' ? 'sqlite' : 'nas';
  });

  // First-open Setup Slides state
  const [showSetup, setShowSetup] = useState<boolean>(() => {
    return localStorage.getItem('film_auditor_setup_done') !== 'true';
  });
  const [setupSlide, setSetupSlide] = useState<number>(0);
  const [showChangelog, setShowChangelog] = useState<boolean>(false);

  // Local SQLite Mode state
  const workerRef = useRef<Worker | null>(null);
  const lrdataHandleRef = useRef<FileSystemDirectoryHandle | null>(null);
  const thumbnailsRef = useRef<Record<string, string>>({});
  const [sqliteSlide, setSqliteSlide] = useState<number>(0);
  const [offlineFiles, setOfflineFiles] = useState<File[]>([]);
  const [lrcatFiles, setLrcatFiles] = useState<File[]>([]);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [loadingPreviews, setLoadingPreviews] = useState<boolean>(false);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
  const [inspectingSchema, setInspectingSchema] = useState<boolean>(false);
  const [offlineSchema, setOfflineSchema] = useState<OfflineSchemaInfo | null>(null);
  const [schemaOverride, setSchemaOverride] = useState<Partial<OfflineSchemaMapping>>({});
  const [sqliteOptions, setSqliteOptions] = useState<SqliteAuditOptions>({
    folderKeyword: 'FILM',
    pathAnchor: 'YMP 2026/FILM/',
    extensions: ['.tif', '.tiff'],
    smartMatch: true,
  });
  const [runningAudit, setRunningAudit] = useState<boolean>(false);
  const [progressText, setProgressText] = useState<string>('');
  const [workerError, setWorkerError] = useState<string | null>(null);
  const [sqliteResult, setSqliteResult] = useState<SqliteAuditResult | null>(null);
  const [sqliteFilters, setSqliteFilters] = useState<SqliteFilterMode[]>(['all']);
  const [multiSelectFilters, setMultiSelectFilters] = useState<boolean>(false);
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('film_auditor_checked_paths');
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });
  const [needsEditPaths, setNeedsEditPaths] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('film_auditor_needs_edit_paths');
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });

  // Gallery state (NAS Mode)
  const [filterModes, setFilterModes] = useState<FilterMode[]>(['all']);
  const [selectedRoll, setSelectedRoll] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [nasHideChecked, setNasHideChecked] = useState<boolean>(false);
  const [nasNeedsEditOnly, setNasNeedsEditOnly] = useState<boolean>(false);
  const [nasCheckedIds, setNasCheckedIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('film_auditor_nas_checked');
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });
  const [nasNeedsEditIds, setNasNeedsEditIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('film_auditor_nas_needs_edit');
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});

  // Path Tester state inside Setup Slide 2
  const [lrPathInput, setLrPathInput] = useState<string>(
    '/Volumes/YMP/BACKUPS/YMP 2024/FILM/2024-03_Kyoto_Portra400/R01_004_Pontocho.dng'
  );
  const [nasPathInput, setNasPathInput] = useState<string>(
    '/film/YMP 2024/FILM/2024-03_Kyoto_Portra400/R01_004_Pontocho.dng'
  );

  // Source Explorer state inside Setup Slide 4
  const [activeFile, setActiveFile] = useState<SourceFileKey>('docker-compose.yml');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isDownloadingZip, setIsDownloadingZip] = useState<boolean>(false);

  useEffect(() => {
    localStorage.setItem('film_auditor_mode', appMode);
  }, [appMode]);

  useEffect(() => {
    try {
      localStorage.setItem('film_auditor_checked_paths', JSON.stringify(Array.from(checkedPaths)));
    } catch {
      // Ignore storage quota errors
    }
  }, [checkedPaths]);

  useEffect(() => {
    try {
      localStorage.setItem(
        'film_auditor_needs_edit_paths',
        JSON.stringify(Array.from(needsEditPaths))
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [needsEditPaths]);

  useEffect(() => {
    try {
      localStorage.setItem('film_auditor_nas_checked', JSON.stringify(Array.from(nasCheckedIds)));
    } catch {
      // Ignore storage quota errors
    }
  }, [nasCheckedIds]);

  useEffect(() => {
    try {
      localStorage.setItem(
        'film_auditor_nas_needs_edit',
        JSON.stringify(Array.from(nasNeedsEditIds))
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [nasNeedsEditIds]);

  const supportsDirPicker =
    typeof window !== 'undefined' &&
    typeof (window as unknown as WindowWithDirPicker).showDirectoryPicker === 'function';

  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
      Object.values(thumbnailsRef.current).forEach((url) => URL.revokeObjectURL(url));
      thumbnailsRef.current = {};
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem('film_auditor_dark', String(darkMode));
  }, [darkMode]);

  useEffect(() => {
    localStorage.setItem('film_auditor_config', JSON.stringify(config));
  }, [config]);

  const normalizedLr = useMemo(
    () => normalizePathClient(lrPathInput, config.pathAnchor),
    [lrPathInput, config.pathAnchor]
  );
  const normalizedNas = useMemo(
    () => normalizeNasPathClient(nasPathInput, config.pathAnchor),
    [nasPathInput, config.pathAnchor]
  );
  const pathsMatch = normalizedLr.length > 0 && normalizedLr === normalizedNas;

  // Live validation checks for Setup Slides
  const setupWarnings = useMemo<SetupWarning[]>(() => {
    const warnings: SetupWarning[] = [];
    const film = config.filmHostPath.trim();
    const cats = config.catalogHostPath.trim();
    const cache = config.cacheHostPath.trim();
    const anchor = config.pathAnchor.trim();
    const portNum = Number(config.port);
    const thumbNum = Number(config.thumbSize);

    // Slide 0: NAS Volume Mounts
    if (!film) {
      warnings.push({
        slide: 0,
        severity: 'error',
        message: 'Film directory path is empty.',
      });
    } else if (
      film.startsWith('/Volumes/') ||
      film.startsWith('smb://') ||
      film.startsWith('\\\\')
    ) {
      warnings.push({
        slide: 0,
        severity: 'error',
        message:
          'Film path looks like a macOS/SMB client path. Use the local OMV path (e.g. /srv/mergerfs/...).',
      });
    }

    if (!cats) {
      warnings.push({
        slide: 0,
        severity: 'error',
        message: 'Catalogs directory is empty. Point it to a folder of synced .lrcat copies.',
      });
    } else if (cats.includes('YOUR-SSD')) {
      warnings.push({
        slide: 0,
        severity: 'warn',
        message:
          'Catalogs path still contains placeholder UUID (YOUR-SSD). Replace with your OMV SSD disk UUID.',
      });
    }

    if (!cache) {
      warnings.push({
        slide: 0,
        severity: 'error',
        message: 'Cache directory path is empty.',
      });
    } else {
      if (cache.includes('YOUR-SSD')) {
        warnings.push({
          slide: 0,
          severity: 'warn',
          message:
            'Cache path still contains placeholder UUID (YOUR-SSD). Replace with your OMV disk or docker data path.',
        });
      }
      if (film && cache === film) {
        warnings.push({
          slide: 0,
          severity: 'error',
          message: 'Cache directory cannot be the same as the read-only Film directory.',
        });
      }
    }

    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      warnings.push({
        slide: 0,
        severity: 'error',
        message: 'Web UI port must be a valid port number (1–65535).',
      });
    }
    if (!Number.isInteger(thumbNum) || thumbNum < 100 || thumbNum > 2000) {
      warnings.push({
        slide: 0,
        severity: 'warn',
        message: 'Thumbnail size should be between 100 and 2000 px (400 recommended).',
      });
    }

    // Slide 1: Path Anchor & Lightroom Match
    if (!anchor) {
      warnings.push({
        slide: 1,
        severity: 'warn',
        message:
          'Shared Path Anchor is blank. Without an anchor, Mac /Volumes/... paths may not match /film/... paths.',
      });
    } else if (
      lrPathInput.trim() &&
      !anchor
        .split(',')
        .some((part) => {
          const clean = part.replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
          return clean && lrPathInput.replace(/\\/g, '/').toLowerCase().includes(clean);
        }) &&
      !/(?:^|\/)ymp[\s_-]*20\d{2}\//i.test(lrPathInput.replace(/\\/g, '/'))
    ) {
      warnings.push({
        slide: 1,
        severity: 'warn',
        message: `Path Anchor "${anchor}" was not found in the sample Lightroom path.`,
      });
    }

    if (!pathsMatch) {
      warnings.push({
        slide: 1,
        severity: 'error',
        message: 'Test paths do not match after normalization — frames would appear Unimported.',
      });
    }

    return warnings;
  }, [config, lrPathInput, pathsMatch]);

  const activeSlideWarnings = useMemo(
    () => setupWarnings.filter((w) => w.slide === setupSlide),
    [setupWarnings, setupSlide]
  );

  const generatedEnvFile = useMemo(() => {
    const safePort = /^\d+$/.test(config.port.trim()) ? config.port.trim() : '4220';
    const safeThumb = /^\d+$/.test(config.thumbSize.trim()) ? config.thumbSize.trim() : '400';
    return `FILM_HOST_PATH=${config.filmHostPath}
CATALOG_HOST_PATH=${config.catalogHostPath}
CACHE_HOST_PATH=${config.cacheHostPath}
OFFLINE_CSV_HOST_PATH=${config.offlineCsvHostPath}
HOST_PORT=${safePort}
PATH_ANCHOR=${config.pathAnchor}
FILM_FOLDER_FILTER=FILM
CSV_FOLDER_KEYWORD=FILM
THUMB_SIZE=${safeThumb}
SCAN_ON_STARTUP=${config.scanOnStartup ? 'true' : 'false'}
TZ=${config.timezone}
`;
  }, [config]);

  const generatedOmvComposeYaml = useMemo(() => {
    const safePort = /^\d+$/.test(config.port.trim()) ? config.port.trim() : '4220';
    const safeThumb = /^\d+$/.test(config.thumbSize.trim()) ? config.thumbSize.trim() : '400';
    return `services:
  film-auditor:
    build: https://github.com/yannym/filmaudit.git#main:film-auditor
    container_name: film-auditor
    ports:
      - "${safePort}:8080"
    environment:
      FILM_ROOT: "/film"
      CATALOG_DIR: "/catalogs"
      CACHE_DIR: "/cache"
      OFFLINE_CSV_DIR: "/offline-csv"
      PATH_ANCHOR: "${config.pathAnchor}"
      FILM_FOLDER_FILTER: "FILM"
      CSV_FOLDER_KEYWORD: "FILM"
      THUMB_SIZE: "${safeThumb}"
      SCAN_ON_STARTUP: "${config.scanOnStartup ? 'true' : 'false'}"
      TZ: "${config.timezone}"
    volumes:
      - "${config.filmHostPath}:/film:ro"
      - "${config.catalogHostPath}:/catalogs:ro"
      - "${config.cacheHostPath}:/cache"
      - "${config.offlineCsvHostPath}:/offline-csv:ro"
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://localhost:8080/api/health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
`;
  }, [config]);

  const sourceFiles: Record<SourceFileKey, { content: string; description: string }> = useMemo(
    () => ({
      'docker-compose.yml': {
        content: composeRaw,
        description: 'OMV Docker Compose service definition (reads .env)',
      },
      '.env': {
        content: generatedEnvFile,
        description: 'Your configured NAS paths (kept local on OMV, gitignored)',
      },
      '.env.example': {
        content: envExampleRaw,
        description: 'Template environment file committed to GitHub',
      },
      '.gitignore': {
        content: gitignoreRaw,
        description: 'Keeps .env, cache/, and catalogs/ out of git commits',
      },
      Dockerfile: {
        content: dockerfileRaw,
        description: 'Python 3.12 + exiftool + rawpy container',
      },
      'requirements.txt': {
        content: requirementsRaw,
        description: 'FastAPI, Uvicorn, Pillow, rawpy',
      },
      'app.py': {
        content: appPyRaw,
        description: 'FastAPI API + SQLite index + .lrcat + zip scanner',
      },
      'audit_cli.py': {
        content: auditCliPyRaw,
        description: 'Standalone CLI gap reporter',
      },
      'index.html': {
        content: webUiHtmlRaw,
        description: 'Alpine.js + Tailwind contact-sheet UI',
      },
      'README.md': {
        content: readmeRaw,
        description: 'GitHub push & OMV NAS clone guide',
      },
    }),
    [generatedEnvFile]
  );

  const rollStats = useMemo(() => {
    const names = Array.from(new Set(PREVIEW_FRAMES.map((f) => f.rollName)));
    return names.map((name) => {
      const items = PREVIEW_FRAMES.filter((f) => f.rollName === name);
      return {
        name,
        total: items.length,
        exported: items.filter((f) => f.lrStatus === 'exported').length,
        imported: items.filter((f) => f.lrStatus === 'imported').length,
        unimported: items.filter((f) => f.lrStatus === 'unimported').length,
        inZip: items.filter((f) => f.inZip).length,
      };
    });
  }, []);

  const toggleSqliteFilter = (mode: SqliteFilterMode, forceMulti?: boolean) => {
    const isMulti = Boolean(forceMulti ?? multiSelectFilters);
    setSqliteFilters((prev) => {
      if (mode === 'all') return ['all'];
      if (isMulti) {
        const clean = prev.filter((x) => x !== 'all');
        const next = clean.includes(mode)
          ? clean.filter((x) => x !== mode)
          : [...clean, mode];
        return next.length > 0 ? next : ['all'];
      }
      return prev.length === 1 && prev[0] === mode ? ['all'] : [mode];
    });
  };

  const toggleNasFilter = (mode: FilterMode, forceMulti?: boolean) => {
    const isMulti = Boolean(forceMulti ?? multiSelectFilters);
    setFilterModes((prev) => {
      if (mode === 'all') return ['all'];
      if (isMulti) {
        const clean = prev.filter((x) => x !== 'all');
        const next = clean.includes(mode)
          ? clean.filter((x) => x !== mode)
          : [...clean, mode];
        return next.length > 0 ? next : ['all'];
      }
      return prev.length === 1 && prev[0] === mode ? ['all'] : [mode];
    });
  };

  const aggregateStats = useMemo(() => {
    const exported = PREVIEW_FRAMES.filter((f) => f.lrStatus === 'exported').length;
    const imported = PREVIEW_FRAMES.filter((f) => f.lrStatus === 'imported').length;
    const unimported = PREVIEW_FRAMES.filter((f) => f.lrStatus === 'unimported').length;
    return {
      total: PREVIEW_FRAMES.length,
      exported,
      imported,
      unimported,
      unexported: imported + unimported,
      inZip: PREVIEW_FRAMES.filter((f) => f.inZip).length,
    };
  }, []);

  const filteredFrames = useMemo(() => {
    const activeStatuses = filterModes.filter((m) => m !== 'all');
    const lrTokens = activeStatuses.filter((m) => m !== 'zip');
    const requireZip = activeStatuses.includes('zip');
    return PREVIEW_FRAMES.filter((frame) => {
      if (nasHideChecked && nasCheckedIds.has(frame.id)) return false;
      if (nasNeedsEditOnly && !nasNeedsEditIds.has(frame.id)) return false;
      if (selectedRoll !== 'all' && frame.rollName !== selectedRoll) return false;
      if (lrTokens.length > 0) {
        const matchesLr = lrTokens.some((m) =>
          m === 'unexported' ? frame.lrStatus !== 'exported' : frame.lrStatus === m
        );
        if (!matchesLr) return false;
      }
      if (requireZip && !frame.inZip) return false;
      if (searchTerm.trim()) {
        const q = searchTerm.trim().toLowerCase();
        return (
          frame.filename.toLowerCase().includes(q) ||
          frame.rollName.toLowerCase().includes(q) ||
          frame.stockNote.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [
    nasHideChecked,
    nasNeedsEditOnly,
    nasCheckedIds,
    nasNeedsEditIds,
    filterModes,
    selectedRoll,
    searchTerm,
  ]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxIdx !== null) {
          setLightboxIdx(null);
        } else if (showChangelog) {
          setShowChangelog(false);
        } else if (showSetup) {
          completeSetup();
        }
      }
      if (lightboxIdx !== null) {
        if (e.key === 'ArrowRight') {
          setLightboxIdx((prev) =>
            prev !== null && prev < filteredFrames.length - 1 ? prev + 1 : prev
          );
        }
        if (e.key === 'ArrowLeft') {
          setLightboxIdx((prev) => (prev !== null && prev > 0 ? prev - 1 : prev));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxIdx, showChangelog, showSetup, filteredFrames.length]);

  function completeSetup() {
    localStorage.setItem('film_auditor_setup_done', 'true');
    setShowSetup(false);
  }

  function openSetup() {
    setSetupSlide(0);
    setSqliteSlide(0);
    setShowSetup(true);
  }

  function handleToggleCheckPath(normalizedPath: string) {
    const turningOn = !checkedPaths.has(normalizedPath);
    setCheckedPaths((prev) => {
      const next = new Set(prev);
      if (turningOn) next.add(normalizedPath);
      else next.delete(normalizedPath);
      return next;
    });
    if (turningOn) {
      setNeedsEditPaths((prev) => {
        if (!prev.has(normalizedPath)) return prev;
        const next = new Set(prev);
        next.delete(normalizedPath);
        return next;
      });
    }
  }

  function handleSetCheckPaths(normalizedPaths: string[], checked: boolean) {
    setCheckedPaths((prev) => {
      const next = new Set(prev);
      for (const p of normalizedPaths) {
        if (checked) next.add(p);
        else next.delete(p);
      }
      return next;
    });
    if (checked) {
      setNeedsEditPaths((prev) => {
        const next = new Set(prev);
        for (const p of normalizedPaths) next.delete(p);
        return next;
      });
    }
  }

  function handleToggleNeedsEditPath(normalizedPath: string) {
    const turningOn = !needsEditPaths.has(normalizedPath);
    setNeedsEditPaths((prev) => {
      const next = new Set(prev);
      if (turningOn) next.add(normalizedPath);
      else next.delete(normalizedPath);
      return next;
    });
    if (turningOn) {
      setCheckedPaths((prev) => {
        if (!prev.has(normalizedPath)) return prev;
        const next = new Set(prev);
        next.delete(normalizedPath);
        return next;
      });
    }
  }

  function handleSetNeedsEditPaths(normalizedPaths: string[], needsEdit: boolean) {
    setNeedsEditPaths((prev) => {
      const next = new Set(prev);
      for (const p of normalizedPaths) {
        if (needsEdit) next.add(p);
        else next.delete(p);
      }
      return next;
    });
    if (needsEdit) {
      setCheckedPaths((prev) => {
        const next = new Set(prev);
        for (const p of normalizedPaths) next.delete(p);
        return next;
      });
    }
  }

  function handleClearCheckedPaths() {
    setCheckedPaths(new Set());
  }

  function toggleNasCheckedId(id: string) {
    const turningOn = !nasCheckedIds.has(id);
    setNasCheckedIds((prev) => {
      const next = new Set(prev);
      if (turningOn) next.add(id);
      else next.delete(id);
      return next;
    });
    if (turningOn) {
      setNasNeedsEditIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  function setNasCheckedMany(ids: string[], checked: boolean) {
    setNasCheckedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
    if (checked) {
      setNasNeedsEditIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  }

  function toggleNasNeedsEditId(id: string) {
    const turningOn = !nasNeedsEditIds.has(id);
    setNasNeedsEditIds((prev) => {
      const next = new Set(prev);
      if (turningOn) next.add(id);
      else next.delete(id);
      return next;
    });
    if (turningOn) {
      setNasCheckedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  function replaceThumbnails(next: Record<string, string>) {
    Object.values(thumbnailsRef.current).forEach((url) => URL.revokeObjectURL(url));
    thumbnailsRef.current = next;
    setThumbnails(next);
  }

  function mergeThumbnails(additions: Record<string, string>) {
    const merged: Record<string, string> = { ...thumbnailsRef.current };
    for (const [id, url] of Object.entries(additions)) {
      if (merged[id]) {
        URL.revokeObjectURL(merged[id]);
      }
      merged[id] = url;
    }
    thumbnailsRef.current = merged;
    setThumbnails(merged);
  }

  function ensureWorker(): Worker {
    if (!workerRef.current) {
      const worker = new Worker(new URL('./sqlite/sqliteWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent) => {
        const msg = event.data;
        if (msg.type === 'PROGRESS') {
          setProgressText(msg.message);
        } else if (msg.type === 'SCHEMA_RESULT') {
          setInspectingSchema(false);
          setOfflineSchema(msg.schema);
          setSchemaOverride({});
          setProgressText('');
        } else if (msg.type === 'AUDIT_RESULT') {
          const nextResult = msg.result as SqliteAuditResult;
          setRunningAudit(false);
          setProgressText('');
          setWorkerError(null);
          setPreviewNotice(null);
          setSqliteResult(nextResult);
          localStorage.setItem('film_auditor_setup_done', 'true');
          setShowSetup(false);
          replaceThumbnails({});
          if (lrdataHandleRef.current) {
            setLoadingPreviews(true);
            setProgressText('Reading linked .lrdata previews on demand...');
            worker.postMessage({
              type: 'LOAD_LRDATA_HANDLE',
              dirHandle: lrdataHandleRef.current,
              auditFiles: nextResult.files,
            });
          }
        } else if (msg.type === 'PREVIEWS_RESULT') {
          setLoadingPreviews(false);
          setProgressText('');
          const extracted = msg.previews as Array<{ fileId: string; jpegBytes: Uint8Array }>;
          if (extracted.length === 0) {
            setPreviewNotice(
              'No matching thumbnails found for those files. Select JPG/TIFF/DNG scans whose filenames match the audited list, or link the catalog Previews.lrdata folder.'
            );
            return;
          }
          setPreviewNotice(null);
          const nextThumbs: Record<string, string> = {};
          for (const item of extracted) {
            const copy = new Uint8Array(item.jpegBytes);
            const blob = new Blob([copy], { type: 'image/jpeg' });
            nextThumbs[item.fileId] = URL.createObjectURL(blob);
          }
          mergeThumbnails(nextThumbs);
        } else if (msg.type === 'ERROR') {
          setInspectingSchema(false);
          setRunningAudit(false);
          setLoadingPreviews(false);
          setProgressText('');
          setWorkerError(msg.error);
        }
      };
      workerRef.current = worker;
    }
    return workerRef.current;
  }

  function inspectOfflineFiles(files: File[]) {
    setOfflineSchema(null);
    setSchemaOverride({});
    setWorkerError(null);
    if (files.length === 0) return;
    setInspectingSchema(true);
    const worker = ensureWorker();
    worker.postMessage({ type: 'INSPECT_OFFLINE_DB', files });
  }

  function handleSelectOfflineFiles(files: File[]) {
    setOfflineFiles(files);
    inspectOfflineFiles(files);
  }

  function mergeLrcatFiles(prev: File[], newFiles: File[]): File[] {
    const existingNames = new Set(prev.map((f) => `${f.name}-${f.size}`));
    const uniqueNew = newFiles.filter((f) => !existingNames.has(`${f.name}-${f.size}`));
    return [...prev, ...uniqueNew];
  }

  function handleAddOfflineCsvFiles(newFiles: File[]) {
    const csvOnly = newFiles.filter((f) => /\.(csv|tsv|txt)$/i.test(f.name));
    if (csvOnly.length === 0) return;
    const merged = mergeLrcatFiles(offlineFiles, csvOnly);
    setOfflineFiles(merged);
    if (!offlineSchema) {
      inspectOfflineFiles(merged);
    }
  }

  function handleRemoveOfflineFile(index: number) {
    const next = offlineFiles.filter((_, i) => i !== index);
    setOfflineFiles(next);
    if (next.length === 0) {
      setOfflineSchema(null);
      setSchemaOverride({});
    }
  }

  function handleAddLrcatFiles(newFiles: File[]) {
    setWorkerError(null);
    setLrcatFiles((prev) => mergeLrcatFiles(prev, newFiles));
  }

  function handleRemoveLrcatFile(index: number) {
    setLrcatFiles((prev) => prev.filter((_, i) => i !== index));
  }

  function handleLoadScanFiles(files: File[]) {
    if (files.length === 0 || !sqliteResult) return;
    setPreviewNotice(null);
    setLoadingPreviews(true);
    setProgressText(`Extracting previews from ${files.length} selected file(s)...`);
    const worker = ensureWorker();
    worker.postMessage({
      type: 'LOAD_LOCAL_SCAN_PREVIEWS',
      files,
      auditFiles: sqliteResult.files,
    });
  }

  async function handleLinkLrdataOnDemand() {
    if (!sqliteResult) return;
    const picker = (window as unknown as WindowWithDirPicker).showDirectoryPicker;
    if (typeof picker !== 'function') {
      setPreviewNotice(
        'Direct .lrdata folder linking is unavailable in this browser. Use "Preview Scans" to select individual roll files instead.'
      );
      return;
    }
    try {
      const dirHandle = await picker({ mode: 'read' });
      lrdataHandleRef.current = dirHandle;
      setPreviewNotice(null);
      setLoadingPreviews(true);
      setProgressText('Reading .lrdata preview index on demand (no bulk upload)...');
      const worker = ensureWorker();
      worker.postMessage({
        type: 'LOAD_LRDATA_HANDLE',
        dirHandle,
        auditFiles: sqliteResult.files,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (err instanceof DOMException && err.name === 'SecurityError') {
        setPreviewNotice(
          'Browser blocked folder picker inside this embedded frame. Use "Preview Scans" to select roll files directly, or open the app in a standalone tab to link .lrdata on demand.'
        );
        return;
      }
      setPreviewNotice(
        err instanceof Error
          ? err.message
          : 'Could not open .lrdata folder. Use "Preview Scans" to select roll files instead.'
      );
    }
  }

  function runAuditWithCatalogs(catalogList: File[]) {
    if (offlineFiles.length === 0 || catalogList.length === 0) return;
    setWorkerError(null);
    setRunningAudit(true);
    setProgressText('Reading local files...');
    const worker = ensureWorker();
    worker.postMessage({
      type: 'RUN_AUDIT',
      offlineFiles,
      lrcatFiles: catalogList,
      options: {
        ...sqliteOptions,
        schemaOverride,
      },
    });
  }

  function handleRunSqliteAudit() {
    runAuditWithCatalogs(lrcatFiles);
  }

  function handleAddCatalogsAndRescan(newFiles: File[]) {
    const merged = mergeLrcatFiles(lrcatFiles, newFiles);
    setLrcatFiles(merged);
    if (offlineFiles.length > 0 && merged.length > 0) {
      runAuditWithCatalogs(merged);
    }
  }

  async function handleCopy(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
    } catch {
      // Clipboard unavailable
    }
  }

  function handleDownloadSingle(filename: SourceFileKey) {
    const blob = new Blob([sourceFiles[filename].content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleDownloadBundle() {
    setIsDownloadingZip(true);
    try {
      const zip = new JSZip();
      const folder = zip.folder('film-auditor');
      if (!folder) return;
      (Object.keys(sourceFiles) as SourceFileKey[]).forEach((fname) => {
        folder.file(fname, sourceFiles[fname].content);
      });
      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'film-auditor-docker.zip';
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setIsDownloadingZip(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#F6F6F4] dark:bg-[#0D0D0C] text-[#181816] dark:text-[#ECECE8] transition-colors duration-150">
      {/* Compact 3-Zone Top Bar */}
      <header className="sticky top-0 z-30 bg-[#F6F6F4]/95 dark:bg-[#0D0D0C]/95 backdrop-blur border-b border-[#E5E5E2] dark:border-[#242422]">
        <div className="max-w-[1440px] mx-auto px-5 h-12 flex items-center justify-between gap-6">
          <div className="flex items-center gap-3 shrink-0">
            <a
              href="#top"
              className="font-display font-semibold text-sm tracking-tight text-[#181816] dark:text-[#ECECE8] whitespace-nowrap shrink-0"
            >
              Film Auditor
            </a>
            {appMode === 'sqlite' && (
              <span className="text-[11px] font-mono text-[#6B6A66] dark:text-[#969590] whitespace-nowrap shrink-0">
                · SQLite Mode
              </span>
            )}
          </div>

          <nav className="hidden md:flex items-center gap-2 text-xs text-[#6B6A66] dark:text-[#969590]">
            {(appMode === 'sqlite'
              ? ([
                  { id: 'all', label: 'All' },
                  { id: 'unexported', label: 'Unexported' },
                  { id: 'unimported', label: 'Unimported' },
                  { id: 'imported', label: 'Imported' },
                  { id: 'exported', label: 'Exported' },
                ] as { id: SqliteFilterMode; label: string }[])
              : ([
                  { id: 'all', label: 'All' },
                  { id: 'unexported', label: 'Unexported' },
                  { id: 'unimported', label: 'Unimported' },
                  { id: 'imported', label: 'Imported' },
                  { id: 'exported', label: 'Exported' },
                  { id: 'zip', label: 'Inside Zip' },
                ] as { id: FilterMode; label: string }[])
            ).map((tab) => {
              const currentList = appMode === 'sqlite' ? sqliteFilters : filterModes;
              const isActive =
                tab.id === 'all'
                  ? currentList.length === 0 || currentList.includes('all')
                  : currentList.includes(tab.id as never);
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={(e) => {
                    const forceMulti = multiSelectFilters || e.shiftKey || e.metaKey || e.ctrlKey;
                    if (appMode === 'sqlite') {
                      toggleSqliteFilter(tab.id as SqliteFilterMode, forceMulti);
                    } else {
                      toggleNasFilter(tab.id as FilterMode, forceMulti);
                    }
                  }}
                  className={`px-2.5 py-1 rounded whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] font-medium'
                      : 'hover:text-[#181816] dark:hover:text-white hover:bg-black/5 dark:hover:bg-white/5'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
            <label className="ml-1 inline-flex items-center gap-1.5 text-[11px] font-medium text-[#6B6A66] dark:text-[#969590] cursor-pointer pl-2 border-l border-[#E5E5E2] dark:border-[#2C2C29]">
              <input
                type="checkbox"
                checked={multiSelectFilters}
                onChange={(e) => setMultiSelectFilters(e.target.checked)}
                className="accent-[#D95D24] rounded cursor-pointer"
              />
              <span className="whitespace-nowrap">Multi-Filter</span>
            </label>
            {((appMode === 'sqlite' ? sqliteFilters : filterModes).some((x) => x !== 'all')) && (
              <button
                type="button"
                onClick={() => {
                  if (appMode === 'sqlite') {
                    setSqliteFilters(['all']);
                  } else {
                    setFilterModes(['all']);
                  }
                }}
                className="text-[11px] text-[#B91C1C] dark:text-[#F87171] hover:underline cursor-pointer ml-1"
              >
                Reset
              </button>
            )}
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={openSetup}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] whitespace-nowrap shrink-0 cursor-pointer"
            >
              {appMode === 'nas' && setupWarnings.length > 0 && (
                <AlertTriangle
                  className="w-3 h-3 text-[#B45309] dark:text-[#FBBF24]"
                  aria-hidden="true"
                />
              )}
              <span>Redo Setup</span>
            </button>

            {appMode === 'nas' && (
              <button
                type="button"
                onClick={handleDownloadBundle}
                disabled={isDownloadingZip}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3 h-3" aria-hidden="true" />
                <span>{isDownloadingZip ? 'Zipping...' : 'Bundle'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setDarkMode((prev) => !prev)}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              title={darkMode ? 'Light mode' : 'Dark mode'}
              className="p-1.5 border border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] cursor-pointer"
            >
              {darkMode ? (
                <Sun className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Moon className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setShowChangelog(true)}
              aria-label="Open changelog"
              title="Changelog"
              className="p-1.5 border border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] cursor-pointer"
            >
              <Info className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Workspace: SQLite Mode OR NAS Film Preview Mode */}
      {appMode === 'sqlite' ? (
        <SqliteAuditWorkspace
          result={sqliteResult}
          filterModes={sqliteFilters}
          onToggleFilterMode={toggleSqliteFilter}
          onResetStatusFilters={() => setSqliteFilters(['all'])}
          onOpenSetup={openSetup}
          canRescanNow={Boolean(offlineFiles.length > 0 && lrcatFiles.length > 0)}
          runningAudit={runningAudit}
          progressText={progressText}
          onAddCatalogsAndRescan={handleAddCatalogsAndRescan}
          onRescanNow={handleRunSqliteAudit}
          onLoadScanFiles={handleLoadScanFiles}
          onLinkLrdataOnDemand={handleLinkLrdataOnDemand}
          supportsDirPicker={supportsDirPicker}
          thumbnails={thumbnails}
          loadingPreviews={loadingPreviews}
          previewNotice={previewNotice}
          onClearPreviewNotice={() => setPreviewNotice(null)}
          checkedPaths={checkedPaths}
          onToggleCheckPath={handleToggleCheckPath}
          onSetCheckPaths={handleSetCheckPaths}
          onClearCheckedPaths={handleClearCheckedPaths}
          needsEditPaths={needsEditPaths}
          onToggleNeedsEditPath={handleToggleNeedsEditPath}
          onSetNeedsEditPaths={handleSetNeedsEditPaths}
        />
      ) : (
      <main id="top" className="max-w-[1440px] mx-auto px-5 py-4">
        {/* Quiet Sub-Toolbar: Mobile filters + tiny inline counts + compact search */}
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#E5E5E2] dark:border-[#242422]">
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums text-[#6B6A66] dark:text-[#969590]">
            <span>{rollStats.length} rolls</span>
            <span aria-hidden="true">·</span>
            <span>{aggregateStats.total} frames</span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={(e) => toggleNasFilter('unexported', multiSelectFilters || e.shiftKey || e.metaKey || e.ctrlKey)}
              className={`cursor-pointer ${
                filterModes.includes('unexported')
                  ? 'text-[#D95D24] font-semibold underline'
                  : 'text-[#D95D24] hover:underline'
              }`}
            >
              {aggregateStats.unexported} unexported
            </button>
            <span aria-hidden="true">·</span>
            <span className="text-[#15803D] dark:text-[#4ADE80]">
              {aggregateStats.exported} exported
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-[#B45309] dark:text-[#FBBF24]">
              {aggregateStats.imported} imported
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-[#B91C1C] dark:text-[#F87171]">
              {aggregateStats.unimported} unimported
            </span>
            {nasNeedsEditIds.size > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#D95D24]">{nasNeedsEditIds.size} needs edit</span>
              </>
            )}
            {nasCheckedIds.size > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#15803D] dark:text-[#4ADE80]">
                  {nasCheckedIds.size} checked
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <div className="flex md:hidden items-center gap-1 overflow-x-auto text-[11px]">
              {(['all', 'unexported', 'unimported', 'imported', 'exported', 'zip'] as FilterMode[]).map((id) => {
                const isActive =
                  id === 'all'
                    ? filterModes.length === 0 || filterModes.includes('all')
                    : filterModes.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => toggleNasFilter(id)}
                    className={`px-2 py-1 rounded whitespace-nowrap shrink-0 cursor-pointer ${
                      isActive
                        ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C]'
                        : 'text-[#6B6A66] dark:text-[#969590]'
                    }`}
                  >
                    {id === 'zip' ? 'Zip' : id.charAt(0).toUpperCase() + id.slice(1)}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => toggleNasFilter('unexported')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filterModes.includes('unexported')
                  ? 'bg-[#D95D24] text-white border-[#D95D24]'
                  : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#D95D24]'
              }`}
            >
              <span>Unexported ({aggregateStats.unexported})</span>
            </button>

            <button
              type="button"
              onClick={() => setNasNeedsEditOnly((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                nasNeedsEditOnly
                  ? 'bg-[#D95D24] text-white border-[#D95D24]'
                  : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#D95D24]'
              }`}
            >
              <Pencil className="w-3 h-3" aria-hidden="true" />
              <span>
                Needs Photo Edit{nasNeedsEditIds.size > 0 ? ` (${nasNeedsEditIds.size})` : ''}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setNasHideChecked((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                nasHideChecked
                  ? 'bg-[#15803D] text-white border-[#15803D]'
                  : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#181816] dark:hover:border-[#6B6A66]'
              }`}
            >
              <EyeOff className="w-3 h-3" aria-hidden="true" />
              <span>Hide Checked{nasCheckedIds.size > 0 ? ` (${nasCheckedIds.size})` : ''}</span>
            </button>

            <div className="relative flex-1 sm:w-56">
              <Search
                className="w-3.5 h-3.5 text-[#6B6A66] dark:text-[#8E8D89] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Filter rolls or files..."
                className="w-full pl-8 pr-2.5 py-1 text-xs bg-white dark:bg-[#161614] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
              />
            </div>
          </div>
        </div>

        {/* Contact Sheet Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-4">
          <aside className="lg:col-span-3 xl:col-span-2 lg:border-r border-[#E5E5E2] dark:border-[#242422] lg:pr-4">
            <div className="text-[11px] font-medium text-[#6B6A66] dark:text-[#969590] mb-2">
              Rolls
            </div>
            <div className="divide-y divide-[#E5E5E2] dark:divide-[#242422]">
              <button
                type="button"
                onClick={() => setSelectedRoll('all')}
                className={`w-full text-left px-2.5 py-2 transition-colors flex items-center justify-between rounded-sm cursor-pointer ${
                  selectedRoll === 'all'
                    ? 'bg-white dark:bg-[#1A1A18] text-[#D95D24]'
                    : 'hover:bg-white/60 dark:hover:bg-[#161614]'
                }`}
              >
                <span className="text-xs font-medium">All Rolls</span>
                <span className="font-mono text-[11px] text-[#6B6A66] dark:text-[#969590]">
                  {PREVIEW_FRAMES.length}
                </span>
              </button>

              {rollStats.map((roll) => (
                <button
                  key={roll.name}
                  type="button"
                  onClick={() => setSelectedRoll(roll.name)}
                  className={`w-full text-left px-2.5 py-2 transition-colors block rounded-sm cursor-pointer ${
                    selectedRoll === roll.name
                      ? 'bg-white dark:bg-[#1A1A18] text-[#D95D24]'
                      : 'hover:bg-white/60 dark:hover:bg-[#161614]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium truncate">{roll.name}</span>
                    <span className="font-mono text-[11px] text-[#6B6A66] dark:text-[#969590] shrink-0">
                      {roll.total}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[10px] text-[#6B6A66] dark:text-[#8E8D89] mt-0.5 font-mono">
                    <span className="text-[#15803D] dark:text-[#4ADE80]">{roll.exported}e</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#B45309] dark:text-[#FBBF24]">{roll.imported}i</span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={
                        roll.unimported > 0 ? 'text-[#B91C1C] dark:text-[#F87171]' : ''
                      }
                    >
                      {roll.unimported}u
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </aside>

          <section className="lg:col-span-9 xl:col-span-10">
            <div className="flex flex-wrap items-center justify-between gap-4 mb-3">
              <h1 className="font-display text-sm font-semibold text-[#181816] dark:text-[#ECECE8]">
                {selectedRoll === 'all' ? 'All Rolls' : selectedRoll}
              </h1>
              <div className="flex items-center gap-3">
                {selectedRoll !== 'all' && filteredFrames.length > 0 && (() => {
                  const rollFrameIds = PREVIEW_FRAMES.filter((f) => f.rollName === selectedRoll).map(
                    (f) => f.id
                  );
                  const allRollChecked = rollFrameIds.every((id) => nasCheckedIds.has(id));
                  return (
                    <button
                      type="button"
                      onClick={() => setNasCheckedMany(rollFrameIds, !allRollChecked)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        allRollChecked
                          ? 'bg-[#15803D] text-white border-[#15803D]'
                          : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] hover:border-[#15803D]'
                      }`}
                    >
                      <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{allRollChecked ? 'Roll Checked' : 'Mark Roll Checked'}</span>
                    </button>
                  );
                })()}
                <span className="text-[11px] text-[#6B6A66] dark:text-[#969590] font-mono tabular-nums">
                  {filteredFrames.length} frames
                </span>
              </div>
            </div>

            {filteredFrames.length === 0 ? (
              <div className="bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#242422] rounded py-16 px-6 text-center">
                <p className="text-xs text-[#6B6A66] dark:text-[#969590]">
                  No frames match the current filter.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setFilterModes(['all']);
                    setSelectedRoll('all');
                    setNasHideChecked(false);
                    setNasNeedsEditOnly(false);
                    setSearchTerm('');
                  }}
                  className="mt-3 px-3 py-1.5 text-[11px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded cursor-pointer"
                >
                  Reset Filters
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3.5">
                {filteredFrames.map((frame, idx) => {
                  const isChecked = nasCheckedIds.has(frame.id);
                  const isNeedsEdit = nasNeedsEditIds.has(frame.id);
                  return (
                    <div
                      key={frame.id}
                      className={`group bg-white dark:bg-[#161614] border rounded overflow-hidden flex flex-col justify-between transition-colors ${
                        isNeedsEdit
                          ? 'border-[#D95D24]/60'
                          : isChecked
                          ? 'border-[#15803D]/50 dark:border-[#4ADE80]/40'
                          : 'border-[#E5E5E2] dark:border-[#242422] hover:border-[#181816] dark:hover:border-[#6B6A66]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setLightboxIdx(idx)}
                        className="text-left w-full flex-1 cursor-pointer"
                      >
                        <div className="aspect-[3/2] bg-[#1A1A18] overflow-hidden relative">
                          {!failedImages[frame.id] ? (
                            <img
                              src={frame.imageUrl}
                              alt={`${frame.filename} (${frame.stockNote})`}
                              referrerPolicy="no-referrer"
                              onError={() =>
                                setFailedImages((prev) => ({ ...prev, [frame.id]: true }))
                              }
                              className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                            />
                          ) : (
                            <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 bg-[#1A1A18] text-[#969590]">
                              <Film className="w-5 h-5 text-[#D95D24]" aria-hidden="true" />
                              <span className="font-mono text-[10px]">{frame.ext}</span>
                            </div>
                          )}
                        </div>

                        <div className="px-2.5 pt-2 pb-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] text-[#181816] dark:text-[#ECECE8] truncate">
                              {frame.filename}
                            </span>
                            <span className="font-mono text-[10px] tabular-nums text-[#6B6A66] dark:text-[#8E8D89] shrink-0">
                              {frame.sizeMb}
                            </span>
                          </div>
                        </div>
                      </button>

                      <div className="px-2.5 pb-2 pt-1 flex items-center justify-between gap-2 text-[10px]">
                        <div className="flex flex-wrap items-center gap-1 min-w-0">
                          <span className={statusTextClass(frame.lrStatus)}>
                            {statusLabel(frame.lrStatus)}
                          </span>
                          {isNeedsEdit && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-[#D95D24] font-medium">Needs Photo Edit</span>
                            </>
                          )}
                          {isChecked && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-[#15803D] dark:text-[#4ADE80] font-medium">
                                Checked
                              </span>
                            </>
                          )}
                          {frame.inZip && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-[#6B6A66] dark:text-[#969590]">Zip</span>
                            </>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => toggleNasNeedsEditId(frame.id)}
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              isNeedsEdit
                                ? 'bg-[#D95D24] text-white border-[#D95D24]'
                                : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#D95D24] hover:text-[#D95D24]'
                            }`}
                          >
                            <Pencil className="w-2.5 h-2.5" aria-hidden="true" />
                            <span>{isNeedsEdit ? 'Needs Edit' : 'Edit'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => toggleNasCheckedId(frame.id)}
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              isChecked
                                ? 'bg-[#15803D] text-white border-[#15803D]'
                                : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#15803D] hover:text-[#15803D] dark:hover:text-[#4ADE80]'
                            }`}
                          >
                            <Check className="w-2.5 h-2.5" aria-hidden="true" />
                            <span>{isChecked ? 'Checked' : 'Check'}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </main>
      )}

      {/* First-Open / Redo Setup Slides Modal */}
      {showSetup && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) completeSetup();
          }}
        >
          <div className="max-w-3xl w-full bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#2C2C29] rounded-lg overflow-hidden shadow-xl max-h-[90vh] flex flex-col">
            {/* Modal Header with Mode Switcher */}
            <div className="px-5 py-3 border-b border-[#E5E5E2] dark:border-[#242422] flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3">
                <span className="font-display text-xs font-semibold">
                  {appMode === 'sqlite'
                    ? `SQLite Mode · Step ${sqliteSlide + 1} of 2`
                    : `OMV Docker Setup · Step ${setupSlide + 1} of 4`}
                </span>
                <div className="hidden sm:flex items-center gap-1">
                  {appMode === 'sqlite'
                    ? ['Databases', 'Filters & Run'].map((label, i) => (
                        <button
                          key={label}
                          type="button"
                          onClick={() => setSqliteSlide(i)}
                          className={`px-2 py-0.5 text-[11px] rounded transition-colors cursor-pointer ${
                            sqliteSlide === i
                              ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] font-medium'
                              : 'text-[#6B6A66] dark:text-[#969590] hover:text-[#181816] dark:hover:text-white'
                          }`}
                        >
                          {label}
                        </button>
                      ))
                    : ['Volumes', 'Lightroom Check', 'Deploy', 'Source Files'].map((label, i) => (
                        <button
                          key={label}
                          type="button"
                          onClick={() => setSetupSlide(i)}
                          className={`px-2 py-0.5 text-[11px] rounded transition-colors cursor-pointer ${
                            setupSlide === i
                              ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] font-medium'
                              : 'text-[#6B6A66] dark:text-[#969590] hover:text-[#181816] dark:hover:text-white'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                </div>
              </div>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    const nextMode = appMode === 'nas' ? 'sqlite' : 'nas';
                    setAppMode(nextMode);
                    setSqliteSlide(0);
                    setSetupSlide(0);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] rounded hover:border-[#D95D24] cursor-pointer"
                >
                  <Database className="w-3 h-3 text-[#D95D24]" aria-hidden="true" />
                  <span>{appMode === 'nas' ? 'Use SQLite Mode' : 'Switch to NAS Mode'}</span>
                </button>

                <button
                  type="button"
                  onClick={completeSetup}
                  className="inline-flex items-center gap-1 text-[11px] text-[#6B6A66] dark:text-[#969590] hover:text-[#181816] dark:hover:text-white cursor-pointer"
                >
                  <span>Close</span>
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Slide Body */}
            <div className="p-5 overflow-y-auto space-y-4 text-xs flex-1">
              {appMode === 'sqlite' ? (
                <SqliteSetupSlides
                  slide={sqliteSlide}
                  setSlide={setSqliteSlide}
                  offlineFiles={offlineFiles}
                  onSelectOfflineFiles={handleSelectOfflineFiles}
                  onAddOfflineCsvFiles={handleAddOfflineCsvFiles}
                  onRemoveOfflineFile={handleRemoveOfflineFile}
                  lrcatFiles={lrcatFiles}
                  onAddLrcatFiles={handleAddLrcatFiles}
                  onRemoveLrcatFile={handleRemoveLrcatFile}
                  inspectingSchema={inspectingSchema}
                  offlineSchema={offlineSchema}
                  schemaOverride={schemaOverride}
                  setSchemaOverride={setSchemaOverride}
                  options={sqliteOptions}
                  setOptions={setSqliteOptions}
                  runningAudit={runningAudit}
                  hasPriorResult={Boolean(sqliteResult)}
                  progressText={progressText}
                  workerError={workerError}
                  onRunAudit={handleRunSqliteAudit}
                />
              ) : (
                <>
              {/* First-Setup-Page Pop-Up Banner to Use SQLite Mode */}
              {setupSlide === 0 && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded border border-[#D95D24]/35 bg-[#D95D24]/5">
                  <div className="space-y-0.5">
                    <div className="text-[11px] font-semibold text-[#181816] dark:text-[#ECECE8]">
                      Auditing without scanning the NAS filesystem?
                    </div>
                    <p className="text-[11px] text-[#575653] dark:text-[#969590]">
                      Analyze Offline Files <code className="font-mono">.csv</code> exports or{' '}
                      <code className="font-mono">.sqlite</code> databases against multiple{' '}
                      <code className="font-mono">.lrcat</code> catalogs 100% locally in your browser.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setAppMode('sqlite');
                      setSqliteSlide(0);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-[#D95D24] text-white rounded hover:opacity-90 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Database className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Use SQLite Mode</span>
                  </button>
                </div>
              )}

              {/* Diagnostic Status Banner for Current Slide */}
              {activeSlideWarnings.length > 0 ? (
                <div className="space-y-1.5">
                  {activeSlideWarnings.map((w, i) => (
                    <div
                      key={i}
                      className={`flex items-start gap-2 p-2.5 rounded border text-[11px] ${
                        w.severity === 'error'
                          ? 'border-[#DC2626]/40 bg-[#FEE2E2]/60 dark:bg-[#450A0A]/40 text-[#991B1B] dark:text-[#FCA5A5]'
                          : 'border-[#F59E0B]/40 bg-[#FEF3C7]/60 dark:bg-[#451A03]/40 text-[#92400E] dark:text-[#FCD34D]'
                      }`}
                    >
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{w.message}</span>
                    </div>
                  ))}
                </div>
              ) : (
                setupSlide < 2 && (
                  <div className="flex items-center gap-2 p-2.5 rounded border border-[#16A34A]/30 bg-[#DCFCE7]/50 dark:bg-[#052E16]/40 text-[#166534] dark:text-[#86EFAC] text-[11px]">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>All checks passed for this step.</span>
                  </div>
                )
              )}

              {/* Slide 0: Volumes & Ports */}
              {setupSlide === 0 && (
                <div className="space-y-3">
                  <p className="text-[#575653] dark:text-[#969590]">
                    Point the container to your local OMV <code className="font-mono">mergerfs</code>{' '}
                    pool (mounted <code className="font-mono">:ro</code>) and fast SSD paths for
                    catalog copies and cached 400px thumbnails.
                  </p>

                  <div>
                    <label className="block text-[11px] font-medium mb-1">
                      MergerFS Film Archive Path (Read-Only :ro)
                    </label>
                    <input
                      type="text"
                      value={config.filmHostPath}
                      onChange={(e) => setConfig({ ...config, filmHostPath: e.target.value })}
                      className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium mb-1">
                      Lightroom .lrcat Copies Directory (Read-Only :ro)
                    </label>
                    <input
                      type="text"
                      value={config.catalogHostPath}
                      onChange={(e) => setConfig({ ...config, catalogHostPath: e.target.value })}
                      className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium mb-1">
                      SSD Thumbnail &amp; SQLite Cache Directory
                    </label>
                    <input
                      type="text"
                      value={config.cacheHostPath}
                      onChange={(e) => setConfig({ ...config, cacheHostPath: e.target.value })}
                      className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium mb-1">
                      Optional Offline Files .csv Directory (Read-Only :ro, speeds up scan discovery)
                    </label>
                    <input
                      type="text"
                      value={config.offlineCsvHostPath}
                      onChange={(e) =>
                        setConfig({ ...config, offlineCsvHostPath: e.target.value })
                      }
                      className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Web UI Port</label>
                      <input
                        type="text"
                        value={config.port}
                        onChange={(e) => setConfig({ ...config, port: e.target.value })}
                        className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium mb-1">
                        Thumbnail Max Edge (px)
                      </label>
                      <input
                        type="text"
                        value={config.thumbSize}
                        onChange={(e) => setConfig({ ...config, thumbSize: e.target.value })}
                        className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Slide 1: Lightroom Catalog Sync & Path Anchor Check */}
              {setupSlide === 1 && (
                <div className="space-y-3">
                  <p className="text-[#575653] dark:text-[#969590]">
                    Never query a live <code className="font-mono">.lrcat</code> while Lightroom is
                    open. Sync copies to <code className="font-mono">/catalogs</code> and verify
                    your shared path anchor below.
                  </p>

                  <div>
                    <label className="block text-[11px] font-medium mb-1">
                      Shared Path Anchor (stripped from Mac &amp; NAS paths before matching)
                    </label>
                    <input
                      type="text"
                      value={config.pathAnchor}
                      onChange={(e) => setConfig({ ...config, pathAnchor: e.target.value })}
                      className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                    />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                    <div>
                      <label className="block text-[11px] font-medium mb-1">
                        Sample Lightroom .lrcat Path
                      </label>
                      <input
                        type="text"
                        value={lrPathInput}
                        onChange={(e) => setLrPathInput(e.target.value)}
                        className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                      />
                      <div className="mt-1 text-[10px] font-mono text-[#6B6A66] dark:text-[#969590] truncate">
                        Key: {normalizedLr}
                      </div>
                    </div>

                    <div>
                      <label className="block text-[11px] font-medium mb-1">
                        Sample NAS / Zip Path
                      </label>
                      <input
                        type="text"
                        value={nasPathInput}
                        onChange={(e) => setNasPathInput(e.target.value)}
                        className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
                      />
                      <div className="mt-1 text-[10px] font-mono text-[#6B6A66] dark:text-[#969590] truncate">
                        Key: {normalizedNas}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setLrPathInput(
                          '/Volumes/YMP/BACKUPS/YMP 2024/FILM/2024-03_Kyoto_Portra400/R01_004_Pontocho.dng'
                        );
                        setNasPathInput(
                          '/film/YMP 2024/FILM/2024-03_Kyoto_Portra400/R01_004_Pontocho.dng'
                        );
                      }}
                      className="px-2 py-1 text-[11px] border border-[#D8D8D4] dark:border-[#2C2C29] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] cursor-pointer"
                    >
                      Test YMP 2024
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLrPathInput(
                          '/Volumes/Extreme 1/YMP 2022/FILM/2022-09_Coast_HP5/R01_019_Kissa_Dusk.dng'
                        );
                        setNasPathInput(
                          '/film/YMP 2022/FILM/2022-09_Coast_HP5/Coast_Scans.zip!R01_019_Kissa_Dusk.dng'
                        );
                      }}
                      className="px-2 py-1 text-[11px] border border-[#D8D8D4] dark:border-[#2C2C29] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] cursor-pointer"
                    >
                      Test YMP 2022 Zip
                    </button>
                  </div>
                </div>
              )}

              {/* Slide 2: GitHub + OMV NAS Docker Compose Deployment */}
              {setupSlide === 2 && (
                <div className="space-y-3">
                  <p className="text-[#575653] dark:text-[#969590]">
                    Paste this Compose YAML directly into{' '}
                    <strong className="font-medium text-[#181816] dark:text-white">
                      OMV → Services → Compose → Files
                    </strong>
                    . It builds straight from{' '}
                    <code className="font-mono">github.com/yannym/filmaudit</code>, runs over local{' '}
                    <code className="font-mono">mergerfs</code> with live thumbnails, and uses
                    Offline Files <code className="font-mono">.csv</code> exports (mounted at{' '}
                    <code className="font-mono">/offline-csv</code> or uploaded in Setup) to jump
                    straight to film roll folders.
                  </p>

                  <div className="bg-[#141413] text-[#F4F4F1] rounded border border-[#2C2C2A] overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 border-b border-[#2C2C2A]">
                      <span className="font-mono text-[11px] text-[#A3A29E]">
                        compose.yml (OMV Compose — pulls directly from GitHub)
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopy('omv_compose', generatedOmvComposeYaml)}
                        className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 bg-[#D95D24] text-white rounded hover:opacity-90 cursor-pointer"
                      >
                        {copiedKey === 'omv_compose' ? (
                          <>
                            <Check className="w-3 h-3" aria-hidden="true" />
                            <span>Copied YAML</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" aria-hidden="true" />
                            <span>Copy Compose YAML</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="p-3 font-mono text-[11px] leading-relaxed overflow-x-auto max-h-60">
                      <code>{generatedOmvComposeYaml}</code>
                    </pre>
                  </div>

                  <div className="space-y-1">
                    <div className="text-[11px] font-medium">
                      Sync .lrcat copies from Mac (after deploying Compose)
                    </div>
                    <pre className="p-2.5 rounded bg-[#141413] text-[#E8E8E3] font-mono text-[11px] overflow-x-auto">
                      {`rsync -av --delete ~/Pictures/Lightroom/*.lrcat omv.local:${config.catalogHostPath}/`}
                    </pre>
                  </div>

                  <div className="bg-[#141413] text-[#F4F4F1] rounded border border-[#2C2C2A] overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 border-b border-[#2C2C2A]">
                      <span className="font-mono text-[11px] text-[#A3A29E]">
                        Optional .env (if running via git clone + docker compose up)
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopy('env', generatedEnvFile)}
                        className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 bg-[#272725] rounded hover:bg-[#363633] cursor-pointer"
                      >
                        {copiedKey === 'env' ? (
                          <>
                            <Check className="w-3 h-3 text-[#4ADE80]" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" aria-hidden="true" />
                            <span>Copy .env</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="p-3 font-mono text-[11px] leading-relaxed overflow-x-auto max-h-32">
                      <code>{generatedEnvFile}</code>
                    </pre>
                  </div>
                </div>
              )}

              {/* Slide 3: Full Source Code Files */}
              {setupSlide === 3 && (
                <div className="bg-[#141413] text-[#F4F4F1] rounded border border-[#2C2C2A] overflow-hidden">
                  <div className="flex items-center gap-1 px-2.5 py-2 border-b border-[#2C2C2A] overflow-x-auto">
                    {(Object.keys(sourceFiles) as SourceFileKey[]).map((fname) => (
                      <button
                        key={fname}
                        type="button"
                        onClick={() => setActiveFile(fname)}
                        className={`inline-flex items-center gap-1 px-2 py-1 font-mono text-[11px] rounded whitespace-nowrap shrink-0 cursor-pointer ${
                          activeFile === fname
                            ? 'bg-[#2C2C2A] text-white'
                            : 'text-[#A3A29E] hover:text-white'
                        }`}
                      >
                        <FolderOpen className="w-3 h-3 text-[#D95D24]" aria-hidden="true" />
                        <span>{fname}</span>
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center justify-between px-3 py-2 bg-[#1A1A18] border-b border-[#2C2C2A] text-[11px]">
                    <span className="text-[#A3A29E] truncate">
                      {sourceFiles[activeFile].description}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleDownloadSingle(activeFile)}
                        className="px-2 py-0.5 border border-[#3F3F3C] rounded hover:bg-[#272725] cursor-pointer"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopy(activeFile, sourceFiles[activeFile].content)}
                        className="px-2 py-0.5 bg-[#2C2C2A] rounded hover:bg-[#3A3A37] cursor-pointer"
                      >
                        {copiedKey === activeFile ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  </div>
                  <pre className="p-3 font-mono text-[11px] leading-relaxed overflow-x-auto max-h-64">
                    <code>{sourceFiles[activeFile].content}</code>
                  </pre>
                </div>
              )}
                </>
              )}
            </div>

            {/* Slide Footer Navigation */}
            <div className="px-5 py-3 border-t border-[#E5E5E2] dark:border-[#242422] flex items-center justify-between gap-4 shrink-0">
              {appMode === 'sqlite' ? (
                <>
                  <div className="text-[11px] font-mono text-[#6B6A66] dark:text-[#969590]">
                    {offlineFiles.length === 0
                      ? 'No Offline Files source'
                      : offlineFiles.length === 1
                      ? offlineFiles[0].name
                      : `${offlineFiles.length} CSV files`}{' '}
                    · {lrcatFiles.length} catalog{lrcatFiles.length === 1 ? '' : 's'}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSqliteSlide((s) => Math.max(0, s - 1))}
                      disabled={sqliteSlide === 0}
                      className="px-3 py-1 text-[11px] border border-[#D8D8D4] dark:border-[#2C2C29] rounded disabled:opacity-40 cursor-pointer"
                    >
                      Back
                    </button>
                    {sqliteSlide === 0 ? (
                      <button
                        type="button"
                        onClick={() => setSqliteSlide(1)}
                        className="px-3 py-1 text-[11px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded cursor-pointer"
                      >
                        Next
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={
                          offlineFiles.length === 0 ||
                          lrcatFiles.length === 0 ||
                          sqliteOptions.extensions.length === 0 ||
                          runningAudit
                        }
                        onClick={handleRunSqliteAudit}
                        className="px-3 py-1 text-[11px] font-medium bg-[#D95D24] text-white rounded disabled:opacity-40 cursor-pointer"
                      >
                        {runningAudit ? 'Running...' : 'Run Local Audit'}
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleDownloadBundle}
                      disabled={isDownloadingZip}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] cursor-pointer"
                    >
                      <Download className="w-3 h-3" aria-hidden="true" />
                      <span>Download ZIP</span>
                    </button>
                    {setupWarnings.length > 0 && (
                      <span className="text-[11px] text-[#B45309] dark:text-[#FBBF24] font-mono">
                        {setupWarnings.length} check{setupWarnings.length === 1 ? '' : 's'} to review
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSetupSlide((s) => Math.max(0, s - 1))}
                      disabled={setupSlide === 0}
                      className="px-3 py-1 text-[11px] border border-[#D8D8D4] dark:border-[#2C2C29] rounded disabled:opacity-40 cursor-pointer"
                    >
                      Back
                    </button>
                    {setupSlide < 3 ? (
                      <button
                        type="button"
                        onClick={() => setSetupSlide((s) => Math.min(3, s + 1))}
                        className="px-3 py-1 text-[11px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded cursor-pointer"
                      >
                        Next
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={completeSetup}
                        className="px-3 py-1 text-[11px] font-medium bg-[#D95D24] text-white rounded cursor-pointer"
                      >
                        Complete Setup
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Changelog Modal ("i" Icon) */}
      {showChangelog && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowChangelog(false);
          }}
        >
          <div className="max-w-md w-full bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#2C2C29] rounded-lg overflow-hidden shadow-xl">
            <div className="px-5 py-3 border-b border-[#E5E5E2] dark:border-[#242422] flex items-center justify-between">
              <h2 className="font-display text-xs font-semibold">Changelog</h2>
              <button
                type="button"
                onClick={() => setShowChangelog(false)}
                className="text-[11px] text-[#6B6A66] dark:text-[#969590] hover:text-[#181816] dark:hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>
            <div className="p-5 space-y-4 divide-y divide-[#E5E5E2] dark:divide-[#242422] max-h-[75vh] overflow-y-auto">
              {CHANGELOG_ENTRIES.map((entry, i) => (
                <div key={entry.version} className={i > 0 ? 'pt-3 space-y-1.5' : 'space-y-1.5'}>
                  <div className="flex items-center gap-2 font-mono text-[11px]">
                    <span className={i === 0 ? 'text-[#D95D24] font-medium' : 'text-[#6B6A66] dark:text-[#969590]'}>
                      {entry.version}
                    </span>
                    <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-[#6B6A66] dark:text-[#969590]">{entry.date}</span>
                  </div>
                  <ul className="space-y-1 text-xs text-[#575653] dark:text-[#C7C6C2]">
                    {entry.notes.map((note, idx) => (
                      <li key={idx}>{note}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Lightbox Modal */}
      {lightboxIdx !== null && filteredFrames[lightboxIdx] && (
        <div
          className="fixed inset-0 z-50 bg-black/92 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxIdx(null);
          }}
        >
          <div className="max-w-5xl w-full bg-[#141413] text-white border border-[#2C2C2A] rounded-lg overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-[#2C2C2A]">
              <span className="font-mono text-xs truncate">
                {filteredFrames[lightboxIdx].relPath}
              </span>
              <button
                type="button"
                onClick={() => setLightboxIdx(null)}
                className="inline-flex items-center gap-1 text-[11px] px-2.5 py-1 border border-[#3F3F3C] rounded hover:bg-[#272725] cursor-pointer"
              >
                <X className="w-3 h-3" aria-hidden="true" />
                <span>Close</span>
              </button>
            </div>

            <div className="bg-black flex items-center justify-center max-h-[74vh]">
              <img
                src={filteredFrames[lightboxIdx].imageUrl}
                alt={filteredFrames[lightboxIdx].filename}
                referrerPolicy="no-referrer"
                className="max-h-[74vh] object-contain"
              />
            </div>

            <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-4 text-[11px] text-[#C7C6C2] font-mono">
              <div className="flex flex-wrap items-center gap-2.5">
                <span>{statusLabel(filteredFrames[lightboxIdx].lrStatus)}</span>
                {nasNeedsEditIds.has(filteredFrames[lightboxIdx].id) && (
                  <span className="text-[#FB923C]">· Needs Photo Edit</span>
                )}
                {nasCheckedIds.has(filteredFrames[lightboxIdx].id) && (
                  <span className="text-[#4ADE80]">· Checked (Confirmed Exported)</span>
                )}
                {filteredFrames[lightboxIdx].lrCatalog && (
                  <span>· {filteredFrames[lightboxIdx].lrCatalog}</span>
                )}
                {filteredFrames[lightboxIdx].inZip && (
                  <span>· {filteredFrames[lightboxIdx].zipArchive}</span>
                )}
                <span>· {filteredFrames[lightboxIdx].stockNote}</span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => toggleNasNeedsEditId(filteredFrames[lightboxIdx].id)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border transition-colors whitespace-nowrap cursor-pointer ${
                    nasNeedsEditIds.has(filteredFrames[lightboxIdx].id)
                      ? 'bg-[#D95D24] text-white border-[#D95D24]'
                      : 'border-[#3F3F3C] hover:bg-[#272725]'
                  }`}
                >
                  <Pencil className="w-3 h-3" aria-hidden="true" />
                  <span>
                    {nasNeedsEditIds.has(filteredFrames[lightboxIdx].id)
                      ? 'Needs Photo Edit'
                      : 'Needs Edit'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => toggleNasCheckedId(filteredFrames[lightboxIdx].id)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border transition-colors whitespace-nowrap cursor-pointer ${
                    nasCheckedIds.has(filteredFrames[lightboxIdx].id)
                      ? 'bg-[#15803D] text-white border-[#15803D]'
                      : 'border-[#3F3F3C] hover:bg-[#272725]'
                  }`}
                >
                  <Check className="w-3 h-3" aria-hidden="true" />
                  <span>
                    {nasCheckedIds.has(filteredFrames[lightboxIdx].id)
                      ? 'Checked'
                      : 'Mark Checked'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setLightboxIdx((prev) => (prev !== null && prev > 0 ? prev - 1 : prev))
                  }
                  disabled={lightboxIdx === 0}
                  className="inline-flex items-center gap-1 px-2.5 py-1 border border-[#3F3F3C] rounded hover:bg-[#272725] disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft className="w-3 h-3" aria-hidden="true" />
                  <span>Prev</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setLightboxIdx((prev) =>
                      prev !== null && prev < filteredFrames.length - 1 ? prev + 1 : prev
                    )
                  }
                  disabled={lightboxIdx === filteredFrames.length - 1}
                  className="inline-flex items-center gap-1 px-2.5 py-1 border border-[#3F3F3C] rounded hover:bg-[#272725] disabled:opacity-40 cursor-pointer"
                >
                  <span>Next</span>
                  <ChevronRight className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

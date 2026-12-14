import type { Database, SqlJsStatic } from 'sql.js';
import initSqlJs from 'sql.js/dist/sql-wasm.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import type {
  LrPickFlag,
  MatchConfidence,
  OfflineSchemaInfo,
  OfflineSchemaMapping,
  OfflineSchemaStrategy,
  SqliteAuditedFile,
  SqliteAuditOptions,
  SqliteAuditResult,
  SqliteCatalogSummary,
  SqliteDriveSummary,
  SqliteRollSummary,
  TableSchemaInfo,
} from './types';

let sqlPromise: Promise<SqlJsStatic> | null = null;

function getSqlJs(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    sqlPromise = initSqlJs({
      locateFile: () => wasmUrl,
    });
  }
  return sqlPromise;
}

interface LrRecordAgg {
  exportCount: number;
  dateImported: string | null;
  captureDate: string | null;
  hasPicked: boolean;
  hasUnflagged: boolean;
  hasRejected: boolean;
  catalogs: Set<string>;
  matchedPaths: Set<string>;
  imageIds: Set<string>;
  imageUuids: Set<string>;
}

function buildLightroomQuery(db: Database): string {
  const tablesRes = db.exec(
    `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('AgLibraryImport', 'AgLibraryImportImage');`
  );
  const existing = new Set((tablesRes[0]?.values ?? []).map((r) => String(r[0])));
  const hasImportTables =
    existing.has('AgLibraryImport') && existing.has('AgLibraryImportImage');

  const fileColsRes = db.exec(`PRAGMA table_info("AgLibraryFile");`);
  const fileCols = new Set((fileColsRes[0]?.values ?? []).map((r) => String(r[1]).toLowerCase()));
  const origFileSelect = fileCols.has('originalfilename')
    ? 'lf.originalFilename AS original_filename,'
    : 'NULL AS original_filename,';

  const imgColsRes = db.exec(`PRAGMA table_info("Adobe_images");`);
  const imgCols = new Set((imgColsRes[0]?.values ?? []).map((r) => String(r[1]).toLowerCase()));
  const globalIdSelect = imgCols.has('id_global')
    ? 'img.id_global AS image_uuid,'
    : 'NULL AS image_uuid,';
  const pickSelect = imgCols.has('pick')
    ? 'COALESCE(img.pick, 0) AS pick_flag,'
    : '0 AS pick_flag,';

  const importDateSelect = hasImportTables
    ? `(
        SELECT MAX(imp.importDate)
        FROM AgLibraryImportImage ii
        JOIN AgLibraryImport imp ON ii.import = imp.id_local
        WHERE ii.image = img.id_local
      ) AS import_date,`
    : `NULL AS import_date,`;

  // Aggregate export steps across all Adobe_images rows sharing the same rootFile
  // (catches Virtual Copies that were exported even if master copy wasn't)
  return `
SELECT
    rf.absolutePath || f.pathFromRoot || lf.idx_filename AS full_path,
    lf.idx_filename AS filename,
    ${origFileSelect}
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
    ${importDateSelect}
    img.captureTime AS capture_time,
    img.id_local AS image_id,
    ${globalIdSelect}
    ${pickSelect}
    lf.baseName AS base_name
FROM AgLibraryFile lf
JOIN AgLibraryFolder f ON lf.folder = f.id_local
JOIN AgLibraryRootFolder rf ON f.rootFolder = rf.id_local
JOIN Adobe_images img ON img.rootFile = lf.id_local;
`;
}

function parseLrDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    let ms: number;
    if (raw > 1e12) {
      ms = raw;
    } else if (raw > 1.4e9) {
      ms = raw * 1000;
    } else {
      ms = (raw + 978307200) * 1000;
    }
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString().slice(0, 10);
    }
    return null;
  }
  const str = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(str)) {
    return parseLrDate(Number(str));
  }
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function normalizePath(rawPath: string, anchor: string, folderKeyword: string): string {
  const clean = rawPath.replace(/\\/g, '/').trim();
  const cleanAnchor = anchor.replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '');
  if (cleanAnchor) {
    const idx = clean.toLowerCase().indexOf(cleanAnchor.toLowerCase());
    if (idx !== -1) {
      return clean.slice(idx + cleanAnchor.length).replace(/^\/+/, '').toLowerCase();
    }
  }
  const kw = folderKeyword.trim().replace(/^\/+|\/+$/g, '');
  if (kw) {
    const segMarker = `/${kw.toLowerCase()}/`;
    const idx = clean.toLowerCase().indexOf(segMarker);
    if (idx !== -1) {
      return clean.slice(idx + segMarker.length).replace(/^\/+/, '').toLowerCase();
    }
  }
  return clean.replace(/^\/+/, '').toLowerCase();
}

function cleanFolderToken(folderName: string): string {
  return folderName
    .trim()
    .replace(/\s*\(\d+\)\s*$/i, '')
    .replace(/\s+copy(\s+\d+)?$/i, '')
    .toLowerCase();
}

function cleanMediaFolderToken(folderName: string): string {
  return cleanFolderToken(folderName)
    .replace(/[\s_-]*(jpe?g|tiff?|dng|raw|lowres|hires|web|scans?)$/i, '')
    .replace(/[\s_-]+$/g, '');
}

function stripExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(0, dot) : filename;
}

function isJpgExt(ext: string): boolean {
  const low = ext.toLowerCase();
  return low === '.jpg' || low === '.jpeg';
}

function getFolderAndFileKey(fullPath: string, overrideFilename?: string): string {
  const parts = fullPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length < 2) return (overrideFilename ?? parts[0] ?? '').toLowerCase();
  const folder = cleanFolderToken(parts[parts.length - 2]);
  const file = (overrideFilename ?? parts[parts.length - 1]).toLowerCase();
  return `${folder}/${file}`;
}

function getFolderAndStemKey(fullPath: string, overrideFilename?: string): string {
  const parts = fullPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const file = (overrideFilename ?? parts[parts.length - 1] ?? '').toLowerCase();
  const stem = stripExtension(file);
  if (parts.length < 2) return stem;
  const folder = cleanFolderToken(parts[parts.length - 2]);
  return `${folder}/${stem}`;
}

function getMediaFolderAndStemKey(fullPath: string, overrideFilename?: string): string {
  const parts = fullPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const file = (overrideFilename ?? parts[parts.length - 1] ?? '').toLowerCase();
  const stem = stripExtension(file);
  if (parts.length < 2) return stem;
  const folder = cleanMediaFolderToken(parts[parts.length - 2]);
  return `${folder}/${stem}`;
}

function findColumn(cols: string[], candidates: string[]): string {
  const lowerMap = new Map(cols.map((c) => [c.toLowerCase(), c]));
  for (const cand of candidates) {
    const exact = lowerMap.get(cand.toLowerCase());
    if (exact) return exact;
  }
  for (const cand of candidates) {
    const partial = cols.find((c) => c.toLowerCase().includes(cand.toLowerCase()));
    if (partial) return partial;
  }
  return '';
}

function inspectOfflineSchema(db: Database): OfflineSchemaInfo {
  const tablesRes = db.exec(
    `SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name;`
  );
  const tableNames: string[] = tablesRes[0]?.values.map((r) => String(r[0])) ?? [];

  const tables: TableSchemaInfo[] = [];
  for (const tname of tableNames) {
    try {
      const infoRes = db.exec(`PRAGMA table_info(${quoteIdent(tname)});`);
      const columns = (infoRes[0]?.values ?? []).map((row) => ({
        name: String(row[1]),
        type: String(row[2] ?? ''),
      }));
      let rowCount = 0;
      try {
        const cntRes = db.exec(`SELECT COUNT(*) FROM ${quoteIdent(tname)};`);
        rowCount = Number(cntRes[0]?.values[0]?.[0] ?? 0);
      } catch {
        rowCount = 0;
      }
      tables.push({ name: tname, columns, rowCount });
    } catch {
      // Skip unreadable virtual tables
    }
  }

  const scored = tables
    .filter((t) => t.columns.length > 0)
    .map((t) => {
      const colNames = t.columns.map((c) => c.name);
      const hasPath = Boolean(
        findColumn(colNames, [
          'full_path',
          'fullpath',
          'filepath',
          'relative_path',
          'rel_path',
          'path',
          'folder_path',
          'dir_path',
          'directory',
          'uri',
          'url',
        ])
      );
      const hasName = Boolean(findColumn(colNames, ['filename', 'file_name', 'name', 'title']));
      const hasParent = Boolean(
        findColumn(colNames, ['parent_id', 'parentid', 'parent', 'folder_id', 'dir_id', 'directory_id'])
      );
      const nameBoost = /file|item|entry|node|catalog|asset|object/i.test(t.name) ? 3 : 0;
      const sizeBoost = t.rowCount > 0 ? 2 : 0;
      const score = (hasPath ? 5 : 0) + (hasName ? 3 : 0) + (hasParent ? 2 : 0) + nameBoost + sizeBoost;
      return { table: t, score };
    })
    .sort((a, b) => b.score - a.score || b.table.rowCount - a.table.rowCount);

  const primary = scored[0]?.table ?? tables[0] ?? { name: '', columns: [], rowCount: 0 };
  const colNames = primary.columns.map((c) => c.name);

  const pathCol = findColumn(colNames, [
    'full_path',
    'fullpath',
    'filepath',
    'relative_path',
    'rel_path',
    'path',
    'folder_path',
    'dir_path',
    'directory',
    'uri',
    'url',
  ]);
  const nameCol = findColumn(colNames, ['filename', 'file_name', 'name', 'title']);
  const sizeCol = findColumn(colNames, ['size', 'file_size', 'filesize', 'bytes', 'length']);
  const extCol = findColumn(colNames, ['ext', 'extension', 'file_ext', 'type']);
  const volumeCol = findColumn(colNames, [
    'volume_name',
    'volumename',
    'drive_name',
    'drivename',
    'volume',
    'drive',
    'disk',
    'mount',
    'device',
    'root_name',
    'source',
  ]);
  const volumeIdCol = findColumn(colNames, [
    'volume_id',
    'volumeid',
    'drive_id',
    'driveid',
    'disk_id',
    'diskid',
    'root_id',
    'mount_id',
  ]);
  const idCol = findColumn(colNames, ['id', 'rowid', 'file_id', 'node_id', 'item_id']);
  const parentIdCol = findColumn(colNames, [
    'parent_id',
    'parentid',
    'parent',
    'folder_id',
    'dir_id',
    'directory_id',
  ]);
  const isDirCol = findColumn(colNames, ['is_dir', 'isdir', 'is_folder', 'isfolder', 'is_directory']);

  let volumeTable = '';
  let volumeTableIdCol = '';
  let volumeTableNameCol = '';
  if (volumeIdCol) {
    const volCandidate = tables.find(
      (t) => t.name !== primary.name && /volume|drive|disk|mount|root|device/i.test(t.name)
    );
    if (volCandidate) {
      const vCols = volCandidate.columns.map((c) => c.name);
      const vId = findColumn(vCols, ['id', 'volume_id', 'drive_id', 'disk_id', 'rowid']);
      const vName = findColumn(vCols, ['name', 'volume_name', 'drive_name', 'label', 'title', 'mount_point', 'path']);
      if (vId && vName) {
        volumeTable = volCandidate.name;
        volumeTableIdCol = vId;
        volumeTableNameCol = vName;
      }
    }
  }

  let folderTable = '';
  let folderIdCol = '';
  let folderPathCol = '';
  if (!pathCol && parentIdCol) {
    const dirCandidate = tables.find(
      (t) =>
        t.name !== primary.name &&
        /folder|dir|path/i.test(t.name) &&
        Boolean(findColumn(t.columns.map((c) => c.name), ['path', 'full_path', 'relative_path', 'name']))
    );
    if (dirCandidate) {
      folderTable = dirCandidate.name;
      const fCols = dirCandidate.columns.map((c) => c.name);
      folderIdCol = findColumn(fCols, ['id', 'folder_id', 'dir_id', 'rowid']);
      folderPathCol = findColumn(fCols, ['full_path', 'path', 'relative_path', 'name']);
    }
  }

  let strategy: OfflineSchemaStrategy = 'flat_path';
  if (pathCol) {
    strategy = 'flat_path';
  } else if (folderTable && folderIdCol && folderPathCol && parentIdCol) {
    strategy = 'folder_join';
  } else if (idCol && parentIdCol && nameCol) {
    strategy = 'parent_tree';
  }

  const detected: OfflineSchemaMapping = {
    strategy,
    tableName: primary.name,
    pathCol,
    nameCol,
    sizeCol,
    extCol,
    volumeCol,
    volumeIdCol,
    volumeTable,
    volumeTableIdCol,
    volumeTableNameCol,
    idCol,
    parentIdCol,
    folderTable,
    folderIdCol,
    folderPathCol,
    isDirCol,
  };

  const samplePaths: string[] = [];
  if (primary.name && (pathCol || nameCol)) {
    const col = pathCol || nameCol;
    try {
      const sRes = db.exec(
        `SELECT ${quoteIdent(col)} FROM ${quoteIdent(primary.name)} WHERE ${quoteIdent(col)} IS NOT NULL LIMIT 5;`
      );
      for (const row of sRes[0]?.values ?? []) {
        samplePaths.push(String(row[0]));
      }
    } catch {
      // Ignore sample errors
    }
  }

  return { sourceKind: 'sqlite', fileCount: 1, tables, detected, samplePaths };
}

function isCsvFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt');
}

function detectDelimiter(headerLine: string): string {
  const candidates = [',', '\t', ';'];
  let bestDelim = ',';
  let bestCount = 0;

  for (const delim of candidates) {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < headerLine.length; i++) {
      const ch = headerLine[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes && ch === delim) {
        count++;
      }
    }
    if (count > bestCount) {
      bestCount = count;
      bestDelim = delim;
    }
  }
  return bestDelim;
}

function parseCsvLine(line: string, delim: string): string[] {
  const fields: string[] = [];
  let curr = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          curr += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        curr += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      fields.push(curr);
      curr = '';
    } else {
      curr += ch;
    }
  }
  fields.push(curr);
  return fields;
}

function parseHumanBytes(raw: string): number {
  const clean = raw.trim();
  if (!clean) return 0;
  // Pure integer or comma-separated integer (e.g., "124,567,890")
  const noCommas = clean.replace(/,/g, '');
  if (/^\d+(\.\d+)?$/.test(noCommas)) {
    return Math.round(Number(noCommas));
  }
  const match = noCommas.match(/^([\d.]+)\s*(b|bytes?|kb|kib|mb|mib|gb|gib|tb|tib)$/i);
  if (!match) return 0;
  const num = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(num)) return 0;
  if (unit.startsWith('t')) return Math.round(num * 1024 * 1024 * 1024 * 1024);
  if (unit.startsWith('g')) return Math.round(num * 1024 * 1024 * 1024);
  if (unit.startsWith('m')) return Math.round(num * 1024 * 1024);
  if (unit.startsWith('k')) return Math.round(num * 1024);
  return Math.round(num);
}

/**
 * Streams a CSV/TSV file in 2MB chunks, handling quoted fields (including embedded newlines),
 * UTF-8 BOM, CRLF/LF, and delimiter detection without loading huge CSVs into one giant string.
 */
async function streamCsvRows(
  file: File,
  options: {
    maxRows?: number;
    onHeader: (headers: string[], delim: string) => void;
    onRow: (fields: string[]) => void;
    onProgress?: (bytesRead: number, totalBytes: number) => void;
  }
): Promise<void> {
  const CHUNK_SIZE = 2 * 1024 * 1024;
  const decoder = new TextDecoder('utf-8');
  let offset = 0;
  let leftover = '';
  let headerParsed = false;
  let delim = ',';
  let rowCount = 0;
  let inQuotes = false;

  const processChunkText = (chunkText: string, isFinal: boolean): boolean => {
    let text = leftover + chunkText;
    if (offset === 0 && !headerParsed && text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }

    let lineStart = 0;
    inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes && (ch === '\n' || ch === '\r')) {
        const rawLine = text.slice(lineStart, i);
        if (ch === '\r' && i + 1 < text.length && text[i + 1] === '\n') {
          i++;
        }
        lineStart = i + 1;

        if (!rawLine.trim() && headerParsed) continue;
        if (!headerParsed) {
          delim = detectDelimiter(rawLine);
          const headers = parseCsvLine(rawLine, delim).map((h) => h.trim());
          headerParsed = true;
          options.onHeader(headers, delim);
        } else {
          const fields = parseCsvLine(rawLine, delim);
          options.onRow(fields);
          rowCount++;
          if (options.maxRows && rowCount >= options.maxRows) {
            leftover = '';
            return true;
          }
        }
      }
    }

    leftover = text.slice(lineStart);
    if (isFinal && leftover.trim()) {
      if (!headerParsed) {
        delim = detectDelimiter(leftover);
        const headers = parseCsvLine(leftover, delim).map((h) => h.trim());
        headerParsed = true;
        options.onHeader(headers, delim);
      } else {
        const fields = parseCsvLine(leftover, delim);
        options.onRow(fields);
        rowCount++;
      }
      leftover = '';
    }
    return false;
  };

  while (offset < file.size) {
    const end = Math.min(offset + CHUNK_SIZE, file.size);
    const buf = await file.slice(offset, end).arrayBuffer();
    const isFinal = end >= file.size;
    const text = decoder.decode(buf, { stream: !isFinal });
    const stopped = processChunkText(text, isFinal);
    offset = end;
    if (options.onProgress) {
      options.onProgress(offset, file.size);
    }
    if (stopped) break;
  }
}

function detectCsvColumnMapping(headers: string[], tableName: string): OfflineSchemaMapping {
  const pathCol = findColumn(headers, [
    'full_path',
    'fullpath',
    'filepath',
    'file_path',
    'path',
    'relative_path',
    'rel_path',
    'location',
    'folder_path',
    'dir_path',
    'directory',
    'folder',
    'parent_path',
    'url',
    'uri',
  ]);
  const nameCol = findColumn(headers, ['filename', 'file_name', 'name', 'title', 'file']);
  const sizeCol = findColumn(headers, ['size', 'file_size', 'filesize', 'bytes', 'length', 'data_size']);
  const extCol = findColumn(headers, ['ext', 'extension', 'file_ext', 'suffix']);
  const volumeCol = findColumn(headers, [
    'volume_name',
    'volumename',
    'drive_name',
    'drivename',
    'volume',
    'drive',
    'disk',
    'mount',
    'device',
    'root_name',
    'source',
    'catalog',
  ]);
  const isDirCol = findColumn(headers, [
    'is_dir',
    'isdir',
    'is_folder',
    'isfolder',
    'is_directory',
    'kind',
    'type',
    'entry_type',
  ]);

  return {
    strategy: 'csv_rows',
    tableName,
    pathCol,
    nameCol,
    sizeCol,
    extCol,
    volumeCol,
    volumeIdCol: '',
    volumeTable: '',
    volumeTableIdCol: '',
    volumeTableNameCol: '',
    idCol: '',
    parentIdCol: '',
    folderTable: '',
    folderIdCol: '',
    folderPathCol: '',
    isDirCol,
  };
}

async function inspectCsvFiles(files: File[]): Promise<OfflineSchemaInfo> {
  const firstFile = files[0];
  let headers: string[] = [];
  const sampleRows: string[][] = [];

  await streamCsvRows(firstFile, {
    maxRows: 12,
    onHeader: (h) => {
      headers = h;
    },
    onRow: (row) => {
      sampleRows.push(row);
    },
  });

  const tableName = files.length === 1 ? firstFile.name : `${files.length} CSV exports`;
  const detected = detectCsvColumnMapping(headers, tableName);

  const pathIdx = detected.pathCol ? headers.indexOf(detected.pathCol) : -1;
  const nameIdx = detected.nameCol ? headers.indexOf(detected.nameCol) : -1;

  const samplePaths: string[] = [];
  for (const row of sampleRows) {
    const rawPath = pathIdx >= 0 ? (row[pathIdx] ?? '').trim() : '';
    const rawName = nameIdx >= 0 ? (row[nameIdx] ?? '').trim() : '';
    const combined =
      rawPath && rawName && !rawPath.toLowerCase().endsWith(rawName.toLowerCase())
        ? `${rawPath.replace(/[\\/]+$/, '')}/${rawName}`
        : rawPath || rawName;
    if (combined) samplePaths.push(combined);
    if (samplePaths.length >= 5) break;
  }

  // Rough row estimate from average sample line length across all CSVs
  let estRows = sampleRows.length;
  const totalSize = files.reduce((acc, f) => acc + f.size, 0);
  if (totalSize > 0) {
    estRows = Math.max(sampleRows.length, Math.round(totalSize / 115));
  }

  const tables: TableSchemaInfo[] = [
    {
      name: tableName,
      columns: headers.map((h) => ({ name: h, type: 'TEXT' })),
      rowCount: estRows,
    },
  ];

  return {
    sourceKind: 'csv',
    fileCount: files.length,
    tables,
    detected,
    samplePaths,
  };
}

function deriveCsvFallbackDrive(filename: string): string {
  const stem = filename.replace(/\.(csv|tsv|txt)$/i, '').trim();
  if (!stem || /^(offline[_\s-]*files?|export|files|catalog|all)$/i.test(stem)) {
    return 'Local';
  }
  return stem;
}

async function extractCsvFiles(
  files: File[],
  mapping: OfflineSchemaMapping,
  options: SqliteAuditOptions,
  onProgress: (msg: string) => void
): Promise<{
  totalScannedRows: number;
  offlineSchema: OfflineSchemaInfo;
  rows: Array<{ fullPath: string; filename: string; sizeBytes: number; driveName: string; ext: string }>;
}> {
  const allowedExts = new Set(
    options.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
  );

  const collected: Array<{
    fullPath: string;
    filename: string;
    sizeBytes: number;
    driveName: string;
    ext: string;
  }> = [];

  let totalScannedRows = 0;
  let firstHeaders: string[] = [];
  const samplePaths: string[] = [];

  for (let fIdx = 0; fIdx < files.length; fIdx++) {
    const file = files[fIdx];
    const csvFallbackDrive = deriveCsvFallbackDrive(file.name);
    let idxPath = -1;
    let idxName = -1;
    let idxSize = -1;
    let idxExt = -1;
    let idxVol = -1;
    let idxIsDir = -1;
    let lastReportMs = 0;

    await streamCsvRows(file, {
      onHeader: (headers) => {
        if (fIdx === 0) firstHeaders = headers;
        const perFileDetected = detectCsvColumnMapping(headers, file.name);
        const targetPath = mapping.pathCol && headers.includes(mapping.pathCol)
          ? mapping.pathCol
          : perFileDetected.pathCol;
        const targetName = mapping.nameCol && headers.includes(mapping.nameCol)
          ? mapping.nameCol
          : perFileDetected.nameCol;
        const targetSize = mapping.sizeCol && headers.includes(mapping.sizeCol)
          ? mapping.sizeCol
          : perFileDetected.sizeCol;
        const targetExt = mapping.extCol && headers.includes(mapping.extCol)
          ? mapping.extCol
          : perFileDetected.extCol;
        const targetVol = mapping.volumeCol && headers.includes(mapping.volumeCol)
          ? mapping.volumeCol
          : perFileDetected.volumeCol;
        const targetIsDir = mapping.isDirCol && headers.includes(mapping.isDirCol)
          ? mapping.isDirCol
          : perFileDetected.isDirCol;

        idxPath = targetPath ? headers.indexOf(targetPath) : -1;
        idxName = targetName ? headers.indexOf(targetName) : -1;
        idxSize = targetSize ? headers.indexOf(targetSize) : -1;
        idxExt = targetExt ? headers.indexOf(targetExt) : -1;
        idxVol = targetVol ? headers.indexOf(targetVol) : -1;
        idxIsDir = targetIsDir ? headers.indexOf(targetIsDir) : -1;
      },
      onRow: (row) => {
        totalScannedRows++;

        if (idxIsDir >= 0) {
          const dVal = (row[idxIsDir] ?? '').trim().toLowerCase();
          if (
            dVal === '1' ||
            dVal === 'true' ||
            dVal === 'yes' ||
            dVal === 'folder' ||
            dVal === 'directory' ||
            dVal === 'dir'
          ) {
            return;
          }
        }

        const rawPath = idxPath >= 0 ? (row[idxPath] ?? '').trim() : '';
        const rawNameCol = idxName >= 0 ? (row[idxName] ?? '').trim() : '';
        const derivedBase = rawPath.replace(/\\/g, '/').split('/').pop() ?? '';
        const rawName = rawNameCol || derivedBase;

        const fullPath =
          rawPath && rawNameCol && !rawPath.toLowerCase().endsWith(rawNameCol.toLowerCase())
            ? `${rawPath.replace(/[\\/]+$/, '')}/${rawNameCol}`
            : rawPath || rawNameCol;

        if (!fullPath) return;
        if (samplePaths.length < 5) samplePaths.push(fullPath);

        let ext = getExtension(fullPath);
        if (!ext && idxExt >= 0 && row[idxExt]) {
          const eRaw = row[idxExt].trim().toLowerCase();
          ext = eRaw.startsWith('.') ? eRaw : `.${eRaw}`;
        }
        if (!allowedExts.has(ext)) return;
        if (!pathMatchesFolderKeyword(fullPath, options.folderKeyword)) return;

        const rawVol = idxVol >= 0 ? (row[idxVol] ?? '').trim() : '';
        let driveName = deriveDriveName(rawVol, fullPath);
        if (
          driveName === 'Local' &&
          !rawVol &&
          csvFallbackDrive !== 'Local' &&
          !/^\/(users|macintosh hd)\b/i.test(fullPath.replace(/\\/g, '/'))
        ) {
          driveName = csvFallbackDrive;
        }

        const sizeBytes = idxSize >= 0 && row[idxSize] ? parseHumanBytes(row[idxSize]) : 0;

        collected.push({
          fullPath,
          filename: rawName,
          sizeBytes,
          driveName,
          ext,
        });
      },
      onProgress: (bytesRead, totalBytes) => {
        const now = performance.now();
        if (now - lastReportMs > 180 || bytesRead >= totalBytes) {
          lastReportMs = now;
          const pct = totalBytes > 0 ? Math.round((bytesRead / totalBytes) * 100) : 100;
          onProgress(
            `Reading CSV ${fIdx + 1}/${files.length}: ${file.name} (${pct}% · ${totalScannedRows.toLocaleString()} rows)`
          );
        }
      },
    });
  }

  const tableName = files.length === 1 ? files[0].name : `${files.length} CSV exports`;
  const offlineSchema: OfflineSchemaInfo = {
    sourceKind: 'csv',
    fileCount: files.length,
    tables: [
      {
        name: tableName,
        columns: firstHeaders.map((h) => ({ name: h, type: 'TEXT' })),
        rowCount: totalScannedRows,
      },
    ],
    detected: { ...mapping, strategy: 'csv_rows', tableName },
    samplePaths,
  };

  return { totalScannedRows, offlineSchema, rows: collected };
}

async function openDatabaseFromFile(file: File): Promise<Database> {
  const SQL = await getSqlJs();
  const buffer = await file.arrayBuffer();
  let bytes: Uint8Array | null = new Uint8Array(buffer);
  const db = new SQL.Database(bytes);
  bytes = null;
  return db;
}

function pathMatchesFolderKeyword(fullPath: string, keyword: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return true;
  const clean = fullPath.replace(/\\/g, '/').toLowerCase();
  const parts = clean.split('/').filter(Boolean);
  const parentParts = parts.slice(0, -1);
  return parentParts.some((seg) => seg === kw || seg.includes(kw));
}

function deriveDriveName(rawVolume: string, fullPath: string): string {
  const volClean = rawVolume.trim();
  if (volClean) {
    const volMount = volClean.match(/^\/Volumes\/([^/]+)/i);
    if (volMount) return volMount[1];
    if (volClean === '/' || /^macintosh hd$/i.test(volClean)) return 'Local';
    return volClean;
  }

  const cleanPath = fullPath.replace(/\\/g, '/').trim();
  const macMatch = cleanPath.match(/^\/Volumes\/([^/]+)/i);
  if (macMatch) return macMatch[1];

  const colonMatch = cleanPath.match(/^([^/:]+):\//);
  if (colonMatch) return colonMatch[1];

  const mntMatch = cleanPath.match(/^\/(?:mnt|media|srv\/mergerfs)\/([^/]+)/i);
  if (mntMatch) return mntMatch[1];

  if (!cleanPath.startsWith('/')) {
    const first = cleanPath.split('/').filter(Boolean)[0];
    if (first && !/^(ymp\s*\d{4}|backups?|film)$/i.test(first)) {
      return first;
    }
  }

  return 'Local';
}

function extractRollAndSimilarFolder(
  fullPath: string,
  anchor: string,
  folderKeyword: string
): {
  rollName: string;
  similarFolderKey: string;
  similarFolderLabel: string;
  filename: string;
} {
  const clean = fullPath.replace(/\\/g, '/').trim();
  const parts = clean.split('/').filter(Boolean);
  const filename = parts[parts.length - 1] ?? clean;

  const norm = normalizePath(clean, anchor, folderKeyword);
  const normParts = norm.split('/').filter(Boolean);
  const rollName =
    normParts.length >= 2
      ? normParts.slice(0, -1).join('/')
      : parts.length >= 2
      ? parts[parts.length - 2]
      : '(Root)';

  const originalParts = clean.split('/').filter(Boolean);
  const parentParts = originalParts.slice(0, -1);
  let anchorSegment = '';
  const kwLower = folderKeyword.trim().toLowerCase();
  if (kwLower) {
    const filmIdx = parentParts.findIndex((p) => p.toLowerCase() === kwLower || p.toLowerCase().includes(kwLower));
    if (filmIdx !== -1 && filmIdx + 1 < parentParts.length) {
      anchorSegment = parentParts[filmIdx + 1];
    }
  }
  if (!anchorSegment) {
    anchorSegment = parentParts[parentParts.length - 1] ?? rollName;
  }

  const cleanedLabel = anchorSegment
    .replace(/\s*\(\d+\)\s*$/i, '')
    .replace(/\s+copy(\s+\d+)?$/i, '')
    .trim();
  const similarFolderLabel = cleanedLabel || anchorSegment;
  const similarFolderKey = similarFolderLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  return {
    rollName,
    similarFolderKey,
    similarFolderLabel,
    filename,
  };
}

function getExtension(nameOrPath: string): string {
  const base = nameOrPath.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot).toLowerCase() : '';
}

function loadVolumeLookup(db: Database, mapping: OfflineSchemaMapping): Map<string, string> {
  const map = new Map<string, string>();
  if (!mapping.volumeTable || !mapping.volumeTableIdCol || !mapping.volumeTableNameCol) {
    return map;
  }
  try {
    const res = db.exec(
      `SELECT ${quoteIdent(mapping.volumeTableIdCol)}, ${quoteIdent(mapping.volumeTableNameCol)} FROM ${quoteIdent(mapping.volumeTable)};`
    );
    for (const row of res[0]?.values ?? []) {
      map.set(String(row[0]), String(row[1] ?? ''));
    }
  } catch {
    // Ignore missing/unreadable volume table
  }
  return map;
}

function extractOfflineFiles(
  db: Database,
  mapping: OfflineSchemaMapping,
  options: SqliteAuditOptions
): {
  totalScannedRows: number;
  rows: Array<{ fullPath: string; filename: string; sizeBytes: number; driveName: string; ext: string }>;
} {
  const { tableName, strategy } = mapping;
  if (!tableName) {
    throw new Error('No readable table found in the Offline Files SQLite database.');
  }

  let totalScannedRows = 0;
  try {
    const cnt = db.exec(`SELECT COUNT(*) FROM ${quoteIdent(tableName)};`);
    totalScannedRows = Number(cnt[0]?.values[0]?.[0] ?? 0);
  } catch {
    totalScannedRows = 0;
  }

  const volumeLookup = loadVolumeLookup(db, mapping);

  const allowedExts = new Set(
    options.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
  );

  const collected: Array<{
    fullPath: string;
    filename: string;
    sizeBytes: number;
    driveName: string;
    ext: string;
  }> = [];

  if (strategy === 'flat_path' && mapping.pathCol) {
    const selectCols = [
      quoteIdent(mapping.pathCol),
      mapping.nameCol ? quoteIdent(mapping.nameCol) : 'NULL',
      mapping.sizeCol ? quoteIdent(mapping.sizeCol) : '0',
      mapping.volumeCol ? quoteIdent(mapping.volumeCol) : "''",
      mapping.volumeIdCol ? quoteIdent(mapping.volumeIdCol) : 'NULL',
    ];
    const whereParts: string[] = [`${quoteIdent(mapping.pathCol)} IS NOT NULL`];
    if (mapping.isDirCol) {
      whereParts.push(`COALESCE(${quoteIdent(mapping.isDirCol)}, 0) = 0`);
    }
    if (options.folderKeyword.trim()) {
      const kw = options.folderKeyword.trim().replace(/'/g, "''");
      whereParts.push(`LOWER(${quoteIdent(mapping.pathCol)}) LIKE '%${kw.toLowerCase()}%'`);
    }

    const sql = `SELECT ${selectCols.join(', ')} FROM ${quoteIdent(tableName)} WHERE ${whereParts.join(' AND ')};`;
    const stmt = db.prepare(sql);
    try {
      while (stmt.step()) {
        const row = stmt.get();
        const rawPath = String(row[0] ?? '');
        const rawName = row[1] ? String(row[1]) : rawPath.replace(/\\/g, '/').split('/').pop() ?? '';
        const fullPath =
          mapping.nameCol && !rawPath.toLowerCase().endsWith(rawName.toLowerCase())
            ? `${rawPath.replace(/\/+$/, '')}/${rawName}`
            : rawPath;
        const ext = getExtension(fullPath);
        if (!allowedExts.has(ext)) continue;
        if (!pathMatchesFolderKeyword(fullPath, options.folderKeyword)) continue;
        const rawVol =
          String(row[3] ?? '').trim() ||
          (row[4] !== null && row[4] !== undefined ? volumeLookup.get(String(row[4])) ?? '' : '');
        collected.push({
          fullPath,
          filename: rawName,
          sizeBytes: Number(row[2] ?? 0),
          driveName: deriveDriveName(rawVol, fullPath),
          ext,
        });
      }
    } finally {
      stmt.free();
    }
    return { totalScannedRows, rows: collected };
  }

  if (
    strategy === 'folder_join' &&
    mapping.folderTable &&
    mapping.folderIdCol &&
    mapping.folderPathCol &&
    mapping.parentIdCol &&
    mapping.nameCol
  ) {
    const kw = options.folderKeyword.trim().replace(/'/g, "''").toLowerCase();
    const whereClause = kw
      ? `WHERE LOWER(d.${quoteIdent(mapping.folderPathCol)}) LIKE '%${kw}%'`
      : '';
    const sql = `
      SELECT
        d.${quoteIdent(mapping.folderPathCol)} || '/' || f.${quoteIdent(mapping.nameCol)} AS full_path,
        f.${quoteIdent(mapping.nameCol)} AS fname,
        ${mapping.sizeCol ? `f.${quoteIdent(mapping.sizeCol)}` : '0'} AS fsize,
        ${mapping.volumeCol ? `f.${quoteIdent(mapping.volumeCol)}` : "''"} AS fvol,
        ${mapping.volumeIdCol ? `f.${quoteIdent(mapping.volumeIdCol)}` : 'NULL'} AS fvol_id
      FROM ${quoteIdent(tableName)} f
      JOIN ${quoteIdent(mapping.folderTable)} d ON f.${quoteIdent(mapping.parentIdCol)} = d.${quoteIdent(mapping.folderIdCol)}
      ${whereClause};
    `;
    const stmt = db.prepare(sql);
    try {
      while (stmt.step()) {
        const row = stmt.get();
        const fullPath = String(row[0] ?? '').replace(/\/+/g, '/');
        const fname = String(row[1] ?? '');
        const ext = getExtension(fname);
        if (!allowedExts.has(ext)) continue;
        if (!pathMatchesFolderKeyword(fullPath, options.folderKeyword)) continue;
        const rawVol =
          String(row[3] ?? '').trim() ||
          (row[4] !== null && row[4] !== undefined ? volumeLookup.get(String(row[4])) ?? '' : '');
        collected.push({
          fullPath,
          filename: fname,
          sizeBytes: Number(row[2] ?? 0),
          driveName: deriveDriveName(rawVol, fullPath),
          ext,
        });
      }
    } finally {
      stmt.free();
    }
    return { totalScannedRows, rows: collected };
  }

  if (strategy === 'parent_tree' && mapping.idCol && mapping.parentIdCol && mapping.nameCol) {
    const sql = `
      SELECT
        ${quoteIdent(mapping.idCol)},
        ${quoteIdent(mapping.parentIdCol)},
        ${quoteIdent(mapping.nameCol)},
        ${mapping.sizeCol ? quoteIdent(mapping.sizeCol) : '0'},
        ${mapping.volumeCol ? quoteIdent(mapping.volumeCol) : "''"},
        ${mapping.isDirCol ? `COALESCE(${quoteIdent(mapping.isDirCol)}, 0)` : '0'},
        ${mapping.volumeIdCol ? quoteIdent(mapping.volumeIdCol) : 'NULL'}
      FROM ${quoteIdent(tableName)};
    `;
    const nodes = new Map<string, { parentId: string | null; name: string }>();
    const parentIdsSeen = new Set<string>();
    const candidates: Array<{
      id: string;
      name: string;
      sizeBytes: number;
      rawVol: string;
      ext: string;
    }> = [];

    const stmt = db.prepare(sql);
    try {
      while (stmt.step()) {
        const row = stmt.get();
        const id = String(row[0]);
        const parentId = row[1] !== null && row[1] !== undefined ? String(row[1]) : null;
        const name = String(row[2] ?? '');
        const isDir = Number(row[5] ?? 0) === 1;
        nodes.set(id, { parentId, name });
        if (parentId) parentIdsSeen.add(parentId);
        if (!isDir) {
          const ext = getExtension(name);
          if (allowedExts.has(ext)) {
            const rawVol =
              String(row[4] ?? '').trim() ||
              (row[6] !== null && row[6] !== undefined
                ? volumeLookup.get(String(row[6])) ?? ''
                : '');
            candidates.push({
              id,
              name,
              sizeBytes: Number(row[3] ?? 0),
              rawVol,
              ext,
            });
          }
        }
      }
    } finally {
      stmt.free();
    }

    const pathCache = new Map<string, string>();
    const resolveNodePath = (id: string): string => {
      const cached = pathCache.get(id);
      if (cached !== undefined) return cached;
      const parts: string[] = [];
      let curr: string | null = id;
      let guard = 0;
      while (curr && guard < 64) {
        const node = nodes.get(curr);
        if (!node) break;
        parts.push(node.name);
        curr =
          node.parentId && node.parentId !== curr && node.parentId !== '0'
            ? node.parentId
            : null;
        guard++;
      }
      const resolved = '/' + parts.reverse().join('/');
      pathCache.set(id, resolved);
      return resolved;
    };

    for (const c of candidates) {
      if (!mapping.isDirCol && parentIdsSeen.has(c.id)) continue;
      const fullPath = resolveNodePath(c.id);
      if (!pathMatchesFolderKeyword(fullPath, options.folderKeyword)) continue;
      collected.push({
        fullPath,
        filename: c.name,
        sizeBytes: c.sizeBytes,
        driveName: deriveDriveName(c.rawVol, fullPath),
        ext: c.ext,
      });
    }
    return { totalScannedRows, rows: collected };
  }

  throw new Error(
    `Could not map columns on table "${tableName}". Open Schema Mapping to choose the path or parent columns.`
  );
}

function upsertAgg(
  map: Map<string, LrRecordAgg>,
  key: string,
  exports: number,
  importedDate: string | null,
  capDate: string | null,
  catalogName: string,
  fullPath: string,
  imageId: string,
  imageUuid: string,
  pickFlag: number
) {
  if (!key) return;
  const isPicked = pickFlag > 0;
  const isRejected = pickFlag < 0;
  const isUnflagged = !isPicked && !isRejected;

  const existing = map.get(key);
  if (existing) {
    existing.exportCount += exports;
    existing.catalogs.add(catalogName);
    existing.matchedPaths.add(fullPath);
    if (isPicked) existing.hasPicked = true;
    if (isRejected) existing.hasRejected = true;
    if (isUnflagged) existing.hasUnflagged = true;
    if (imageId) existing.imageIds.add(imageId);
    if (imageUuid) existing.imageUuids.add(imageUuid);
    if (importedDate && (!existing.dateImported || importedDate > existing.dateImported)) {
      existing.dateImported = importedDate;
    }
    if (capDate && !existing.captureDate) {
      existing.captureDate = capDate;
    }
  } else {
    map.set(key, {
      exportCount: exports,
      dateImported: importedDate,
      captureDate: capDate,
      hasPicked: isPicked,
      hasUnflagged: isUnflagged,
      hasRejected: isRejected,
      catalogs: new Set([catalogName]),
      matchedPaths: new Set([fullPath]),
      imageIds: new Set(imageId ? [imageId] : []),
      imageUuids: new Set(imageUuid ? [imageUuid] : []),
    });
  }
}

function resolveLrFlag(match?: LrRecordAgg): LrPickFlag {
  if (!match) return 'unknown';
  if (match.hasPicked) return 'picked';
  if (match.hasUnflagged) return 'unflagged';
  if (match.hasRejected) return 'rejected';
  return 'unflagged';
}

/**
 * Scans an .lrprev or .dng binary buffer for standard browser-renderable JPEG streams
 * (FF D8 FF ... SOF0/SOF2 ... FF D9). Picks a crisp mid-sized preview (~300px-1200px).
 */
function extractBestBrowserJpeg(bytes: Uint8Array): Uint8Array | null {
  const candidates: Uint8Array[] = [];
  let i = 0;
  const len = bytes.length;

  while (i < len - 4) {
    // Look for SOI marker: FF D8 FF
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff) {
      const start = i;
      let j = i + 3;
      let isBrowserJpeg = false;

      // Walk JPEG markers lightly to check for SOF0 (C0) or SOF2 (C2) vs Lossless SOF3 (C3)
      while (j < len - 1) {
        if (bytes[j] === 0xff) {
          const marker = bytes[j + 1];
          if (marker === 0xc0 || marker === 0xc2) {
            isBrowserJpeg = true;
          } else if (marker === 0xc3) {
            // Lossless JPEG (used inside raw DNG tiles, not renderable in <img>)
            isBrowserJpeg = false;
            break;
          } else if (marker === 0xd9) {
            // EOI found
            const end = j + 2;
            if (isBrowserJpeg && end - start > 1500) {
              candidates.push(bytes.slice(start, end));
            }
            i = end;
            break;
          }
        }
        j++;
      }
      if (j >= len - 1) break;
    }
    i++;
  }

  if (candidates.length === 0) return null;
  // Prefer a medium-to-large preview (25KB-400KB) for sharp contact sheet + lightbox
  const sorted = candidates.sort((a, b) => a.length - b.length);
  const midOrBest =
    sorted.find((c) => c.length >= 35_000 && c.length <= 450_000) ??
    sorted[sorted.length - 1];
  return midOrBest;
}

async function extractPreviewsFromLrdata(
  lrdataFiles: File[],
  auditFiles: SqliteAuditedFile[]
): Promise<Array<{ fileId: string; jpegBytes: Uint8Array }>> {
  // Index all Files by lowercase filename for O(1) lookup
  const fileByName = new Map<string, File>();
  const allPreviewBins: File[] = [];
  let previewsDbFile: File | null = null;
  let rootPixelsDbFile: File | null = null;

  for (const f of lrdataFiles) {
    const lower = f.name.toLowerCase();
    fileByName.set(lower, f);
    if (lower === 'previews.db') previewsDbFile = f;
    else if (lower === 'root-pixels.db') rootPixelsDbFile = f;
    else if (lower.endsWith('.lrprev') || lower.endsWith('.dng')) {
      allPreviewBins.push(f);
    }
  }

  // Build uuid -> digest & imageId -> digest maps from previews.db / root-pixels.db
  const uuidToFiles = new Map<string, File[]>();
  const idToFiles = new Map<string, File[]>();

  // First index preview binaries by UUID prefix or filename tokens
  const indexBinaryFiles = (
    rows: Array<{ uuid: string; imageId: string; digest: string }>
  ) => {
    const digestMap = new Map<string, File>();
    for (const f of allPreviewBins) {
      const lower = f.name.toLowerCase();
      digestMap.set(lower, f);
    }
    for (const r of rows) {
      const uuidLow = r.uuid.toLowerCase();
      const digLow = r.digest.toLowerCase();
      const exactLrprev =
        fileByName.get(`${uuidLow}-${digLow}.lrprev`) ??
        fileByName.get(`${digLow}.lrprev`) ??
        fileByName.get(`${uuidLow}-${digLow}.dng`) ??
        fileByName.get(`${uuidLow}.dng`);

      const matched =
        exactLrprev ??
        allPreviewBins.find((f) => {
          const n = f.name.toLowerCase();
          return (digLow && n.includes(digLow)) || (uuidLow && n.includes(uuidLow));
        });

      if (matched) {
        if (uuidLow) {
          const arr = uuidToFiles.get(uuidLow) ?? [];
          arr.push(matched);
          uuidToFiles.set(uuidLow, arr);
        }
        if (r.imageId) {
          const arr = idToFiles.get(r.imageId) ?? [];
          arr.push(matched);
          idToFiles.set(r.imageId, arr);
        }
      }
    }
  };

  if (previewsDbFile) {
    let db: Database | null = null;
    try {
      db = await openDatabaseFromFile(previewsDbFile);
      const res = db.exec(`SELECT imageId, uuid, digest FROM ImageCacheEntry;`);
      const rows = (res[0]?.values ?? []).map((r) => ({
        imageId: r[0] !== null ? String(r[0]) : '',
        uuid: r[1] ? String(r[1]) : '',
        digest: r[2] ? String(r[2]) : '',
      }));
      indexBinaryFiles(rows);
    } catch {
      // Try fallback matching by UUID directly
    } finally {
      db?.close();
    }
  }

  if (rootPixelsDbFile) {
    let db: Database | null = null;
    try {
      db = await openDatabaseFromFile(rootPixelsDbFile);
      const tablesRes = db.exec(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';`
      );
      for (const row of tablesRes[0]?.values ?? []) {
        const tname = String(row[0]);
        const colsRes = db.exec(`PRAGMA table_info(${quoteIdent(tname)});`);
        const cols = (colsRes[0]?.values ?? []).map((c) => String(c[1]));
        const uuidCol = findColumn(cols, ['uuid', 'id_global', 'imageUuid']);
        const digCol = findColumn(cols, ['digest', 'pyramidId', 'hash']);
        const idCol = findColumn(cols, ['imageId', 'id_local']);
        if (uuidCol || digCol) {
          try {
            const q = `SELECT ${idCol ? quoteIdent(idCol) : "''"}, ${
              uuidCol ? quoteIdent(uuidCol) : "''"
            }, ${digCol ? quoteIdent(digCol) : "''"} FROM ${quoteIdent(tname)};`;
            const res = db.exec(q);
            const rows = (res[0]?.values ?? []).map((r) => ({
              imageId: r[0] !== null ? String(r[0]) : '',
              uuid: r[1] ? String(r[1]) : '',
              digest: r[2] ? String(r[2]) : '',
            }));
            indexBinaryFiles(rows);
          } catch {
            // Skip unreadable table
          }
        }
      }
    } catch {
      // Ignore
    } finally {
      db?.close();
    }
  }

  const results: Array<{ fileId: string; jpegBytes: Uint8Array }> = [];
  const needed = auditFiles.filter(
    (f) => f.lrImageUuids.length > 0 || f.lrImageIds.length > 0
  );

  for (let i = 0; i < needed.length; i++) {
    const item = needed[i];
    if (i % 25 === 0) {
      self.postMessage({
        type: 'PROGRESS',
        message: `Extracting Lightroom previews (${i + 1}/${needed.length})...`,
      });
    }

    let targetFile: File | undefined;
    for (const uuid of item.lrImageUuids) {
      const list = uuidToFiles.get(uuid.toLowerCase());
      if (list && list.length > 0) {
        targetFile = list[0];
        break;
      }
      // Fallback: match filename containing UUID directly inside .lrdata
      const direct = allPreviewBins.find((f) =>
        f.name.toLowerCase().includes(uuid.toLowerCase())
      );
      if (direct) {
        targetFile = direct;
        break;
      }
    }

    if (!targetFile) {
      for (const imgId of item.lrImageIds) {
        const list = idToFiles.get(imgId);
        if (list && list.length > 0) {
          targetFile = list[0];
          break;
        }
      }
    }

    if (!targetFile) continue;

    try {
      const buf = await targetFile.arrayBuffer();
      const jpeg = extractBestBrowserJpeg(new Uint8Array(buf));
      if (jpeg) {
        results.push({ fileId: item.id, jpegBytes: jpeg });
      }
    } catch {
      // Skip unreadable preview file
    }
  }

  return results;
}

async function tryGetFileHandleCaseAware(
  dirHandle: FileSystemDirectoryHandle,
  candidates: string[]
): Promise<FileSystemFileHandle | null> {
  for (const name of candidates) {
    try {
      return await dirHandle.getFileHandle(name);
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function tryGetDirHandleCaseAware(
  dirHandle: FileSystemDirectoryHandle,
  name: string
): Promise<FileSystemDirectoryHandle | null> {
  const tries = [name.toUpperCase(), name.toLowerCase(), name];
  for (const candidate of tries) {
    try {
      return await dirHandle.getDirectoryHandle(candidate);
    } catch {
      // Try next case
    }
  }
  return null;
}

/**
 * Reads ONLY previews.db / root-pixels.db + the exact matching .lrprev / .dng files
 * via FileSystemDirectoryHandle, avoiding any 60,000-file bulk enumeration or upload prompt.
 */
async function extractPreviewsOnDemandFromDirHandle(
  rootHandle: FileSystemDirectoryHandle,
  auditFiles: SqliteAuditedFile[]
): Promise<Array<{ fileId: string; jpegBytes: Uint8Array }>> {
  const uuidToDigests = new Map<string, string[]>();
  const idToUuidDigest = new Map<string, Array<{ uuid: string; digest: string }>>();

  const previewsDbHandle = await tryGetFileHandleCaseAware(rootHandle, [
    'previews.db',
    'Previews.db',
  ]);
  if (previewsDbHandle) {
    let db: Database | null = null;
    try {
      const f = await previewsDbHandle.getFile();
      db = await openDatabaseFromFile(f);
      const res = db.exec(`SELECT imageId, uuid, digest FROM ImageCacheEntry;`);
      for (const r of res[0]?.values ?? []) {
        const imgId = r[0] !== null ? String(r[0]) : '';
        const uuid = r[1] ? String(r[1]) : '';
        const digest = r[2] ? String(r[2]) : '';
        if (uuid && digest) {
          const low = uuid.toLowerCase();
          const list = uuidToDigests.get(low) ?? [];
          list.push(digest);
          uuidToDigests.set(low, list);
        }
        if (imgId && uuid && digest) {
          const list = idToUuidDigest.get(imgId) ?? [];
          list.push({ uuid, digest });
          idToUuidDigest.set(imgId, list);
        }
      }
    } catch {
      // Ignore unreadable previews.db
    } finally {
      db?.close();
    }
  }

  const rootPixelsHandle = await tryGetFileHandleCaseAware(rootHandle, [
    'root-pixels.db',
    'Root-Pixels.db',
  ]);
  if (rootPixelsHandle && uuidToDigests.size === 0) {
    let db: Database | null = null;
    try {
      const f = await rootPixelsHandle.getFile();
      db = await openDatabaseFromFile(f);
      const tablesRes = db.exec(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';`
      );
      for (const row of tablesRes[0]?.values ?? []) {
        const tname = String(row[0]);
        const colsRes = db.exec(`PRAGMA table_info(${quoteIdent(tname)});`);
        const cols = (colsRes[0]?.values ?? []).map((c) => String(c[1]));
        const uuidCol = findColumn(cols, ['uuid', 'id_global', 'imageUuid']);
        const digCol = findColumn(cols, ['digest', 'pyramidId', 'hash']);
        if (uuidCol) {
          try {
            const res = db.exec(
              `SELECT ${quoteIdent(uuidCol)}, ${digCol ? quoteIdent(digCol) : "''"} FROM ${quoteIdent(tname)};`
            );
            for (const r of res[0]?.values ?? []) {
              const uuid = r[0] ? String(r[0]) : '';
              const digest = r[1] ? String(r[1]) : '';
              if (uuid) {
                const low = uuid.toLowerCase();
                const list = uuidToDigests.get(low) ?? [];
                list.push(digest);
                uuidToDigests.set(low, list);
              }
            }
          } catch {
            // Skip unreadable table
          }
        }
      }
    } catch {
      // Ignore
    } finally {
      db?.close();
    }
  }

  const results: Array<{ fileId: string; jpegBytes: Uint8Array }> = [];
  const needed = auditFiles
    .filter((f) => f.lrImageUuids.length > 0 || f.lrImageIds.length > 0)
    .sort((a, b) => {
      const aGap = a.lrStatus !== 'exported' ? 0 : 1;
      const bGap = b.lrStatus !== 'exported' ? 0 : 1;
      return aGap - bGap;
    });

  for (let i = 0; i < needed.length; i++) {
    const item = needed[i];
    if (i % 15 === 0) {
      self.postMessage({
        type: 'PROGRESS',
        message: `Reading needed previews on demand (${i + 1}/${needed.length})...`,
      });
    }

    const candidates: Array<{ uuid: string; digest: string }> = [];
    for (const uuid of item.lrImageUuids) {
      const digests = uuidToDigests.get(uuid.toLowerCase()) ?? [];
      for (const dig of digests) {
        candidates.push({ uuid, digest: dig });
      }
      candidates.push({ uuid, digest: '' });
    }
    for (const imgId of item.lrImageIds) {
      for (const entry of idToUuidDigest.get(imgId) ?? []) {
        candidates.push(entry);
      }
    }

    for (const cand of candidates) {
      if (cand.uuid.length < 4) continue;
      const d1 = await tryGetDirHandleCaseAware(rootHandle, cand.uuid.slice(0, 1));
      if (!d1) continue;
      const d2 = await tryGetDirHandleCaseAware(d1, cand.uuid.slice(0, 4));
      if (!d2) continue;

      const uUpper = cand.uuid.toUpperCase();
      const uLower = cand.uuid.toLowerCase();
      const fileNames: string[] = [];
      if (cand.digest) {
        fileNames.push(
          `${uUpper}-${cand.digest}.lrprev`,
          `${uLower}-${cand.digest}.lrprev`,
          `${cand.uuid}-${cand.digest}.lrprev`,
          `${uUpper}-${cand.digest}.dng`,
          `${uLower}-${cand.digest}.dng`
        );
      }
      fileNames.push(`${uUpper}.dng`, `${uLower}.dng`, `${cand.uuid}.dng`);

      const fileHandle = await tryGetFileHandleCaseAware(d2, fileNames);
      if (!fileHandle) continue;

      try {
        const f = await fileHandle.getFile();
        // Lightroom writes .lrprev pyramids smallest-to-largest; slicing the first 512 KB
        // grabs the thumbnail/medium JPEG without reading multi-MB 1:1 previews.
        const headLen = Math.min(f.size, 512 * 1024);
        const headBuf = await f.slice(0, headLen).arrayBuffer();
        let jpeg = extractBestBrowserJpeg(new Uint8Array(headBuf));
        if (!jpeg && f.size > headLen) {
          const fallbackLen = Math.min(f.size, 4 * 1024 * 1024);
          const fallbackBuf = await f.slice(0, fallbackLen).arrayBuffer();
          jpeg = extractBestBrowserJpeg(new Uint8Array(fallbackBuf));
        }
        if (jpeg) {
          results.push({ fileId: item.id, jpegBytes: jpeg });
          break;
        }
      } catch {
        // Skip unreadable preview
      }
    }
  }

  return results;
}

/**
 * Extracts embedded JPEG previews from a small user-selected roll folder or file selection
 * (slices only the first 4 MB of large TIFF/DNG files for speed).
 */
async function extractScanFilesPreviews(
  files: File[],
  auditFiles: SqliteAuditedFile[]
): Promise<Array<{ fileId: string; jpegBytes: Uint8Array }>> {
  const byFolderFile = new Map<string, SqliteAuditedFile[]>();
  const byFilename = new Map<string, SqliteAuditedFile[]>();

  for (const af of auditFiles) {
    const ffKey = getFolderAndFileKey(af.fullPath, af.filename);
    const list1 = byFolderFile.get(ffKey) ?? [];
    list1.push(af);
    byFolderFile.set(ffKey, list1);

    const fLow = af.filename.toLowerCase();
    const list2 = byFilename.get(fLow) ?? [];
    list2.push(af);
    byFilename.set(fLow, list2);
  }

  const results: Array<{ fileId: string; jpegBytes: Uint8Array }> = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const ffKey = getFolderAndFileKey(rel, file.name);
    const matched = byFolderFile.get(ffKey) ?? byFilename.get(file.name.toLowerCase());
    if (!matched || matched.length === 0) continue;

    if (i % 10 === 0) {
      self.postMessage({
        type: 'PROGRESS',
        message: `Extracting scan thumbnails (${i + 1}/${files.length})...`,
      });
    }

    const lower = file.name.toLowerCase();
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png') || lower.endsWith('.webp')) {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      for (const target of matched) {
        results.push({ fileId: target.id, jpegBytes: bytes.slice() });
      }
      continue;
    }

    // For TIFF/DNG/RAW scans, inspect first 4 MB slice for embedded JPEG preview
    try {
      const sliceLen = Math.min(file.size, 4 * 1024 * 1024);
      const buf = await file.slice(0, sliceLen).arrayBuffer();
      const jpeg = extractBestBrowserJpeg(new Uint8Array(buf));
      if (jpeg) {
        for (const target of matched) {
          results.push({ fileId: target.id, jpegBytes: jpeg.slice() });
        }
      }
    } catch {
      // Skip unreadable file
    }
  }

  return results;
}

type WorkerRequest =
  | { type: 'INSPECT_OFFLINE_DB'; file?: File; files?: File[] }
  | {
      type: 'RUN_AUDIT';
      offlineFile?: File;
      offlineFiles?: File[];
      lrcatFiles: File[];
      options: SqliteAuditOptions;
    }
  | { type: 'LOAD_LRDATA_PREVIEWS'; lrdataFiles: File[]; auditFiles: SqliteAuditedFile[] }
  | {
      type: 'LOAD_LRDATA_HANDLE';
      dirHandle: FileSystemDirectoryHandle;
      auditFiles: SqliteAuditedFile[];
    }
  | { type: 'LOAD_LOCAL_SCAN_PREVIEWS'; files: File[]; auditFiles: SqliteAuditedFile[] };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'INSPECT_OFFLINE_DB') {
    let db: Database | null = null;
    try {
      const targetFiles = msg.files && msg.files.length > 0 ? msg.files : msg.file ? [msg.file] : [];
      if (targetFiles.length === 0) return;

      if (isCsvFile(targetFiles[0])) {
        self.postMessage({
          type: 'PROGRESS',
          message: `Inspecting CSV columns (${targetFiles[0].name})...`,
        });
        const schema = await inspectCsvFiles(targetFiles);
        self.postMessage({ type: 'SCHEMA_RESULT', schema });
      } else {
        self.postMessage({ type: 'PROGRESS', message: `Inspecting ${targetFiles[0].name}...` });
        db = await openDatabaseFromFile(targetFiles[0]);
        const schema = inspectOfflineSchema(db);
        self.postMessage({ type: 'SCHEMA_RESULT', schema });
      }
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err instanceof Error ? err.message : 'Failed to inspect Offline Files source.',
      });
    } finally {
      db?.close();
    }
    return;
  }

  if (msg.type === 'LOAD_LRDATA_PREVIEWS') {
    try {
      self.postMessage({
        type: 'PROGRESS',
        message: 'Reading Lightroom Previews index...',
      });
      const extracted = await extractPreviewsFromLrdata(msg.lrdataFiles, msg.auditFiles);
      const transferables = extracted.map((e) => e.jpegBytes.buffer);
      self.postMessage({ type: 'PREVIEWS_RESULT', previews: extracted }, { transfer: transferables });
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err instanceof Error ? err.message : 'Failed to read .lrdata previews.',
      });
    }
    return;
  }

  if (msg.type === 'LOAD_LRDATA_HANDLE') {
    try {
      self.postMessage({
        type: 'PROGRESS',
        message: 'Opening previews index on demand (no bulk upload)...',
      });
      const extracted = await extractPreviewsOnDemandFromDirHandle(msg.dirHandle, msg.auditFiles);
      const transferables = extracted.map((e) => e.jpegBytes.buffer);
      self.postMessage({ type: 'PREVIEWS_RESULT', previews: extracted }, { transfer: transferables });
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err instanceof Error ? err.message : 'Failed to read .lrdata folder handle.',
      });
    }
    return;
  }

  if (msg.type === 'LOAD_LOCAL_SCAN_PREVIEWS') {
    try {
      self.postMessage({
        type: 'PROGRESS',
        message: `Extracting previews from ${msg.files.length} selected file(s)...`,
      });
      const extracted = await extractScanFilesPreviews(msg.files, msg.auditFiles);
      const transferables = extracted.map((e) => e.jpegBytes.buffer);
      self.postMessage({ type: 'PREVIEWS_RESULT', previews: extracted }, { transfer: transferables });
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err instanceof Error ? err.message : 'Failed to extract scan previews.',
      });
    }
    return;
  }

  if (msg.type === 'RUN_AUDIT') {
    const startMs = performance.now();
    try {
      const byExactNorm = new Map<string, LrRecordAgg>();
      const byFolderFile = new Map<string, LrRecordAgg>();
      const byFolderStem = new Map<string, LrRecordAgg>();
      const byOrigFolderFile = new Map<string, LrRecordAgg>();
      const byFilename = new Map<string, LrRecordAgg>();
      const exportedMasterFolderStems = new Set<string>();
      const exportedMasterMediaFolderStems = new Set<string>();
      const exportedMasterStems = new Set<string>();
      const catalogSummaries: SqliteCatalogSummary[] = [];

      for (let i = 0; i < msg.lrcatFiles.length; i++) {
        const lrcatFile = msg.lrcatFiles[i];
        self.postMessage({
          type: 'PROGRESS',
          message: `Reading Lightroom catalog ${i + 1} of ${msg.lrcatFiles.length}: ${lrcatFile.name}`,
        });

        let catDb: Database | null = null;
        let totalEntries = 0;
        let exportedEntries = 0;
        let errMsg: string | undefined;

        try {
          catDb = await openDatabaseFromFile(lrcatFile);
          const querySql = buildLightroomQuery(catDb);
          const stmt = catDb.prepare(querySql);
          try {
            while (stmt.step()) {
              const row = stmt.get();
              const fullPath = row[0] ? String(row[0]) : '';
              if (!fullPath) continue;
              totalEntries++;
              const filename = row[1] ? String(row[1]) : '';
              const origFilename = row[2] ? String(row[2]) : '';
              const exportSteps = Number(row[3] ?? 0);
              const publishedCount = Number(row[4] ?? 0);
              const exports = exportSteps + publishedCount;
              if (exports > 0) exportedEntries++;

              const importedDate = parseLrDate(row[5]);
              const capDate = parseLrDate(row[6]);
              const imageId = row[7] !== null && row[7] !== undefined ? String(row[7]) : '';
              const imageUuid = row[8] ? String(row[8]) : '';
              const pickFlag = Number(row[9] ?? 0);

              const norm = normalizePath(
                fullPath,
                msg.options.pathAnchor,
                msg.options.folderKeyword
              );
              upsertAgg(
                byExactNorm,
                norm,
                exports,
                importedDate,
                capDate,
                lrcatFile.name,
                fullPath,
                imageId,
                imageUuid,
                pickFlag
              );

              // Multi-tier fallback indices for files imported from Downloads/alternate folders or renamed
              const folderFileKey = getFolderAndFileKey(fullPath, filename);
              upsertAgg(
                byFolderFile,
                folderFileKey,
                exports,
                importedDate,
                capDate,
                lrcatFile.name,
                fullPath,
                imageId,
                imageUuid,
                pickFlag
              );

              const folderStemKey = getFolderAndStemKey(fullPath, filename);
              upsertAgg(
                byFolderStem,
                folderStemKey,
                exports,
                importedDate,
                capDate,
                lrcatFile.name,
                fullPath,
                imageId,
                imageUuid,
                pickFlag
              );

              if (origFilename) {
                const origKey = getFolderAndFileKey(fullPath, origFilename);
                upsertAgg(
                  byOrigFolderFile,
                  origKey,
                  exports,
                  importedDate,
                  capDate,
                  lrcatFile.name,
                  fullPath,
                  imageId,
                  imageUuid,
                  pickFlag
                );
              }

              if (filename) {
                upsertAgg(
                  byFilename,
                  filename.toLowerCase(),
                  exports,
                  importedDate,
                  capDate,
                  lrcatFile.name,
                  fullPath,
                  imageId,
                  imageUuid,
                  pickFlag
                );
              }

              // Track exported non-JPG master files (TIFF/DNG/RAW) to detect duplicate JPG-only folders
              const lrExt = getExtension(filename || fullPath);
              if (exports > 0 && lrExt && !isJpgExt(lrExt)) {
                exportedMasterFolderStems.add(folderStemKey);
                exportedMasterMediaFolderStems.add(getMediaFolderAndStemKey(fullPath, filename));
                exportedMasterStems.add(stripExtension((filename || fullPath).toLowerCase()));
              }
            }
          } finally {
            stmt.free();
          }
        } catch (err) {
          errMsg = err instanceof Error ? err.message : 'Failed to read .lrcat';
        } finally {
          catDb?.close();
          catDb = null;
        }

        catalogSummaries.push({
          filename: lrcatFile.name,
          sizeBytes: lrcatFile.size,
          totalEntries,
          exportedEntries,
          error: errMsg,
        });
      }

      const offlineTargets =
        msg.offlineFiles && msg.offlineFiles.length > 0
          ? msg.offlineFiles
          : msg.offlineFile
          ? [msg.offlineFile]
          : [];
      if (offlineTargets.length === 0) {
        throw new Error('No Offline Files database or CSV export provided.');
      }

      let offlineSchema: OfflineSchemaInfo;
      let totalScannedRows = 0;
      let extractedRows: Array<{
        fullPath: string;
        filename: string;
        sizeBytes: number;
        driveName: string;
        ext: string;
      }> = [];

      if (isCsvFile(offlineTargets[0])) {
        const csvBaseSchema = await inspectCsvFiles(offlineTargets);
        const mapping: OfflineSchemaMapping = {
          ...csvBaseSchema.detected,
          ...(msg.options.schemaOverride ?? {}),
        };
        const csvResult = await extractCsvFiles(
          offlineTargets,
          mapping,
          msg.options,
          (progressMsg) => {
            self.postMessage({ type: 'PROGRESS', message: progressMsg });
          }
        );
        totalScannedRows = csvResult.totalScannedRows;
        offlineSchema = csvResult.offlineSchema;
        extractedRows = csvResult.rows;
      } else {
        const sqliteFile = offlineTargets[0];
        self.postMessage({
          type: 'PROGRESS',
          message: `Scanning Offline Files DB (${sqliteFile.name})...`,
        });

        let offlineDb: Database | null = null;
        try {
          offlineDb = await openDatabaseFromFile(sqliteFile);
          offlineSchema = inspectOfflineSchema(offlineDb);
          const mapping: OfflineSchemaMapping = {
            ...offlineSchema.detected,
            ...(msg.options.schemaOverride ?? {}),
          };
          const dbRes = extractOfflineFiles(offlineDb, mapping, msg.options);
          totalScannedRows = dbRes.totalScannedRows;
          extractedRows = dbRes.rows;
        } finally {
          offlineDb?.close();
          offlineDb = null;
        }
      }

      self.postMessage({
        type: 'PROGRESS',
        message: `Matching ${extractedRows.length} film scans against ${catalogSummaries.length} catalog(s)...`,
      });

      const auditedFiles: SqliteAuditedFile[] = [];
      const rollMap = new Map<string, SqliteRollSummary>();
      const driveMap = new Map<string, SqliteDriveSummary>();
      const exportedOfflineSimilarStems = new Set<string>();
      let exportedCount = 0;
      let importedCount = 0;
      let unimportedCount = 0;
      let smartMatchedCount = 0;
      let rejectedCount = 0;

      for (let i = 0; i < extractedRows.length; i++) {
        const item = extractedRows[i];
        const norm = normalizePath(item.fullPath, msg.options.pathAnchor, msg.options.folderKeyword);
        const { rollName, similarFolderKey, similarFolderLabel, filename } =
          extractRollAndSimilarFolder(
            item.fullPath,
            msg.options.pathAnchor,
            msg.options.folderKeyword
          );

        let match: LrRecordAgg | undefined = byExactNorm.get(norm);
        let matchConfidence: MatchConfidence = match ? 'exact_path' : 'none';

        if (!match && msg.options.smartMatch) {
          const ffKey = getFolderAndFileKey(item.fullPath, filename);
          const fsKey = getFolderAndStemKey(item.fullPath, filename);
          const fOnly = filename.toLowerCase();

          if (byFolderFile.has(ffKey)) {
            match = byFolderFile.get(ffKey);
            matchConfidence = 'folder_filename';
          } else if (byOrigFolderFile.has(ffKey)) {
            match = byOrigFolderFile.get(ffKey);
            matchConfidence = 'original_filename';
          } else if (byFolderStem.has(fsKey)) {
            match = byFolderStem.get(fsKey);
            matchConfidence = 'folder_filename';
          } else if (byFilename.has(fOnly)) {
            const candidate = byFilename.get(fOnly)!;
            // For bare filename fallback, only trust if matched in <= 3 distinct paths or already exported
            if (candidate.matchedPaths.size <= 3 || candidate.exportCount > 0) {
              match = candidate;
              matchConfidence = 'filename_only';
            }
          }

          if (match) {
            smartMatchedCount++;
          }
        }

        const lrStatus = match
          ? match.exportCount > 0
            ? 'exported'
            : 'imported'
          : 'unimported';
        const lrFlag = resolveLrFlag(match);

        if (lrStatus === 'exported') exportedCount++;
        else if (lrStatus === 'imported') importedCount++;
        else unimportedCount++;
        if (lrFlag === 'rejected') rejectedCount++;

        if (lrStatus === 'exported' && !isJpgExt(item.ext)) {
          const stem = stripExtension(filename.toLowerCase());
          exportedOfflineSimilarStems.add(`${similarFolderKey}/${stem}`);
          exportedMasterFolderStems.add(getFolderAndStemKey(item.fullPath, filename));
          exportedMasterMediaFolderStems.add(getMediaFolderAndStemKey(item.fullPath, filename));
          exportedMasterStems.add(stem);
        }

        const matchedPathArr = match ? Array.from(match.matchedPaths) : [];

        auditedFiles.push({
          id: `${i}-${norm}`,
          rollName,
          similarFolderKey,
          similarFolderLabel,
          filename,
          fullPath: item.fullPath,
          normalizedPath: norm,
          driveName: item.driveName,
          ext: item.ext,
          sizeBytes: item.sizeBytes,
          lrStatus,
          lrFlag,
          isJpgDupOfExportedTiff: false,
          exportCount: match ? match.exportCount : 0,
          dateImported: match?.dateImported ?? null,
          captureDate: match?.captureDate ?? null,
          matchedCatalogs: match ? Array.from(match.catalogs) : [],
          matchConfidence,
          lrMatchedPath: matchedPathArr[0] ?? null,
          lrImageIds: match ? Array.from(match.imageIds) : [],
          lrImageUuids: match ? Array.from(match.imageUuids) : [],
        });

        const rollAgg = rollMap.get(rollName) ?? {
          rollName,
          total: 0,
          exported: 0,
          imported: 0,
          unimported: 0,
        };
        rollAgg.total++;
        if (lrStatus === 'exported') rollAgg.exported++;
        else if (lrStatus === 'imported') rollAgg.imported++;
        else rollAgg.unimported++;
        rollMap.set(rollName, rollAgg);

        const driveAgg = driveMap.get(item.driveName) ?? {
          driveName: item.driveName,
          total: 0,
          exported: 0,
          imported: 0,
          unimported: 0,
        };
        driveAgg.total++;
        if (lrStatus === 'exported') driveAgg.exported++;
        else if (lrStatus === 'imported') driveAgg.imported++;
        else driveAgg.unimported++;
        driveMap.set(item.driveName, driveAgg);
      }

      // Second pass: mark any JPG that duplicates an already-exported TIFF/RAW file
      let jpgDupCount = 0;
      for (const af of auditedFiles) {
        if (!isJpgExt(af.ext)) continue;
        const stem = stripExtension(af.filename.toLowerCase());
        const folderStemKey = getFolderAndStemKey(af.fullPath, af.filename);
        const mediaFolderStemKey = getMediaFolderAndStemKey(af.fullPath, af.filename);
        const isSpecificNamedStem = stem.length >= 7 && !/^\d+$/.test(stem);

        if (
          exportedMasterFolderStems.has(folderStemKey) ||
          exportedMasterMediaFolderStems.has(mediaFolderStemKey) ||
          exportedOfflineSimilarStems.has(`${af.similarFolderKey}/${stem}`) ||
          (isSpecificNamedStem && exportedMasterStems.has(stem))
        ) {
          af.isJpgDupOfExportedTiff = true;
          jpgDupCount++;
        }
      }

      const rolls = Array.from(rollMap.values()).sort((a, b) =>
        b.rollName.localeCompare(a.rollName)
      );
      const drives = Array.from(driveMap.values()).sort((a, b) => b.total - a.total);

      const result: SqliteAuditResult = {
        files: auditedFiles,
        rolls,
        drives,
        catalogs: catalogSummaries,
        offlineSchema,
        stats: {
          totalScannedRows: totalScannedRows,
          matchingFilmFiles: auditedFiles.length,
          exported: exportedCount,
          imported: importedCount,
          unimported: unimportedCount,
          smartMatchedCount,
          rejectedCount,
          jpgDupCount,
          durationMs: Math.round(performance.now() - startMs),
        },
      };

      self.postMessage({ type: 'AUDIT_RESULT', result });
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err instanceof Error ? err.message : 'Local SQLite analysis failed.',
      });
    }
  }
};

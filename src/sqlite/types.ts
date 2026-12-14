export type LrStatus = 'exported' | 'imported' | 'unimported';

export type LrPickFlag = 'picked' | 'unflagged' | 'rejected' | 'unknown';

export type MatchConfidence =
  | 'exact_path'
  | 'folder_filename'
  | 'original_filename'
  | 'filename_only'
  | 'none';

export type OfflineSchemaStrategy = 'flat_path' | 'folder_join' | 'parent_tree' | 'csv_rows';

export interface TableColumnInfo {
  name: string;
  type: string;
}

export interface TableSchemaInfo {
  name: string;
  columns: TableColumnInfo[];
  rowCount: number;
}

export interface OfflineSchemaMapping {
  strategy: OfflineSchemaStrategy;
  tableName: string;
  pathCol: string;
  nameCol: string;
  sizeCol: string;
  extCol: string;
  volumeCol: string;
  volumeIdCol: string;
  volumeTable: string;
  volumeTableIdCol: string;
  volumeTableNameCol: string;
  idCol: string;
  parentIdCol: string;
  folderTable: string;
  folderIdCol: string;
  folderPathCol: string;
  isDirCol: string;
}

export interface OfflineSchemaInfo {
  sourceKind?: 'sqlite' | 'csv';
  fileCount?: number;
  tables: TableSchemaInfo[];
  detected: OfflineSchemaMapping;
  samplePaths: string[];
}

export interface SqliteAuditOptions {
  folderKeyword: string;
  pathAnchor: string;
  extensions: string[];
  smartMatch: boolean;
  schemaOverride?: Partial<OfflineSchemaMapping>;
}

export interface SqliteAuditedFile {
  id: string;
  rollName: string;
  similarFolderKey: string;
  similarFolderLabel: string;
  filename: string;
  fullPath: string;
  normalizedPath: string;
  driveName: string;
  ext: string;
  sizeBytes: number;
  lrStatus: LrStatus;
  lrFlag: LrPickFlag;
  isJpgDupOfExportedTiff: boolean;
  exportCount: number;
  dateImported: string | null; // YYYY-MM-DD
  captureDate: string | null; // YYYY-MM-DD
  matchedCatalogs: string[];
  matchConfidence: MatchConfidence;
  lrMatchedPath: string | null;
  lrImageIds: string[];
  lrImageUuids: string[];
}

export interface SqliteRollSummary {
  rollName: string;
  total: number;
  exported: number;
  imported: number;
  unimported: number;
}

export interface SqliteDriveSummary {
  driveName: string;
  total: number;
  exported: number;
  imported: number;
  unimported: number;
}

export interface SqliteCatalogSummary {
  filename: string;
  sizeBytes: number;
  totalEntries: number;
  exportedEntries: number;
  error?: string;
}

export interface SqliteAuditResult {
  files: SqliteAuditedFile[];
  rolls: SqliteRollSummary[];
  drives: SqliteDriveSummary[];
  catalogs: SqliteCatalogSummary[];
  offlineSchema: OfflineSchemaInfo;
  stats: {
    totalScannedRows: number;
    matchingFilmFiles: number;
    exported: number;
    imported: number;
    unimported: number;
    smartMatchedCount: number;
    rejectedCount: number;
    jpgDupCount: number;
    durationMs: number;
  };
}

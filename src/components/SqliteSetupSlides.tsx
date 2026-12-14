import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
} from 'lucide-react';
import type {
  OfflineSchemaInfo,
  OfflineSchemaMapping,
  OfflineSchemaStrategy,
  SqliteAuditOptions,
} from '../sqlite/types';

interface SqliteSetupSlidesProps {
  slide: number;
  setSlide: (s: number) => void;
  offlineFiles: File[];
  onSelectOfflineFiles: (files: File[]) => void;
  onAddOfflineCsvFiles: (files: File[]) => void;
  onRemoveOfflineFile: (index: number) => void;
  lrcatFiles: File[];
  onAddLrcatFiles: (files: File[]) => void;
  onRemoveLrcatFile: (index: number) => void;
  inspectingSchema: boolean;
  offlineSchema: OfflineSchemaInfo | null;
  schemaOverride: Partial<OfflineSchemaMapping>;
  setSchemaOverride: (override: Partial<OfflineSchemaMapping>) => void;
  options: SqliteAuditOptions;
  setOptions: (opts: SqliteAuditOptions) => void;
  runningAudit: boolean;
  hasPriorResult: boolean;
  progressText: string;
  workerError: string | null;
  onRunAudit: () => void;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx >= 2 ? 1 : 0)} ${units[idx]}`;
}

function isCsvFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt');
}

export function SqliteSetupSlides({
  slide,
  offlineFiles,
  onSelectOfflineFiles,
  onAddOfflineCsvFiles,
  onRemoveOfflineFile,
  lrcatFiles,
  onAddLrcatFiles,
  onRemoveLrcatFile,
  inspectingSchema,
  offlineSchema,
  schemaOverride,
  setSchemaOverride,
  options,
  setOptions,
  runningAudit,
  hasPriorResult,
  progressText,
  workerError,
  onRunAudit,
}: SqliteSetupSlidesProps) {
  const [showMapping, setShowMapping] = useState(false);

  const effectiveMapping: OfflineSchemaMapping | null = offlineSchema
    ? { ...offlineSchema.detected, ...schemaOverride }
    : null;

  const selectedTableObj =
    offlineSchema?.tables.find((t) => t.name === effectiveMapping?.tableName) ?? null;

  const usingCsv = offlineFiles.length > 0 && isCsvFilename(offlineFiles[0].name);

  const warnings: string[] = [];
  if (slide === 0) {
    if (offlineFiles.length === 0) {
      warnings.push('Select an Offline Files CSV export (.csv / multiple per-drive .csv) or .sqlite database.');
    } else if (!usingCsv && offlineFiles[0].size > 1.4 * 1024 * 1024 * 1024) {
      warnings.push(
        'Offline Files SQLite DB is over 1.4 GB. Export as CSV from Offline Files for streaming support without WebAssembly memory limits.'
      );
    }
    if (lrcatFiles.length === 0) {
      warnings.push('Select at least 1 Lightroom Classic (.lrcat) catalog file.');
    }
    if (
      offlineSchema &&
      effectiveMapping &&
      (effectiveMapping.strategy === 'flat_path' || effectiveMapping.strategy === 'csv_rows') &&
      !effectiveMapping.pathCol
    ) {
      warnings.push(
        'Could not auto-detect a file path column. Expand Schema Mapping below to pick your path/folder column manually.'
      );
    }
  } else if (slide === 1) {
    if (!options.folderKeyword.trim()) {
      warnings.push('Folder filter is empty — every matching extension across all volumes will be scanned.');
    }
    if (!options.pathAnchor.trim()) {
      warnings.push('Path Anchor is blank — full paths must match identically between Offline Files and .lrcat.');
    }
    if (options.extensions.length === 0) {
      warnings.push('Select at least one file extension (such as .tif / .tiff).');
    }
  }

  function toggleExtensionGroup(exts: string[]) {
    const lowerSet = new Set(options.extensions.map((e) => e.toLowerCase()));
    const allPresent = exts.every((e) => lowerSet.has(e.toLowerCase()));
    if (allPresent) {
      setOptions({
        ...options,
        extensions: options.extensions.filter(
          (e) => !exts.some((target) => target.toLowerCase() === e.toLowerCase())
        ),
      });
    } else {
      const merged = new Set([...options.extensions, ...exts]);
      setOptions({ ...options, extensions: Array.from(merged) });
    }
  }

  const hasTiff = options.extensions.some((e) => e === '.tif' || e === '.tiff');
  const hasDng = options.extensions.includes('.dng');
  const hasRaw = options.extensions.includes('.cr2');
  const hasJpg = options.extensions.some((e) => e === '.jpg' || e === '.jpeg');

  return (
    <div className="space-y-4">
      {/* Local-only assurance + warnings */}
      {workerError && (
        <div className="flex items-start gap-2 p-2.5 rounded border border-[#DC2626]/40 bg-[#FEE2E2]/60 dark:bg-[#450A0A]/40 text-[#991B1B] dark:text-[#FCA5A5] text-[11px]">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{workerError}</span>
        </div>
      )}

      {warnings.length > 0 ? (
        <div className="space-y-1.5">
          {warnings.map((msg, i) => (
            <div
              key={i}
              className="flex items-start gap-2 p-2.5 rounded border border-[#F59E0B]/40 bg-[#FEF3C7]/60 dark:bg-[#451A03]/40 text-[#92400E] dark:text-[#FCD34D] text-[11px]"
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{msg}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex items-center gap-2 p-2.5 rounded border border-[#16A34A]/30 bg-[#DCFCE7]/50 dark:bg-[#052E16]/40 text-[#166534] dark:text-[#86EFAC] text-[11px]">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>
            {slide === 0
              ? 'Local Offline Files & Lightroom catalogs ready for cross-reference.'
              : 'Filter configuration ready to run locally in your browser.'}
          </span>
        </div>
      )}

      {/* Slide 0: File Pickers */}
      {slide === 0 && (
        <div className="space-y-4">
          <p className="text-[11px] text-[#575653] dark:text-[#969590]">
            Runs 100% locally in your browser—supports Offline Files <code className="font-mono">.csv</code>{' '}
            exports (streamed in chunks) or <code className="font-mono">.sqlite</code> databases with zero uploads.
          </p>

          {/* 1. Offline Files CSV Export(s) or SQLite DB */}
          <div className="p-3.5 rounded border border-[#D8D8D4] dark:border-[#2C2C29] bg-[#F6F6F4] dark:bg-[#0D0D0C] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Database className="w-3.5 h-3.5 text-[#D95D24]" aria-hidden="true" />
                <span className="text-[11px] font-medium">
                  1. Offline Files Source (.csv export(s) or .sqlite / .db)
                </span>
              </div>
              <div className="flex items-center gap-2.5">
                {usingCsv && (
                  <label className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded cursor-pointer">
                    <Plus className="w-3 h-3" aria-hidden="true" />
                    <span>Add .csv</span>
                    <input
                      type="file"
                      multiple
                      accept=".csv,.tsv,.txt"
                      className="sr-only"
                      onChange={(e) => {
                        const list = Array.from(e.target.files ?? []);
                        if (list.length > 0) onAddOfflineCsvFiles(list);
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
                {offlineFiles.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onSelectOfflineFiles([])}
                    className="text-[11px] text-[#6B6A66] hover:text-[#B91C1C] cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {offlineFiles.length === 0 ? (
              <label className="flex items-center justify-between gap-3 px-3 py-2 bg-white dark:bg-[#161614] border border-dashed border-[#C7C6C2] dark:border-[#3A3A36] rounded cursor-pointer hover:border-[#D95D24] transition-colors">
                <span className="font-mono text-[11px] truncate text-[#575653] dark:text-[#C7C6C2]">
                  Choose Offline Files .csv export(s) or .sqlite database...
                </span>
                <span className="px-2 py-0.5 text-[10px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded shrink-0">
                  Browse
                </span>
                <input
                  type="file"
                  multiple
                  accept=".csv,.tsv,.txt,.sqlite,.sqlite3,.db,.db3"
                  className="sr-only"
                  onChange={(e) => {
                    const list = Array.from(e.target.files ?? []);
                    if (list.length > 0) {
                      const csvs = list.filter((f) => isCsvFilename(f.name));
                      onSelectOfflineFiles(csvs.length > 0 ? csvs : [list[0]]);
                    }
                    e.target.value = '';
                  }}
                />
              </label>
            ) : usingCsv ? (
              <div className="divide-y divide-[#E5E5E2] dark:divide-[#242422] bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#242422] rounded">
                {offlineFiles.map((file, idx) => (
                  <div
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between gap-3 px-3 py-1.5 text-[11px]"
                  >
                    <span className="font-mono truncate">{file.name}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#969590]">
                        {formatBytes(file.size)}
                      </span>
                      <button
                        type="button"
                        onClick={() => onRemoveOfflineFile(idx)}
                        aria-label={`Remove ${file.name}`}
                        className="p-0.5 text-[#6B6A66] hover:text-[#B91C1C] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <label className="flex items-center justify-between gap-3 px-3 py-2 bg-white dark:bg-[#161614] border border-dashed border-[#C7C6C2] dark:border-[#3A3A36] rounded cursor-pointer hover:border-[#D95D24] transition-colors">
                <span className="font-mono text-[11px] truncate text-[#575653] dark:text-[#C7C6C2]">
                  {offlineFiles[0].name} ({formatBytes(offlineFiles[0].size)})
                </span>
                <span className="px-2 py-0.5 text-[10px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded shrink-0">
                  Replace
                </span>
                <input
                  type="file"
                  multiple
                  accept=".csv,.tsv,.txt,.sqlite,.sqlite3,.db,.db3"
                  className="sr-only"
                  onChange={(e) => {
                    const list = Array.from(e.target.files ?? []);
                    if (list.length > 0) {
                      const csvs = list.filter((f) => isCsvFilename(f.name));
                      onSelectOfflineFiles(csvs.length > 0 ? csvs : [list[0]]);
                    }
                    e.target.value = '';
                  }}
                />
              </label>
            )}

            {inspectingSchema && (
              <div className="text-[11px] font-mono text-[#6B6A66] dark:text-[#969590]">
                Inspecting columns...
              </div>
            )}

            {offlineSchema && effectiveMapping && (
              <div className="space-y-2 pt-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-mono text-[#575653] dark:text-[#C7C6C2]">
                    {usingCsv ? 'Source:' : 'Table:'}{' '}
                    <strong className="text-[#181816] dark:text-white">{effectiveMapping.tableName}</strong>{' '}
                    ({usingCsv ? '~' : ''}
                    {selectedTableObj?.rowCount.toLocaleString() ?? 0} rows) ·{' '}
                    <span>{effectiveMapping.strategy}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowMapping((s) => !s)}
                    className="inline-flex items-center gap-1 text-[11px] text-[#D95D24] hover:underline cursor-pointer"
                  >
                    <Settings2 className="w-3 h-3" aria-hidden="true" />
                    <span>{showMapping ? 'Hide Column Mapping' : 'Adjust Column Mapping'}</span>
                  </button>
                </div>

                {offlineSchema.samplePaths.length > 0 && (
                  <div className="text-[10px] font-mono text-[#6B6A66] dark:text-[#8E8D89] truncate">
                    Sample: {offlineSchema.samplePaths[0]}
                  </div>
                )}

                {showMapping && (
                  <div className="p-3 rounded bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#242422] grid grid-cols-2 gap-2.5 text-[11px]">
                    {!usingCsv && (
                      <div>
                        <label className="block text-[10px] text-[#6B6A66] mb-1">Files Table</label>
                        <select
                          value={effectiveMapping.tableName}
                          onChange={(e) => {
                            const tbl = offlineSchema.tables.find((t) => t.name === e.target.value);
                            setSchemaOverride({
                              ...schemaOverride,
                              tableName: e.target.value,
                              pathCol:
                                tbl?.columns.find((c) => /path/i.test(c.name))?.name ??
                                effectiveMapping.pathCol,
                            });
                          }}
                          className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                        >
                          {offlineSchema.tables.map((t) => (
                            <option key={t.name} value={t.name}>
                              {t.name} ({t.rowCount.toLocaleString()})
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div>
                      <label className="block text-[10px] text-[#6B6A66] mb-1">Layout Strategy</label>
                      <select
                        value={effectiveMapping.strategy}
                        onChange={(e) =>
                          setSchemaOverride({
                            ...schemaOverride,
                            strategy: e.target.value as OfflineSchemaStrategy,
                          })
                        }
                        className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                      >
                        <option value="csv_rows">csv_rows (CSV/TSV columns)</option>
                        <option value="flat_path">flat_path (path column)</option>
                        <option value="folder_join">folder_join (folders table)</option>
                        <option value="parent_tree">parent_tree (id + parent_id)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[10px] text-[#6B6A66] mb-1">
                        Path / Folder Column
                      </label>
                      <select
                        value={effectiveMapping.pathCol}
                        onChange={(e) =>
                          setSchemaOverride({ ...schemaOverride, pathCol: e.target.value })
                        }
                        className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                      >
                        <option value="">(none)</option>
                        {(selectedTableObj?.columns ?? []).map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-[10px] text-[#6B6A66] mb-1">Filename Column</label>
                      <select
                        value={effectiveMapping.nameCol}
                        onChange={(e) =>
                          setSchemaOverride({ ...schemaOverride, nameCol: e.target.value })
                        }
                        className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                      >
                        <option value="">(derive from path)</option>
                        {(selectedTableObj?.columns ?? []).map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-[10px] text-[#6B6A66] mb-1">Size Column</label>
                      <select
                        value={effectiveMapping.sizeCol}
                        onChange={(e) =>
                          setSchemaOverride({ ...schemaOverride, sizeCol: e.target.value })
                        }
                        className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                      >
                        <option value="">(none)</option>
                        {(selectedTableObj?.columns ?? []).map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    {!usingCsv && (
                      <div>
                        <label className="block text-[10px] text-[#6B6A66] mb-1">
                          Parent ID Column
                        </label>
                        <select
                          value={effectiveMapping.parentIdCol}
                          onChange={(e) =>
                            setSchemaOverride({ ...schemaOverride, parentIdCol: e.target.value })
                          }
                          className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                        >
                          <option value="">(none)</option>
                          {(selectedTableObj?.columns ?? []).map((c) => (
                            <option key={c.name} value={c.name}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div>
                      <label className="block text-[10px] text-[#6B6A66] mb-1">
                        Drive / Volume Column
                      </label>
                      <select
                        value={effectiveMapping.volumeCol}
                        onChange={(e) =>
                          setSchemaOverride({ ...schemaOverride, volumeCol: e.target.value })
                        }
                        className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                      >
                        <option value="">(derive from path / filename)</option>
                        {(selectedTableObj?.columns ?? []).map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-[10px] text-[#6B6A66] mb-1">
                        Kind / Is Folder Column
                      </label>
                      <select
                        value={effectiveMapping.isDirCol}
                        onChange={(e) =>
                          setSchemaOverride({ ...schemaOverride, isDirCol: e.target.value })
                        }
                        className="w-full px-2 py-1 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                      >
                        <option value="">(none)</option>
                        {(selectedTableObj?.columns ?? []).map((c) => (
                          <option key={c.name} value={c.name}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2. Multiple Lightroom Classic .lrcat Catalogs */}
          <div className="p-3.5 rounded border border-[#D8D8D4] dark:border-[#2C2C29] bg-[#F6F6F4] dark:bg-[#0D0D0C] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FileSpreadsheet className="w-3.5 h-3.5 text-[#D95D24]" aria-hidden="true" />
                <span className="text-[11px] font-medium">
                  2. Lightroom Classic Catalogs (.lrcat — select multiple)
                </span>
              </div>
              <label className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded cursor-pointer">
                <Plus className="w-3 h-3" aria-hidden="true" />
                <span>Add .lrcat</span>
                <input
                  type="file"
                  multiple
                  accept=".lrcat,.db,.sqlite"
                  className="sr-only"
                  onChange={(e) => {
                    const list = Array.from(e.target.files ?? []);
                    if (list.length > 0) onAddLrcatFiles(list);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>

            {lrcatFiles.length === 0 ? (
              <label className="block px-3 py-3 text-center bg-white dark:bg-[#161614] border border-dashed border-[#C7C6C2] dark:border-[#3A3A36] rounded text-[11px] text-[#6B6A66] dark:text-[#969590] cursor-pointer hover:border-[#D95D24]">
                Drop or browse one or more <code className="font-mono">.lrcat</code> files (read
                sequentially so exports across multiple catalogs combine)
                <input
                  type="file"
                  multiple
                  accept=".lrcat,.db,.sqlite"
                  className="sr-only"
                  onChange={(e) => {
                    const list = Array.from(e.target.files ?? []);
                    if (list.length > 0) onAddLrcatFiles(list);
                    e.target.value = '';
                  }}
                />
              </label>
            ) : (
              <div className="divide-y divide-[#E5E5E2] dark:divide-[#242422] bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#242422] rounded">
                {lrcatFiles.map((file, idx) => (
                  <div
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between gap-3 px-3 py-1.5 text-[11px]"
                  >
                    <span className="font-mono truncate">{file.name}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#969590]">
                        {formatBytes(file.size)}
                      </span>
                      <button
                        type="button"
                        onClick={() => onRemoveLrcatFile(idx)}
                        aria-label={`Remove ${file.name}`}
                        className="p-0.5 text-[#6B6A66] hover:text-[#B91C1C] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Direct Re-scan action when updating catalogs in Redo Setup */}
          {hasPriorResult && offlineFiles.length > 0 && lrcatFiles.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded border border-[#D95D24]/35 bg-[#D95D24]/5">
              <div className="text-[11px] text-[#575653] dark:text-[#C7C6C2]">
                Catalog list updated? Re-scan all {lrcatFiles.length} catalog
                {lrcatFiles.length === 1 ? '' : 's'} against{' '}
                <code className="font-mono">
                  {offlineFiles.length === 1
                    ? offlineFiles[0].name
                    : `${offlineFiles.length} CSV files`}
                </code>{' '}
                now.
              </div>
              <button
                type="button"
                disabled={runningAudit}
                onClick={onRunAudit}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium bg-[#D95D24] text-white rounded hover:opacity-90 disabled:opacity-40 cursor-pointer shrink-0"
              >
                <RefreshCw
                  className={`w-3 h-3 ${runningAudit ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{runningAudit ? 'Re-scanning...' : 'Re-scan Catalogs Now'}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Slide 1: Filters & Run */}
      {slide === 1 && (
        <div className="space-y-3.5">
          <div>
            <label className="block text-[11px] font-medium mb-1">
              Film Folder Keyword (parent folder must match, e.g. FILM)
            </label>
            <input
              type="text"
              value={options.folderKeyword}
              onChange={(e) => setOptions({ ...options, folderKeyword: e.target.value })}
              placeholder="FILM"
              className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium mb-1">
              Shared Path Anchor (stripped from Offline Files &amp; .lrcat paths before matching)
            </label>
            <input
              type="text"
              value={options.pathAnchor}
              onChange={(e) => setOptions({ ...options, pathAnchor: e.target.value })}
              placeholder="YMP 2026/FILM/"
              className="w-full px-2.5 py-1.5 font-mono text-[11px] bg-[#F6F6F4] dark:bg-[#0D0D0C] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
            />
          </div>

          <div>
            <div className="text-[11px] font-medium mb-1.5">File Extensions to Audit</div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => toggleExtensionGroup(['.tif', '.tiff'])}
                className={`px-2.5 py-1 text-[11px] font-mono rounded border cursor-pointer ${
                  hasTiff
                    ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] border-transparent'
                    : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#6B6A66] dark:text-[#969590]'
                }`}
              >
                .tif / .tiff
              </button>
              <button
                type="button"
                onClick={() => toggleExtensionGroup(['.dng'])}
                className={`px-2.5 py-1 text-[11px] font-mono rounded border cursor-pointer ${
                  hasDng
                    ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] border-transparent'
                    : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#6B6A66] dark:text-[#969590]'
                }`}
              >
                .dng
              </button>
              <button
                type="button"
                onClick={() =>
                  toggleExtensionGroup(['.cr2', '.cr3', '.nef', '.arw', '.raf', '.orf', '.rw2'])
                }
                className={`px-2.5 py-1 text-[11px] font-mono rounded border cursor-pointer ${
                  hasRaw
                    ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] border-transparent'
                    : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#6B6A66] dark:text-[#969590]'
                }`}
              >
                RAW (.cr2/.nef/.arw/.raf)
              </button>
              <button
                type="button"
                onClick={() => toggleExtensionGroup(['.jpg', '.jpeg'])}
                className={`px-2.5 py-1 text-[11px] font-mono rounded border cursor-pointer ${
                  hasJpg
                    ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] border-transparent'
                    : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#6B6A66] dark:text-[#969590]'
                }`}
              >
                .jpg / .jpeg
              </button>
            </div>
          </div>

          {/* Smart Duplicate & Cross-Folder Matching */}
          <label className="flex items-start gap-2.5 p-3 rounded border border-[#D8D8D4] dark:border-[#2C2C29] bg-[#F6F6F4] dark:bg-[#0D0D0C] cursor-pointer">
            <input
              type="checkbox"
              checked={options.smartMatch}
              onChange={(e) => setOptions({ ...options, smartMatch: e.target.checked })}
              className="mt-0.5 accent-[#D95D24]"
            />
            <div className="space-y-0.5">
              <div className="text-[11px] font-medium">
                Smart Duplicate &amp; Cross-Folder Matching
              </div>
              <p className="text-[10px] text-[#6B6A66] dark:text-[#969590] leading-relaxed">
                Matches scans imported from alternate folders (e.g.{' '}
                <code className="font-mono">/Downloads/.../9</code>), renamed in Lightroom (
                <code className="font-mono">originalFilename</code>), or exported via Virtual Copies so
                already-delivered photos aren&apos;t falsely flagged.
              </p>
            </div>
          </label>

          {runningAudit && (
            <div className="p-3 rounded border border-[#D95D24]/30 bg-[#D95D24]/10 text-[11px] font-mono text-[#181816] dark:text-[#ECECE8]">
              {progressText || 'Analyzing local files...'}
            </div>
          )}

          <div className="pt-1">
            <button
              type="button"
              disabled={offlineFiles.length === 0 || lrcatFiles.length === 0 || options.extensions.length === 0 || runningAudit}
              onClick={onRunAudit}
              className="px-4 py-2 text-xs font-medium bg-[#D95D24] text-white rounded hover:opacity-90 disabled:opacity-40 cursor-pointer"
            >
              {runningAudit ? 'Analyzing Local Files...' : 'Run Local Audit'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

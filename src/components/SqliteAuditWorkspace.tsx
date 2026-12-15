import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  Check,
  CheckCheck,
  ChevronDown,
  Database,
  Download,
  EyeOff,
  Film,
  Flag,
  FolderGit2,
  HardDrive,
  Image as ImageIcon,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type {
  LrPickFlag,
  LrStatus,
  MatchConfidence,
  SqliteAuditedFile,
  SqliteAuditResult,
} from '../sqlite/types';
import { formatBytes } from './SqliteSetupSlides';

export type SqliteFilterMode = 'all' | 'unexported' | 'unimported' | 'imported' | 'exported';
type FlagFilterMode = 'exclude_rejected' | 'unflagged' | 'picked' | 'rejected' | 'all';
type DatePreset = 'any' | 'has_date' | 'no_date' | '30d' | '90d' | '2026' | '2025' | 'custom';

interface FolderBundle {
  key: string;
  label: string;
  files: SqliteAuditedFile[];
  drives: string[];
  total: number;
  exported: number;
  imported: number;
  unimported: number;
  checked: number;
  needsEdit: number;
  remainingGaps: number;
  latestImportedDate: string | null;
  verdict:
    | 'all_unimported'
    | 'all_unexported'
    | 'partial'
    | 'all_exported'
    | 'confirmed_exported';
}

interface SqliteAuditWorkspaceProps {
  result: SqliteAuditResult | null;
  filterModes: SqliteFilterMode[];
  onToggleFilterMode: (mode: SqliteFilterMode, forceMulti?: boolean) => void;
  onResetStatusFilters: () => void;
  onOpenSetup: () => void;
  canRescanNow: boolean;
  runningAudit: boolean;
  progressText: string;
  onAddCatalogsAndRescan: (files: File[]) => void;
  onRescanNow: () => void;
  onLoadScanFiles: (files: File[]) => void;
  onLinkLrdataOnDemand: () => void;
  supportsDirPicker: boolean;
  thumbnails: Record<string, string>;
  loadingPreviews: boolean;
  previewNotice: string | null;
  onClearPreviewNotice: () => void;
  checkedPaths: Set<string>;
  onToggleCheckPath: (normalizedPath: string) => void;
  onSetCheckPaths: (normalizedPaths: string[], checked: boolean) => void;
  onClearCheckedPaths: () => void;
  needsEditPaths: Set<string>;
  onToggleNeedsEditPath: (normalizedPath: string) => void;
  onSetNeedsEditPaths: (normalizedPaths: string[], needsEdit: boolean) => void;
}

function flagLabel(flag: LrPickFlag): string {
  if (flag === 'picked') return 'Picked';
  if (flag === 'rejected') return 'Rejected (Bad)';
  if (flag === 'unflagged') return 'Unflagged';
  return '—';
}

function statusLabel(status: LrStatus): string {
  if (status === 'exported') return 'Exported';
  if (status === 'imported') return 'Imported (Never Exported)';
  return 'Unimported';
}

function statusClass(status: LrStatus): string {
  if (status === 'exported') return 'text-[#15803D] dark:text-[#4ADE80]';
  if (status === 'imported') return 'text-[#B45309] dark:text-[#FBBF24]';
  return 'text-[#B91C1C] dark:text-[#F87171] font-medium';
}

function matchConfidenceLabel(c: MatchConfidence): string {
  switch (c) {
    case 'exact_path':
      return 'Exact Path';
    case 'folder_filename':
      return 'Folder + Filename (Smart)';
    case 'original_filename':
      return 'Original Filename (Smart)';
    case 'filename_only':
      return 'Filename Only (Smart)';
    default:
      return 'Unmatched';
  }
}

function verdictInfo(verdict: FolderBundle['verdict']): { label: string; cls: string } {
  switch (verdict) {
    case 'all_unimported':
      return {
        label: 'Whole folder unimported',
        cls: 'text-[#B91C1C] dark:text-[#F87171] font-medium',
      };
    case 'all_unexported':
      return {
        label: 'Whole folder never exported',
        cls: 'text-[#B45309] dark:text-[#FBBF24] font-medium',
      };
    case 'partial':
      return {
        label: 'Partial gaps in folder',
        cls: 'text-[#D95D24] font-medium',
      };
    case 'all_exported':
      return {
        label: 'Whole folder exported',
        cls: 'text-[#15803D] dark:text-[#4ADE80]',
      };
    case 'confirmed_exported':
      return {
        label: 'Confirmed exported (checked)',
        cls: 'text-[#15803D] dark:text-[#4ADE80] font-medium',
      };
  }
}

export function SqliteAuditWorkspace({
  result,
  filterModes,
  onToggleFilterMode,
  onResetStatusFilters,
  onOpenSetup,
  canRescanNow,
  runningAudit,
  progressText,
  onAddCatalogsAndRescan,
  onRescanNow,
  onLoadScanFiles,
  onLinkLrdataOnDemand,
  supportsDirPicker,
  thumbnails,
  loadingPreviews,
  previewNotice,
  onClearPreviewNotice,
  checkedPaths,
  onToggleCheckPath,
  onSetCheckPaths,
  onClearCheckedPaths,
  needsEditPaths,
  onToggleNeedsEditPath,
  onSetNeedsEditPaths,
}: SqliteAuditWorkspaceProps) {
  const [selectedRoll, setSelectedRoll] = useState<string>('all');
  const [selectedDrive, setSelectedDrive] = useState<string>('all');
  const [unexportedOnly, setUnexportedOnly] = useState<boolean>(false);
  const [needsEditOnly, setNeedsEditOnly] = useState<boolean>(false);
  const [hideChecked, setHideChecked] = useState<boolean>(false);
  const [flagFilter, setFlagFilter] = useState<FlagFilterMode>('exclude_rejected');
  const [skipJpgDuplicates, setSkipJpgDuplicates] = useState<boolean>(true);
  const [groupSimilarFolders, setGroupSimilarFolders] = useState<boolean>(false);
  const [focusedBundleKey, setFocusedBundleKey] = useState<string | null>(null);
  const [datePreset, setDatePreset] = useState<DatePreset>('any');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [visibleLimit, setVisibleLimit] = useState<number>(120);
  const [activeItem, setActiveItem] = useState<SqliteAuditedFile | null>(null);
  const [showFilterMenu, setShowFilterMenu] = useState<boolean>(false);
  const [showSourcesMenu, setShowSourcesMenu] = useState<boolean>(false);
  const filterMenuRef = useRef<HTMLDivElement | null>(null);
  const sourcesMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setShowFilterMenu(false);
        setShowSourcesMenu(false);
      }
    }
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (filterMenuRef.current && !filterMenuRef.current.contains(target)) {
        setShowFilterMenu(false);
      }
      if (sourcesMenuRef.current && !sourcesMenuRef.current.contains(target)) {
        setShowSourcesMenu(false);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  const computedDateRange = useMemo(() => {
    if (datePreset === 'custom') {
      return { from: dateFrom, to: dateTo };
    }
    if (datePreset === '30d' || datePreset === '90d') {
      const days = datePreset === '30d' ? 30 : 90;
      const d = new Date();
      d.setDate(d.getDate() - days);
      return { from: d.toISOString().slice(0, 10), to: '' };
    }
    if (datePreset === '2026') {
      return { from: '2026-01-01', to: '2026-12-31' };
    }
    if (datePreset === '2025') {
      return { from: '2025-01-01', to: '2025-12-31' };
    }
    return { from: '', to: '' };
  }, [datePreset, dateFrom, dateTo]);

  const filteredFiles = useMemo(() => {
    if (!result) return [];
    const q = searchTerm.trim().toLowerCase();
    const { from, to } = computedDateRange;

    return result.files.filter((f) => {
      if (skipJpgDuplicates && f.isJpgDupOfExportedTiff) return false;
      if (hideChecked && checkedPaths.has(f.normalizedPath)) return false;
      if (needsEditOnly && !needsEditPaths.has(f.normalizedPath)) return false;
      if (flagFilter === 'exclude_rejected' && f.lrFlag === 'rejected') return false;
      if (flagFilter === 'unflagged' && f.lrFlag !== 'unflagged') return false;
      if (flagFilter === 'picked' && f.lrFlag !== 'picked') return false;
      if (flagFilter === 'rejected' && f.lrFlag !== 'rejected') return false;

      if (selectedRoll !== 'all' && f.rollName !== selectedRoll) return false;
      if (selectedDrive !== 'all' && f.driveName !== selectedDrive) return false;
      const activeStatuses = filterModes.filter((m) => m !== 'all');
      if (activeStatuses.length > 0) {
        const matchesStatus = activeStatuses.some((m) =>
          m === 'unexported' ? f.lrStatus !== 'exported' : f.lrStatus === m
        );
        if (!matchesStatus) return false;
      }
      if (unexportedOnly && (f.lrStatus === 'exported' || checkedPaths.has(f.normalizedPath))) {
        return false;
      }

      if (datePreset === 'has_date' && !f.dateImported) return false;
      if (datePreset === 'no_date' && f.dateImported) return false;
      if (from && (!f.dateImported || f.dateImported < from)) return false;
      if (to && (!f.dateImported || f.dateImported > to)) return false;

      if (q) {
        return (
          f.filename.toLowerCase().includes(q) ||
          f.rollName.toLowerCase().includes(q) ||
          f.similarFolderLabel.toLowerCase().includes(q) ||
          f.fullPath.toLowerCase().includes(q) ||
          f.driveName.toLowerCase().includes(q) ||
          f.matchedCatalogs.some((c) => c.toLowerCase().includes(q))
        );
      }
      return true;
    });
  }, [
    result,
    skipJpgDuplicates,
    hideChecked,
    needsEditOnly,
    checkedPaths,
    needsEditPaths,
    flagFilter,
    selectedRoll,
    selectedDrive,
    filterModes,
    unexportedOnly,
    datePreset,
    computedDateRange,
    searchTerm,
  ]);

  const folderBundles = useMemo<FolderBundle[]>(() => {
    const map = new Map<string, SqliteAuditedFile[]>();
    for (const f of filteredFiles) {
      const arr = map.get(f.similarFolderKey);
      if (arr) arr.push(f);
      else map.set(f.similarFolderKey, [f]);
    }

    const bundles: FolderBundle[] = [];
    for (const [key, files] of map.entries()) {
      const exported = files.filter((f) => f.lrStatus === 'exported').length;
      const imported = files.filter((f) => f.lrStatus === 'imported').length;
      const unimported = files.filter(
        (f) => f.lrStatus === 'unimported' && !checkedPaths.has(f.normalizedPath)
      ).length;
      const checked = files.filter((f) => checkedPaths.has(f.normalizedPath)).length;
      const needsEdit = files.filter((f) => needsEditPaths.has(f.normalizedPath)).length;
      const remainingGaps = files.filter(
        (f) =>
          (f.lrStatus !== 'exported' && !checkedPaths.has(f.normalizedPath)) ||
          needsEditPaths.has(f.normalizedPath)
      ).length;
      const total = files.length;
      const drives = Array.from(new Set(files.map((f) => f.driveName))).sort();

      let latestImportedDate: string | null = null;
      for (const f of files) {
        if (f.dateImported && (!latestImportedDate || f.dateImported > latestImportedDate)) {
          latestImportedDate = f.dateImported;
        }
      }

      let verdict: FolderBundle['verdict'] = 'partial';
      if (exported === total && needsEdit === 0) verdict = 'all_exported';
      else if (remainingGaps === 0 && checked > 0) verdict = 'confirmed_exported';
      else if (unimported === total) verdict = 'all_unimported';
      else if (exported === 0 && checked === 0) verdict = 'all_unexported';

      bundles.push({
        key,
        label: files[0].similarFolderLabel,
        files,
        drives,
        total,
        exported,
        imported,
        unimported,
        checked,
        needsEdit,
        remainingGaps,
        latestImportedDate,
        verdict,
      });
    }

    return bundles.sort((a, b) => {
      // Put folders with remaining unconfirmed gaps first, then sort alphabetically
      if (a.remainingGaps > 0 && b.remainingGaps === 0) return -1;
      if (a.remainingGaps === 0 && b.remainingGaps > 0) return 1;
      return b.label.localeCompare(a.label);
    });
  }, [filteredFiles, checkedPaths, needsEditPaths]);

  const focusedBundle = useMemo(
    () =>
      focusedBundleKey
        ? folderBundles.find((b) => b.key === focusedBundleKey) ?? null
        : null,
    [folderBundles, focusedBundleKey]
  );

  const rollUnimportedMap = useMemo(() => {
    const counts = new Map<string, number>();
    if (!result) return counts;
    for (const f of result.files) {
      if (f.lrStatus === 'unimported' && !checkedPaths.has(f.normalizedPath)) {
        counts.set(f.rollName, (counts.get(f.rollName) ?? 0) + 1);
      }
    }
    return counts;
  }, [result, checkedPaths]);

  const remainingUnimportedTotal = useMemo(() => {
    if (!result) return 0;
    let total = 0;
    for (const f of result.files) {
      if (f.lrStatus === 'unimported' && !checkedPaths.has(f.normalizedPath)) {
        total += 1;
      }
    }
    return total;
  }, [result, checkedPaths]);

  function resetAllFilters() {
    onResetStatusFilters();
    setSelectedRoll('all');
    setSelectedDrive('all');
    setUnexportedOnly(false);
    setNeedsEditOnly(false);
    setHideChecked(false);
    setFlagFilter('exclude_rejected');
    setSkipJpgDuplicates(true);
    setDatePreset('any');
    setDateFrom('');
    setDateTo('');
    setSearchTerm('');
    setFocusedBundleKey(null);
    setVisibleLimit(120);
  }

  function exportCsv(onlyGaps: boolean) {
    if (!result) return;
    const rows = onlyGaps
      ? filteredFiles.filter(
          (f) =>
            (f.lrStatus !== 'exported' && !checkedPaths.has(f.normalizedPath)) ||
            needsEditPaths.has(f.normalizedPath)
        )
      : filteredFiles;
    const escape = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
    const header = [
      'drive_name',
      'similar_folder',
      'roll_name',
      'filename',
      'full_path',
      'normalized_path',
      'size_bytes',
      'lr_status',
      'user_checked_exported',
      'needs_photo_edit',
      'lr_flag',
      'is_jpg_dup_of_exported_tiff',
      'match_confidence',
      'lr_matched_path',
      'export_count',
      'date_imported',
      'matched_catalogs',
    ].join(',');
    const lines = rows.map((r) =>
      [
        escape(r.driveName),
        escape(r.similarFolderLabel),
        escape(r.rollName),
        escape(r.filename),
        escape(r.fullPath),
        escape(r.normalizedPath),
        r.sizeBytes,
        escape(r.lrStatus),
        checkedPaths.has(r.normalizedPath) ? 'true' : 'false',
        needsEditPaths.has(r.normalizedPath) ? 'true' : 'false',
        escape(r.lrFlag),
        r.isJpgDupOfExportedTiff ? 'true' : 'false',
        escape(r.matchConfidence),
        escape(r.lrMatchedPath ?? ''),
        r.exportCount,
        escape(r.dateImported ?? ''),
        escape(r.matchedCatalogs.join('; ')),
      ].join(',')
    );
    const blob = new Blob([[header, ...lines].join('\n')], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = onlyGaps ? 'sqlite_film_gaps.csv' : 'sqlite_film_audit.csv';
    a.click();
    URL.revokeObjectURL(url);
  }

  if (!result) {
    return (
      <main className="max-w-[1440px] mx-auto px-5 py-16">
        <div className="max-w-md mx-auto text-center space-y-3 bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#242422] rounded-lg p-8">
          <Database className="w-6 h-6 mx-auto text-[#D95D24]" aria-hidden="true" />
          <h1 className="font-display text-sm font-semibold">Local Offline Files Mode</h1>
          <p className="text-xs text-[#6B6A66] dark:text-[#969590] leading-relaxed">
            Select your Offline Files <code className="font-mono">.csv</code> export(s) or{' '}
            <code className="font-mono">.sqlite</code> database and one or more Lightroom{' '}
            <code className="font-mono">.lrcat</code> catalogs to audit TIFF film scans locally in
            your browser.
          </p>
          <button
            type="button"
            onClick={onOpenSetup}
            className="px-4 py-2 text-xs font-medium bg-[#D95D24] text-white rounded hover:opacity-90 cursor-pointer"
          >
            Select Local Files
          </button>
        </div>
      </main>
    );
  }

  const displayedFiles = focusedBundle ? focusedBundle.files : filteredFiles;
  const visibleFiles = displayedFiles.slice(0, visibleLimit);
  const loadedPreviewCount = Object.keys(thumbnails).length;
  const showThumbSlots = loadedPreviewCount > 0;
  const checkedInAuditCount = result.files.filter((f) => checkedPaths.has(f.normalizedPath)).length;
  const needsEditInAuditCount = result.files.filter((f) =>
    needsEditPaths.has(f.normalizedPath)
  ).length;
  const currentFolderFiles =
    focusedBundle ? focusedBundle.files : selectedRoll !== 'all' ? displayedFiles : [];
  const currentFolderPaths = currentFolderFiles.map((f) => f.normalizedPath);
  const isCurrentFolderChecked =
    currentFolderFiles.length > 0 &&
    currentFolderFiles.every((f) => checkedPaths.has(f.normalizedPath));
  const isCurrentFolderNeedsEdit =
    currentFolderFiles.length > 0 &&
    currentFolderFiles.every((f) => needsEditPaths.has(f.normalizedPath));

  return (
    <main className="max-w-[1440px] mx-auto px-5 py-4">
      {/* Row 1: Quiet Summary + Quick Catalog / Preview Actions + Primary Search */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#E5E5E2] dark:border-[#242422]">
        <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-mono tabular-nums text-[#6B6A66] dark:text-[#969590]">
          <span>{result.rolls.length} folders</span>
          <span aria-hidden="true">·</span>
          <span>{result.drives.length} drives</span>
          <span aria-hidden="true">·</span>
          <span>{result.stats.matchingFilmFiles.toLocaleString()} scans</span>
          <span aria-hidden="true">·</span>
          <span className="text-[#15803D] dark:text-[#4ADE80]">
            {result.stats.exported.toLocaleString()} exported
          </span>
          <span aria-hidden="true">·</span>
          <span className="text-[#B45309] dark:text-[#FBBF24]">
            {result.stats.imported.toLocaleString()} imported
          </span>
          <span aria-hidden="true">·</span>
          <span className="text-[#B91C1C] dark:text-[#F87171]">
            {remainingUnimportedTotal.toLocaleString()} unimported
          </span>
          {needsEditInAuditCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-[#D95D24]">
                {needsEditInAuditCount.toLocaleString()} needs edit
              </span>
            </>
          )}
          {checkedInAuditCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-[#15803D] dark:text-[#4ADE80]">
                {checkedInAuditCount.toLocaleString()} checked
              </span>
            </>
          )}
          {result.stats.rejectedCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>{result.stats.rejectedCount.toLocaleString()} rejected</span>
            </>
          )}
          {result.stats.jpgDupCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>{result.stats.jpgDupCount.toLocaleString()} JPG dups</span>
            </>
          )}
          {result.stats.smartMatchedCount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-[#D95D24]">
                {result.stats.smartMatchedCount.toLocaleString()} smart-matched
              </span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span>{(result.stats.durationMs / 1000).toFixed(2)}s</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          {/* Catalogs & Previews Dropdown Menu */}
          <div className="relative" ref={sourcesMenuRef}>
            <button
              type="button"
              onClick={() => {
                setShowSourcesMenu((prev) => !prev);
                setShowFilterMenu(false);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium border rounded whitespace-nowrap shrink-0 cursor-pointer ${
                showSourcesMenu
                  ? 'border-[#D95D24] text-[#D95D24] bg-white dark:bg-[#1A1A18]'
                  : 'border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] text-[#575653] dark:text-[#C7C6C2] hover:border-[#181816] dark:hover:border-[#6B6A66]'
              }`}
            >
              <Database className="w-3 h-3 text-[#D95D24]" aria-hidden="true" />
              <span>Catalogs &amp; Previews</span>
              <ChevronDown className="w-3 h-3 opacity-70" aria-hidden="true" />
            </button>

            {showSourcesMenu && (
              <div className="absolute right-0 mt-1.5 w-72 bg-white dark:bg-[#161614] border border-[#D8D8D4] dark:border-[#2C2C29] rounded-lg shadow-lg p-3.5 z-40 space-y-2.5 text-xs">
                <div className="flex items-center justify-between border-b border-[#E5E5E2] dark:border-[#242422] pb-2">
                  <span className="font-medium text-[11px] uppercase tracking-wide text-[#6B6A66] dark:text-[#969590]">
                    Catalogs &amp; Previews
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowSourcesMenu(false)}
                    className="text-[11px] text-[#6B6A66] hover:text-[#181816] dark:hover:text-white cursor-pointer"
                  >
                    Close
                  </button>
                </div>

                {canRescanNow && (
                  <label className="w-full px-2.5 py-1.5 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] bg-[#FBFBF9] dark:bg-[#121210] rounded hover:border-[#D95D24] flex items-center justify-between cursor-pointer">
                    <span className="inline-flex items-center gap-1.5">
                      <Plus className="w-3 h-3 text-[#D95D24]" aria-hidden="true" />
                      <span>Add .lrcat &amp; Re-scan</span>
                    </span>
                    <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#969590]">
                      {result.catalogs.length} loaded
                    </span>
                    <input
                      type="file"
                      multiple
                      accept=".lrcat,.db,.sqlite"
                      className="sr-only"
                      onChange={(e) => {
                        const list = Array.from(e.target.files ?? []);
                        if (list.length > 0) {
                          setShowSourcesMenu(false);
                          onAddCatalogsAndRescan(list);
                        }
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}

                <label
                  title="Select JPG, TIFF, or DNG files from a roll folder to preview thumbnails without uploading .lrdata"
                  className="w-full px-2.5 py-1.5 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] bg-[#FBFBF9] dark:bg-[#121210] rounded hover:border-[#D95D24] flex items-center justify-between cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <ImageIcon className="w-3 h-3 text-[#D95D24]" aria-hidden="true" />
                    <span>{loadingPreviews ? 'Loading Previews...' : 'Preview Roll Scans'}</span>
                  </span>
                  <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#969590]">
                    {loadedPreviewCount > 0 ? `${loadedPreviewCount} loaded` : 'JPG / TIF'}
                  </span>
                  <input
                    type="file"
                    multiple
                    accept=".jpg,.jpeg,.tif,.tiff,.dng,.png,.webp"
                    className="sr-only"
                    onChange={(e) => {
                      const list = Array.from(e.target.files ?? []);
                      if (list.length > 0) {
                        setShowSourcesMenu(false);
                        onLoadScanFiles(list);
                      }
                      e.target.value = '';
                    }}
                  />
                </label>

                {supportsDirPicker && (
                  <button
                    type="button"
                    disabled={loadingPreviews}
                    onClick={() => {
                      setShowSourcesMenu(false);
                      onLinkLrdataOnDemand();
                    }}
                    className="w-full px-2.5 py-1.5 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] bg-[#FBFBF9] dark:bg-[#121210] rounded hover:border-[#D95D24] disabled:opacity-40 flex items-center justify-between cursor-pointer"
                  >
                    <span>Link .lrdata Folder</span>
                    <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#969590]">
                      On demand
                    </span>
                  </button>
                )}

                <div className="pt-1 border-t border-[#E5E5E2] dark:border-[#242422] flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => {
                      setShowSourcesMenu(false);
                      exportCsv(true);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#D95D24] hover:underline cursor-pointer"
                  >
                    <Download className="w-3 h-3" aria-hidden="true" />
                    <span>Download CSV Gaps</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowSourcesMenu(false);
                      onOpenSetup();
                    }}
                    className="text-[11px] text-[#6B6A66] hover:text-[#181816] dark:hover:text-white cursor-pointer"
                  >
                    Open Setup
                  </button>
                </div>
              </div>
            )}
          </div>

          {canRescanNow && (
            <button
              type="button"
              disabled={runningAudit}
              onClick={onRescanNow}
              title="Re-scan Offline DB against all loaded catalogs"
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw
                className={`w-3 h-3 ${runningAudit ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{runningAudit ? 'Scanning...' : 'Re-scan'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => exportCsv(true)}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium border border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3 h-3" aria-hidden="true" />
            <span>CSV Gaps</span>
          </button>

          <div className="relative flex-1 sm:w-56">
            <Search
              className="w-3.5 h-3.5 text-[#6B6A66] dark:text-[#8E8D89] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setVisibleLimit(120);
              }}
              placeholder="Filter folder, drive, file, catalog..."
              className="w-full pl-8 pr-2.5 py-1 text-xs bg-white dark:bg-[#161614] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24]"
            />
          </div>
        </div>
      </div>

      {(runningAudit || loadingPreviews) && progressText && (
        <div className="py-1.5 px-3 mt-2 rounded border border-[#D95D24]/30 bg-[#D95D24]/10 text-[11px] font-mono text-[#181816] dark:text-[#ECECE8]">
          {progressText}
        </div>
      )}

      {previewNotice && (
        <div className="py-1.5 px-3 mt-2 rounded border border-[#E5E5E2] dark:border-[#2C2C29] bg-white dark:bg-[#161614] text-[11px] text-[#575653] dark:text-[#C7C6C2] flex items-center justify-between gap-3">
          <span>{previewNotice}</span>
          <button
            type="button"
            onClick={onClearPreviewNotice}
            aria-label="Dismiss notice"
            className="text-[#6B6A66] hover:text-[#181816] dark:hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Row 2: Clean Filters Dropdown + Primary Toggles + Group By Similar Folder */}
      <div className="py-2.5 border-b border-[#E5E5E2] dark:border-[#242422] flex flex-wrap items-center justify-between gap-3 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          {/* Secondary Filters Dropdown */}
          <div className="relative" ref={filterMenuRef}>
            {(() => {
              const secondaryCount =
                (selectedDrive !== 'all' ? 1 : 0) +
                (datePreset !== 'any' ? 1 : 0) +
                (flagFilter !== 'exclude_rejected' ? 1 : 0) +
                (!skipJpgDuplicates ? 1 : 0);
              return (
                <button
                  type="button"
                  onClick={() => {
                    setShowFilterMenu((prev) => !prev);
                    setShowSourcesMenu(false);
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    showFilterMenu || secondaryCount > 0
                      ? 'border-[#D95D24] text-[#D95D24] bg-white dark:bg-[#1A1A18]'
                      : 'border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] text-[#575653] dark:text-[#C7C6C2] hover:border-[#181816] dark:hover:border-[#6B6A66]'
                  }`}
                >
                  <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
                  <span>Filters</span>
                  {secondaryCount > 0 && (
                    <span className="px-1 rounded bg-[#D95D24] text-white font-mono text-[10px]">
                      {secondaryCount}
                    </span>
                  )}
                </button>
              );
            })()}

            {showFilterMenu && (
              <div className="absolute left-0 mt-1.5 w-80 bg-white dark:bg-[#161614] border border-[#D8D8D4] dark:border-[#2C2C29] rounded-lg shadow-lg p-3.5 z-40 space-y-3 text-xs">
                <div className="flex items-center justify-between border-b border-[#E5E5E2] dark:border-[#242422] pb-2">
                  <span className="font-medium text-[11px] uppercase tracking-wide text-[#6B6A66] dark:text-[#969590]">
                    Drive, Date &amp; Flag Filters
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      resetAllFilters();
                      setShowFilterMenu(false);
                    }}
                    className="text-[11px] text-[#B91C1C] dark:text-[#F87171] hover:underline cursor-pointer"
                  >
                    Reset All
                  </button>
                </div>

                {/* Drive Filter */}
                <label className="block space-y-1">
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-[#6B6A66] dark:text-[#969590]">
                    <HardDrive className="w-3 h-3" aria-hidden="true" />
                    <span>Drive</span>
                  </span>
                  <select
                    value={selectedDrive}
                    onChange={(e) => {
                      setSelectedDrive(e.target.value);
                      setFocusedBundleKey(null);
                      setVisibleLimit(120);
                    }}
                    aria-label="Filter by drive name"
                    className="w-full px-2 py-1.5 font-mono text-[11px] bg-[#FBFBF9] dark:bg-[#121210] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24] cursor-pointer"
                  >
                    <option value="all">All Drives ({result.files.length})</option>
                    {result.drives.map((d) => (
                      <option key={d.driveName} value={d.driveName}>
                        {d.driveName} ({d.total})
                      </option>
                    ))}
                  </select>
                </label>

                {/* Date Imported Filter */}
                <label className="block space-y-1">
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-[#6B6A66] dark:text-[#969590]">
                    <Calendar className="w-3 h-3" aria-hidden="true" />
                    <span>Date Imported</span>
                  </span>
                  <select
                    value={datePreset}
                    onChange={(e) => {
                      setDatePreset(e.target.value as DatePreset);
                      setFocusedBundleKey(null);
                      setVisibleLimit(120);
                    }}
                    aria-label="Filter by date imported"
                    className="w-full px-2 py-1.5 font-mono text-[11px] bg-[#FBFBF9] dark:bg-[#121210] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24] cursor-pointer"
                  >
                    <option value="any">Any Date</option>
                    <option value="has_date">Has Import Date</option>
                    <option value="no_date">No Import Date</option>
                    <option value="30d">Imported Last 30 Days</option>
                    <option value="90d">Imported Last 90 Days</option>
                    <option value="2026">Imported in 2026</option>
                    <option value="2025">Imported in 2025</option>
                    <option value="custom">Custom Date Range</option>
                  </select>
                </label>

                {datePreset === 'custom' && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="date"
                      value={dateFrom}
                      onChange={(e) => setDateFrom(e.target.value)}
                      aria-label="Imported from date"
                      className="flex-1 px-2 py-1 font-mono text-[11px] bg-[#FBFBF9] dark:bg-[#121210] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                    />
                    <span className="text-[#6B6A66] text-[11px]">to</span>
                    <input
                      type="date"
                      value={dateTo}
                      onChange={(e) => setDateTo(e.target.value)}
                      aria-label="Imported to date"
                      className="flex-1 px-2 py-1 font-mono text-[11px] bg-[#FBFBF9] dark:bg-[#121210] border border-[#D8D8D4] dark:border-[#2C2C29] rounded"
                    />
                  </div>
                )}

                {/* Lightroom Pick/Reject Flag Filter */}
                <label className="block space-y-1">
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-[#6B6A66] dark:text-[#969590]">
                    <Flag className="w-3 h-3" aria-hidden="true" />
                    <span>Lightroom Pick / Reject</span>
                  </span>
                  <select
                    value={flagFilter}
                    onChange={(e) => {
                      setFlagFilter(e.target.value as FlagFilterMode);
                      setFocusedBundleKey(null);
                      setVisibleLimit(120);
                    }}
                    aria-label="Filter by Lightroom flag"
                    className="w-full px-2 py-1.5 font-mono text-[11px] bg-[#FBFBF9] dark:bg-[#121210] border border-[#D8D8D4] dark:border-[#2C2C29] rounded focus:outline-none focus:border-[#D95D24] cursor-pointer"
                  >
                    <option value="exclude_rejected">Exclude Rejected (Bad)</option>
                    <option value="unflagged">Unflagged Only</option>
                    <option value="picked">Picked Only</option>
                    <option value="rejected">Rejected Only</option>
                    <option value="all">All Flags</option>
                  </select>
                </label>

                <div className="pt-2 border-t border-[#E5E5E2] dark:border-[#242422] space-y-2">
                  <button
                    type="button"
                    onClick={() => {
                      setSkipJpgDuplicates((prev) => !prev);
                      setFocusedBundleKey(null);
                      setVisibleLimit(120);
                    }}
                    className="w-full flex items-center justify-between py-1 text-[11px] cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Layers className="w-3 h-3 text-[#6B6A66]" aria-hidden="true" />
                      <span>
                        Skip JPG Duplicates
                        {result.stats.jpgDupCount > 0 ? ` (${result.stats.jpgDupCount})` : ''}
                      </span>
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded font-mono text-[10px] ${
                        skipJpgDuplicates
                          ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C]'
                          : 'bg-[#E5E5E2] dark:bg-[#2C2C29] text-[#6B6A66]'
                      }`}
                    >
                      {skipJpgDuplicates ? 'ON' : 'OFF'}
                    </span>
                  </button>

                  {checkedPaths.size > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onClearCheckedPaths();
                        setShowFilterMenu(false);
                      }}
                      className="w-full text-left text-[11px] text-[#B91C1C] dark:text-[#F87171] hover:underline pt-1 cursor-pointer"
                    >
                      Clear All Checked Marks ({checkedPaths.size})
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Primary Toggles */}
          <button
            type="button"
            onClick={() => {
              setUnexportedOnly((prev) => !prev);
              setFocusedBundleKey(null);
              setVisibleLimit(120);
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              unexportedOnly
                ? 'bg-[#B45309] text-white border-[#B45309]'
                : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#181816] dark:hover:border-[#6B6A66]'
            }`}
          >
            <span>Unexported Flag</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setNeedsEditOnly((prev) => !prev);
              setFocusedBundleKey(null);
              setVisibleLimit(120);
            }}
            title="Show only files flagged as Needs Photo Edit (not marked checked)"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              needsEditOnly
                ? 'bg-[#D95D24] text-white border-[#D95D24]'
                : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#D95D24]'
            }`}
          >
            <Pencil className="w-3 h-3" aria-hidden="true" />
            <span>
              Needs Photo Edit
              {needsEditInAuditCount > 0 ? ` (${needsEditInAuditCount})` : ''}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              setHideChecked((prev) => !prev);
              setFocusedBundleKey(null);
              setVisibleLimit(120);
            }}
            title="Hide files and folders you have marked as checked and confirmed exported"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              hideChecked
                ? 'bg-[#15803D] text-white border-[#15803D]'
                : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#181816] dark:hover:border-[#6B6A66]'
            }`}
          >
            <EyeOff className="w-3 h-3" aria-hidden="true" />
            <span>
              Hide Checked
              {checkedInAuditCount > 0 ? ` (${checkedInAuditCount})` : ''}
            </span>
          </button>
        </div>

        {/* Group by Similar Folder Toggle + Mobile Filter Bar */}
        <div className="flex items-center gap-2">
          <div className="flex md:hidden items-center gap-1 text-[11px] overflow-x-auto">
            {(['all', 'unexported', 'unimported', 'imported', 'exported'] as SqliteFilterMode[]).map((id) => {
              const isActive =
                id === 'all'
                  ? filterModes.length === 0 || filterModes.includes('all')
                  : filterModes.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onToggleFilterMode(id)}
                  className={`px-2 py-1 rounded whitespace-nowrap cursor-pointer ${
                    isActive
                      ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C]'
                      : 'text-[#6B6A66] dark:text-[#969590]'
                  }`}
                >
                  {id.charAt(0).toUpperCase() + id.slice(1)}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              setGroupSimilarFolders((prev) => !prev);
              setFocusedBundleKey(null);
              setVisibleLimit(120);
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              groupSimilarFolders
                ? 'bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] border-transparent'
                : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#181816] dark:hover:border-[#6B6A66]'
            }`}
          >
            <FolderGit2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Group by Similar Folder</span>
          </button>
        </div>
      </div>

      {/* Catalogs Read Summary Line */}
      <div className="py-2 border-b border-[#E5E5E2] dark:border-[#242422] flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] font-mono text-[#6B6A66] dark:text-[#8E8D89]">
        <span>
          {result.offlineSchema.sourceKind === 'csv' ? 'Offline CSV:' : 'Offline DB:'}{' '}
          {result.stats.totalScannedRows.toLocaleString()} rows (
          {result.offlineSchema.detected.tableName})
        </span>
        {result.catalogs.map((cat) => (
          <span key={cat.filename}>
            {cat.filename}:{' '}
            {cat.error ? (
              <span className="text-[#B91C1C] dark:text-[#F87171]">Error: {cat.error}</span>
            ) : (
              `${cat.totalEntries.toLocaleString()} entries (${cat.exportedEntries.toLocaleString()} exported)`
            )}
          </span>
        ))}
      </div>

      {/* Sidebar + Main Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-4">
        {/* Left Sidebar: Drives + Exact Folders */}
        <aside className="lg:col-span-3 xl:col-span-2 lg:border-r border-[#E5E5E2] dark:border-[#242422] lg:pr-4 max-h-[75vh] overflow-y-auto space-y-5">
          {/* Quick Drive Breakdown */}
          <div>
            <div className="text-[11px] font-medium text-[#6B6A66] dark:text-[#969590] mb-1.5">
              Drives
            </div>
            <div className="divide-y divide-[#E5E5E2] dark:divide-[#242422]">
              <button
                type="button"
                onClick={() => {
                  setSelectedDrive('all');
                  setFocusedBundleKey(null);
                }}
                className={`w-full text-left px-2 py-1.5 flex items-center justify-between text-xs rounded-sm cursor-pointer ${
                  selectedDrive === 'all'
                    ? 'bg-white dark:bg-[#1A1A18] text-[#D95D24] font-medium'
                    : 'hover:bg-white/60 dark:hover:bg-[#161614]'
                }`}
              >
                <span>All Drives</span>
                <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#969590]">
                  {result.files.length}
                </span>
              </button>
              {result.drives.map((d) => (
                <button
                  key={d.driveName}
                  type="button"
                  onClick={() => {
                    setSelectedDrive(d.driveName);
                    setFocusedBundleKey(null);
                  }}
                  className={`w-full text-left px-2 py-1.5 flex items-center justify-between text-xs rounded-sm cursor-pointer ${
                    selectedDrive === d.driveName
                      ? 'bg-white dark:bg-[#1A1A18] text-[#D95D24] font-medium'
                      : 'hover:bg-white/60 dark:hover:bg-[#161614]'
                  }`}
                >
                  <span className="truncate">{d.driveName}</span>
                  <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#969590] shrink-0">
                    {d.total}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Folders List */}
          <div>
            <div className="text-[11px] font-medium text-[#6B6A66] dark:text-[#969590] mb-1.5">
              Film Folders
            </div>
            <div className="divide-y divide-[#E5E5E2] dark:divide-[#242422]">
              <button
                type="button"
                onClick={() => {
                  setSelectedRoll('all');
                  setFocusedBundleKey(null);
                  setVisibleLimit(120);
                }}
                className={`w-full text-left px-2 py-2 transition-colors flex items-center justify-between rounded-sm cursor-pointer ${
                  selectedRoll === 'all'
                    ? 'bg-white dark:bg-[#1A1A18] text-[#D95D24]'
                    : 'hover:bg-white/60 dark:hover:bg-[#161614]'
                }`}
              >
                <span className="text-xs font-medium">All Folders</span>
                <span className="font-mono text-[11px] text-[#6B6A66] dark:text-[#969590]">
                  {result.files.length}
                </span>
              </button>

              {result.rolls.map((roll) => {
                const remainingU = rollUnimportedMap.get(roll.rollName) ?? 0;
                return (
                  <button
                    key={roll.rollName}
                    type="button"
                    onClick={() => {
                      setSelectedRoll(roll.rollName);
                      setFocusedBundleKey(null);
                      setVisibleLimit(120);
                    }}
                    className={`w-full text-left px-2 py-2 transition-colors block rounded-sm cursor-pointer ${
                      selectedRoll === roll.rollName
                        ? 'bg-white dark:bg-[#1A1A18] text-[#D95D24]'
                        : 'hover:bg-white/60 dark:hover:bg-[#161614]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium truncate">{roll.rollName}</span>
                      <span className="font-mono text-[11px] text-[#6B6A66] dark:text-[#969590] shrink-0">
                        {roll.total}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 text-[10px] text-[#6B6A66] dark:text-[#8E8D89] mt-0.5 font-mono">
                      <span className="text-[#15803D] dark:text-[#4ADE80]">{roll.exported}e</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#B45309] dark:text-[#FBBF24]">{roll.imported}i</span>
                      <span aria-hidden="true">·</span>
                      <span className={remainingU > 0 ? 'text-[#B91C1C] dark:text-[#F87171]' : ''}>
                        {remainingU}u
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </aside>

        {/* Main Content: Either Similar Folder Bundles OR Individual Scans */}
        <section className="lg:col-span-9 xl:col-span-10">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div className="flex items-center gap-2 min-w-0">
              {focusedBundle && (
                <button
                  type="button"
                  onClick={() => setFocusedBundleKey(null)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] border border-[#D8D8D4] dark:border-[#2C2C29] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] shrink-0 whitespace-nowrap cursor-pointer"
                >
                  <ArrowLeft className="w-3 h-3" aria-hidden="true" />
                  <span>All Bundles</span>
                </button>
              )}
              <h1 className="font-display text-sm font-semibold truncate">
                {focusedBundle
                  ? focusedBundle.label
                  : groupSimilarFolders
                  ? 'Similar Folder Bundles'
                  : selectedRoll === 'all'
                  ? 'All Film Scans'
                  : selectedRoll}
              </h1>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              {currentFolderFiles.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      onSetNeedsEditPaths(currentFolderPaths, !isCurrentFolderNeedsEdit)
                    }
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      isCurrentFolderNeedsEdit
                        ? 'bg-[#D95D24] text-white border-[#D95D24]'
                        : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] hover:border-[#D95D24]'
                    }`}
                  >
                    <Pencil className="w-3 h-3" aria-hidden="true" />
                    <span>
                      {isCurrentFolderNeedsEdit ? 'Folder Needs Edit' : 'Mark Needs Edit'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onSetCheckPaths(currentFolderPaths, !isCurrentFolderChecked)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      isCurrentFolderChecked
                        ? 'bg-[#15803D] text-white border-[#15803D]'
                        : 'bg-white dark:bg-[#161614] border-[#D8D8D4] dark:border-[#2C2C29] hover:border-[#15803D]'
                    }`}
                  >
                    <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>
                      {isCurrentFolderChecked ? 'Folder Checked' : 'Mark Folder Checked'}
                    </span>
                  </button>
                </>
              )}

              <span className="text-[11px] text-[#6B6A66] dark:text-[#969590] font-mono tabular-nums whitespace-nowrap">
                {groupSimilarFolders && !focusedBundle
                  ? `${folderBundles.length} folder bundles · ${filteredFiles.length.toLocaleString()} scans`
                  : `${displayedFiles.length.toLocaleString()} matching files`}
              </span>
            </div>
          </div>

          {filteredFiles.length === 0 ? (
            <div className="bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#242422] rounded py-14 px-6 text-center">
              <p className="text-xs text-[#6B6A66] dark:text-[#969590]">
                No film scans match your active filters.
              </p>
              <button
                type="button"
                onClick={resetAllFilters}
                className="mt-3 px-3 py-1.5 text-[11px] font-medium bg-[#181816] dark:bg-[#ECECE8] text-white dark:text-[#0D0D0C] rounded cursor-pointer"
              >
                Reset Filters
              </button>
            </div>
          ) : groupSimilarFolders && !focusedBundle ? (
            /* Grouped by Similar Folder View */
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {folderBundles.map((bundle) => {
                const verdict = verdictInfo(bundle.verdict);
                const isBundleChecked = bundle.total > 0 && bundle.checked === bundle.total;
                const isBundleNeedsEdit = bundle.total > 0 && bundle.needsEdit === bundle.total;
                const unconfirmedExported = bundle.files.filter(
                  (f) => f.lrStatus === 'exported' && !checkedPaths.has(f.normalizedPath)
                ).length;
                const unconfirmedImported = bundle.files.filter(
                  (f) => f.lrStatus === 'imported' && !checkedPaths.has(f.normalizedPath)
                ).length;
                const expPct = Math.round((unconfirmedExported / bundle.total) * 100);
                const chkPct = Math.round((bundle.checked / bundle.total) * 100);
                const impPct = Math.round((unconfirmedImported / bundle.total) * 100);
                const unimpPct = Math.max(0, 100 - expPct - chkPct - impPct);
                const bundlePaths = bundle.files.map((f) => f.normalizedPath);

                return (
                  <div
                    key={bundle.key}
                    className={`bg-white dark:bg-[#161614] border rounded flex flex-col justify-between transition-colors ${
                      isBundleNeedsEdit
                        ? 'border-[#D95D24]/60'
                        : isBundleChecked
                        ? 'border-[#15803D]/50 dark:border-[#4ADE80]/40'
                        : 'border-[#E5E5E2] dark:border-[#242422] hover:border-[#181816] dark:hover:border-[#6B6A66]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setFocusedBundleKey(bundle.key);
                        setVisibleLimit(120);
                      }}
                      className="text-left p-3.5 flex-1 flex flex-col justify-between gap-2.5 cursor-pointer"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-[#6B6A66] dark:text-[#8E8D89]">
                          <span className="truncate">{bundle.drives.join(' · ')}</span>
                          <span className="shrink-0 tabular-nums">{bundle.total} files</span>
                        </div>
                        <div className="font-mono text-xs font-medium text-[#181816] dark:text-[#ECECE8] truncate mt-1">
                          {bundle.label}
                        </div>
                        <div className={`text-[11px] mt-1 ${verdict.cls}`}>{verdict.label}</div>
                      </div>

                      <div className="space-y-1.5">
                        {/* Multi-segment ratio bar */}
                        <div className="h-1.5 w-full rounded-full overflow-hidden bg-[#EFEFED] dark:bg-[#242422] flex">
                          {expPct > 0 && (
                            <div
                              className="bg-[#16A34A] h-full"
                              style={{ width: `${expPct}%` }}
                            />
                          )}
                          {chkPct > 0 && (
                            <div
                              className="bg-[#0D9488] h-full"
                              style={{ width: `${chkPct}%` }}
                            />
                          )}
                          {impPct > 0 && (
                            <div
                              className="bg-[#D97706] h-full"
                              style={{ width: `${impPct}%` }}
                            />
                          )}
                          {unimpPct > 0 && (
                            <div
                              className="bg-[#DC2626] h-full"
                              style={{ width: `${unimpPct}%` }}
                            />
                          )}
                        </div>

                        <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-[#6B6A66] dark:text-[#969590]">
                          <span>
                            {bundle.exported}e · {bundle.imported}i · {bundle.unimported}u
                            {bundle.needsEdit > 0 ? ` · ${bundle.needsEdit} edit` : ''}
                            {bundle.checked > 0 ? ` · ${bundle.checked} checked` : ''}
                          </span>
                          {bundle.latestImportedDate && (
                            <span>Imp {bundle.latestImportedDate}</span>
                          )}
                        </div>
                      </div>
                    </button>

                    <div className="px-3.5 py-2 border-t border-[#E5E5E2] dark:border-[#242422] flex items-center justify-between gap-2">
                      <span className="text-[10px] font-mono text-[#6B6A66] dark:text-[#8E8D89]">
                        {bundle.remainingGaps === 0
                          ? 'No remaining gaps'
                          : `${bundle.remainingGaps} to verify`}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => onSetNeedsEditPaths(bundlePaths, !isBundleNeedsEdit)}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            isBundleNeedsEdit
                              ? 'bg-[#D95D24] text-white border-[#D95D24]'
                              : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#D95D24] hover:text-[#D95D24]'
                          }`}
                        >
                          <Pencil className="w-2.5 h-2.5" aria-hidden="true" />
                          <span>{isBundleNeedsEdit ? 'Needs Edit' : 'Edit'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onSetCheckPaths(bundlePaths, !isBundleChecked)}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            isBundleChecked
                              ? 'bg-[#15803D] text-white border-[#15803D]'
                              : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#15803D] hover:text-[#15803D] dark:hover:text-[#4ADE80]'
                          }`}
                        >
                          <CheckCheck className="w-3 h-3" aria-hidden="true" />
                          <span>{isBundleChecked ? 'Checked' : 'Check'}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* Individual Scans Grid */
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
                {visibleFiles.map((item) => {
                  const thumbUrl = thumbnails[item.id];
                  const isChecked = checkedPaths.has(item.normalizedPath);
                  const isNeedsEdit = needsEditPaths.has(item.normalizedPath);
                  return (
                    <div
                      key={item.id}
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
                        onClick={() => setActiveItem(item)}
                        className="text-left w-full flex-1 cursor-pointer"
                      >
                        {showThumbSlots && (
                          <div className="aspect-[3/2] bg-[#1A1A18] overflow-hidden relative">
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt={item.filename}
                                className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                              />
                            ) : (
                              <div className="w-full h-full flex flex-col items-center justify-center gap-1 text-[#6B6A66]">
                                <Film className="w-4 h-4 text-[#D95D24]/70" aria-hidden="true" />
                                <span className="font-mono text-[9px] uppercase">
                                  {item.lrStatus === 'unimported' ? 'Not in LR' : 'No preview'}
                                </span>
                              </div>
                            )}
                          </div>
                        )}

                        <div className="p-3 pb-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[10px] text-[#6B6A66] dark:text-[#8E8D89] truncate">
                              {item.ext.replace('.', '').toUpperCase()} · {item.driveName}
                            </span>
                            <span className="font-mono text-[10px] tabular-nums text-[#6B6A66] dark:text-[#8E8D89] shrink-0">
                              {formatBytes(item.sizeBytes)}
                            </span>
                          </div>

                          <div className="font-mono text-xs text-[#181816] dark:text-[#ECECE8] truncate mt-1.5">
                            {item.filename}
                          </div>

                          <div className="text-[10px] text-[#6B6A66] dark:text-[#969590] truncate mt-0.5">
                            {item.rollName}
                          </div>
                        </div>
                      </button>

                      <div className="px-3 pb-2.5 pt-2 border-t border-[#E5E5E2] dark:border-[#242422] flex items-center justify-between gap-2 text-[10px]">
                        <div className="flex flex-wrap items-center gap-1 min-w-0">
                          <span className={statusClass(item.lrStatus)}>
                            {statusLabel(item.lrStatus)}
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
                          {item.lrFlag === 'rejected' && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-[#B91C1C] dark:text-[#F87171]">Rejected</span>
                            </>
                          )}
                          {item.lrFlag === 'picked' && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-[#15803D] dark:text-[#4ADE80]">Picked</span>
                            </>
                          )}
                          {item.isJpgDupOfExportedTiff && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-[#6B6A66] dark:text-[#969590]">
                                JPG Dup of TIFF
                              </span>
                            </>
                          )}
                          {item.matchConfidence !== 'none' && item.matchConfidence !== 'exact_path' && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-[#D95D24]">Smart Match</span>
                            </>
                          )}
                          {item.dateImported && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono text-[#6B6A66] dark:text-[#969590]">
                                {item.dateImported}
                              </span>
                            </>
                          )}
                          {item.matchedCatalogs.length > 0 && (
                            <>
                              <span className="text-[#9E9D99] dark:text-[#575653]" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono text-[#6B6A66] dark:text-[#969590] truncate">
                                {item.matchedCatalogs.join(', ')}
                              </span>
                            </>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => onToggleNeedsEditPath(item.normalizedPath)}
                            title={
                              isNeedsEdit
                                ? 'Clear Needs Photo Edit flag'
                                : 'Flag as Needs Photo Edit (not marked checked)'
                            }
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
                            onClick={() => onToggleCheckPath(item.normalizedPath)}
                            title={
                              isChecked
                                ? 'Unmark confirmed export'
                                : 'Mark as checked and confirmed exported'
                            }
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

              {displayedFiles.length > visibleLimit && (
                <div className="pt-5 text-center">
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((n) => n + 120)}
                    className="px-4 py-1.5 text-xs font-medium border border-[#D8D8D4] dark:border-[#2C2C29] bg-white dark:bg-[#161614] rounded hover:border-[#181816] dark:hover:border-[#6B6A66] cursor-pointer"
                  >
                    Show More ({displayedFiles.length - visibleLimit} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {/* File Detail Modal */}
      {activeItem && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveItem(null);
          }}
        >
          <div className="max-w-lg w-full bg-white dark:bg-[#161614] border border-[#E5E5E2] dark:border-[#2C2C29] rounded-lg overflow-hidden shadow-xl max-h-[90vh] flex flex-col">
            <div className="px-5 py-3 border-b border-[#E5E5E2] dark:border-[#242422] flex items-center justify-between gap-4 shrink-0">
              <span className="font-mono text-xs font-medium truncate">{activeItem.filename}</span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => onToggleNeedsEditPath(activeItem.normalizedPath)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap cursor-pointer ${
                    needsEditPaths.has(activeItem.normalizedPath)
                      ? 'bg-[#D95D24] text-white border-[#D95D24]'
                      : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#D95D24] hover:text-[#D95D24]'
                  }`}
                >
                  <Pencil className="w-3 h-3" aria-hidden="true" />
                  <span>
                    {needsEditPaths.has(activeItem.normalizedPath)
                      ? 'Needs Photo Edit'
                      : 'Needs Edit'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onToggleCheckPath(activeItem.normalizedPath)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap cursor-pointer ${
                    checkedPaths.has(activeItem.normalizedPath)
                      ? 'bg-[#15803D] text-white border-[#15803D]'
                      : 'border-[#D8D8D4] dark:border-[#2C2C29] text-[#575653] dark:text-[#C7C6C2] hover:border-[#15803D] hover:text-[#15803D] dark:hover:text-[#4ADE80]'
                  }`}
                >
                  <Check className="w-3 h-3" aria-hidden="true" />
                  <span>
                    {checkedPaths.has(activeItem.normalizedPath)
                      ? 'Checked'
                      : 'Mark Checked'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveItem(null)}
                  className="inline-flex items-center gap-1 text-[11px] text-[#6B6A66] hover:text-[#181816] dark:hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Close</span>
                </button>
              </div>
            </div>

            {thumbnails[activeItem.id] && (
              <div className="bg-black flex items-center justify-center max-h-64 shrink-0">
                <img
                  src={thumbnails[activeItem.id]}
                  alt={activeItem.filename}
                  className="max-h-64 object-contain"
                />
              </div>
            )}

            <div className="p-5 space-y-3 text-xs overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">Status</div>
                  <div className={`mt-0.5 ${statusClass(activeItem.lrStatus)}`}>
                    {statusLabel(activeItem.lrStatus)}
                    {activeItem.exportCount > 0 ? ` (${activeItem.exportCount} exports)` : ''}
                    {needsEditPaths.has(activeItem.normalizedPath) ? (
                      <span className="text-[#D95D24] font-medium"> · Needs Photo Edit</span>
                    ) : null}
                    {checkedPaths.has(activeItem.normalizedPath) ? (
                      <span className="text-[#15803D] dark:text-[#4ADE80] font-medium">
                        {' '}
                        · Checked (Confirmed Exported)
                      </span>
                    ) : null}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">
                    Match Method
                  </div>
                  <div className="font-mono text-[11px] mt-0.5">
                    {matchConfidenceLabel(activeItem.matchConfidence)}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">Drive</div>
                  <div className="font-mono text-[11px] mt-0.5">{activeItem.driveName}</div>
                </div>
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">
                    Lightroom Flag
                  </div>
                  <div className="font-mono text-[11px] mt-0.5">
                    {flagLabel(activeItem.lrFlag)}
                    {activeItem.isJpgDupOfExportedTiff ? ' · JPG Dup of Exported TIFF' : ''}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">
                    Date Imported (Lightroom)
                  </div>
                  <div className="font-mono text-[11px] mt-0.5">
                    {activeItem.dateImported ?? 'Not imported / unavailable'}
                  </div>
                </div>
              </div>

              <div>
                <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">
                  Offline Files Full Path
                </div>
                <div className="font-mono text-[11px] break-all mt-0.5">{activeItem.fullPath}</div>
              </div>

              {activeItem.lrMatchedPath && (
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">
                    Lightroom Catalog Matched Path
                  </div>
                  <div className="font-mono text-[11px] break-all mt-0.5 text-[#15803D] dark:text-[#4ADE80]">
                    {activeItem.lrMatchedPath}
                  </div>
                </div>
              )}

              <div>
                <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">
                  Normalized Matching Key
                </div>
                <div className="font-mono text-[11px] break-all mt-0.5">
                  {activeItem.normalizedPath}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">File Size</div>
                  <div className="font-mono text-[11px] mt-0.5">
                    {formatBytes(activeItem.sizeBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[#6B6A66] dark:text-[#8E8D89]">
                    Matched Catalogs
                  </div>
                  <div className="font-mono text-[11px] mt-0.5">
                    {activeItem.matchedCatalogs.length > 0
                      ? activeItem.matchedCatalogs.join(', ')
                      : 'None'}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

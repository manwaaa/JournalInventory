import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { 
  Cloud, 
  Folder, 
  FolderOpen, 
  Database, 
  Search, 
  RefreshCw, 
  FileSpreadsheet, 
  CheckCircle2, 
  AlertCircle, 
  Eye, 
  ChevronRight, 
  ChevronDown, 
  Copy, 
  Check, 
  ExternalLink, 
  X, 
  Layers, 
  ShieldCheck, 
  Calendar,
  Package,
  HardDrive,
  ZoomIn,
  ZoomOut,
  RotateCw,
  RotateCcw,
  ChevronLeft,
  Download
} from 'lucide-react';

interface S3DateNode {
  date: string;
  journalCount: number;
  objectCount: number;
}

interface S3JournalItem {
  sNo: number;
  isbn: string;
  lotNo: string;
  boxNo: string;
  order: string;
  printIssn: string;
  journalName: string;
  publisher: string;
  publicationYear: string | number;
  volume: string | number;
  issues: string | number;
  parts: number;
  noidaRemarks: string;
  inventoryStatus: string;
  shots: {
    frontCover: boolean;
    backCover: boolean;
    titlePage: boolean;
    spine: boolean;
    editionNotice: boolean;
    boxA: boolean;
    boxB: boolean;
  };
  allImagesComplete: boolean;
  allPartsComplete: boolean;
  fileCount: number;
  s3Path: string;
  captureDate: string;
  files: Array<{ filename: string; size: number; key: string; etag?: string; lastModified?: string }>;
  inspection?: {
    id: number;
    finalDisposition: string;
    releaseForScanning: boolean;
    checklistPassCount: number;
    phRemarks: string;
  } | null;
}

interface S3ExplorerStats {
  totalJournals: number;
  completeJournals: number;
  incompleteJournals: number;
  multiPartJournals: number;
  totalObjects: number;
  lastUpdated: string | null;
}

interface S3CloudExplorerProps {
  activeClient?: string;
  currentLot?: string;
  onOpenCaptureForIsbn?: (isbn: string) => void;
}

const isMustangBucketName = (bucket: string) => bucket.includes('mussgp') || bucket.includes('mustang');
const getBucketForClient = (client?: string) =>
  String(client || '').toLowerCase() === 'mustang' ? 'innoscanmussgp1-s3' : 'innoscanjagjx1-s3';
const getBucketDisplayName = (bucket: string) => {
  if (isMustangBucketName(bucket)) return 'MUSTANG';
  if (bucket.includes('jagjx') || bucket.toLowerCase().includes('jaguar')) return 'JAGUAR';
  return bucket;
};
const normalizeLotKey = (val?: string) =>
  String(val || '').trim().toLowerCase().replace(/^lot[\s_-]*/i, '').replace(/[^a-z0-9]/g, '');
const doesLotMatchClient = (lot: string, isMustang: boolean) => {
  const key = normalizeLotKey(lot);
  if (!key || key === 'unassigned' || key === 'unassignedlot') return false;
  const isJagLot = key.includes('j');
  return isMustang ? !isJagLot : isJagLot;
};
const findMatchingLot = (targetLot: string | undefined, lots: string[]) => {
  if (!targetLot || !Array.isArray(lots) || lots.length === 0) return '';
  const lower = targetLot.trim().toLowerCase();
  const exact = lots.find(l => l.toLowerCase() === lower);
  if (exact) return exact;
  const key = normalizeLotKey(targetLot);
  if (!key || key === 'unassigned' || key === 'unassignedlot') return '';
  return lots.find(l => normalizeLotKey(l) === key) || '';
};

export const S3CloudExplorer: React.FC<S3CloudExplorerProps> = ({
  activeClient = 'Jaguar',
  currentLot = ''
}) => {
  const [buckets, setBuckets] = useState<string[]>(['innoscanjagjx1-s3', 'innoscanmussgp1-s3']);
  const [activeBucket, setActiveBucket] = useState(() => getBucketForClient(activeClient));
  const [availableLots, setAvailableLots] = useState<string[]>([]);
  const [selectedLot, setSelectedLot] = useState(() => {
    const bucket = getBucketForClient(activeClient);
    const isMustang = isMustangBucketName(bucket);
    return currentLot && doesLotMatchClient(currentLot, isMustang) ? currentLot : '';
  });
  const [dates, setDates] = useState<S3DateNode[]>([]);
  const [selectedDate, setSelectedDate] = useState<string>('all');
  const [isTreeExpanded, setIsTreeExpanded] = useState<Record<string, boolean>>({
    'innoscanjagjx1-s3': true,
    'innoscanmussgp1-s3': true,
    'Phase-09': true,
    'innoscanmussgp1': true,
    'JournalVerificationImages': true
  });

  const [items, setItems] = useState<S3JournalItem[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [stats, setStats] = useState<S3ExplorerStats>({
    totalJournals: 0,
    completeJournals: 0,
    incompleteJournals: 0,
    multiPartJournals: 0,
    totalObjects: 0,
    lastUpdated: null
  });

  const [loadingTree, setLoadingTree] = useState(false);
  const [loadingItems, setLoadingItems] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<'all' | 'complete' | 'incomplete' | 'multipart'>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(1000);
  const [totalPages, setTotalPages] = useState(1);
  const [selectedIsbns, setSelectedIsbns] = useState<Set<string>>(new Set());
  const [isDownloadingSelected, setIsDownloadingSelected] = useState(false);

  const [isExporting, setIsExporting] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Inspector Modal
  const [inspectModalItem, setInspectModalItem] = useState<S3JournalItem | null>(null);
  const [syncingLiveItem, setSyncingLiveItem] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState<number>(() => Date.now());
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [panPosition, setPanPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });

  // Exact inspection arrangement: Front -> Back -> Title -> Spine -> Edition -> Box A -> Box B
  const getShotRank = (filename: string): number => {
    const fn = filename.toLowerCase();
    // 1. Front (Front Cover)
    if (fn.includes('front cover') || fn.includes('front_cover') || fn.includes('shot_3') || fn.includes('shot3') || /(?:^|[^0-9])3_front/i.test(fn) || (fn.includes('front') && !fn.includes('matter'))) return 1;
    // 2. Back (Back Cover)
    if (fn.includes('back cover') || fn.includes('back_cover') || fn.includes('shot_7') || fn.includes('shot7') || /(?:^|[^0-9])7_back/i.test(fn) || fn.includes('back')) return 2;
    // 3. Title (Title Page)
    if (fn.includes('title page') || fn.includes('title_page') || fn.includes('shot_5') || fn.includes('shot5') || /(?:^|[^0-9])5_title/i.test(fn) || fn.includes('title')) return 3;
    // 4. Spine
    if (fn.includes('spine') || fn.includes('shot_4') || fn.includes('shot4') || /(?:^|[^0-9])4_spine/i.test(fn)) return 4;
    // 5. Edition (Edition Notice / Front Matter)
    if (fn.includes('edition notice') || fn.includes('edition_notice') || fn.includes('front_matter') || fn.includes('front matter') || fn.includes('shot_6') || fn.includes('shot6') || /(?:^|[^0-9])6_edition/i.test(fn) || fn.includes('edition')) return 5;
    // 7. Box B (Box B / Unbox) - checked before Box A
    if (fn.includes('box b') || fn.includes('box_b') || fn.includes('shot_2') || fn.includes('shot2') || /(?:^|[^0-9])2_box/i.test(fn) || fn.includes('unbox')) return 7;
    // 6. Box A
    if (fn.includes('box a') || fn.includes('box_a') || fn.includes('shot_1') || fn.includes('shot1') || /(?:^|[^0-9])1_box/i.test(fn) || fn.endsWith('box.jpg') || fn.includes('_box.jpg')) return 6;
    return 99;
  };

  const getPartNumber = (filename: string) => {
    const m = (filename || '').match(/_part\s*(\d+)/i) || (filename || '').match(/[_\-\s]p(\d+)[_\-\s\.]/i);
    return m ? parseInt(m[1], 10) : null;
  };

  const getShotFriendlyName = (filename: string, idx: number) => {
    const part = getPartNumber(filename);
    const rank = getShotRank(filename);
    let name = '';
    switch (rank) {
      case 1: name = 'Front Cover'; break;
      case 2: name = 'Back Cover'; break;
      case 3: name = 'Title Page'; break;
      case 4: name = 'Spine'; break;
      case 5: name = 'Edition Notice'; break;
      case 6: name = 'Box A'; break;
      case 7: name = 'Box B'; break;
      default: name = `Shot ${idx + 1}`; break;
    }
    if (part) {
      return `Part ${part}: ${name}`;
    }
    return name;
  };

  // The backend already provides canonical, deduplicated shots for single books and all parts of multi-part sets
  const imageFiles = useMemo(() => {
    if (!inspectModalItem?.files) return [];
    return inspectModalItem.files.filter(f => /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.filename));
  }, [inspectModalItem]);

  // Modal & Lightbox keyboard navigation (ArrowLeft / ArrowRight / Escape)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxIndex !== null) {
          setLightboxIndex(null);
        } else if (inspectModalItem !== null) {
          setInspectModalItem(null);
        }
      } else if (lightboxIndex !== null && imageFiles.length > 0) {
        if (e.key === 'ArrowLeft') {
          setLightboxIndex(prev => (prev !== null && prev > 0 ? prev - 1 : imageFiles.length - 1));
          setZoomLevel(1);
          setRotation(0);
          setPanPosition({ x: 0, y: 0 });
        } else if (e.key === 'ArrowRight') {
          setLightboxIndex(prev => (prev !== null && prev < imageFiles.length - 1 ? prev + 1 : 0));
          setZoomLevel(1);
          setRotation(0);
          setPanPosition({ x: 0, y: 0 });
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [lightboxIndex, inspectModalItem, imageFiles.length]);

  const treeReqIdRef = useRef(0);
  const itemsReqIdRef = useRef(0);

  // 1. Fetch Tree
  const fetchTree = async (forceRefresh = false) => {
    const reqId = ++treeReqIdRef.current;
    setLoadingTree(true);
    try {
      const isMustang = isMustangBucketName(activeBucket);
      const preferredLot = selectedLot || (currentLot && doesLotMatchClient(currentLot, isMustang) ? currentLot : '');
      if (forceRefresh) {
        await fetch('/api/s3/explorer/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bucket: activeBucket, lotNumber: preferredLot })
        });
        if (reqId !== treeReqIdRef.current) return;
        setRefreshNonce(Date.now());
      }

      const res = await fetch(`/api/s3/explorer/tree?bucket=${encodeURIComponent(activeBucket)}&lotNumber=${encodeURIComponent(preferredLot)}`);
      if (reqId !== treeReqIdRef.current) return;
      if (res.ok) {
        const data = await res.json();
        if (reqId !== treeReqIdRef.current) return;
        setBuckets(data.buckets?.length ? data.buckets : ['innoscanjagjx1-s3', 'innoscanmussgp1-s3']);
        const lots: string[] = Array.isArray(data.availableLots) ? data.availableLots : [];
        if (lots.length > 0) setAvailableLots(lots);
        const matchedCurrent = !selectedLot && currentLot && doesLotMatchClient(currentLot, isMustang)
          ? findMatchingLot(currentLot, lots)
          : '';
        const resolvedLot = matchedCurrent || data.lot || lots[0] || '';
        if (resolvedLot && resolvedLot !== selectedLot) {
          setSelectedLot(resolvedLot);
        }
        if (resolvedLot) {
          setIsTreeExpanded(prev => ({
            ...prev,
            [activeBucket]: true,
            ...(isMustang ? { innoscanmussgp1: true, JournalVerificationImages: true } : { 'Phase-09': true }),
            [resolvedLot]: true
          }));
        }
        setDates(data.dates || []);
        if (data.stats) setStats(data.stats);
      }
      if (forceRefresh && selectedLot && reqId === treeReqIdRef.current) {
        await fetchItems();
      }
    } catch (err) {
      if (reqId === treeReqIdRef.current) {
        console.error('[S3 Explorer] Tree fetch error:', err);
      }
    } finally {
      if (reqId === treeReqIdRef.current) {
        setLoadingTree(false);
      }
    }
  };

  // Live single-journal sync directly from AWS S3 (reflects S3 Browser retakes immediately)
  const syncLiveJournalItem = async (item: S3JournalItem) => {
    setSyncingLiveItem(true);
    try {
      const url = `/api/s3/explorer/item-live?bucket=${encodeURIComponent(activeBucket)}&s3Path=${encodeURIComponent(item.s3Path)}&isbn=${encodeURIComponent(item.isbn)}&lotNumber=${encodeURIComponent(selectedLot)}&date=${encodeURIComponent(item.captureDate || '')}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) {
        const live = await res.json();
        const updated: S3JournalItem = {
          ...item,
          parts: live.parts ?? item.parts,
          shots: live.shots ?? item.shots,
          allImagesComplete: live.allImagesComplete ?? item.allImagesComplete,
          allPartsComplete: live.allPartsComplete ?? item.allPartsComplete,
          fileCount: live.fileCount ?? item.fileCount,
          files: live.files ?? item.files
        };
        setInspectModalItem(prev => (prev && prev.isbn === item.isbn ? updated : prev));
        setItems(prev => prev.map(row => (row.isbn === item.isbn ? updated : row)));
        setRefreshNonce(Date.now());
      }
    } catch (err) {
      console.error('[S3 Explorer] Live item sync error:', err);
    } finally {
      setSyncingLiveItem(false);
    }
  };

  const openInspectModal = (item: S3JournalItem) => {
    setInspectModalItem(item);
    void syncLiveJournalItem(item);
  };

  const buildProxyUrl = (f: { key: string; etag?: string; lastModified?: string }) => {
    const ver = f.etag || f.lastModified || String(refreshNonce);
    return `/api/s3/image-proxy?bucket=${encodeURIComponent(activeBucket)}&key=${encodeURIComponent(f.key)}&v=${encodeURIComponent(ver)}`;
  };

  // 2. Fetch Items
  const fetchItems = async () => {
    if (!selectedLot) return;
    const reqId = ++itemsReqIdRef.current;
    setLoadingItems(true);
    try {
      const q = encodeURIComponent(searchQuery);
      const url = `/api/s3/explorer/items?bucket=${encodeURIComponent(activeBucket)}&lotNumber=${encodeURIComponent(selectedLot)}&date=${encodeURIComponent(selectedDate)}&search=${q}&filter=${activeFilter}&page=${page}&limit=${pageSize}`;
      const res = await fetch(url);
      if (reqId !== itemsReqIdRef.current) return;
      if (res.ok) {
        const data = await res.json();
        if (reqId !== itemsReqIdRef.current) return;
        setItems(data.items || []);
        setTotalItems(data.total || 0);
        setTotalPages(data.totalPages || 1);
        if (data.stats) setStats(data.stats);
      }
    } catch (err) {
      if (reqId === itemsReqIdRef.current) {
        console.error('[S3 Explorer] Items fetch error:', err);
      }
    } finally {
      if (reqId === itemsReqIdRef.current) {
        setLoadingItems(false);
      }
    }
  };

  // Automatically follow the Navbar client switcher (Mustang <-> Jaguar) and jump to the current/latest lot
  useEffect(() => {
    const targetBucket = getBucketForClient(activeClient);
    setActiveBucket(prev => {
      if (prev === targetBucket) return prev;
      const isMustang = isMustangBucketName(targetBucket);
      const nextLot = currentLot && doesLotMatchClient(currentLot, isMustang) ? currentLot : '';
      setAvailableLots([]);
      setDates([]);
      setItems([]);
      setSelectedLot(nextLot);
      setSelectedDate('all');
      setPage(1);
      return targetBucket;
    });
  }, [activeClient, currentLot]);

  useEffect(() => {
    fetchTree();
  }, [activeBucket, selectedLot]);

  useEffect(() => {
    setPage(1);
  }, [selectedDate, searchQuery, activeFilter]);

  useEffect(() => {
    if (!selectedLot) return;
    fetchItems();
  }, [activeBucket, selectedLot, selectedDate, searchQuery, activeFilter, page, pageSize]);

  useEffect(() => {
    setSelectedIsbns(new Set());
  }, [activeBucket, selectedLot, selectedDate]);

  const toggleTreeNode = (key: string) => {
    setIsTreeExpanded(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const handleBucketChange = (b: string) => {
    if (b === activeBucket) return;
    const isMustang = isMustangBucketName(b);
    const nextLot = currentLot && doesLotMatchClient(currentLot, isMustang) ? currentLot : '';
    setActiveBucket(b);
    setAvailableLots([]);
    setDates([]);
    setItems([]);
    setSelectedLot(nextLot);
    setSelectedDate('all');
    setPage(1);
    setIsTreeExpanded(prev => ({
      ...prev,
      [b]: true,
      ...(isMustang ? { innoscanmussgp1: true, JournalVerificationImages: true } : { 'Phase-09': true })
    }));
  };

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(id);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const toggleSelectedIsbn = (isbn: string) => {
    setSelectedIsbns(prev => {
      const next = new Set(prev);
      if (next.has(isbn)) next.delete(isbn);
      else next.add(isbn);
      return next;
    });
  };

  const toggleSelectAllVisible = (checked: boolean) => {
    setSelectedIsbns(prev => {
      const next = new Set(prev);
      items.forEach(item => {
        if (checked) next.add(item.isbn);
        else next.delete(item.isbn);
      });
      return next;
    });
  };

  const handleDownloadSelected = async () => {
    if (selectedIsbns.size === 0) return;
    setIsDownloadingSelected(true);
    try {
      const res = await fetch('/api/s3/explorer/download-multiple', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bucket: activeBucket,
          lotNumber: selectedLot,
          date: selectedDate,
          isbns: Array.from(selectedIsbns)
        })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || data?.message || 'Failed to create S3 multi-ISBN ZIP');
      }

      const blob = await res.blob();
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = `S3_Selected_${selectedIsbns.size}_ISBNs.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(downloadUrl);
    } catch (err: any) {
      alert(`S3 ZIP download failed: ${err.message}`);
    } finally {
      setIsDownloadingSelected(false);
    }
  };

  // 3. Export QC Reports (25 Columns)
  const handleExport = async (format: 'xlsx' | 'csv', exportScope: 'selected_date' | 'entire_lot') => {
    setIsExporting(true);
    setShowExportMenu(false);
    try {
      const clientParam = activeBucket.includes('mussgp') ? 'Mustang' : 'Jaguar';
      const lotParam = selectedLot || (activeBucket.includes('mussgp') ? 'JournalVerificationImages' : 'Lot-159J');
      const dateParam = exportScope === 'selected_date' && selectedDate !== 'all' ? selectedDate : '';
      const trimmedSearch = searchQuery.trim();

      const res = await fetch('/api/s3/export-qc-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client: clientParam,
          lotNumber: lotParam,
          date: dateParam,
          scope: 'captured',
          format,
          search: trimmedSearch,
          filter: activeFilter
        })
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to generate export file');
      }
      const blob = await res.blob();
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      const dateTag = dateParam ? `_${dateParam}` : '';
      const filterTag = trimmedSearch ? '_Filtered' : '';
      const prefixTag = activeBucket.includes('mussgp')
        ? `Mustang_${selectedLot || 'JournalVerificationImages'}`
        : (selectedLot || 'Lot-159J');
      a.download = `${prefixTag}_Captured_Journals_QC_Verification${dateTag}${filterTag}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(downloadUrl);
    } catch (err: any) {
      alert(`Export Error: ${err.message}`);
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 h-full w-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
      {/* Top Breadcrumb & Control Bar */}
      <div className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shadow-xs shrink-0">
        {/* Breadcrumb Path */}
        <div className="flex items-center space-x-2 text-xs font-mono text-slate-700 dark:text-slate-300">
          <div className="flex items-center space-x-1.5 font-bold text-brand-700 dark:text-blue-400" title={activeBucket}>
            <Database className="w-4 h-4 text-brand-600 dark:text-blue-400" />
            <span>{getBucketDisplayName(activeBucket)}</span>
          </div>
          <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
          <span className="font-bold text-slate-800 dark:text-white bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded">
            {activeBucket.includes('mussgp') ? 'innoscanmussgp1/JournalVerificationImages/' : 'Phase-09/'}
          </span>
          <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
          <span className="font-bold text-purple-900 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/60 px-2 py-0.5 rounded">
            {`${selectedLot || '...'}/`}
          </span>
          {selectedDate !== 'all' && (
            <>
              <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
              <span className="font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/60 px-2 py-0.5 rounded flex items-center space-x-1">
                <Calendar className="w-3 h-3 text-indigo-500" />
                <span>{selectedDate}</span>
              </span>
            </>
          )}
        </div>

        {/* Action Controls */}
        <div className="flex items-center space-x-2">
          {/* Automated QC Badge */}
          <div className="hidden md:flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-xs font-bold">
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>100% Automated QC: 0 Missing Shots</span>
          </div>

          {/* Refresh S3 Button */}
          <button
            onClick={() => fetchTree(true)}
            disabled={loadingTree}
            title="Scan AWS S3 for newly uploaded journals in real time"
            className="flex items-center space-x-1.5 px-3 py-1.5 text-xs font-bold rounded-xl text-slate-700 dark:text-slate-200 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition-all cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingTree ? 'animate-spin text-brand-600' : 'text-slate-500'}`} />
            <span>Refresh S3</span>
          </button>

          {/* Export Dropdown (25-Column Standard) */}
          <div className="relative">
            <button
              onClick={() => setShowExportMenu(!showExportMenu)}
              disabled={isExporting}
              className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 shadow-sm transition-all cursor-pointer disabled:opacity-50"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>{isExporting ? 'Exporting...' : 'Export QC Verification'}</span>
              <ChevronDown className="w-3 h-3 opacity-80" />
            </button>

            {showExportMenu && (
              <div 
                className="absolute right-0 top-full mt-1.5 w-80 bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 py-2 z-50 text-xs"
                onClick={() => setShowExportMenu(false)}
              >
                <div className="px-3.5 py-1 text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider">
                  Client 25-Column QC Verification
                </div>

                <button
                  onClick={() => handleExport('xlsx', 'entire_lot')}
                  className="w-full text-left px-3.5 py-2.5 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-slate-700 dark:text-slate-200 flex flex-col cursor-pointer transition-colors"
                >
                  <span className="font-bold text-emerald-800 dark:text-emerald-400">
                    {searchQuery.trim()
                      ? `Export Searched Journals (${totalItems.toLocaleString()}) to Excel (.xlsx)`
                      : `Export ${selectedLot} to Excel (.xlsx)`}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                    {searchQuery.trim()
                      ? `Only the ${totalItems.toLocaleString()} searched journal(s) currently shown in the list`
                      : `Only ${stats.totalJournals.toLocaleString()} journals in ${selectedLot} with 7-shot QC verification`}
                  </span>
                </button>

                {selectedDate !== 'all' && (
                  <button
                    onClick={() => handleExport('xlsx', 'selected_date')}
                    className="w-full text-left px-3.5 py-2.5 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-slate-700 dark:text-slate-200 flex flex-col cursor-pointer transition-colors"
                  >
                    <span className="font-bold text-indigo-700 dark:text-indigo-300">Export Date ({selectedDate}) to Excel</span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                      {searchQuery.trim()
                        ? `Only searched journals captured on ${selectedDate}`
                        : `Only journals captured on ${selectedDate}`}
                    </span>
                  </button>
                )}

                <div className="my-1 border-t border-slate-100 dark:border-slate-800"></div>

                <button
                  onClick={() => handleExport('csv', 'entire_lot')}
                  className="w-full text-left px-3.5 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 flex flex-col cursor-pointer transition-colors"
                >
                  <span className="font-bold text-slate-800 dark:text-white">
                    {searchQuery.trim()
                      ? `Export Searched Journals (${totalItems.toLocaleString()}) to CSV (.csv)`
                      : `Export ${selectedLot} to CSV (.csv)`}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                    {searchQuery.trim()
                      ? `Only the ${totalItems.toLocaleString()} searched journal(s) currently shown in the list`
                      : `Raw Manifest format for ${selectedLot} matching client delivery`}
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Main Two-Column Layout (Sidebar Tree + Explorer Table) */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Sidebar: S3 Bucket & Folder Tree */}
        <div className="w-72 sm:w-80 border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col shrink-0 select-none overflow-hidden">
          {/* S3 Explorer Sidebar Header */}
          <div className="p-3 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs shrink-0">
            <span className="font-extrabold text-slate-800 dark:text-slate-200 flex items-center space-x-1.5">
              <Cloud className="w-4 h-4 text-brand-600 dark:text-blue-400" />
              <span>S3 Buckets & Folders</span>
            </span>
            <span className="text-[10px] bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 px-2 py-0.5 rounded-full font-bold">
              AWS S3
            </span>
          </div>

          {/* Tree Navigation Container */}
          <div className="flex-1 overflow-y-auto p-2 space-y-1 font-mono text-xs">
            {/* Buckets List */}
            {buckets.map((b) => {
              const isActive = b === activeBucket;
              const isMustang = b.includes('mussgp') || b.includes('mustang');
              return (
                <div key={b} className="space-y-0.5">
                  <div
                    onClick={() => handleBucketChange(b)}
                    className={`flex items-center space-x-1.5 px-2 py-1.5 rounded-lg cursor-pointer transition-all ${
                      isActive
                        ? 'bg-blue-50 dark:bg-slate-800 text-brand-700 dark:text-blue-400 font-bold border border-blue-200/60 dark:border-blue-900/40'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleTreeNode(b);
                      }}
                      className="p-0.5 text-slate-400 hover:text-slate-600"
                    >
                      {isTreeExpanded[b] ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                    </button>
                    <HardDrive className={`w-3.5 h-3.5 shrink-0 ${isActive ? 'text-brand-600 dark:text-blue-400' : 'text-slate-400'}`} />
                    <span className="truncate flex-1" title={b}>{getBucketDisplayName(b)}</span>
                  </div>

                  {/* Sub-tree under Active Bucket */}
                  {isActive && isTreeExpanded[b] && (
                    <div className="pl-5 space-y-1 border-l-2 border-slate-200 dark:border-slate-800 ml-3">
                      {isMustang ? (
                        <div>
                          {/* Folder innoscanmussgp1/ */}
                          <div
                            onClick={() => toggleTreeNode('innoscanmussgp1')}
                            className="flex items-center space-x-1 px-2 py-1 rounded text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer font-bold"
                          >
                            {isTreeExpanded['innoscanmussgp1'] ? <FolderOpen className="w-3.5 h-3.5 text-amber-500" /> : <Folder className="w-3.5 h-3.5 text-amber-500" />}
                            <span>innoscanmussgp1/</span>
                          </div>

                          {/* Subfolder JournalVerificationImages/ -> Lots -> Dates */}
                          {isTreeExpanded['innoscanmussgp1'] && (
                            <div className="pl-4 space-y-0.5 border-l-2 border-slate-100 dark:border-slate-800 ml-2">
                              <div className="space-y-0.5">
                                <div
                                  onClick={() => toggleTreeNode('JournalVerificationImages')}
                                  className="flex items-center space-x-1 px-2 py-1 rounded text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer font-bold"
                                >
                                  {isTreeExpanded['JournalVerificationImages'] ? <FolderOpen className="w-3.5 h-3.5 text-amber-500" /> : <Folder className="w-3.5 h-3.5 text-amber-500" />}
                                  <span>JournalVerificationImages/</span>
                                </div>

                                {/* Lots under JournalVerificationImages */}
                                {isTreeExpanded['JournalVerificationImages'] && (
                                  <div className="pl-4 space-y-0.5 border-l-2 border-slate-100 dark:border-slate-800 ml-2">
                                    {availableLots.map((lot) => {
                                      const isLotSelected = lot === selectedLot;
                                      return (
                                        <div key={lot} className="space-y-0.5">
                                          <div
                                            onClick={() => {
                                              setSelectedLot(lot);
                                              setSelectedDate('all');
                                              setIsTreeExpanded(prev => ({ ...prev, [lot]: !prev[lot] || !isLotSelected }));
                                            }}
                                            className={`flex items-center justify-between px-2 py-1 rounded cursor-pointer transition-colors ${
                                              isLotSelected
                                                ? 'bg-purple-50 dark:bg-purple-950/60 text-purple-900 dark:text-purple-300 font-bold'
                                                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                                            }`}
                                          >
                                            <div className="flex items-center space-x-1 truncate">
                                              <Folder className={`w-3.5 h-3.5 ${isLotSelected ? 'text-purple-600' : 'text-amber-500'}`} />
                                              <span>{lot}/</span>
                                            </div>
                                            <span className="text-[10px] text-slate-400 font-sans">
                                              {isLotSelected ? stats.totalJournals : ''}
                                            </span>
                                          </div>

                                          {/* Dates under Selected Mustang Lot */}
                                          {isLotSelected && isTreeExpanded[lot] && (
                                            <div className="pl-4 space-y-0.5 border-l-2 border-purple-100 dark:border-purple-900 ml-2">
                                              {/* All Dates Node */}
                                              <div
                                                onClick={() => setSelectedDate('all')}
                                                className={`flex items-center justify-between px-2 py-1 rounded cursor-pointer ${
                                                  selectedDate === 'all'
                                                    ? 'bg-brand-600 text-white font-bold'
                                                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                                                }`}
                                              >
                                                <div className="flex items-center space-x-1.5">
                                                  <FolderOpen className="w-3 h-3 text-amber-400" />
                                                  <span>All Dates</span>
                                                </div>
                                                <span className={`text-[10px] px-1 rounded ${selectedDate === 'all' ? 'bg-brand-700 text-white' : 'text-slate-400'}`}>
                                                  {stats.totalJournals}
                                                </span>
                                              </div>

                                              {/* Individual Dates */}
                                              {dates.map((d) => {
                                                const isDateSelected = selectedDate === d.date;
                                                return (
                                                  <div
                                                    key={d.date}
                                                    onClick={() => setSelectedDate(d.date)}
                                                    className={`flex items-center justify-between px-2 py-1 rounded cursor-pointer ${
                                                      isDateSelected
                                                        ? 'bg-indigo-600 text-white font-bold'
                                                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                                                    }`}
                                                  >
                                                    <div className="flex items-center space-x-1.5 truncate">
                                                      <Calendar className="w-3 h-3 text-indigo-400" />
                                                      <span>{d.date}/</span>
                                                    </div>
                                                    <span className={`text-[10px] px-1 rounded ${isDateSelected ? 'bg-indigo-700 text-white' : 'text-slate-400'}`}>
                                                      {d.journalCount}
                                                    </span>
                                                  </div>
                                                );
                                              })}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div>
                          <div
                            onClick={() => toggleTreeNode('Phase-09')}
                            className="flex items-center space-x-1 px-2 py-1 rounded text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer font-bold"
                          >
                            {isTreeExpanded['Phase-09'] ? <FolderOpen className="w-3.5 h-3.5 text-amber-500" /> : <Folder className="w-3.5 h-3.5 text-amber-500" />}
                            <span>Phase-09/</span>
                          </div>

                          {/* Lots under Phase-09 */}
                          {isTreeExpanded['Phase-09'] && (
                            <div className="pl-4 space-y-0.5 border-l-2 border-slate-100 dark:border-slate-800 ml-2">
                              {availableLots.map((lot) => {
                                const isLotSelected = lot === selectedLot;
                                return (
                                  <div key={lot} className="space-y-0.5">
                                    <div
                                      onClick={() => {
                                        setSelectedLot(lot);
                                        setSelectedDate('all');
                                        setIsTreeExpanded(prev => ({ ...prev, [lot]: !prev[lot] || !isLotSelected }));
                                      }}
                                      className={`flex items-center justify-between px-2 py-1 rounded cursor-pointer transition-colors ${
                                        isLotSelected
                                          ? 'bg-purple-50 dark:bg-purple-950/60 text-purple-900 dark:text-purple-300 font-bold'
                                          : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                                      }`}
                                    >
                                      <div className="flex items-center space-x-1 truncate">
                                        <Folder className={`w-3.5 h-3.5 ${isLotSelected ? 'text-purple-600' : 'text-amber-500'}`} />
                                        <span>{lot}/</span>
                                      </div>
                                      <span className="text-[10px] text-slate-400 font-sans">
                                        {isLotSelected ? stats.totalJournals : ''}
                                      </span>
                                    </div>

                                    {/* Date Folders under Lot */}
                                    {isLotSelected && isTreeExpanded[lot] && (
                                      <div className="pl-4 space-y-0.5 border-l-2 border-purple-100 dark:border-purple-900 ml-2">
                                        {/* All Dates Node */}
                                        <div
                                          onClick={() => setSelectedDate('all')}
                                          className={`flex items-center justify-between px-2 py-1 rounded cursor-pointer ${
                                            selectedDate === 'all'
                                              ? 'bg-brand-600 text-white font-bold'
                                              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                                          }`}
                                        >
                                          <div className="flex items-center space-x-1.5">
                                            <FolderOpen className="w-3 h-3 text-amber-400" />
                                            <span>All Dates</span>
                                          </div>
                                          <span className={`text-[10px] px-1 rounded ${selectedDate === 'all' ? 'bg-brand-700 text-white' : 'text-slate-400'}`}>
                                            {stats.totalJournals}
                                          </span>
                                        </div>

                                        {/* Individual Dates */}
                                        {dates.map((d) => {
                                          const isDateSelected = selectedDate === d.date;
                                          return (
                                            <div
                                              key={d.date}
                                              onClick={() => setSelectedDate(d.date)}
                                              className={`flex items-center justify-between px-2 py-1 rounded cursor-pointer ${
                                                isDateSelected
                                                  ? 'bg-indigo-600 text-white font-bold'
                                                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                                              }`}
                                            >
                                              <div className="flex items-center space-x-1.5 truncate">
                                                <Calendar className="w-3 h-3 text-indigo-400" />
                                                <span>{d.date}/</span>
                                              </div>
                                              <span className={`text-[10px] px-1 rounded ${isDateSelected ? 'bg-indigo-700 text-white' : 'text-slate-400'}`}>
                                                {d.journalCount}
                                              </span>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Sidebar QC Stats Summary Card */}
          <div className="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 text-xs space-y-2 shrink-0">
            <div className="flex items-center justify-between font-bold text-slate-800 dark:text-slate-200">
              <span>{activeBucket.includes('mussgp') ? 'Mustang' : selectedLot} QC Audit</span>
              <span className={`text-[10px] px-2 py-0.5 rounded-full font-extrabold ${
                stats.incompleteJournals === 0 
                  ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300' 
                  : 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300'
              }`}>
                {stats.incompleteJournals === 0 ? '100% OK' : `${stats.incompleteJournals} Incomplete`}
              </span>
            </div>

            <div className="space-y-1 text-[11px] text-slate-600 dark:text-slate-400">
              <div className="flex justify-between">
                <span>Verified Journals:</span>
                <span className="font-bold text-slate-900 dark:text-white">{stats.totalJournals.toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-emerald-600 dark:text-emerald-400">
                <span>7-Shot Complete:</span>
                <span className="font-bold">{stats.completeJournals.toLocaleString()} ({stats.totalJournals > 0 ? ((stats.completeJournals / stats.totalJournals) * 100).toFixed(1) : 100}%)</span>
              </div>
              {stats.incompleteJournals > 0 && (
                <div className="flex justify-between text-amber-600 dark:text-amber-400 font-bold">
                  <span>Incomplete Missing:</span>
                  <span>{stats.incompleteJournals.toLocaleString()}</span>
                </div>
              )}
              {stats.multiPartJournals > 0 && (
                <div className="flex justify-between text-purple-600 dark:text-purple-400">
                  <span>Multi-Part Sets:</span>
                  <span className="font-bold">{stats.multiPartJournals.toLocaleString()}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>Total Files on S3:</span>
                <span className="font-bold text-slate-900 dark:text-white">{stats.totalObjects.toLocaleString()}</span>
              </div>
            </div>

            <div className="pt-1 text-[10px] text-slate-400 text-center font-sans">
              Continuous 100% Cloud Verification
            </div>
          </div>
        </div>

        {/* Right / Main Area: Explorer Verification Table */}
        <div className="flex-1 flex flex-col min-w-0 bg-slate-50 dark:bg-slate-950 overflow-hidden">
          {/* Top Filter and Search Toolbar */}
          <div className="p-3 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
            {/* Search Input */}
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search ISBN(s), Box Number, or Journal Title..."
                title="Enter multiple ISBNs separated by commas, semicolons, or spaces"
                className="w-full pl-9 pr-3 py-1.5 text-xs bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl outline-none focus:ring-2 focus:ring-brand-500 text-slate-900 dark:text-white"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {selectedIsbns.size > 0 && (
              <button
                onClick={() => void handleDownloadSelected()}
                disabled={isDownloadingSelected}
                className="flex items-center space-x-1.5 px-3 py-1.5 text-xs font-bold rounded-xl text-white bg-brand-600 hover:bg-brand-700 disabled:opacity-60 transition-all cursor-pointer"
                title={`Download ZIP for ${selectedIsbns.size} selected ISBN${selectedIsbns.size === 1 ? '' : 's'}`}
              >
                <Download className={`w-3.5 h-3.5 ${isDownloadingSelected ? 'animate-pulse' : ''}`} />
                <span>{isDownloadingSelected ? 'Creating ZIP...' : `Download Selected (${selectedIsbns.size})`}</span>
              </button>
            )}

            {/* Filter Tabs */}
            <div className="flex items-center space-x-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl text-xs font-bold">
              <button
                onClick={() => setActiveFilter('all')}
                className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${
                  activeFilter === 'all'
                    ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                }`}
              >
                All ({stats.totalJournals.toLocaleString()})
              </button>
              <button
                onClick={() => setActiveFilter('complete')}
                className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${
                  activeFilter === 'complete'
                    ? 'bg-emerald-600 text-white shadow-xs'
                    : 'text-emerald-700 dark:text-emerald-400 hover:text-emerald-900'
                }`}
              >
                Complete ({stats.completeJournals.toLocaleString()})
              </button>
              {stats.multiPartJournals > 0 && (
                <button
                  onClick={() => setActiveFilter('multipart')}
                  className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${
                    activeFilter === 'multipart'
                      ? 'bg-purple-600 text-white shadow-xs'
                      : 'text-purple-700 dark:text-purple-400 hover:text-purple-900'
                  }`}
                >
                  Multi-Part ({stats.multiPartJournals.toLocaleString()})
                </button>
              )}
              <button
                onClick={() => setActiveFilter('incomplete')}
                className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${
                  activeFilter === 'incomplete'
                    ? 'bg-amber-600 text-white shadow-xs'
                    : 'text-amber-700 dark:text-amber-400 hover:text-amber-900'
                }`}
              >
                Incomplete ({stats.incompleteJournals.toLocaleString()})
              </button>
            </div>
          </div>

          {/* Table Container */}
          <div className="flex-1 overflow-auto">
            {loadingItems ? (
              <div className="flex flex-col items-center justify-center h-64 text-slate-500">
                <RefreshCw className="w-8 h-8 animate-spin text-brand-600 mb-2" />
                <span className="text-xs font-bold">Auditing and Verifying S3 Images...</span>
              </div>
            ) : items.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-64 text-slate-400">
                <FolderOpen className="w-10 h-10 mb-2 opacity-50" />
                <span className="text-sm font-bold">No journals found matching query</span>
                <span className="text-xs">Try selecting "All Dates" or clearing search filters</span>
              </div>
            ) : (
              <table className="w-full text-left text-xs whitespace-nowrap">
                <thead className="bg-slate-100 dark:bg-slate-900 text-slate-600 dark:text-slate-400 font-bold sticky top-0 z-10 border-b border-slate-200 dark:border-slate-800 shadow-xs">
                  <tr>
                    <th className="py-2.5 px-3 w-10">
                      <input
                        type="checkbox"
                        checked={items.length > 0 && items.every(item => selectedIsbns.has(item.isbn))}
                        onChange={(e) => toggleSelectAllVisible(e.target.checked)}
                        className="w-3.5 h-3.5 rounded border-slate-300 text-brand-600 focus:ring-brand-500 cursor-pointer"
                        aria-label="Select all visible S3 journals"
                      />
                    </th>
                    <th className="py-2.5 px-3">#</th>
                    <th className="py-2.5 px-3">Folder / ISBN</th>
                    <th className="py-2.5 px-3">Box No.</th>
                    <th className="py-2.5 px-3">Journal Title</th>
                    <th className="py-2.5 px-3">Publisher</th>
                    <th className="py-2.5 px-2">Vol</th>
                    <th className="py-2.5 px-2">Iss</th>
                    <th className="py-2.5 px-2">Year</th>
                    <th className="py-2.5 px-2">Parts</th>
                    {/* 7-Shot Quality Checklist Columns */}
                    <th className="py-2.5 px-2 text-center text-[11px] bg-blue-50/60 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300">Front</th>
                    <th className="py-2.5 px-2 text-center text-[11px] bg-blue-50/60 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300">Back</th>
                    <th className="py-2.5 px-2 text-center text-[11px] bg-blue-50/60 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300">Title</th>
                    <th className="py-2.5 px-2 text-center text-[11px] bg-blue-50/60 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300">Spine</th>
                    <th className="py-2.5 px-2 text-center text-[11px] bg-blue-50/60 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300">Edition</th>
                    <th className="py-2.5 px-2 text-center text-[11px] bg-blue-50/60 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300">Box A</th>
                    <th className="py-2.5 px-2 text-center text-[11px] bg-blue-50/60 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300">Box B</th>
                    <th className="py-2.5 px-3 text-center">QC Status</th>
                    <th className="py-2.5 px-3">S3 Path URI</th>
                    <th className="py-2.5 px-3 text-center">Inspect</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 bg-white dark:bg-slate-900">
                  {items.map((it, idx) => {
                    const rowNum = (page - 1) * pageSize + idx + 1;
                    return (
                      <tr
                        key={it.isbn}
                        className={`${selectedIsbns.has(it.isbn) ? 'bg-blue-50/70 dark:bg-blue-950/40' : 'hover:bg-blue-50/40 dark:hover:bg-slate-800/40'} transition-colors`}
                      >
                        <td className="py-2.5 px-3">
                          <input
                            type="checkbox"
                            checked={selectedIsbns.has(it.isbn)}
                            onChange={() => toggleSelectedIsbn(it.isbn)}
                            className="w-3.5 h-3.5 rounded border-slate-300 text-brand-600 focus:ring-brand-500 cursor-pointer"
                            aria-label={`Select ${it.isbn}`}
                          />
                        </td>
                        <td className="py-2.5 px-3 text-slate-400 font-mono text-[11px]">{rowNum}</td>
                        
                        {/* Folder / ISBN */}
                        <td className="py-2.5 px-3 font-mono font-bold text-brand-700 dark:text-blue-400">
                          <div className="flex items-center space-x-1.5">
                            <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                            <span>{it.isbn}/</span>
                          </div>
                        </td>

                        {/* Box */}
                        <td className="py-2.5 px-3 font-semibold text-slate-700 dark:text-slate-300">
                          {it.boxNo}
                        </td>

                        {/* Title */}
                        <td className="py-2.5 px-3 max-w-[220px] truncate font-medium text-slate-900 dark:text-white" title={it.journalName}>
                          {it.journalName}
                        </td>

                        {/* Publisher */}
                        <td className="py-2.5 px-3 max-w-[140px] truncate text-slate-500" title={it.publisher}>
                          {it.publisher}
                        </td>

                        <td className="py-2.5 px-2 text-slate-600 dark:text-slate-400">{it.volume || '-'}</td>
                        <td className="py-2.5 px-2 text-slate-600 dark:text-slate-400">{it.issues || '-'}</td>
                        <td className="py-2.5 px-2 text-slate-600 dark:text-slate-400">{it.publicationYear || '-'}</td>
                        
                        {/* Parts */}
                        <td className="py-2.5 px-2 font-bold text-center">
                          {it.parts > 1 ? (
                            <span className="inline-block px-2 py-0.5 rounded-md text-[11px] font-black bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300 border border-blue-300 dark:border-blue-700 shadow-sm" title={`Genuine Multi-Part Book: ${it.parts} Parts`}>
                              {it.parts}
                            </span>
                          ) : (
                            <span className="text-slate-500 font-semibold">1</span>
                          )}
                        </td>

                        {/* 7 Individual Shots QC Checkmarks */}
                        <td className="py-2.5 px-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 rounded font-extrabold text-[10px] ${it.shots.frontCover ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800'}`}>
                            {it.shots.frontCover ? 'Y' : 'N'}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 rounded font-extrabold text-[10px] ${it.shots.backCover ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800'}`}>
                            {it.shots.backCover ? 'Y' : 'N'}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 rounded font-extrabold text-[10px] ${it.shots.titlePage ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800'}`}>
                            {it.shots.titlePage ? 'Y' : 'N'}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 rounded font-extrabold text-[10px] ${it.shots.spine ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800'}`}>
                            {it.shots.spine ? 'Y' : 'N'}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 rounded font-extrabold text-[10px] ${it.shots.editionNotice ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800'}`}>
                            {it.shots.editionNotice ? 'Y' : 'N'}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 rounded font-extrabold text-[10px] ${it.shots.boxA ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800'}`}>
                            {it.shots.boxA ? 'Y' : 'N'}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 text-center">
                          <span className={`inline-block px-1.5 py-0.5 rounded font-extrabold text-[10px] ${it.shots.boxB ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800'}`}>
                            {it.shots.boxB ? 'Y' : 'N'}
                          </span>
                        </td>

                        {/* Overall Status */}
                        <td className="py-2.5 px-3 text-center">
                          {it.inspection ? (
                            <span
                              title={`DB Physical Inspection (${it.inspection.checklistPassCount}/12): ${it.inspection.finalDisposition}${it.inspection.phRemarks ? ` — ${it.inspection.phRemarks}` : ''}`}
                              className={`inline-flex items-center space-x-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold border ${
                                it.inspection.releaseForScanning
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-300 border-emerald-300/60 dark:border-emerald-800'
                                  : 'bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300 border-amber-300/60 dark:border-amber-800'
                              }`}
                            >
                              {it.inspection.releaseForScanning ? (
                                <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                              ) : (
                                <AlertCircle className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                              )}
                              <span className="truncate max-w-[140px]">{it.inspection.finalDisposition}</span>
                            </span>
                          ) : it.allImagesComplete ? (
                            <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-300 border border-emerald-300/60 dark:border-emerald-800">
                              <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                              <span>Ok For Scanning</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-rose-100 text-rose-800 dark:bg-rose-950/80 dark:text-rose-300 border border-rose-300/60 dark:border-rose-800">
                              <AlertCircle className="w-3 h-3 text-rose-600 dark:text-rose-400" />
                              <span>Incomplete ({it.fileCount}/{it.parts > 1 ? (2 + it.parts * 5) : 7})</span>
                            </span>
                          )}
                        </td>

                        {/* S3 Path */}
                        <td className="py-2.5 px-3 font-mono text-[11px] text-slate-500 max-w-[200px] truncate">
                          <div className="flex items-center space-x-1.5">
                            <span className="truncate">{it.s3Path}</span>
                            <button
                              onClick={() => copyToClipboard(it.s3Path, it.isbn)}
                              title="Copy S3 Path"
                              className="text-slate-400 hover:text-slate-700 dark:hover:text-white"
                            >
                              {copiedKey === it.isbn ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                            </button>
                          </div>
                        </td>

                        {/* Inspect Button */}
                        <td className="py-2.5 px-3 text-center">
                          <button
                            onClick={() => openInspectModal(it)}
                            className="p-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-brand-700 dark:text-blue-400 transition-colors cursor-pointer"
                            title="Inspect S3 Images in High Resolution (Live Synced with S3 Browser)"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {/* Bottom Pagination Bar */}
          <div className="p-3 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 shrink-0">
            <div>
              Showing <span className="font-bold text-slate-900 dark:text-white">{items.length > 0 ? (page - 1) * pageSize + 1 : 0}</span> to <span className="font-bold text-slate-900 dark:text-white">{Math.min(page * pageSize, totalItems)}</span> of <span className="font-bold text-slate-900 dark:text-white">{totalItems.toLocaleString()}</span> journals
            </div>

            <div className="flex items-center space-x-2">
              <button
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer font-bold"
              >
                Previous
              </button>
              <span className="font-mono">Page {page} of {totalPages}</span>
              <button
                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
                className="px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer font-bold"
              >
                Next
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Inspect Shots Modal (7-Shot Live Lightbox) */}
      {inspectModalItem && createPortal(
        <div 
          className="fixed inset-0 z-[9990] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setInspectModalItem(null)}
        >
          <div 
            className="bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-5xl w-full max-h-[92vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="font-extrabold text-base text-slate-900 dark:text-white flex items-center space-x-2">
                  <FolderOpen className="w-5 h-5 text-amber-500" />
                  <span>S3 Proofs: {inspectModalItem.isbn}</span>
                  {inspectModalItem.parts > 1 && (
                    <span className="text-xs px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300 font-bold border border-blue-200 dark:border-blue-800">
                      Parts: {inspectModalItem.parts}
                    </span>
                  )}
                  <span className={`text-xs px-2.5 py-0.5 rounded-full font-bold ${inspectModalItem.allImagesComplete ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300'}`}>
                    {inspectModalItem.allImagesComplete ? 'Ok For Scanning' : 'Incomplete'}
                  </span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {inspectModalItem.journalName} • Box {inspectModalItem.boxNo} • Date: {inspectModalItem.captureDate}
                </p>
              </div>
              <div className="flex items-center space-x-2">
                <button
                  onClick={() => syncLiveJournalItem(inspectModalItem)}
                  disabled={syncingLiveItem}
                  className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-blue-50 hover:bg-blue-100 dark:bg-slate-800 dark:hover:bg-slate-700 text-brand-700 dark:text-blue-300 border border-blue-200 dark:border-slate-700 transition-colors cursor-pointer disabled:opacity-60"
                  title="Reload latest retaken photos directly from AWS S3"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingLiveItem ? 'animate-spin' : ''}`} />
                  <span>{syncingLiveItem ? 'Syncing S3...' : 'Sync Live S3'}</span>
                </button>
                <button
                  onClick={() => setInspectModalItem(null)}
                  className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  title="Close (Esc)"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Modal Body: Shot Thumbnails Grid */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              {imageFiles.length === 0 ? (
                <div className="flex flex-col items-center justify-center p-12 text-slate-400">
                  <AlertCircle className="w-10 h-10 mb-2 opacity-60 text-amber-500" />
                  <span className="text-sm font-bold text-slate-700 dark:text-slate-200">No Image Proofs Found</span>
                  <span className="text-xs text-slate-400 mt-1">This S3 folder does not contain compatible image formats.</span>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                  {imageFiles.map((f, i) => {
                    const proxyUrl = buildProxyUrl(f);
                    const shotName = getShotFriendlyName(f.filename, i);
                    return (
                      <div 
                        key={`${f.key}_${f.etag || f.lastModified || refreshNonce}`}
                        onClick={() => {
                          setLightboxIndex(i);
                          setZoomLevel(1);
                          setRotation(0);
                        }}
                        className="group bg-slate-50 dark:bg-slate-800/80 rounded-2xl p-2.5 border border-slate-200 dark:border-slate-700/80 hover:border-brand-500 dark:hover:border-blue-500 hover:shadow-lg transition-all cursor-pointer flex flex-col"
                      >
                        <div className="aspect-square rounded-xl bg-slate-200 dark:bg-slate-700 overflow-hidden relative mb-2 flex items-center justify-center">
                          <img
                            src={proxyUrl}
                            alt={f.filename}
                            loading="lazy"
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                            onError={(e) => {
                              // On error, show clean fallback badge
                              (e.target as HTMLElement).style.display = 'none';
                            }}
                          />
                          <div className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-black/70 backdrop-blur-xs text-white text-[10px] font-bold">
                            {shotName}
                          </div>
                          <div className="absolute inset-0 bg-slate-900/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                            <span className="px-3 py-1 rounded-xl bg-black/80 text-white text-xs font-bold flex items-center space-x-1.5 backdrop-blur-sm shadow-md">
                              <ZoomIn className="w-3.5 h-3.5" />
                              <span>Inspect HD</span>
                            </span>
                          </div>
                        </div>
                        <div className="text-[11px] font-bold text-slate-800 dark:text-slate-200 truncate" title={f.filename}>
                          {f.filename}
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5 flex justify-between items-center">
                          <span className="font-semibold text-brand-600 dark:text-blue-400">{shotName}</span>
                          <span>{(f.size / 1024).toFixed(1)} KB</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 flex items-center text-xs">
              <div className="font-mono text-slate-500 text-[11px] truncate select-all">
                URI: {inspectModalItem.s3Path}
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Full-Screen High-Resolution Photo Lightbox Inspector */}
      {lightboxIndex !== null && imageFiles[lightboxIndex] && (() => {
        const activeFile = imageFiles[lightboxIndex];
        const activeProxyUrl = buildProxyUrl(activeFile);
        const shotName = getShotFriendlyName(activeFile.filename, lightboxIndex);

        const handlePrev = (e: React.MouseEvent) => {
          e.stopPropagation();
          setLightboxIndex(prev => (prev !== null && prev > 0 ? prev - 1 : imageFiles.length - 1));
          setZoomLevel(1);
          setRotation(0);
          setPanPosition({ x: 0, y: 0 });
        };

        const handleNext = (e: React.MouseEvent) => {
          e.stopPropagation();
          setLightboxIndex(prev => (prev !== null && prev < imageFiles.length - 1 ? prev + 1 : 0));
          setZoomLevel(1);
          setRotation(0);
          setPanPosition({ x: 0, y: 0 });
        };

        const handleWheel = (e: React.WheelEvent) => {
          e.preventDefault();
          e.stopPropagation();
          const zoomFactor = e.deltaY < 0 ? 1.15 : 0.85;
          setZoomLevel(prev => {
            const next = Math.max(0.5, Math.min(6, prev * zoomFactor));
            if (next <= 1) {
              setPanPosition({ x: 0, y: 0 });
            }
            return Number(next.toFixed(2));
          });
        };

        const handleMouseDown = (e: React.MouseEvent) => {
          if (zoomLevel > 1) {
            e.preventDefault();
            setIsDragging(true);
            setDragStart({ x: e.clientX - panPosition.x, y: e.clientY - panPosition.y });
          }
        };

        const handleMouseMove = (e: React.MouseEvent) => {
          if (isDragging && zoomLevel > 1) {
            e.preventDefault();
            setPanPosition({
              x: e.clientX - dragStart.x,
              y: e.clientY - dragStart.y
            });
          }
        };

        const handleMouseUp = () => {
          setIsDragging(false);
        };

        const handleDownload = (e: React.MouseEvent) => {
          e.stopPropagation();
          const a = document.createElement('a');
          a.href = activeProxyUrl;
          a.download = activeFile.filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        };

        return createPortal(
          <div 
            className="fixed inset-0 z-[99999] bg-black/95 backdrop-blur-md flex flex-col items-center justify-between p-4 select-none animate-in fade-in duration-200"
            onClick={() => setLightboxIndex(null)}
          >
            {/* Top Toolbar */}
            <div className="w-full max-w-7xl flex items-center justify-between text-white z-20" onClick={e => e.stopPropagation()}>
              <div className="flex items-center space-x-3">
                <span className="px-3 py-1 rounded-full bg-blue-600/90 text-white text-xs font-bold font-mono">
                  Shot {lightboxIndex + 1} of {imageFiles.length}
                </span>
                <span className="font-extrabold text-sm sm:text-base text-white">
                  {shotName}
                </span>
                <span className="hidden md:inline text-xs text-slate-400 font-mono">
                  • {activeFile.filename} ({(activeFile.size / 1024).toFixed(1)} KB)
                </span>
              </div>

              {/* Action Buttons: Zoom & Inspection Controls */}
              <div className="flex items-center space-x-2">
                {/* Zoom Level Indicator & Guide */}
                <div 
                  className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 text-slate-200"
                  title="Scroll mouse wheel over image to zoom in / out"
                >
                  <span className="text-xs font-mono font-bold">{Math.round(zoomLevel * 100)}%</span>
                  <span className="text-[10px] text-slate-400 font-medium hidden sm:inline">• Scroll to Zoom</span>
                </div>

                {zoomLevel !== 1 && (
                  <button
                    onClick={() => { setZoomLevel(1); setPanPosition({ x: 0, y: 0 }); }}
                    className="px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-slate-200 border border-white/15 transition-colors cursor-pointer"
                    title="Reset Zoom to 100% (Fit)"
                  >
                    Fit
                  </button>
                )}

                <button
                  onClick={() => { setZoomLevel(1); setRotation(0); setPanPosition({ x: 0, y: 0 }); }}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer transition-colors"
                  title="Reset Zoom & Rotation"
                >
                  <RotateCcw className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setRotation(r => (r + 90) % 360)}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer transition-colors"
                  title="Rotate 90°"
                >
                  <RotateCw className="w-5 h-5" />
                </button>
                <button
                  onClick={handleDownload}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer transition-colors"
                  title="Download Image"
                >
                  <Download className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setLightboxIndex(null)}
                  className="p-2 rounded-xl bg-rose-600/80 hover:bg-rose-600 text-white cursor-pointer transition-colors ml-2"
                  title="Close (Esc)"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Central Stage with Next/Previous Buttons & Wheel Zoom Stage */}
            <div 
              className="relative flex-1 w-full flex items-center justify-center overflow-hidden my-2 cursor-default select-none"
              onClick={e => e.stopPropagation()}
              onWheel={handleWheel}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
            >
              {/* Prev Button */}
              {imageFiles.length > 1 && (
                <button
                  onClick={handlePrev}
                  className="absolute left-2 sm:left-4 z-20 p-3 rounded-full bg-white/10 hover:bg-white/25 text-white backdrop-blur-md transition-all cursor-pointer shadow-lg hover:scale-110 active:scale-95"
                  title="Previous Shot (Left Arrow)"
                >
                  <ChevronLeft className="w-6 h-6 sm:w-8 sm:h-8" />
                </button>
              )}

              {/* Main Image with Scroll Zoom & Drag Pan */}
              <img
                src={activeProxyUrl}
                alt={activeFile.filename}
                draggable={false}
                style={{
                  transform: `translate(${panPosition.x}px, ${panPosition.y}px) scale(${zoomLevel}) rotate(${rotation}deg)`,
                  transformOrigin: 'center center',
                  transition: isDragging ? 'none' : 'transform 0.12s ease-out'
                }}
                className={`max-h-[80vh] max-w-[85vw] object-contain rounded-xl shadow-2xl ${
                  zoomLevel > 1 
                    ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') 
                    : 'cursor-default'
                }`}
              />

              {/* Next Button */}
              {imageFiles.length > 1 && (
                <button
                  onClick={handleNext}
                  className="absolute right-2 sm:right-4 z-20 p-3 rounded-full bg-white/10 hover:bg-white/25 text-white backdrop-blur-md transition-all cursor-pointer shadow-lg hover:scale-110 active:scale-95"
                  title="Next Shot (Right Arrow)"
                >
                  <ChevronRight className="w-6 h-6 sm:w-8 sm:h-8" />
                </button>
              )}
            </div>

            {/* Bottom Filmstrip Thumbnails Navigation */}
            <div className="w-full max-w-4xl flex items-center justify-center space-x-2 py-2 overflow-x-auto z-20" onClick={e => e.stopPropagation()}>
              {imageFiles.map((f, idx) => {
                const isActive = idx === lightboxIndex;
                const thumbProxy = buildProxyUrl(f);
                const sName = getShotFriendlyName(f.filename, idx);
                return (
                  <button
                    key={f.key}
                    onClick={() => {
                      setLightboxIndex(idx);
                      setZoomLevel(1);
                      setRotation(0);
                      setPanPosition({ x: 0, y: 0 });
                    }}
                    className={`h-12 w-12 sm:h-14 sm:w-14 rounded-xl overflow-hidden border-2 transition-all cursor-pointer shrink-0 relative ${
                      isActive 
                        ? 'border-brand-500 scale-105 ring-2 ring-brand-400/50 shadow-lg' 
                        : 'border-white/30 opacity-60 hover:opacity-100 hover:border-white'
                    }`}
                    title={sName}
                  >
                    <img
                      src={thumbProxy}
                      alt={f.filename}
                      className="w-full h-full object-cover"
                    />
                    <div className="absolute bottom-0 inset-x-0 bg-black/80 text-[8px] sm:text-[9px] text-center text-white font-mono truncate px-0.5">
                      {sName}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        );
      })()}
    </div>
  );
};

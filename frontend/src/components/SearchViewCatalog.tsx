import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { 
  Search, 
  ChevronDown, 
  ChevronRight, 
  CheckCircle2, 
  FolderOpen, 
  Download, 
  Trash2, 
  FileSpreadsheet, 
  RefreshCw, 
  Eye, 
  Package,
  AlertCircle,
  Boxes,
  MoreVertical,
  Camera,
  CloudUpload,
  Copy,
  Check,
  ExternalLink,
  ZoomIn,
  RotateCw,
  ChevronLeft,
  ChevronRight as ChevronRightIcon,
  X,
  LayoutGrid,
  Maximize2,
  ShieldCheck,
  Award,
  Network,
  FileArchive,
  ShieldAlert,
  AlertTriangle,
  Lock,
  Unlock
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { ProofItem, SHOT_DEFINITIONS } from '../types';

export const getShotUrl = (item: ProofItem | null | undefined, shotNumber: number): string | null => {
  if (!item) return null;
  const numKey = shotNumber;
  const strKey = String(shotNumber);
  if (item.shots && item.shots[numKey]) return item.shots[numKey];
  if (item.shots && item.shots[strKey]) return item.shots[strKey];
  const urlField = (item as any)[`shot${shotNumber}Url`];
  if (urlField) return urlField;

  // S3 Cloud Fallback: if journal has S3 verification or files, construct the proof path
  if (item.isbn && (item.metadata?.s3Upload || item.isComplete || (item.shotsCount && item.shotsCount > 0))) {
    const shotDef = SHOT_DEFINITIONS.find(d => d.shotNumber === shotNumber);
    if (shotDef) {
      const fn = `${item.isbn}_${shotDef.label.toLowerCase()}.jpg`;
      return `/proofs/${encodeURIComponent(item.isbn)}/${encodeURIComponent(fn)}`;
    }
  }
  return null;
};

export const toThumbnailUrl = (shotUrl: string | null | undefined, width: number = 120): string | null => {
  if (!shotUrl) return null;
  if (shotUrl.startsWith('/api/thumbnail/')) return shotUrl;
  if (shotUrl.startsWith('/proofs/')) {
    const [pathPart, queryPart] = shotUrl.split('?');
    const rel = pathPart.slice('/proofs/'.length);
    const sep = queryPart ? `&${queryPart}` : '';
    return `/api/thumbnail/${rel}?w=${width}${sep}`;
  }
  return shotUrl;
};

export const getShotThumbUrl = (item: ProofItem | null | undefined, shotNumber: number, width: number = 120): string | null => {
  if (!item) return null;
  const numKey = shotNumber;
  const strKey = String(shotNumber);
  if (item.thumbnails && item.thumbnails[numKey]) return item.thumbnails[numKey];
  if (item.thumbnails && item.thumbnails[strKey]) return item.thumbnails[strKey];
  const shotUrl = getShotUrl(item, shotNumber);
  return toThumbnailUrl(shotUrl, width);
};

interface SearchViewCatalogProps {
  onSelectIsbnForCapture: (isbn: string) => void;
  onOpenExplorer: (isbn: string) => void;
  onDownloadZip: (targetIsbn: string | string[]) => void;
  activeClient?: string;
}

const parseMultiIsbnQuery = (query: string): string[] => {
  const tokens = query
    .split(/[\s,;]+/)
    .map(token => token.trim())
    .filter(Boolean);

  if (tokens.length < 2 || !tokens.every(token => /^[0-9xX-]{8,}$/.test(token))) {
    return [];
  }

  return tokens.map(token => token.replace(/-/g, '').toLowerCase());
};

export const SearchViewCatalog: React.FC<SearchViewCatalogProps> = ({
  onSelectIsbnForCapture,
  onOpenExplorer,
  onDownloadZip,
  activeClient
}) => {
  const [items, setItems] = useState<ProofItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [lotQuery, setLotQuery] = useState('');
  const [boxQuery, setBoxQuery] = useState('');
  const [selectedIsbns, setSelectedIsbns] = useState<Set<string>>(new Set());
  const [activeTab, setActiveTab] = useState<'all' | 'in_progress' | 'completed'>('all');
  const [expandedLots, setExpandedLots] = useState<Record<string, boolean>>({ 'Unassigned Lot': true });
  const [expandedBoxes, setExpandedBoxes] = useState<Record<string, boolean>>({});
  const [boxPageLimits, setBoxPageLimits] = useState<Record<string, number>>({});
  const [uploadingS3Isbn, setUploadingS3Isbn] = useState<string | null>(null);
  const [activeActionMenu, setActiveActionMenu] = useState<{
    isbn: string;
    item: ProofItem;
    x: number;
    y: number;
    openUpwards: boolean;
  } | null>(null);
  const [copiedS3Id, setCopiedS3Id] = useState<string | null>(null);
  const [isAuditingS3, setIsAuditingS3] = useState(false);
  const [isExportingCert, setIsExportingCert] = useState(false);
  const [showQcMenu, setShowQcMenu] = useState(false);
  const [isSyncingPeer, setIsSyncingPeer] = useState(false);
  const [syncingLots, setSyncingLots] = useState<Record<string, boolean>>({});
  const [lotAuditModal, setLotAuditModal] = useState<{
    isOpen: boolean;
    lotNumber: string;
    auditData: any | null;
    loading: boolean;
    bypassStrict: boolean;
    syncing: boolean;
  } | null>(null);
  const [selectedPhotoModal, setSelectedPhotoModal] = useState<{
    isbn: string;
    shots: Record<string, string | null>;
    item: ProofItem;
  } | null>(null);
  const [lightboxData, setLightboxData] = useState<{
    item: ProofItem;
    currentShotNumber: number;
    zoomLevel: number;
    rotation: number;
  } | null>(null);
  const [panPosition, setPanPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!lightboxData) return;
      const order = [3, 7, 5, 4, 6, 1, 2]; // Front (3), Back (7), Title (5), Spine (4), Edition (6), Box A (1), Box B (2)
      if (e.key === 'Escape') {
        setLightboxData(null);
      } else if (e.key === 'ArrowLeft') {
        setLightboxData(prev => {
          if (!prev) return null;
          const currIdx = order.indexOf(prev.currentShotNumber);
          const prevIdx = currIdx > 0 ? currIdx - 1 : order.length - 1;
          return {
            ...prev,
            currentShotNumber: order[prevIdx],
            zoomLevel: 1,
            rotation: 0
          };
        });
        setPanPosition({ x: 0, y: 0 });
      } else if (e.key === 'ArrowRight') {
        setLightboxData(prev => {
          if (!prev) return null;
          const currIdx = order.indexOf(prev.currentShotNumber);
          const nextIdx = currIdx < order.length - 1 ? currIdx + 1 : 0;
          return {
            ...prev,
            currentShotNumber: order[nextIdx],
            zoomLevel: 1,
            rotation: 0
          };
        });
        setPanPosition({ x: 0, y: 0 });
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [lightboxData]);

  const toggleBoxExpand = (lotName: string, boxName: string) => {
    const boxKey = `${lotName}__${boxName}`;
    setExpandedBoxes(prev => ({
      ...prev,
      [boxKey]: !isBoxExpanded(lotName, boxName)
    }));
  };

  const isBoxExpanded = (lotName: string, boxName: string) => {
    const isSearching = Boolean(lotQuery.trim() || boxQuery.trim() || searchQuery.trim());
    if (isSearching) return true;
    const boxKey = `${lotName}__${boxName}`;
    return Boolean(expandedBoxes[boxKey]);
  };

  const toggleAllBoxesInLot = (lotName: string, bNames: string[], expand: boolean, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpandedBoxes(prev => {
      const next = { ...prev };
      for (const b of bNames) {
        next[`${lotName}__${b}`] = expand;
      }
      return next;
    });
  };

  const handleCopyS3Link = (isbn: string, s3Link: string) => {
    navigator.clipboard.writeText(s3Link);
    setCopiedS3Id(isbn);
    setTimeout(() => setCopiedS3Id(null), 2500);
  };

  const handleManualS3Upload = async (isbn: string) => {
    setUploadingS3Isbn(isbn);
    try {
      const res = await fetch('/api/s3/upload-isbn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isbn, forceUpload: true })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        alert(`✓ Successfully uploaded ${isbn} to AWS S3!`);
        fetchItems();
      } else {
        alert(`S3 Upload Failed: ${data.error || 'Server error'}`);
      }
    } catch (err: any) {
      alert(`S3 Network Error: ${err.message}`);
    } finally {
      setUploadingS3Isbn(null);
    }
  };

  const [syncStatus, setSyncStatus] = useState<{
    isSyncing: boolean;
    totalPending: number;
    completedCount: number;
    failedCount: number;
    currentIsbn: string | null;
    lastError?: string | null;
  } | null>(null);
  const wasSyncingRef = useRef(false);

  const checkSyncStatus = async () => {
    try {
      const res = await fetch('/api/s3/sync-status');
      if (res.ok) {
        const data = await res.json();
        const prog = data.progress;
        setSyncStatus(prev => {
          if (
            prev?.isSyncing === prog?.isSyncing &&
            prev?.completedCount === prog?.completedCount &&
            prev?.totalPending === prog?.totalPending &&
            prev?.currentIsbn === prog?.currentIsbn
          ) {
            return prev;
          }
          return prog;
        });
        if (wasSyncingRef.current && prog && !prog.isSyncing) {
          wasSyncingRef.current = false;
          fetchItems();
        } else if (prog?.isSyncing) {
          wasSyncingRef.current = true;
        }
      }
    } catch (e) {}
  };

  const handleSyncAllS3 = async () => {
    try {
      const res = await fetch('/api/s3/sync-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false })
      });
      const data = await res.json();
      if (!res.ok || data.eligible === false || data.success === false) {
        alert(`S3 Sync Notice: ${data.message || data.error || 'S3 credentials not configured in Settings.'}`);
        return;
      }

      if ((data.queued || 0) === 0 && (data.totalOnDisk || 0) > 0) {
        const forceResync = window.confirm(
          `All ${data.totalOnDisk} journal(s) on disk are already marked as synced to S3.\n\nWould you like to force re-upload all ${data.totalOnDisk} journal(s) to AWS S3?`
        );
        if (forceResync) {
          const forceRes = await fetch('/api/s3/sync-all', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: true })
          });
          const forceData = await forceRes.json();
          if (forceRes.ok && forceData.eligible !== false) {
            wasSyncingRef.current = true;
            alert(`✓ Force S3 Sync started! Uploading ${forceData.queued || 0} journal(s) in the background.`);
            checkSyncStatus();
            fetchItems();
          } else {
            alert(`S3 Sync Error: ${forceData.message || forceData.error || 'Failed to force sync'}`);
          }
        }
        return;
      }

      if ((data.queued || 0) > 0) {
        wasSyncingRef.current = true;
        alert(`✓ Automatic S3 Sync active! Queued ${data.queued} journal(s) for background S3 upload.`);
      } else {
        alert(`✓ No pending journals found on disk to upload to S3.`);
      }
      fetchItems();
      checkSyncStatus();
    } catch (err: any) {
      alert(`Sync Error: ${err.message}`);
    }
  };

  const handleAuditReconcileS3 = async () => {
    setIsAuditingS3(true);
    try {
      const res = await fetch('/api/s3/audit-reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client: activeClient, autoHeal: true })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Audit failed');
      }

      alert(
        `✓ AWS S3 Cloud QC Audit Finished!\n\n` +
        `• Audited Complete Journals: ${data.auditedCount}\n` +
        `• 100% Cloud Verified: ${data.fullyVerifiedCount}\n` +
        `• Missing Pictures On Cloud: ${data.missingFilesCount}\n` +
        `• Auto-Healed & Queued for Upload: ${data.autoHealedCount}\n\n` +
        (data.missingFilesCount === 0 
          ? `Status: 100% of proof pictures are confirmed on AWS S3!` 
          : `Self-healing active: missing pictures have been queued for automatic parallel upload.`)
      );
      fetchItems();
      checkSyncStatus();
    } catch (err: any) {
      alert(`S3 Audit Error: ${err.message}`);
    } finally {
      setIsAuditingS3(false);
    }
  };

  const handleExportDeliveryCertificate = async (overrideScope?: 'captured' | 'all', overrideFormat?: 'xlsx' | 'csv') => {
    setIsExportingCert(true);
    try {
      const clientName = activeClient || 'Jaguar';
      const lotParam = lotQuery.trim() || 'Lot-159J';
      const scope = overrideScope || 'captured';
      const format = overrideFormat || (clientName.toLowerCase() === 'jaguar' ? 'xlsx' : 'csv');

      const res = await fetch(`/api/s3/export-delivery-certificate?client=${encodeURIComponent(clientName)}&lotNumber=${encodeURIComponent(lotParam)}&scope=${scope}&format=${format}`);
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to generate S3 delivery certificate / QC verification file');
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const extension = format === 'xlsx' ? 'xlsx' : 'csv';
      const filePrefix = scope === 'all'
        ? `${lotParam}_Book_Confirmation_and_Verification`
        : `${lotParam}_Captured_Journals_QC_Verification`;
      a.download = `${filePrefix}.${extension}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      alert(`Export Error: ${err.message}`);
    } finally {
      setIsExportingCert(false);
    }
  };

  const fetchItems = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/gallery/list');
      const data = await res.json();
      setItems(data.items || []);
    } catch (err) {
      console.error('Error loading gallery items:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchItems();
    checkSyncStatus();
    let inFlight = false;
    const interval = setInterval(async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        await checkSyncStatus();
      } finally {
        inFlight = false;
      }
    }, 6000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!activeActionMenu) return;
    const handleGlobalClick = () => setActiveActionMenu(null);
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActiveActionMenu(null);
    };
    const handleScroll = () => setActiveActionMenu(null);
    window.addEventListener('click', handleGlobalClick);
    window.addEventListener('keydown', handleEsc);
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('keydown', handleEsc);
      window.removeEventListener('scroll', handleScroll);
    };
  }, [activeActionMenu]);

  const handleSyncAllFromPeer = async () => {
    setIsSyncingPeer(true);
    try {
      const res = await fetch('/api/sync/pull-all', { method: 'POST' });
      const data = await res.json();
      await fetchItems();
      alert(`PC Sync Complete! Synced ${data.count || 0} pictures and boxes across both PCs.`);
    } catch (err: any) {
      alert(`Sync failed: ${err.message}`);
    } finally {
      setIsSyncingPeer(false);
    }
  };

  const handleSyncLot = async (lotName: string) => {
    setSyncingLots(prev => ({ ...prev, [lotName]: true }));
    try {
      const res = await fetch('/api/sync/pull-lot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lotNumber: lotName })
      });
      const data = await res.json();
      await fetchItems();
      if (lotAuditModal && lotAuditModal.isOpen && lotAuditModal.lotNumber === lotName) {
        const auditRes = await fetch(`/api/lot/audit/${encodeURIComponent(lotName)}?pull=false`);
        if (auditRes.ok) {
          const newAudit = await auditRes.json();
          setLotAuditModal(prev => prev ? { ...prev, auditData: newAudit } : null);
        }
      }
    } catch (err: any) {
      alert(`Lot sync failed: ${err.message}`);
    } finally {
      setSyncingLots(prev => ({ ...prev, [lotName]: false }));
    }
  };

  const handleExportLotZip = async (lotName: string, bypass = false) => {
    try {
      const res = await fetch(`/api/lot/audit/${encodeURIComponent(lotName)}?pull=true`);
      if (!res.ok) throw new Error('Failed to audit lot completeness');
      const audit = await res.json();

      if (audit.is100Percent || bypass) {
        confetti({
          particleCount: 100,
          spread: 70,
          origin: { y: 0.6 }
        });
        const url = `/api/lot/export-zip/${encodeURIComponent(lotName)}?strict=true${bypass ? '&bypass=true' : ''}`;
        window.location.href = url;
        if (lotAuditModal?.isOpen) setLotAuditModal(null);
      } else {
        setLotAuditModal({
          isOpen: true,
          lotNumber: lotName,
          auditData: audit,
          loading: false,
          bypassStrict: false,
          syncing: false
        });
      }
    } catch (err: any) {
      alert(`Error auditing lot: ${err.message}`);
    }
  };

  const handleExportCsv = async () => {
    try {
      const res = await fetch('/api/gallery/export-csv');
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Verification_Images_Report_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (err) {
      alert('Failed to generate CSV export');
    }
  };

  const handleDeleteItem = async (isbn: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`Delete verification proofs for ISBN ${isbn}?`)) return;
    try {
      await fetch(`/api/gallery/${encodeURIComponent(isbn)}`, { method: 'DELETE' });
      setItems(prev => prev.filter(i => i.isbn !== isbn));
    } catch (err) {
      console.error('Delete error:', err);
    }
  };

  const toggleLotExpand = (lot: string) => {
    setExpandedLots(prev => ({ ...prev, [lot]: !prev[lot] }));
  };

  const toggleSelectedIsbn = (isbn: string) => {
    setSelectedIsbns(prev => {
      const next = new Set(prev);
      if (next.has(isbn)) next.delete(isbn);
      else next.add(isbn);
      return next;
    });
  };

  const toggleSelectAllVisible = (visibleItems: ProofItem[], checked: boolean) => {
    setSelectedIsbns(prev => {
      const next = new Set(prev);
      visibleItems.forEach(item => {
        if (checked) next.add(item.isbn);
        else next.delete(item.isbn);
      });
      return next;
    });
  };

  const filteredItems = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    const lq = lotQuery.toLowerCase().trim();
    const bq = boxQuery.toLowerCase().trim();
    const multiIsbnTokens = parseMultiIsbnQuery(searchQuery);

    return items.filter(item => {
      const title = item.metadata?.bookDetails?.title?.toLowerCase() || '';
      const author = item.metadata?.bookDetails?.authors?.toLowerCase() || '';
      const lot = (item.lotNumber || item.metadata?.lotNumber || '').toLowerCase();
      const box = (item.boxNumber || item.metadata?.boxNumber || '').toLowerCase();
      const isbn = item.isbn.toLowerCase();
      
      // Dedicated Lot Filter
      if (lq && !lot.includes(lq)) {
        return false;
      }

      // Dedicated Box Filter
      if (bq && !box.includes(bq)) {
        return false;
      }

      // General Search Filter (matches ISBN, Title, Author, or fallback lot/box)
      if (q) {
        const normalizedIsbn = isbn.replace(/-/g, '');
        const matchesSearch = multiIsbnTokens.length > 1
          ? multiIsbnTokens.includes(normalizedIsbn)
          : isbn.includes(q) || title.includes(q) || author.includes(q) || lot.includes(q) || box.includes(q);
        if (!matchesSearch) return false;
      }

      if (activeTab === 'in_progress') return !item.isComplete;
      if (activeTab === 'completed') return item.isComplete;
      return true;
    });
  }, [items, searchQuery, lotQuery, boxQuery, activeTab]);

  // Extract distinct lots and boxes for autocompletion datalists
  const uniqueLots = useMemo(() => Array.from(
    new Set(
      items
        .map(i => i.lotNumber || i.metadata?.lotNumber)
        .filter((l): l is string => Boolean(l && l.trim()))
    )
  ).sort(), [items]);

  const uniqueBoxes = useMemo(() => Array.from(
    new Set(
      items
        .filter(i => {
          if (!lotQuery.trim()) return true;
          const l = (i.lotNumber || i.metadata?.lotNumber || '').toLowerCase();
          return l.includes(lotQuery.toLowerCase().trim());
        })
        .map(i => i.boxNumber || i.metadata?.boxNumber)
        .filter((b): b is string => Boolean(b && b.trim()))
    )
  ).sort(), [items, lotQuery]);

  // Structure data: Lot -> Box -> Items[]
  const lotGroups = useMemo(() => {
    const groups: Record<string, {
      boxes: Record<string, ProofItem[]>;
      totalBooks: number;
      completedCount: number;
    }> = {};

    for (const item of filteredItems) {
      const lot = item.lotNumber || item.metadata?.lotNumber || 'Unassigned Lot';
      const box = item.boxNumber || item.metadata?.boxNumber || 'Unassigned Box';

      if (!groups[lot]) {
        groups[lot] = {
          boxes: {},
          totalBooks: 0,
          completedCount: 0
        };
      }

      if (!groups[lot].boxes[box]) {
        groups[lot].boxes[box] = [];
      }

      groups[lot].boxes[box].push(item);
      groups[lot].totalBooks += 1;
      if (item.isComplete) {
        groups[lot].completedCount += 1;
      }
    }

    if (Object.keys(groups).length === 0 && !loading) {
      groups['Unassigned Lot'] = {
        boxes: {},
        totalBooks: 0,
        completedCount: 0
      };
    }

    return groups;
  }, [filteredItems, loading]);

  return (
    <div className="w-full space-y-6 animate-fade-in">
      
      {/* Search & View Mode Header Card */}
      <div className="white-card rounded-2xl p-6 shadow-sm">
        
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-blue-100">
          <div className="flex items-start space-x-3.5">
            <div className="w-10 h-10 rounded-xl btn-primary-gradient text-white flex items-center justify-center shadow-md shadow-brand-500/20 shrink-0 mt-0.5">
              <Boxes className="w-5 h-5" />
            </div>
            <div className="space-y-0.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-brand-700">
                INVENTORY OVERVIEW
              </span>
              <div className="flex items-center space-x-2">
                <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">
                  Lots & Boxes
                </h2>
                {activeClient && (
                  <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                    activeClient.toLowerCase() === 'jaguar'
                      ? 'bg-green-100 text-green-800 border border-green-300'
                      : 'bg-blue-100 text-blue-800 border border-blue-300 keep-mustang-blue'
                  }`}>
                    {activeClient.toLowerCase() === 'jaguar' ? '🐆 Jaguar' : '🐎 Mustang'}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500">
                Received inventory and verification session status with instant picture preview
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2 shrink-0">
            {/* Auto-Sync All to S3 Button */}
            <button
              onClick={handleSyncAllS3}
              disabled={syncStatus?.isSyncing}
              title="Automatically scan and upload all pending unuploaded journals to AWS S3"
              className={`inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl text-xs font-bold border transition-all shadow-sm cursor-pointer ${
                syncStatus?.isSyncing
                  ? 'bg-amber-50 text-amber-900 border-amber-300 animate-pulse'
                  : 'text-brand-800 bg-gradient-to-b from-blue-50 to-indigo-50 hover:from-blue-100 hover:to-indigo-100 border-blue-200/80'
              }`}
            >
              <CloudUpload className={`w-4 h-4 ${syncStatus?.isSyncing ? 'animate-bounce text-amber-600' : 'text-brand-600'}`} />
              <span>
                {syncStatus?.isSyncing 
                  ? `Syncing S3 (${syncStatus.completedCount}/${syncStatus.totalPending})...` 
                  : 'Auto-Sync All to S3'}
              </span>
            </button>

            {/* Audit & QC S3 (Self-Heal) Button */}
            <button
              onClick={handleAuditReconcileS3}
              disabled={isAuditingS3}
              title="Audit all journals against AWS S3 directly and auto-heal any missing pictures"
              className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-xl text-xs font-bold text-indigo-900 bg-gradient-to-b from-indigo-50 to-blue-50 hover:from-indigo-100 hover:to-blue-100 border border-indigo-200/80 transition-all shadow-sm cursor-pointer"
            >
              <ShieldCheck className={`w-4 h-4 ${isAuditingS3 ? 'animate-spin text-indigo-600' : 'text-indigo-600'}`} />
              <span>{isAuditingS3 ? 'Auditing S3...' : 'Audit S3 (QC)'}</span>
            </button>

            {/* Export S3 Delivery Certificate Button with Dropdown Options */}
            <div className="relative inline-flex items-center">
              <button
                onClick={() => handleExportDeliveryCertificate('captured', 'xlsx')}
                disabled={isExportingCert}
                title="Download Client QC Book Confirmation & Verification (.xlsx) for captured journals"
                className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-l-xl text-xs font-bold text-purple-900 bg-gradient-to-b from-purple-50 to-violet-50 hover:from-purple-100 hover:to-violet-100 border border-r-0 border-purple-200/80 transition-all shadow-sm cursor-pointer disabled:opacity-50"
              >
                <Award className="w-4 h-4 text-purple-600" />
                <span>{isExportingCert ? 'Generating...' : 'QC Delivery (Excel)'}</span>
              </button>
              <button
                onClick={() => setShowQcMenu(!showQcMenu)}
                disabled={isExportingCert}
                title="Export options: Captured Only, Full Manifest, or CSV"
                className="px-1.5 py-2 rounded-r-xl text-xs font-bold text-purple-900 bg-gradient-to-b from-purple-50 to-violet-50 hover:from-purple-100 hover:to-violet-100 border border-purple-200/80 transition-all shadow-sm cursor-pointer disabled:opacity-50"
              >
                <ChevronDown className="w-3.5 h-3.5 text-purple-600" />
              </button>

              {showQcMenu && (
                <div 
                  className="absolute right-0 top-full mt-1.5 w-72 bg-white rounded-xl shadow-xl border border-purple-100 py-1.5 z-50 text-xs"
                  onClick={() => setShowQcMenu(false)}
                >
                  <div className="px-3 py-1 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Client QC Verification Formats</div>
                  <button
                    onClick={() => handleExportDeliveryCertificate('captured', 'xlsx')}
                    className="w-full text-left px-3 py-2 hover:bg-purple-50 text-slate-700 flex flex-col cursor-pointer"
                  >
                    <span className="font-bold text-purple-900">QC Excel (.xlsx) - Captured Only</span>
                    <span className="text-[10px] text-slate-500">Only journals captured & verified on S3</span>
                  </button>
                  <button
                    onClick={() => handleExportDeliveryCertificate('all', 'xlsx')}
                    className="w-full text-left px-3 py-2 hover:bg-purple-50 text-slate-700 flex flex-col cursor-pointer"
                  >
                    <span className="font-bold text-purple-900">QC Excel (.xlsx) - Full Manifest</span>
                    <span className="text-[10px] text-slate-500">Complete packing list with all items & capture status</span>
                  </button>
                  <div className="my-1 border-t border-slate-100"></div>
                  <button
                    onClick={() => handleExportDeliveryCertificate('captured', 'csv')}
                    className="w-full text-left px-3 py-2 hover:bg-purple-50 text-slate-700 flex flex-col cursor-pointer"
                  >
                    <span className="font-bold text-slate-700">QC CSV (.csv) - Captured Only</span>
                    <span className="text-[10px] text-slate-500">Raw 21-column CSV delivery format</span>
                  </button>
                  <button
                    onClick={() => handleExportDeliveryCertificate('all', 'csv')}
                    className="w-full text-left px-3 py-2 hover:bg-purple-50 text-slate-700 flex flex-col cursor-pointer"
                  >
                    <span className="font-bold text-slate-700">QC CSV (.csv) - Full Manifest</span>
                    <span className="text-[10px] text-slate-500">Complete 21-column CSV packing list</span>
                  </button>
                </div>
              )}
            </div>

            <button
              onClick={handleSyncAllFromPeer}
              disabled={isSyncingPeer}
              title="Pull box shots and photos from connected LAN workstations (PC 1–PC 7)"
              className="inline-flex items-center space-x-1.5 px-3 py-2 rounded-xl text-xs font-bold text-sky-900 bg-gradient-to-b from-sky-50 to-blue-50 hover:from-sky-100 hover:to-blue-100 border border-sky-200/80 transition-all shadow-sm cursor-pointer disabled:opacity-50"
            >
              <Network className={`w-4 h-4 ${isSyncingPeer ? 'animate-spin text-sky-600' : 'text-sky-600'}`} />
              <span>{isSyncingPeer ? 'Syncing PCs...' : 'Sync LAN PCs'}</span>
            </button>

            <button
              onClick={handleExportCsv}
              className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl text-xs font-bold text-emerald-800 bg-gradient-to-b from-emerald-50 to-teal-50 hover:from-emerald-100 hover:to-teal-100 border border-emerald-200/80 transition-all shadow-sm cursor-pointer"
            >
              <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
              <span>Export Excel (CSV)</span>
            </button>

            <button
              onClick={() => { fetchItems(); checkSyncStatus(); }}
              title="Refresh Records"
              className="p-2 rounded-xl text-slate-500 hover:text-brand-700 hover:bg-blue-50 border border-slate-200 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Filter Tabs & Search Bar Strip */}
        <div className="pt-4 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
          
          {/* Filter Pills */}
          <div className="flex items-center space-x-1.5 bg-gradient-to-r from-blue-50 to-indigo-50/60 p-1 rounded-xl border border-blue-100 shadow-sm w-fit shrink-0">
            <button
              onClick={() => setActiveTab('all')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all ${
                activeTab === 'all'
                  ? 'btn-primary-gradient text-white shadow-sm'
                  : 'text-slate-600 hover:text-brand-700'
              }`}
            >
              All Lots
            </button>
            <button
              onClick={() => setActiveTab('in_progress')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all ${
                activeTab === 'in_progress'
                  ? 'btn-primary-gradient text-white shadow-sm'
                  : 'text-slate-600 hover:text-brand-700'
              }`}
            >
              In Progress
            </button>
            <button
              onClick={() => setActiveTab('completed')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all ${
                activeTab === 'completed'
                  ? 'btn-primary-gradient text-white shadow-sm'
                  : 'text-slate-600 hover:text-brand-700'
              }`}
            >
              Completed
            </button>
          </div>

          {/* Separated Search Controls: Search Lot, Search Box, Search ISBN / Title */}
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 flex-1 justify-end">
            
            {/* 1. Dedicated Search for Lot */}
            <div className="relative w-full sm:w-36 md:w-44">
              <FolderOpen className="w-3.5 h-3.5 text-blue-600 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                list="lot-search-options"
                value={lotQuery}
                onChange={(e) => setLotQuery(e.target.value)}
                placeholder="Search Lot..."
                className="w-full pl-8 pr-7 py-2 text-xs input-smooth rounded-xl outline-none border border-slate-200 focus:border-blue-500 bg-white"
                title="Search specifically by Lot Number"
              />
              {lotQuery && (
                <button
                  type="button"
                  onClick={() => setLotQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 rounded-full cursor-pointer"
                  title="Clear lot filter"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
              <datalist id="lot-search-options">
                {uniqueLots.map(l => (
                  <option key={l} value={l} />
                ))}
              </datalist>
            </div>

            {/* 2. Dedicated Search for Box */}
            <div className="relative w-full sm:w-36 md:w-44">
              <Package className="w-3.5 h-3.5 text-indigo-600 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                list="box-search-options"
                value={boxQuery}
                onChange={(e) => setBoxQuery(e.target.value)}
                placeholder="Search Box..."
                className="w-full pl-8 pr-7 py-2 text-xs input-smooth rounded-xl outline-none border border-slate-200 focus:border-indigo-500 bg-white"
                title="Search specifically by Box Number"
              />
              {boxQuery && (
                <button
                  type="button"
                  onClick={() => setBoxQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 rounded-full cursor-pointer"
                  title="Clear box filter"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
              <datalist id="box-search-options">
                {uniqueBoxes.map(b => (
                  <option key={b} value={b} />
                ))}
              </datalist>
            </div>

            {/* 3. General ISBN / Title Search */}
            <div className="relative w-full sm:w-56 md:w-64">
              <Search className="w-3.5 h-3.5 text-brand-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search ISBN(s) or Title..."
                title="Enter multiple ISBNs separated by commas, semicolons, or spaces"
                className="w-full pl-8 pr-16 py-2 text-xs input-smooth rounded-xl outline-none border border-slate-200 focus:border-brand-500 bg-white"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-12 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 rounded-full cursor-pointer"
                  title="Clear search"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
              <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200 pointer-events-none">
                {Object.keys(lotGroups).length} lots
              </span>
            </div>

            {selectedIsbns.size > 0 && (
              <button
                type="button"
                onClick={() => onDownloadZip(Array.from(selectedIsbns))}
                className="px-3 py-2 text-xs font-bold text-white bg-brand-600 hover:bg-brand-700 border border-brand-600 rounded-xl transition-all cursor-pointer shrink-0 flex items-center space-x-1.5"
                title={`Download ZIP for ${selectedIsbns.size} selected ISBN${selectedIsbns.size === 1 ? '' : 's'}`}
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download Selected ({selectedIsbns.size})</span>
              </button>
            )}

            {/* Reset All Filters button */}
            {(lotQuery || boxQuery || searchQuery) && (
              <button
                type="button"
                onClick={() => {
                  setLotQuery('');
                  setBoxQuery('');
                  setSearchQuery('');
                }}
                className="px-2.5 py-2 text-xs font-bold text-red-600 hover:text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-xl transition-all cursor-pointer shrink-0"
                title="Clear all filters"
              >
                Clear All
              </button>
            )}

          </div>

        </div>

      </div>

      {/* Lots & Boxes Grouped Table */}
      <div className="space-y-4">
        {Object.keys(lotGroups).map((lotName, lotIdx) => {
          const lotGroup = lotGroups[lotName];
          const isSearching = Boolean(lotQuery.trim() || boxQuery.trim() || searchQuery.trim());
          const isExpanded = isSearching ? true : expandedLots[lotName] !== false;
          const totalBooks = lotGroup.totalBooks;
          const completedCount = lotGroup.completedCount;
          const boxNames = Object.keys(lotGroup.boxes);

          return (
            <div key={lotName} className="white-card rounded-2xl shadow-sm">
              
              {/* Royal Blue Smooth Gradient Active Lot Bar */}
              <div
                onClick={() => toggleLotExpand(lotName)}
                className={`lot-header-gradient text-white px-5 py-3.5 flex items-center justify-between cursor-pointer transition-all select-none hover:opacity-95 ${
                  isExpanded ? 'rounded-t-2xl' : 'rounded-2xl'
                }`}
              >
                <div className="flex items-center space-x-4">
                  <span className="text-xs font-mono font-bold text-blue-200">#{lotIdx + 1}</span>
                  <span className="font-extrabold text-sm sm:text-base tracking-tight">{lotName}</span>
                </div>

                <div className="flex items-center space-x-3">
                  <div className="flex items-center space-x-1.5" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={(e) => toggleAllBoxesInLot(lotName, boxNames, true, e)}
                      className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-white/15 hover:bg-white/25 text-white transition-colors cursor-pointer"
                      title="Expand all boxes in this lot"
                    >
                      Open All
                    </button>
                    <button
                      type="button"
                      onClick={(e) => toggleAllBoxesInLot(lotName, boxNames, false, e)}
                      className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-white/15 hover:bg-white/25 text-white transition-colors cursor-pointer"
                      title="Collapse all boxes in this lot"
                    >
                      Close All
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); handleSyncLot(lotName); }}
                      disabled={syncingLots[lotName]}
                      className="flex items-center space-x-1 px-2 py-0.5 text-[10px] font-bold rounded-md bg-white/15 hover:bg-white/25 text-white transition-colors cursor-pointer disabled:opacity-50"
                      title={`Pull all captured pictures for ${lotName} from peer PC`}
                    >
                      <Network className={`w-3 h-3 ${syncingLots[lotName] ? 'animate-spin' : ''}`} />
                      <span>{syncingLots[lotName] ? 'Syncing...' : 'Sync Lot'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); handleExportLotZip(lotName); }}
                      className={`flex items-center space-x-1 px-2.5 py-0.5 text-[10px] font-bold rounded-md transition-all shadow-xs cursor-pointer ${
                        completedCount === totalBooks && totalBooks > 0
                          ? 'bg-emerald-500 hover:bg-emerald-400 text-white ring-1 ring-white/40'
                          : 'bg-amber-400 hover:bg-amber-300 text-slate-900 font-extrabold'
                      }`}
                      title={completedCount === totalBooks && totalBooks > 0 ? `Export 100% Complete ZIP for ${lotName}` : `Strict Audit & Export for ${lotName} (100% required)`}
                    >
                      <FileArchive className="w-3 h-3" />
                      <span>
                        {completedCount === totalBooks && totalBooks > 0
                          ? 'Export Lot ZIP (100%)'
                          : `Export Lot ZIP (${completedCount}/${totalBooks})`}
                      </span>
                    </button>
                  </div>
                  <span className="px-3 py-0.5 text-xs font-bold rounded-full bg-white/20 text-white backdrop-blur-sm border border-white/20">
                    {boxNames.length} {boxNames.length === 1 ? 'box' : 'boxes'} • {totalBooks} {totalBooks === 1 ? 'book' : 'books'} ({completedCount} verified)
                  </span>
                  
                  <div className="flex items-center space-x-1 text-xs font-semibold text-blue-100">
                    <span>{isExpanded ? 'Collapse' : 'Expand'}</span>
                    {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  </div>
                </div>
              </div>

              {/* Nested Box & Book Sub-Folders */}
              {isExpanded && (
                <div className="p-4 bg-white/70 rounded-b-2xl overflow-visible min-h-[140px] space-y-3.5">
                  {boxNames.length === 0 ? (
                    <div className="py-8 text-center text-slate-400">
                      <Package className="w-8 h-8 opacity-30 mx-auto mb-1 text-slate-400" />
                      <p className="text-xs font-semibold text-slate-500">No verification records in this lot yet.</p>
                      <p className="text-[11px] text-slate-400">Switch to Capture Mode to start photographing journals for {lotName}.</p>
                    </div>
                  ) : (
                    boxNames.map((boxName) => {
                      const boxItems = lotGroup.boxes[boxName];
                      const boxCompleted = boxItems.filter(i => i.isComplete).length;
                      const isExpandedBox = isBoxExpanded(lotName, boxName);
                      const boxKey = `${lotName}__${boxName}`;
                      const pageLimit = boxPageLimits[boxKey] || 25;
                      const isSearchingActive = Boolean(lotQuery.trim() || boxQuery.trim() || searchQuery.trim());
                      const displayedItems = isSearchingActive ? boxItems : boxItems.slice(0, pageLimit);

                      return (
                        <div
                          key={boxName}
                          className="border border-blue-200/70 rounded-xl overflow-hidden bg-white shadow-xs transition-all"
                        >
                          {/* Box Sub-Folder Header Bar */}
                          <div
                            onClick={() => toggleBoxExpand(lotName, boxName)}
                            className="px-4 py-2.5 bg-gradient-to-r from-blue-50/90 via-indigo-50/40 to-slate-50 border-b border-blue-100 flex items-center justify-between cursor-pointer hover:bg-blue-100/60 transition-colors select-none"
                          >
                            <div className="flex items-center space-x-3">
                              <div className="w-7 h-7 rounded-lg bg-white text-brand-700 flex items-center justify-center border border-blue-200 shadow-xs">
                                <Package className="w-4 h-4 text-brand-600" />
                              </div>
                              <div className="flex items-center space-x-2">
                                <span className="text-[10px] font-extrabold text-brand-700 tracking-wider uppercase">BOX</span>
                                <span className="font-mono font-extrabold text-xs sm:text-sm text-slate-900">{boxName}</span>
                              </div>
                              <span className="px-2.5 py-0.5 text-[11px] font-bold rounded-full bg-white text-brand-800 border border-blue-200/90 shadow-xs">
                                {boxItems.length} {boxItems.length === 1 ? 'journal' : 'journals'} ({boxCompleted} verified)
                              </span>
                            </div>

                            <div className="flex items-center space-x-1.5 text-xs font-bold text-brand-700">
                              <span className="text-[11px]">{isExpandedBox ? 'Collapse Box' : 'Expand Box'}</span>
                              {isExpandedBox ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                            </div>
                          </div>

                          {/* Table of Journals Inside This Box */}
                          {isExpandedBox && (
                            <div className="overflow-x-auto">
                              <table className="w-full text-left text-xs border-collapse">
                                <thead>
                                  <tr className="text-slate-400 font-bold uppercase tracking-wider text-[10px] border-b border-slate-100 bg-slate-50/50">
                                    <th className="py-2.5 px-3 w-10">
                                      <input
                                        type="checkbox"
                                        checked={displayedItems.length > 0 && displayedItems.every(item => selectedIsbns.has(item.isbn))}
                                        onChange={(e) => toggleSelectAllVisible(displayedItems, e.target.checked)}
                                        className="w-3.5 h-3.5 rounded border-slate-300 text-brand-600 focus:ring-brand-500 cursor-pointer"
                                        aria-label="Select all visible journals"
                                      />
                                    </th>
                                    <th className="py-2.5 px-3">#</th>
                                    <th className="py-2.5 px-3">ISBN & TITLE</th>
                                    <th className="py-2.5 px-3">PICTURES (7 SHOTS)</th>
                                    <th className="py-2.5 px-3">STATION / OPERATOR</th>
                                    <th className="py-2.5 px-3">STATUS</th>
                                    <th className="py-2.5 px-3 text-right">ACTIONS</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 font-sans">
                                  {displayedItems.map((item, itemIdx) => {
                                    const book = item.metadata?.bookDetails;
                                    const station = item.metadata?.station || item.metadata?.operator || 'Station-01';

                                    return (
                                      <tr
                                        key={item.isbn}
                                        className={`${selectedIsbns.has(item.isbn) ? 'bg-blue-50/70' : 'hover:bg-blue-50/30'} transition-colors`}
                                        style={{ contentVisibility: 'auto', containIntrinsicSize: '0 54px' }}
                                      >
                                        <td className="py-3 px-3">
                                          <input
                                            type="checkbox"
                                            checked={selectedIsbns.has(item.isbn)}
                                            onChange={() => toggleSelectedIsbn(item.isbn)}
                                            className="w-3.5 h-3.5 rounded border-slate-300 text-brand-600 focus:ring-brand-500 cursor-pointer"
                                            aria-label={`Select ${item.isbn}`}
                                          />
                                        </td>
                                        <td className="py-3 px-3 font-mono text-slate-400 text-xs">
                                          {itemIdx + 1}
                                        </td>

                                        <td className="py-3 px-3 min-w-[200px]">
                                          <div className="flex items-center space-x-1.5 flex-wrap">
                                            <span className="font-mono font-bold text-slate-900">{item.isbn}</span>
                                            {(item.partNumber || item.isbn.match(/_Part(\d+)/i)) && (
                                              <span className="px-1.5 py-0.2 rounded-md bg-indigo-50 border border-indigo-200 text-indigo-700 text-[10px] font-bold shrink-0">
                                                Part {item.partNumber || item.isbn.match(/_Part(\d+)/i)?.[1]}{item.totalParts ? ` of ${item.totalParts}` : ''}
                                              </span>
                                            )}
                                          </div>
                                          {book?.title && (
                                            <div className="text-[11px] font-semibold text-slate-600 truncate max-w-xs">{book.title}</div>
                                          )}
                                        </td>

                                        {/* 7 Shots Mini-Thumbnails Strip */}
                                        <td className="py-3 px-3">
                                          <div className="flex items-center space-x-1.5">
                                            {[1, 2, 3, 4, 5, 6, 7].map((s) => {
                                              const shotUrl = getShotUrl(item, s);
                                              const thumbUrl = getShotThumbUrl(item, s, 120);
                                              
                                              return (
                                                <div
                                                  key={s}
                                                  onClick={() => {
                                                    if (shotUrl) {
                                                      setLightboxData({
                                                        item,
                                                        currentShotNumber: s,
                                                        zoomLevel: 1,
                                                        rotation: 0
                                                      });
                                                      setPanPosition({ x: 0, y: 0 });
                                                    }
                                                  }}
                                                  title={`Shot ${s}: ${SHOT_DEFINITIONS[s - 1]?.label || 'Shot ' + s} (Click to inspect full size)`}
                                                  className={`w-7 h-7 rounded-md overflow-hidden flex items-center justify-center border cursor-pointer transition-transform hover:scale-110 active:scale-95 shadow-xs ${
                                                    shotUrl 
                                                      ? 'bg-slate-900 border-blue-200 ring-1 ring-blue-400/20' 
                                                      : 'bg-slate-100 border-slate-200'
                                                  }`}
                                                >
                                                  {thumbUrl ? (
                                                    <img 
                                                      src={thumbUrl} 
                                                      alt={`Shot ${s}`} 
                                                      loading="lazy" 
                                                      decoding="async" 
                                                      className="w-full h-full object-cover" 
                                                    />
                                                  ) : (
                                                    <span className="text-[8px] font-bold text-slate-300 font-mono">{s}</span>
                                                  )}
                                                </div>
                                              );
                                            })}

                                            <button
                                              onClick={() => setSelectedPhotoModal({ isbn: item.isbn, shots: item.shots, item })}
                                              title="View all 7 shots in detail"
                                              className="p-1 text-slate-400 hover:text-brand-700 rounded-md hover:bg-slate-100 transition-colors"
                                            >
                                              <Eye className="w-3.5 h-3.5" />
                                            </button>
                                          </div>
                                        </td>

                                        <td className="py-3 px-3 text-slate-500 font-medium">
                                          {station}
                                        </td>

                                        <td className="py-3 px-3">
                                          <div className="flex flex-col gap-1 items-start">
                                            {item.isComplete ? (
                                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-white text-emerald-700 border border-emerald-400 shadow-sm">
                                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                                                COMPLETED
                                              </span>
                                            ) : (
                                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-300">
                                                <AlertCircle className="w-3.5 h-3.5 text-amber-500" />
                                                {item.shotsCount}/7 SHOTS
                                              </span>
                                            )}
                                            {item.metadata?.s3Upload ? (
                                              <button
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  const link = item.metadata?.s3Upload?.shareableLink || item.metadata?.s3Upload?.s3FolderUri;
                                                  if (link) handleCopyS3Link(item.isbn, link);
                                                }}
                                                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-[10px] font-bold shadow-xs cursor-pointer transition-colors ${
                                                  item.metadata.s3Upload.cloudVerified || (item.metadata.s3Upload.fileCount && item.metadata.s3Upload.fileCount >= 7)
                                                    ? 'bg-green-100 hover:bg-green-200 text-green-800 border border-green-300'
                                                    : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-300'
                                                }`}
                                                title={`Cloud Presence: ${item.metadata.s3Upload.s3FolderUri}\nClick to copy S3 link`}
                                              >
                                                {item.metadata.s3Upload.cloudVerified || (item.metadata.s3Upload.fileCount && item.metadata.s3Upload.fileCount >= 7) ? (
                                                  <CheckCircle2 className="w-3 h-3 text-green-600" />
                                                ) : (
                                                  <CloudUpload className="w-3 h-3 text-emerald-600" />
                                                )}
                                                <span>
                                                  {copiedS3Id === item.isbn 
                                                    ? '✓ Link Copied' 
                                                    : item.metadata.s3Upload.cloudVerified || (item.metadata.s3Upload.fileCount && item.metadata.s3Upload.fileCount >= 7)
                                                      ? `🟢 S3 Verified (${item.metadata.s3Upload.fileCount || 7}/7)`
                                                      : `🟡 S3 Synced (${item.metadata.s3Upload.fileCount || 0}/7)`}
                                                </span>
                                              </button>
                                            ) : item.isComplete ? (
                                              <span
                                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200"
                                                title="Syncing to S3 in background..."
                                              >
                                                <CloudUpload className="w-3 h-3 text-blue-500 animate-pulse" />
                                                S3 Syncing...
                                              </span>
                                            ) : null}
                                          </div>
                                        </td>

                                        <td className="py-3 px-3 text-right shrink-0 relative">
                                          <div className="flex items-center justify-end">
                                            <button
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                if (activeActionMenu?.isbn === item.isbn) {
                                                  setActiveActionMenu(null);
                                                } else {
                                                  const rect = e.currentTarget.getBoundingClientRect();
                                                  const menuHeight = item.metadata?.s3Upload ? 320 : 280;
                                                  const spaceBelow = window.innerHeight - rect.bottom;
                                                  const openUpwards = spaceBelow < menuHeight && rect.top > menuHeight;
                                                  setActiveActionMenu({
                                                    isbn: item.isbn,
                                                    item,
                                                    x: rect.right,
                                                    y: openUpwards ? rect.top : rect.bottom,
                                                    openUpwards
                                                  });
                                                }
                                              }}
                                              title="Actions"
                                              className={`p-1.5 rounded-xl border transition-all cursor-pointer ${
                                                activeActionMenu?.isbn === item.isbn
                                                  ? 'bg-blue-50 text-brand-700 border-brand-300 shadow-sm'
                                                  : 'text-slate-500 hover:text-brand-700 hover:bg-blue-50/80 border-slate-200/80 shadow-xs'
                                              }`}
                                            >
                                              <MoreVertical className="w-4 h-4" />
                                            </button>
                                          </div>
                                        </td>

                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                              {boxItems.length > pageLimit && !isSearchingActive && (
                                <div className="py-2.5 px-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                                  <span>Showing <strong>{displayedItems.length}</strong> of <strong>{boxItems.length}</strong> journals in Box {boxName}</span>
                                  <div className="flex items-center space-x-2">
                                    <button
                                      type="button"
                                      onClick={() => setBoxPageLimits(prev => ({ ...prev, [boxKey]: (prev[boxKey] || 25) + 30 }))}
                                      className="px-3 py-1 bg-white hover:bg-blue-50 text-brand-700 font-bold border border-blue-200 rounded-lg shadow-xs cursor-pointer transition-colors"
                                    >
                                      Load More (+30) ▼
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setBoxPageLimits(prev => ({ ...prev, [boxKey]: boxItems.length }))}
                                      className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg transition-colors cursor-pointer"
                                    >
                                      Show All
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}

            </div>
          );
        })}
      </div>

      {/* 7 Shots Detailed Overview Modal (Rendered in Portal to avoid clipping) */}
      {selectedPhotoModal && createPortal(
        <div 
          className="fixed inset-0 z-[99998] flex items-center justify-center p-3 sm:p-6 bg-slate-950/80 backdrop-blur-sm animate-fade-in"
          onClick={() => setSelectedPhotoModal(null)}
        >
          <div 
            className="w-full max-w-5xl max-h-[92vh] flex flex-col rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="p-4 sm:p-5 border-b border-blue-100 flex items-center justify-between bg-gradient-to-r from-blue-50/70 to-indigo-50/50">
              <div className="flex items-center space-x-3">
                <div className="p-2.5 rounded-xl btn-primary-gradient text-white shadow-md shadow-brand-500/20">
                  <LayoutGrid className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center space-x-2">
                    <h3 className="text-base sm:text-lg font-extrabold text-slate-900 font-mono tracking-tight">
                      {selectedPhotoModal.isbn}
                    </h3>
                    <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-brand-800 border border-blue-200">
                      7 Verification Shots
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 font-medium truncate max-w-lg">
                    {selectedPhotoModal.item.metadata?.bookDetails?.title || 'Journal Proof Verification Package'}
                    {selectedPhotoModal.item.metadata?.lotNumber ? ` • Lot ${selectedPhotoModal.item.metadata.lotNumber}` : ''}
                    {selectedPhotoModal.item.metadata?.boxNumber ? ` • Box ${selectedPhotoModal.item.metadata.boxNumber}` : ''}
                  </p>
                </div>
              </div>

              <div className="flex items-center space-x-2">
                <button
                  onClick={() => {
                    setLightboxData({
                      item: selectedPhotoModal.item,
                      currentShotNumber: 1,
                      zoomLevel: 1,
                      rotation: 0
                    });
                    setPanPosition({ x: 0, y: 0 });
                  }}
                  className="px-3 py-1.5 rounded-xl bg-brand-50 hover:bg-brand-100 text-brand-700 border border-brand-200 text-xs font-bold flex items-center space-x-1.5 transition-colors cursor-pointer"
                  title="Open full-screen Lightbox starting at Shot 1"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                  <span>Fullscreen HD</span>
                </button>
                <button
                  onClick={() => setSelectedPhotoModal(null)}
                  className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                  title="Close (Esc)"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* S3 Status Pill (if uploaded) */}
            {selectedPhotoModal.item.metadata?.s3Upload && (
              <div className="mx-4 sm:mx-6 mt-3 px-3.5 py-2 rounded-xl bg-emerald-50 border border-emerald-200 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-900">
                <div className="flex items-center space-x-2">
                  {selectedPhotoModal.item.metadata.s3Upload.cloudVerified || (selectedPhotoModal.item.metadata.s3Upload.fileCount && selectedPhotoModal.item.metadata.s3Upload.fileCount >= 7) ? (
                    <CheckCircle2 className="w-4 h-4 text-green-600" />
                  ) : (
                    <CloudUpload className="w-4 h-4 text-emerald-600" />
                  )}
                  <span className="font-bold">
                    {selectedPhotoModal.item.metadata.s3Upload.cloudVerified || (selectedPhotoModal.item.metadata.s3Upload.fileCount && selectedPhotoModal.item.metadata.s3Upload.fileCount >= 7)
                      ? '🟢 100% S3 Cloud Verified:'
                      : 'AWS S3 Synced:'}
                  </span>
                  <span className="font-mono text-[11px] text-emerald-700 select-all truncate max-w-sm">
                    {selectedPhotoModal.item.metadata.s3Upload.s3FolderUri}
                  </span>
                </div>
                <div className="flex items-center space-x-2">
                  {selectedPhotoModal.item.metadata.s3Upload.shareableLink && (
                    <a
                      href={selectedPhotoModal.item.metadata.s3Upload.shareableLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2.5 py-1 text-[11px] font-bold bg-white text-emerald-800 border border-emerald-300 rounded-lg hover:bg-emerald-100 transition-colors flex items-center space-x-1"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Open Link</span>
                    </a>
                  )}
                  <button
                    onClick={() => {
                      const link = selectedPhotoModal.item.metadata?.s3Upload?.shareableLink || selectedPhotoModal.item.metadata?.s3Upload?.s3FolderUri;
                      if (link) handleCopyS3Link(selectedPhotoModal.isbn, link);
                    }}
                    className="px-2.5 py-1 text-[11px] font-bold bg-emerald-700 text-white rounded-lg hover:bg-emerald-600 transition-colors cursor-pointer"
                  >
                    {copiedS3Id === selectedPhotoModal.isbn ? '✓ Link Copied' : 'Copy S3 Link'}
                  </button>
                </div>
              </div>
            )}

            {/* 7 Shots Grid */}
            <div className="p-4 sm:p-6 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 flex-1">
              {[...SHOT_DEFINITIONS].sort((a, b) => {
                const order = [3, 7, 5, 4, 6, 1, 2]; // Front (3), Back (7), Title (5), Spine (4), Edition (6), Box A (1), Box B (2)
                return order.indexOf(a.shotNumber) - order.indexOf(b.shotNumber);
              }).map((def) => {
                const shotUrl = getShotUrl(selectedPhotoModal.item, def.shotNumber);

                return (
                  <div 
                    key={def.shotNumber} 
                    className="rounded-2xl border border-slate-200 bg-slate-50/60 p-3 flex flex-col justify-between hover:border-brand-300 hover:bg-blue-50/20 transition-all group"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center space-x-1.5">
                        <span className="w-5 h-5 rounded-md bg-brand-600 text-white text-[10px] font-bold flex items-center justify-center font-mono">
                          {def.shotNumber}
                        </span>
                        <span className="text-xs font-bold text-slate-800 truncate">{def.label}</span>
                      </div>
                      <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                        def.scope === 'box_level' ? 'bg-amber-100 text-amber-800' : 'bg-blue-100 text-brand-800'
                      }`}>
                        {def.scope === 'box_level' ? 'Box' : 'Book'}
                      </span>
                    </div>

                    <div 
                      className="relative aspect-[4/3] rounded-xl overflow-hidden bg-slate-950 flex items-center justify-center border border-slate-200 shadow-xs cursor-pointer group-hover:shadow-md transition-all"
                      onClick={() => {
                        if (shotUrl) {
                          setLightboxData({
                            item: selectedPhotoModal.item,
                            currentShotNumber: def.shotNumber,
                            zoomLevel: 1,
                            rotation: 0
                          });
                          setPanPosition({ x: 0, y: 0 });
                        }
                      }}
                    >
                      {shotUrl ? (
                        <>
                          <img
                            src={toThumbnailUrl(shotUrl, 480) || shotUrl}
                            alt={def.label}
                            className="w-full h-full object-contain group-hover:scale-105 transition-transform duration-200"
                            loading="lazy"
                            decoding="async"
                          />
                          <div className="absolute inset-0 bg-slate-900/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                            <span className="px-2.5 py-1 rounded-lg bg-black/80 text-white text-xs font-bold flex items-center space-x-1 backdrop-blur-xs">
                              <ZoomIn className="w-3.5 h-3.5" />
                              <span>Inspect HD</span>
                            </span>
                          </div>
                        </>
                      ) : (
                        <div className="text-center p-3 text-slate-500">
                          <AlertCircle className="w-6 h-6 mx-auto mb-1 text-slate-600" />
                          <span className="text-xs font-semibold block">Not Captured</span>
                        </div>
                      )}
                    </div>

                    {shotUrl && (
                      <button
                        onClick={() => {
                          setLightboxData({
                            item: selectedPhotoModal.item,
                            currentShotNumber: def.shotNumber,
                            zoomLevel: 1,
                            rotation: 0
                          });
                          setPanPosition({ x: 0, y: 0 });
                        }}
                        className="mt-2 w-full py-1 text-[11px] font-bold text-brand-700 bg-white hover:bg-brand-50 rounded-lg border border-brand-200 transition-colors flex items-center justify-center space-x-1 cursor-pointer"
                      >
                        <ZoomIn className="w-3 h-3" />
                        <span>Inspect Shot {def.shotNumber}</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Modal Footer Actions */}
            <div className="p-3 sm:p-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center space-x-2">
                <button
                  onClick={() => onOpenExplorer(selectedPhotoModal.isbn)}
                  className="px-3 py-1.5 text-xs font-bold text-slate-700 bg-white hover:bg-amber-50 rounded-xl border border-slate-200 hover:border-amber-300 transition-colors flex items-center space-x-1.5 cursor-pointer shadow-xs"
                >
                  <FolderOpen className="w-4 h-4 text-amber-500" />
                  <span>Open Folder</span>
                </button>
                <button
                  onClick={() => onDownloadZip(selectedPhotoModal.isbn)}
                  className="px-3 py-1.5 text-xs font-bold text-slate-700 bg-white hover:bg-blue-50 rounded-xl border border-slate-200 hover:border-blue-300 transition-colors flex items-center space-x-1.5 cursor-pointer shadow-xs"
                >
                  <Download className="w-4 h-4 text-brand-600" />
                  <span>Download ZIP</span>
                </button>
              </div>

              <button
                onClick={() => setSelectedPhotoModal(null)}
                className="px-4 py-1.5 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-white rounded-xl transition-colors cursor-pointer shadow-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Crystal-Clear High-Resolution Photo Lightbox Inspector (Rendered in Portal) */}
      {lightboxData && (() => {
        const def = SHOT_DEFINITIONS.find(d => d.shotNumber === lightboxData.currentShotNumber) || SHOT_DEFINITIONS[0];
        const shotUrl = getShotUrl(lightboxData.item, lightboxData.currentShotNumber);

        const handlePrev = (e: React.MouseEvent) => {
          e.stopPropagation();
          const order = [3, 7, 5, 4, 6, 1, 2]; // Front (3), Back (7), Title (5), Spine (4), Edition (6), Box A (1), Box B (2)
          const currIdx = order.indexOf(lightboxData.currentShotNumber);
          const prevIdx = currIdx > 0 ? currIdx - 1 : order.length - 1;
          setLightboxData(prev => prev ? { ...prev, currentShotNumber: order[prevIdx], zoomLevel: 1, rotation: 0 } : null);
          setPanPosition({ x: 0, y: 0 });
        };

        const handleNext = (e: React.MouseEvent) => {
          e.stopPropagation();
          const order = [3, 7, 5, 4, 6, 1, 2];
          const currIdx = order.indexOf(lightboxData.currentShotNumber);
          const nextIdx = currIdx < order.length - 1 ? currIdx + 1 : 0;
          setLightboxData(prev => prev ? { ...prev, currentShotNumber: order[nextIdx], zoomLevel: 1, rotation: 0 } : null);
          setPanPosition({ x: 0, y: 0 });
        };

        const handleWheel = (e: React.WheelEvent) => {
          e.preventDefault();
          e.stopPropagation();
          const zoomFactor = e.deltaY < 0 ? 1.15 : 0.85;
          setLightboxData(prev => {
            if (!prev) return null;
            const next = Math.max(0.5, Math.min(6, prev.zoomLevel * zoomFactor));
            if (next <= 1) {
              setPanPosition({ x: 0, y: 0 });
            }
            return { ...prev, zoomLevel: Number(next.toFixed(2)) };
          });
        };

        const handleMouseDown = (e: React.MouseEvent) => {
          if (lightboxData.zoomLevel > 1) {
            e.preventDefault();
            setIsDragging(true);
            setDragStart({ x: e.clientX - panPosition.x, y: e.clientY - panPosition.y });
          }
        };

        const handleMouseMove = (e: React.MouseEvent) => {
          if (isDragging && lightboxData.zoomLevel > 1) {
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

        const handleResetZoom = (e: React.MouseEvent) => {
          e.stopPropagation();
          setLightboxData(prev => prev ? { ...prev, zoomLevel: 1, rotation: 0 } : null);
          setPanPosition({ x: 0, y: 0 });
        };

        const handleRotate = (e: React.MouseEvent) => {
          e.stopPropagation();
          setLightboxData(prev => prev ? { ...prev, rotation: (prev.rotation + 90) % 360 } : null);
        };

        return createPortal(
          <div 
            className="fixed inset-0 z-[99999] bg-slate-950/98 flex flex-col items-stretch justify-between animate-fade-in select-none"
            onClick={() => setLightboxData(null)}
          >
            {/* Top Controls Bar */}
            <div 
              className="p-3 sm:p-4 bg-slate-900/95 border-b border-white/10 flex flex-wrap items-center justify-between gap-3 text-white z-10"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center space-x-3">
                <span className="px-2.5 py-1 rounded-lg bg-brand-600 text-white font-bold text-xs">
                  Shot {def.shotNumber} of 7
                </span>
                <div>
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <span>{def.label}</span>
                    <span className="text-xs font-normal text-slate-400 font-mono">({lightboxData.item.isbn})</span>
                  </h3>
                  <p className="text-[11px] text-slate-400 truncate max-w-md">
                    {lightboxData.item.metadata?.bookDetails?.title || `Lot: ${lightboxData.item.lotNumber || 'Unassigned'} • Box: ${lightboxData.item.boxNumber || 'Unassigned'}`}
                  </p>
                </div>
              </div>

              {/* Toolbar: Scroll Zoom Indicator, Fit, Rotate, Grid View, Open Raw, Close */}
              <div className="flex items-center space-x-2">
                {/* Zoom Level Indicator & Guide */}
                <div 
                  className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 text-slate-200"
                  title="Scroll mouse wheel over image to zoom in / out"
                >
                  <span className="text-xs font-mono font-bold">{Math.round(lightboxData.zoomLevel * 100)}%</span>
                  <span className="text-[10px] text-slate-400 font-medium hidden sm:inline">• Scroll to Zoom</span>
                </div>

                {lightboxData.zoomLevel !== 1 && (
                  <button
                    onClick={handleResetZoom}
                    title="Reset Zoom to 100% (Fit)"
                    className="px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-slate-200 border border-white/15 transition-colors cursor-pointer"
                  >
                    Fit
                  </button>
                )}

                <button
                  onClick={handleRotate}
                  title="Rotate 90°"
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-slate-200 border border-white/15 transition-colors cursor-pointer"
                >
                  <RotateCw className="w-4 h-4" />
                </button>

                <button
                  onClick={() => {
                    setSelectedPhotoModal({
                      isbn: lightboxData.item.isbn,
                      shots: lightboxData.item.shots,
                      item: lightboxData.item
                    });
                    setLightboxData(null);
                  }}
                  title="View all 7 shots in grid overview"
                  className="px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold text-slate-200 border border-white/15 transition-colors flex items-center space-x-1 cursor-pointer"
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                  <span>Grid View</span>
                </button>

                {shotUrl && (
                  <a
                    href={shotUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Open full resolution in a new tab"
                    className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-slate-200 border border-white/15 transition-colors flex items-center"
                  >
                    <ExternalLink className="w-4 h-4" />
                  </a>
                )}

                <button
                  onClick={() => setLightboxData(null)}
                  title="Close Lightbox (Esc)"
                  className="p-2 rounded-xl bg-red-600/80 hover:bg-red-500 text-white font-bold transition-colors cursor-pointer ml-2"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Main Image Stage (with Pan / Zoom) */}
            <div 
              className="flex-1 relative flex items-center justify-center overflow-hidden p-4 cursor-default select-none"
              onClick={(e) => e.stopPropagation()}
              onWheel={handleWheel}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
            >
              {/* Previous Button */}
              <button
                onClick={handlePrev}
                title="Previous Shot (Left Arrow)"
                className="absolute left-4 z-20 p-3 rounded-full bg-black/60 hover:bg-black/90 text-white border border-white/20 backdrop-blur-md transition-all active:scale-95 cursor-pointer shadow-xl"
              >
                <ChevronLeft className="w-6 h-6" />
              </button>

              {shotUrl ? (
                <div 
                  className="flex items-center justify-center max-w-full max-h-full"
                  style={{
                    transform: `translate(${panPosition.x}px, ${panPosition.y}px) scale(${lightboxData.zoomLevel}) rotate(${lightboxData.rotation}deg)`,
                    transformOrigin: 'center center',
                    transition: isDragging ? 'none' : 'transform 0.12s ease-out'
                  }}
                >
                  <img
                    src={shotUrl}
                    alt={def.label}
                    draggable={false}
                    className={`max-h-[72vh] max-w-[85vw] object-contain rounded-lg shadow-2xl border border-white/10 select-none ${
                      lightboxData.zoomLevel > 1 
                        ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') 
                        : 'cursor-default'
                    }`}
                    style={{ imageRendering: 'auto' }}
                  />
                </div>
              ) : (
                <div className="text-center text-slate-400 p-12 bg-slate-900/60 rounded-2xl border border-white/10">
                  <AlertCircle className="w-12 h-12 mx-auto mb-3 text-slate-500" />
                  <h4 className="text-base font-bold text-white mb-1">Shot {def.shotNumber} Not Captured</h4>
                  <p className="text-xs text-slate-400">This shot is missing for ISBN {lightboxData.item.isbn}</p>
                </div>
              )}

              {/* Next Button */}
              <button
                onClick={handleNext}
                title="Next Shot (Right Arrow)"
                className="absolute right-4 z-20 p-3 rounded-full bg-black/60 hover:bg-black/90 text-white border border-white/20 backdrop-blur-md transition-all active:scale-95 cursor-pointer shadow-xl"
              >
                <ChevronRightIcon className="w-6 h-6" />
              </button>
            </div>

            {/* Bottom 7-Shot Thumbnail Strip */}
            <div 
              className="p-3 bg-slate-900/95 border-t border-white/10 flex items-center justify-center gap-2 overflow-x-auto z-10"
              onClick={(e) => e.stopPropagation()}
            >
              {[...SHOT_DEFINITIONS].sort((a, b) => {
                const order = [3, 7, 5, 4, 6, 1, 2]; // Front (3), Back (7), Title (5), Spine (4), Edition (6), Box A (1), Box B (2)
                return order.indexOf(a.shotNumber) - order.indexOf(b.shotNumber);
              }).map((d) => {
                const thumbUrl = getShotThumbUrl(lightboxData.item, d.shotNumber, 120);
                const isSelected = d.shotNumber === lightboxData.currentShotNumber;

                return (
                  <button
                    key={d.shotNumber}
                    onClick={() => {
                      setLightboxData(prev => prev ? { ...prev, currentShotNumber: d.shotNumber, zoomLevel: 1, rotation: 0 } : null);
                      setPanPosition({ x: 0, y: 0 });
                    }}
                    className={`flex items-center space-x-2 px-3 py-1.5 rounded-xl border transition-all cursor-pointer shrink-0 ${
                      isSelected
                        ? 'bg-brand-600 text-white border-brand-400 shadow-md ring-2 ring-brand-400/40'
                        : 'bg-slate-800/80 hover:bg-slate-800 text-slate-300 border-white/10'
                    }`}
                  >
                    <div className="w-6 h-6 rounded bg-black overflow-hidden flex items-center justify-center shrink-0 border border-white/15">
                      {thumbUrl ? (
                        <img src={thumbUrl} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <span className="text-[9px] font-mono text-slate-500">{d.shotNumber}</span>
                      )}
                    </div>
                    <div className="text-left">
                      <span className="text-xs font-bold block leading-tight">{d.shotNumber}. {d.label}</span>
                      <span className="text-[10px] text-slate-400 block">{d.scope === 'box_level' ? 'Box' : 'Book'}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        );
      })()}


      {/* Floating Action Menu Dropdown Portal */}
      {activeActionMenu && createPortal(
        <div 
          className="fixed z-[9999] w-56 bg-white/98 backdrop-blur-md rounded-2xl shadow-2xl border border-blue-200/90 py-1.5 animate-fade-in text-left divide-y divide-slate-100 ring-1 ring-slate-900/10"
          style={{
            position: 'fixed',
            right: Math.max(12, window.innerWidth - activeActionMenu.x),
            ...(activeActionMenu.openUpwards 
              ? { bottom: window.innerHeight - activeActionMenu.y + 6 } 
              : { top: activeActionMenu.y + 6 })
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="py-1">
            <button
              onClick={() => {
                const isbn = activeActionMenu.isbn;
                setActiveActionMenu(null);
                onSelectIsbnForCapture(isbn);
              }}
              className="w-full px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-blue-50 hover:text-brand-700 flex items-center space-x-2.5 transition-colors cursor-pointer"
            >
              <Camera className="w-4 h-4 text-brand-600 shrink-0" />
              <span>Inspect / Retake</span>
            </button>

            <button
              onClick={() => {
                const { isbn, item } = activeActionMenu;
                setActiveActionMenu(null);
                setSelectedPhotoModal({ isbn, shots: item.shots, item });
              }}
              className="w-full px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-blue-50 hover:text-brand-700 flex items-center space-x-2.5 transition-colors cursor-pointer"
            >
              <Eye className="w-4 h-4 text-brand-600 shrink-0" />
              <span>View 7 Photos</span>
            </button>
          </div>

          {/* Manual AWS S3 Upload Option */}
          <div className="py-1">
            <button
              onClick={() => {
                const isbn = activeActionMenu.isbn;
                setActiveActionMenu(null);
                handleManualS3Upload(isbn);
              }}
              disabled={uploadingS3Isbn === activeActionMenu.isbn}
              className="w-full px-3.5 py-2 text-xs font-bold text-blue-700 hover:bg-blue-50 flex items-center space-x-2.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <CloudUpload className={`w-4 h-4 text-blue-600 shrink-0 ${uploadingS3Isbn === activeActionMenu.isbn ? 'animate-bounce' : ''}`} />
              <span>
                {uploadingS3Isbn === activeActionMenu.isbn 
                  ? 'Uploading to S3...' 
                  : activeActionMenu.item.metadata?.s3Upload 
                    ? 'Re-upload to AWS S3' 
                    : 'Upload to AWS S3'}
              </span>
            </button>
          </div>

          {activeActionMenu.item.metadata?.s3Upload && (
            <div className="py-1">
              <button
                onClick={() => {
                  const { isbn, item } = activeActionMenu;
                  setActiveActionMenu(null);
                  const link = item.metadata?.s3Upload?.shareableLink || item.metadata?.s3Upload?.s3FolderUri;
                  if (link) handleCopyS3Link(isbn, link);
                }}
                className="w-full px-3.5 py-2 text-xs font-bold text-emerald-700 hover:bg-emerald-50 flex items-center space-x-2.5 transition-colors cursor-pointer"
              >
                <CloudUpload className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{copiedS3Id === activeActionMenu.isbn ? '✓ Link Copied!' : 'Copy S3 Cloud Link'}</span>
              </button>
            </div>
          )}

          <div className="py-1">
            <button
              onClick={() => {
                const isbn = activeActionMenu.isbn;
                setActiveActionMenu(null);
                onOpenExplorer(isbn);
              }}
              className="w-full px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-amber-50 hover:text-amber-800 flex items-center space-x-2.5 transition-colors cursor-pointer"
            >
              <FolderOpen className="w-4 h-4 text-amber-500 shrink-0" />
              <span>Open Folder</span>
            </button>

            <button
              onClick={() => {
                const isbn = activeActionMenu.isbn;
                setActiveActionMenu(null);
                onDownloadZip(isbn);
              }}
              className="w-full px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-blue-50 hover:text-brand-700 flex items-center space-x-2.5 transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4 text-brand-600 shrink-0" />
              <span>Download ZIP</span>
            </button>
          </div>

          <div className="py-1">
            <button
              onClick={(e) => {
                const isbn = activeActionMenu.isbn;
                setActiveActionMenu(null);
                handleDeleteItem(isbn, e);
              }}
              className="w-full px-3.5 py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 hover:text-rose-700 flex items-center space-x-2.5 transition-colors cursor-pointer"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              <span>Delete Record</span>
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* ------------------------------------------------------------- */}
      {/* Pre-Transmission 100% Completeness Gate Modal */}
      {/* ------------------------------------------------------------- */}
      {lotAuditModal && lotAuditModal.isOpen && createPortal(
        <div className="fixed inset-0 z-[99999] bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl max-w-2xl w-full border border-slate-200 overflow-hidden animate-scale-up">
            {/* Header */}
            <div className={`p-5 text-white flex items-center justify-between ${
              lotAuditModal.auditData?.is100Percent
                ? 'bg-gradient-to-r from-emerald-600 to-teal-600'
                : 'bg-gradient-to-r from-amber-600 via-rose-600 to-red-600'
            }`}>
              <div className="flex items-center space-x-3">
                <div className="p-2 rounded-xl bg-white/20">
                  {lotAuditModal.auditData?.is100Percent ? (
                    <ShieldCheck className="w-6 h-6 text-white" />
                  ) : (
                    <ShieldAlert className="w-6 h-6 text-white" />
                  )}
                </div>
                <div>
                  <h3 className="text-base font-extrabold">
                    {lotAuditModal.auditData?.is100Percent ? '100% Lot Verification Passed' : 'Strict 100% Rule — Transmission Blocked'}
                  </h3>
                  <p className="text-xs text-white/80">
                    Lot: <span className="font-mono font-bold text-white">{lotAuditModal.lotNumber}</span> • Verification Quality Gate
                  </p>
                </div>
              </div>
              <button
                onClick={() => setLotAuditModal(null)}
                className="p-1.5 rounded-xl bg-white/10 hover:bg-white/25 text-white transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body */}
            <div className="p-6 space-y-4 max-h-[70vh] overflow-y-auto">
              {/* Progress Bar & Summary */}
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2">
                <div className="flex items-center justify-between text-xs font-bold">
                  <span className="text-slate-700">Lot Verification Progress</span>
                  <span className={`font-mono ${lotAuditModal.auditData?.is100Percent ? 'text-emerald-700' : 'text-rose-700'}`}>
                    {lotAuditModal.auditData?.completedJournals} / {lotAuditModal.auditData?.totalJournals} Journals Ready ({lotAuditModal.auditData?.completionPercentage}%)
                  </span>
                </div>
                <div className="w-full h-3 bg-slate-200 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-500 ${
                      lotAuditModal.auditData?.is100Percent ? 'bg-emerald-500' : 'bg-gradient-to-r from-amber-500 to-rose-500'
                    }`}
                    style={{ width: `${lotAuditModal.auditData?.completionPercentage || 0}%` }}
                  />
                </div>
                <p className="text-[11px] text-slate-500">
                  {lotAuditModal.auditData?.is100Percent
                    ? 'All journals in this lot have all required proof pictures captured and verified. Safe to transmit!'
                    : 'Our strict rule requires 100% of journals to be fully photographed before export or transmission. Missing shots are listed below:'}
                </p>
              </div>

              {/* Incomplete Checklist */}
              {!lotAuditModal.auditData?.is100Percent && lotAuditModal.auditData?.incompleteItems?.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                    <span>Incomplete Journals ({lotAuditModal.auditData.incompleteItems.length})</span>
                    <span className="text-[11px] text-slate-400">Click Capture to take missing photos</span>
                  </div>
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-2xl overflow-hidden bg-white max-h-56 overflow-y-auto">
                    {lotAuditModal.auditData.incompleteItems.map((item: any) => (
                      <div key={item.isbn} className="p-3 hover:bg-slate-50 flex items-center justify-between gap-3 text-xs">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center space-x-2">
                            <span className="font-mono font-bold text-slate-900">{item.isbn}</span>
                            {item.boxNumber && (
                              <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-bold text-[10px]">
                                Box: {item.boxNumber}
                              </span>
                            )}
                          </div>
                          {item.title && <p className="text-[11px] text-slate-500 truncate">{item.title}</p>}
                          <div className="flex flex-wrap gap-1 mt-1">
                            {item.missingShots?.map((s: number) => (
                              <span key={s} className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 font-mono text-[10px] font-bold border border-rose-200">
                                Missing Shot {s}: {SHOT_DEFINITIONS.find(d => d.shotNumber === s)?.label || `Shot ${s}`}
                              </span>
                            ))}
                          </div>
                        </div>
                        <button
                          onClick={() => {
                            setLotAuditModal(null);
                            if (onSelectIsbnForCapture) onSelectIsbnForCapture(item.isbn);
                          }}
                          className="px-2.5 py-1 rounded-lg bg-brand-50 hover:bg-brand-100 text-brand-700 font-bold text-xs shrink-0 transition-colors cursor-pointer"
                        >
                          Capture
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Supervisor Emergency Bypass Checkbox */}
              {!lotAuditModal.auditData?.is100Percent && (
                <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200 text-xs flex items-center space-x-2">
                  <input
                    type="checkbox"
                    id="bypassStrict"
                    checked={lotAuditModal.bypassStrict}
                    onChange={(e) => setLotAuditModal(prev => prev ? { ...prev, bypassStrict: e.target.checked } : null)}
                    className="w-4 h-4 rounded text-amber-600 focus:ring-amber-500 border-amber-300 cursor-pointer"
                  />
                  <label htmlFor="bypassStrict" className="text-amber-900 font-medium cursor-pointer text-[11px]">
                    Supervisor Emergency Override: Allow partial export anyway (Will include an INCOMPLETE audit warning report).
                  </label>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3">
              <button
                onClick={() => handleSyncLot(lotAuditModal.lotNumber)}
                disabled={syncingLots[lotAuditModal.lotNumber]}
                className="px-4 py-2 bg-white hover:bg-slate-100 text-slate-700 font-bold rounded-xl border border-slate-200 text-xs flex items-center space-x-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Network className={`w-3.5 h-3.5 ${syncingLots[lotAuditModal.lotNumber] ? 'animate-spin' : 'text-sky-600'}`} />
                <span>{syncingLots[lotAuditModal.lotNumber] ? 'Syncing from Peer PC...' : 'Sync Missing from PC 2'}</span>
              </button>

              <div className="flex items-center space-x-2">
                <button
                  onClick={() => setLotAuditModal(null)}
                  className="px-4 py-2 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold rounded-xl text-xs transition-colors cursor-pointer"
                >
                  Close
                </button>
                <button
                  onClick={() => handleExportLotZip(lotAuditModal.lotNumber, lotAuditModal.bypassStrict)}
                  disabled={!lotAuditModal.auditData?.is100Percent && !lotAuditModal.bypassStrict}
                  className={`px-4 py-2 rounded-xl text-xs font-bold text-white transition-all shadow-md flex items-center space-x-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    lotAuditModal.auditData?.is100Percent || lotAuditModal.bypassStrict
                      ? 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 shadow-emerald-500/25'
                      : 'bg-slate-400'
                  }`}
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download Lot ZIP</span>
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

    </div>
  );
};

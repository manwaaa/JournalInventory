import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import * as XLSX from 'xlsx';
import { 
  X, 
  UploadCloud, 
  FileSpreadsheet, 
  CheckCircle2, 
  AlertCircle, 
  Trash2, 
  Download, 
  Search, 
  Check, 
  RefreshCw,
  BookOpen,
  Maximize2,
  Minimize2
} from 'lucide-react';
import { ManifestData, ManifestItem } from '../types';
import { isJaguarLot } from '../utils/barcode';

interface ManifestImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onManifestUpdated: () => void;
}

export const ManifestImportModal: React.FC<ManifestImportModalProps> = ({
  isOpen,
  onClose,
  onManifestUpdated
}) => {
  const [selectedManifestId, setSelectedManifestId] = useState<string>('all');
  const [manifest, setManifest] = useState<ManifestData | null>(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterType, setFilterType] = useState<'all' | 'processable' | 'non_processable'>('all');
  const [pastedText, setPastedText] = useState('');
  const [showPasteArea, setShowPasteArea] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);

  const fetchManifest = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/manifest');
      const data = await res.json();
      setManifest(data);
    } catch (err) {
      console.error('Error fetching manifest:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      fetchManifest();
    }
  }, [isOpen]);

  // Robust SheetJS Workbook parser for multi-sheet Excel (.xlsx, .xls) and CSV
  const parseWorkbook = (wb: XLSX.WorkBook): ManifestItem[] => {
    const allItems: ManifestItem[] = [];

    for (const rawSheetName of wb.SheetNames) {
      const sheetName = String(rawSheetName).trim();
      const sheet = wb.Sheets[rawSheetName];
      if (!sheet) continue;

      const rawRows: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
      if (!rawRows || rawRows.length === 0) continue;

      let headerRow: string[] = [];
      let headerIdx = -1;

      for (let r = 0; r < Math.min(10, rawRows.length); r++) {
        const row = rawRows[r].map(c => String(c).trim());
        if (row.some(cell => /isbn|barcode/i.test(cell)) || row.some(cell => /lot/i.test(cell))) {
          headerRow = row;
          headerIdx = r;
          break;
        }
      }

      if (!headerRow.length) {
        headerRow = rawRows[0]?.map(c => String(c).trim()) || [];
        headerIdx = 0;
      }

      const cleanCell = (val: any): string => {
        if (val === undefined || val === null) return '';
        const s = String(val).trim();
        if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined') return '';
        return s;
      };

      const cleanIssueCell = (val: any): string => {
        const s = cleanCell(val);
        if (/^\d{5}$/.test(s)) {
          const n = Number(s);
          // Repair SheetJS/Excel default-year 2001 date serials (e.g. "11-12" -> 37207 -> 2001-11-12)
          if (n >= 36892 && n <= 37256) {
            const d = new Date((n - 25569) * 86400 * 1000);
            const m = d.getUTCMonth() + 1;
            const day = d.getUTCDate();
            if (m >= 1 && m <= 12 && day >= 1 && day <= 31 && day > m) {
              return `${m}-${day}`;
            }
          }
        }
        return s;
      };

      const getIdx = (patterns: string[], excludePatterns: string[] = []) => {
        const normPatterns = patterns.map(p => p.toLowerCase().replace(/[^a-z0-9]/g, ''));
        const normExcludes = excludePatterns.map(p => p.toLowerCase().replace(/[^a-z0-9]/g, ''));
        const isExcluded = (clean: string) => normExcludes.some(ex => clean.includes(ex));

        // 1. Exact normalized header match first (e.g. "Issues" before "Physical Issue Remarks")
        for (const pat of normPatterns) {
          const exact = headerRow.findIndex(h => {
            const clean = h.toLowerCase().replace(/[^a-z0-9]/g, '');
            return clean === pat && !isExcluded(clean);
          });
          if (exact !== -1) return exact;
        }
        // 2. Safe substring fallback
        return headerRow.findIndex(h => {
          const clean = h.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (isExcluded(clean)) return false;
          return normPatterns.some(p => clean.includes(p));
        });
      };

      const projectIdx = getIdx(['project', 'client']);
      const sNoIdx = getIdx(['sno', 'serial', 's.no']);
      const lotIdx = getIdx(['lotno', 'lot']);
      const boxIdx = getIdx(['rbbox', 'boxno', 'box']);
      const isbnIdx = getIdx(['isbn', 'barcode']);
      const titleIdx = getIdx(['journalname', 'journaltitle', 'title', 'journal']);
      const authorIdx = getIdx(['author']);
      const publisherIdx = getIdx(['publisher']);
      const issnIdx = getIdx(['printissn', 'issn']);
      const yearIdx = getIdx(['publicationyear', 'pubyear', 'year'], ['import', 'created', 'updated']);
      const volIdx = getIdx(['volume', 'volno', 'vol'], ['invoice', 'involve']);
      const issuesIdx = getIdx(['issues', 'issueno', 'issue', 'iss'], ['status', 'remark', 'reason', 'hold', 'note', 'physical', 'discrepancy', 'error', 'problem', 'comment', 'issn']);
      const partsIdx = getIdx(['parts', 'totalparts', 'noofparts', 'part']);
      const orderIdx = getIdx(['order', 'orderno', 'ordername']);
      const statusIdx = getIdx(['status', 'processable', 'eligible', 'allowed']);
      const reasonIdx = getIdx(['reason', 'remarks', 'noidateamremarks', 'notes']);

      // Infer lot from sheet name if sheet name contains lot info (e.g. "Lot 142", "Lot-142", "142")
      let inferredSheetLot = '';
      if (/lot\s*[-_]?\s*([0-9a-zA-Z]+)/i.test(sheetName)) {
        inferredSheetLot = sheetName;
      }

      for (let r = headerIdx + 1; r < rawRows.length; r++) {
        const row = rawRows[r];
        if (!row || row.length === 0) continue;

        const isbn = isbnIdx !== -1 ? cleanCell(row[isbnIdx]) : '';
        if (!isbn || isbn.toLowerCase() === 'isbn') continue;

        const rawLot = lotIdx !== -1 ? cleanCell(row[lotIdx]) : '';
        const lotNumber = rawLot || inferredSheetLot || (sheetName.toLowerCase().includes('lot') ? sheetName : '');
        const boxNumber = boxIdx !== -1 ? cleanCell(row[boxIdx]) : '';
        const title = titleIdx !== -1 ? cleanCell(row[titleIdx]) : '';
        const author = authorIdx !== -1 ? cleanCell(row[authorIdx]) : '';
        const publisher = publisherIdx !== -1 ? cleanCell(row[publisherIdx]) : '';
        const printIssn = issnIdx !== -1 ? cleanCell(row[issnIdx]) : '';
        const publicationYear = yearIdx !== -1 ? cleanCell(row[yearIdx]) : '';
        const volume = volIdx !== -1 ? cleanCell(row[volIdx]) : '';
        const issues = issuesIdx !== -1 ? cleanIssueCell(row[issuesIdx]) : '';
        const parts = partsIdx !== -1 ? cleanCell(row[partsIdx]) : '';
        const order = orderIdx !== -1 ? cleanCell(row[orderIdx]) : '';
        const sNo = sNoIdx !== -1 ? cleanCell(row[sNoIdx]) : '';
        const rawProject = projectIdx !== -1 ? cleanCell(row[projectIdx]) : '';
        const itemClient = lotNumber.toLowerCase().includes('j')
          ? 'Jaguar'
          : (isJaguarLot(lotNumber, rawProject) ? 'Jaguar' : 'Mustang');

        let isProcessable = true;
        let reason = '';

        if (statusIdx !== -1) {
          const rawStatus = cleanCell(row[statusIdx]).toLowerCase();
          if (
            rawStatus === 'false' ||
            rawStatus === 'no' ||
            rawStatus === '0' ||
            rawStatus === 'blocked' ||
            rawStatus.includes('not processable') ||
            rawStatus === 'reject' ||
            rawStatus === 'damaged' ||
            rawStatus === 'return'
          ) {
            isProcessable = false;
          }
        }

        if (reasonIdx !== -1) {
          reason = cleanCell(row[reasonIdx]);
        }

        allItems.push({
          sNo: sNo || String(allItems.length + 1),
          isbn,
          lotNumber,
          boxNumber,
          title,
          author,
          publisher,
          printIssn,
          publicationYear,
          volume,
          issues,
          parts,
          order,
          client: itemClient,
          isProcessable,
          reason,
          notes: reason,
          sheetName: sheetName !== 'Sheet1' && sheetName !== 'Sheet 1' ? sheetName : undefined,
          importedAt: new Date().toISOString()
        });
      }
    }

    return allItems;
  };

  // Helper to parse a CSV line properly handling quoted strings with commas
  const parseCsvLine = (line: string, delimiter: string = ','): string[] => {
    if (delimiter === '\t') {
      return line.split('\t').map(t => t.replace(/^["']|["']$/g, '').trim());
    }
    const result: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === delimiter && !inQuotes) {
        result.push(cur.trim());
        cur = '';
      } else {
        cur += char;
      }
    }
    result.push(cur.trim());
    return result;
  };

  // Fallback plain CSV/TSV text parser
  const parseCsvText = (text: string): ManifestItem[] => {
    try {
      const wb = XLSX.read(text, { type: 'string', raw: true });
      const items = parseWorkbook(wb);
      if (items.length > 0) return items;
    } catch (e) {}

    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return [];

    const delimiter = lines[0].includes('\t') ? '\t' : ',';
    const firstRowTokens = parseCsvLine(lines[0], delimiter).map(t => t.replace(/^["']|["']$/g, '').trim().toLowerCase());
    
    let hasHeader = false;
    let isbnIdx = 0;
    let lotIdx = -1;
    let boxIdx = -1;
    let projectIdx = -1;
    let titleIdx = -1;
    let authorIdx = -1;
    let publisherIdx = -1;
    let issnIdx = -1;
    let yearIdx = -1;
    let volIdx = -1;
    let issuesIdx = -1;
    let partsIdx = -1;
    let orderIdx = -1;
    let statusIdx = -1;
    let reasonIdx = -1;

    firstRowTokens.forEach((header, idx) => {
      const cleanH = header.replace(/[^a-z0-9]/g, '');
      if (cleanH.includes('isbn') || cleanH.includes('barcode') || cleanH.includes('code')) {
        isbnIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('lot')) {
        lotIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('box') || cleanH.includes('rbbox')) {
        boxIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('project') || cleanH.includes('client')) {
        projectIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('publisher')) {
        publisherIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('issn')) {
        issnIdx = idx;
        hasHeader = true;
      } else if ((cleanH === 'year' || cleanH.includes('publicationyear') || cleanH.includes('pubyear')) && !cleanH.includes('import')) {
        yearIdx = idx;
        hasHeader = true;
      } else if (cleanH === 'volume' || cleanH === 'vol' || cleanH === 'volno') {
        volIdx = idx;
        hasHeader = true;
      } else if ((cleanH === 'issues' || cleanH === 'issue' || cleanH === 'issueno' || cleanH === 'iss') && !cleanH.includes('status') && !cleanH.includes('remark') && !cleanH.includes('reason')) {
        issuesIdx = idx;
        hasHeader = true;
      } else if (cleanH === 'parts' || cleanH === 'part' || cleanH.includes('totalparts')) {
        partsIdx = idx;
        hasHeader = true;
      } else if (cleanH === 'order' || cleanH === 'orderno' || cleanH === 'ordername') {
        orderIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('title') || cleanH.includes('journal') || cleanH.includes('book')) {
        titleIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('author') || cleanH.includes('creator')) {
        authorIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('status') || cleanH.includes('processable') || cleanH.includes('eligible') || cleanH.includes('allowed')) {
        statusIdx = idx;
        hasHeader = true;
      } else if (cleanH.includes('reason') || cleanH.includes('notes') || cleanH.includes('comment') || cleanH.includes('remarks')) {
        reasonIdx = idx;
        hasHeader = true;
      }
    });

    const dataRows = hasHeader ? lines.slice(1) : lines;
    const items: ManifestItem[] = [];
    const cleanTok = (v: string | undefined) => {
      const s = (v || '').trim();
      return !s || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined' ? '' : s;
    };

    for (const line of dataRows) {
      const tokens = parseCsvLine(line, delimiter).map(t => t.replace(/^["']|["']$/g, '').trim());
      const isbn = (tokens[isbnIdx] || '').replace(/[^0-9A-Za-z_-]/g, '').trim();
      if (!isbn || isbn.toLowerCase() === 'isbn') continue;

      const lotNumber = lotIdx >= 0 ? cleanTok(tokens[lotIdx]) : '';
      const boxNumber = boxIdx >= 0 ? cleanTok(tokens[boxIdx]) : '';
      const rawProject = projectIdx >= 0 ? cleanTok(tokens[projectIdx]) : '';
      const title = titleIdx >= 0 ? cleanTok(tokens[titleIdx]) : '';
      const author = authorIdx >= 0 ? cleanTok(tokens[authorIdx]) : '';
      const publisher = publisherIdx >= 0 ? cleanTok(tokens[publisherIdx]) : '';
      const printIssn = issnIdx >= 0 ? cleanTok(tokens[issnIdx]) : '';
      const publicationYear = yearIdx >= 0 ? cleanTok(tokens[yearIdx]) : '';
      const volume = volIdx >= 0 ? cleanTok(tokens[volIdx]) : '';
      const issues = issuesIdx >= 0 ? cleanTok(tokens[issuesIdx]) : '';
      const parts = partsIdx >= 0 ? cleanTok(tokens[partsIdx]) : '';
      const order = orderIdx >= 0 ? cleanTok(tokens[orderIdx]) : '';
      const itemClient = lotNumber.toLowerCase().includes('j')
        ? 'Jaguar'
        : (isJaguarLot(lotNumber, rawProject) ? 'Jaguar' : 'Mustang');

      let isProcessable = true;
      let reason = '';

      if (statusIdx >= 0) {
        const rawStatus = (tokens[statusIdx] || '').toLowerCase().trim();
        if (
          rawStatus === 'false' ||
          rawStatus === 'no' ||
          rawStatus === '0' ||
          rawStatus === 'blocked' ||
          rawStatus.includes('not processable')
        ) {
          isProcessable = false;
        }
      }

      if (reasonIdx >= 0) {
        reason = cleanTok(tokens[reasonIdx]);
      }

      items.push({
        isbn,
        lotNumber,
        boxNumber,
        title,
        author,
        publisher,
        printIssn,
        publicationYear,
        volume,
        issues,
        parts,
        order,
        client: itemClient,
        isProcessable,
        reason,
        notes: reason,
        importedAt: new Date().toISOString()
      });
    }

    return items;
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploading(true);
    try {
      let items: ManifestItem[] = [];

      if (file.name.endsWith('.json')) {
        const text = await file.text();
        const parsed = JSON.parse(text);
        items = Array.isArray(parsed) ? parsed : (parsed.items || []);
      } else {
        // Binary Excel (.xlsx, .xls, .ods) or text CSV/TSV
        // For CSV/TSV, pass raw: true so SheetJS never converts issue ranges like "11-12" into Excel date serial 37207
        const lowerName = file.name.toLowerCase();
        const isDelimitedText = lowerName.endsWith('.csv') || lowerName.endsWith('.tsv') || lowerName.endsWith('.txt');
        if (isDelimitedText) {
          const text = await file.text();
          items = parseCsvText(text);
        } else {
          const buffer = await file.arrayBuffer();
          try {
            const wb = XLSX.read(buffer, { type: 'array' });
            items = parseWorkbook(wb);
          } catch (wbErr) {
            const text = await file.text();
            items = parseCsvText(text);
          }
        }
      }

      if (items.length === 0) {
        alert('No valid journal items found. Please check that an ISBN column is present.');
        return;
      }

      const res = await fetch('/api/manifest/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, filename: file.name })
      });

      const data = await res.json();
      if (res.ok) {
        setManifest(data.manifestData);
        // Switch to the newly imported manifest entry or all
        const latestManifest = data.manifestData?.manifests?.[data.manifestData.manifests.length - 1];
        if (latestManifest?.id) {
          setSelectedManifestId(latestManifest.id);
        } else {
          setSelectedManifestId('all');
        }
        onManifestUpdated();
        setShowPasteArea(false);
      } else {
        alert(data.error || 'Failed to save manifest');
      }
    } catch (err: any) {
      alert('Error parsing manifest file: ' + err.message);
    } finally {
      setUploading(false);
      if (e.target) e.target.value = '';
    }
  };

  const handlePasteSubmit = async () => {
    if (!pastedText.trim()) return;
    setUploading(true);
    try {
      const items = parseCsvText(pastedText);
      if (items.length === 0) {
        alert('Could not parse any ISBN rows from the pasted text.');
        return;
      }

      const res = await fetch('/api/manifest/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items, filename: 'pasted_manifest.csv' })
      });

      const data = await res.json();
      if (res.ok) {
        setManifest(data.manifestData);
        setSelectedManifestId('all');
        onManifestUpdated();
        setShowPasteArea(false);
        setPastedText('');
      } else {
        alert(data.error || 'Failed to save manifest');
      }
    } catch (err: any) {
      alert('Error importing pasted manifest: ' + err.message);
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteManifest = async (manifestId: string) => {
    const manifestToDelete = manifest?.manifests?.find(m => m.id === manifestId);
    const label = manifestToDelete ? `"${manifestToDelete.filename}"` : 'this manifest';
    if (!confirm(`Are you sure you want to remove manifest ${label}? Only books from this file will be removed.`)) return;

    try {
      const res = await fetch(`/api/manifest/${manifestId}`, { method: 'DELETE' });
      const data = await res.json();
      if (res.ok) {
        setManifest(data.manifestData);
        setSelectedManifestId('all');
        onManifestUpdated();
      } else {
        alert(data.error || 'Failed to delete manifest');
      }
    } catch (err: any) {
      console.error('Error deleting manifest:', err);
      alert('Error deleting manifest: ' + err.message);
    }
  };

  const handleClearAllManifests = async () => {
    if (!confirm('Are you sure you want to clear ALL imported manifests and books from the database?')) return;
    try {
      const res = await fetch('/api/manifest', { method: 'DELETE' });
      if (res.ok) {
        setManifest(null);
        setSelectedManifestId('all');
        onManifestUpdated();
      }
    } catch (err) {
      console.error('Error clearing manifests:', err);
    }
  };

  const downloadSampleTemplate = () => {
    const csvContent = 
      "S NO.,Lot No.,Box No.,ISBN,Qty,Order,Title,Author,Publisher,Print ISSN,Publication Year,Volume,Issues,Noida Team Remarks\n" +
      "1,Lot 140,147/287,1310264987,1,Journals,Acta Mechanica,,,0001-5970,2021,232,10,Mustang Journals\n" +
      "2,Lot 140,148/287,1073702788,1,Journals,Journal of Infrared Millimeter and Terahertz Waves,,,1866-6892,2021,42,3,Mustang Journals\n" +
      "3,Lot-141,228/275,2862322945,1,Journal,Computational Mechanics,,,0178-7675,2022,69,1,Mustang Journals";
    
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = "Journal_Manifest_Template.csv";
    link.click();
    URL.revokeObjectURL(url);
  };

  if (!isOpen) return null;

  const manifestsList = manifest?.manifests || [];
  const activeManifestEntry = manifestsList.find(m => m.id === selectedManifestId);

  // Filter items by selected manifest
  const currentManifestItems = (selectedManifestId === 'all' || !activeManifestEntry)
    ? (manifest?.items || [])
    : (manifest?.items || []).filter(i => i.manifestId === selectedManifestId);

  // Display stats based on selection
  const displayTotal = (selectedManifestId === 'all' || !activeManifestEntry)
    ? (manifest?.totalCount || 0)
    : (activeManifestEntry.itemCount ?? currentManifestItems.length);

  const displayProcessable = (selectedManifestId === 'all' || !activeManifestEntry)
    ? (manifest?.processableCount || 0)
    : (activeManifestEntry.processableCount ?? currentManifestItems.filter(i => i.isProcessable).length);

  const displayNonProcessable = (selectedManifestId === 'all' || !activeManifestEntry)
    ? (manifest?.nonProcessableCount || 0)
    : (activeManifestEntry.nonProcessableCount ?? currentManifestItems.filter(i => !i.isProcessable).length);

  const filteredItems = currentManifestItems.filter(item => {
    if (filterType === 'processable' && !item.isProcessable) return false;
    if (filterType === 'non_processable' && item.isProcessable) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        item.isbn.toLowerCase().includes(q) ||
        (item.title && item.title.toLowerCase().includes(q)) ||
        (item.lotNumber && item.lotNumber.toLowerCase().includes(q)) ||
        (item.boxNumber && item.boxNumber.toLowerCase().includes(q)) ||
        (item.author && item.author.toLowerCase().includes(q)) ||
        (item.printIssn && item.printIssn.toLowerCase().includes(q)) ||
        (item.manifestFilename && item.manifestFilename.toLowerCase().includes(q)) ||
        (item.sheetName && item.sheetName.toLowerCase().includes(q))
      );
    }
    return true;
  });

  return createPortal(
    <div className="fixed inset-0 z-[99999] flex items-center justify-center p-3 sm:p-5 bg-slate-900/60 backdrop-blur-sm animate-fade-in">
      <div className={`w-full transition-all duration-200 rounded-2xl modal-card overflow-hidden flex flex-col shadow-2xl ${
        isMaximized 
          ? 'max-w-[98vw] h-[96vh]' 
          : 'max-w-6xl xl:max-w-7xl 2xl:max-w-[1500px] max-h-[92vh]'
      }`}>
        
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-blue-100 flex items-center justify-between bg-gradient-to-r from-blue-50/70 to-indigo-50/50">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 rounded-xl btn-primary-gradient text-white shadow-md shadow-brand-500/20">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900 tracking-tight">
                Import Processing Manifest (Excel &bull; CSV)
              </h3>
              <p className="text-xs text-slate-500">
                Upload Excel (.xlsx, .xls) or CSV manifests with multi-lot history & auto Lot/Box detection
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-1.5">
            <button
              onClick={() => setIsMaximized(!isMaximized)}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-white transition-colors cursor-pointer"
              title={isMaximized ? "Restore default width" : "Maximize to full screen"}
            >
              {isMaximized ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
            <button
              onClick={onClose}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-white transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Stats Strip */}
        <div className="p-4 border-b border-slate-200 bg-white grid grid-cols-1 sm:grid-cols-3 gap-3">
          
          <div className="p-3 rounded-xl bg-blue-50/60 border border-blue-100 flex items-center justify-between">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                {selectedManifestId === 'all' ? 'Total Across All Manifests' : 'Total in Selected Manifest'}
              </span>
              <span className="text-xl font-extrabold text-brand-700 font-mono">{displayTotal}</span>
            </div>
            <FileSpreadsheet className="w-6 h-6 text-brand-400" />
          </div>

          <div className="p-3 rounded-xl bg-emerald-50/60 border border-emerald-100 flex items-center justify-between">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 block">Processable (Allowed)</span>
              <span className="text-xl font-extrabold text-emerald-700 font-mono">{displayProcessable}</span>
            </div>
            <CheckCircle2 className="w-6 h-6 text-emerald-500" />
          </div>

          <div className="p-3 rounded-xl bg-rose-50/60 border border-rose-100 flex items-center justify-between">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-rose-700 block">Not Processable (Blocked)</span>
              <span className="text-xl font-extrabold text-rose-700 font-mono">{displayNonProcessable}</span>
            </div>
            <AlertCircle className="w-6 h-6 text-rose-500" />
          </div>

        </div>

        {/* Upload Action & Dropdown Strip */}
        <div className="p-4 border-b border-blue-100 bg-slate-50/60 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl text-xs font-bold text-white btn-primary-gradient cursor-pointer shadow-md shadow-brand-500/20 active:scale-95 transition-all">
              <UploadCloud className="w-4 h-4" />
              <span>{uploading ? 'Importing Excel/CSV...' : 'Upload Manifest (Excel / CSV)'}</span>
              <input
                type="file"
                accept=".xlsx,.xls,.csv,.tsv,.json,.txt,.ods"
                onChange={handleFileUpload}
                disabled={uploading}
                className="hidden"
              />
            </label>

            <button
              onClick={() => setShowPasteArea(!showPasteArea)}
              className="px-3 py-2 rounded-xl text-xs font-bold text-slate-700 btn-secondary-gradient cursor-pointer"
            >
              {showPasteArea ? 'Hide Text Area' : 'Paste CSV Text'}
            </button>

            <button
              onClick={downloadSampleTemplate}
              className="inline-flex items-center space-x-1 px-3 py-2 rounded-xl text-xs font-semibold text-slate-600 btn-secondary-gradient cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-slate-500" />
              <span>Sample Template</span>
            </button>

            {/* Manifest Dropdown Selector beside Save/Sample Template */}
            {manifestsList.length > 0 && (
              <div className="flex items-center space-x-1.5 bg-white border border-slate-200 rounded-xl px-2.5 py-1 shadow-xs">
                <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider whitespace-nowrap">
                  Manifest:
                </span>
                <select
                  value={selectedManifestId}
                  onChange={(e) => setSelectedManifestId(e.target.value)}
                  className="px-2 py-1 text-xs font-bold text-brand-800 bg-transparent outline-none cursor-pointer max-w-[240px] sm:max-w-[320px] truncate"
                >
                  <option value="all">
                    📑 All Manifests ({manifest?.totalCount || 0} books{manifestsList.length > 1 ? ` • ${manifestsList.length} files` : ''})
                  </option>
                  {manifestsList.map((m) => {
                    const lots = m.lotNumbers && m.lotNumbers.length > 0 ? ` [${m.lotNumbers.join(', ')}]` : '';
                    return (
                      <option key={m.id} value={m.id}>
                        📄 {m.filename}{lots} — {m.itemCount} books
                      </option>
                    );
                  })}
                </select>
              </div>
            )}
          </div>

          {/* Delete actions */}
          <div className="flex items-center space-x-2">
            {selectedManifestId !== 'all' && (
              <button
                onClick={() => handleDeleteManifest(selectedManifestId)}
                className="inline-flex items-center space-x-1 px-3 py-2 rounded-xl text-xs font-bold text-amber-800 bg-gradient-to-b from-amber-50 to-amber-100/60 hover:from-amber-100 hover:to-amber-50 border border-amber-300 transition-colors shadow-xs cursor-pointer"
                title="Remove only the selected manifest file from history"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Remove Selected</span>
              </button>
            )}

            {manifest && manifest.totalCount > 0 && (
              <button
                onClick={handleClearAllManifests}
                className="inline-flex items-center space-x-1 px-3 py-2 rounded-xl text-xs font-bold text-rose-700 bg-gradient-to-b from-rose-50 to-red-50/60 hover:from-rose-100 hover:to-rose-50 border border-rose-200/80 transition-colors shadow-xs cursor-pointer"
                title="Clear all manifests database"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Clear All</span>
              </button>
            )}
          </div>
        </div>

        {/* Paste Area (Collapsible) */}
        {showPasteArea && (
          <div className="p-4 bg-blue-50/30 border-b border-blue-100 space-y-2">
            <textarea
              rows={4}
              value={pastedText}
              onChange={(e) => setPastedText(e.target.value)}
              placeholder="Paste comma or tab-separated manifest data here (e.g. S NO, Lot No, Box No, ISBN, Title, Issues...)..."
              className="w-full p-3 font-mono text-xs bg-white border border-blue-200 rounded-xl outline-none focus:ring-2 focus:ring-brand-500 shadow-inner"
            />
            <div className="flex justify-end space-x-2">
              <button
                onClick={() => setShowPasteArea(false)}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-200/70 cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handlePasteSubmit}
                disabled={!pastedText.trim() || uploading}
                className="px-4 py-1.5 rounded-xl text-xs font-bold text-white bg-brand-700 hover:bg-brand-600 shadow-sm disabled:opacity-50 cursor-pointer"
              >
                Import Pasted Text
              </button>
            </div>
          </div>
        )}

        {/* Search & Filter Strip */}
        <div className="p-3 border-b border-slate-200 bg-white flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search manifest by ISBN, title, lot, box, sheet, or file..."
              className="w-full pl-9 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl outline-none focus:ring-2 focus:ring-brand-500"
            />
          </div>

          <div className="flex items-center space-x-1.5 shrink-0 text-xs">
            <button
              onClick={() => setFilterType('all')}
              className={`px-3 py-1 rounded-lg font-bold transition-all cursor-pointer ${
                filterType === 'all' ? 'bg-brand-700 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              All ({currentManifestItems.length})
            </button>
            <button
              onClick={() => setFilterType('processable')}
              className={`px-3 py-1 rounded-lg font-bold transition-all cursor-pointer ${
                filterType === 'processable' ? 'bg-emerald-600 text-white' : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
              }`}
            >
              Processable ({displayProcessable})
            </button>
            <button
              onClick={() => setFilterType('non_processable')}
              className={`px-3 py-1 rounded-lg font-bold transition-all cursor-pointer ${
                filterType === 'non_processable' ? 'bg-rose-600 text-white' : 'bg-rose-50 text-rose-700 hover:bg-rose-100'
              }`}
            >
              Blocked ({displayNonProcessable})
            </button>
          </div>
        </div>

        {/* Manifest Table */}
        <div className="flex-1 overflow-y-auto p-4">
          {loading ? (
            <div className="py-12 text-center text-slate-400">
              <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-brand-600" />
              <p className="text-xs">Loading manifest data...</p>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="py-12 text-center text-slate-400">
              <FileSpreadsheet className="w-10 h-10 opacity-30 mx-auto mb-2 text-slate-400" />
              <p className="text-sm font-semibold text-slate-600">No manifest items loaded.</p>
              <p className="text-xs text-slate-400 mt-1">Upload an Excel (.xlsx) or CSV manifest to begin verifying journals.</p>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 overflow-x-auto shadow-inner bg-white">
              <table className="w-full min-w-[980px] text-left text-xs border-collapse table-fixed">
                <colgroup>
                  <col style={{ width: '4%' }} />   {/* # */}
                  <col style={{ width: '13%' }} />  {/* ISBN / Barcode */}
                  <col style={{ width: '9%' }} />   {/* Lot No. */}
                  <col style={{ width: '8%' }} />   {/* Box No. */}
                  <col style={{ width: '25%' }} />  {/* Journal Title */}
                  <col style={{ width: '13%' }} />  {/* Vol • Issue • Year */}
                  <col style={{ width: '8%' }} />   {/* Print ISSN */}
                  <col style={{ width: '11%' }} />  {/* Publisher / File */}
                  <col style={{ width: '9%' }} />   {/* Status */}
                </colgroup>
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-bold uppercase tracking-wider text-[10px]">
                    <th className="py-2.5 px-3 text-center">#</th>
                    <th className="py-2.5 px-3">ISBN / Barcode</th>
                    <th className="py-2.5 px-3 text-center">Lot No.</th>
                    <th className="py-2.5 px-3 text-center">Box No.</th>
                    <th className="py-2.5 px-3">Journal Title</th>
                    <th className="py-2.5 px-3">Vol &bull; Issue &bull; Year</th>
                    <th className="py-2.5 px-3">Print ISSN</th>
                    <th className="py-2.5 px-3">Source / Remarks</th>
                    <th className="py-2.5 px-3 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-sans">
                  {filteredItems.slice(0, 300).map((item, idx) => (
                    <tr key={idx} className="hover:bg-blue-50/50 transition-colors h-11">
                      <td className="py-2 px-3 text-slate-400 text-[11px] font-mono text-center">
                        {item.sNo || idx + 1}
                      </td>
                      <td className="py-2 px-3 font-mono font-bold text-slate-900 select-all whitespace-nowrap">
                        {item.isbn}
                      </td>
                      <td className="py-2 px-3 text-center">
                        <div className="flex items-center justify-center gap-1.5 flex-wrap">
                          <span className={`inline-block px-2 py-0.5 rounded font-mono text-[11px] whitespace-nowrap font-bold ${
                            isJaguarLot(item.lotNumber, undefined, item.client)
                              ? 'bg-green-50 text-green-900 border border-green-300'
                              : 'bg-blue-50 text-blue-800 border border-blue-200/80 keep-mustang-blue'
                          }`}>
                            {item.lotNumber || '—'}
                          </span>
                          {isJaguarLot(item.lotNumber, undefined, item.client) ? (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-extrabold bg-green-100 text-green-900 border border-green-300 uppercase tracking-wider">
                              🐆 Jaguar
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-extrabold bg-blue-100 text-blue-800 border border-blue-300 uppercase tracking-wider keep-mustang-blue">
                              🐎 Mustang
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2 px-3 font-mono text-indigo-700 font-bold text-center whitespace-nowrap">
                        {item.boxNumber || '—'}
                      </td>
                      <td className="py-2 px-3 text-slate-900 font-bold">
                        <div className="truncate" title={item.title}>
                          {item.title || '—'}
                        </div>
                      </td>
                      <td className="py-2 px-3 text-slate-600">
                        <div className="flex items-center gap-1 text-[10px] whitespace-nowrap">
                          {item.volume && <span className="px-1.5 py-0.5 rounded bg-slate-100 font-semibold text-slate-700 whitespace-nowrap">V.{item.volume}</span>}
                          {item.issues && <span className="px-1.5 py-0.5 rounded bg-slate-100 font-semibold text-slate-700 whitespace-nowrap">Iss.{item.issues}</span>}
                          {item.publicationYear && <span className="px-1.5 py-0.5 rounded bg-slate-100 font-semibold text-slate-600 whitespace-nowrap">{item.publicationYear}</span>}
                          {!item.volume && !item.issues && !item.publicationYear && <span className="text-slate-400">—</span>}
                        </div>
                      </td>
                      <td className="py-2 px-3 font-mono text-[11px] text-emerald-700 font-semibold whitespace-nowrap">
                        {item.printIssn || '—'}
                      </td>
                      <td className="py-2 px-3 text-slate-500 text-[11px]">
                        <div className="truncate" title={item.manifestFilename ? `${item.manifestFilename}${item.sheetName ? ` (${item.sheetName})` : ''} • ${item.publisher || item.notes || ''}` : (item.publisher || item.notes || '—')}>
                          {item.sheetName ? (
                            <span className="text-brand-600 font-semibold">{item.sheetName}</span>
                          ) : (
                            item.publisher || item.notes || item.manifestFilename || '—'
                          )}
                        </div>
                      </td>
                      <td className="py-2 px-3 text-center shrink-0">
                        {item.isProcessable ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-300 whitespace-nowrap">
                            <Check className="w-3 h-3" />
                            Processable
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-300 whitespace-nowrap">
                            <X className="w-3 h-3" />
                            Blocked
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {filteredItems.length > 300 && (
                <div className="p-2.5 text-center text-xs text-slate-500 bg-slate-50 border-t border-slate-200 font-semibold">
                  Showing first 300 of {filteredItems.length} journals. Use search to filter specific records.
                </div>
              )}
            </div>
          )}
        </div>

      </div>
    </div>,
    document.body
  );
};

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X, Check } from 'lucide-react';

export type HoldReasonId =
  | 'wrong_issn'
  | 'wrong_year'
  | 'wrong_volume'
  | 'wrong_issue'
  | 'wrong_publisher'
  | 'no_part_in_manifest'
  | 'part_not_complete';

export interface VerifyJournalModalData {
  isbn: string;
  lotNumber: string;
  boxNumber: string;
  title: string;
  publisher: string;
  order: string;
  printIssn: string;
  publicationYear: string;
  volume: string;
  issue: string;
  partsInPackingList: number;
  client: string;
}

export interface VerifyJournalHoldResult {
  holdReasons: HoldReasonId[];
  correctedValues: Record<string, string>;
  additionalRemarks: string;
}

interface VerifyJournalDetailsModalProps {
  isOpen: boolean;
  data: VerifyJournalModalData | null;
  isSubmitting?: boolean;
  onConfirmMatch: () => void;
  onSaveHold: (result: VerifyJournalHoldResult) => void;
  onClose: () => void;
}

interface HoldOptionDef {
  id: HoldReasonId;
  shortLabel: string;
  buttonLabel: string;
  icon: string;
  correctedPrompt: string;
  placeholder: string;
  fullWidth?: boolean;
  getManifestValue: (d: VerifyJournalModalData) => string;
}

const HOLD_OPTIONS: HoldOptionDef[] = [
  {
    id: 'wrong_issn',
    shortLabel: 'Wrong Print ISSN',
    buttonLabel: 'Hold – Wrong Print ISSN',
    icon: '🏷️',
    correctedPrompt: 'Corrected Physical Print ISSN (Physical Book)',
    placeholder: "Enter physical copy's Print ISSN, e.g. 0032-079X",
    getManifestValue: (d) => d.printIssn || '—'
  },
  {
    id: 'wrong_year',
    shortLabel: 'Wrong Year',
    buttonLabel: 'Hold – Wrong Year',
    icon: '📅',
    correctedPrompt: 'Corrected Publication Year (Physical Book)',
    placeholder: "Enter physical copy's Publication Year, e.g. 2018",
    getManifestValue: (d) => d.publicationYear || '—'
  },
  {
    id: 'wrong_volume',
    shortLabel: 'Wrong Volume',
    buttonLabel: 'Hold – Wrong Volume',
    icon: '📚',
    correctedPrompt: 'Corrected Volume (Physical Book)',
    placeholder: "Enter physical copy's Volume, e.g. 56",
    getManifestValue: (d) => d.volume || '—'
  },
  {
    id: 'wrong_issue',
    shortLabel: 'Wrong Issue',
    buttonLabel: 'Hold – Wrong Issue',
    icon: '📑',
    correctedPrompt: 'Corrected Issue (Physical Book)',
    placeholder: "Enter physical copy's Issue, e.g. 1-2",
    getManifestValue: (d) => d.issue || '—'
  },
  {
    id: 'wrong_publisher',
    shortLabel: 'Wrong Publisher',
    buttonLabel: 'Hold – Wrong Publisher',
    icon: '🏢',
    correctedPrompt: 'Corrected Publisher (Physical Book)',
    placeholder: "Enter physical copy's Publisher name",
    getManifestValue: (d) => d.publisher || '—'
  },
  {
    id: 'no_part_in_manifest',
    shortLabel: 'No part in manifest',
    buttonLabel: 'Hold – No part in manifest',
    icon: '⚠️',
    correctedPrompt: 'Physical Part Number Found on Book',
    placeholder: 'Enter part number on physical copy, e.g. Part 1 of 2',
    getManifestValue: (d) => `${d.partsInPackingList} Part(s)`
  },
  {
    id: 'part_not_complete',
    shortLabel: 'Part not complete',
    buttonLabel: 'Hold – Part not complete',
    icon: '🧩',
    correctedPrompt: 'Incomplete Part Details (Physical Book)',
    placeholder: 'Specify missing or incomplete part(s), e.g. Missing Part 2',
    fullWidth: true,
    getManifestValue: (d) => `${d.partsInPackingList} Part(s)`
  }
];

export const VerifyJournalDetailsModal: React.FC<VerifyJournalDetailsModalProps> = ({
  isOpen,
  data,
  isSubmitting = false,
  onConfirmMatch,
  onSaveHold,
  onClose
}) => {
  const [selectedHolds, setSelectedHolds] = useState<HoldReasonId[]>([]);
  const [correctedValues, setCorrectedValues] = useState<Record<string, string>>({});
  const [additionalRemarks, setAdditionalRemarks] = useState<string>('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  const correctionPanelRef = useRef<HTMLDivElement | null>(null);

  // Reset modal state whenever opened for a new book
  useEffect(() => {
    if (isOpen && data) {
      setSelectedHolds([]);
      setCorrectedValues({});
      setAdditionalRemarks('');
      setValidationError(null);
    }
  }, [isOpen, data?.isbn]);

  // Smoothly scroll correction panel into view & focus first input when a Hold option is selected
  useEffect(() => {
    if (selectedHolds.length > 0) {
      setTimeout(() => {
        correctionPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        firstInputRef.current?.focus();
      }, 60);
    }
  }, [selectedHolds.length]);

  // Keyboard shortcuts: Enter = Confirm Match (when no Hold selected), Escape = Close
  useEffect(() => {
    if (!isOpen || !data) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Enter' && selectedHolds.length === 0 && !isSubmitting) {
        const tag = (document.activeElement?.tagName || '').toLowerCase();
        if (tag !== 'input' && tag !== 'textarea') {
          e.preventDefault();
          e.stopPropagation();
          onConfirmMatch();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, data, selectedHolds.length, isSubmitting, onConfirmMatch, onClose]);

  if (!isOpen || !data) return null;

  const toggleHold = (id: HoldReasonId) => {
    setValidationError(null);
    setSelectedHolds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleClearHolds = () => {
    setSelectedHolds([]);
    setCorrectedValues({});
    setAdditionalRemarks('');
    setValidationError(null);
  };

  const handleSubmitHold = () => {
    if (selectedHolds.length === 0) return;

    // Validate every selected hold has its corrected physical value filled in
    for (const holdId of selectedHolds) {
      const val = (correctedValues[holdId] || '').trim();
      if (!val) {
        const opt = HOLD_OPTIONS.find((o) => o.id === holdId);
        setValidationError(`Please enter ${opt?.correctedPrompt || 'the corrected physical detail'} before saving.`);
        return;
      }
    }

    setValidationError(null);
    onSaveHold({
      holdReasons: selectedHolds,
      correctedValues,
      additionalRemarks: additionalRemarks.trim()
    });
  };

  const selectedOptionObjects = HOLD_OPTIONS.filter((o) => selectedHolds.includes(o.id));
  const boxDisplay = data.boxNumber
    ? (String(data.boxNumber).toLowerCase().startsWith('box') ? data.boxNumber : `Box ${data.boxNumber}`)
    : 'Unassigned';

  return createPortal(
    <div
      className="fixed inset-0 z-[9995] bg-slate-900/65 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-4xl w-full max-h-[95vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header */}
        <div className="px-6 py-3.5 flex items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 shrink-0">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200/80 dark:border-emerald-800 flex items-center justify-center text-lg shadow-xs shrink-0">
              📋
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900 dark:text-white leading-tight tracking-tight">
                Verify Journal Physical Details
              </h2>
              <p className="text-xs font-bold text-emerald-600 dark:text-emerald-400">
                Check Print ISSN, Year, Vol, Issue &amp; Parts against physical copy
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            title="Close (Esc)"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body (fits without scrolling until a Discrepancy Hold option is clicked) */}
        <div className={`flex-1 px-6 py-3.5 space-y-3 ${selectedOptionObjects.length > 0 ? 'overflow-y-auto' : 'overflow-y-auto sm:overflow-y-visible'}`}>

          {/* Journal Title & Publisher Summary Card */}
          <div className="rounded-2xl bg-slate-50/80 dark:bg-slate-800/60 border border-slate-200/90 dark:border-slate-700 px-4 py-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center flex-wrap gap-2">
                <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  JOURNAL NAME (TITLE)
                </span>
                <span className="inline-block px-2.5 py-0.5 rounded-lg bg-amber-200/90 dark:bg-amber-400/25 border border-amber-300/90 dark:border-amber-500/40 text-slate-900 dark:text-amber-100 text-sm sm:text-base font-extrabold leading-snug">
                  {data.title || 'Unknown Title'}
                </span>
              </div>
              <span className="px-3 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/70 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-mono text-xs font-extrabold shrink-0">
                {data.isbn}{data.printIssn ? ` / ${data.printIssn}` : ''}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center flex-wrap gap-1.5">
                <span className="text-slate-500 dark:text-slate-400 font-semibold">Publisher:</span>
                <span className="px-2.5 py-0.5 rounded-lg bg-amber-200/90 dark:bg-amber-400/25 border border-amber-300/90 dark:border-amber-500/40 text-slate-900 dark:text-amber-100 font-extrabold">
                  {data.publisher || '—'}
                </span>
              </div>
              <div className="text-slate-500 dark:text-slate-400 font-semibold">
                Order: <span className="text-slate-800 dark:text-slate-200 font-bold">{data.order || '—'}</span>
              </div>
            </div>
          </div>

          {/* Physical Verification Breakdown (Single Compact 5-Column Row on Desktop) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-extrabold uppercase tracking-wide text-amber-800 dark:text-amber-400 flex items-center space-x-1.5">
                <span>⚠️</span>
                <span>PHYSICAL VERIFICATION BREAKDOWN (IMPORTANT DETAILS)</span>
              </span>
              <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                Match physical hardcopy
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {/* PRINT ISSN */}
              <div className="rounded-xl bg-amber-50/40 dark:bg-amber-950/15 border border-amber-200/90 dark:border-amber-800/60 px-3 py-2 space-y-1">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-amber-900/75 dark:text-amber-300/80">
                  PRINT ISSN
                </div>
                <div>
                  <span className="inline-block px-2 py-0.5 rounded-lg bg-amber-200/90 dark:bg-amber-400/25 border border-amber-300 dark:border-amber-500/40 font-mono text-xs sm:text-sm font-extrabold text-slate-900 dark:text-amber-100">
                    {data.printIssn || '—'}
                  </span>
                </div>
              </div>

              {/* PUBLICATION YEAR */}
              <div className="rounded-xl bg-amber-50/40 dark:bg-amber-950/15 border border-amber-200/90 dark:border-amber-800/60 px-3 py-2 space-y-1">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-amber-900/75 dark:text-amber-300/80">
                  PUBLICATION YEAR
                </div>
                <div>
                  <span className="inline-block px-2 py-0.5 rounded-lg bg-amber-200/90 dark:bg-amber-400/25 border border-amber-300 dark:border-amber-500/40 font-mono text-xs sm:text-sm font-extrabold text-slate-900 dark:text-amber-100">
                    {data.publicationYear || '—'}
                  </span>
                </div>
              </div>

              {/* VOLUME */}
              <div className="rounded-xl bg-amber-50/40 dark:bg-amber-950/15 border border-amber-200/90 dark:border-amber-800/60 px-3 py-2 space-y-1">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-amber-900/75 dark:text-amber-300/80">
                  VOLUME
                </div>
                <div>
                  <span className="inline-block px-2 py-0.5 rounded-lg bg-amber-200/90 dark:bg-amber-400/25 border border-amber-300 dark:border-amber-500/40 font-mono text-xs sm:text-sm font-extrabold text-slate-900 dark:text-amber-100">
                    {data.volume || '—'}
                  </span>
                </div>
              </div>

              {/* ISSUE */}
              <div className="rounded-xl bg-amber-50/40 dark:bg-amber-950/15 border border-amber-200/90 dark:border-amber-800/60 px-3 py-2 space-y-1">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-amber-900/75 dark:text-amber-300/80">
                  ISSUE
                </div>
                <div>
                  <span className="inline-block px-2 py-0.5 rounded-lg bg-amber-200/90 dark:bg-amber-400/25 border border-amber-300 dark:border-amber-500/40 font-mono text-xs sm:text-sm font-extrabold text-slate-900 dark:text-amber-100">
                    {data.issue || '—'}
                  </span>
                </div>
              </div>

              {/* PARTS IN PACKING LIST */}
              <div className="col-span-2 sm:col-span-1 rounded-xl bg-amber-50/40 dark:bg-amber-950/15 border border-amber-200/90 dark:border-amber-800/60 px-3 py-2 space-y-1">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-amber-900/75 dark:text-amber-300/80">
                  PARTS (PACKING)
                </div>
                <div>
                  <span className="inline-block px-2 py-0.5 rounded-lg bg-amber-200/90 dark:bg-amber-400/25 border border-amber-300 dark:border-amber-500/40 font-mono text-xs sm:text-sm font-extrabold text-slate-900 dark:text-amber-100">
                    {data.partsInPackingList} Part(s)
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Primary Confirm Button + Target Destination Carton Side-by-Side on Wide Screens */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-stretch">
            <button
              type="button"
              disabled={isSubmitting || selectedHolds.length > 0}
              onClick={onConfirmMatch}
              className={`sm:col-span-8 py-3 px-5 rounded-2xl font-extrabold text-sm tracking-wide flex items-center justify-center space-x-2.5 shadow-md transition-all ${
                selectedHolds.length > 0
                  ? 'bg-emerald-600/40 text-white/80 cursor-not-allowed shadow-none'
                  : 'bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white shadow-emerald-600/25 cursor-pointer'
              }`}
            >
              <span className="text-base">☑️</span>
              <span>{isSubmitting ? 'SAVING VERIFICATION...' : 'ALL DETAILS MATCH — OK FOR SCANNING'}</span>
              <span className="px-2 py-0.5 rounded-md bg-white/20 text-[10px] font-extrabold tracking-wider">
                ↵ ENTER
              </span>
            </button>

            {/* Target Destination Carton Card */}
            <div className="sm:col-span-4 rounded-2xl bg-blue-50/80 dark:bg-blue-950/35 border border-blue-200 dark:border-blue-800/80 px-4 py-2 flex flex-col justify-center">
              <div className="text-[10px] font-extrabold uppercase tracking-wider text-blue-600 dark:text-blue-400">
                TARGET DESTINATION CARTON
              </div>
              <div className="text-lg font-extrabold text-blue-950 dark:text-blue-100 leading-tight">
                {boxDisplay}
              </div>
            </div>
          </div>

          {/* Discrepancy / Hold Options */}
          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-extrabold uppercase tracking-wide text-rose-700 dark:text-rose-400 flex items-center space-x-1.5">
                <span>⚠️</span>
                <span>DISCREPANCY FOUND? SELECT HOLD OPTION:</span>
              </span>
              <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                (Select multiple if applicable)
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
              {HOLD_OPTIONS.map((opt) => {
                const isSelected = selectedHolds.includes(opt.id);
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => toggleHold(opt.id)}
                    className={`flex items-center space-x-2 px-3 py-2 rounded-xl text-xs font-extrabold text-left transition-all cursor-pointer ${
                      opt.fullWidth ? 'lg:col-span-2' : ''
                    } ${
                      isSelected
                        ? 'bg-rose-50 dark:bg-rose-950/60 border-2 border-rose-500 text-rose-700 dark:text-rose-200 shadow-xs'
                        : opt.fullWidth
                        ? 'bg-rose-50/40 dark:bg-rose-950/20 border border-rose-200/80 dark:border-rose-800/60 text-rose-800 dark:text-rose-300 hover:border-rose-400'
                        : 'bg-white dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:border-rose-300 dark:hover:border-rose-700 hover:bg-rose-50/30'
                    }`}
                  >
                    {isSelected && (
                      <span className="w-4 h-4 rounded bg-rose-600 text-white flex items-center justify-center shrink-0">
                        <Check className="w-3 h-3 stroke-[3]" />
                      </span>
                    )}
                    <span className="text-sm shrink-0">{opt.icon}</span>
                    <span className="truncate">{opt.buttonLabel}</span>
                  </button>
                );
              })}
            </div>

            {/* Dynamic Selected Hold Correction Panel (expands & scrolls into view only once discrepancy is clicked) */}
            {selectedOptionObjects.length > 0 && (
              <div
                ref={correctionPanelRef}
                className="rounded-2xl bg-rose-50/75 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 p-4 space-y-3 animate-in fade-in slide-in-from-top-1 duration-150"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-extrabold text-rose-700 dark:text-rose-300">
                    Selected Hold ({selectedOptionObjects.length}):{' '}
                    {selectedOptionObjects.map((o) => o.shortLabel).join(', ')}
                  </div>
                  <button
                    type="button"
                    onClick={handleClearHolds}
                    className="flex items-center space-x-1 text-xs font-bold text-slate-500 hover:text-rose-700 dark:text-slate-400 dark:hover:text-rose-300 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Clear</span>
                  </button>
                </div>

                {/* One Corrected Physical Input Card per Selected Hold */}
                <div className={`grid gap-2.5 ${selectedOptionObjects.length > 1 ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}>
                  {selectedOptionObjects.map((opt, idx) => (
                    <div
                      key={opt.id}
                      className="rounded-xl bg-white dark:bg-slate-900 border border-rose-200/90 dark:border-rose-800/70 p-3 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <label className="font-extrabold text-rose-800 dark:text-rose-300 flex items-center space-x-1.5">
                          <span>{opt.icon}</span>
                          <span>{opt.correctedPrompt} *</span>
                        </label>
                        <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                          Manifest:{' '}
                          <span className="font-mono font-extrabold text-rose-700 dark:text-rose-400">
                            {opt.getManifestValue(data)}
                          </span>
                        </span>
                      </div>
                      <input
                        ref={idx === 0 ? firstInputRef : undefined}
                        type="text"
                        value={correctedValues[opt.id] || ''}
                        onChange={(e) => {
                          setValidationError(null);
                          setCorrectedValues((prev) => ({ ...prev, [opt.id]: e.target.value }));
                        }}
                        placeholder={opt.placeholder}
                        className="w-full px-3.5 py-2 rounded-xl bg-white dark:bg-slate-800 border-2 border-slate-800 dark:border-slate-500 focus:border-rose-600 dark:focus:border-rose-400 text-sm font-semibold text-slate-900 dark:text-white outline-none transition-colors"
                      />
                    </div>
                  ))}
                </div>

                {/* Additional Remarks / Notes */}
                <div className="space-y-1">
                  <label className="block text-xs font-extrabold text-rose-800 dark:text-rose-300">
                    Additional Remarks / Notes
                  </label>
                  <input
                    type="text"
                    value={additionalRemarks}
                    onChange={(e) => setAdditionalRemarks(e.target.value)}
                    placeholder="Extra defect remarks (optional)..."
                    className="w-full px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-rose-500"
                  />
                </div>

                {validationError && (
                  <div className="px-3 py-2 rounded-xl bg-rose-100 dark:bg-rose-950/80 border border-rose-300 dark:border-rose-700 text-rose-800 dark:text-rose-200 text-xs font-bold">
                    ⚠️ {validationError}
                  </div>
                )}

                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleSubmitHold}
                  className="w-full py-3 px-5 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-[0.99] text-white font-extrabold text-sm shadow-md shadow-rose-600/25 flex items-center justify-center space-x-2 transition-all cursor-pointer disabled:opacity-50"
                >
                  <span>⚠️</span>
                  <span>
                    {isSubmitting
                      ? 'Saving Corrected Physical Details...'
                      : `Confirm & Save Corrected Physical Details (${selectedOptionObjects.length} ${selectedOptionObjects.length === 1 ? 'Reason' : 'Reasons'})`}
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};

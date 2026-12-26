import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { 
  Barcode, 
  ArrowRight, 
  ShieldCheck, 
  AlertTriangle,
  BookOpen, 
  Layers, 
  Plus, 
  Eye, 
  Trash2, 
  X,
  Search,
  Scan,
  Lock,
  Package,
  CheckCircle2,
  FileSpreadsheet
} from 'lucide-react';

import { Navbar } from './components/Navbar';
import { StepProgressBar } from './components/StepProgressBar';
import { CameraViewfinder } from './components/CameraViewfinder';
import { ReviewCard } from './components/ReviewCard';
import { SettingsModal } from './components/SettingsModal';
import { MobilePairingModal } from './components/MobilePairingModal';
import { ManifestImportModal } from './components/ManifestImportModal';
import { SearchViewCatalog } from './components/SearchViewCatalog';
import { S3CloudExplorer } from './components/S3CloudExplorer';
import {
  VerifyJournalDetailsModal,
  VerifyJournalModalData,
  VerifyJournalHoldResult
} from './components/VerifyJournalDetailsModal';
import { AuthScreen, AuthUser } from './components/AuthScreen';
import { UserManagementModal } from './components/UserManagementModal';

import { useCamera } from './hooks/useCamera';
import { useBarcodeScanner } from './hooks/useBarcodeScanner';
import { useSoundEffects } from './hooks/useSoundEffects';
import { useS3Sync } from './hooks/useS3Sync';
import { validateAndCleanBarcode, isJaguarLot, isMatchingBoxNumber, isMatchingLotAndBox, doesBoxUrlMatchLotAndBox } from './utils/barcode';
import { fetchWithRetry } from './utils/api';

import { 
  CaptureStep, 
  ShotInfo, 
  JournalMetadata, 
  SystemStatus, 
  SystemConfig, 
  BookDetails, 
  ExistingCopy,
  ExistingPart,
  SessionEvent,
  ViewMode,
  StationRole,
  BoxSummary,
  ManifestData,
  ManifestItem,
  SHOT_DEFINITIONS,
  BOX_SPINE_SHOTS,
  CameraResolutionPreset,
  CameraCaptureMode,
  CameraImageAdjustments,
  DEFAULT_CAMERA_ADJUSTMENTS
} from './types';

type UndoHistoryAction = {
  shotNumber: number;
  wasRetake: boolean;
  previousShotInfo: ShotInfo | null;
  previousStep: CaptureStep;
  timestamp: number;
};

export function App() {
  // Simple Operator Authentication state (persisted via localStorage + verified against backend)
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(() => {
    try {
      const token = localStorage.getItem('journal_auth_token');
      const saved = localStorage.getItem('journal_auth_user');
      if (token && saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.username) return parsed;
      }
    } catch (e) {}
    return null;
  });

  useEffect(() => {
    const token = localStorage.getItem('journal_auth_token');
    if (!token) return;
    fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(async (res) => {
        if (res.ok) {
          const data = await res.json();
          if (data?.user?.username) {
            setCurrentUser(data.user);
            localStorage.setItem('journal_auth_user', JSON.stringify(data.user));
          }
        } else if (res.status === 401) {
          localStorage.removeItem('journal_auth_token');
          localStorage.removeItem('journal_auth_user');
          setCurrentUser(null);
        }
      })
      .catch(() => {});
  }, []);

  const handleAuthenticated = (user: AuthUser, token: string) => {
    localStorage.setItem('journal_auth_token', token);
    localStorage.setItem('journal_auth_user', JSON.stringify(user));
    setCurrentUser(user);
  };

  const handleLogout = async () => {
    const token = localStorage.getItem('journal_auth_token');
    if (token) {
      fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      }).catch(() => {});
    }
    localStorage.removeItem('journal_auth_token');
    localStorage.removeItem('journal_auth_user');
    setCurrentUser(null);
  };

  const [userManagementOpen, setUserManagementOpen] = useState(false);
  const [pendingApprovalCount, setPendingApprovalCount] = useState(0);

  useEffect(() => {
    if (currentUser?.role !== 'admin') {
      setPendingApprovalCount(0);
      return;
    }
    const fetchPendingCount = () => {
      const token = localStorage.getItem('journal_auth_token');
      if (!token) return;
      fetch('/api/auth/admin/users', { headers: { Authorization: `Bearer ${token}` } })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (data?.stats && typeof data.stats.pending === 'number') {
            setPendingApprovalCount(data.stats.pending);
          }
        })
        .catch(() => {});
    };
    fetchPendingCount();
    const timer = setInterval(fetchPendingCount, 15000);
    return () => clearInterval(timer);
  }, [currentUser]);

  const [viewMode, setViewMode] = useState<ViewMode>('CAPTURE');
  const [verifyDetailsModal, setVerifyDetailsModal] = useState<VerifyJournalModalData | null>(null);
  const [isSavingVerifyModal, setIsSavingVerifyModal] = useState<boolean>(false);

  // Station Role: 'box_level' (PC 1 & PC 2: Box A & Box B) | 'book_level' (PC 3-7: Shots 3-7) | 'all_in_one' (Full: Shots 1-7) | 'box_spine' (1, 2, 4)
  const [stationRole, setStationRoleState] = useState<StationRole>(() => {
    const saved = localStorage.getItem('verification_station_role') as StationRole;
    if (saved === 'box_level' || saved === 'book_level' || saved === 'all_in_one' || saved === 'box_spine') return saved;
    return 'box_level';
  });

  const syncStationRoleToBackend = (role: StationRole) => {
    fetch('/api/sync/set-station', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stationRole: role })
    }).catch(() => {});
  };

  const setStationRole = (role: StationRole) => {
    localStorage.setItem('verification_station_role', role);
    setStationRoleState(role);
    syncStationRoleToBackend(role);
  };

  useEffect(() => {
    syncStationRoleToBackend(stationRole);
  }, []);

  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [systemConfig, setSystemConfig] = useState<SystemConfig | null>(null);
  const [activeClient, setActiveClient] = useState<string>('Mustang');

  // Sync global project theme (Mustang = Blue, Jaguar = Green) on <html>
  useEffect(() => {
    const isJag = (activeClient || 'Mustang').toLowerCase() === 'jaguar';
    document.documentElement.dataset.client = isJag ? 'jaguar' : 'mustang';
  }, [activeClient]);
  
  // Dynamic Lot and Box numbers automatically populated from manifest
  const [lotNumber, setLotNumber] = useState<string>('');
  const [boxNumber, setBoxNumber] = useState<string>('');
  const [isbnInput, setIsbnInput] = useState<string>('');
  const [activeIsbn, setActiveIsbn] = useState<string>('');
  const [currentStep, setCurrentStep] = useState<CaptureStep>('SCAN_ISBN');

  // 7 Verification Shots
  const [shots, setShots] = useState<Record<number, ShotInfo | null>>({
    1: null,
    2: null,
    3: null,
    4: null,
    5: null,
    6: null,
    7: null
  });

  // Undo / Restore History Stack for accidental captures & retakes
  const [undoHistory, setUndoHistory] = useState<UndoHistoryAction[]>([]);

  const [metadata, setMetadata] = useState<JournalMetadata | null>(null);
  const [bookDetails, setBookDetails] = useState<BookDetails | null>(null);
  const [isLookingUpMeta, setIsLookingUpMeta] = useState<boolean>(false);
  const [isCapturing, setIsCapturing] = useState<boolean>(false);

  // Refs to avoid stale closures across callbacks, scanner events, and timers
  const shotsRef = useRef(shots);
  shotsRef.current = shots;
  const currentStepRef = useRef(currentStep);
  currentStepRef.current = currentStep;
  const activeIsbnRef = useRef(activeIsbn);
  activeIsbnRef.current = activeIsbn;
  const stationRoleRef = useRef(stationRole);
  stationRoleRef.current = stationRole;
  const isCapturingRef = useRef(isCapturing);
  isCapturingRef.current = isCapturing;
  const isbnInputRefValue = useRef(isbnInput);
  isbnInputRefValue.current = isbnInput;
  const undoHistoryRef = useRef(undoHistory);
  undoHistoryRef.current = undoHistory;

  // Box-level list & active summary (PC 1 / PC 2 Workflow)
  const [boxesList, setBoxesList] = useState<BoxSummary[]>([]);
  const [activeBoxSummary, setActiveBoxSummary] = useState<BoxSummary | null>(null);

  // Toast Alert Notification (Bottom Right)
  const [toastAlert, setToastAlert] = useState<{
    message: string;
    type?: 'error' | 'warning' | 'info' | 'success';
  } | null>(null);

  // Auto-dismiss toast alert after a short delay
  useEffect(() => {
    if (!toastAlert) return;
    const timer = setTimeout(() => {
      setToastAlert(null);
    }, toastAlert.type === 'error' ? 8000 : 4500);
    return () => clearTimeout(timer);
  }, [toastAlert]);

  // Modals & Dialogs
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [mobilePairingOpen, setMobilePairingOpen] = useState(false);
  const [manifestModalOpen, setManifestModalOpen] = useState(false);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [quickSearchText, setQuickSearchText] = useState('');
  const [manifestData, setManifestData] = useState<ManifestData | null>(null);
  const [manifestCount, setManifestCount] = useState<number>(0);
  const clientManifestCount = React.useMemo(() => {
    if (!manifestData?.items || manifestData.items.length === 0) return 0;
    return manifestData.items.filter((i: ManifestItem) => {
      const isJag = isJaguarLot(i.lotNumber, undefined, i.client);
      return (activeClient || '').toLowerCase() === 'jaguar' ? isJag : !isJag;
    }).length;
  }, [manifestData, activeClient]);

  const [existingParts, setExistingParts] = useState<ExistingPart[]>([]);
  const [activePartNumber, setActivePartNumber] = useState<number | null>(null);
  const [totalParts, setTotalParts] = useState<number>(3);
  const [showMultiPartModal, setShowMultiPartModal] = useState<boolean>(false);

  const [duplicateModal, setDuplicateModal] = useState<{
    baseIsbn: string;
    existingCopies: ExistingCopy[];
  } | null>(null);

  const [blurWarning, setBlurWarning] = useState<{
    shotNumber: number;
    base64Data: string;
    sharpnessScore: number;
  } | null>(null);

  const isbnInputRef = useRef<HTMLInputElement | null>(null);
  const quickSearchInputRef = useRef<HTMLInputElement | null>(null);
  const pendingNextRef = useRef<boolean>(false);
  const scanTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Custom camera & sound hooks
  const {
    videoRef,
    devices,
    selectedDeviceId,
    boxCameraDeviceId,
    bookCameraDeviceId,
    autoSwitchCamera,
    isStreaming,
    cameraError,
    resolution,
    photoMaxResolution,
    lastCaptureInfo,
    resolutionPreset,
    captureMode,
    imageAdjustments,
    hardwareCapabilities,
    hardwareSettings,
    rotation,
    flipHorizontal,
    flipVertical,
    zoomLevel,
    setZoomLevel,
    zoomIn,
    zoomOut,
    resetZoom,
    rotateCamera,
    toggleFlipHorizontal,
    toggleFlipVertical,
    setRotation,
    setFlipHorizontal,
    setFlipVertical,
    resetOrientation,
    hasTorch,
    isTorchOn,
    setBoxCameraDeviceId,
    setBookCameraDeviceId,
    setAutoSwitchCamera,
    setResolutionPreset,
    setCaptureMode,
    setImageAdjustments,
    resetImageAdjustments,
    applyHardwareSetting,
    resetHardwareSettings,
    quickSwitchCamera,
    autoSwitchForStep,
    toggleTorch,
    switchCamera,
    retryCamera,
    captureSnapshot,
    ensureStreamPlaying
  } = useCamera();

  const configSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync persisted backend camera configuration into useCamera hook
  const applyConfigToCamera = useCallback((cfg: SystemConfig | null) => {
    if (!cfg) return;
    if (cfg.cameraResolution && cfg.cameraResolution !== resolutionPreset) {
      setResolutionPreset(cfg.cameraResolution as CameraResolutionPreset);
    }
    if ((cfg.cameraCaptureMode === 'still_photo' || cfg.cameraCaptureMode === 'stream') && cfg.cameraCaptureMode !== captureMode) {
      setCaptureMode(cfg.cameraCaptureMode);
    }
    if (cfg.cameraAdjustments) {
      setImageAdjustments(cfg.cameraAdjustments);
    }
  }, [resolutionPreset, captureMode, setResolutionPreset, setCaptureMode, setImageAdjustments]);

  // Persist quick viewfinder camera quality/tuning edits back to backend config (debounced for sliders)
  const persistCameraConfigPatch = useCallback((patch: Partial<SystemConfig>, debounceMs = 0) => {
    setSystemConfig((prev) => (prev ? { ...prev, ...patch } : prev));
    if (configSaveTimerRef.current) {
      clearTimeout(configSaveTimerRef.current);
    }
    const sendPatch = async () => {
      try {
        await fetch('/api/system/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        });
      } catch (e) {
        console.warn('Failed to persist camera quality settings:', e);
      }
    };
    if (debounceMs > 0) {
      configSaveTimerRef.current = setTimeout(sendPatch, debounceMs);
    } else {
      sendPatch();
    }
  }, []);

  // Auto-switch camera as steps advance (if Dual Camera auto-switching is enabled)
  useEffect(() => {
    autoSwitchForStep(currentStep);
  }, [currentStep, autoSwitchForStep]);

  const { playAudioCue } = useSoundEffects(true);

  const boxesListInFlightRef = useRef<Promise<void> | null>(null);
  const lastBoxesFetchAtRef = useRef<number>(0);

  // Fetch Boxes List from manifest (deduplicated & throttled so SSE bursts never pile up requests)
  const fetchBoxesList = useCallback(async (clientOverride?: string, force: boolean = false) => {
    const now = Date.now();
    if (!force && !clientOverride && boxesListInFlightRef.current) {
      return boxesListInFlightRef.current;
    }
    if (!force && !clientOverride && (now - lastBoxesFetchAtRef.current) < 1200) {
      return;
    }

    const task = (async () => {
      try {
        lastBoxesFetchAtRef.current = Date.now();
        const client = clientOverride || activeClient;
        const res = await fetchWithRetry(`/api/boxes/list?client=${encodeURIComponent(client)}`, undefined, { retries: 2 });
        if (res.ok) {
          const data = await res.json();
          const boxes: BoxSummary[] = data.boxes || [];
          setBoxesList(boxes);
          const currentLot = lotNumberLiveRef.current;
          const currentBox = boxNumberLiveRef.current;
          if (currentBox) {
            const matched = boxes.find(b => isMatchingLotAndBox(b.lotNumber, b.boxNumber, currentLot, currentBox, { allowBothUnassigned: true }));
            if (matched) {
              setActiveBoxSummary(prev => {
                if (matched.isS3FullyVerified && (!prev || !prev.isS3FullyVerified)) {
                  playAudioCue('success');
                  setToastAlert({
                    type: 'success',
                    message: `🎉 Box ${matched.boxNumber}: 100% S3 Cloud Verified! All ${matched.totalBooks} journals confirmed in AWS.`
                  });
                }
                return prev ? { ...prev, ...matched } : matched;
              });
            }
          }
        }
      } catch (e) {
        console.warn('Failed to fetch boxes list:', e);
      } finally {
        boxesListInFlightRef.current = null;
      }
    })();

    boxesListInFlightRef.current = task;
    return task;
  }, [activeClient, playAudioCue]);

  const statusFetchInFlightRef = useRef<Promise<void> | null>(null);

  const manifestFetchInFlightRef = useRef<Promise<void> | null>(null);
  const fetchManifestOnly = useCallback(async () => {
    if (manifestFetchInFlightRef.current) return manifestFetchInFlightRef.current;
    const task = (async () => {
      try {
        const resManifest = await fetchWithRetry('/api/manifest', undefined, { retries: 2 });
        if (resManifest.ok) {
          const m = await resManifest.json();
          setManifestData(m);
          setManifestCount(m.totalCount || 0);
        }
        fetchBoxesList();
      } catch (e) {
        console.warn('Failed to refresh manifest:', e);
      } finally {
        manifestFetchInFlightRef.current = null;
      }
    })();
    manifestFetchInFlightRef.current = task;
    return task;
  }, [fetchBoxesList]);

  // Fetch status & optionally config/manifest
  const fetchStatus = useCallback(async (includeManifest: boolean = false) => {
    if (!includeManifest && statusFetchInFlightRef.current) {
      return statusFetchInFlightRef.current;
    }
    const task = (async () => {
      try {
        if (includeManifest) {
          const [resStatus, resConfig, resManifest] = await Promise.all([
            fetchWithRetry('/api/system/status', undefined, { retries: 3 }),
            fetchWithRetry('/api/system/config', undefined, { retries: 3 }),
            fetchWithRetry('/api/manifest', undefined, { retries: 3 })
          ]);
          if (resStatus.ok) {
            const data = await resStatus.json();
            setSystemStatus(data);
            if (data.activeClient) {
              setActiveClient(data.activeClient);
            }
          }
          if (resConfig.ok) {
            const cfg = await resConfig.json();
            setSystemConfig(cfg);
            applyConfigToCamera(cfg);
            if (cfg.activeClient) {
              setActiveClient(cfg.activeClient);
            }
          }
          if (resManifest.ok) {
            const m = await resManifest.json();
            setManifestData(m);
            setManifestCount(m.totalCount || 0);
          }
        } else {
          const resStatus = await fetchWithRetry('/api/system/status', undefined, { retries: 2 });
          if (resStatus.ok) {
            const data = await resStatus.json();
            setSystemStatus(data);
            if (data.activeClient) {
              setActiveClient(data.activeClient);
            }
            if (typeof data.manifestCount === 'number') {
              setManifestCount(data.manifestCount);
            }
          }
        }
        fetchBoxesList();
      } catch (err) {
        console.error('Failed to fetch system status:', err);
      } finally {
        statusFetchInFlightRef.current = null;
      }
    })();
    if (!includeManifest) {
      statusFetchInFlightRef.current = task;
    }
    return task;
  }, [fetchBoxesList]);

  // One-Click Client Profile Switcher
  const handleSelectClient = async (client: string) => {
    if (client === activeClient) return;
    try {
      const res = await fetchWithRetry('/api/system/client', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client })
      });
      if (res.ok) {
        const data = await res.json();
        setActiveClient(data.activeClient || client);
        if (data.config) {
          setSystemConfig(data.config);
        }
        // Reset current capture state in UI to avoid cross-client data contamination
        setActiveIsbn('');
        setIsbnInput('');
        setLotNumber('');
        setBoxNumber('');
        setActiveBoxSummary(null);
        setShots({ 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null });
        setCurrentStep('SCAN_ISBN');
        setMetadata(null);
        setBookDetails(null);
        setUndoHistory([]);
        setToastAlert({
          type: 'success',
          message: `Switched to ${client} profile (${data.config?.storagePath || ''})`
        });
        await fetchStatus();
        await fetchBoxesList(data.activeClient || client);
      } else {
        const err = await res.json();
        setToastAlert({ type: 'error', message: err.error || 'Failed to switch client' });
      }
    } catch (err: any) {
      console.error('Client switch error:', err);
      setToastAlert({ type: 'error', message: err.message || 'Network error switching client' });
    }
  };



  // AWS S3 Cloud Background Sync Monitor & Control
  const {
    status: s3Status,
    isManualSyncing: isS3ManualSyncing,
    syncFeedback: s3SyncFeedback,
    triggerSyncAll: triggerS3SyncAll,
  } = useS3Sync(8000);

  const lotNumberLiveRef = useRef(lotNumber);
  lotNumberLiveRef.current = lotNumber;
  const boxNumberLiveRef = useRef(boxNumber);
  boxNumberLiveRef.current = boxNumber;

  useEffect(() => {
    fetchStatus(true);
  }, []);

  // Real-time Server-Sent Events (SSE) listener for instant Multi-PC & UI Synchronization
  useEffect(() => {
    const es = new EventSource('/api/session/stream');
    es.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'BOX_SHOT_SAVED') {
          fetchBoxesList();
          const currentActiveIsbn = activeIsbnRef.current;
          const currentLot = lotNumberLiveRef.current;
          const currentBox = boxNumberLiveRef.current;
          if (
            currentActiveIsbn &&
            currentBox &&
            msg.boxNumber &&
            msg.boxShots &&
            isMatchingLotAndBox(currentLot, currentBox, msg.lotNumber, msg.boxNumber, { allowBothUnassigned: true })
          ) {
            const validShot1Url =
              msg.boxShots.hasBoxShot &&
              msg.boxShots.boxShotUrl &&
              doesBoxUrlMatchLotAndBox(msg.boxShots.boxShotUrl, currentLot, currentBox, { allowBothUnassigned: true })
                ? msg.boxShots.boxShotUrl
                : null;
            const validShot2Url =
              msg.boxShots.hasUnboxShot &&
              msg.boxShots.unboxShotUrl &&
              doesBoxUrlMatchLotAndBox(msg.boxShots.unboxShotUrl, currentLot, currentBox, { allowBothUnassigned: true })
                ? msg.boxShots.unboxShotUrl
                : null;

            setActiveBoxSummary(prev => prev ? {
              ...prev,
              hasBoxShot: Boolean(validShot1Url),
              hasUnboxShot: Boolean(validShot2Url),
              boxShotUrl: validShot1Url,
              unboxShotUrl: validShot2Url
            } : prev);

            const isBoxStation = stationRoleRef.current === 'box_level';
            setShots(prev => {
              const next = { ...prev };
              let changed = false;

              if (validShot1Url) {
                const canUpdate1 = isBoxStation || !prev[1] || Boolean(prev[1].inheritedFromBox);
                const incomingSavedAt1 = msg.boxShots.boxMeta?.shots?.[1]?.savedAt || '';
                const existingBaseUrl1 = prev[1]?.previewDataUrl?.split('?')[0] || '';
                const isSame1 = Boolean(
                  prev[1] &&
                  existingBaseUrl1 === validShot1Url &&
                  (!incomingSavedAt1 || prev[1].savedAt === incomingSavedAt1)
                );
                if (canUpdate1 && !isSame1) {
                  next[1] = {
                    filename: 'shot_1_box_a.jpg',
                    savedAt: incomingSavedAt1 || new Date().toISOString(),
                    type: 'Box A',
                    scope: 'box_level',
                    previewDataUrl: `${validShot1Url}?t=${Date.now()}`,
                    inheritedFromBox: !isBoxStation,
                    inheritedFromStation: msg.boxShots.boxMeta?.shots?.[1]?.sourceStation || msg.boxShots.boxMeta?.sourceStation || 'Box PC'
                  };
                  changed = true;
                }
              } else if (!msg.boxShots.hasBoxShot && next[1]?.inheritedFromBox) {
                next[1] = null;
                changed = true;
              }

              if (validShot2Url) {
                const canUpdate2 = isBoxStation || !prev[2] || Boolean(prev[2].inheritedFromBox);
                const incomingSavedAt2 = msg.boxShots.boxMeta?.shots?.[2]?.savedAt || '';
                const existingBaseUrl2 = prev[2]?.previewDataUrl?.split('?')[0] || '';
                const isSame2 = Boolean(
                  prev[2] &&
                  existingBaseUrl2 === validShot2Url &&
                  (!incomingSavedAt2 || prev[2].savedAt === incomingSavedAt2)
                );
                if (canUpdate2 && !isSame2) {
                  next[2] = {
                    filename: 'shot_2_box_b.jpg',
                    savedAt: incomingSavedAt2 || new Date().toISOString(),
                    type: 'Box B',
                    scope: 'box_level',
                    previewDataUrl: `${validShot2Url}?t=${Date.now()}`,
                    inheritedFromBox: !isBoxStation,
                    inheritedFromStation: msg.boxShots.boxMeta?.shots?.[2]?.sourceStation || msg.boxShots.boxMeta?.sourceStation || 'Box PC'
                  };
                  changed = true;
                }
              } else if (!msg.boxShots.hasUnboxShot && next[2]?.inheritedFromBox) {
                next[2] = null;
                changed = true;
              }

              return changed ? next : prev;
            });
          }
        } else if (msg.type === 'PEER_BOXES_SYNCED') {
          fetchBoxesList();
        } else if (msg.type === 'SHOT_SAVED') {
          if (msg.isbn && msg.isbn === activeIsbnRef.current && msg.shotNumber && msg.shotInfo) {
            setShots(prev => ({
              ...prev,
              [msg.shotNumber]: prev[msg.shotNumber] || msg.shotInfo
            }));
          }
        } else if (msg.type === 'MANIFEST_UPDATED') {
          fetchManifestOnly();
        } else if (msg.type === 'S3_AUTO_UPLOADED') {
          if (msg.isbn && msg.isbn === activeIsbnRef.current && msg.s3Upload) {
            setMetadata(prev => prev ? { ...prev, s3Upload: msg.s3Upload } : prev);
          }
          fetchStatus();
        } else if (msg.type === 'CLIENT_SWITCHED' && msg.activeClient) {
          setActiveClient(msg.activeClient);
          fetchBoxesList(msg.activeClient);
          fetchStatus();
        }
      } catch (e) {}
    };
    return () => {
      es.close();
    };
  }, [fetchBoxesList, fetchStatus, fetchManifestOnly]);

  // Global Ctrl+K shortcut for Quick Search
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setQuickSearchOpen(true);
        setTimeout(() => quickSearchInputRef.current?.focus(), 150);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Auto-lookup Book Metadata
  const lookupMetadata = async (isbn: string) => {
    setIsLookingUpMeta(true);
    try {
      const res = await fetch(`/api/lookup/isbn/${encodeURIComponent(isbn)}`);
      const data = await res.json();
      if (data.success && data.data) {
        setBookDetails(data.data);
      }
    } catch (e) {
      console.error('Metadata lookup error:', e);
    } finally {
      setIsLookingUpMeta(false);
    }
  };

  const isProcessingIsbnRef = useRef(false);
  const lastBarcodeScanTimeRef = useRef<number>(0);

  // Process ISBN & validate processable status
  const handleProcessIsbn = async (
    code: string, 
    forceNewCopy: boolean = false, 
    targetIdentifier?: string,
    partNumber?: number,
    forceNewPart?: boolean,
    totalPartsCount?: number,
    skipVerifyModal: boolean = false
  ) => {
    if (!code || !code.trim()) return;
    lastBarcodeScanTimeRef.current = Date.now();
    if (isProcessingIsbnRef.current) return;
    isProcessingIsbnRef.current = true;

    // Station 1 (Box Level) Direct Box Number / Box Barcode Match:
    // If the operator typed a Box number (e.g. RB-0005, 0005, 5) or box key, select that box directly
    if (stationRole === 'box_level') {
      const trimmedCode = code.trim();
      let matchedBox = boxesList.find(b => 
        isMatchingBoxNumber(b.boxNumber, trimmedCode) ||
        b.boxKey.toLowerCase() === trimmedCode.toLowerCase()
      );
      if (!matchedBox && /^\d+$/.test(trimmedCode)) {
        const targetNum = parseInt(trimmedCode, 10);
        const numericMatches = boxesList.filter(b => {
          const m = String(b.boxNumber || '').trim().match(/^(?:rb|ob|box|b)?[\s_-]*0*(\d+)$/i);
          return m ? parseInt(m[1], 10) === targetNum : false;
        });
        if (numericMatches.length === 1) {
          matchedBox = numericMatches[0];
        }
      }
      if (matchedBox) {
        isbnInputRef.current?.blur();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        setIsbnInput('');
        await handleSelectBox(matchedBox.lotNumber, matchedBox.boxNumber);
        isProcessingIsbnRef.current = false;
        return;
      }
    }

    // Run Barcode Sanitization, Format Validation, Multi-Client & De-duplication Guard
    const validation = validateAndCleanBarcode(code, manifestData?.items || [], activeClient);
    if (!validation.valid) {
      setToastAlert({
        message: validation.error || `Invalid barcode: "${code}". Please rescan or verify your manifest.`,
        type: 'error'
      });
      playAudioCue('error');
      isProcessingIsbnRef.current = false;
      return;
    }

    // Station 1 (Box Level) Scanned ISBN: Automatically select the box that contains this ISBN
    if (stationRole === 'box_level' && validation.manifestMatch?.boxNumber) {
      isbnInputRef.current?.blur();
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      setIsbnInput('');
      await handleSelectBox(validation.manifestMatch.lotNumber || '', validation.manifestMatch.boxNumber);
      isProcessingIsbnRef.current = false;
      return;
    }

    const clean = validation.cleaned;

    if (validation.isDoubleScan) {
      setToastAlert({
        message: `⚠️ Double scan detected! Automatically corrected "${code}" to "${clean}".`,
        type: 'info'
      });
    }

    // Immediately blur input so cursor stops blinking and keyboard capture shortcuts work hands-free
    isbnInputRef.current?.blur();
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }

    if (!validation.isDoubleScan) {
      setToastAlert(null);
    }
    playAudioCue('beep');

    // Fast local manifest processable & lot/box resolution (0ms, no redundant network roundtrip)
    // Do NOT overwrite active session's lotNumber/boxNumber until init-isbn actually starts
    const matchedLot = validation.manifestMatch?.lotNumber || '';
    const matchedBox = validation.manifestMatch?.boxNumber || '';

    if (validation.manifestMatch && validation.manifestMatch.isProcessable === false) {
      const reasonMsg = validation.manifestMatch.reason || 'Journal is marked as Not Processable in the imported manifest.';
      const locStr = matchedLot || matchedBox ? `[Lot: ${matchedLot || 'N/A'}${matchedBox ? ` • Box: ${matchedBox}` : ''}] ` : '';
      setToastAlert({
        message: `${locStr}ISBN ${clean} is NOT processable. ${reasonMsg} You cannot start a verification session for this journal.`,
        type: 'error'
      });
      playAudioCue('error');
      isProcessingIsbnRef.current = false;
      return;
    }

    // Show "Verify Journal Physical Details" Modal on fresh barcode scan or manual ISBN encode
    const isFreshScanOrEncode = !skipVerifyModal && !forceNewCopy && !targetIdentifier && partNumber === undefined && !forceNewPart;
    if (isFreshScanOrEncode) {
      const m = validation.manifestMatch;
      const parsedParts = m?.parts !== undefined && m?.parts !== null && String(m.parts).trim() !== ''
        ? (parseInt(String(m.parts), 10) || 0)
        : 0;

      const modalPayload: VerifyJournalModalData = {
        isbn: clean,
        lotNumber: matchedLot,
        boxNumber: matchedBox,
        title: m?.title || '',
        publisher: m?.publisher || '',
        order: m?.order || '',
        printIssn: m?.printIssn || '',
        publicationYear: m?.publicationYear || '',
        volume: m?.volume || '',
        issue: m?.issues || '',
        partsInPackingList: parsedParts,
        client: activeClient
      };

      setVerifyDetailsModal(modalPayload);
      isProcessingIsbnRef.current = false;

      // If manifest didn't have title/publisher, attempt fast background lookup to enrich modal
      if (!m?.title || !m?.publisher) {
        fetch(`/api/lookup/isbn/${encodeURIComponent(clean)}`)
          .then(r => r.ok ? r.json() : null)
          .then(lookup => {
            if (!lookup) return;
            setVerifyDetailsModal(prev => {
              if (!prev || prev.isbn !== clean) return prev;
              return {
                ...prev,
                title: prev.title || lookup.title || '',
                publisher: prev.publisher || lookup.publisher || '',
                publicationYear: prev.publicationYear || lookup.publishYear || '',
                printIssn: prev.printIssn || lookup.printIssn || '',
                volume: prev.volume || lookup.volume || '',
                issue: prev.issue || lookup.issues || ''
              };
            });
          })
          .catch(() => {});
      }
      return;
    }

    // Safeguard: If previous session had all 7 shots complete, ensure S3 direct upload is dispatched
    const prevIsbn = activeIsbnRef.current || activeIsbn;
    const prevStep = currentStepRef.current || currentStep;
    const prevShots = shotsRef.current;
    const prevHasAll7Shots = Boolean(
      prevShots[1] && prevShots[2] && prevShots[3] && prevShots[4] && prevShots[5] && prevShots[6] && prevShots[7]
    );
    if (prevIsbn && prevStep === 'COMPLETE' && prevHasAll7Shots && prevIsbn !== clean) {
      const prevBase = prevIsbn.replace(/(_Copy\d+|_Part\d+)+$/i, '');
      const cleanBase = clean.replace(/(_Copy\d+|_Part\d+)+$/i, '');
      const isConvertingToPart = prevBase === cleanBase && !prevIsbn.includes('_Part') && (Boolean(targetIdentifier?.includes('_Part')) || partNumber !== undefined);
      if (!isConvertingToPart) {
        fetch('/api/s3/upload-isbn', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isbn: prevIsbn, client: activeClient })
        }).catch(err => console.error('[S3 Upload Previous on Rescan] Error:', err));
      }
    }

    try {
      const res = await fetchWithRetry('/api/capture/init-isbn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          isbn: clean,
          client: activeClient,
          forceNewCopy,
          forceNewPart,
          partNumber,
          totalParts: totalPartsCount || totalParts,
          targetIdentifier,
          lotNumber: matchedLot,
          boxNumber: matchedBox
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to initialize verification session');
      }

      const resolvedLot = data.lotNumber || data.manifestMatch?.lotNumber || data.metadata?.lotNumber || matchedLot || '';
      const resolvedBox = data.boxNumber || data.manifestMatch?.boxNumber || data.metadata?.boxNumber || matchedBox || '';
      setLotNumber(resolvedLot);
      setBoxNumber(resolvedBox);

      // Find or set matching Box Summary strictly by (Lot, Box)
      if (resolvedBox && boxesList.length > 0) {
        const foundBox = boxesList.find(b => 
          isMatchingLotAndBox(b.lotNumber, b.boxNumber, resolvedLot, resolvedBox, { allowBothUnassigned: true })
        );
        setActiveBoxSummary(foundBox || null);
      } else {
        setActiveBoxSummary(null);
      }

      if (data.isProcessable === false) {
        const locStr = resolvedLot || resolvedBox ? `[Lot: ${resolvedLot || 'N/A'}${resolvedBox ? ` • Box: ${resolvedBox}` : ''}] ` : '';
        setToastAlert({
          message: `${locStr}ISBN ${clean} is NOT processable. ${data.nonProcessableReason || 'Manifest restriction.'} Cannot capture images.`,
          type: 'error'
        });
        playAudioCue('error');
        return;
      }

      // Open existing journals directly (no "Existing Copy Detected" modal) so operators can immediately retake any shot
      setDuplicateModal(null);
      setActiveIsbn(data.isbn);
      setIsbnInput(data.isbn);
      setUndoHistory([]);
      if (data.existingParts) {
        setExistingParts(data.existingParts);
      } else {
        setExistingParts([]);
      }
      if (data.partNumber !== undefined && data.partNumber !== null) {
        setActivePartNumber(data.partNumber);
      } else {
        setActivePartNumber(null);
      }
      if (data.totalParts) {
        setTotalParts(data.totalParts);
      }

      if (data.bookDetails) {
        setBookDetails(data.bookDetails);
      }
      if (!data.bookDetails?.title) {
        lookupMetadata(data.baseIsbn || data.isbn);
      }

      const cacheBust = Date.now();
      const validBoxShot1Url =
        data.boxShots?.hasBoxShot &&
        data.boxShots?.boxShotUrl &&
        doesBoxUrlMatchLotAndBox(data.boxShots.boxShotUrl, resolvedLot, resolvedBox, { allowBothUnassigned: true })
          ? `${data.boxShots.boxShotUrl}?t=${cacheBust}`
          : null;
      const validBoxShot2Url =
        data.boxShots?.hasUnboxShot &&
        data.boxShots?.unboxShotUrl &&
        doesBoxUrlMatchLotAndBox(data.boxShots.unboxShotUrl, resolvedLot, resolvedBox, { allowBothUnassigned: true })
          ? `${data.boxShots.unboxShotUrl}?t=${cacheBust}`
          : null;

      const newShots: Record<number, ShotInfo | null> = { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null };
      for (let s = 1; s <= 7; s++) {
        if (data.existingShots && data.existingShots[s]) {
          const fn = data.existingShots[s];
          const isBoxShotFallback = fn.startsWith('shot_');
          const previewUrl = isBoxShotFallback && s === 1 && validBoxShot1Url ? validBoxShot1Url :
                             isBoxShotFallback && s === 2 && validBoxShot2Url ? validBoxShot2Url :
                             `/proofs/${encodeURIComponent(data.isbn)}/${encodeURIComponent(fn)}?t=${cacheBust}`;
          newShots[s] = {
            filename: fn,
            savedAt: data.metadata?.shots?.[s]?.savedAt || new Date().toISOString(),
            type: SHOT_DEFINITIONS[s - 1]?.label || `Shot ${s}`,
            scope: SHOT_DEFINITIONS[s - 1]?.scope,
            previewDataUrl: previewUrl,
            blurScore: data.metadata?.shots?.[s]?.blurScore,
            inheritedFromBox: data.metadata?.shots?.[s]?.inheritedFromBox || s <= 2,
            inheritedFromStation: data.metadata?.shots?.[s]?.inheritedFromStation || (s <= 2 ? (data.boxShots?.boxMeta?.shots?.[s]?.sourceStation || data.boxShots?.boxMeta?.sourceStation) : undefined)
          };
        }
      }

      // Explicit fallback for box shots 1 and 2 (verified against exact resolvedLot & resolvedBox)
      if (data.boxShots) {
        if (!newShots[1] && validBoxShot1Url) {
          newShots[1] = {
            filename: 'shot_1_box_a.jpg',
            savedAt: data.boxShots.boxMeta?.shots?.[1]?.savedAt || new Date().toISOString(),
            type: 'Box A',
            scope: 'box_level',
            previewDataUrl: validBoxShot1Url,
            inheritedFromBox: true,
            inheritedFromStation: data.boxShots.boxMeta?.shots?.[1]?.sourceStation || data.boxShots.boxMeta?.sourceStation || 'Box PC'
          };
        }
        if (!newShots[2] && validBoxShot2Url) {
          newShots[2] = {
            filename: 'shot_2_box_b.jpg',
            savedAt: data.boxShots.boxMeta?.shots?.[2]?.savedAt || new Date().toISOString(),
            type: 'Box B',
            scope: 'box_level',
            previewDataUrl: validBoxShot2Url,
            inheritedFromBox: true,
            inheritedFromStation: data.boxShots.boxMeta?.shots?.[2]?.sourceStation || data.boxShots.boxMeta?.sourceStation || 'Box PC'
          };
        }
      }

      setShots(newShots);

      if (data.metadata) {
        setMetadata(data.metadata);
        if (data.metadata.bookDetails) {
          setBookDetails(data.metadata.bookDetails);
        }
      }

      if (data.shotsCount >= 7) {
        setCurrentStep('COMPLETE');
        playAudioCue('success');
      } else if (stationRole === 'box_spine') {
        // Box + Spine station: only shots 1, 2, and 4
        const remaining = (BOX_SPINE_SHOTS as readonly number[]).filter(s => !newShots[s]);
        if (remaining.length === 0) {
          setCurrentStep('COMPLETE');
          playAudioCue('success');
        } else {
          setCurrentStep(`CAPTURE_SHOT_${remaining[0]}` as CaptureStep);
        }
      } else if (stationRole === 'box_level') {
        // PC 1 (Box Level: Shots 1 & 2)
        if (newShots[1] && newShots[2]) {
          setCurrentStep('CAPTURE_SHOT_3'); // triggers Box Level Complete view
        } else if (!newShots[1]) {
          setCurrentStep('CAPTURE_SHOT_1');
        } else {
          setCurrentStep('CAPTURE_SHOT_2');
        }
      } else if (stationRole === 'book_level') {
        // PC 2 (Book Level: Shots 3 to 7)
        // Automatically find next missing book shot among 3..7
        let nextBookShot = 3;
        for (let s = 3; s <= 7; s++) {
          if (!newShots[s]) {
            nextBookShot = s;
            break;
          }
        }
        if (newShots[3] && newShots[4] && newShots[5] && newShots[6] && newShots[7] && newShots[1] && newShots[2]) {
          setCurrentStep('COMPLETE');
          playAudioCue('success');
        } else {
          setCurrentStep(`CAPTURE_SHOT_${nextBookShot}` as CaptureStep);
        }
      } else {
        let firstMissing = 1;
        for (let s = 1; s <= 7; s++) {
          if (!newShots[s]) {
            firstMissing = s;
            break;
          }
        }
        setCurrentStep(`CAPTURE_SHOT_${firstMissing}` as CaptureStep);
      }

      fetchStatus();
      setTimeout(() => {
        isbnInputRef.current?.blur();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      }, 50);
    } catch (err: any) {
      setToastAlert({
        message: err.message || 'Error initializing verification session',
        type: 'error'
      });
      playAudioCue('error');
    } finally {
      isProcessingIsbnRef.current = false;
    }
  };

  // Direct Box Selection handler (PC 1: Receiving / Box Level)
  const handleSelectBox = async (targetLot: string, targetBox: string) => {
    if (!targetBox) return;
    setToastAlert(null);
    playAudioCue('beep');

    try {
      const res = await fetchWithRetry('/api/capture/init-box', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lotNumber: targetLot, boxNumber: targetBox, client: activeClient })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to initialize box session');
      }

      const resolvedBoxLot = data.lotNumber || targetLot;
      const resolvedBoxNum = data.boxNumber || targetBox;
      setLotNumber(resolvedBoxLot);
      setBoxNumber(resolvedBoxNum);
      setActiveIsbn(data.sampleIsbn || `BOX_${targetBox}`);
      setIsbnInput('');
      setCurrentStep(data.currentStep);
      if (data.shots) {
        const cb = Date.now();
        const sanitizedShots: Record<number, ShotInfo | null> = { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null };
        for (const s of [1, 2]) {
          const info = data.shots[s];
          if (info?.previewDataUrl && doesBoxUrlMatchLotAndBox(info.previewDataUrl, resolvedBoxLot, resolvedBoxNum, { allowBothUnassigned: true })) {
            sanitizedShots[s] = {
              ...info,
              previewDataUrl: `${info.previewDataUrl.split('?')[0]}?t=${cb}`
            };
          }
        }
        setShots(sanitizedShots);
      }
      if (data.boxSummary) {
        setActiveBoxSummary(data.boxSummary);
      }

      if (data.currentStep === 'CAPTURE_SHOT_3') {
        setToastAlert({
          message: `📦 Box ${targetBox} already has Shot 1 (Box A) & 2 (Box B) saved! (${data.boxSummary?.totalBooks || 0} journals in manifest).`,
          type: 'info'
        });
      } else {
        setToastAlert({
          message: `📦 Selected Box ${targetBox} (${data.boxSummary?.totalBooks || 0} journals). Take Shot 1 (Box A) & Shot 2 (Box B).`,
          type: 'info'
        });
      }
      fetchBoxesList();
    } catch (err: any) {
      setToastAlert({
        message: err.message || 'Failed to select box',
        type: 'error'
      });
      playAudioCue('error');
    }
  };

  // Confirm "ALL DETAILS MATCH — OK FOR SCANNING" from Verify Journal Physical Details modal
  const handleVerifyModalConfirmMatch = async () => {
    if (!verifyDetailsModal) return;
    const target = verifyDetailsModal;
    setVerifyDetailsModal(null);

    // Persist OK verification to SQLite DB & auto-update Arun's Inventory Report in background
    fetch('/api/verify-physical', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isbn: target.isbn,
        status: 'ok',
        client: target.client || activeClient,
        lotNumber: target.lotNumber,
        boxNumber: target.boxNumber,
        manifestDetails: target
      })
    }).catch((err) => console.warn('[Verify Physical OK Save Warning]', err));

    await handleProcessIsbn(target.isbn, false, undefined, undefined, false, undefined, true);
  };

  // Save Discrepancy / Hold + Corrected Physical Details from Verify modal
  const handleVerifyModalSaveHold = async (result: VerifyJournalHoldResult) => {
    if (!verifyDetailsModal) return;
    const target = verifyDetailsModal;
    setIsSavingVerifyModal(true);
    try {
      const res = await fetchWithRetry('/api/verify-physical', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isbn: target.isbn,
          status: 'hold',
          client: target.client || activeClient,
          lotNumber: target.lotNumber,
          boxNumber: target.boxNumber,
          manifestDetails: target,
          holdReasons: result.holdReasons,
          correctedValues: result.correctedValues,
          additionalRemarks: result.additionalRemarks
        })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save Hold discrepancy');
      }

      setVerifyDetailsModal(null);
      setIsbnInput('');
      playAudioCue('error');
      setToastAlert({
        message: `⚠️ Book ${target.isbn} placed on HOLD (${result.holdReasons.length} ${result.holdReasons.length === 1 ? 'reason' : 'reasons'}) & saved to database. Inventory report auto-updated.`,
        type: 'warning'
      });
      setTimeout(() => isbnInputRef.current?.focus(), 60);
    } catch (err: any) {
      setToastAlert({
        message: err.message || 'Failed to save corrected physical details',
        type: 'error'
      });
    } finally {
      setIsSavingVerifyModal(false);
    }
  };

  // Hardware scanner listener - active at all times for seamless 1-scan workflow
  useBarcodeScanner({
    onScan: (scannedCode) => {
      handleProcessIsbn(scannedCode);
    },
    enabled: Boolean(currentUser) && !settingsModalOpen && !mobilePairingOpen && !manifestModalOpen && !duplicateModal && !verifyDetailsModal && !userManagementOpen
  });

  // Save shot payload helper (1 to 7)
  const commitSaveShot = async (
    shotNumber: number, 
    base64Data: string, 
    blurScore?: number
  ) => {
    setIsCapturing(true);
    setToastAlert(null);

    try {
      const res = await fetchWithRetry('/api/capture/save-shot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isbn: activeIsbn,
          shotNumber,
          imageBase64: base64Data,
          operatorName: currentUser?.username || 'Inventory Operator',
          bookDetails,
          blurScore,
          lotNumber,
          boxNumber,
          totalParts,
          client: activeClient
        })
      }, { retries: 2, retryDelayMs: 500, timeoutMs: 60000 });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.details ? `${data.error || 'Failed to save shot'}: ${data.details}` : (data.error || 'Failed to save shot'));
      }

      if (data.existingParts) {
        setExistingParts(data.existingParts);
      }

      const shotDef = SHOT_DEFINITIONS[shotNumber - 1];
      // Use lightweight server URL instead of retaining multi-MB base64 strings in React state & undo history
      const savedPreviewUrl = data.relativeUrl
        ? `${data.relativeUrl}?t=${Date.now()}`
        : base64Data;
      const newShotInfo: ShotInfo = {
        filename: data.filename,
        savedAt: new Date().toISOString(),
        type: shotDef.label,
        scope: shotDef.scope,
        previewDataUrl: savedPreviewUrl,
        blurScore
      };

      const previousShotInfo = shots[shotNumber] || null;
      const wasRetake = Boolean(previousShotInfo);
      const stepBeforeCapture = currentStep;

      // Save undo history for instant revert / retake restore
      setUndoHistory(prev => [
        ...prev,
        {
          shotNumber,
          wasRetake,
          previousShotInfo,
          previousStep: stepBeforeCapture,
          timestamp: Date.now()
        }
      ]);

      const updatedShots = {
        ...shots,
        [shotNumber]: newShotInfo
      };

      setShots(updatedShots);

      if (data.isComplete) {
        setCurrentStep('COMPLETE');
        playAudioCue('success');
      } else if (stationRole === 'box_spine') {
        // Box + Spine station: only shots 1 (Box A), 2 (Box B), 4 (Spine)
        const remaining = (BOX_SPINE_SHOTS as readonly number[]).filter(s => !updatedShots[s]);
        if (remaining.length === 0) {
          setCurrentStep('COMPLETE');
          playAudioCue('success');
          setToastAlert({
            message: `📦🔖 Box Spine station done for ${activeIsbn}! Shots 1, 2 & 4 saved.`,
            type: 'info'
          });
        } else {
          setCurrentStep(`CAPTURE_SHOT_${remaining[0]}` as CaptureStep);
        }
      } else if (stationRole === 'box_level') {
        if (updatedShots[1] && updatedShots[2]) {
          playAudioCue('success');
          setCurrentStep('COMPLETE');
          setToastAlert({
            message: `📦 Box level completed for ${activeIsbn}! Shot 1 & 2 saved. PC 3–7 can now capture book shots.`,
            type: 'info'
          });
        } else {
          setCurrentStep(!updatedShots[1] ? 'CAPTURE_SHOT_1' : 'CAPTURE_SHOT_2');
        }
        fetchBoxesList();
      } else if (stationRole === 'book_level') {
        let nextBookShot = 3;
        for (let s = 3; s <= 7; s++) {
          if (!updatedShots[s]) {
            nextBookShot = s;
            break;
          }
        }
        if (updatedShots[3] && updatedShots[4] && updatedShots[5] && updatedShots[6] && updatedShots[7]) {
          if (updatedShots[1] && updatedShots[2]) {
            setCurrentStep('COMPLETE');
            playAudioCue('success');
          } else {
            setCurrentStep('COMPLETE');
            playAudioCue('success');
            setToastAlert({
              message: `📖 Book level completed (Shots 3–7 saved)!`,
              type: 'info'
            });
          }
        } else {
          setCurrentStep(`CAPTURE_SHOT_${nextBookShot}` as CaptureStep);
        }
      } else {
        setCurrentStep(data.currentStep as CaptureStep);
      }

      if (data.metadata) {
        setMetadata(data.metadata);
      }

      // Detect if ALL 7 required images (Box A, Box B, and Shots 3-7) are present before uploading to S3
      const hasAllBookPhotos = Boolean(
        updatedShots[3] && updatedShots[4] && updatedShots[5] && updatedShots[6] && updatedShots[7]
      );
      const hasAll7Photos = Boolean(updatedShots[1] && updatedShots[2] && hasAllBookPhotos);

      // DIRECT S3 TRANSMISSION: Only upload when all 7/7 shots are present (never upload partial 2/7, 5/7, or 6/7 folders)
      if (hasAll7Photos && activeIsbn) {
        console.log(`[S3 Direct Sync] Finished capturing all 7/7 images for ${activeIsbn}. Sending directly to S3...`);
        fetch('/api/s3/upload-isbn', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isbn: activeIsbn, client: activeClient })
        }).then(async (res) => {
          const s3Data = await res.json();
          if (res.ok && s3Data.success) {
            setToastAlert({
              type: 'success',
              message: `☁️ Verification complete! All pictures for ${activeIsbn} directly sent to S3 (${s3Data.uploadedFiles?.length || 'all'} files synced).`
            });
            fetchStatus();
          } else {
            console.warn('[S3 Direct Sync] Server response:', s3Data);
          }
        }).catch(err => {
          console.error('[S3 Direct Sync] Error sending to S3:', err);
        });
      }

      fetchStatus();
    } catch (err: any) {
      setToastAlert({
        message: err.message || 'Failed to upload photo',
        type: 'error'
      });
      playAudioCue('error');
    } finally {
      setIsCapturing(false);
      setBlurWarning(null);
      if (pendingNextRef.current) {
        pendingNextRef.current = false;
        setTimeout(() => handleNextJournal(), 60);
      }
    }
  };

  // Handle Photo Capture
  const handleCapturePhoto = async () => {
    if (!activeIsbn || isCapturing) return;
    if (!currentStep.startsWith('CAPTURE_SHOT_')) return;

    const shotNumber = parseInt(currentStep.replace('CAPTURE_SHOT_', ''), 10);
    const shotDef = SHOT_DEFINITIONS[shotNumber - 1];

    const watermarkConfig = systemConfig?.watermarkEnabled !== false ? {
      isbn: activeIsbn,
      username: currentUser?.username || '',
      stationName: systemConfig?.watermarkStation || 'Station-01',
      shotLabel: `Shot ${shotNumber}: ${shotDef.label} (${shotDef.scope === 'box_level' ? 'Box Level' : 'Book Level'})`,
      timestamp: new Date().toLocaleString()
    } : null;

    setIsCapturing(true);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const result = await captureSnapshot({
      quality: systemConfig?.imageQuality ?? 1,
      watermark: watermarkConfig,
      captureMode,
      adjustments: imageAdjustments
    });

    if (!result) {
      setIsCapturing(false);
      setToastAlert({
        message: 'Could not capture frame from camera stream.',
        type: 'error'
      });
      return;
    }

    playAudioCue('shutter');

    if (result.isBlurry && systemConfig?.blurCheckEnabled !== false) {
      setIsCapturing(false);
      setBlurWarning({
        shotNumber,
        base64Data: result.base64Data,
        sharpnessScore: result.sharpnessScore
      });
      return;
    }

    await commitSaveShot(shotNumber, result.base64Data, result.sharpnessScore);
  };

  // Retake a specific shot (1 to 7)
  const handleRetakeShot = (shotNumber: number) => {
    playAudioCue('click');
    setCurrentStep(`CAPTURE_SHOT_${shotNumber}` as CaptureStep);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Cancel active retake without replacing existing photo
  const handleCancelRetake = () => {
    if (!currentStep.startsWith('CAPTURE_SHOT_')) return;
    const shotNumber = parseInt(currentStep.replace('CAPTURE_SHOT_', ''), 10);
    if (!shots[shotNumber]) return;

    playAudioCue('click');

    // Find next uncaptured shot for current station role
    let nextStep: CaptureStep = 'COMPLETE';
    if (stationRole === 'box_level') {
      if (!shots[1]) nextStep = 'CAPTURE_SHOT_1';
      else if (!shots[2]) nextStep = 'CAPTURE_SHOT_2';
      else nextStep = 'COMPLETE';
    } else if (stationRole === 'box_spine') {
      const missing = (BOX_SPINE_SHOTS as readonly number[]).filter(s => !shots[s]);
      if (missing.length > 0) nextStep = `CAPTURE_SHOT_${missing[0]}` as CaptureStep;
      else nextStep = 'COMPLETE';
    } else if (stationRole === 'book_level') {
      let found = false;
      for (let s = 3; s <= 7; s++) {
        if (!shots[s]) {
          nextStep = `CAPTURE_SHOT_${s}` as CaptureStep;
          found = true;
          break;
        }
      }
      if (!found) nextStep = 'COMPLETE';
    } else {
      let found = false;
      for (let s = 1; s <= 7; s++) {
        if (!shots[s]) {
          nextStep = `CAPTURE_SHOT_${s}` as CaptureStep;
          found = true;
          break;
        }
      }
      if (!found) nextStep = 'COMPLETE';
    }

    setCurrentStep(nextStep);
    setToastAlert({
      message: `Retake cancelled for Shot ${shotNumber} (${SHOT_DEFINITIONS[shotNumber - 1]?.label || ''}). Existing photo kept.`,
      type: 'info'
    });
  };

  // Undo last capture or restore previous photo after accidental retake
  const handleUndoShot = async (targetShotNumber?: number) => {
    if (!activeIsbn || isCapturing) return;

    let sNum = targetShotNumber;
    let lastAction: UndoHistoryAction | undefined;

    if (!sNum) {
      if (undoHistory.length > 0) {
        lastAction = undoHistory[undoHistory.length - 1];
        sNum = lastAction.shotNumber;
      } else {
        // Fallback: detect most recently captured or active shot
        if (currentStep.startsWith('CAPTURE_SHOT_')) {
          const curr = parseInt(currentStep.replace('CAPTURE_SHOT_', ''), 10);
          if (shots[curr]) {
            sNum = curr;
          } else {
            for (let s = curr - 1; s >= 1; s--) {
              if (shots[s]) { sNum = s; break; }
            }
          }
        } else if (currentStep === 'COMPLETE') {
          for (let s = 7; s >= 1; s--) {
            if (shots[s]) { sNum = s; break; }
          }
        }
      }
    }

    if (!sNum) {
      setToastAlert({
        message: 'No photo available to undo.',
        type: 'info'
      });
      return;
    }

    const shotDef = SHOT_DEFINITIONS[sNum - 1];
    playAudioCue('click');

    try {
      const res = await fetchWithRetry('/api/capture/undo-shot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isbn: activeIsbn,
          shotNumber: sNum
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to undo shot');
      }

      // Update frontend shots
      if (data.shots?.[sNum]) {
        setShots(prev => ({
          ...prev,
          [sNum]: data.shots[sNum]
        }));
        setToastAlert({
          message: data.message || `↺ Restored previous photo for Shot ${sNum} (${shotDef?.label || ''}).`,
          type: 'info'
        });
      } else if (data.restoredShotInfo) {
        setShots(prev => ({
          ...prev,
          [sNum]: data.restoredShotInfo
        }));
        setToastAlert({
          message: data.message || `↺ Restored real box photo for Shot ${sNum} (${shotDef?.label || ''}).`,
          type: 'info'
        });
      } else {
        setShots(prev => ({
          ...prev,
          [sNum]: null
        }));
        setToastAlert({
          message: data.message || `↺ Shot ${sNum} (${shotDef?.label || ''}) undone. Ready to capture again.`,
          type: 'info'
        });
      }

      if (data.metadata) {
        setMetadata(data.metadata);
      }

      if (data.currentStep) {
        setCurrentStep(data.currentStep as CaptureStep);
      } else {
        setCurrentStep(`CAPTURE_SHOT_${sNum}` as CaptureStep);
      }

      // Pop from undo history stack
      setUndoHistory(prev => prev.slice(0, -1));
      fetchStatus();
    } catch (err: any) {
      console.error('Undo error:', err);
      setToastAlert({
        message: err.message || 'Failed to undo shot',
        type: 'error'
      });
      playAudioCue('error');
    }
  };

  // Incomplete shots warning (Validation 4.1)
  const handleIncompleteWarning = () => {
    let captured = 0;
    for (let s = 1; s <= 7; s++) {
      if (shots[s]) captured++;
    }
    const locStr = lotNumber || boxNumber ? `[Lot: ${lotNumber || 'N/A'}${boxNumber ? ` • Box: ${boxNumber}` : ''}] ` : '';
    setToastAlert({
      message: `${locStr}Verification pictures for ISBN ${activeIsbn} are incomplete (${captured} of 7 shots). You cannot proceed to the next book until all 7 shots are taken.`,
      type: 'error'
    });
    playAudioCue('error');
  };

  // Convert current session to multi-part (_Part1)
  const handleConvertToParts = async (totalCount: number = 3) => {
    if (!activeIsbn) return;
    try {
      const res = await fetch('/api/capture/convert-to-parts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isbn: activeIsbn, totalParts: totalCount })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to convert to multi-part');
      setToastAlert({
        message: `📚 Successfully set ${data.baseIsbn} as Multi-Part Set (${totalCount} Parts). Files labeled with _Part1.`,
        type: 'success'
      });
      playAudioCue('success');
      setShowMultiPartModal(false);
      await handleProcessIsbn(data.baseIsbn, false, `${data.baseIsbn}_Part1`, 1, false, totalCount);
    } catch (e: any) {
      setToastAlert({ message: e.message || 'Error converting to multi-part', type: 'error' });
      playAudioCue('error');
    }
  };

  const handleRemovePart = async (partNum: number, shotsCount: number = 0) => {
    if (!activeIsbn || partNum < 2) return;
    const baseIsbnOnly = activeIsbn.replace(/(_Copy\d+|_Part\d+)+$/i, '');
    const confirmMsg = shotsCount > 0
      ? `Remove Part ${partNum} from ${baseIsbnOnly}?\n\nThis will delete its ${shotsCount} captured photo(s) from local storage and S3.`
      : `Remove excess Part ${partNum} from ${baseIsbnOnly}?`;
    if (!window.confirm(confirmMsg)) return;

    try {
      const targetTotal = Math.max(1, partNum - 1);
      const res = await fetch('/api/capture/remove-part', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isbn: baseIsbnOnly,
          partNumber: partNum,
          totalParts: targetTotal
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to remove part');

      const updatedTotal = data.totalParts || targetTotal;
      setTotalParts(updatedTotal);
      setExistingParts(data.existingParts || []);
      setToastAlert({
        message: `Removed Part ${partNum}. Book set now has ${updatedTotal} part${updatedTotal === 1 ? '' : 's'}.`,
        type: 'success'
      });
      playAudioCue('success');

      if (activePartNumber === partNum) {
        const fallbackPart = Math.max(1, partNum - 1);
        await handleProcessIsbn(baseIsbnOnly, false, `${baseIsbnOnly}_Part${fallbackPart}`, fallbackPart, false, updatedTotal);
      }
    } catch (e: any) {
      setToastAlert({ message: e.message || 'Error removing part', type: 'error' });
      playAudioCue('error');
    }
  };

  // Close current active session without deleting saved local files
  const handleCloseSession = async () => {
    playAudioCue('click');
    try {
      await fetch('/api/session/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lotNumber, boxNumber })
      });
    } catch (e) {
      console.error('Close session error:', e);
    }
    setActiveIsbn('');
    setIsbnInput('');
    setLotNumber('');
    setBoxNumber('');
    setActiveBoxSummary(null);
    setShots({ 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null });
    setUndoHistory([]);
    setMetadata(null);
    setBookDetails(null);
    setToastAlert(null);
    setDuplicateModal(null);
    setBlurWarning(null);
    setActivePartNumber(null);
    setExistingParts([]);
    setCurrentStep('SCAN_ISBN');
    fetchStatus();
  };

  // Reset to next journal (1-click immediate reset)
  const handleNextJournal = () => {
    const isSessionComplete = currentStep === 'COMPLETE' || currentStepRef.current === 'COMPLETE';
    const role = stationRoleRef.current || stationRole;
    const currentShots = shotsRef.current || shots;

    // Only enforce incomplete warning if session is not yet completed
    if (!isSessionComplete) {
      let captured = 0;
      for (let s = 1; s <= 7; s++) {
        if (currentShots[s]) captured++;
      }

      if (role === 'box_level') {
        if (!currentShots[1] || !currentShots[2]) {
          setToastAlert({
            message: `Please capture both Shot 1 (Box A) and Shot 2 (Box B) before proceeding on PC 1.`,
            type: 'error'
          });
          playAudioCue('error');
          return;
        }
      } else if (role === 'box_spine') {
        const missing = (BOX_SPINE_SHOTS as readonly number[]).filter(s => !currentShots[s]);
        if (missing.length > 0) {
          setToastAlert({
            message: `Please capture all required shots (1. Box A, 2. Box B, 4. Spine) before proceeding. Missing: Shot(s) ${missing.join(', ')}.`,
            type: 'error'
          });
          playAudioCue('error');
          return;
        }
      } else if (role === 'book_level') {
        if (!currentShots[3] || !currentShots[4] || !currentShots[5] || !currentShots[6] || !currentShots[7]) {
          handleIncompleteWarning();
          return;
        }
      } else {
        const hasAllBookShots = Boolean(currentShots[3] && currentShots[4] && currentShots[5] && currentShots[6] && currentShots[7]);
        if (captured < 7 && !hasAllBookShots) {
          handleIncompleteWarning();
          return;
        }
      }
    }

    // Automatically trigger S3 upload in background ONLY IF all 7/7 verification photos exist
    const curIsbn = activeIsbnRef.current || activeIsbn;
    const hasAll7ForNext = Boolean(
      currentShots[1] && currentShots[2] && currentShots[3] && currentShots[4] && currentShots[5] && currentShots[6] && currentShots[7]
    );
    if (curIsbn && isSessionComplete && hasAll7ForNext) {
      fetch('/api/s3/upload-isbn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isbn: curIsbn, client: activeClient })
      }).catch(err => console.error('[S3 Upload on Next] Error:', err));
    }

    playAudioCue('click');

    setActiveIsbn('');
    setIsbnInput('');
    if (isbnInputRef.current) {
      isbnInputRef.current.value = '';
      isbnInputRef.current.blur();
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setLotNumber('');
    setBoxNumber('');
    setActiveBoxSummary(null);
    setShots({ 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null });
    setUndoHistory([]);
    setMetadata(null);
    setBookDetails(null);
    setToastAlert(null);
    setDuplicateModal(null);
    setBlurWarning(null);
    setActivePartNumber(null);
    setExistingParts([]);
    setIsCapturing(false);
    setCurrentStep('SCAN_ISBN');
    fetchStatus();
  };

  // Open Explorer
  const handleOpenExplorer = async (targetIsbn?: string) => {
    try {
      await fetch('/api/system/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isbn: targetIsbn || activeIsbn || '' })
      });
    } catch (e) {
      console.error('Explorer error:', e);
    }
  };

  // Download ZIP
  const handleDownloadZip = (targetIsbn: string | string[]) => {
    if (!targetIsbn || (Array.isArray(targetIsbn) && targetIsbn.length === 0)) return;

    if (typeof targetIsbn === 'string') {
      window.location.href = `/api/capture/zip/${encodeURIComponent(targetIsbn)}`;
      return;
    }

    void (async () => {
      try {
        const res = await fetch('/api/capture/zip-multiple', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isbns: targetIsbn })
        });

        if (!res.ok) {
          const data = await res.json().catch(() => null);
          throw new Error(data?.error || data?.message || 'Failed to create multi-ISBN ZIP');
        }

        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = `Verification_Selected_${targetIsbn.length}_ISBNs.zip`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(objectUrl);
      } catch (err) {
        alert(`ZIP download failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  };

  // Global Keyboard shortcuts: Spacebar/Enter to trigger shutter, Ctrl+Z / Z for Undo, Esc for Cancel Retake
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const isInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

      const step = currentStepRef.current;
      const currentShots = shotsRef.current;

      // 0. Shield against trailing Enter key sent by physical barcode scanner
      if (e.key === 'Enter') {
        if (Date.now() - lastBarcodeScanTimeRef.current < 800) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }

        const role = stationRoleRef.current;
        const curActiveIsbn = activeIsbnRef.current;
        const inputVal = (isbnInputRefValue.current || '').trim();

        // Do NOT treat session as finished while the user is actively retaking an existing shot
        const activeShotNum = step.startsWith('CAPTURE_SHOT_') ? parseInt(step.replace('CAPTURE_SHOT_', ''), 10) : null;
        const isActivelyRetaking = Boolean(activeShotNum && currentShots[activeShotNum]);

        // Check if the current station role has completed all required shots:
        const isBoxDone = role === 'box_level' && Boolean(currentShots[1] && currentShots[2]);
        const isBoxSpineDone = role === 'box_spine' && Boolean(currentShots[1] && currentShots[2] && currentShots[4]);
        const isBookDone = role === 'book_level' && Boolean(currentShots[3] && currentShots[4] && currentShots[5] && currentShots[6] && currentShots[7]);
        const isFullDone = Boolean(currentShots[1] && currentShots[2] && currentShots[3] && currentShots[4] && currentShots[5] && currentShots[6] && currentShots[7]);
        const hasAllBookShots = Boolean(currentShots[3] && currentShots[4] && currentShots[5] && currentShots[6] && currentShots[7]);

        const isSessionFinished = !isActivelyRetaking && (step === 'COMPLETE' || isBoxDone || isBoxSpineDone || isBookDone || (role === 'all_in_one' && (isFullDone || hasAllBookShots)));

        // If session is complete / ready for next journal: 1-press Enter proceeds immediately
        if (isSessionFinished) {
          e.preventDefault();
          e.stopPropagation();

          if (inputVal && inputVal !== curActiveIsbn) {
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
            handleProcessIsbn(inputVal);
            return;
          }

          if (isCapturingRef.current) {
            pendingNextRef.current = true;
            return;
          }

          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }

          handleNextJournal();
          return;
        }
      }

      // 1. Ctrl+Z or Cmd+Z -> Undo / Restore previous photo
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        e.stopPropagation();
        handleUndoShot();
        return;
      }

      // 2. Escape key -> Cancel retake if currently retaking an existing shot
      if (e.key === 'Escape' && step.startsWith('CAPTURE_SHOT_')) {
        const shotNum = parseInt(step.replace('CAPTURE_SHOT_', ''), 10);
        if (currentShots[shotNum]) {
          e.preventDefault();
          e.stopPropagation();
          handleCancelRetake();
          return;
        }
      }

      // 3. Single key 'z' or 'Z' -> Undo when hands are on keyboard and not in input
      if ((e.key === 'z' || e.key === 'Z') && !isInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        handleUndoShot();
        return;
      }

      // 4. Spacebar for camera shutter trigger during active capture
      if (e.code === 'Space' && step.startsWith('CAPTURE_SHOT_') && !isInput) {
        e.preventDefault();
        e.stopPropagation();
        if (!isCapturingRef.current) {
          handleCapturePhoto();
        }
        return;
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [handleCapturePhoto, handleUndoShot, handleCancelRetake]);

  // Count captured shots
  let totalCapturedShots = 0;
  for (let s = 1; s <= 7; s++) {
    if (shots[s]) totalCapturedShots++;
  }

  if (!currentUser) {
    return <AuthScreen onAuthenticated={handleAuthenticated} />;
  }

  return (
    <div className={`ambient-bg flex flex-col font-sans transition-colors duration-300 ${
      viewMode === 'S3_EXPLORER' ? 'h-screen overflow-hidden' : 'min-h-screen'
    }`}>
      
      {/* Top Navbar with LAN Peer & S3 Cloud Sync Status Indicators */}
      <Navbar
        viewMode={viewMode}
        setViewMode={setViewMode}
        stationRole={stationRole}
        setStationRole={setStationRole}
        systemStatus={systemStatus}
        manifestItemCount={manifestCount}
        activeClient={activeClient}
        onSelectClient={handleSelectClient}
        onOpenQuickSearch={() => setQuickSearchOpen(true)}
        onOpenManifestModal={() => setManifestModalOpen(true)}
        onOpenSettings={() => setSettingsModalOpen(true)}
        onOpenMobilePairing={() => setMobilePairingOpen(true)}
        onOpenStorageFolder={() => handleOpenExplorer()}
        currentUser={currentUser}
        pendingApprovalCount={pendingApprovalCount}
        onOpenUserManagement={() => setUserManagementOpen(true)}
        onLogout={handleLogout}
      />

      {/* Main Container */}
      <main className={`flex-1 w-full mx-auto relative ${
        viewMode === 'S3_EXPLORER'
          ? 'max-w-full px-2 sm:px-4 py-2 min-h-0 h-[calc(100vh-4rem)] overflow-hidden flex flex-col'
          : 'max-w-[1700px] px-4 sm:px-6 lg:px-8 py-6 flex flex-col gap-6'
      }`}>
        
        {/* Floating Toast Notification (Bottom Right) */}
        {toastAlert && (
          <div className="fixed bottom-6 right-6 z-[99999] max-w-md w-full animate-slide-up pointer-events-auto">
            <div className={`p-4 rounded-2xl shadow-2xl flex items-start space-x-3 border transition-all duration-300 ${
              toastAlert.type === 'error'
                ? 'bg-rose-600 text-white border-rose-400/60 shadow-rose-950/40 ring-1 ring-rose-400/40'
                : toastAlert.type === 'warning'
                ? 'bg-amber-600 text-white border-amber-400/60 shadow-amber-950/40 ring-1 ring-amber-400/40'
                : 'bg-emerald-600 text-white border-emerald-400/60 shadow-emerald-950/40 ring-1 ring-emerald-400/40'
            }`}>
              <div className="p-1.5 rounded-xl bg-white/20 shrink-0 mt-0.5 shadow-inner">
                {toastAlert.type === 'error' || toastAlert.type === 'warning' ? (
                  <AlertTriangle className="w-5 h-5 text-white" />
                ) : (
                  <CheckCircle2 className="w-5 h-5 text-white" />
                )}
              </div>
              <div className="flex-1 text-xs font-bold leading-relaxed">
                {toastAlert.message}
              </div>
              <button
                onClick={() => setToastAlert(null)}
                className="p-1 text-white/80 hover:text-white rounded-lg hover:bg-white/20 transition-colors shrink-0 cursor-pointer"
                title="Dismiss"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* Conditional Rendering: Capture Mode vs Search & View vs S3 Cloud Explorer */}
        {viewMode === 'S3_EXPLORER' ? (
          <div key="s3-explorer-panel" className="w-full flex-1 flex flex-col min-h-0 h-full overflow-hidden animate-page-transition">
            <S3CloudExplorer
              activeClient={activeClient}
              currentLot={lotNumber}
              onOpenCaptureForIsbn={(isbn) => {
                setViewMode('CAPTURE');
                handleProcessIsbn(isbn);
              }}
            />
          </div>
        ) : viewMode === 'SEARCH_VIEW' ? (
          <div key="search-view-panel" className="w-full animate-page-transition">
            <SearchViewCatalog
              onSelectIsbnForCapture={(isbn) => {
                setViewMode('CAPTURE');
                handleProcessIsbn(isbn);
              }}
              onOpenExplorer={handleOpenExplorer}
              onDownloadZip={handleDownloadZip}
              activeClient={activeClient}
            />
          </div>
        ) : (
          /* Capture Workflow with smooth page transition and role transition */
          <div className="w-full space-y-6 animate-page-transition">
            
            {/* Card 1: Receiving & Verification Setup */}
            <div className={`rounded-2xl p-6 space-y-4 transition-all duration-300 dark:border-slate-800 ${
              (activeClient || '').toLowerCase() === 'jaguar'
                ? 'jaguar-card'
                : 'white-card'
            }`}>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                
                {/* Left: Icon, Title & Details */}
                <div className="flex items-start space-x-3.5">
                  <div className={`w-10 h-10 rounded-xl text-white flex items-center justify-center shadow-md shrink-0 mt-0.5 transition-all duration-300 ${
                    stationRole === 'box_level' 
                      ? 'bg-gradient-to-br from-blue-600 to-blue-700 shadow-blue-500/25' 
                      : stationRole === 'book_level'
                        ? 'bg-gradient-to-br from-indigo-600 to-indigo-700 shadow-indigo-500/25'
                        : stationRole === 'box_spine'
                          ? 'bg-gradient-to-br from-violet-600 to-purple-700 shadow-violet-500/25'
                          : 'bg-gradient-to-br from-emerald-600 to-teal-700 shadow-emerald-500/25'
                  }`}>
                    {stationRole === 'box_level' ? <Package className="w-5 h-5 animate-pulse" /> : stationRole === 'book_level' ? <Scan className="w-5 h-5 animate-pulse" /> : stationRole === 'box_spine' ? <Package className="w-5 h-5 animate-pulse" /> : <Layers className="w-5 h-5 animate-pulse" />}
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex items-center space-x-2">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-brand-700 dark:text-blue-400">
                        RECEIVING & VERIFICATION
                      </span>
                      <span className={`text-[10px] font-extrabold px-2.5 py-0.5 rounded-full border shadow-xs transition-all duration-300 ${
                        activeClient.toLowerCase() === 'jaguar'
                          ? 'bg-green-50 dark:bg-green-950/60 text-green-800 dark:text-green-300 border-green-300 dark:border-green-800 ring-2 ring-green-500/10'
                          : 'bg-blue-50 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 border-blue-300 dark:border-blue-800 ring-2 ring-blue-500/10 keep-mustang-blue'
                      }`}>
                        {activeClient.toLowerCase() === 'jaguar' ? '🐆 Client: Jaguar' : '🐎 Client: Mustang'}
                      </span>
                      <span className={`text-[10px] font-extrabold px-2.5 py-0.5 rounded-full border shadow-xs transition-all duration-300 ${
                        stationRole === 'box_level' 
                          ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 border-blue-300 dark:border-blue-800 ring-2 ring-blue-500/10'
                          : stationRole === 'book_level'
                            ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-800 dark:text-indigo-300 border-indigo-300 dark:border-indigo-800 ring-2 ring-indigo-500/10'
                            : stationRole === 'box_spine'
                              ? 'bg-violet-50 dark:bg-violet-950/60 text-violet-800 dark:text-violet-300 border-violet-300 dark:border-violet-800 ring-2 ring-violet-500/10'
                              : 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 ring-2 ring-emerald-500/10'
                      }`}>
                        {stationRole === 'box_level'
                          ? `📦 ${systemConfig?.stationName || 'Box Station'} (Box A & B: Shots 1-2)`
                          : stationRole === 'book_level'
                            ? `📖 ${systemConfig?.stationName || 'Book Station'} (Individual: Shots 3-7)`
                            : stationRole === 'box_spine'
                              ? '📦🔖 Station: Box + Spine (1, 2, 4)'
                              : '⚡ Full Station (Box + Books)'}
                      </span>
                    </div>
                    <h3 className="text-base font-extrabold text-slate-900 dark:text-white transition-all duration-300">
                      {stationRole === 'box_level' 
                        ? 'Box Station (PC 1 & PC 2): Select or Scan Box to Photograph (Shot 1: Box A & Shot 2: Box B)' 
                        : stationRole === 'book_level'
                          ? 'Book Station (PC 3–PC 7): Scan Individual Journal (Shots 3 to 7)'
                          : stationRole === 'box_spine'
                            ? 'Box + Spine Capture: Photograph Box A, Box B, and Spine only'
                            : 'Full Station: Complete Verification (Shots 1 to 7)'}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 transition-all duration-300">
                      {stationRole === 'box_level'
                        ? 'Photograph Box A and Box B once. All Book Stations (PC 3–PC 7) will automatically inherit these box photos over LAN.'
                        : stationRole === 'book_level'
                          ? 'Box A & Box B photos from PC 1 / PC 2 are automatically inherited. Capture Shots 3 to 7 and upload directly to S3.'
                          : stationRole === 'box_spine'
                            ? 'Quick verification sequence: Captures Shot 1 (Box A), Shot 2 (Box B), and Shot 4 (Spine). Shots 3, 5, 6, and 7 are skipped.'
                            : 'Performs complete Box + Book verification (Shots 1 to 7) on a single workstation.'}
                    </p>
                  </div>
                </div>

                {/* Right: Manifest Status Indicator & Box Stats */}
                <div className="flex flex-wrap items-center gap-2">
                  {boxesList.length > 0 && (
                    <span className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold bg-blue-50 dark:bg-slate-800 text-blue-800 dark:text-blue-300 border border-blue-200 dark:border-slate-700 shadow-xs">
                      <Package className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>{boxesList.length} Boxes Detected</span>
                    </span>
                  )}
                  {manifestCount > 0 && (
                    <button
                      onClick={() => setManifestModalOpen(true)}
                      className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/40 dark:to-teal-950/30 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 shadow-xs hover:bg-emerald-100 transition-colors cursor-pointer"
                      title="View Active Manifest"
                    >
                      <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                      <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span>Manifest Active ({clientManifestCount} {activeClient} items{manifestCount !== clientManifestCount ? ` • ${manifestCount} total` : ''})</span>
                    </button>
                  )}
                </div>

              </div>

              {/* PC 1 Dedicated Box Selector Bar */}
              {stationRole === 'box_level' && boxesList.length > 0 && (
                <div className="p-3 bg-blue-50/70 dark:bg-slate-800/80 border border-blue-200/80 dark:border-slate-700 rounded-2xl flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <div className="flex items-center space-x-2 text-xs font-bold text-brand-800 dark:text-blue-300 shrink-0">
                    <Package className="w-4 h-4 text-brand-600 dark:text-blue-400" />
                    <span>Quick Select Box:</span>
                  </div>
                  <select
                    value={boxNumber ? `${lotNumber}__${boxNumber}` : ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) return;
                      const [l, b] = val.split('__');
                      handleSelectBox(l, b);
                    }}
                    className="flex-1 bg-white dark:bg-slate-900 text-slate-800 dark:text-white font-medium text-xs rounded-xl px-3 py-2 border border-blue-300 dark:border-slate-700 outline-none focus:ring-2 focus:ring-brand-500 cursor-pointer shadow-xs"
                  >
                    <option value="">-- Choose a Box from Manifest ({boxesList.length} boxes available) --</option>
                    {boxesList.map((b) => (
                      <option key={b.boxKey} value={`${b.lotNumber}__${b.boxNumber}`}>
                        📦 Box {b.boxNumber} ({b.totalBooks} books {b.isS3FullyVerified ? '• 🟢 100% S3 Confirmed ✓' : (b.s3VerifiedBooks && b.s3VerifiedBooks > 0) ? `• 🟡 ${b.s3VerifiedBooks}/${b.totalBooks} S3 Synced` : b.completedBooks > 0 ? `• ${b.completedBooks} verified` : ''}) - Lot: {b.lotNumber} {b.hasBoxShot && b.hasUnboxShot ? '✓ (Photos Done)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const val = isbnInput.trim();
                  if (val) {
                    isbnInputRef.current?.blur();
                    if (document.activeElement instanceof HTMLElement) {
                      document.activeElement.blur();
                    }
                    handleProcessIsbn(val);
                    return;
                  }
                  handleNextJournal();
                }}
                className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 pt-1"
              >
                {/* Lot Number (Read-Only / Auto from Manifest) */}
                <div className="sm:w-44 shrink-0">
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-brand-600 dark:text-blue-400 mb-1 flex items-center justify-between">
                    <span>LOT NUMBER</span>
                    <span className="text-[9px] font-medium text-slate-400">Auto</span>
                  </label>
                  <div className="relative flex items-center">
                    <input
                      type="text"
                      value={lotNumber || ''}
                      readOnly
                      placeholder="Auto (Manifest)"
                      title="Lot Number is automatically loaded from your uploaded manifest"
                      className="w-full pl-4 pr-8 py-2.5 text-xs font-bold font-mono text-brand-900 dark:text-blue-300 bg-blue-50/50 dark:bg-blue-950/40 border border-blue-200/70 dark:border-blue-900/50 rounded-full outline-none cursor-not-allowed placeholder:text-slate-400 placeholder:font-normal select-all shadow-inner"
                    />
                    <Lock className="w-3.5 h-3.5 text-brand-400 absolute right-3 pointer-events-none" />
                  </div>
                </div>

                {/* Box Number (Read-Only / Auto from Manifest) */}
                <div className="sm:w-44 shrink-0">
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-brand-600 dark:text-blue-400 mb-1 flex items-center justify-between">
                    <span>BOX NUMBER</span>
                    <span className="text-[9px] font-medium text-slate-400">Auto</span>
                  </label>
                  <div className="relative flex items-center">
                    <input
                      type="text"
                      value={boxNumber || ''}
                      readOnly
                      placeholder="Auto (Manifest)"
                      title="Box Number is automatically loaded from your uploaded manifest"
                      className="w-full pl-4 pr-8 py-2.5 text-xs font-bold font-mono text-indigo-900 dark:text-indigo-300 bg-indigo-50/50 dark:bg-indigo-950/40 border border-indigo-200/70 dark:border-indigo-900/50 rounded-full outline-none cursor-not-allowed placeholder:text-slate-400 placeholder:font-normal select-all shadow-inner"
                    />
                    <Lock className="w-3.5 h-3.5 text-indigo-400 absolute right-3 pointer-events-none" />
                  </div>
                </div>

                {/* ISBN Scan Input */}
                <div className="flex-1">
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-brand-600 dark:text-blue-400 mb-1">
                    {stationRole === 'box_level' ? 'SCAN ANY ISBN IN BOX OR TYPE BOX' : 'JOURNAL ISBN / BARCODE'}
                  </label>
                  <div className="relative">
                    <Barcode className="w-4 h-4 text-brand-500 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      ref={isbnInputRef}
                      type="text"
                      value={isbnInput}
                      onFocus={(e) => e.target.select()}
                      onClick={(e) => (e.target as HTMLInputElement).select()}
                      onChange={(e) => {
                        let val = e.target.value;
                        // Clean input value without interfering with manual typing of ISBNs, ISSNs or box numbers
                        val = val.replace(/[^0-9A-Za-z\-_/ ]/g, '');
                        setIsbnInput(val);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          const val = isbnInput.trim();
                          if (val) {
                            isbnInputRef.current?.blur();
                            if (document.activeElement instanceof HTMLElement) {
                              document.activeElement.blur();
                            }
                            handleProcessIsbn(val);
                            return;
                          }
                          handleNextJournal();
                        }
                      }}
                      placeholder={stationRole === 'box_level' ? "Scan any book barcode from box to auto-select box..." : "Scan barcode or type ISBN (e.g. 9780132350884)..."}
                      className="w-full pl-10 pr-24 py-2.5 text-xs font-mono text-slate-900 dark:text-white input-smooth rounded-full outline-none placeholder:text-slate-400"
                    />
                    {isbnInput && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsbnInput('');
                          isbnInputRef.current?.focus();
                        }}
                        className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-md transition-colors cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Start Verification Button */}
                <div className="sm:self-end shrink-0">
                  <button
                    type="submit"
                    className="w-full sm:w-auto inline-flex items-center justify-center space-x-2 px-8 py-2.5 rounded-full font-bold text-xs text-white btn-primary-gradient cursor-pointer active:scale-95 shadow-md shadow-brand-500/20"
                  >
                    <Scan className="w-4 h-4" />
                    <span>Start Verification</span>
                  </button>
                </div>
              </form>

              {/* Bibliographic Info Row & Auto-Matched Lot/Box if ISBN is Active */}
              {activeIsbn && (
                <>
                <div className="pt-3 border-t border-blue-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {/* Auto-detected Lot and Box Badges */}
                    {lotNumber && (
                      <span className="inline-flex items-center gap-1 font-bold text-brand-800 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 px-2.5 py-0.5 rounded-lg shadow-xs font-mono">
                        {lotNumber}
                      </span>
                    )}
                    {boxNumber && (
                      <span className="inline-flex items-center gap-1 font-bold text-indigo-800 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 px-2.5 py-0.5 rounded-lg shadow-xs font-mono">
                        Box: {boxNumber}
                      </span>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 text-slate-700 dark:text-slate-300">
                      <BookOpen className="w-4 h-4 text-brand-700 dark:text-blue-400 shrink-0" />
                      {isLookingUpMeta ? (
                        <span className="text-slate-500 dark:text-slate-400 animate-pulse">Looking up journal details...</span>
                      ) : bookDetails?.title ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-slate-800 dark:text-white">
                            {bookDetails.title} {bookDetails.authors ? `— ${bookDetails.authors}` : ''}
                          </span>
                          {bookDetails.volume && (
                            <span className="px-1.5 py-0.2 rounded bg-blue-50 dark:bg-blue-950/80 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 text-[10px] font-semibold">
                              Vol: {bookDetails.volume}
                            </span>
                          )}
                          {bookDetails.issues && (
                            <span className="px-1.5 py-0.2 rounded bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 text-[10px] font-semibold">
                              Issue: {bookDetails.issues}
                            </span>
                          )}
                          {bookDetails.publishYear && (
                            <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-[10px] font-semibold">
                              {bookDetails.publishYear}
                            </span>
                          )}
                          {bookDetails.printIssn && (
                            <span className="px-1.5 py-0.2 rounded bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[10px] font-mono font-semibold">
                              ISSN: {bookDetails.printIssn}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-slate-500 dark:text-slate-400 font-mono">Target: {activeIsbn}</span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center space-x-3 shrink-0">
                    <button
                      onClick={() => setShowMultiPartModal(true)}
                      className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline flex items-center space-x-1 shrink-0 cursor-pointer"
                      title="Configure multi-part sets (e.g. 3 parts in 1 ISBN)"
                    >
                      <Layers className="w-3.5 h-3.5 text-indigo-500" />
                      <span>{activePartNumber ? `Part ${activePartNumber} of ${totalParts || 3}` : 'Multi-Part (Book Set)'}</span>
                    </button>

                    <button
                      onClick={() => handleProcessIsbn(activeIsbn, true)}
                      className="text-[11px] font-bold text-brand-700 dark:text-blue-400 hover:underline flex items-center space-x-1 shrink-0 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      <span>Add Another Copy</span>
                    </button>
                  </div>
                </div>

                {/* Multi-Part Tab Bar */}
                {(activePartNumber !== null || existingParts.length > 0) && (
                  <div className="mt-2.5 pt-2 border-t border-slate-200/60 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 animate-fade-in">
                    <div className="flex items-center space-x-1.5 overflow-x-auto py-0.5">
                      <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mr-1 flex items-center gap-1">
                        <Layers className="w-3.5 h-3.5 text-indigo-500" />
                        <span>Parts:</span>
                      </span>
                      {(() => {
                        const displayCount = Math.max(totalParts || 3, existingParts.length);
                        return Array.from({ length: displayCount }, (_, i) => i + 1).map((pNum) => {
                          const partData = existingParts.find(p => p.partNumber === pNum);
                          const isActive = activePartNumber === pNum;
                          const isPartComplete = partData?.isComplete || (isActive && totalCapturedShots >= 7);
                          const pCount = isActive ? totalCapturedShots : (partData?.shotsCount || 0);
                          const canRemove = pNum > 1 && pNum === displayCount;

                          return (
                            <div
                              key={pNum}
                              className={`inline-flex items-center rounded-lg border transition-all ${
                                isActive
                                  ? 'bg-indigo-600 text-white border-indigo-700 shadow-sm ring-2 ring-indigo-300 dark:ring-indigo-800'
                                  : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-750'
                              }`}
                            >
                              <button
                                onClick={() => {
                                  const baseIsbnOnly = activeIsbn.replace(/(_Copy\d+|_Part\d+)+$/i, '');
                                  handleProcessIsbn(baseIsbnOnly, false, `${baseIsbnOnly}_Part${pNum}`, pNum, false, totalParts);
                                }}
                                className={`py-1 text-xs font-bold flex items-center space-x-1.5 cursor-pointer ${canRemove ? 'pl-3 pr-1.5' : 'px-3'}`}
                              >
                                <span>Part {pNum}</span>
                                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                                  isActive ? 'bg-indigo-700 text-indigo-100' : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-400'
                                }`}>
                                  {isPartComplete ? '7/7 ✓' : `${pCount}/7`}
                                </span>
                              </button>
                              {canRemove && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleRemovePart(pNum, pCount);
                                  }}
                                  className={`p-1 mr-1 rounded-md transition-colors cursor-pointer ${
                                    isActive
                                      ? 'text-indigo-200 hover:text-white hover:bg-indigo-700'
                                      : 'text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50'
                                  }`}
                                  title={`Remove excess Part ${pNum}`}
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          );
                        });
                      })()}

                      <button
                        onClick={() => {
                          const baseIsbnOnly = activeIsbn.replace(/(_Copy\d+|_Part\d+)+$/i, '');
                          const nextNum = Math.max(existingParts.length + 1, (totalParts || 3) + 1);
                          setTotalParts(nextNum);
                          handleProcessIsbn(baseIsbnOnly, false, `${baseIsbnOnly}_Part${nextNum}`, nextNum, true, nextNum);
                        }}
                        className="px-2 py-1 rounded-lg text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 border border-dashed border-indigo-300 dark:border-indigo-700 flex items-center space-x-1 cursor-pointer"
                        title="Add next part to this book set"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Add Part</span>
                      </button>
                    </div>

                    <div className="text-[11px] text-slate-500 font-mono">
                      Set Progress: {existingParts.filter(p => p.isComplete).length} of {Math.max(totalParts || 3, existingParts.length)} Parts Complete ({existingParts.reduce((acc, p) => acc + p.shotsCount, 0)}/{(Math.max(totalParts || 3, existingParts.length)) * 7} Photos)
                    </div>
                  </div>
                )}
                </>
              )}
            </div>

            {/* Next Part Prompt Banner when a part is completed */}
            {currentStep === 'COMPLETE' && activePartNumber !== null && totalParts && activePartNumber < totalParts && (
              <div className="p-3.5 bg-gradient-to-r from-indigo-600 to-purple-600 text-white rounded-2xl shadow-md flex items-center justify-between gap-3 animate-fade-in mb-4">
                <div className="flex items-center space-x-3">
                  <div className="w-9 h-9 rounded-xl bg-white/20 flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-5 h-5 text-emerald-300" />
                  </div>
                  <div>
                    <div className="font-bold text-sm">Part {activePartNumber} Complete (7 of 7 Shots)!</div>
                    <div className="text-xs text-indigo-100">Ready to photograph Part {activePartNumber + 1} of {totalParts}. Box shots will be automatically inherited.</div>
                  </div>
                </div>
                <button
                  onClick={() => {
                    const baseIsbnOnly = activeIsbn.replace(/(_Copy\d+|_Part\d+)+$/i, '');
                    const nextPart = (activePartNumber || 1) + 1;
                    handleProcessIsbn(baseIsbnOnly, false, `${baseIsbnOnly}_Part${nextPart}`, nextPart, false, totalParts);
                  }}
                  className="px-4 py-2 bg-white text-indigo-700 hover:bg-indigo-50 font-bold text-xs rounded-xl shadow cursor-pointer transition-transform hover:scale-105 shrink-0 flex items-center space-x-1.5"
                >
                  <span>Start Part {(activePartNumber || 1) + 1} of {totalParts}</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Step Progress Bar for 7 Shots */}
            <StepProgressBar
              currentStep={currentStep}
              isbn={activeIsbn}
              shotsCount={totalCapturedShots}
              stationRole={stationRole}
              boxShotsInherited={Boolean(shots[1] && shots[2] && (stationRole === 'book_level' || metadata?.shots?.[1]?.inheritedFromBox))}
              inheritedFromStation={shots[1]?.inheritedFromStation || shots[2]?.inheritedFromStation || metadata?.shots?.[1]?.inheritedFromStation || metadata?.shots?.[2]?.inheritedFromStation}
              shots={shots}
            />

            {/* Viewfinder & Review Card Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              
              {/* Left Column: Viewfinder (7 cols) */}
              <div className="lg:col-span-7 flex flex-col gap-4">
                <CameraViewfinder
                  videoRef={videoRef}
                  isStreaming={isStreaming}
                  cameraError={cameraError}
                  devices={devices}
                  selectedDeviceId={selectedDeviceId}
                  boxCameraDeviceId={boxCameraDeviceId}
                  bookCameraDeviceId={bookCameraDeviceId}
                  autoSwitchCamera={autoSwitchCamera}
                  onSwitchCamera={switchCamera}
                  onQuickSwitchCamera={quickSwitchCamera}
                  onToggleAutoSwitch={() => setAutoSwitchCamera(!autoSwitchCamera)}
                  onCapture={handleCapturePhoto}
                  onRetakeShot={handleRetakeShot}
                  onCancelRetake={handleCancelRetake}
                  canUndo={Boolean(activeIsbn && (undoHistory.length > 0 || Object.values(shots).some(Boolean)))}
                  onUndo={() => handleUndoShot()}
                  undoLabel={undoHistory.length > 0 ? `Shot ${undoHistory[undoHistory.length - 1].shotNumber}` : undefined}
                  currentStep={currentStep}
                  resolution={resolution}
                  isCapturing={isCapturing}
                  stationRole={stationRole}
                  isBoxLevelDone={Boolean(shots[1] && shots[2])}
                  hasBoxShots={Boolean(shots[1] && shots[2])}
                  shots={shots}
                  onNextJournal={handleNextJournal}
                  hasTorch={hasTorch}
                  isTorchOn={isTorchOn}
                  onToggleTorch={toggleTorch}
                  rotation={rotation}
                  flipHorizontal={flipHorizontal}
                  flipVertical={flipVertical}
                  zoomLevel={zoomLevel}
                  onZoomChange={setZoomLevel}
                  onZoomIn={zoomIn}
                  onZoomOut={zoomOut}
                  onResetZoom={resetZoom}
                  onRotate={rotateCamera}
                  onToggleFlipH={toggleFlipHorizontal}
                  onToggleFlipV={toggleFlipVertical}
                  onResetOrientation={resetOrientation}
                  onEnsureStream={ensureStreamPlaying}
                  onRetryCamera={retryCamera}
                  photoMaxResolution={photoMaxResolution}
                  lastCaptureInfo={lastCaptureInfo}
                  resolutionPreset={resolutionPreset}
                  captureMode={captureMode}
                  imageQuality={systemConfig?.imageQuality ?? 1}
                  imageAdjustments={imageAdjustments}
                  hardwareCapabilities={hardwareCapabilities}
                  hardwareSettings={hardwareSettings}
                  onResolutionPresetChange={(preset: CameraResolutionPreset) => {
                    setResolutionPreset(preset);
                    persistCameraConfigPatch({ cameraResolution: preset });
                  }}
                  onCaptureModeChange={(mode: CameraCaptureMode) => {
                    setCaptureMode(mode);
                    persistCameraConfigPatch({ cameraCaptureMode: mode });
                  }}
                  onImageQualityChange={(q: number) => {
                    persistCameraConfigPatch({ imageQuality: q }, 350);
                  }}
                  onImageAdjustmentsChange={(next: Partial<CameraImageAdjustments>) => {
                    const merged = { ...imageAdjustments, ...next };
                    setImageAdjustments(merged);
                    persistCameraConfigPatch({ cameraAdjustments: merged }, 350);
                  }}
                  onResetImageAdjustments={() => {
                    resetImageAdjustments();
                    persistCameraConfigPatch({ cameraAdjustments: { ...DEFAULT_CAMERA_ADJUSTMENTS } });
                  }}
                  onApplyHardwareSetting={applyHardwareSetting}
                  onResetHardwareSettings={resetHardwareSettings}
                />
              </div>

              {/* Right Column: 7-Shots Review Card (5 cols) */}
              <div className="lg:col-span-5 flex flex-col gap-4">
                {activeIsbn ? (
                  <ReviewCard
                    isbn={activeIsbn}
                    lotNumber={lotNumber}
                    boxNumber={boxNumber}
                    shots={shots}
                    metadata={metadata}
                    stationRole={stationRole}
                    boxSummary={activeBoxSummary}
                    currentStep={currentStep}
                    canUndo={Boolean(activeIsbn && (undoHistory.length > 0 || Object.values(shots).some(Boolean)))}
                    onUndoShot={handleUndoShot}
                    onRetakeShot={handleRetakeShot}
                    onCancelRetake={handleCancelRetake}
                    onOpenExplorer={handleOpenExplorer}
                    onDownloadZip={handleDownloadZip}
                    onNextJournal={handleNextJournal}
                    onCloseSession={handleCloseSession}
                    onIncompleteWarning={handleIncompleteWarning}
                  />
                ) : (
                  <div className="white-card rounded-2xl p-8 flex flex-col items-center justify-center text-center text-slate-400 min-h-[380px]">
                    <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-blue-50 to-indigo-100 text-brand-700 flex items-center justify-center mb-4 border border-blue-200/80 shadow-inner">
                      <ShieldCheck className="w-8 h-8 text-brand-600" />
                    </div>
                    <h3 className="font-extrabold text-base text-slate-800 mb-1">
                      Ready for Verification Capture
                    </h3>
                    <p className="text-xs text-slate-500 max-w-sm mb-4">
                      Scan an ISBN barcode to take all 7 required verification photos. Lot and Box numbers are automatically detected from the manifest.
                    </p>
                    <div className="space-y-1.5 text-left text-[11px] bg-gradient-to-b from-blue-50/60 to-indigo-50/40 p-3.5 rounded-xl border border-blue-100 font-medium text-slate-700 w-full max-w-sm shadow-sm">
                      <div className="font-bold text-brand-700 mb-1">7 Required Verification Shots:</div>
                      <div>1. 📦 Box A (Box Level)</div>
                      <div>2. 📦 Box B (Box Level)</div>
                      <div>3. 📖 Front Cover (Book Level)</div>
                      <div>4. 📖 Spine & Volume (Book Level)</div>
                      <div>5. 📖 Title Page & Authors (Book Level)</div>
                      <div>6. 📖 Front Matter (Edition / Copyright / ISSN)</div>
                      <div>7. 📖 Back of Journal (Back Cover / Barcode)</div>
                    </div>
                  </div>
                )}
              </div>

            </div>

          </div>
        )}

      </main>

      {/* Quick Search Modal (Ctrl+K) */}
      {quickSearchOpen && createPortal(
        <div 
          className="fixed inset-0 z-[99999] flex items-start justify-center pt-20 p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in"
          onClick={() => setQuickSearchOpen(false)}
        >
          <div 
            className="w-full max-w-xl modal-card rounded-2xl p-5 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="relative">
              <Search className="w-4 h-4 text-brand-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                ref={quickSearchInputRef}
                type="text"
                value={quickSearchText}
                onChange={(e) => setQuickSearchText(e.target.value)}
                placeholder="Type ISBN or Lot to search or jump to capture..."
                className="w-full pl-10 pr-4 py-2.5 text-sm input-smooth rounded-xl outline-none"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && quickSearchText.trim()) {
                    setQuickSearchOpen(false);
                    setViewMode('CAPTURE');
                    handleProcessIsbn(quickSearchText.trim());
                  }
                }}
              />
            </div>

            <div className="flex items-center justify-between text-xs text-slate-400 px-1">
              <span>Press <kbd className="font-mono bg-white px-2 py-0.5 rounded-md border border-slate-200 text-slate-600 font-semibold shadow-xs">Enter</kbd> to start verification</span>
              <button
                onClick={() => {
                  setQuickSearchOpen(false);
                  setViewMode('SEARCH_VIEW');
                }}
                className="text-brand-700 font-bold hover:underline cursor-pointer"
              >
                Browse Lots & Boxes &rarr;
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Multi-Part Book Set Modal */}
      {showMultiPartModal && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-sm animate-fade-in">
          <div className="bg-white dark:bg-slate-900 rounded-3xl max-w-md w-full shadow-2xl border border-slate-200 dark:border-slate-800 p-6 space-y-5">
            <div className="flex items-start justify-between">
              <div className="flex items-center space-x-3">
                <div className="w-10 h-10 rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 flex items-center justify-center">
                  <Layers className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                    Multi-Part Book Set
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    ISBN: <code className="font-mono font-bold text-indigo-600 dark:text-indigo-400">{activeIsbn ? activeIsbn.replace(/(_Copy\d+|_Part\d+)+$/i, '') : 'N/A'}</code>
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowMultiPartModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed bg-indigo-50/50 dark:bg-indigo-950/30 p-3.5 rounded-2xl border border-indigo-100 dark:border-indigo-900">
              When an ISBN contains more than 1 physical book (like Part 1, 2, and 3), all books are photographed under this ISBN (<b>7 shots per part = 21 pictures total</b>). File names will be formatted as <code className="font-mono bg-white dark:bg-slate-800 px-1 py-0.5 rounded text-indigo-700 dark:text-indigo-300">ISBN_front cover_Part1.jpg</code>, <code className="font-mono bg-white dark:bg-slate-800 px-1 py-0.5 rounded text-indigo-700 dark:text-indigo-300">_Part2</code>, etc.
            </div>

            {/* Total Parts Selector */}
            <div className="space-y-2">
              <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                Total Parts in This Book Set:
              </label>
              <div className="grid grid-cols-4 gap-2">
                {[2, 3, 4, 5].map(count => (
                  <button
                    key={count}
                    onClick={() => setTotalParts(count)}
                    className={`py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                      totalParts === count
                        ? 'bg-indigo-600 text-white border-indigo-700 shadow-sm'
                        : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {count} Parts ({count * 7} Photos)
                  </button>
                ))}
              </div>
            </div>

            {/* Convert or Switch Actions */}
            <div className="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
              {!activeIsbn.includes('_Part') && (
                <button
                  onClick={() => handleConvertToParts(totalParts || 3)}
                  className="w-full py-2.5 px-4 rounded-xl text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shadow-sm flex items-center justify-center space-x-2 cursor-pointer"
                >
                  <Layers className="w-4 h-4" />
                  <span>Convert Current Captures to Part 1 ({totalParts || 3} Parts)</span>
                </button>
              )}

              <div className="grid grid-cols-3 gap-2">
                {(() => {
                  const modalCount = Math.max(totalParts || 3, existingParts.length);
                  return Array.from({ length: modalCount }, (_, i) => i + 1).map(pNum => {
                    const baseIsbnOnly = activeIsbn.replace(/(_Copy\d+|_Part\d+)+$/i, '');
                    const isActive = activePartNumber === pNum;
                    const partData = existingParts.find(p => p.partNumber === pNum);
                    const pCount = isActive ? totalCapturedShots : (partData?.shotsCount || 0);
                    const canRemove = pNum > 1 && pNum === modalCount;
                    return (
                      <div
                        key={pNum}
                        className={`flex items-center rounded-xl border transition-colors ${
                          isActive
                            ? 'bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border-indigo-300'
                            : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <button
                          onClick={() => {
                            setShowMultiPartModal(false);
                            handleProcessIsbn(baseIsbnOnly, false, `${baseIsbnOnly}_Part${pNum}`, pNum, false, totalParts);
                          }}
                          className={`flex-1 py-2 text-xs font-bold cursor-pointer ${canRemove ? 'pl-2.5 pr-1 text-left' : 'px-3 text-center'}`}
                        >
                          {isActive ? `Part ${pNum} (Active)` : `Go to Part ${pNum}`}
                        </button>
                        {canRemove && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRemovePart(pNum, pCount);
                            }}
                            className="p-1.5 mr-1 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 transition-colors cursor-pointer"
                            title={`Remove excess Part ${pNum}`}
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  });
                })()}
              </div>
            </div>

            <button
              onClick={() => setShowMultiPartModal(false)}
              className="w-full py-2 text-xs font-semibold text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
            >
              Close
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* Duplicate Copy Modal */}
      {duplicateModal && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-md rounded-2xl modal-card p-6 space-y-4">
            <div className="flex items-center space-x-3">
              <div className="p-2.5 rounded-xl bg-purple-50 text-purple-700 border border-purple-200">
                <Layers className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  Existing Copy Detected
                </h3>
                <p className="text-xs text-slate-500">
                  ISBN: <span className="font-mono font-bold text-slate-800">{duplicateModal.baseIsbn}</span>
                </p>
              </div>
            </div>

            <p className="text-xs text-slate-600">
              This ISBN already has <b>{duplicateModal.existingCopies.length}</b> verified record(s). How would you like to proceed?
            </p>

            <div className="space-y-2">
              <button
                onClick={() => handleProcessIsbn(duplicateModal.baseIsbn, true)}
                className="w-full p-3 rounded-xl border border-blue-200 bg-gradient-to-r from-blue-50/70 to-indigo-50/50 hover:from-blue-100 hover:to-indigo-100 text-left flex items-center justify-between transition-colors cursor-pointer"
              >
                <div>
                  <div className="text-xs font-bold text-brand-700 flex items-center gap-1.5">
                    <Plus className="w-3.5 h-3.5" />
                    <span>Capture as New Copy (Copy #{duplicateModal.existingCopies.length + 1})</span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    Creates folder <code className="font-mono">{duplicateModal.baseIsbn}_Copy{duplicateModal.existingCopies.length + 1}</code>
                  </span>
                </div>
                <ArrowRight className="w-4 h-4 text-brand-700" />
              </button>

              <button
                onClick={() => {
                  const target = duplicateModal.existingCopies[0]?.identifier || duplicateModal.baseIsbn;
                  handleProcessIsbn(duplicateModal.baseIsbn, false, target);
                }}
                className="w-full p-3 rounded-xl border border-slate-200 bg-slate-50/80 hover:bg-slate-100 text-left flex items-center justify-between transition-colors cursor-pointer"
              >
                <div>
                  <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                    <Eye className="w-3.5 h-3.5 text-slate-500" />
                    <span>Review / Inspect Existing (Copy #1)</span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    Open existing proof records
                  </span>
                </div>
                <ArrowRight className="w-4 h-4 text-slate-400" />
              </button>
            </div>

            <div className="pt-2 flex justify-end">
              <button
                onClick={() => setDuplicateModal(null)}
                className="px-4 py-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Blur Sharpness Warning */}
      {blurWarning && createPortal(
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-slate-900/80 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-lg rounded-2xl modal-card p-6 space-y-4">
            <div className="flex items-center space-x-3">
              <div className="p-2.5 rounded-xl bg-amber-50 text-amber-600 border border-amber-200">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  Potential Blur / Low Sharpness
                </h3>
                <p className="text-xs text-slate-500">
                  Sharpness Score: {blurWarning.sharpnessScore.toFixed(1)} (Below recommended threshold)
                </p>
              </div>
            </div>

            <div className="aspect-[4/3] w-full rounded-xl overflow-hidden bg-black border border-slate-200 shadow-inner">
              <img src={blurWarning.base64Data} alt="Blur Preview" className="w-full h-full object-contain" />
            </div>

            <p className="text-xs text-slate-600">
              This photo may be blurry. Please ensure the book text is sharp and in focus before proceeding.
            </p>

            <div className="flex items-center justify-end space-x-2 pt-2">
              <button
                onClick={() => setBlurWarning(null)}
                className="px-4 py-2 text-xs font-bold text-slate-700 btn-secondary-gradient rounded-xl cursor-pointer"
              >
                Retake Shot
              </button>
              <button
                onClick={() => commitSaveShot(blurWarning.shotNumber, blurWarning.base64Data, blurWarning.sharpnessScore)}
                className="px-5 py-2 text-xs font-bold text-white bg-amber-600 hover:bg-amber-500 rounded-xl transition-colors cursor-pointer shadow-sm"
              >
                Accept Anyway
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Manifest Import Modal */}
      <ManifestImportModal
        isOpen={manifestModalOpen}
        onClose={() => setManifestModalOpen(false)}
        onManifestUpdated={() => fetchStatus(true)}
      />

      {/* Settings Modal */}
      <SettingsModal
        isOpen={settingsModalOpen}
        onClose={() => setSettingsModalOpen(false)}
        config={systemConfig}
        devices={devices}
        activeResolution={resolution}
        photoMaxResolution={photoMaxResolution}
        boxCameraDeviceId={boxCameraDeviceId}
        bookCameraDeviceId={bookCameraDeviceId}
        autoSwitchCamera={autoSwitchCamera}
        rotation={rotation}
        flipHorizontal={flipHorizontal}
        flipVertical={flipVertical}
        onRotationChange={setRotation}
        onFlipHorizontalChange={setFlipHorizontal}
        onFlipVerticalChange={setFlipVertical}
        onBoxCameraChange={setBoxCameraDeviceId}
        onBookCameraChange={setBookCameraDeviceId}
        onAutoSwitchCameraChange={setAutoSwitchCamera}
        onConfigSaved={(newCfg) => {
          setSystemConfig(newCfg);
          applyConfigToCamera(newCfg);
        }}
      />

      {/* Verify Journal Physical Details Modal (triggered after barcode scan / ISBN encode) */}
      <VerifyJournalDetailsModal
        isOpen={Boolean(verifyDetailsModal)}
        data={verifyDetailsModal}
        isSubmitting={isSavingVerifyModal}
        onConfirmMatch={handleVerifyModalConfirmMatch}
        onSaveHold={handleVerifyModalSaveHold}
        onClose={() => {
          setVerifyDetailsModal(null);
          setTimeout(() => isbnInputRef.current?.focus(), 50);
        }}
      />

      {/* Mobile Pairing Modal */}
      <MobilePairingModal
        isOpen={mobilePairingOpen}
        onClose={() => setMobilePairingOpen(false)}
        systemStatus={systemStatus}
      />

      {/* Admin User Management & Approvals Modal */}
      {currentUser?.role === 'admin' && (
        <UserManagementModal
          isOpen={userManagementOpen}
          onClose={() => setUserManagementOpen(false)}
          currentUsername={currentUser.username}
          onPendingCountChange={setPendingApprovalCount}
        />
      )}

    </div>
  );
}

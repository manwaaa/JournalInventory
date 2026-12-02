export type CaptureStep = 
  | 'SCAN_ISBN' 
  | 'CAPTURE_SHOT_1' 
  | 'CAPTURE_SHOT_2' 
  | 'CAPTURE_SHOT_3' 
  | 'CAPTURE_SHOT_4' 
  | 'CAPTURE_SHOT_5' 
  | 'CAPTURE_SHOT_6' 
  | 'CAPTURE_SHOT_7' 
  | 'COMPLETE';

export type ViewMode = 'CAPTURE' | 'SEARCH_VIEW' | 'S3_EXPLORER';

export type StationRole = 'box_level' | 'book_level' | 'all_in_one' | 'box_spine';

export type PeerSyncMode = 'box_only' | 'full_mirror';

export interface PeerNodeInfo {
  address: string;
  ip: string;
  port: number;
  hostname?: string;
  stationName: string;
  stationRole: StationRole | '';
  reachable: boolean;
  isManual: boolean;
  isBoxSource: boolean;
  lastSeen: number;
}

/** Shot numbers captured by the 'box_spine' station role */
export const BOX_SPINE_SHOTS = [1, 2, 4] as const;

export interface BookDetails {
  title?: string;
  subtitle?: string;
  authors?: string;
  publisher?: string;
  publishDate?: string;
  publishYear?: string;
  numberOfPages?: number | null;
  subjects?: string[];
  coverUrl?: string | null;
  source?: string;
  volume?: string;
  issues?: string;
  printIssn?: string;
}

export type ShotScope = 'box_level' | 'book_level';

export interface ShotConfig {
  shotNumber: number;
  id: string;
  label: string;
  scope: ShotScope;
  filename: string;
  description: string;
  instructions: string;
}

export interface ShotInfo {
  filename: string;
  sizeBytes?: number;
  savedAt: string;
  type: string;
  scope?: ShotScope;
  previewDataUrl?: string;
  blurScore?: number;
  inheritedFromBox?: boolean;
  inheritedFromStation?: string;
}

export interface JournalMetadata {
  identifier?: string;
  isbn: string;
  lotNumber?: string;
  boxNumber?: string;
  copyNumber?: number;
  partNumber?: number;
  totalParts?: number;
  createdAt: string;
  updatedAt: string;
  operator: string;
  station?: string;
  bookDetails?: BookDetails | null;
  manifestInfo?: ManifestItem | null;
  shots: Record<string, ShotInfo>;
  isComplete?: boolean;
  s3Upload?: {
    uploadedAt: string;
    bucket: string;
    s3FolderUri: string;
    shareableLink?: string;
    fileCount: number;
    cloudVerified?: boolean;
    cloudVerifiedAt?: string;
  } | null;
}

export interface ExistingPart {
  identifier: string;
  partNumber: number;
  shotsCount: number;
  isComplete: boolean;
  shots?: Record<string, string | null>;
  metadata?: JournalMetadata | null;
}

export interface ExistingCopy {
  identifier: string;
  copyNumber: number;
  partNumber?: number;
  totalParts?: number;
  existingParts?: ExistingPart[];
  shotsCount: number;
  isComplete: boolean;
  metadata?: JournalMetadata | null;
}

export interface ProofItem {
  isbn: string;
  baseIsbn?: string;
  lotNumber?: string;
  boxNumber?: string;
  copyNumber?: number;
  partNumber?: number;
  totalParts?: number;
  folderPath: string;
  shotsCount: number;
  isComplete: boolean;
  shots: Record<string, string | null>;
  thumbnails?: Record<string, string | null>;
  shot1Url: string | null;
  shot2Url: string | null;
  shot3Url?: string | null;
  shot4Url?: string | null;
  shot5Url?: string | null;
  shot6Url?: string | null;
  shot7Url?: string | null;
  modifiedAt: string | null;
  metadata?: JournalMetadata | null;
}

export interface ManifestFileEntry {
  id: string;
  filename: string;
  importedAt: string;
  itemCount: number;
  processableCount: number;
  nonProcessableCount: number;
  lotNumbers: string[];
}

export interface ManifestItem {
  sNo?: string;
  isbn: string;
  lotNumber?: string;
  boxNumber?: string;
  title?: string;
  author?: string;
  publisher?: string;
  printIssn?: string;
  publicationYear?: string;
  volume?: string;
  issues?: string;
  parts?: string | number;
  order?: string;
  isProcessable: boolean;
  reason?: string;
  notes?: string;
  importedAt?: string;
  manifestId?: string;
  manifestFilename?: string;
  sheetName?: string;
  client?: string;
}

export interface ManifestData {
  items: ManifestItem[];
  manifests?: ManifestFileEntry[];
  totalCount: number;
  processableCount: number;
  nonProcessableCount: number;
  lastUpdated: string | null;
  filename: string | null;
}

export interface BoxSummary {
  lotNumber: string;
  boxNumber: string;
  boxKey: string;
  totalBooks: number;
  completedBooks: number;
  s3VerifiedBooks?: number;
  isS3FullyVerified?: boolean;
  s3VerifiedPercent?: number;
  hasBoxShot: boolean;
  hasUnboxShot: boolean;
  boxShotUrl?: string | null;
  unboxShotUrl?: string | null;
  sampleIsbn?: string;
  items?: ManifestItem[];
  books?: ManifestItem[];
}

export interface CameraDevice {
  deviceId: string;
  label: string;
}

export interface ClientProfile {
  name: string;
  storagePath: string;
  s3Enabled: boolean;
  s3Bucket: string;
  s3Region: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3Prefix: string;
  s3CustomEndpoint?: string;
}

export interface SystemStatus {
  status: string;
  appName?: string;
  hostname: string;
  platform: string;
  networkIps: { address: string; interface: string; internal: boolean }[];
  port: number;
  httpsPort: number | null;
  mobileHttpsUrl: string | null;
  activeSession: CaptureSession;
  proofCount: number;
  activeClient?: string;
  clientProfiles?: Record<string, ClientProfile>;
}

export type CameraResolutionPreset =
  | 'max'
  | '19.5mp'
  | '16mp'
  | '12mp'
  | '4k'
  | '8mp'
  | '5.3mp'
  | '5mp'
  | '4mp'
  | '3mp'
  | '1080p'
  | '1.9mp'
  | '1.8mp'
  | '720p'
  | 'vga';

export type CameraCaptureMode = 'still_photo' | 'stream';

export interface CameraResolutionOption {
  id: CameraResolutionPreset;
  label: string;
  width: number;
  height: number;
  aspect: string;
  description: string;
}

export const NATIVE_MAX_RESOLUTION = {
  width: 1920,
  height: 1080
} as const;

export const CAMERA_RESOLUTION_PRESETS: CameraResolutionOption[] = [
  { id: 'max', label: 'Native Max (Auto - Highest)', width: 1920, height: 1080, aspect: '16:9', description: 'Always locked to Full HD 1920×1080 Super Clear' },
  { id: '19.5mp', label: '19.5MP 4:3 (5104×3828)', width: 5104, height: 3828, aspect: '4:3', description: 'CZUR Ultra HD Full Sensor' },
  { id: '16mp', label: '15.9MP 4:3 (4608×3456)', width: 4608, height: 3456, aspect: '4:3', description: 'CZUR High Detail 4:3' },
  { id: '12mp', label: '12.0MP 4:3 (4000×3000)', width: 4000, height: 3000, aspect: '4:3', description: '4:3 Document 12MP' },
  { id: '4k', label: '8.3MP 16:9 4K (3840×2160)', width: 3840, height: 2160, aspect: '16:9', description: '16:9 4K Ultra HD' },
  { id: '8mp', label: '8.0MP 4:3 (3264×2448)', width: 3264, height: 2448, aspect: '4:3', description: '4:3 Document 8MP' },
  { id: '5.3mp', label: '5.3MP 16:9 (3072×1728)', width: 3072, height: 1728, aspect: '16:9', description: 'CZUR Widescreen HD (Windows Default)' },
  { id: '5mp', label: '5.0MP 4:3 (2592×1944)', width: 2592, height: 1944, aspect: '4:3', description: '4:3 Balanced Speed & Clarity' },
  { id: '4mp', label: '4.0MP 4:3 (2304×1728)', width: 2304, height: 1728, aspect: '4:3', description: '4:3 Compact Document' },
  { id: '3mp', label: '3.0MP 16:9 (2304×1296)', width: 2304, height: 1296, aspect: '16:9', description: '16:9 Widescreen 3MP' },
  { id: '1080p', label: '2.1MP 16:9 (1920×1080)', width: 1920, height: 1080, aspect: '16:9', description: '16:9 Full HD' },
  { id: '1.9mp', label: '1.9MP 4:3 (1600×1200)', width: 1600, height: 1200, aspect: '4:3', description: '4:3 UXGA' },
  { id: '1.8mp', label: '1.8MP 4:3 (1536×1152)', width: 1536, height: 1152, aspect: '4:3', description: '4:3 Standard' },
  { id: '720p', label: '0.9MP 16:9 (1280×720)', width: 1280, height: 720, aspect: '16:9', description: '16:9 Fast Preview' },
  { id: 'vga', label: '0.3MP 4:3 (640×480)', width: 640, height: 480, aspect: '4:3', description: '4:3 Low Bandwidth' }
];

export interface CameraNumericRange {
  min: number;
  max: number;
  step: number;
}

export interface CameraHardwareCapabilities {
  width?: CameraNumericRange;
  height?: CameraNumericRange;
  brightness?: CameraNumericRange;
  contrast?: CameraNumericRange;
  saturation?: CameraNumericRange;
  sharpness?: CameraNumericRange;
  zoom?: CameraNumericRange;
  exposureTime?: CameraNumericRange;
  exposureCompensation?: CameraNumericRange;
  colorTemperature?: CameraNumericRange;
  focusDistance?: CameraNumericRange;
  exposureMode?: string[];
  focusMode?: string[];
  whiteBalanceMode?: string[];
}

export interface CameraHardwareSettings {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  sharpness?: number;
  zoom?: number;
  exposureTime?: number;
  exposureCompensation?: number;
  colorTemperature?: number;
  focusDistance?: number;
  exposureMode?: string;
  focusMode?: string;
  whiteBalanceMode?: string;
}

export interface CameraImageAdjustments {
  brightness: number; // 50 - 150 (default 100)
  contrast: number;   // 50 - 150 (default 100)
  saturation: number; // 0 - 200 (default 100)
  sharpness: number;  // 0 - 100 (default 0)
}

export const DEFAULT_CAMERA_ADJUSTMENTS: CameraImageAdjustments = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  sharpness: 0
};

export const SUPER_CLEAR_CAMERA_ADJUSTMENTS: CameraImageAdjustments = {
  brightness: 102,
  contrast: 108,
  saturation: 102,
  sharpness: 45
};

export interface SystemConfig {
  activeClient?: string;
  clientProfiles?: Record<string, ClientProfile>;
  storagePath: string;
  autoOpenExplorer: boolean;
  soundEnabled: boolean;
  imageQuality: number;
  cameraResolution: string;
  cameraCaptureMode?: CameraCaptureMode;
  cameraAdjustments?: CameraImageAdjustments;
  watermarkEnabled?: boolean;
  watermarkStation?: string;
  stationName?: string;
  blurCheckEnabled?: boolean;
  peerSyncEnabled?: boolean;
  peerSyncMode?: PeerSyncMode;
  peerIp?: string;
  peerIps?: string[];
  peerPort?: number;
  stationRole?: StationRole;
  enforceManifest?: boolean;
  boxCameraDeviceId?: string;
  bookCameraDeviceId?: string;
  autoSwitchCamera?: boolean;
  s3Enabled?: boolean;
  s3Bucket?: string;
  s3Region?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3Prefix?: string;
  s3CustomEndpoint?: string;
}

export interface S3UploadFileResult {
  filename: string;
  s3Key: string;
  s3Url?: string;
  presignedUrl?: string;
  sizeBytes?: number;
}

export interface S3UploadResult {
  success: boolean;
  isbn: string;
  bucket: string;
  prefix: string;
  s3FolderUri: string;
  shareableLink?: string;
  uploadedAt: string;
  files: S3UploadFileResult[];
  error?: string;
}

export interface S3Config {
  s3Enabled?: boolean;
  s3Bucket?: string;
  s3Region?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3Prefix?: string;
  s3CustomEndpoint?: string;
}

export interface CaptureSession {
  activeIsbn: string;
  baseIsbn: string;
  lotNumber: string;
  boxNumber: string;
  currentStep: CaptureStep;
  shots: Record<number, ShotInfo | null>;
  metadata: JournalMetadata | null;
  bookDetails: BookDetails | null;
  copyNumber: number;
  partNumber?: number;
  totalParts?: number;
  existingParts?: ExistingPart[];
  isProcessable: boolean;
}

export interface UndoHistoryAction {
  shotNumber: number;
  wasRetake: boolean;
  previousShotInfo?: ShotInfo | null;
  previousStep?: CaptureStep;
  timestamp?: number;
}

export interface SessionEvent {
  type: 'CONNECTED' | 'ISBN_INITIALIZED' | 'SHOT_SAVED' | 'SESSION_RESET' | 'MANIFEST_UPDATED' | 'BOX_INITIALIZED' | 'BOX_SHOT_SAVED' | 'S3_AUTO_UPLOADED' | 'SHOT_UNDO';
  session: CaptureSession;
  isbn?: string;
  lotNumber?: string;
  boxNumber?: string;
  shotNumber?: number;
  shotInfo?: ShotInfo;
  wasRetake?: boolean;
  restoredShotInfo?: ShotInfo | null;
  boxShots?: any;
  boxSummary?: BoxSummary;
  isComplete?: boolean;
  currentStep?: CaptureStep;
  s3Upload?: any;
  timestamp: number;
}

export const SHOT_DEFINITIONS: ShotConfig[] = [
  {
    shotNumber: 1,
    id: 'CAPTURE_SHOT_1',
    label: 'Box A',
    scope: 'box_level',
    filename: 'isbn_box a.jpg',
    description: 'Box A level view with books packed inside',
    instructions: 'Photograph Box A showing packed books inside'
  },
  {
    shotNumber: 2,
    id: 'CAPTURE_SHOT_2',
    label: 'Box B',
    scope: 'box_level',
    filename: 'isbn_box b.jpg',
    description: 'Box B level view of books unpacked/arrayed',
    instructions: 'Photograph Box B showing unboxed books neatly arrayed'
  },
  {
    shotNumber: 3,
    id: 'CAPTURE_SHOT_3',
    label: 'Front Cover',
    scope: 'book_level',
    filename: 'isbn_front cover.jpg',
    description: 'Book level full front cover',
    instructions: 'Capture flat, clear shot of the journal front cover'
  },
  {
    shotNumber: 4,
    id: 'CAPTURE_SHOT_4',
    label: 'Spine',
    scope: 'book_level',
    filename: 'isbn_spine.jpg',
    description: 'Book level spine with volume & title',
    instructions: 'Capture spine showing title, volume, and book thickness'
  },
  {
    shotNumber: 5,
    id: 'CAPTURE_SHOT_5',
    label: 'Title Page',
    scope: 'book_level',
    filename: 'isbn_title page.jpg',
    description: 'Book level main title page',
    instructions: 'Open to title page showing author and journal title clearly'
  },
  {
    shotNumber: 6,
    id: 'CAPTURE_SHOT_6',
    label: 'Edition Notice',
    scope: 'book_level',
    filename: 'isbn_edition notice.jpg',
    description: 'Edition notice, copyright & metadata',
    instructions: 'Photograph copyright page, edition notice, and barcode/ISSN'
  },
  {
    shotNumber: 7,
    id: 'CAPTURE_SHOT_7',
    label: 'Back Cover',
    scope: 'book_level',
    filename: 'isbn_back cover.jpg',
    description: 'Back cover, barcode & summary',
    instructions: 'Capture flat, clear shot of the back of the journal showing barcodes and summary'
  }
];

export interface S3SyncProgress {
  isSyncing: boolean;
  totalPending: number;
  completedCount: number;
  failedCount: number;
  currentIsbn: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface S3SyncStatus {
  s3Configured: boolean;
  queueSize: number;
  progress: S3SyncProgress;
  isLoading: boolean;
}

export interface NavbarProps {
  viewMode: ViewMode;
  setViewMode: (m: ViewMode) => void;
  stationRole: StationRole;
  setStationRole: (r: StationRole) => void;
  systemStatus: SystemStatus | null;
  manifestItemCount: number;
  onOpenQuickSearch?: () => void;
  onOpenManifestModal: () => void;
  onOpenSettings: () => void;
  onOpenStorageFolder: () => void;
  onOpenMobilePairing: () => void;
  darkMode?: boolean;
  onToggleDarkMode?: () => void;

  // AWS S3 Sync indicators
  s3Status?: S3SyncStatus;
  isS3ManualSyncing?: boolean;
  s3SyncFeedback?: string | null;
  onTriggerS3Sync?: (force?: boolean) => Promise<void>;
}

// =============================================================
// Book Physical Inspection Guidelines & Checklist Types
// =============================================================

export type ChecklistStatus = 'pass' | 'fail' | null;

export type ChecklistItemKey =
  | 'id_title_matches'
  | 'id_volume_issue'
  | 'id_year_isbn_issn'
  | 'auth_publisher_checked'
  | 'auth_no_unauthorized'
  | 'auth_verified_refs'
  | 'dup_records_checked'
  | 'dup_not_already_sourced'
  | 'cond_complete_pages'
  | 'cond_covers_edition_parts'
  | 'cond_no_page_defects'
  | 'cond_no_contamination';

export type BookInspectionChecklist = Record<ChecklistItemKey, ChecklistStatus>;

export const EMPTY_INSPECTION_CHECKLIST: BookInspectionChecklist = {
  id_title_matches: null,
  id_volume_issue: null,
  id_year_isbn_issn: null,
  auth_publisher_checked: null,
  auth_no_unauthorized: null,
  auth_verified_refs: null,
  dup_records_checked: null,
  dup_not_already_sourced: null,
  cond_complete_pages: null,
  cond_covers_edition_parts: null,
  cond_no_page_defects: null,
  cond_no_contamination: null
};

export interface ChecklistSectionDef {
  id: string;
  title: string;
  items: { key: ChecklistItemKey; label: string; criticalHint?: string }[];
}

export const INSPECTION_CHECKLIST_SECTIONS: ChecklistSectionDef[] = [
  {
    id: 'identification',
    title: 'Identification and Approval',
    items: [
      { key: 'id_title_matches', label: 'Journal title matches the physical copy and approved title list / ILMS.' },
      { key: 'id_volume_issue', label: 'Volume and issue number are verified.', criticalHint: 'Follow issue number in the manifest (e.g., Issue 1-2) even if not found on the cover page.' },
      { key: 'id_year_isbn_issn', label: 'Publication year and ISBN/ISSN are checked where applicable.' }
    ]
  },
  {
    id: 'authenticity',
    title: 'Authenticity and Provenance',
    items: [
      { key: 'auth_publisher_checked', label: 'Publisher and publication details have been checked.' },
      { key: 'auth_no_unauthorized', label: 'No apparent signs of unauthorized reproduction or altered details.' },
      { key: 'auth_verified_refs', label: 'Authenticity and provenance can be verified using available references.' }
    ]
  },
  {
    id: 'duplicate',
    title: 'Duplicate Check',
    items: [
      { key: 'dup_records_checked', label: 'Inventory and sourcing records have been checked.' },
      { key: 'dup_not_already_sourced', label: 'The same title, volume, and issue have not already been sourced.' }
    ]
  },
  {
    id: 'condition',
    title: 'Completeness and Physical Condition',
    items: [
      { key: 'cond_complete_pages', label: 'Complete pages' },
      { key: 'cond_covers_edition_parts', label: 'Covers, Edition Notice, and required parts are present.', criticalHint: 'Do NOT release journals missing an Edition Notice for scanning.' },
      { key: 'cond_no_page_defects', label: 'No missing, torn, stuck, folded, or illegible pages affecting completeness or scan quality.' },
      { key: 'cond_no_contamination', label: 'No water damage, mold, or other contamination concerns.' }
    ]
  }
];

export const FINAL_DISPOSITION_OPTIONS = [
  'OK for Scanning',
  'Counterfeit / Authenticity or Provenance Unverified',
  'Duplicate',
  'Damaged / Incomplete / Unscannable',
  'Incorrect / Not an Approved Title',
  'On Hold — For Review',
  'Incomplete Part Set – No part number listed in the packing list but with part number in the physical copy',
  'Excess – Physical copy received but not listed in the packing list and ILMS.',
  'Others – Physical copy received but not found in ILMS.'
] as const;

export type FinalDispositionOption = (typeof FINAL_DISPOSITION_OPTIONS)[number];

export interface S3PhotoPathsMap {
  frontCover: string[];
  backCover: string[];
  titlePage: string[];
  spine: string[];
  editionNotice: string[];
  boxA: string[];
  boxB: string[];
  all: string[];
}

export interface BookInspectionRecord {
  id: number;
  isbn: string;
  baseIsbn: string;
  lotNumber: string;
  boxNumber: string;
  part: string;
  client: string;
  printIssn: string;
  journalName: string;
  publisher: string;
  pubYear: string;
  volume: string;
  issue: string;
  manifestIssue: string;
  imageVerificationPath: string;
  s3PhotoPaths: S3PhotoPathsMap;
  checklist: BookInspectionChecklist;
  checklistPassCount: number;
  checklistFailCount: number;
  finalDisposition: string;
  releaseForScanning: boolean;
  phRemarks: string;
  inspectorName: string;
  station: string;
  source: string;
  createdAt: string;
  updatedAt: string;
}

export interface InspectionPhotoItem {
  filename: string;
  key: string;
  size: number;
  shotType: string;
  part: number | null;
  s3Uri: string;
  previewUrl: string;
}

export interface InspectionQueueItem {
  sNo: number;
  isbn: string;
  lotNumber: string;
  boxNumber: string;
  part: string;
  partsCount: number;
  client: string;
  printIssn: string;
  journalName: string;
  publisher: string;
  pubYear: string;
  volume: string;
  issue: string;
  manifestIssue: string;
  imageVerificationPath: string;
  s3PhotoPaths: S3PhotoPathsMap;
  photos: InspectionPhotoItem[];
  shots: {
    frontCover: boolean;
    backCover: boolean;
    titlePage: boolean;
    spine: boolean;
    editionNotice: boolean;
    boxA: boolean;
    boxB: boolean;
    allComplete: boolean;
  };
  hasS3Images: boolean;
  inManifest: boolean;
  captureDate: string;
  inspection: BookInspectionRecord | null;
}

export interface GeneratedReportMeta {
  id: number;
  lotNumber: string;
  client: string;
  filename: string;
  filePath: string;
  totalBooks: number;
  inspectedCount: number;
  okForScanningCount: number;
  heldRejectedCount: number;
  pendingCount: number;
  triggerReason: string;
  generatedAt: string;
}

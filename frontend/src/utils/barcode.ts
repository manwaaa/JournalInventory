import { ManifestItem } from '../types';

export interface BarcodeValidationResult {
  valid: boolean;
  cleaned: string;
  original: string;
  isDoubleScan: boolean;
  isMerged: boolean;
  clientMismatch?: boolean;
  itemClient?: string;
  error?: string;
  manifestMatch?: ManifestItem;
}

/**
 * Determines whether a lot number or project denotes client Jaguar
 * Key rule: Lot number with letter 'J' on it (e.g. Lot-156J, 156J) = Jaguar
 */
export function isJaguarLot(lotNumber?: string, project?: string, client?: string): boolean {
  if (client) {
    if (client.toLowerCase() === 'jaguar') return true;
    if (client.toLowerCase() === 'mustang') return false;
  }
  if (project) {
    if (/jaguar/i.test(project)) return true;
    if (/mustang/i.test(project)) return false;
  }
  if (!lotNumber) return false;
  const clean = String(lotNumber).trim().toLowerCase();
  return clean.includes('j');
}

/**
 * Normalizes a lot number for strict comparison.
 * Empty / "Unassigned" / "Unassigned Lot" all normalize to "unassigned".
 */
export function normalizeLotString(lotNumber?: string): string {
  if (!lotNumber) return 'unassigned';
  const norm = String(lotNumber).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!norm || norm === 'unassigned' || norm === 'unassignedlot') {
    return 'unassigned';
  }
  return norm;
}

export function isUnassignedLot(lotNumber?: string): boolean {
  return normalizeLotString(lotNumber) === 'unassigned';
}

export function isMatchingLotNumber(
  lotA?: string,
  lotB?: string,
  options: { allowBothUnassigned?: boolean } = {}
): boolean {
  const normA = normalizeLotString(lotA);
  const normB = normalizeLotString(lotB);
  if (normA === 'unassigned' || normB === 'unassigned') {
    return Boolean(options.allowBothUnassigned && normA === 'unassigned' && normB === 'unassigned');
  }
  return normA === normB;
}

/**
 * Normalizes a box number by removing non-alphanumeric characters and converting to lowercase.
 */
export function normalizeBoxString(boxNumber?: string): string {
  if (!boxNumber) return '';
  return String(boxNumber).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Canonicalizes a box number while preserving structural distinctions:
 * - Fractions: "1/211", "01/211", "1_211" -> "frac:1/211" (never collides with "12/11")
 * - Plain numbers / "Box N": "5", "0005", "Box 5" -> "num:5"
 * - Prefixed codes: "RB-0008", "rb0008" -> "rb:8"; "OB-0008" -> "ob:8"
 * - Empty / Unassigned -> ""
 */
export function canonicalizeBoxNumber(boxNumber?: string): string {
  if (boxNumber === null || boxNumber === undefined) return '';
  const raw = String(boxNumber).trim().toLowerCase();
  if (!raw) return '';
  const collapsed = raw.replace(/[^a-z0-9]/g, '');
  if (!collapsed || collapsed === 'unassigned' || collapsed === 'unassignedbox') {
    return '';
  }

  const fracMatch = raw.match(/^(?:box[\s_-]*)?(\d+)\s*[/_]\s*(\d+)$/i);
  if (fracMatch) {
    return `frac:${parseInt(fracMatch[1], 10)}/${parseInt(fracMatch[2], 10)}`;
  }

  const plainNumMatch = raw.match(/^(?:box[\s_-]*)?(\d+)$/i);
  if (plainNumMatch) {
    return `num:${parseInt(plainNumMatch[1], 10)}`;
  }

  const prefixNumMatch = raw.match(/^([a-z]+)[\s_-]*(\d+)$/i);
  if (prefixNumMatch) {
    const prefix = prefixNumMatch[1].toLowerCase();
    const num = parseInt(prefixNumMatch[2], 10);
    if (prefix === 'box') {
      return `num:${num}`;
    }
    return `${prefix}:${num}`;
  }

  const structured = raw
    .replace(/[^a-z0-9/_-]+/g, '')
    .replace(/[/_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return structured ? `raw:${structured}` : '';
}

/**
 * Compares two box numbers using strict canonical equality.
 * Prevents cross-prefix ("RB-0008" vs "OB-0008" vs "8"), fraction ("1/211" vs "12/11"),
 * and empty-string ("Box" vs "RB") collisions.
 */
export function isMatchingBoxNumber(boxA?: string, boxB?: string): boolean {
  const canonA = canonicalizeBoxNumber(boxA);
  const canonB = canonicalizeBoxNumber(boxB);
  if (!canonA || !canonB) return false;
  return canonA === canonB;
}

/**
 * Strict combined Lot + Box equality.
 * NEVER matches across different lots or between an assigned lot and Unassigned.
 */
export function isMatchingLotAndBox(
  lotA?: string,
  boxA?: string,
  lotB?: string,
  boxB?: string,
  options: { allowBothUnassigned?: boolean } = {}
): boolean {
  if (!isMatchingBoxNumber(boxA, boxB)) return false;
  return isMatchingLotNumber(lotA, lotB, options);
}

/**
 * Verifies that a `/proofs/_boxes/<boxKey>/<file>` URL belongs to the exact (lotNumber, boxNumber).
 */
export function doesBoxUrlMatchLotAndBox(
  url?: string | null,
  lotNumber?: string,
  boxNumber?: string,
  options: { allowBothUnassigned?: boolean } = {}
): boolean {
  if (!url || typeof url !== 'string') return false;
  const cleanUrl = url.split('?')[0];
  const m = cleanUrl.match(/\/proofs\/_boxes\/([^/\\]+)\/[^/\\]+$/i);
  if (!m) return false;
  let boxKey = m[1];
  try {
    boxKey = decodeURIComponent(boxKey);
  } catch (e) {}
  const sepIdx = boxKey.indexOf('__');
  if (sepIdx <= 0 || sepIdx >= boxKey.length - 2) return false;
  const urlLot = boxKey.slice(0, sepIdx);
  const urlBox = boxKey.slice(sepIdx + 2);
  return isMatchingLotAndBox(urlLot, urlBox, lotNumber, boxNumber, options);
}

interface ManifestIndex {
  byExact: Map<string, ManifestItem[]>;
  byClean: Map<string, ManifestItem[]>;
  byDigits: Map<string, ManifestItem[]>;
  byIssn: Map<string, ManifestItem[]>;
  bySNo: Map<string, ManifestItem[]>;
}

const manifestIndexCache = new WeakMap<ManifestItem[], ManifestIndex>();

function getOrBuildManifestIndex(manifestItems: ManifestItem[]): ManifestIndex {
  const cached = manifestIndexCache.get(manifestItems);
  if (cached) return cached;

  const index: ManifestIndex = {
    byExact: new Map(),
    byClean: new Map(),
    byDigits: new Map(),
    byIssn: new Map(),
    bySNo: new Map()
  };

  const add = (map: Map<string, ManifestItem[]>, key: string, item: ManifestItem) => {
    if (!key) return;
    const arr = map.get(key);
    if (arr) arr.push(item);
    else map.set(key, [item]);
  };

  for (let i = 0; i < manifestItems.length; i++) {
    const item = manifestItems[i];
    if (!item) continue;
    const itemIsbnRaw = String(item.isbn || '').trim();
    if (itemIsbnRaw) {
      const itemLower = itemIsbnRaw.toLowerCase();
      const itemClean = itemLower.replace(/[^a-z0-9]/g, '');
      const itemDigits = itemIsbnRaw.replace(/[^0-9Xx]/g, '');
      add(index.byExact, itemLower, item);
      add(index.byClean, itemClean, item);
      add(index.byDigits, itemDigits, item);
      // Also index ISBN-13 core 9 digits for fast 10<->13 conversion
      if (itemDigits.length === 13 && itemDigits.startsWith('978')) {
        add(index.byDigits, itemDigits.slice(3, 12), item);
      } else if (itemDigits.length === 10) {
        add(index.byDigits, itemDigits.slice(0, 9), item);
      }
    }
    if (item.printIssn) {
      const issnRaw = String(item.printIssn).trim().toLowerCase();
      const issnDigits = issnRaw.replace(/[^0-9Xx]/g, '');
      add(index.byIssn, issnRaw, item);
      add(index.byIssn, issnDigits, item);
    }
    if (item.sNo) {
      add(index.bySNo, String(item.sNo).trim(), item);
    }
  }

  manifestIndexCache.set(manifestItems, index);
  return index;
}

function isCleanBibValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  const s = String(val).trim();
  return s !== '' && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined';
}

function scoreBibRichness(item: ManifestItem): number {
  return (
    (isCleanBibValue(item.publicationYear) ? 2 : 0) +
    (isCleanBibValue(item.volume) ? 2 : 0) +
    (isCleanBibValue(item.issues) ? 2 : 0) +
    (isCleanBibValue(item.publisher) ? 1 : 0) +
    (isCleanBibValue(item.printIssn) ? 1 : 0) +
    (isCleanBibValue(item.title) ? 1 : 0)
  );
}

function pickClientPreferred(candidates: ManifestItem[] | undefined, targetClientLower: string | null): ManifestItem | null {
  if (!candidates || candidates.length === 0) return null;

  let pool = candidates;
  if (targetClientLower) {
    const clientMatches = candidates.filter(item => {
      const itemClient = (item.client || (isJaguarLot(item.lotNumber, (item as any).project, item.client) ? 'Jaguar' : 'Mustang')).toLowerCase();
      return itemClient === targetClientLower;
    });
    if (clientMatches.length > 0) pool = clientMatches;
  }

  // Prefer the most complete bibliographic entry (breaking ties by latest imported)
  let best = pool[pool.length - 1];
  let bestScore = scoreBibRichness(best);
  for (let i = pool.length - 2; i >= 0; i--) {
    const sc = scoreBibRichness(pool[i]);
    if (sc > bestScore) {
      best = pool[i];
      bestScore = sc;
    }
  }

  if (candidates.length === 1) return best;

  // Fill any missing bibliographic fields from sibling manifest records of the same ISBN
  const enriched: ManifestItem = { ...best };
  const fillKeys: Array<keyof ManifestItem> = [
    'title', 'author', 'publisher', 'printIssn', 'publicationYear', 'volume', 'issues', 'parts', 'order', 'lotNumber', 'boxNumber'
  ];
  for (const key of fillKeys) {
    if (!isCleanBibValue(enriched[key])) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (isCleanBibValue(candidates[i][key])) {
          (enriched as any)[key] = String(candidates[i][key]).trim();
          break;
        }
      }
    }
  }
  return enriched;
}

/**
 * O(1) indexed manifest lookup helper: handles exact ISBN, sanitized, numeric,
 * 10/13-digit conversions, ISSN, and sNo instantaneously even with 50,000+ rows.
 */
export function findManifestMatch(rawInput: string, manifestItems: ManifestItem[] = [], activeClient?: string): ManifestItem | null {
  if (!rawInput || !manifestItems || manifestItems.length === 0) return null;
  const raw = String(rawInput).trim();
  const rawLower = raw.toLowerCase();
  const rawClean = rawLower.replace(/[^a-z0-9]/g, '');
  const digitsOnly = raw.replace(/[^0-9Xx]/g, '');
  const targetClientLower = activeClient ? activeClient.toLowerCase() : null;

  const index = getOrBuildManifestIndex(manifestItems);

  let found = pickClientPreferred(index.byExact.get(rawLower), targetClientLower);
  if (found) return found;

  if (rawClean) {
    found = pickClientPreferred(index.byClean.get(rawClean), targetClientLower);
    if (found) return found;
  }

  if (digitsOnly) {
    found = pickClientPreferred(index.byDigits.get(digitsOnly), targetClientLower);
    if (found) return found;
    if (digitsOnly.length === 13 && digitsOnly.startsWith('978')) {
      found = pickClientPreferred(index.byDigits.get(digitsOnly.slice(3, 12)), targetClientLower);
      if (found) return found;
    } else if (digitsOnly.length === 10) {
      found = pickClientPreferred(index.byDigits.get(digitsOnly.slice(0, 9)), targetClientLower);
      if (found) return found;
    }
  }

  found = pickClientPreferred(index.byIssn.get(rawLower) || (digitsOnly ? index.byIssn.get(digitsOnly) : undefined), targetClientLower);
  if (found) return found;

  return pickClientPreferred(index.bySNo.get(raw), targetClientLower);
}

/**
 * Universal Barcode & ISBN validation, de-duplication, and human-error guard for Frontend.
 * Catches:
 * 1. Exact double-scans: "987456987987456987" -> cleans to "987456987"
 * 2. Merged scans: multiple ISBNs in one scan -> blocked
 * 3. Invalid characters/letters: "9z157326", "x3291047", "s9917362" -> blocked
 * 4. Manifest enforcement: rejects unmanifested barcodes when manifest is loaded
 * 5. Multi-client enforcement: blocks Jaguar ISBNs (Lot with J) in Mustang mode & vice-versa
 */
export function validateAndCleanBarcode(
  input: string,
  manifestItems: ManifestItem[] = [],
  activeClient?: string
): BarcodeValidationResult {
  if (!input || typeof input !== 'string') {
    return { valid: false, cleaned: '', original: '', isDoubleScan: false, isMerged: false, error: 'ISBN/Barcode is required.' };
  }

  let raw = input.trim();
  const original = raw;

  // Strip accidental quotes or brackets
  raw = raw.replace(/^["'\[\(]+|["'\]\)]+$/g, '').trim();

  // Helper to verify client match on a found manifest item
  const checkClientMatch = (match: ManifestItem): { allowed: boolean; error?: string; itemClient?: string } => {
    if (!activeClient) return { allowed: true };
    const lotNumber = match.lotNumber ? String(match.lotNumber).trim() : '';
    const isJaguar = isJaguarLot(lotNumber, (match as any).project, match.client);
    const itemClient = isJaguar ? 'Jaguar' : 'Mustang';

    if (activeClient.toLowerCase() !== itemClient.toLowerCase()) {
      return {
        allowed: false,
        itemClient,
        error: `Client Mismatch: ISBN "${original}" belongs to ${itemClient} (Lot: ${lotNumber || 'N/A'}). You are currently in ${activeClient} profile. Please switch to ${itemClient} to process this book.`
      };
    }
    return { allowed: true, itemClient };
  };

  // 1. Direct manifest match check (with full ISBN-10/13, ISSN, and sNo support)
  if (manifestItems && manifestItems.length > 0) {
    const directMatch = findManifestMatch(raw, manifestItems, activeClient);
    if (directMatch) {
      const clientCheck = checkClientMatch(directMatch);
      if (!clientCheck.allowed) {
        return {
          valid: false,
          cleaned: raw,
          original,
          isDoubleScan: false,
          isMerged: false,
          clientMismatch: true,
          itemClient: clientCheck.itemClient,
          error: clientCheck.error
        };
      }
      return {
        valid: true,
        cleaned: String(directMatch.isbn).trim(),
        original,
        isDoubleScan: false,
        isMerged: false,
        manifestMatch: directMatch
      };
    }
  }

  // 2. Double-Scan Detection & Auto-Correction (e.g. 987456987987456987)
  if (raw.length >= 8 && raw.length % 2 === 0) {
    const halfLen = raw.length / 2;
    const firstHalf = raw.substring(0, halfLen);
    const secondHalf = raw.substring(halfLen);
    if (firstHalf.toLowerCase() === secondHalf.toLowerCase()) {
      if (manifestItems && manifestItems.length > 0) {
        const match = findManifestMatch(firstHalf, manifestItems, activeClient);
        if (match) {
          const clientCheck = checkClientMatch(match);
          if (!clientCheck.allowed) {
            return {
              valid: false,
              cleaned: firstHalf,
              original,
              isDoubleScan: true,
              isMerged: false,
              clientMismatch: true,
              itemClient: clientCheck.itemClient,
              error: clientCheck.error
            };
          }
          return {
            valid: true,
            cleaned: String(match.isbn).trim(),
            original,
            isDoubleScan: true,
            isMerged: false,
            manifestMatch: match
          };
        }
      }
      return {
        valid: true,
        cleaned: firstHalf,
        original,
        isDoubleScan: true,
        isMerged: false
      };
    }
  }

  // Double 13-digit EAN/ISBN starting with 978 or 979
  if (raw.length >= 26) {
    const m = raw.match(/^(97[89]\d{10})(97[89]\d{10})$/);
    if (m && m[1] === m[2]) {
      const half = m[1];
      const match = findManifestMatch(half, manifestItems, activeClient);
      if (match) {
        const clientCheck = checkClientMatch(match);
        if (!clientCheck.allowed) {
          return {
            valid: false,
            cleaned: half,
            original,
            isDoubleScan: true,
            isMerged: false,
            clientMismatch: true,
            itemClient: clientCheck.itemClient,
            error: clientCheck.error
          };
        }
      }
      return {
        valid: true,
        cleaned: match ? String(match.isbn).trim() : half,
        original,
        isDoubleScan: true,
        isMerged: false,
        manifestMatch: match || undefined
      };
    }
  }

  // 3. Merged scan detection (> 17 characters)
  if (raw.length > 17) {
    return {
      valid: false,
      cleaned: raw,
      original,
      isDoubleScan: false,
      isMerged: true,
      error: `Merged barcode error: "${original}" contains multiple scans combined (${raw.length} chars). Please rescan or type single item.`
    };
  }

  // 4. Invalid letter / corrupted character check (e.g. 9z157326, x3291047, s9917362)
  const cleanChars = raw.replace(/[-\s]/g, '');
  const isValidBarcodeFormat = /^[0-9]+[0-9Xx]?$/.test(cleanChars);

  if (!isValidBarcodeFormat) {
    return {
      valid: false,
      cleaned: raw,
      original,
      isDoubleScan: false,
      isMerged: false,
      error: `Invalid barcode format: "${original}" contains invalid letters and does not exist in the manifest.`
    };
  }

  // 5. Minimum length check
  if (cleanChars.length < 4) {
    return {
      valid: false,
      cleaned: raw,
      original,
      isDoubleScan: false,
      isMerged: false,
      error: `Barcode "${original}" is too short (minimum 4 characters).`
    };
  }

  // 6. Strict Manifest Validation (if manifest is loaded)
  if (manifestItems && manifestItems.length > 0) {
    const match = findManifestMatch(raw, manifestItems, activeClient);
    if (!match) {
      return {
        valid: false,
        cleaned: raw,
        original,
        isDoubleScan: false,
        isMerged: false,
        error: `ISBN/Barcode "${original}" is not in the uploaded manifest.`
      };
    }

    const clientCheck = checkClientMatch(match);
    if (!clientCheck.allowed) {
      return {
        valid: false,
        cleaned: raw,
        original,
        isDoubleScan: false,
        isMerged: false,
        clientMismatch: true,
        itemClient: clientCheck.itemClient,
        error: clientCheck.error
      };
    }

    return {
      valid: true,
      cleaned: String(match.isbn).trim(),
      original,
      isDoubleScan: false,
      isMerged: false,
      manifestMatch: match
    };
  }

  return {
    valid: true,
    cleaned: raw,
    original,
    isDoubleScan: false,
    isMerged: false
  };
}

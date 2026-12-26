import express from 'express';
import cors from 'cors';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import os from 'os';
import archiver from 'archiver';
import dotenv from 'dotenv';
import sharp from 'sharp';
import dgram from 'dgram';

import http from 'http';
import https from 'https';
import zlib from 'zlib';
import crypto from 'crypto';
import { Worker } from 'worker_threads';
import selfsigned from 'selfsigned';
import { S3Client, PutObjectCommand, HeadBucketCommand, ListObjectsV2Command, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import XLSX from 'xlsx';

// Global resilience guards so transient peer/S3/socket errors never crash the local server
process.on('unhandledRejection', (reason) => {
  console.error('[Server Resilience] Unhandled promise rejection:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Server Resilience] Uncaught exception:', err?.message || err);
});

// Offload heavy synchronous XLSX.write serialization to a worker thread so HTTP requests never freeze
function writeXlsxWorkbookAsync(workbook) {
  const fallbackSync = (reason) => {
    if (reason) console.warn('[XLSX Worker Fallback]', reason);
    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  };

  return new Promise((resolve, reject) => {
    try {
      const workerUrl = new URL('./utils/xlsxWorker.js', import.meta.url);
      const worker = new Worker(workerUrl, { workerData: { workbook } });
      let settled = false;
      worker.on('message', (msg) => {
        if (settled) return;
        settled = true;
        worker.terminate().catch(() => {});
        if (msg && msg.ok && msg.buffer) {
          resolve(Buffer.from(msg.buffer));
        } else {
          try {
            resolve(fallbackSync(msg?.error || 'XLSX worker returned empty buffer'));
          } catch (syncErr) {
            reject(syncErr);
          }
        }
      });
      worker.on('error', (err) => {
        if (settled) return;
        settled = true;
        try {
          resolve(fallbackSync(err?.message || String(err)));
        } catch (syncErr) {
          reject(syncErr);
        }
      });
      worker.on('exit', (code) => {
        if (!settled && code !== 0) {
          settled = true;
          try {
            resolve(fallbackSync(`XLSX worker exited with code ${code}`));
          } catch (syncErr) {
            reject(syncErr);
          }
        }
      });
    } catch (e) {
      try {
        resolve(fallbackSync(e?.message));
      } catch (syncErr) {
        reject(syncErr);
      }
    }
  });
}
import {
  initInspectionDb,
  getDbInfo,
  upsertInspection,
  listInspections,
  getInspectionsByIsbn,
  findDuplicateInspections,
  deleteInspection,
  recordGeneratedReport,
  getLatestGeneratedReports,
  getAuditLogs,
  CHECKLIST_KEYS,
  FINAL_DISPOSITIONS
} from './db/inspectionDb.js';
import {
  normalizeLotString,
  isUnassignedLot,
  isMatchingLotNumber,
  normalizeBoxString,
  canonicalizeBoxNumber,
  stripBoxForIndex,
  isMatchingBoxNumber,
  isMatchingLotAndBox,
  getBoxKey,
  parseBoxKey,
  extractBoxKeyFromProofUrl,
  doesBoxUrlMatchLotAndBox
} from './utils/boxIdentity.js';

dotenv.config();
await initInspectionDb();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3001;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;

// Ensure SSL certificates directory and generate self-signed cert for LAN HTTPS
const CERTS_DIR = path.resolve(__dirname, 'certs');
fs.ensureDirSync(CERTS_DIR);
const CERT_FILE = path.join(CERTS_DIR, 'cert.pem');
const KEY_FILE = path.join(CERTS_DIR, 'key.pem');

let sslOptions = null;
try {
  if (fs.existsSync(CERT_FILE) && fs.existsSync(KEY_FILE)) {
    sslOptions = {
      cert: fs.readFileSync(CERT_FILE, 'utf8'),
      key: fs.readFileSync(KEY_FILE, 'utf8')
    };
  } else {
    console.log('[SSL] Generating local self-signed certificate for mobile HTTPS camera access...');
    const pems = await selfsigned.generate([
      { name: 'commonName', value: os.hostname() || 'localhost' },
      { name: 'organizationName', value: 'Verification Images' }
    ], { days: 730 });

    fs.writeFileSync(CERT_FILE, pems.cert, 'utf8');
    fs.writeFileSync(KEY_FILE, pems.private, 'utf8');
    sslOptions = { cert: pems.cert, key: pems.private };
    console.log('[SSL] Local SSL certificate generated and saved.');
  }
} catch (e) {
  console.warn('[SSL] Could not initialize SSL certificate:', e.message);
}

// Storage path configuration
const DEFAULT_STORAGE_PATH = process.env.STORAGE_PATH || (process.platform === 'win32' 
  ? 'C:\\Journal_Proofs' 
  : path.resolve(__dirname, 'storage/journal_proofs'));

const CONFIG_FILE = path.resolve(__dirname, 'config.json');
const MANIFEST_FILE = path.resolve(__dirname, 'manifest.json');

// Helper to sanitize ISBN for filesystem safely
function sanitizeIsbn(isbn) {
  if (!isbn || typeof isbn !== 'string') return '';
  return isbn.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Helper to extract base ISBN from copy names (e.g. 9780198826545_Copy2 -> 9780198826545)
function getBaseIsbn(identifier) {
  if (!identifier || typeof identifier !== 'string') return '';
  return identifier.replace(/(_Copy\d+|_Part\d+)+$/i, '');
}

// Helper to extract part number from identifier (e.g. 9788120309869_Part1 -> 1, 9788120309869_Part2 -> 2)
function getPartNumber(identifier) {
  if (!identifier || typeof identifier !== 'string') return null;
  const match = identifier.match(/_part\s*(\d+)/i) || identifier.match(/[_\-\s]p(\d+)[_\-\s\.]/i);
  return match ? parseInt(match[1], 10) : null;
}

// Determines whether a lot number, project or client denotes client Jaguar
// Key rule: Lot number with letter 'J' or 'j' (e.g. Lot-156J, Lot-160J) = Jaguar;
// explicit non-J lots (e.g. Lot 140, Lot-142, Lot-151) are strictly Mustang and NEVER fall back to activeClient.
function isJaguarLot(lotNumber, project, client) {
  if (lotNumber) {
    const clean = String(lotNumber).trim().toLowerCase();
    if (clean && clean !== 'unassigned' && clean !== 'unassigned lot') {
      if (clean.includes('j')) return true;
      if (client && client.toLowerCase() === 'jaguar') return true;
      if (project && /jaguar/i.test(project)) return true;
      return false;
    }
  }
  if (client) {
    if (client.toLowerCase() === 'jaguar') return true;
    if (client.toLowerCase() === 'mustang') return false;
  }
  if (project) {
    if (/jaguar/i.test(project)) return true;
    if (/mustang/i.test(project)) return false;
  }
  return false;
}

// Helper: Resolve which client (Jaguar vs Mustang) an ISBN belongs to
function getItemClient(identifier, metadata = null, folderPath = null) {
  const cleanId = sanitizeIsbn(identifier);
  if (!cleanId) return config?.activeClient || 'Mustang';
  const base = getBaseIsbn(cleanId);
  // Look up manifest without biasing toward activeClient so Mustang lots aren't masked while in Jaguar mode
  const manifestMatch = typeof findManifestItem === 'function' ? (findManifestItem(base, null) || findManifestItem(cleanId, null)) : null;
  const resolvedLot = (manifestMatch?.lotNumber && !isUnassignedLot(manifestMatch.lotNumber))
    ? manifestMatch.lotNumber
    : (metadata?.lotNumber || manifestMatch?.lotNumber || '');
  const resolvedProject = metadata?.project || manifestMatch?.project || '';
  const resolvedClient = (manifestMatch?.client && !isUnassignedLot(manifestMatch?.lotNumber))
    ? manifestMatch.client
    : (metadata?.client || manifestMatch?.client || '');

  // 1. Explicit non-unassigned Lot number is authoritative (Lot with 'J' = Jaguar, non-J Lot = Mustang)
  if (resolvedLot && !isUnassignedLot(resolvedLot)) {
    return isJaguarLot(resolvedLot, resolvedProject, resolvedClient) ? 'Jaguar' : 'Mustang';
  }
  if (resolvedClient && /jaguar/i.test(resolvedClient)) return 'Jaguar';
  if (resolvedClient && /mustang/i.test(resolvedClient)) return 'Mustang';
  if (resolvedProject && /jaguar/i.test(resolvedProject)) return 'Jaguar';
  if (resolvedProject && /mustang/i.test(resolvedProject)) return 'Mustang';
  if (resolvedClient && config?.clientProfiles && config.clientProfiles[resolvedClient]) {
    return resolvedClient;
  }

  // 2. Fast direct check of .metadata files on disk without calling readIsbnMetadata (avoids any recursion)
  try {
    const candidateMetaDirs = [
      path.join(config.storagePath, '.metadata')
    ];
    if (config.storagePath) {
      candidateMetaDirs.push(path.join(path.dirname(config.storagePath), '.metadata'));
    }
    if (config.clientProfiles) {
      for (const p of Object.values(config.clientProfiles)) {
        if (p.storagePath) candidateMetaDirs.push(path.join(p.storagePath, '.metadata'));
      }
    }
    for (const mDir of candidateMetaDirs) {
      for (const idToCheck of (base !== cleanId ? [cleanId, base] : [cleanId])) {
        const fPath = path.join(mDir, `${idToCheck}.json`);
        if (fs.existsSync(fPath)) {
          const m = fs.readJsonSync(fPath);
          if (m) {
            if (m.lotNumber && !isUnassignedLot(m.lotNumber)) {
              return isJaguarLot(m.lotNumber, m.project, m.client) ? 'Jaguar' : 'Mustang';
            }
            if (m.client && /jaguar/i.test(m.client)) return 'Jaguar';
            if (m.client && /mustang/i.test(m.client)) return 'Mustang';
            if (m.client && config?.clientProfiles?.[m.client]) return m.client;
          }
        }
      }
    }
  } catch (e) {}

  // 3. Respect physical storage folder client isolation (e.g. C:\Journal_Proofs\Mustang vs \Jaguar)
  if (folderPath) {
    const normFolder = path.normalize(folderPath).toLowerCase();
    const mustangStorage = config.clientProfiles?.Mustang?.storagePath
      ? path.normalize(config.clientProfiles.Mustang.storagePath).toLowerCase()
      : '';
    const jaguarStorage = config.clientProfiles?.Jaguar?.storagePath
      ? path.normalize(config.clientProfiles.Jaguar.storagePath).toLowerCase()
      : '';
    if (mustangStorage && normFolder.startsWith(mustangStorage + path.sep)) return 'Mustang';
    if (jaguarStorage && normFolder.startsWith(jaguarStorage + path.sep)) return 'Jaguar';
    if (normFolder.includes(`${path.sep}mustang${path.sep}`)) return 'Mustang';
    if (normFolder.includes(`${path.sep}jaguar${path.sep}`)) return 'Jaguar';
  }

  return config?.activeClient || 'Mustang';
}

// Helper to get folder for identifier (supports storing all parts in 1 base ISBN folder)
function getFolderForIdentifier(identifier) {
  const cleanId = sanitizeIsbn(identifier);
  if (!cleanId) return config.storagePath;

  const base = getBaseIsbn(cleanId);
  const partNum = getPartNumber(cleanId);

  // If this identifier has a Part number, ALWAYS use base ISBN folder so all parts stay together in 1 single folder
  if (partNum !== null) {
    let targetBaseFolder = null;

    if (config.storagePath) {
      const basePath = path.join(config.storagePath, base);
      if (fs.existsSync(basePath)) targetBaseFolder = basePath;
    }

    if (!targetBaseFolder && config.clientProfiles) {
      for (const p of Object.values(config.clientProfiles)) {
        if (p.storagePath) {
          const baseAlt = path.join(p.storagePath, base);
          if (fs.existsSync(baseAlt)) {
            targetBaseFolder = baseAlt;
            break;
          }
        }
      }
    }

    if (!targetBaseFolder && config.storagePath) {
      const parentStorage = path.dirname(config.storagePath);
      if (fs.existsSync(parentStorage)) {
        const legacyBasePath = path.join(parentStorage, base);
        if (fs.existsSync(legacyBasePath)) targetBaseFolder = legacyBasePath;
      }
    }

    if (!targetBaseFolder) {
      const targetClient = getItemClient(cleanId);
      const targetStorage = config.clientProfiles?.[targetClient]?.storagePath || config.storagePath;
      targetBaseFolder = path.join(targetStorage, base);
    }

    // Auto-migrate any stray legacy separated part folders into the single base ISBN folder
    if (config.storagePath) {
      const separatedPath = path.join(config.storagePath, cleanId);
      if (fs.existsSync(separatedPath) && separatedPath !== targetBaseFolder) {
        try {
          fs.ensureDirSync(targetBaseFolder);
          const strayFiles = fs.readdirSync(separatedPath);
          for (const sf of strayFiles) {
            fs.moveSync(path.join(separatedPath, sf), path.join(targetBaseFolder, sf), { overwrite: true });
          }
          fs.removeSync(separatedPath);
          console.log(`[Storage] Auto-merged separated part folder into single base folder: ${cleanId} -> ${base}`);
        } catch (e) {}
      }
    }

    return targetBaseFolder;
  }

  // Normal non-part single book identifier:
  // 1. Check active storagePath
  if (config.storagePath) {
    const dedicatedPath = path.join(config.storagePath, cleanId);
    if (fs.existsSync(dedicatedPath)) return dedicatedPath;
    const basePath = path.join(config.storagePath, base);
    if (fs.existsSync(basePath)) return basePath;
  }

  // 2. Check all client profiles storage paths (e.g. Jaguar and Mustang)
  if (config.clientProfiles) {
    for (const p of Object.values(config.clientProfiles)) {
      if (p.storagePath && p.storagePath !== config.storagePath) {
        const dedicatedAlt = path.join(p.storagePath, cleanId);
        if (fs.existsSync(dedicatedAlt)) return dedicatedAlt;
        const baseAlt = path.join(p.storagePath, base);
        if (fs.existsSync(baseAlt)) return baseAlt;
      }
    }
  }

  // 3. Backward compatibility: check legacy root C:\Journal_Proofs
  if (config.storagePath) {
    const parentStorage = path.dirname(config.storagePath);
    if (fs.existsSync(parentStorage)) {
      const legacyPath = path.join(parentStorage, cleanId);
      if (fs.existsSync(legacyPath)) return legacyPath;
      const legacyBasePath = path.join(parentStorage, base);
      if (fs.existsSync(legacyBasePath)) return legacyBasePath;
    }
  }

  // 4. Default target: route to client storage if identifier/manifest matches Jaguar or Mustang
  const targetClient = getItemClient(cleanId);
  const targetStorage = config.clientProfiles?.[targetClient]?.storagePath || config.storagePath;

  return path.join(targetStorage, cleanId);
}

// Helper to extract copy number from identifier (e.g. 9780198826545_Copy2 -> 2, otherwise 1)
function getCopyNumber(identifier) {
  if (!identifier || typeof identifier !== 'string') return 1;
  const match = identifier.match(/_Copy(\d+)$/i);
  return match ? parseInt(match[1], 10) : 1;
}

// 7 Shot definitions & filenames (isbn_<type>.jpg)
const SHOT_DEFINITIONS = {
  1: { suffix: '_box a.jpg', legacyNames: ['_box_a.jpg', 'shot_1_box_a.jpg', '_box.jpg', '1_books_in_box.jpg', '1_front_spine.jpg', '1_box.jpg', 'box.jpg', '1_box_a.jpg', 'shot_1_box.jpg'], type: 'Box A', scope: 'box_level' },
  2: { suffix: '_box b.jpg', legacyNames: ['_box_b.jpg', 'shot_2_box_b.jpg', '_unbox.jpg', '2_unbox_books.jpg', '2_author_title.jpg', '2_unbox.jpg', 'unbox.jpg', '2_box_b.jpg', 'shot_2_unbox.jpg'], type: 'Box B', scope: 'box_level' },
  3: { suffix: '_front cover.jpg', legacyNames: ['3_front_cover.jpg', '3_front cover.jpg', 'front_cover.jpg', 'front cover.jpg'], type: 'Front Cover', scope: 'book_level' },
  4: { suffix: '_spine.jpg', legacyNames: ['4_spine.jpg', 'spine.jpg'], type: 'Spine', scope: 'book_level' },
  5: { suffix: '_title page.jpg', legacyNames: ['5_title_page.jpg', '5_title page.jpg', 'title_page.jpg', 'title page.jpg'], type: 'Title Page', scope: 'book_level' },
  6: { suffix: '_edition notice.jpg', legacyNames: ['6_front_matter.jpg', '6_edition_notice.jpg', '6_edition notice.jpg', 'front_matter.jpg', 'edition_notice.jpg'], type: 'Edition Notice', scope: 'book_level' },
  7: { suffix: '_back cover.jpg', legacyNames: ['7_back_cover.jpg', '7_back cover.jpg', 'back_cover.jpg', 'back cover.jpg'], type: 'Back Cover', scope: 'book_level' }
};

function getShotFilename(shotNumber, identifier) {
  const def = SHOT_DEFINITIONS[shotNumber];
  if (!def) return `shot_${shotNumber}.jpg`;
  const cleanId = sanitizeIsbn(identifier || '');
  if (!cleanId) return `journal${def.suffix}`;

  const partNum = getPartNumber(cleanId);
  if (partNum !== null) {
    // Client naming format for parts: ISBN_front cover_Part1.jpg
    const prefixWithoutPart = cleanId.replace(/_Part\d+/i, '');
    const ext = path.extname(def.suffix) || '.jpg';
    const shotBase = def.suffix.replace(/\.[^.]+$/, '');
    return `${prefixWithoutPart}${shotBase}_Part${partNum}${ext}`;
  }

  return `${cleanId}${def.suffix}`;
}

function isValidImageFile(filePath) {
  try {
    if (!filePath || typeof filePath !== 'string') return false;
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 1024; // Must be at least 1 KB
  } catch (e) {
    return false;
  }
}

function findShotFileInFolder(folderPath, shotNumber, identifier, preloadedFiles = null) {
  const def = SHOT_DEFINITIONS[shotNumber];
  if (!def || !folderPath) return null;

  let files = Array.isArray(preloadedFiles) ? preloadedFiles : null;
  if (!files) {
    if (!fs.existsSync(folderPath)) return null;
  } else if (files.length === 0) {
    return null;
  }

  const fileSetLower = files ? new Map(files.map(f => [f.toLowerCase(), f])) : null;
  const checkCandidateName = (candidateName) => {
    if (fileSetLower) {
      const actual = fileSetLower.get(candidateName.toLowerCase());
      if (!actual) return null;
      return isValidImageFile(path.join(folderPath, actual)) ? actual : null;
    }
    const candidatePath = path.join(folderPath, candidateName);
    return isValidImageFile(candidatePath) ? candidateName : null;
  };

  // 1. Direct match with identifier prefix (e.g. 2006348420_front cover_Part1.jpg or 2006348420_front cover.jpg)
  const targetName = getShotFilename(shotNumber, identifier);
  const directHit = checkCandidateName(targetName);
  if (directHit) return directHit;

  // 1b. Check underscore variant (e.g. 2006348420_front_cover_Part1.jpg)
  if (targetName.includes(' ')) {
    const underscoreHit = checkCandidateName(targetName.replace(/ /g, '_'));
    if (underscoreHit) return underscoreHit;
  }

  // 1c. Check legacy part format for backward compatibility (e.g. 2006348420_Part1_front cover.jpg)
  const partNum = getPartNumber(identifier);
  if (partNum !== null) {
    const cleanId = sanitizeIsbn(identifier || '');
    const legacyPartName = `${cleanId}${def.suffix}`;
    const legacyHit = checkCandidateName(legacyPartName);
    if (legacyHit) return legacyHit;
    if (legacyPartName.includes(' ')) {
      const legacyUnderscoreHit = checkCandidateName(legacyPartName.replace(/ /g, '_'));
      if (legacyUnderscoreHit) return legacyUnderscoreHit;
    }
  }

  // 2. Scan directory for matching suffix or legacy names
  try {
    if (!files) {
      files = fs.readdirSync(folderPath);
    }
    const suffix = def.suffix.toLowerCase();
    const underscoreSuffix = suffix.replace(/ /g, '_');
    const shotBase = def.suffix.replace(/\.[^.]+$/, '').toLowerCase();
    const shotBaseUnderscore = shotBase.replace(/ /g, '_');

    const partTag = partNum !== null ? `_part${partNum}`.toLowerCase() : null;

    for (const f of files) {
      const lower = f.toLowerCase();
      if (partTag) {
        if (!lower.includes(partTag)) continue;
        if (lower.includes(shotBase) || lower.includes(shotBaseUnderscore)) {
          const fullP = path.join(folderPath, f);
          if (isValidImageFile(fullP)) return f;
        }
      } else {
        if (/_part\d+/i.test(lower)) continue;
        if (lower.endsWith(suffix) || (underscoreSuffix !== suffix && lower.endsWith(underscoreSuffix))) {
          const fullP = path.join(folderPath, f);
          if (isValidImageFile(fullP)) return f;
        }
      }
    }

    // Check legacy names (only if not searching for a specific part)
    if (!partTag) {
      for (const leg of def.legacyNames) {
        const legMatch = files.find(f => !/_part\d+/i.test(f) && (f.toLowerCase() === leg.toLowerCase() || f.toLowerCase().endsWith(leg.toLowerCase())));
        if (legMatch) {
          const fullP = path.join(folderPath, legMatch);
          if (isValidImageFile(fullP)) return legMatch;
        }
      }
    }
  } catch (e) {}

  return null;
}

// Multi-client default profiles
const DEFAULT_CLIENT_PROFILES = {
  Mustang: {
    name: 'Mustang',
    storagePath: process.platform === 'win32' ? 'C:\\Journal_Proofs\\Mustang' : path.resolve(__dirname, 'storage/journal_proofs/Mustang'),
    s3Enabled: true,
    s3Bucket: process.env.AWS_S3_BUCKET || 'innoscanmussgp1-s3',
    s3Region: process.env.AWS_REGION || 'ap-southeast-1',
    s3AccessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
    s3SecretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    s3Prefix: 'innoscanmussgp1/',
    s3CustomEndpoint: process.env.AWS_S3_ENDPOINT || ''
  },
  Jaguar: {
    name: 'Jaguar',
    storagePath: process.platform === 'win32' ? 'C:\\Journal_Proofs\\Jaguar' : path.resolve(__dirname, 'storage/journal_proofs/Jaguar'),
    s3Enabled: true,
    s3Bucket: process.env.AWS_S3_BUCKET || 'innoscanjagjx1-s3',
    s3Region: process.env.AWS_REGION || 'ap-southeast-1',
    s3AccessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
    s3SecretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    s3Prefix: 'Phase-09/Lot-156J/',
    s3CustomEndpoint: process.env.AWS_S3_ENDPOINT || ''
  }
};

// Load or initialize config
let config = {
  activeClient: 'Mustang',
  clientProfiles: JSON.parse(JSON.stringify(DEFAULT_CLIENT_PROFILES)),
  storagePath: DEFAULT_CLIENT_PROFILES.Mustang.storagePath,
  autoOpenExplorer: false,
  soundEnabled: true,
  imageQuality: 1,
  cameraResolution: 'max',
  cameraCaptureMode: 'still_photo',
  cameraAdjustments: {
    brightness: 102,
    contrast: 108,
    saturation: 102,
    sharpness: 45
  },
  watermarkEnabled: true,
  watermarkStation: 'Station-01',
  stationName: '',
  stationRole: 'box_level',
  blurCheckEnabled: true,
  peerSyncEnabled: true,
  peerSyncMode: 'box_only', // 'box_only' (Option 1: PC 1 & PC 2 sync Box A/B to PC 3-7; each PC uploads own books to S3) | 'full_mirror'
  peerIp: '',
  peerIps: [],
  peerPort: 3001,
  enforceManifest: false,
  s3Enabled: true,
  s3Bucket: process.env.AWS_S3_BUCKET || 'innoscanmussgp1-s3',
  s3Region: process.env.AWS_REGION || 'ap-southeast-1',
  s3AccessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
  s3SecretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
  s3Prefix: 'innoscanmussgp1/',
  s3CustomEndpoint: process.env.AWS_S3_ENDPOINT || ''
};

function syncConfigWithActiveClient(targetClient) {
  if (!config.clientProfiles) {
    config.clientProfiles = JSON.parse(JSON.stringify(DEFAULT_CLIENT_PROFILES));
  }
  const clientKey = targetClient || config.activeClient || 'Mustang';
  if (!config.clientProfiles[clientKey]) {
    config.clientProfiles[clientKey] = {
      name: clientKey,
      storagePath: path.join(process.platform === 'win32' ? 'C:\\Journal_Proofs' : path.resolve(__dirname, 'storage/journal_proofs'), clientKey),
      s3Enabled: false,
      s3Bucket: '',
      s3Region: 'ap-southeast-1',
      s3AccessKeyId: '',
      s3SecretAccessKey: '',
      s3Prefix: `innoscan${clientKey.toLowerCase()}sgp1/JournalVerificationImages/`,
      s3CustomEndpoint: ''
    };
  }

  const profile = config.clientProfiles[clientKey];
  const mustangProfile = config.clientProfiles?.Mustang || {};
  config.activeClient = clientKey;
  config.storagePath = profile.storagePath;
  config.s3Enabled = profile.s3Enabled !== undefined ? profile.s3Enabled : (config.s3Enabled !== false);
  config.s3Bucket = profile.s3Bucket || mustangProfile.s3Bucket || config.s3Bucket || 'innoscanmussgp1-s3';
  config.s3Region = profile.s3Region || mustangProfile.s3Region || config.s3Region || 'ap-southeast-1';
  config.s3AccessKeyId = profile.s3AccessKeyId || mustangProfile.s3AccessKeyId || config.s3AccessKeyId || '';
  config.s3SecretAccessKey = profile.s3SecretAccessKey || mustangProfile.s3SecretAccessKey || config.s3SecretAccessKey || '';
  config.s3Prefix = profile.s3Prefix || `innoscan${clientKey.toLowerCase()}sgp1/JournalVerificationImages/`;
  config.s3CustomEndpoint = profile.s3CustomEndpoint || '';

  try {
    fs.ensureDirSync(config.storagePath);
  } catch (e) {
    console.warn(`[Client Profile] Note: Could not create folder ${config.storagePath}:`, e.message);
  }
}

if (fs.existsSync(CONFIG_FILE)) {
  try {
    const saved = fs.readJsonSync(CONFIG_FILE);
    config = { ...config, ...saved };
    if (!Array.isArray(config.peerIps)) {
      config.peerIps = [];
    }
    if (config.peerIp && typeof config.peerIp === 'string' && config.peerIp.trim()) {
      const legacyAddr = config.peerIp.includes(':')
        ? config.peerIp.trim()
        : `${config.peerIp.trim()}:${config.peerPort || 3001}`;
      if (!config.peerIps.includes(legacyAddr) && !config.peerIps.includes(config.peerIp.trim())) {
        config.peerIps.push(legacyAddr);
      }
    }
    if (config.peerSyncMode !== 'box_only' && config.peerSyncMode !== 'full_mirror') {
      config.peerSyncMode = 'box_only';
    }
    if (!config.stationRole) {
      config.stationRole = 'box_level';
    }
    if (!config.clientProfiles) {
      config.clientProfiles = JSON.parse(JSON.stringify(DEFAULT_CLIENT_PROFILES));
    }
    if (!config.activeClient) {
      config.activeClient = 'Mustang';
    }
    syncConfigWithActiveClient(config.activeClient);
  } catch (err) {
    console.error('Failed to parse config.json, using defaults:', err);
  }
} else {
  syncConfigWithActiveClient('Mustang');
  fs.writeJsonSync(CONFIG_FILE, config, { spaces: 2 });
}

// Load or initialize Manifest database
let manifestData = {
  items: [],
  manifests: [],
  totalCount: 0,
  processableCount: 0,
  nonProcessableCount: 0,
  lastUpdated: null,
  filename: null
};

function rebuildManifestHistory(data) {
  if (!data || !Array.isArray(data.items) || data.items.length === 0) {
    if (data) data.manifests = [];
    return data;
  }

  const groups = new Map();
  for (let idx = 0; idx < data.items.length; idx++) {
    const item = data.items[idx];
    const filename = item.manifestFilename || data.filename || 'Imported Manifest';
    const sheet = item.sheetName ? String(item.sheetName).trim() : '';
    const lot = item.lotNumber ? String(item.lotNumber).trim() : '';
    // Group by filename + sheet + lot so each distinct lot/sheet is separated in dropdown
    const key = `${filename}||${sheet}||${lot}`;

    if (!groups.has(key)) {
      groups.set(key, {
        filename,
        sheetName: sheet || undefined,
        lotNumber: lot || undefined,
        lotNumbers: lot ? [lot] : [],
        importedAt: item.importedAt || data.lastUpdated || new Date().toISOString(),
        items: []
      });
    }
    groups.get(key).items.push(item);
  }

  const manifests = [];
  let gIdx = 0;
  for (const [key, grp] of groups.entries()) {
    gIdx++;
    const safeLot = (grp.lotNumber || grp.sheetName || `lot_${gIdx}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const id = `m_${safeLot}_${gIdx}`;
    const processableCount = grp.items.filter(i => i.isProcessable).length;
    const nonProcessableCount = grp.items.length - processableCount;

    const isJagLot = grp.lotNumbers.some(l => isJaguarLot(l));
    const grpClient = isJagLot ? 'Jaguar' : 'Mustang';
    for (const item of grp.items) {
      item.manifestId = id;
      item.manifestFilename = grp.filename;
      item.client = isJaguarLot(item.lotNumber, item.project, item.client) ? 'Jaguar' : 'Mustang';
    }

    manifests.push({
      id,
      filename: grp.filename,
      sheetName: grp.sheetName,
      lotNumber: grp.lotNumber,
      lotNumbers: grp.lotNumbers,
      client: grpClient,
      importedAt: grp.importedAt,
      itemCount: grp.items.length,
      processableCount,
      nonProcessableCount
    });
  }

  data.manifests = manifests;
  data.totalCount = data.items.length;
  data.processableCount = data.items.filter(i => i.isProcessable).length;
  data.nonProcessableCount = data.totalCount - data.processableCount;
  return data;
}

// Fast in-memory index for O(1) manifest item & box lookups
const manifestIndex = {
  byRawLower: new Map(),
  byCleanLower: new Map(),
  byDigits: new Map(),
  byCore9: new Map(),
  byIssn: new Map(),
  bySNo: new Map(),
  byBoxStrip: new Map(),
  itemCount: -1
};

function addToIndexMap(map, key, item) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  arr.push(item);
}

function rebuildManifestIndex() {
  manifestIndex.byRawLower.clear();
  manifestIndex.byCleanLower.clear();
  manifestIndex.byDigits.clear();
  manifestIndex.byCore9.clear();
  manifestIndex.byIssn.clear();
  manifestIndex.bySNo.clear();
  manifestIndex.byBoxStrip.clear();

  const items = Array.isArray(manifestData.items) ? manifestData.items : [];
  manifestIndex.itemCount = items.length;

  for (const item of items) {
    if (!item) continue;
    const itemIsbnRaw = String(item.isbn || '').trim();
    const rawLower = itemIsbnRaw.toLowerCase();
    const cleanLower = sanitizeIsbn(itemIsbnRaw).toLowerCase();
    const itemDigits = itemIsbnRaw.replace(/[^0-9Xx]/g, '');

    addToIndexMap(manifestIndex.byRawLower, rawLower, item);
    if (cleanLower !== rawLower) {
      addToIndexMap(manifestIndex.byCleanLower, cleanLower, item);
    }
    if (itemDigits) {
      addToIndexMap(manifestIndex.byDigits, itemDigits, item);
      if (itemDigits.length === 13 && itemDigits.startsWith('978')) {
        addToIndexMap(manifestIndex.byCore9, itemDigits.slice(3, 12), item);
      } else if (itemDigits.length >= 9) {
        addToIndexMap(manifestIndex.byCore9, itemDigits.slice(0, 9), item);
      }
    }
    if (item.printIssn) {
      const issnRaw = String(item.printIssn).trim().toLowerCase();
      const issnDigits = issnRaw.replace(/[^0-9Xx]/g, '');
      addToIndexMap(manifestIndex.byIssn, issnRaw, item);
      if (issnDigits && issnDigits !== issnRaw) {
        addToIndexMap(manifestIndex.byIssn, issnDigits, item);
      }
    }
    if (item.sNo) {
      addToIndexMap(manifestIndex.bySNo, String(item.sNo).trim(), item);
    }
    if (item.boxNumber) {
      addToIndexMap(manifestIndex.byBoxStrip, stripBoxForIndex(item.boxNumber), item);
    }
  }
  invalidateManifestResponseCache();
}

let manifestVersion = 0;
let cachedManifestJsonBuf = null;
let cachedManifestGzipBuf = null;
let cachedManifestSummaryJson = null;
const cachedBoxesListResponses = new Map(); // cacheKey -> { versionKey, payload }

function invalidateBoxesListResponseCache() {
  cachedBoxesListResponses.clear();
}

function invalidateManifestResponseCache() {
  manifestVersion++;
  cachedManifestJsonBuf = null;
  cachedManifestGzipBuf = null;
  cachedManifestSummaryJson = null;
  invalidateBoxesListResponseCache();
}

function getManifestResponseBuffers() {
  if (!cachedManifestJsonBuf) {
    const jsonStr = JSON.stringify(manifestData);
    cachedManifestJsonBuf = Buffer.from(jsonStr, 'utf8');
    // Compress asynchronously so large manifests never freeze the event loop
    const targetBuf = cachedManifestJsonBuf;
    const targetVersion = manifestVersion;
    zlib.gzip(targetBuf, { level: 4 }, (err, compressed) => {
      if (!err && compressed && targetVersion === manifestVersion && cachedManifestJsonBuf === targetBuf) {
        cachedManifestGzipBuf = compressed;
      }
    });
  }
  return { jsonBuf: cachedManifestJsonBuf, gzipBuf: cachedManifestGzipBuf };
}

function getManifestSummaryPayload() {
  if (!cachedManifestSummaryJson) {
    const clientCounts = { Jaguar: 0, Mustang: 0 };
    for (const item of (manifestData.items || [])) {
      const c = item.client || (isJaguarLot(item.lotNumber, item.project) ? 'Jaguar' : 'Mustang');
      clientCounts[c] = (clientCounts[c] || 0) + 1;
    }
    cachedManifestSummaryJson = {
      totalCount: manifestData.totalCount || (manifestData.items ? manifestData.items.length : 0),
      processableCount: manifestData.processableCount || 0,
      nonProcessableCount: manifestData.nonProcessableCount || 0,
      lastUpdated: manifestData.lastUpdated || null,
      filename: manifestData.filename || null,
      manifests: manifestData.manifests || [],
      clientCounts
    };
  }
  return cachedManifestSummaryJson;
}

if (fs.existsSync(MANIFEST_FILE)) {
  try {
    manifestData = fs.readJsonSync(MANIFEST_FILE);
    if (!Array.isArray(manifestData.items)) manifestData.items = [];
    let modifiedClients = false;
    for (const item of manifestData.items) {
      const correctClient = isJaguarLot(item.lotNumber, item.project, item.client) ? 'Jaguar' : 'Mustang';
      if (item.client !== correctClient) {
        item.client = correctClient;
        modifiedClients = true;
      }
    }
    const hasCombinedLots = Array.isArray(manifestData.manifests) && manifestData.manifests.some(m => m.lotNumbers && m.lotNumbers.length > 1);
    if (!Array.isArray(manifestData.manifests) || manifestData.manifests.length === 0 || hasCombinedLots || modifiedClients) {
      rebuildManifestHistory(manifestData);
      try { fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifestData), 'utf8'); } catch (e) {}
    }
    rebuildManifestIndex();
  } catch (err) {
    console.error('Failed to parse manifest.json:', err);
  }
}

let manifestWriteChain = Promise.resolve();
let manifestSaveSeq = 0;

function saveManifest() {
  rebuildManifestIndex();
  const { jsonBuf } = getManifestResponseBuffers();
  const seq = ++manifestSaveSeq;
  manifestWriteChain = manifestWriteChain.then(async () => {
    // Skip superseded snapshots so an older write can never overwrite a newer manifest
    if (seq !== manifestSaveSeq) return;
    const tmpFile = `${MANIFEST_FILE}.tmp_${Date.now()}_${seq}`;
    try {
      await fs.promises.writeFile(tmpFile, jsonBuf);
      await fs.move(tmpFile, MANIFEST_FILE, { overwrite: true });
    } catch (err) {
      await fs.remove(tmpFile).catch(() => {});
      console.error('Failed to save manifest.json:', err);
    }
  });
}

function getManifestVersionPayload() {
  return {
    totalCount: manifestData.totalCount || (Array.isArray(manifestData.items) ? manifestData.items.length : 0),
    manifestCount: Array.isArray(manifestData.manifests) ? manifestData.manifests.length : 0,
    lastUpdated: manifestData.lastUpdated || null,
    filename: manifestData.filename || null,
    stationRole: config.stationRole || 'box_level',
    stationName: getLocalStationName()
  };
}

function applyManifestSnapshot(incoming, options = {}) {
  const { allowEmpty = false, sourceStation = '' } = options;
  if (!incoming || !Array.isArray(incoming.items)) return false;
  if (!allowEmpty && incoming.items.length === 0) return false;

  const normalized = {
    items: incoming.items,
    manifests: Array.isArray(incoming.manifests) ? incoming.manifests : [],
    totalCount: incoming.items.length,
    processableCount: incoming.items.filter(i => i.isProcessable).length,
    nonProcessableCount: 0,
    lastUpdated: incoming.lastUpdated || new Date().toISOString(),
    filename: incoming.filename || null
  };
  normalized.nonProcessableCount = normalized.totalCount - normalized.processableCount;

  for (const item of normalized.items) {
    const correctClient = isJaguarLot(item.lotNumber, item.project, item.client) ? 'Jaguar' : 'Mustang';
    item.client = correctClient;
  }
  if (normalized.items.length > 0 && normalized.manifests.length === 0) {
    rebuildManifestHistory(normalized);
  }

  manifestData = normalized;
  saveManifest();
  broadcastSession('MANIFEST_UPDATED', {
    totalCount: manifestData.totalCount,
    lastUpdated: manifestData.lastUpdated,
    filename: manifestData.filename,
    sourceStation
  });
  setImmediate(() => {
    selfHealAllMetadataWithManifest(true).catch(() => {});
  });
  return true;
}

async function writeBufferAtomically(filePath, buffer) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  await fs.promises.writeFile(tmpPath, buffer);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.move(tmpPath, filePath, { overwrite: true });
      return true;
    } catch (moveErr) {
      if ((moveErr.code === 'EBUSY' || moveErr.code === 'EPERM') && attempt < 3) {
        await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
        continue;
      }
      await fs.remove(tmpPath).catch(() => {});
      throw moveErr;
    }
  }
  return false;
}

function getManifestItemsForBox(lotNumber, boxNumber) {
  if (!boxNumber || !manifestData.items || manifestData.items.length === 0) return [];
  if (manifestIndex.itemCount !== manifestData.items.length) {
    rebuildManifestIndex();
  }
  const stripped = stripBoxForIndex(boxNumber);
  if (!stripped) return [];
  const candidates = manifestIndex.byBoxStrip.get(stripped) || [];
  if (candidates.length === 0) return [];
  return candidates.filter(i =>
    isMatchingLotAndBox(i.lotNumber, i.boxNumber, lotNumber, boxNumber, { allowBothUnassigned: true })
  );
}

// Universal manifest lookup helper: O(1) indexed lookup for ISBN, sanitized, digits-only, ISSN, and copy names
function findManifestItem(identifier, targetClient = config.activeClient) {
  if (!identifier || !manifestData.items || manifestData.items.length === 0) return null;
  if (manifestIndex.itemCount !== manifestData.items.length) {
    rebuildManifestIndex();
  }

  const raw = String(identifier).trim();
  const rawLower = raw.toLowerCase();
  const cleanLower = sanitizeIsbn(raw).toLowerCase();
  const baseLower = getBaseIsbn(sanitizeIsbn(raw)).toLowerCase();
  const digitsOnly = raw.replace(/[^0-9Xx]/g, '');

  const candidateList = [];
  const seen = new Set();
  const pushCandidates = (arr) => {
    if (!arr) return;
    for (const it of arr) {
      if (!seen.has(it)) {
        seen.add(it);
        candidateList.push(it);
      }
    }
  };

  // 1. Direct & sanitized matches
  pushCandidates(manifestIndex.byRawLower.get(rawLower));
  pushCandidates(manifestIndex.byCleanLower.get(cleanLower));
  if (baseLower !== cleanLower) {
    pushCandidates(manifestIndex.byRawLower.get(baseLower));
    pushCandidates(manifestIndex.byCleanLower.get(baseLower));
  }

  // 2. Digits-only & ISBN-10/13 conversion matches
  if (digitsOnly.length > 0) {
    pushCandidates(manifestIndex.byDigits.get(digitsOnly));
    if (digitsOnly.length === 13 && digitsOnly.startsWith('978')) {
      pushCandidates(manifestIndex.byCore9.get(digitsOnly.slice(3, 12)));
    } else if (digitsOnly.length >= 9) {
      pushCandidates(manifestIndex.byCore9.get(digitsOnly.slice(0, 9)));
    }
  }

  // 3. ISSN matches
  pushCandidates(manifestIndex.byIssn.get(rawLower));
  if (digitsOnly.length > 0) {
    pushCandidates(manifestIndex.byIssn.get(digitsOnly));
  }

  // 4. sNo matches
  pushCandidates(manifestIndex.bySNo.get(raw));

  if (candidateList.length === 0) return null;

  // Helper to score bibliographic richness and merge non-empty fields across duplicate records
  const isCleanVal = (v) => {
    if (v === undefined || v === null) return false;
    const s = String(v).trim();
    return s !== '' && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined';
  };
  const bibScore = (it) =>
    (isCleanVal(it.publicationYear) ? 2 : 0) +
    (isCleanVal(it.volume) ? 2 : 0) +
    (isCleanVal(it.issues) ? 2 : 0) +
    (isCleanVal(it.publisher) ? 1 : 0) +
    (isCleanVal(it.printIssn) ? 1 : 0) +
    (isCleanVal(it.title) ? 1 : 0);

  let pool = candidateList;
  if (targetClient) {
    const targetLower = targetClient.toLowerCase();
    const clientMatches = candidateList.filter(item => {
      const itemClient = item.client || (isJaguarLot(item.lotNumber, item.project) ? 'Jaguar' : 'Mustang');
      return itemClient.toLowerCase() === targetLower;
    });
    if (clientMatches.length > 0) pool = clientMatches;
  }

  // Pick the most complete record in pool (breaking ties by most recently imported / last in array)
  let best = pool[pool.length - 1];
  let bestScore = bibScore(best);
  for (let i = pool.length - 2; i >= 0; i--) {
    const sc = bibScore(pool[i]);
    if (sc > bestScore) {
      best = pool[i];
      bestScore = sc;
    }
  }

  if (candidateList.length === 1) return best;

  // Fill any missing bibliographic fields from sibling records of the same ISBN so uploaded details are never null
  const enriched = { ...best };
  const fillFields = ['title', 'author', 'publisher', 'printIssn', 'publicationYear', 'volume', 'issues', 'parts', 'order', 'lotNumber', 'boxNumber'];
  for (const field of fillFields) {
    if (!isCleanVal(enriched[field])) {
      for (let i = candidateList.length - 1; i >= 0; i--) {
        if (isCleanVal(candidateList[i][field])) {
          enriched[field] = String(candidateList[i][field]).trim();
          break;
        }
      }
    }
  }
  return enriched;
}

/**
 * Universal Barcode & ISBN validation, de-duplication, and human-error guard.
 * Catches:
 * 1. Exact double-scans: "987456987987456987" -> cleans to "987456987"
 * 2. Merged scans: multiple ISBNs in one scan -> blocked
 * 3. Invalid characters/letters: "9z157326", "x3291047", "s9917362" -> blocked
 * 4. Manifest enforcement: rejects unmanifested barcodes when manifest is loaded
 * 5. Multi-client enforcement: blocks Jaguar ISBNs (Lot with J) in Mustang mode & vice-versa
 */
function validateAndCleanBarcode(input, manifestItems = [], activeClient = config.activeClient) {
  if (!input || typeof input !== 'string') {
    return { valid: false, cleaned: '', original: '', isDoubleScan: false, isMerged: false, error: 'Barcode/ISBN is required.' };
  }

  let raw = input.trim();
  const original = raw;

  // Strip accidental quotes or brackets
  raw = raw.replace(/^["'\[\(]+|["'\]\)]+$/g, '').trim();

  const checkClient = (item) => {
    if (!activeClient || !item) return { allowed: true };
    const itemClient = item.client || (isJaguarLot(item.lotNumber, item.project) ? 'Jaguar' : 'Mustang');
    if (itemClient.toLowerCase() !== activeClient.toLowerCase()) {
      const lotStr = item.lotNumber ? ` (Lot: ${item.lotNumber})` : '';
      return {
        allowed: false,
        itemClient,
        error: `Client Mismatch: This book belongs to ${itemClient}${lotStr}. Switch to ${itemClient} profile to process this book.`
      };
    }
    return { allowed: true, itemClient };
  };

  // 1. Check direct manifest match
  const directMatch = findManifestItem(raw, activeClient) || findManifestItem(raw, null);
  if (directMatch) {
    const clientValidation = checkClient(directMatch);
    if (!clientValidation.allowed) {
      return {
        valid: false,
        cleaned: raw,
        original,
        isDoubleScan: false,
        isMerged: false,
        clientMismatch: true,
        itemClient: clientValidation.itemClient,
        error: clientValidation.error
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

  // 2. Double-Scan Detection & Auto-Correction (e.g. 987456987987456987)
  if (raw.length >= 8 && raw.length % 2 === 0) {
    const halfLen = raw.length / 2;
    const firstHalf = raw.substring(0, halfLen);
    const secondHalf = raw.substring(halfLen);
    if (firstHalf.toLowerCase() === secondHalf.toLowerCase()) {
      const halfMatch = findManifestItem(firstHalf, activeClient) || findManifestItem(firstHalf, null);
      if (halfMatch) {
        const clientValidation = checkClient(halfMatch);
        if (!clientValidation.allowed) {
          return {
            valid: false,
            cleaned: firstHalf,
            original,
            isDoubleScan: true,
            isMerged: false,
            clientMismatch: true,
            itemClient: clientValidation.itemClient,
            error: clientValidation.error
          };
        }
      }
      return {
        valid: true,
        cleaned: halfMatch ? String(halfMatch.isbn).trim() : firstHalf,
        original,
        isDoubleScan: true,
        isMerged: false,
        manifestMatch: halfMatch || null
      };
    }
  }

  // Double 13-digit EAN/ISBN starting with 978 or 979
  if (raw.length >= 26) {
    const m = raw.match(/^(97[89]\d{10})(97[89]\d{10})$/);
    if (m && m[1] === m[2]) {
      const halfMatch = findManifestItem(m[1], activeClient) || findManifestItem(m[1], null);
      if (halfMatch) {
        const clientValidation = checkClient(halfMatch);
        if (!clientValidation.allowed) {
          return {
            valid: false,
            cleaned: m[1],
            original,
            isDoubleScan: true,
            isMerged: false,
            clientMismatch: true,
            itemClient: clientValidation.itemClient,
            error: clientValidation.error
          };
        }
      }
      return {
        valid: true,
        cleaned: halfMatch ? String(halfMatch.isbn).trim() : m[1],
        original,
        isDoubleScan: true,
        isMerged: false,
        manifestMatch: halfMatch || null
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
    const match = findManifestItem(cleanChars, activeClient) || 
                  findManifestItem(raw, activeClient) || 
                  findManifestItem(cleanChars, null) || 
                  findManifestItem(raw, null);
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

    const clientValidation = checkClient(match);
    if (!clientValidation.allowed) {
      return {
        valid: false,
        cleaned: raw,
        original,
        isDoubleScan: false,
        isMerged: false,
        clientMismatch: true,
        itemClient: clientValidation.itemClient,
        error: clientValidation.error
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

// Automatically synchronizes and self-heals all metadata files with manifest Lot, Box, and Title info
async function selfHealAllMetadataWithManifest(force = false) {
  if (!manifestData.items || manifestData.items.length === 0 || !fs.existsSync(config.storagePath)) return;
  try {
    const metaDir = getMetadataDir();
    if (!fs.existsSync(metaDir)) return;

    const healMarkerPath = path.join(metaDir, '.self_heal_state.json');
    const currentSignature = `${manifestData.lastUpdated || ''}|${manifestData.totalCount || manifestData.items.length}|${config.storagePath}|boxbackfill-v1`;
    if (!force && fs.existsSync(healMarkerPath)) {
      try {
        const marker = await fs.readJson(healMarkerPath);
        if (marker && marker.signature === currentSignature) {
          return;
        }
      } catch (e) {}
    }

    const metaFiles = await fs.readdir(metaDir);
    let healedCount = 0;
    let processed = 0;

    for (const f of metaFiles) {
      if (!f.endsWith('.json') || f.startsWith('.')) continue;
      processed++;
      if (processed % 40 === 0) {
        await new Promise(r => setImmediate(r));
      }
      const cleanIsbn = f.slice(0, -5);
      const metaPath = path.join(metaDir, f);
      let metadata = await fs.readJson(metaPath).catch(() => null);
      if (!metadata) continue;

      const baseIsbn = metadata.isbn || getBaseIsbn(cleanIsbn);
      const manifestMatch = findManifestItem(baseIsbn) || findManifestItem(cleanIsbn);

      if (manifestMatch) {
        let modified = false;

        // Self-heal Lot Number if missing or generic
        const isCurrentLotGeneric = !metadata.lotNumber || 
          metadata.lotNumber === 'Unassigned' || 
          metadata.lotNumber === 'Unassigned Lot' || 
          (metadata.lotNumber === 'Lot-1' && manifestMatch.lotNumber && manifestMatch.lotNumber !== 'Lot-1');

        if (isCurrentLotGeneric && manifestMatch.lotNumber) {
          metadata.lotNumber = manifestMatch.lotNumber;
          modified = true;
        }

        // Self-heal Box Number if missing or generic
        const isCurrentBoxGeneric = !metadata.boxNumber || 
          metadata.boxNumber === 'Unassigned' || 
          metadata.boxNumber === 'Unassigned Box';

        if (isCurrentBoxGeneric && manifestMatch.boxNumber) {
          metadata.boxNumber = manifestMatch.boxNumber;
          modified = true;
        }

        // Self-heal Book Details if missing
        if (!metadata.bookDetails && manifestMatch.title) {
          metadata.bookDetails = {
            title: manifestMatch.title,
            authors: manifestMatch.author || '',
            publisher: manifestMatch.publisher || '',
            publishYear: manifestMatch.publicationYear || '',
            printIssn: manifestMatch.printIssn || '',
            volume: manifestMatch.volume || '',
            issues: manifestMatch.issues || '',
            source: 'Manifest'
          };
          modified = true;
        }

        if (modified) {
          metadata.updatedAt = new Date().toISOString();
          await fs.writeJson(metaPath, metadata, { spaces: 2 });
          updateMetadataIndexEntry(cleanIsbn, metadata);
          healedCount++;
        }

        // Backfill _boxes/<Lot>__<Box> if Box A (shot 1) or Box B (shot 2) was captured in the ISBN folder
        // before the manifest had Lot/Box info (or if the _boxes copy is missing)
        if (metadata.lotNumber && !isUnassignedLot(metadata.lotNumber) && metadata.boxNumber && canonicalizeBoxNumber(metadata.boxNumber)) {
          const hasLocalShot1 = Boolean(metadata.shots?.[1] && !metadata.shots[1].inheritedFromBox);
          const hasLocalShot2 = Boolean(metadata.shots?.[2] && !metadata.shots[2].inheritedFromBox);
          if (hasLocalShot1 || hasLocalShot2) {
            const existingBoxShots = getBoxShots(metadata.lotNumber, metadata.boxNumber);
            const needBackfill1 = hasLocalShot1 && !existingBoxShots.hasBoxShot;
            const needBackfill2 = hasLocalShot2 && !existingBoxShots.hasUnboxShot;
            if (needBackfill1 || needBackfill2) {
              const isbnFolder = getFolderForIdentifier(cleanIsbn);
              const targetClient = isJaguarLot(metadata.lotNumber) ? 'Jaguar' : 'Mustang';
              if (needBackfill1) {
                const s1File = findShotFileInFolder(isbnFolder, 1, cleanIsbn);
                if (s1File) {
                  const s1Path = path.join(isbnFolder, s1File);
                  if (isValidImageFile(s1Path)) {
                    const buf1 = await fs.readFile(s1Path).catch(() => null);
                    if (buf1) {
                      await saveBoxShotToFile(
                        metadata.lotNumber,
                        metadata.boxNumber,
                        1,
                        buf1,
                        metadata.shots[1]?.blurScore ?? null,
                        targetClient,
                        metadata.station || getLocalStationName(),
                        metadata.shots[1]?.savedAt || null
                      ).catch(() => {});
                    }
                  }
                }
              }
              if (needBackfill2) {
                const s2File = findShotFileInFolder(isbnFolder, 2, cleanIsbn);
                if (s2File) {
                  const s2Path = path.join(isbnFolder, s2File);
                  if (isValidImageFile(s2Path)) {
                    const buf2 = await fs.readFile(s2Path).catch(() => null);
                    if (buf2) {
                      await saveBoxShotToFile(
                        metadata.lotNumber,
                        metadata.boxNumber,
                        2,
                        buf2,
                        metadata.shots[2]?.blurScore ?? null,
                        targetClient,
                        metadata.station || getLocalStationName(),
                        metadata.shots[2]?.savedAt || null
                      ).catch(() => {});
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    try {
      await fs.writeJson(healMarkerPath, { signature: currentSignature, updatedAt: new Date().toISOString() });
    } catch (e) {}

    if (healedCount > 0) {
      console.log(`[Manifest Self-Heal] Successfully synced Lot & Box info for ${healedCount} journal(s) from manifest!`);
    }
  } catch (err) {
    console.warn('[Manifest Self-Heal Warning]', err.message);
  }
}

// Ensure storage directory exists
try {
  fs.ensureDirSync(config.storagePath);
  console.log(`[Storage] Storage directory ready at: ${config.storagePath}`);
} catch (err) {
  console.error(`[Storage] Failed to create default storage path (${config.storagePath}), falling back to local storage.`, err);
  config.storagePath = path.resolve(__dirname, 'storage/journal_proofs');
  fs.ensureDirSync(config.storagePath);
}

// Clean up empty proof folders (run once at startup with event-loop yielding)
async function cleanupEmptyProofFolders() {
  try {
    if (!fs.existsSync(config.storagePath)) return;
    const entries = await fs.readdir(config.storagePath, { withFileTypes: true });
    let count = 0;
    for (const entry of entries) {
      count++;
      if (count % 50 === 0) {
        await new Promise(r => setImmediate(r));
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
        const folder = path.join(config.storagePath, entry.name);

        // If this is a separated part directory (e.g. 2006348420_Part1), auto-merge into single base ISBN folder
        if (/_Part\d+$/i.test(entry.name)) {
          const baseName = getBaseIsbn(entry.name);
          const baseFolder = path.join(config.storagePath, baseName);
          try {
            await fs.ensureDir(baseFolder);
            const partFiles = await fs.readdir(folder);
            for (const pf of partFiles) {
              await fs.move(path.join(folder, pf), path.join(baseFolder, pf), { overwrite: true });
            }
            await fs.remove(folder);
            console.log(`[Storage] Auto-merged separated part folder into base ISBN folder: ${entry.name} -> ${baseName}`);
            continue;
          } catch (e) {}
        }

        const files = await fs.readdir(folder);
        const imageFiles = files.filter(f => /\.(jpe?g|png|webp)$/i.test(f));
        if (imageFiles.length === 0) {
          await fs.remove(folder);
          console.log(`[Storage] Auto-cleaned empty/abandoned folder: ${entry.name}`);
        }
      }
    }
  } catch (err) {
    console.warn('[Storage] Cleanup empty folders warning:', err.message);
  }
}

// Fast O(1) cleanup for a single abandoned ISBN folder without scanning the entire storage drive
async function cleanupSingleEmptyProofFolder(identifier) {
  if (!identifier || typeof identifier !== 'string') return;
  try {
    const cleanId = sanitizeIsbn(identifier);
    if (!cleanId || cleanId.startsWith('_') || cleanId.startsWith('.') || cleanId.startsWith('BOX_')) return;
    const folder = getFolderForIdentifier(cleanId);
    if (!folder || !fs.existsSync(folder)) return;
    const files = await fs.readdir(folder);
    const imageFiles = files.filter(f => /\.(jpe?g|png|webp)$/i.test(f));
    if (imageFiles.length === 0) {
      await fs.remove(folder);
    }
  } catch (e) {}
}

// Per-peer LAN reachability circuit-breaker & multi-PC registry (supports 7+ workstations)
const PEER_FAILURE_COOLDOWN_MS = 8000;
const discoveredPeers = new Set(); // "ip:port" (kept for backward compatibility)
const peerRegistry = new Map();    // "ip:port" -> { address, ip, port, hostname, stationName, stationRole, source, reachable, lastSeen, lastFailure }

function getLocalStationName() {
  const explicit = (config.stationName || '').trim();
  if (explicit) return explicit;
  const wm = (config.watermarkStation || '').trim();
  if (wm && wm !== 'Station-01') return wm;
  return os.hostname() || 'Station-01';
}

function normalizePeerAddr(rawInput, defaultPort = null) {
  if (!rawInput || typeof rawInput !== 'string') return '';
  let cleaned = rawInput.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
  if (!cleaned) return '';
  const fallbackPort = parseInt(defaultPort || config.peerPort || PORT || 3001, 10) || 3001;
  let ip = cleaned;
  let port = fallbackPort;
  if (cleaned.includes(':')) {
    const parts = cleaned.split(':');
    ip = parts[0].trim();
    const parsedPort = parseInt(parts[1], 10);
    if (!Number.isNaN(parsedPort) && parsedPort > 0) port = parsedPort;
  }
  if (!ip || ip === '127.0.0.1' || ip === 'localhost' || ip === '::1') return '';
  const myIps = new Set(getNetworkIps().map(i => i.address));
  if (myIps.has(ip)) return '';
  return `${ip}:${port}`;
}

function getManualPeerAddrs() {
  const set = new Set();
  if (Array.isArray(config.peerIps)) {
    for (const raw of config.peerIps) {
      const addr = normalizePeerAddr(raw, config.peerPort || 3001);
      if (addr) set.add(addr);
    }
  }
  if (config.peerIp) {
    const addr = normalizePeerAddr(config.peerIp, config.peerPort || 3001);
    if (addr) set.add(addr);
  }
  return Array.from(set);
}

function registerPeer(rawAddr, info = {}) {
  const addr = normalizePeerAddr(rawAddr, info.port || config.peerPort || 3001);
  if (!addr) return null;
  const [ip, portStr] = addr.split(':');
  const port = parseInt(portStr, 10) || 3001;
  discoveredPeers.add(addr);
  const existing = peerRegistry.get(addr) || {
    address: addr,
    ip,
    port,
    hostname: '',
    stationName: '',
    stationRole: '',
    source: info.source || 'udp',
    reachable: true,
    lastSeen: Date.now(),
    lastFailure: 0
  };
  const updated = {
    ...existing,
    ip,
    port,
    hostname: info.hostname || existing.hostname,
    stationName: info.stationName || existing.stationName,
    stationRole: info.stationRole || existing.stationRole,
    source: info.source || existing.source,
    reachable: info.reachable !== undefined ? Boolean(info.reachable) : existing.reachable,
    lastSeen: info.touchLastSeen === false ? existing.lastSeen : Date.now(),
    lastFailure: info.reachable === true ? 0 : existing.lastFailure
  };
  peerRegistry.set(addr, updated);
  return updated;
}

function isPeerAvailable(peerAddr) {
  if (!config.peerSyncEnabled || !peerAddr) return false;
  const entry = peerRegistry.get(peerAddr);
  if (!entry || entry.lastFailure === 0) return true;
  return (Date.now() - entry.lastFailure) >= PEER_FAILURE_COOLDOWN_MS;
}

function isPeerReachable() {
  if (!config.peerSyncEnabled) return false;
  const peers = getAllTargetPeers();
  if (peers.length === 0) return false;
  return peers.some(addr => {
    const entry = peerRegistry.get(addr);
    return entry ? entry.reachable : false;
  });
}

function markPeerSuccess(peerAddr = null, info = {}) {
  const addr = peerAddr ? normalizePeerAddr(peerAddr) : (config.peerIp ? normalizePeerAddr(config.peerIp, config.peerPort) : '');
  if (!addr) return;
  registerPeer(addr, { ...info, reachable: true });
}

function markPeerFailure(peerAddr = null) {
  const addr = peerAddr ? normalizePeerAddr(peerAddr) : (config.peerIp ? normalizePeerAddr(config.peerIp, config.peerPort) : '');
  if (!addr) return;
  const entry = peerRegistry.get(addr) || registerPeer(addr, { reachable: false, touchLastSeen: false });
  if (entry) {
    entry.reachable = false;
    entry.lastFailure = Date.now();
    peerRegistry.set(addr, entry);
  }
}

function getAllTargetPeers() {
  if (!config.peerSyncEnabled) return [];
  const peers = new Set();
  for (const addr of getManualPeerAddrs()) {
    peers.add(addr);
  }
  for (const p of discoveredPeers) {
    const norm = normalizePeerAddr(p);
    if (norm) peers.add(norm);
  }
  return Array.from(peers);
}

// Primary Box Source peers: PC 1 & PC 2 (box_level / all_in_one / box_spine), manual peers, and unknown-role peers.
function getPrimaryBoxSourcePeers() {
  if (!config.peerSyncEnabled) return [];
  const manualSet = new Set(getManualPeerAddrs());
  const candidates = getAllTargetPeers().filter(addr => {
    const entry = peerRegistry.get(addr);
    if (!entry) return true;
    return entry.stationRole !== 'book_level' || manualSet.has(addr);
  });
  candidates.sort((a, b) => {
    const ea = peerRegistry.get(a);
    const eb = peerRegistry.get(b);
    const score = (e, addr) => {
      if (e?.stationRole === 'box_level') return 0;
      if (e?.stationRole === 'all_in_one' || e?.stationRole === 'box_spine') return 1;
      if (manualSet.has(addr)) return 2;
      return 3;
    };
    return score(ea, a) - score(eb, b);
  });
  return candidates;
}

// Relay fallback peers: book_level stations (PC 3-7) queried only when primary Box PCs are unavailable/missing a shot.
function getFallbackRelayPeers() {
  if (!config.peerSyncEnabled) return [];
  const primarySet = new Set(getPrimaryBoxSourcePeers());
  return getAllTargetPeers().filter(addr => !primarySet.has(addr));
}

// Smart Box Source peers: primary Box PCs first, then book_level peers as last-resort fallback
// so every PC can still receive Box A & Box B even if a Box PC is busy/offline or misconfigured.
function getBoxSourcePeers() {
  if (!config.peerSyncEnabled) return [];
  return [...getPrimaryBoxSourcePeers(), ...getFallbackRelayPeers()];
}

function getDetailedPeerList() {
  const manualSet = new Set(getManualPeerAddrs());
  const allAddrs = new Set([...manualSet, ...getAllTargetPeers()]);
  const list = [];
  for (const addr of allAddrs) {
    const [ip, portStr] = addr.split(':');
    const port = parseInt(portStr, 10) || 3001;
    const entry = peerRegistry.get(addr);
    const stationRole = entry?.stationRole || '';
    const isManual = manualSet.has(addr);
    const isBoxSource = stationRole === 'box_level' || stationRole === 'all_in_one' || stationRole === 'box_spine' || (!stationRole && isManual);
    list.push({
      address: addr,
      ip,
      port,
      hostname: entry?.hostname || '',
      stationName: entry?.stationName || entry?.hostname || ip,
      stationRole,
      reachable: entry ? Boolean(entry.reachable) : false,
      isManual,
      isBoxSource,
      lastSeen: entry?.lastSeen || 0
    });
  }
  // Sort: Box Stations first, then reachable, then by stationName/ip
  list.sort((a, b) => {
    if (a.isBoxSource !== b.isBoxSource) return a.isBoxSource ? -1 : 1;
    if (a.reachable !== b.reachable) return a.reachable ? -1 : 1;
    return (a.stationName || a.ip).localeCompare(b.stationName || b.ip);
  });
  return list;
}

// Seed peerRegistry with any manually saved peerIps on startup
for (const savedAddr of getManualPeerAddrs()) {
  registerPeer(savedAddr, { source: 'manual', reachable: false, touchLastSeen: false });
}

function getPreferredLanIp() {
  const ips = getNetworkIps().filter(i => i.address && !i.address.startsWith('169.254.'));
  if (ips.length === 0) return '';
  const isVirtualIface = (name = '') => /vethernet|wsl|docker|virtualbox|vmware|loopback|hyper-v|vpn|tun|tap/i.test(name);
  const physical = ips.filter(i => !isVirtualIface(i.interface));
  return (physical[0] || ips[0]).address || '';
}

function getLocalHeadersForPeer() {
  const primaryIp = getPreferredLanIp();
  return {
    'X-Peer-Ip': primaryIp,
    'X-Peer-Port': String(PORT),
    'X-Peer-Station': getLocalStationName(),
    'X-Peer-Role': config.stationRole || 'box_level'
  };
}

// Proactive UDP Auto-Discovery Beacon & Listener on LAN port 3002
const UDP_DISCOVERY_PORT = 3002;
let udpSocket = null;

function setupPeerDiscovery() {
  try {
    udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    udpSocket.on('error', (err) => {
      console.warn('[UDP Discovery] Socket error:', err.message);
      try { udpSocket.close(); } catch (e) {}
      udpSocket = null;
    });

    udpSocket.on('message', (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString());
        if (data && data.app === 'JournalInventory') {
          const senderIp = rinfo.address;
          const myIps = new Set(getNetworkIps().map(i => i.address));
          if (!myIps.has(senderIp) && senderIp !== '127.0.0.1' && senderIp !== 'localhost') {
            const peerPort = data.port || 3001;
            const peerAddr = `${senderIp}:${peerPort}`;
            const wasDiscovered = discoveredPeers.has(peerAddr);
            registerPeer(peerAddr, {
              hostname: data.host || '',
              stationName: data.stationName || data.host || '',
              stationRole: data.stationRole || '',
              source: 'udp',
              reachable: true
            });

            if (!wasDiscovered) {
              console.log(`[UDP Discovery] Auto-discovered peer workstation: ${peerAddr} (${data.stationName || data.host || 'PC'} | role=${data.stationRole || 'unknown'})`);
              broadcastSession('PEER_CONNECTED', {
                peerIp: senderIp,
                peerPort,
                stationName: data.stationName || data.host || '',
                stationRole: data.stationRole || ''
              });
              // Immediately pull manifest & box shots when a new peer comes online
              setImmediate(() => {
                syncManifestFromPeers().catch(() => {});
                syncAllBoxShotsFromPeer().catch(() => {});
              });
            }

            if (!config.peerIp) {
              config.peerIp = senderIp;
              config.peerPort = peerPort;
              saveConfig();
            }
          }
        }
      } catch (e) {}
    });

    udpSocket.bind(UDP_DISCOVERY_PORT, () => {
      try {
        udpSocket.setBroadcast(true);
        console.log(`[UDP Discovery] Listening for peer workstations on UDP port ${UDP_DISCOVERY_PORT}...`);
      } catch (e) {}
    });
  } catch (err) {
    console.warn('[UDP Discovery] Initialization notice:', err.message);
  }

  // Periodic broadcast beacon every 4 seconds (only when sync is enabled)
  setInterval(() => {
    if (!udpSocket || !config.peerSyncEnabled) return;
    try {
      const beacon = Buffer.from(JSON.stringify({
        app: 'JournalInventory',
        port: PORT,
        host: os.hostname(),
        stationName: getLocalStationName(),
        stationRole: config.stationRole || 'box_level'
      }));
      udpSocket.send(beacon, 0, beacon.length, UDP_DISCOVERY_PORT, '255.255.255.255', () => {});
    } catch (e) {}
  }, 4000);
}

// Background Subnet Scanner fallback in case UDP broadcast is filtered by network router
let isScanningSubnet = false;
async function scanLocalSubnetForPeers() {
  if (!config.peerSyncEnabled) return [];
  if (isScanningSubnet) return [];
  isScanningSubnet = true;
  const localIps = getNetworkIps().filter(i => i.address && !i.address.startsWith('169.254.'));
  if (localIps.length === 0) {
    isScanningSubnet = false;
    return [];
  }

  const isVirtualIface = (name = '') => /vethernet|wsl|docker|virtualbox|vmware|loopback|hyper-v|vpn|tun|tap/i.test(name);
  const orderedIps = [
    ...localIps.filter(i => !isVirtualIface(i.interface)),
    ...localIps.filter(i => isVirtualIface(i.interface))
  ];
  const subnetBases = Array.from(new Set(
    orderedIps.map(i => i.address.substring(0, i.address.lastIndexOf('.')))
  )).slice(0, 3);
  const myIps = new Set(localIps.map(i => i.address));
  const foundPeers = [];

  try {
    const batchSize = 35;
    for (const subnetBase of subnetBases) {
      for (let start = 1; start < 255; start += batchSize) {
        const promises = [];
        for (let i = start; i < start + batchSize && i < 255; i++) {
          const targetIp = `${subnetBase}.${i}`;
          if (myIps.has(targetIp)) continue;

          promises.push(
            fetch(`http://${targetIp}:${PORT}/api/health`, {
              headers: getLocalHeadersForPeer(),
              signal: AbortSignal.timeout(450)
            }).then(async res => {
              if (!res.ok) return null;
              const health = await res.json().catch(() => ({}));
              return { ip: targetIp, health };
            }).catch(() => null)
          );
        }
        const results = await Promise.all(promises);
        for (const r of results) {
          if (r && r.ip) {
            const peerAddr = `${r.ip}:${PORT}`;
            registerPeer(peerAddr, {
              hostname: r.health?.hostname || '',
              stationName: r.health?.stationName || r.health?.hostname || '',
              stationRole: r.health?.stationRole || '',
              source: 'subnet',
              reachable: true
            });
            foundPeers.push(r.ip);
            if (!config.peerIp) {
              config.peerIp = r.ip;
              config.peerPort = PORT;
              saveConfig();
            }
            broadcastSession('PEER_CONNECTED', {
              peerIp: r.ip,
              peerPort: PORT,
              stationName: r.health?.stationName || '',
              stationRole: r.health?.stationRole || ''
            });
          }
        }
      }
    }
  } catch (e) {
  } finally {
    isScanningSubnet = false;
  }
  return foundPeers;
}

// Auto-discover peer PC when it queries this workstation over LAN
app.use((req, res, next) => {
  const headerPeerIp = typeof req.headers['x-peer-ip'] === 'string' ? req.headers['x-peer-ip'].trim() : '';
  const headerPeerPort = req.headers['x-peer-port'] || '3001';
  const headerPeerStation = typeof req.headers['x-peer-station'] === 'string' ? req.headers['x-peer-station'].trim() : '';
  const headerPeerRole = typeof req.headers['x-peer-role'] === 'string' ? req.headers['x-peer-role'].trim() : '';
  const socketRemoteIp = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '').trim();
  const isValidSocketPeer = Boolean(
    socketRemoteIp &&
    socketRemoteIp !== '127.0.0.1' &&
    socketRemoteIp !== '::1' &&
    socketRemoteIp !== 'localhost'
  );

  // Prefer the actual socket IP the peer reached us from (avoids registering unreachable VPN/WSL/virtual NIC IPs from X-Peer-Ip)
  if (headerPeerIp || req.path.startsWith('/api/sync/') || (req.path === '/api/boxes/list' && req.query.all === 'true')) {
    const resolvedIp = isValidSocketPeer ? socketRemoteIp : headerPeerIp;
    const resolvedPort = headerPeerPort || String(config.peerPort || 3001);
    const peerAddr = resolvedIp ? normalizePeerAddr(`${resolvedIp}:${resolvedPort}`) : '';
    if (peerAddr) {
      registerPeer(peerAddr, {
        stationName: headerPeerStation || undefined,
        stationRole: headerPeerRole || undefined,
        source: 'inbound',
        reachable: true
      });
      if (!config.peerIp) {
        config.peerIp = resolvedIp;
        config.peerPort = parseInt(resolvedPort, 10) || 3001;
        saveConfig();
      }
    }
  }
  next();
});

cleanupEmptyProofFolders();

function saveConfig() {
  try {
    fs.writeJsonSync(CONFIG_FILE, config, { spaces: 2 });
  } catch (err) {
    console.error('Failed to save config:', err);
  }
}

// -------------------------------------------------------------
// Centralized Metadata Management (.metadata/ directory)
// Keeps photo folders clean so ONLY pictures are inside each folder
// -------------------------------------------------------------
function getMetadataDir() {
  const metaDir = path.join(config.storagePath, '.metadata');
  if (!fs.existsSync(metaDir)) {
    try { fs.mkdirpSync(metaDir); } catch (e) {}
  }
  return metaDir;
}

function getMetadataPath(cleanIsbn) {
  return path.join(getMetadataDir(), `${cleanIsbn}.json`);
}

function readIsbnMetadata(cleanIsbn) {
  if (!cleanIsbn) return null;
  const newPath = getMetadataPath(cleanIsbn);
  if (fs.existsSync(newPath)) {
    try { return fs.readJsonSync(newPath); } catch (e) {}
  }

  // Check all client profiles .metadata directories (e.g. Jaguar, Mustang)
  if (config.clientProfiles) {
    for (const p of Object.values(config.clientProfiles)) {
      if (p.storagePath) {
        const altMeta = path.join(p.storagePath, '.metadata', `${cleanIsbn}.json`);
        if (fs.existsSync(altMeta)) {
          try { return fs.readJsonSync(altMeta); } catch (e) {}
        }
      }
    }
  }

  // Check parent legacy .metadata directory (e.g. C:\Journal_Proofs\.metadata)
  if (config.storagePath) {
    const parentMetaPath = path.join(path.dirname(config.storagePath), '.metadata', `${cleanIsbn}.json`);
    if (fs.existsSync(parentMetaPath)) {
      try { return fs.readJsonSync(parentMetaPath); } catch (e) {}
    }
  }

  // Backwards-compatible check: legacy metadata.json inside photo folder
  // Directly check physical candidate directory paths without calling getFolderForIdentifier (avoids any recursion)
  const candidateFolders = [];
  if (config.storagePath) {
    candidateFolders.push(path.join(config.storagePath, cleanIsbn));
    candidateFolders.push(path.join(path.dirname(config.storagePath), cleanIsbn));
  }
  if (config.clientProfiles) {
    for (const p of Object.values(config.clientProfiles)) {
      if (p.storagePath && p.storagePath !== config.storagePath) {
        candidateFolders.push(path.join(p.storagePath, cleanIsbn));
      }
    }
  }
  for (const cFolder of candidateFolders) {
    const legacyPath = path.join(cFolder, 'metadata.json');
    if (fs.existsSync(legacyPath)) {
      try {
        const data = fs.readJsonSync(legacyPath);
        // Auto-migrate legacy metadata.json out of the photo folder
        try {
          fs.writeJsonSync(newPath, data, { spaces: 2 });
          fs.removeSync(legacyPath);
          console.log(`[Metadata Migration] Migrated metadata.json for ${cleanIsbn} to .metadata/ directory`);
        } catch (migErr) {}
        return data;
      } catch (e) {}
    }
  }
  return null;
}

// Fast Persistent In-Memory Metadata Index for Box & Cloud Verification calculation
// Loaded asynchronously in yielded batches and updated incrementally on every saveIsbnMetadata()
let cachedMetadataIndex = null;
let cachedMetadataIndexTimestamp = 0;
let metadataIndexRefreshPromise = null;
let metadataIndexVersion = 0;
const METADATA_INDEX_TTL_MS = 300000; // 5 minutes stale-while-revalidate (incremental updates keep it fresh immediately)

function buildMetadataSummary(meta) {
  if (!meta) return null;
  const hasS3 = Boolean(meta.s3Upload?.uploadedAt);
  const isVerified = Boolean(
    meta.s3Upload?.cloudVerified === true ||
    (hasS3 && (meta.s3Upload?.fileCount >= 7 || meta.isComplete))
  );
  return {
    isComplete: Boolean(meta.isComplete),
    cloudVerified: isVerified,
    s3Uploaded: hasS3,
    s3FolderUri: meta.s3Upload?.s3FolderUri || null,
    fileCount: meta.s3Upload?.fileCount || 0,
    lotNumber: meta.lotNumber || '',
    boxNumber: meta.boxNumber || ''
  };
}

function updateMetadataIndexEntry(cleanIsbn, meta) {
  if (!cleanIsbn || !meta) return;
  if (cachedMetadataIndex) {
    const summary = buildMetadataSummary(meta);
    if (summary) {
      cachedMetadataIndex.set(cleanIsbn, summary);
    }
  }
  metadataIndexVersion++;
  if (typeof invalidateBoxesListResponseCache === 'function') {
    invalidateBoxesListResponseCache();
  }
}

function invalidateMetadataIndex() {
  // Mark stale for background refresh rather than dropping warm cache & stalling requests
  cachedMetadataIndexTimestamp = 0;
  metadataIndexVersion++;
  if (typeof invalidateBoxesListResponseCache === 'function') {
    invalidateBoxesListResponseCache();
  }
  refreshMetadataIndexAsync().catch(() => {});
}

async function refreshMetadataIndexAsync() {
  if (metadataIndexRefreshPromise) {
    return metadataIndexRefreshPromise;
  }

  metadataIndexRefreshPromise = (async () => {
    const map = new Map();
    const candidateMetaDirs = [];
    if (config.storagePath) {
      candidateMetaDirs.push(path.join(config.storagePath, '.metadata'));
      candidateMetaDirs.push(path.join(path.dirname(config.storagePath), '.metadata'));
    }
    if (config.clientProfiles) {
      for (const p of Object.values(config.clientProfiles)) {
        if (p.storagePath) {
          candidateMetaDirs.push(path.join(p.storagePath, '.metadata'));
        }
      }
    }

    const seenDirs = new Set();
    const BATCH_SIZE = 48;

    for (const dir of candidateMetaDirs) {
      if (!dir || seenDirs.has(dir) || !fs.existsSync(dir)) continue;
      seenDirs.add(dir);
      try {
        const files = await fs.readdir(dir);
        const jsonFiles = files.filter(f => f.endsWith('.json') && !f.startsWith('.'));
        for (let i = 0; i < jsonFiles.length; i += BATCH_SIZE) {
          const batch = jsonFiles.slice(i, i + BATCH_SIZE);
          await Promise.all(batch.map(async (f) => {
            const cleanIsbn = f.slice(0, -5);
            if (map.has(cleanIsbn)) return;
            try {
              const raw = await fs.promises.readFile(path.join(dir, f), 'utf8');
              const meta = JSON.parse(raw);
              const summary = buildMetadataSummary(meta);
              if (summary) map.set(cleanIsbn, summary);
            } catch (e) {}
          }));
          await new Promise(r => setImmediate(r));
        }
      } catch (e) {}
    }

    cachedMetadataIndex = map;
    cachedMetadataIndexTimestamp = Date.now();
    metadataIndexVersion++;
    if (typeof invalidateBoxesListResponseCache === 'function') {
      invalidateBoxesListResponseCache();
    }
    return map;
  })().finally(() => {
    metadataIndexRefreshPromise = null;
  });

  return metadataIndexRefreshPromise;
}

function getMetadataIndex() {
  const now = Date.now();
  if (cachedMetadataIndex) {
    if ((now - cachedMetadataIndexTimestamp) >= METADATA_INDEX_TTL_MS && !metadataIndexRefreshPromise) {
      refreshMetadataIndexAsync().catch(() => {});
    }
    return cachedMetadataIndex;
  }
  // Never block the event loop synchronously; trigger async load and return empty Map until ready
  refreshMetadataIndexAsync().catch(() => {});
  return new Map();
}

async function getMetadataIndexAsync() {
  const now = Date.now();
  if (cachedMetadataIndex) {
    if ((now - cachedMetadataIndexTimestamp) >= METADATA_INDEX_TTL_MS && !metadataIndexRefreshPromise) {
      refreshMetadataIndexAsync().catch(() => {});
    }
    return cachedMetadataIndex;
  }
  return await refreshMetadataIndexAsync();
}

async function saveIsbnMetadata(cleanIsbn, metadata) {
  if (!cleanIsbn || !metadata) return metadata;
  const isJag = metadata?.client === 'Jaguar' || isJaguarLot(metadata?.lotNumber, metadata?.project, metadata?.client);
  const targetClient = isJag ? 'Jaguar' : (config.activeClient || 'Mustang');
  const targetStorage = config.clientProfiles?.[targetClient]?.storagePath || config.storagePath;
  const targetMetaDir = path.join(targetStorage, '.metadata');
  await fs.ensureDir(targetMetaDir);
  const primaryPath = path.join(targetMetaDir, `${cleanIsbn}.json`);
  await fs.writeJson(primaryPath, metadata, { spaces: 2 });

  // Mirror to active config.storagePath if different
  if (config.storagePath && config.storagePath !== targetStorage) {
    try {
      const mirrorDir = path.join(config.storagePath, '.metadata');
      await fs.ensureDir(mirrorDir);
      await fs.writeJson(path.join(mirrorDir, `${cleanIsbn}.json`), metadata, { spaces: 2 });
    } catch (e) {}
  }

  // Clean up any legacy metadata.json from candidate photo folders so only pictures remain
  const candidateFolders = [];
  if (config.storagePath) candidateFolders.push(path.join(config.storagePath, cleanIsbn));
  if (config.clientProfiles) {
    for (const p of Object.values(config.clientProfiles)) {
      if (p.storagePath && p.storagePath !== config.storagePath) {
        candidateFolders.push(path.join(p.storagePath, cleanIsbn));
      }
    }
  }
  for (const cFolder of candidateFolders) {
    const legacyPath = path.join(cFolder, 'metadata.json');
    if (fs.existsSync(legacyPath)) {
      try { await fs.remove(legacyPath); } catch (e) {}
    }
  }
  updateMetadataIndexEntry(cleanIsbn, metadata);
  return metadata;
}

// Background cleanup: migrate all legacy metadata.json files out of photo folders
async function migrateAllLegacyMetadata() {
  try {
    if (!fs.existsSync(config.storagePath)) return;
    const entries = await fs.readdir(config.storagePath, { withFileTypes: true });
    let migratedCount = 0;
    let processed = 0;
    for (const dirent of entries) {
      processed++;
      if (processed % 50 === 0) {
        await new Promise(r => setImmediate(r));
      }
      if (!dirent.isDirectory()) continue;
      const entry = dirent.name;
      if (entry.startsWith('.') || entry.startsWith('_')) continue;
      const folderPath = path.join(config.storagePath, entry);

      const legacyMetaPath = path.join(folderPath, 'metadata.json');
      if (fs.existsSync(legacyMetaPath)) {
        try {
          const data = await fs.readJson(legacyMetaPath);
          const newPath = getMetadataPath(entry);
          await fs.writeJson(newPath, data, { spaces: 2 });
          await fs.remove(legacyMetaPath);
          updateMetadataIndexEntry(entry, data);
          migratedCount++;
        } catch (err) {
          console.warn(`[Metadata Cleanup] Failed for ${entry}:`, err.message);
        }
      }
    }
    if (migratedCount > 0) {
      console.log(`[Metadata Cleanup] Successfully removed metadata.json from ${migratedCount} photo folder(s)`);
    }
    await selfHealAllMetadataWithManifest();
  } catch (e) {
    console.error('[Metadata Migration Error]', e);
  }
}

// Global active capture session state (7 Shots)
let currentSession = {
  activeIsbn: '',
  baseIsbn: '',
  lotNumber: '',
  boxNumber: '',
  currentStep: 'SCAN_ISBN',
  shots: { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null },
  metadata: null,
  bookDetails: null,
  copyNumber: 1,
  isProcessable: true
};

// Connected Server-Sent Events (SSE) clients
const sseClients = new Set();

function sanitizeShotForBroadcast(shotInfo) {
  if (!shotInfo || typeof shotInfo !== 'object') return shotInfo;
  if (typeof shotInfo.previewDataUrl === 'string' && shotInfo.previewDataUrl.startsWith('data:')) {
    const { previewDataUrl, ...rest } = shotInfo;
    return rest;
  }
  return shotInfo;
}

function sanitizeSessionForBroadcast(session) {
  if (!session || typeof session !== 'object') return session;
  const cleanShots = {};
  if (session.shots && typeof session.shots === 'object') {
    for (const [k, v] of Object.entries(session.shots)) {
      cleanShots[k] = sanitizeShotForBroadcast(v);
    }
  }
  return {
    ...session,
    shots: cleanShots
  };
}

const LIGHTWEIGHT_SSE_TYPES = new Set([
  'PEER_CONNECTED',
  'PEER_BOXES_SYNCED',
  'MANIFEST_UPDATED',
  'S3_AUTO_UPLOADED',
  'PEER_SYNC_TOGGLED',
  'CLIENT_SWITCHED'
]);

function broadcastSession(type, extra = {}) {
  if (sseClients.size === 0) return;
  const cleanExtra = { ...extra };
  if (cleanExtra.shotInfo) {
    cleanExtra.shotInfo = sanitizeShotForBroadcast(cleanExtra.shotInfo);
  }
  if (cleanExtra.session) {
    cleanExtra.session = sanitizeSessionForBroadcast(cleanExtra.session);
  }

  const envelope = LIGHTWEIGHT_SSE_TYPES.has(type)
    ? { type, ...cleanExtra, timestamp: Date.now() }
    : { type, session: sanitizeSessionForBroadcast(currentSession), ...cleanExtra, timestamp: Date.now() };

  const payload = JSON.stringify(envelope);

  for (const client of sseClients) {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch (err) {
      sseClients.delete(client);
    }
  }
}

// Helper to get local network IPv4 addresses (cached 30s to avoid slow Windows interface queries on every poll)
var cachedNetworkIps = null;
var cachedNetworkIpsAt = 0;
function getNetworkIps() {
  const now = Date.now();
  if (cachedNetworkIps && (now - cachedNetworkIpsAt) < 30000) {
    return cachedNetworkIps;
  }
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push({ interface: name, address: net.address });
      }
    }
  }
  cachedNetworkIps = addresses;
  cachedNetworkIpsAt = now;
  return addresses;
}

// Middleware
app.use(cors());
app.use(express.json({ limit: '60mb' }));
app.use(express.urlencoded({ limit: '60mb', extended: true }));
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Image payload too large for server limit (60MB).' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request payload.' });
  }
  next(err);
});


// -------------------------------------------------------------
// High-Speed Thumbnail Generator & Disk Cache (Async + Bounded Concurrency)
// -------------------------------------------------------------
const inFlightThumbnails = new Map();
const inFlightProofFetches = new Map();
const MAX_THUMB_CONCURRENCY = 4;
let activeThumbJobs = 0;
const thumbWaitQueue = [];

function runWithThumbLimit(fn) {
  if (activeThumbJobs < MAX_THUMB_CONCURRENCY) {
    activeThumbJobs++;
    return Promise.resolve().then(fn).finally(() => {
      activeThumbJobs--;
      if (thumbWaitQueue.length > 0) {
        const next = thumbWaitQueue.shift();
        next();
      }
    });
  }
  return new Promise((resolve, reject) => {
    thumbWaitQueue.push(() => {
      activeThumbJobs++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        activeThumbJobs--;
        if (thumbWaitQueue.length > 0) {
          const next = thumbWaitQueue.shift();
          next();
        }
      });
    });
  });
}

function findLocalProofPath(dir, filename) {
  if (dir === '_boxes') {
    const parts = filename.split(/[\\\/]/);
    if (parts.length >= 2) {
      const boxKey = parts[0];
      const boxFile = parts.slice(1).join('/');
      const parsedKey = parseBoxKey(boxKey);
      if (parsedKey) {
        const foundBoxDir = findBoxStorageDir(parsedKey.lotNumber, parsedKey.boxNumber);
        if (foundBoxDir) {
          const fp = path.join(foundBoxDir, boxFile);
          if (isValidImageFile(fp)) return fp;
        }
      }
      for (const bDir of getAllCandidateBoxesDirs()) {
        const directFile = path.join(bDir, boxKey, boxFile);
        if (isValidImageFile(directFile)) return directFile;
      }
    }
    return null;
  }

  const candidateBases = [config.storagePath];
  if (config.clientProfiles) {
    for (const p of Object.values(config.clientProfiles)) {
      if (p?.storagePath && !candidateBases.includes(p.storagePath)) {
        candidateBases.push(p.storagePath);
      }
    }
  }
  if (config.storagePath) {
    const parentDir = path.dirname(config.storagePath);
    if (parentDir && !candidateBases.includes(parentDir)) {
      candidateBases.push(parentDir);
    }
  }

  const baseId = getBaseIsbn(dir);
  for (const base of candidateBases) {
    if (!base) continue;
    const direct = path.join(base, dir, filename);
    if (isValidImageFile(direct)) return direct;
    if (baseId && baseId !== dir) {
      const baseFallback = path.join(base, baseId, filename);
      if (isValidImageFile(baseFallback)) return baseFallback;
    }
  }
  return null;
}

async function fetchMissingProofToLocal(dir, filename) {
  const dedupeKey = `${dir}/${filename}`;
  if (inFlightProofFetches.has(dedupeKey)) {
    return await inFlightProofFetches.get(dedupeKey);
  }

  const task = (async () => {
    const isBox = dir === '_boxes';
    const relUrlPath = isBox
      ? `/_boxes/${filename.split('/').map(encodeURIComponent).join('/')}`
      : `/${encodeURIComponent(dir)}/${encodeURIComponent(filename)}`;

    // 1. Try reachable LAN peers in parallel/fast sequence
    const targetPeers = (isBox ? getBoxSourcePeers() : getAllTargetPeers()).filter(addr => isPeerAvailable(addr));
    for (const peerAddr of targetPeers) {
      try {
        const peerUrl = `http://${peerAddr}/proofs${relUrlPath}`;
        const peerRes = await fetch(peerUrl, {
          headers: getLocalHeadersForPeer(),
          signal: AbortSignal.timeout(4000)
        }).catch(() => null);
        if (!peerRes) {
          markPeerFailure(peerAddr);
          continue;
        }
        markPeerSuccess(peerAddr);
        if (peerRes.ok) {
          const buffer = Buffer.from(await peerRes.arrayBuffer());
          if (buffer.length > 500) {
            let baseStorage = config.storagePath;
            if (isBox) {
              const boxKey = filename.split('/')[0];
              const parsedBox = boxKey ? parseBoxKey(boxKey) : null;
              if (parsedBox) baseStorage = getPreferredClientStorageForLot(parsedBox.lotNumber);
            }
            const localFilePath = path.join(baseStorage, dir, filename);
            await writeBufferAtomically(localFilePath, buffer);
            if (isBox) invalidateBoxesDiskCache();
            return { filePath: localFilePath, buffer, contentType: peerRes.headers.get('content-type') || 'image/jpeg' };
          }
        }
      } catch (e) {}
    }

    // 2. Fallback to AWS S3 cloud for non-box proof images
    if (!isBox) {
      try {
        const activeClient = config.activeClient || 'Mustang';
        const isMustang = activeClient === 'Mustang';
        const eff = getEffectiveS3Config({}, activeClient);
        const s3 = getS3Client(eff);
        if (eff.isConfigured && s3) {
          const candidateKeys = [];
          if (isMustang) {
            candidateKeys.push(`innoscanmussgp1/JournalVerificationImages/${dir}/${filename}`);
            candidateKeys.push(`innoscanmussgp1/${dir}/${filename}`);
          } else {
            for (const [, cache] of s3ExplorerCaches.entries()) {
              if (cache?.isbns?.has(dir)) {
                const s3Item = cache.isbns.get(dir);
                const matchingFile = s3Item.files?.find(f => f.filename.toLowerCase() === filename.toLowerCase());
                if (matchingFile && matchingFile.key) {
                  candidateKeys.unshift(matchingFile.key);
                }
              }
            }
            const dateStr = new Date().toISOString().slice(0, 10);
            candidateKeys.push(`Phase-09/Lot-160J/${dateStr}/${dir}/${filename}`);
            candidateKeys.push(`Phase-09/Lot-159J/${dateStr}/${dir}/${filename}`);
            candidateKeys.push(`Phase-09/Lot-156J/${dateStr}/${dir}/${filename}`);
          }

          for (const s3Key of candidateKeys) {
            try {
              const s3Obj = await s3.send(new GetObjectCommand({ Bucket: eff.s3Bucket, Key: s3Key }));
              if (s3Obj && s3Obj.Body) {
                const bytes = await s3Obj.Body.transformToByteArray();
                const buffer = Buffer.from(bytes);
                if (buffer.length > 100) {
                  const localFilePath = path.join(config.storagePath, dir, filename);
                  await fs.promises.mkdir(path.dirname(localFilePath), { recursive: true });
                  await fs.promises.writeFile(localFilePath, buffer);
                  return { filePath: localFilePath, buffer, contentType: s3Obj.ContentType || 'image/jpeg' };
                }
              }
            } catch (s3Err) {}
          }
        }
      } catch (s3FallbackErr) {
        console.warn('[/proofs S3 Fallback Error]:', s3FallbackErr.message);
      }
    }

    return null;
  })();

  inFlightProofFetches.set(dedupeKey, task);
  try {
    return await task;
  } finally {
    inFlightProofFetches.delete(dedupeKey);
  }
}

async function getOrGenerateThumbnail(dir, filename, width = 120) {
  const targetWidth = Math.max(80, Math.min(800, parseInt(width, 10) || 120));
  const thumbKey = `${targetWidth}:${dir}/${filename}`;
  if (inFlightThumbnails.has(thumbKey)) {
    return await inFlightThumbnails.get(thumbKey);
  }

  const job = (async () => {
    try {
      let originalPath = findLocalProofPath(dir, filename);
      if (!originalPath) {
        const fetched = await fetchMissingProofToLocal(dir, filename);
        originalPath = fetched?.filePath || null;
      }
      if (!originalPath) return null;

      const thumbSubdir = targetWidth === 120 ? dir : path.join(`w${targetWidth}`, dir);
      const thumbDir = path.join(config.storagePath, '.thumbnails', thumbSubdir);
      const thumbPath = path.join(thumbDir, filename);

      try {
        const [origStat, thumbStat] = await Promise.all([
          fs.promises.stat(originalPath),
          fs.promises.stat(thumbPath)
        ]);
        if (thumbStat.mtimeMs >= origStat.mtimeMs && thumbStat.size > 200) {
          return thumbPath;
        }
      } catch (e) {}

      await fs.promises.mkdir(path.dirname(thumbPath), { recursive: true });
      await runWithThumbLimit(async () => {
        const pipeline = sharp(originalPath);
        if (targetWidth <= 160) {
          pipeline.resize(targetWidth, targetWidth, { fit: 'cover' });
        } else {
          pipeline.resize(targetWidth, null, { fit: 'inside', withoutEnlargement: true });
        }
        await pipeline.jpeg({ quality: targetWidth <= 160 ? 78 : 84 }).toFile(thumbPath);
      });

      return thumbPath;
    } catch (err) {
      console.warn(`[Thumbnail] Generation failed for ${dir}/${filename}:`, err.message);
      return null;
    }
  })();

  inFlightThumbnails.set(thumbKey, job);
  try {
    return await job;
  } finally {
    inFlightThumbnails.delete(thumbKey);
  }
}

app.get('/api/thumbnail/_boxes/:boxKey/:file', async (req, res) => {
  try {
    const boxKey = decodeURIComponent(req.params.boxKey);
    const file = decodeURIComponent(req.params.file);
    const width = req.query.w || 120;
    const thumbPath = await getOrGenerateThumbnail('_boxes', `${boxKey}/${file}`, width);
    if (thumbPath && fs.existsSync(thumbPath)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(thumbPath);
    }
    const localPath = findLocalProofPath('_boxes', `${boxKey}/${file}`);
    if (localPath) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.sendFile(localPath);
    }
    res.status(404).send('Image not found');
  } catch (e) {
    res.status(500).send('Thumbnail error');
  }
});

app.get('/api/thumbnail/:dir/:file', async (req, res) => {
  try {
    const dir = decodeURIComponent(req.params.dir);
    const file = decodeURIComponent(req.params.file);
    const width = req.query.w || 120;
    const thumbPath = await getOrGenerateThumbnail(dir, file, width);
    if (thumbPath && fs.existsSync(thumbPath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      return res.sendFile(thumbPath);
    }

    const originalPath = findLocalProofPath(dir, file);
    if (originalPath) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(originalPath);
    }
    res.status(404).send('Image not found');
  } catch (e) {
    res.status(500).send('Thumbnail error');
  }
});

// Serve saved shots statically with peer proxy/caching fallback
app.use('/proofs', async (req, res, next) => {
  const cleanReqPathEarly = decodeURIComponent(req.path.split('?')[0]).replace(/^[\\\/]/, '');

  // High-priority handler for box-level shots (/proofs/_boxes/:boxKey/:filename)
  // Resolved strictly by canonical (lot, box) BEFORE express.static so stale cross-client copies are never served
  if (cleanReqPathEarly.startsWith('_boxes/') || cleanReqPathEarly.startsWith('_boxes\\')) {
    const parts = cleanReqPathEarly.split(/[\\\/]/);
    if (parts.length >= 3) {
      const boxKey = parts[1];
      const filename = parts[2];
      const localBoxFile = findLocalProofPath('_boxes', `${boxKey}/${filename}`);
      if (localBoxFile) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        return res.sendFile(localBoxFile);
      }
    }
  }

  express.static(config.storagePath)(req, res, async () => {
    const cleanReqPath = decodeURIComponent(req.path.split('?')[0]).replace(/^[\\\/]/, '');
    const pathParts = cleanReqPath.split(/[\\\/]/);
    if (pathParts.length >= 2) {
      const [dirPart, ...rest] = pathParts;
      const filePart = rest.join('/');
      const localAlt = findLocalProofPath(dirPart, filePart);
      if (localAlt) {
        return res.sendFile(localAlt);
      }
      const fetched = await fetchMissingProofToLocal(dirPart, filePart);
      if (fetched?.buffer) {
        res.set('Content-Type', fetched.contentType || 'image/jpeg');
        res.set('Cache-Control', dirPart === '_boxes' ? 'no-cache, must-revalidate' : 'public, max-age=86400');
        return res.send(fetched.buffer);
      }
    }

    res.status(404).send('Proof image not found');
  });
});

// Cache for metadata lookups
const metadataCache = new Map();

// -------------------------------------------------------------
// Real-Time Cross-Device Session Endpoints (SSE)
// -------------------------------------------------------------
app.get('/api/session/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });

  res.write(`data: ${JSON.stringify({ type: 'CONNECTED', session: sanitizeSessionForBroadcast(currentSession), timestamp: Date.now() })}\n\n`);
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch (e) {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 20000);

  const cleanup = () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
  res.on('close', cleanup);
});

app.get('/api/session/current', (req, res) => {
  res.json({ session: currentSession });
});

app.post('/api/session/reset', async (req, res) => {
  const prevIsbn = currentSession.activeIsbn;
  if (prevIsbn) {
    cleanupSingleEmptyProofFolder(prevIsbn).catch(() => {});
  }
  const keepLot = req.body?.clearBoxContext ? '' : (req.body?.lotNumber || currentSession.lotNumber || '');
  const keepBox = req.body?.clearBoxContext ? '' : (req.body?.boxNumber || currentSession.boxNumber || '');
  currentSession = {
    activeIsbn: '',
    baseIsbn: '',
    lotNumber: keepLot,
    boxNumber: keepBox,
    currentStep: 'SCAN_ISBN',
    shots: { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null },
    metadata: null,
    bookDetails: null,
    copyNumber: 1,
    isProcessable: true
  };
  broadcastSession('SESSION_RESET', { lotNumber: keepLot, boxNumber: keepBox });
  res.json({ success: true, session: currentSession });
});

app.post('/api/capture/discard', async (req, res) => {
  try {
    const targetIsbn = req.body?.isbn || currentSession.activeIsbn;
    // Note: Do NOT delete existing picture files! Closing/discarding the session preserves all captured photos.
    if (targetIsbn) {
      cleanupSingleEmptyProofFolder(targetIsbn).catch(() => {});
    }
    currentSession = {
      activeIsbn: '',
      baseIsbn: '',
      lotNumber: req.body?.lotNumber || currentSession.lotNumber || '',
      boxNumber: req.body?.boxNumber || currentSession.boxNumber || '',
      currentStep: 'SCAN_ISBN',
      shots: { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null },
      metadata: null,
      bookDetails: null,
      copyNumber: 1,
      isProcessable: true
    };
    broadcastSession('SESSION_RESET', { discarded: true, isbn: targetIsbn });
    res.json({ success: true, message: 'Active session closed without deleting pictures', isbn: targetIsbn });
  } catch (err) {
    console.error('Error closing session:', err);
    res.status(500).json({ error: 'Failed to close session', details: err.message });
  }
});

// -------------------------------------------------------------
// Manifest Import & Validation Endpoints
// -------------------------------------------------------------
app.get('/api/manifest/summary', (req, res) => {
  res.json(getManifestSummaryPayload());
});

app.get('/api/manifest/version', (req, res) => {
  res.json(getManifestVersionPayload());
});

app.get('/api/manifest', (req, res) => {
  const { jsonBuf, gzipBuf } = getManifestResponseBuffers();
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  if (gzipBuf && acceptEncoding.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', gzipBuf.length);
    return res.end(gzipBuf);
  }
  res.setHeader('Content-Length', jsonBuf.length);
  return res.end(jsonBuf);
});

app.post('/api/manifest/import', async (req, res) => {
  try {
    const { items, filename, replaceAll } = req.body;
    if (!Array.isArray(items)) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    const importTimestamp = new Date().toISOString();
    const safeFilename = filename || `manifest_${new Date().toISOString().slice(0, 10)}.csv`;

    // Group incoming items by (sheetName, lotNumber) so each sheet and lot is a separate selectable manifest
    const groupsMap = new Map();
    for (let idx = 0; idx < items.length; idx++) {
      const rawItem = items[idx];
      const rawIsbn = String(rawItem.isbn || '').trim();
      if (!rawIsbn) continue;

      const rawSheet = rawItem.sheetName ? String(rawItem.sheetName).trim() : '';
      const rawLot = rawItem.lotNumber ? String(rawItem.lotNumber).trim() : '';
      const groupKey = `${rawSheet}||${rawLot}`;

      if (!groupsMap.has(groupKey)) {
        groupsMap.set(groupKey, {
          sheetName: rawSheet || undefined,
          lotNumber: rawLot || undefined,
          rawItems: []
        });
      }
      groupsMap.get(groupKey).rawItems.push({ item: rawItem, originalIdx: idx });
    }

    if (groupsMap.size === 0) {
      return res.status(400).json({ error: 'No valid journal items found.' });
    }

    const cleanField = (val) => {
      if (val === undefined || val === null) return '';
      const s = String(val).trim();
      if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined') return '';
      return s;
    };

    const cleanIssueField = (val) => {
      const s = cleanField(val);
      if (/^\d{5}$/.test(s)) {
        const n = Number(s);
        // Repair SheetJS/Excel default-year 2001 date serials (e.g. "11-12" -> 37207)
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

    // Index existing manifest items by sanitized ISBN so re-uploads/rebox CSVs NEVER wipe out
    // previously uploaded bibliographic fields (Volume, Issues, Publication Year, Publisher, Print ISSN, Parts, Order)
    const existingByIsbn = new Map();
    if (Array.isArray(manifestData.items)) {
      for (const oldItem of manifestData.items) {
        const key = sanitizeIsbn(oldItem.isbn);
        if (!key) continue;
        const prev = existingByIsbn.get(key);
        if (!prev) {
          existingByIsbn.set(key, oldItem);
        } else {
          existingByIsbn.set(key, {
            ...prev,
            ...oldItem,
            lotNumber: cleanField(oldItem.lotNumber) || cleanField(prev.lotNumber),
            boxNumber: cleanField(oldItem.boxNumber) || cleanField(prev.boxNumber),
            title: cleanField(oldItem.title) || cleanField(prev.title),
            author: cleanField(oldItem.author) || cleanField(prev.author),
            publisher: cleanField(oldItem.publisher) || cleanField(prev.publisher),
            printIssn: cleanField(oldItem.printIssn) || cleanField(prev.printIssn),
            publicationYear: cleanField(oldItem.publicationYear) || cleanField(prev.publicationYear),
            volume: cleanField(oldItem.volume) || cleanField(prev.volume),
            issues: cleanField(oldItem.issues) || cleanField(prev.issues),
            parts: cleanField(oldItem.parts) || cleanField(prev.parts),
            order: cleanField(oldItem.order) || cleanField(prev.order)
          });
        }
      }
    }

    const newManifestEntries = [];
    const allCleanNewItems = [];

    let groupCounter = 0;
    for (const [groupKey, grp] of groupsMap.entries()) {
      groupCounter++;
      const safeTag = (grp.lotNumber || grp.sheetName || `batch_${groupCounter}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      const manifestId = `m_${Date.now()}_${groupCounter}_${safeTag}`;

      const cleanGroupItems = grp.rawItems.map(({ item, originalIdx }) => {
        const rawIsbn = cleanField(item.isbn);
        const existing = existingByIsbn.get(sanitizeIsbn(rawIsbn)) || null;
        const lotNumber = cleanField(item.lotNumber) || cleanField(existing?.lotNumber);
        const rawProject = cleanField(item.project);
        // Lot number with 'J' (e.g. Lot-160J) always takes precedence for Jaguar classification
        const lotHasJ = lotNumber.toLowerCase().includes('j');
        const itemClient = lotHasJ
          ? 'Jaguar'
          : (isJaguarLot(lotNumber, rawProject, item.client || existing?.client) ? 'Jaguar' : 'Mustang');
        const merged = {
          sNo: cleanField(item.sNo) || cleanField(existing?.sNo) || String(originalIdx + 1),
          isbn: rawIsbn,
          lotNumber,
          boxNumber: cleanField(item.boxNumber) || cleanField(existing?.boxNumber),
          title: cleanField(item.title) || cleanField(existing?.title),
          author: cleanField(item.author) || cleanField(existing?.author),
          publisher: cleanField(item.publisher) || cleanField(existing?.publisher),
          printIssn: cleanField(item.printIssn) || cleanField(existing?.printIssn),
          publicationYear: cleanField(item.publicationYear) || cleanField(existing?.publicationYear),
          volume: cleanField(item.volume) || cleanField(existing?.volume),
          issues: cleanIssueField(item.issues) || cleanIssueField(existing?.issues),
          parts: cleanField(item.parts) || cleanField(existing?.parts),
          order: cleanField(item.order) || cleanField(existing?.order),
          isProcessable: item.isProcessable !== false && String(item.isProcessable).toLowerCase() !== 'false' && String(item.isProcessable).toLowerCase() !== 'no',
          reason: cleanField(item.reason) || cleanField(existing?.reason),
          notes: cleanField(item.notes) || cleanField(existing?.notes),
          client: itemClient,
          importedAt: importTimestamp,
          manifestId: manifestId,
          manifestFilename: safeFilename,
          sheetName: grp.sheetName
        };
        // Update lookup map so later duplicate rows in the same import also inherit non-empty fields
        existingByIsbn.set(sanitizeIsbn(rawIsbn), merged);
        return merged;
      });

      const processableCount = cleanGroupItems.filter(i => i.isProcessable).length;
      const nonProcessableCount = cleanGroupItems.length - processableCount;
      const lotNumbers = grp.lotNumber ? [grp.lotNumber] : [];
      const grpIsJaguar = lotNumbers.some(l => isJaguarLot(l)) || (cleanGroupItems[0] && cleanGroupItems[0].client === 'Jaguar');

      newManifestEntries.push({
        id: manifestId,
        filename: safeFilename,
        sheetName: grp.sheetName,
        lotNumber: grp.lotNumber,
        lotNumbers,
        client: grpIsJaguar ? 'Jaguar' : 'Mustang',
        importedAt: importTimestamp,
        itemCount: cleanGroupItems.length,
        processableCount,
        nonProcessableCount
      });

      allCleanNewItems.push(...cleanGroupItems);
    }

    // Deduplicate allCleanNewItems by sanitized ISBN (keeping the merged/richest final entry per ISBN)
    const dedupedNewMap = new Map();
    for (const item of allCleanNewItems) {
      const k = sanitizeIsbn(item.isbn);
      const prev = dedupedNewMap.get(k);
      if (!prev) {
        dedupedNewMap.set(k, item);
      } else {
        dedupedNewMap.set(k, {
          ...prev,
          ...item,
          lotNumber: cleanField(item.lotNumber) || cleanField(prev.lotNumber),
          boxNumber: cleanField(item.boxNumber) || cleanField(prev.boxNumber),
          title: cleanField(item.title) || cleanField(prev.title),
          author: cleanField(item.author) || cleanField(prev.author),
          publisher: cleanField(item.publisher) || cleanField(prev.publisher),
          printIssn: cleanField(item.printIssn) || cleanField(prev.printIssn),
          publicationYear: cleanField(item.publicationYear) || cleanField(prev.publicationYear),
          volume: cleanField(item.volume) || cleanField(prev.volume),
          issues: cleanField(item.issues) || cleanField(prev.issues),
          parts: cleanField(item.parts) || cleanField(prev.parts),
          order: cleanField(item.order) || cleanField(prev.order)
        });
      }
    }
    const finalNewItems = Array.from(dedupedNewMap.values());

    if (replaceAll) {
      manifestData.items = finalNewItems;
      manifestData.manifests = newManifestEntries;
    } else {
      if (!Array.isArray(manifestData.items)) manifestData.items = [];
      if (!Array.isArray(manifestData.manifests)) manifestData.manifests = [];

      // Replace matching ISBNs with the merged details (preserving all non-empty biblio fields) while keeping remaining previous items
      const newIsbnSet = new Set(finalNewItems.map(i => sanitizeIsbn(i.isbn)));
      const retainedOldItems = manifestData.items.filter(i => !newIsbnSet.has(sanitizeIsbn(i.isbn)));
      manifestData.items = [...retainedOldItems, ...finalNewItems];

      // Append new sheet / lot manifest entries
      manifestData.manifests = [...manifestData.manifests, ...newManifestEntries];
    }

    manifestData.totalCount = manifestData.items.length;
    manifestData.processableCount = manifestData.items.filter(i => i.isProcessable).length;
    manifestData.nonProcessableCount = manifestData.totalCount - manifestData.processableCount;
    manifestData.lastUpdated = importTimestamp;
    manifestData.filename = safeFilename;

    saveManifest();
    broadcastSession('MANIFEST_UPDATED', {
      totalCount: manifestData.totalCount,
      lastUpdated: manifestData.lastUpdated,
      filename: manifestData.filename
    });

    // Run self-heal and peer manifest replication asynchronously so HTTP response is immediate
    setImmediate(() => {
      selfHealAllMetadataWithManifest(true).catch(() => {});
      if (!req.body.isReplication) {
        replicateManifestToPeers({ allowEmpty: false }).catch(() => {});
      }
    });

    res.json({
      success: true,
      manifestData,
      importedCount: allCleanNewItems.length,
      sheetsCount: newManifestEntries.length
    });
  } catch (err) {
    console.error('Manifest import error:', err);
    res.status(500).json({ error: 'Failed to import manifest', details: err.message });
  }
});

app.get('/api/manifest/check/:isbn', (req, res) => {
  const rawIsbn = req.params.isbn;
  const targetClient = req.query.client || config.activeClient;
  const validation = validateAndCleanBarcode(rawIsbn, manifestData.items, targetClient);

  if (!validation.valid) {
    const statusCode = validation.clientMismatch ? 403 : 400;
    return res.status(statusCode).json({
      valid: false,
      error: validation.error,
      clientMismatch: Boolean(validation.clientMismatch),
      itemClient: validation.itemClient,
      isDoubleScan: Boolean(validation.isDoubleScan),
      isMerged: Boolean(validation.isMerged),
      cleaned: validation.cleaned,
      manifestActive: Boolean(manifestData.items && manifestData.items.length > 0),
      found: false,
      isProcessable: false,
      reason: validation.error
    });
  }

  const effectiveIsbn = validation.cleaned;
  const match = validation.manifestMatch || findManifestItem(effectiveIsbn, targetClient) || findManifestItem(rawIsbn, targetClient);

  if (match) {
    return res.json({
      valid: true,
      cleaned: effectiveIsbn,
      isDoubleScan: Boolean(validation.isDoubleScan),
      manifestActive: true,
      found: true,
      isProcessable: match.isProcessable,
      item: match,
      reason: match.reason || (!match.isProcessable ? 'Marked as Not Processable in Manifest' : '')
    });
  }

  if (manifestData.items && manifestData.items.length > 0) {
    return res.status(404).json({
      valid: false,
      manifestActive: true,
      found: false,
      isProcessable: false,
      error: `ISBN/Barcode "${rawIsbn}" was not found in the uploaded manifest.`,
      reason: `ISBN "${rawIsbn}" was not found in the uploaded manifest.`
    });
  }

  return res.json({
    valid: true,
    cleaned: effectiveIsbn,
    isDoubleScan: Boolean(validation.isDoubleScan),
    manifestActive: false,
    found: false,
    isProcessable: true
  });
});

app.delete('/api/manifest/:id?', (req, res) => {
  const targetId = req.params.id || req.query.id;

  if (targetId) {
    if (Array.isArray(manifestData.items)) {
      manifestData.items = manifestData.items.filter(i => i.manifestId !== targetId);
    }
    if (Array.isArray(manifestData.manifests)) {
      manifestData.manifests = manifestData.manifests.filter(m => m.id !== targetId);
    }
    manifestData.totalCount = manifestData.items ? manifestData.items.length : 0;
    manifestData.processableCount = manifestData.items ? manifestData.items.filter(i => i.isProcessable).length : 0;
    manifestData.nonProcessableCount = manifestData.totalCount - manifestData.processableCount;
    manifestData.lastUpdated = new Date().toISOString();
    manifestData.filename = manifestData.manifests && manifestData.manifests.length > 0 
      ? manifestData.manifests[manifestData.manifests.length - 1]?.filename 
      : null;

    saveManifest();
    broadcastSession('MANIFEST_UPDATED', {
      totalCount: manifestData.totalCount,
      lastUpdated: manifestData.lastUpdated
    });
    if (!req.body?.isReplication && config.peerSyncEnabled && config.stationRole !== 'book_level') {
      setImmediate(() => {
        replicateManifestToPeers({ allowEmpty: true }).catch(() => {});
      });
    }
    return res.json({ success: true, message: `Manifest '${targetId}' removed`, manifestData });
  }

  manifestData = {
    items: [],
    manifests: [],
    totalCount: 0,
    processableCount: 0,
    nonProcessableCount: 0,
    lastUpdated: new Date().toISOString(),
    filename: null
  };
  saveManifest();
  broadcastSession('MANIFEST_UPDATED', { totalCount: 0, lastUpdated: manifestData.lastUpdated });
  if (!req.body?.isReplication && config.peerSyncEnabled && config.stationRole !== 'book_level') {
    setImmediate(() => {
      replicateManifestToPeers({ allowEmpty: true }).catch(() => {});
    });
  }
  res.json({ success: true, message: 'All manifests cleared', manifestData });
});

// -------------------------------------------------------------
// System Endpoints
// -------------------------------------------------------------
// Health check endpoint for cloud monitoring, Render, keep-alive, and Multi-PC LAN Peer Discovery
// -------------------------------------------------------------
// Simple Operator User Authentication & Admin Approval
// -------------------------------------------------------------
const USERS_FILE = path.join(__dirname, 'data', 'users.json');
const DEFAULT_ADMIN_USERNAMES = new Set(['manwa']);

function normalizeUserRecord(u) {
  const isDefaultAdmin = DEFAULT_ADMIN_USERNAMES.has(String(u.username || '').trim().toLowerCase());
  return {
    username: String(u.username || '').trim(),
    passwordHash: u.passwordHash,
    role: isDefaultAdmin ? 'admin' : (u.role === 'admin' ? 'admin' : 'staff'),
    status: isDefaultAdmin ? 'approved' : (u.status === 'pending' || u.status === 'rejected' ? u.status : 'approved'),
    createdAt: u.createdAt || new Date().toISOString(),
    approvedAt: u.approvedAt || (isDefaultAdmin ? (u.createdAt || new Date().toISOString()) : null),
    approvedBy: u.approvedBy || (isDefaultAdmin ? 'System' : null)
  };
}

function loadAuthStore() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const raw = fs.readJsonSync(USERS_FILE);
      const users = Array.isArray(raw?.users) ? raw.users.map(normalizeUserRecord) : [];
      const sessions = raw?.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
      return { users, sessions };
    }
  } catch (e) {
    console.warn('[Auth] Failed reading users.json:', e.message);
  }
  return { users: [], sessions: {} };
}

let authStore = loadAuthStore();

function saveAuthStore() {
  try {
    fs.ensureDirSync(path.dirname(USERS_FILE));
    fs.writeJsonSync(USERS_FILE, authStore, { spaces: 2 });
  } catch (e) {
    console.error('[Auth] Failed saving users.json:', e.message);
  }
}

// Persist normalized roles/statuses (e.g. ensuring MANWA is admin & approved) on startup
if (authStore.users.length > 0) {
  saveAuthStore();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 32);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function toPublicUser(u) {
  return {
    username: u.username,
    role: u.role || 'staff',
    status: u.status || 'approved',
    createdAt: u.createdAt,
    approvedAt: u.approvedAt || null,
    approvedBy: u.approvedBy || null
  };
}

function revokeUserSessions(username) {
  const targetLower = String(username || '').toLowerCase();
  for (const [tok, sess] of Object.entries(authStore.sessions)) {
    if (String(sess?.username || '').toLowerCase() === targetLower) {
      delete authStore.sessions[tok];
    }
  }
}

function createAuthSession(username) {
  const token = crypto.randomBytes(24).toString('hex');
  authStore.sessions[token] = {
    username,
    createdAt: new Date().toISOString()
  };
  const keys = Object.keys(authStore.sessions);
  if (keys.length > 200) {
    for (const oldKey of keys.slice(0, keys.length - 200)) {
      delete authStore.sessions[oldKey];
    }
  }
  saveAuthStore();
  return token;
}

function getAuthTokenFromReq(req) {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function getAuthenticatedUser(req) {
  const token = getAuthTokenFromReq(req);
  const session = token ? authStore.sessions[token] : null;
  if (!session) return null;
  const user = authStore.users.find(u => u.username.toLowerCase() === String(session.username || '').toLowerCase());
  if (!user || user.status !== 'approved') return null;
  return user;
}

function requireAdmin(req, res) {
  const user = getAuthenticatedUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return null;
  }
  if (user.role !== 'admin') {
    res.status(403).json({ error: 'Administrator access required.' });
    return null;
  }
  return user;
}

app.post('/api/auth/register', (req, res) => {
  try {
    const rawUsername = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');

    if (rawUsername.length < 2 || rawUsername.length > 32) {
      return res.status(400).json({ error: 'Username must be between 2 and 32 characters.' });
    }
    if (password.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters.' });
    }

    const exists = authStore.users.some(u => u.username.toLowerCase() === rawUsername.toLowerCase());
    if (exists) {
      return res.status(409).json({ error: `Username "${rawUsername}" is already taken. Please sign in or choose another.` });
    }

    const isDefaultAdmin = DEFAULT_ADMIN_USERNAMES.has(rawUsername.toLowerCase());
    const nowIso = new Date().toISOString();
    const user = {
      username: rawUsername,
      passwordHash: hashPassword(password),
      role: isDefaultAdmin ? 'admin' : 'staff',
      status: 'approved',
      createdAt: nowIso,
      approvedAt: nowIso,
      approvedBy: 'Self-Registered'
    };
    authStore.users.push(user);
    const token = createAuthSession(user.username);

    return res.json({
      success: true,
      pendingApproval: false,
      token,
      user: toPublicUser(user)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Registration failed' });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const rawUsername = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');

    if (!rawUsername || !password) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    const user = authStore.users.find(u => u.username.toLowerCase() === rawUsername.toLowerCase());
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    // Always ensure default admin (MANWA) stays admin & approved
    if (DEFAULT_ADMIN_USERNAMES.has(user.username.toLowerCase())) {
      user.role = 'admin';
      user.status = 'approved';
    }

    if (user.status === 'pending') {
      return res.status(403).json({ error: 'Your account is pending Administrator approval. Please wait for an Admin to activate your account.' });
    }
    if (user.status === 'rejected') {
      return res.status(403).json({ error: 'Your account has been suspended or rejected by an Administrator.' });
    }

    const token = createAuthSession(user.username);
    return res.json({
      success: true,
      token,
      user: toPublicUser(user)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Sign in failed' });
  }
});

app.get('/api/auth/me', (req, res) => {
  const user = getAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({ authenticated: false, error: 'Not signed in' });
  }
  return res.json({
    authenticated: true,
    user: toPublicUser(user)
  });
});

app.post('/api/auth/logout', (req, res) => {
  const token = getAuthTokenFromReq(req);
  if (token && authStore.sessions[token]) {
    delete authStore.sessions[token];
    saveAuthStore();
  }
  return res.json({ success: true });
});

app.get('/api/auth/users', (req, res) => {
  res.json({
    users: authStore.users.map(toPublicUser)
  });
});

// Admin User Management & Approvals Endpoints
app.get('/api/auth/admin/users', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const users = authStore.users.map(toPublicUser).sort((a, b) => {
    if (a.status === 'pending' && b.status !== 'pending') return -1;
    if (b.status === 'pending' && a.status !== 'pending') return 1;
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  const stats = {
    total: users.length,
    pending: users.filter(u => u.status === 'pending').length,
    approvedStaff: users.filter(u => u.status === 'approved' && u.role !== 'admin').length,
    admins: users.filter(u => u.status === 'approved' && u.role === 'admin').length
  };
  return res.json({ success: true, users, stats });
});

app.post('/api/auth/admin/users/:username/approve', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const targetName = decodeURIComponent(req.params.username || '').trim();
  const user = authStore.users.find(u => u.username.toLowerCase() === targetName.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found.' });

  user.status = 'approved';
  if (req.body?.role === 'admin' || req.body?.role === 'staff') {
    user.role = DEFAULT_ADMIN_USERNAMES.has(user.username.toLowerCase()) ? 'admin' : req.body.role;
  }
  user.approvedAt = new Date().toISOString();
  user.approvedBy = admin.username;
  saveAuthStore();
  return res.json({ success: true, user: toPublicUser(user) });
});

app.post('/api/auth/admin/users/:username/reject', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const targetName = decodeURIComponent(req.params.username || '').trim();
  const user = authStore.users.find(u => u.username.toLowerCase() === targetName.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (DEFAULT_ADMIN_USERNAMES.has(user.username.toLowerCase())) {
    return res.status(400).json({ error: 'Primary Admin account cannot be suspended.' });
  }
  if (user.username.toLowerCase() === admin.username.toLowerCase()) {
    return res.status(400).json({ error: 'You cannot suspend your own account.' });
  }

  user.status = 'rejected';
  user.approvedAt = new Date().toISOString();
  user.approvedBy = admin.username;
  revokeUserSessions(user.username);
  saveAuthStore();
  return res.json({ success: true, user: toPublicUser(user) });
});

app.post('/api/auth/admin/users/:username/role', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const targetName = decodeURIComponent(req.params.username || '').trim();
  const nextRole = req.body?.role === 'admin' ? 'admin' : 'staff';
  const user = authStore.users.find(u => u.username.toLowerCase() === targetName.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (DEFAULT_ADMIN_USERNAMES.has(user.username.toLowerCase()) && nextRole !== 'admin') {
    return res.status(400).json({ error: 'Primary Admin account must remain Admin.' });
  }

  user.role = nextRole;
  saveAuthStore();
  return res.json({ success: true, user: toPublicUser(user) });
});

app.post('/api/auth/admin/users/:username/reset-password', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const targetName = decodeURIComponent(req.params.username || '').trim();
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 4) {
    return res.status(400).json({ error: 'New password must be at least 4 characters.' });
  }
  const user = authStore.users.find(u => u.username.toLowerCase() === targetName.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found.' });

  user.passwordHash = hashPassword(newPassword);
  revokeUserSessions(user.username);
  saveAuthStore();
  return res.json({ success: true, message: `Password reset for ${user.username}.` });
});

app.delete('/api/auth/admin/users/:username', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const targetName = decodeURIComponent(req.params.username || '').trim();
  const idx = authStore.users.findIndex(u => u.username.toLowerCase() === targetName.toLowerCase());
  if (idx === -1) return res.status(404).json({ error: 'User not found.' });
  const target = authStore.users[idx];
  if (DEFAULT_ADMIN_USERNAMES.has(target.username.toLowerCase())) {
    return res.status(400).json({ error: 'Primary Admin account cannot be deleted.' });
  }
  if (target.username.toLowerCase() === admin.username.toLowerCase()) {
    return res.status(400).json({ error: 'You cannot delete your own account.' });
  }

  authStore.users.splice(idx, 1);
  revokeUserSessions(target.username);
  saveAuthStore();
  return res.json({ success: true });
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    hostname: os.hostname(),
    port: PORT,
    stationName: getLocalStationName(),
    stationRole: config.stationRole || 'box_level',
    peerSyncMode: config.peerSyncMode || 'box_only'
  });
});

let cachedProofCount = { path: '', count: 0, timestamp: 0 };
app.get('/api/system/status', async (req, res) => {
  let proofCount = cachedProofCount.count;
  const now = Date.now();
  if (cachedProofCount.path !== config.storagePath || (now - cachedProofCount.timestamp) > 10000) {
    try {
      if (fs.existsSync(config.storagePath)) {
        const entries = await fs.readdir(config.storagePath, { withFileTypes: true });
        proofCount = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')).length;
      } else {
        proofCount = 0;
      }
      cachedProofCount = { path: config.storagePath, count: proofCount, timestamp: now };
    } catch (e) {}
  }

  const ips = getNetworkIps();
  const primaryIp = ips[0]?.address || 'localhost';
  const detailedPeers = getDetailedPeerList();

  res.json({
    status: 'online',
    appName: 'Verification Images',
    hostname: os.hostname(),
    platform: process.platform,
    networkIps: getNetworkIps(),
    port: PORT,
    httpsPort: sslOptions ? HTTPS_PORT : null,
    mobileHttpsUrl: sslOptions ? `https://${primaryIp}:${HTTPS_PORT}` : `http://${primaryIp}:${PORT}`,
    mobileHttpUrl: `http://${primaryIp}:${PORT}`,
    storagePath: config.storagePath,
    totalCapturedJournals: proofCount,
    watermarkStation: config.watermarkStation || os.hostname(),
    stationName: getLocalStationName(),
    stationRole: config.stationRole || 'box_level',
    peerSyncEnabled: Boolean(config.peerSyncEnabled),
    peerSyncMode: config.peerSyncMode || 'box_only',
    peerIp: config.peerIp || '',
    peerIps: getManualPeerAddrs(),
    peerPort: config.peerPort || 3001,
    reachablePeerCount: detailedPeers.filter(p => p.reachable).length,
    manifestItemCount: manifestData.totalCount || 0,
    activeClient: config.activeClient || 'Mustang',
    clientProfiles: config.clientProfiles || DEFAULT_CLIENT_PROFILES
  });
});

app.get('/api/system/client', (req, res) => {
  res.json({
    activeClient: config.activeClient || 'Mustang',
    clientProfiles: config.clientProfiles || DEFAULT_CLIENT_PROFILES
  });
});

app.post('/api/system/client', (req, res) => {
  const { client } = req.body;
  if (!client || typeof client !== 'string') {
    return res.status(400).json({ error: 'Client name is required (e.g. Mustang, Jaguar)' });
  }

  const clientName = client.trim();

  // Preserve any modified config on the previous profile before switching
  if (config.activeClient && config.clientProfiles && config.clientProfiles[config.activeClient]) {
    config.clientProfiles[config.activeClient] = {
      ...config.clientProfiles[config.activeClient],
      storagePath: config.storagePath,
      s3Enabled: config.s3Enabled !== false,
      s3Bucket: config.s3Bucket || '',
      s3Region: config.s3Region || 'ap-southeast-1',
      s3AccessKeyId: config.s3AccessKeyId || '',
      s3SecretAccessKey: config.s3SecretAccessKey || '',
      s3Prefix: config.s3Prefix || '',
      s3CustomEndpoint: config.s3CustomEndpoint || ''
    };
  }

  syncConfigWithActiveClient(clientName);
  saveConfig();

  // Reset active session state on client switch to guarantee isolation
  currentSession = {
    activeIsbn: '',
    baseIsbn: '',
    lotNumber: '',
    boxNumber: '',
    currentStep: 'SCAN_ISBN',
    shots: { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null },
    metadata: null,
    bookDetails: null,
    copyNumber: 1,
    isProcessable: true
  };

  broadcastSession('CLIENT_SWITCHED', {
    activeClient: config.activeClient,
    storagePath: config.storagePath
  });

  if (config.s3Enabled !== false && config.s3Bucket && config.s3AccessKeyId) {
    scanAllPendingJournalsForS3().catch(() => {});
  }

  res.json({
    success: true,
    activeClient: config.activeClient,
    config,
    session: currentSession
  });
});

app.get('/api/system/config', (req, res) => {
  res.json(config);
});

app.post('/api/system/config', (req, res) => {
  const { 
    storagePath, 
    autoOpenExplorer, 
    soundEnabled, 
    imageQuality, 
    cameraResolution,
    cameraCaptureMode,
    cameraAdjustments,
    watermarkEnabled,
    watermarkStation,
    stationName,
    stationRole,
    blurCheckEnabled,
    peerSyncEnabled,
    peerSyncMode,
    peerIp,
    peerIps,
    peerPort,
    enforceManifest,
    activeClient,
    clientProfiles
  } = req.body;
  
  if (activeClient && typeof activeClient === 'string') {
    const newClient = activeClient.trim();
    if (newClient !== config.activeClient) {
      syncConfigWithActiveClient(newClient);
    }
  }

  if (clientProfiles && typeof clientProfiles === 'object') {
    config.clientProfiles = {
      ...config.clientProfiles,
      ...clientProfiles
    };
  }

  if (storagePath && typeof storagePath === 'string') {
    try {
      fs.ensureDirSync(storagePath);
      config.storagePath = storagePath;
    } catch (err) {
      return res.status(400).json({ error: `Cannot access or create path: ${storagePath}` });
    }
  }

  if (autoOpenExplorer !== undefined) config.autoOpenExplorer = Boolean(autoOpenExplorer);
  if (soundEnabled !== undefined) config.soundEnabled = Boolean(soundEnabled);
  if (imageQuality !== undefined) {
    const q = Number(imageQuality);
    if (!Number.isNaN(q)) config.imageQuality = Math.min(1, Math.max(0.5, q));
  }
  if (cameraResolution !== undefined) config.cameraResolution = String(cameraResolution);
  if (cameraCaptureMode === 'still_photo' || cameraCaptureMode === 'stream') {
    config.cameraCaptureMode = cameraCaptureMode;
  }
  if (cameraAdjustments && typeof cameraAdjustments === 'object') {
    config.cameraAdjustments = {
      brightness: Number(cameraAdjustments.brightness ?? config.cameraAdjustments?.brightness ?? 100),
      contrast: Number(cameraAdjustments.contrast ?? config.cameraAdjustments?.contrast ?? 100),
      saturation: Number(cameraAdjustments.saturation ?? config.cameraAdjustments?.saturation ?? 100),
      sharpness: Number(cameraAdjustments.sharpness ?? config.cameraAdjustments?.sharpness ?? 0)
    };
  }
  if (watermarkEnabled !== undefined) config.watermarkEnabled = Boolean(watermarkEnabled);
  if (watermarkStation !== undefined) config.watermarkStation = String(watermarkStation).trim();
  if (stationName !== undefined) config.stationName = String(stationName).trim();
  if (stationRole === 'box_level' || stationRole === 'book_level' || stationRole === 'all_in_one' || stationRole === 'box_spine') {
    config.stationRole = stationRole;
  }
  if (blurCheckEnabled !== undefined) config.blurCheckEnabled = Boolean(blurCheckEnabled);
  if (peerSyncEnabled !== undefined) config.peerSyncEnabled = Boolean(peerSyncEnabled);
  if (peerSyncMode === 'box_only' || peerSyncMode === 'full_mirror') {
    config.peerSyncMode = peerSyncMode;
  }
  if (peerPort !== undefined) config.peerPort = Number(peerPort) || 3001;
  if (Array.isArray(peerIps)) {
    const normalized = [];
    for (const raw of peerIps) {
      const addr = normalizePeerAddr(String(raw || ''), config.peerPort || 3001);
      if (addr && !normalized.includes(addr)) {
        normalized.push(addr);
        registerPeer(addr, { source: 'manual', touchLastSeen: false });
      }
    }
    config.peerIps = normalized;
    config.peerIp = normalized.length > 0 ? normalized[0].split(':')[0] : '';
  } else if (peerIp !== undefined) {
    config.peerIp = String(peerIp).trim();
    const addr = normalizePeerAddr(config.peerIp, config.peerPort || 3001);
    if (addr) {
      if (!Array.isArray(config.peerIps)) config.peerIps = [];
      if (!config.peerIps.includes(addr)) config.peerIps.push(addr);
      registerPeer(addr, { source: 'manual', touchLastSeen: false });
    }
  }
  if (enforceManifest !== undefined) config.enforceManifest = Boolean(enforceManifest);
  const targetClient = (req.body.client && config.clientProfiles?.[req.body.client]) ? req.body.client : (config.activeClient || 'Mustang');

  if (config.clientProfiles && config.clientProfiles[targetClient]) {
    const cp = config.clientProfiles[targetClient];
    if (req.body.s3Enabled !== undefined) cp.s3Enabled = Boolean(req.body.s3Enabled);
    if (req.body.s3Bucket !== undefined) cp.s3Bucket = String(req.body.s3Bucket).trim();
    if (req.body.s3Region !== undefined) cp.s3Region = String(req.body.s3Region).trim();
    if (req.body.s3AccessKeyId !== undefined) cp.s3AccessKeyId = String(req.body.s3AccessKeyId).trim();
    if (req.body.s3SecretAccessKey !== undefined && !req.body.s3SecretAccessKey.includes('••••')) {
      cp.s3SecretAccessKey = String(req.body.s3SecretAccessKey).trim();
    }
    if (req.body.s3Prefix !== undefined) cp.s3Prefix = String(req.body.s3Prefix).trim();
    if (req.body.s3CustomEndpoint !== undefined) cp.s3CustomEndpoint = String(req.body.s3CustomEndpoint).trim();
  }

  if (targetClient === config.activeClient) {
    if (req.body.s3Enabled !== undefined) config.s3Enabled = Boolean(req.body.s3Enabled);
    if (req.body.s3Bucket !== undefined) config.s3Bucket = String(req.body.s3Bucket).trim();
    if (req.body.s3Region !== undefined) config.s3Region = String(req.body.s3Region).trim();
    if (req.body.s3AccessKeyId !== undefined) config.s3AccessKeyId = String(req.body.s3AccessKeyId).trim();
    if (req.body.s3SecretAccessKey !== undefined && !req.body.s3SecretAccessKey.includes('••••')) {
      config.s3SecretAccessKey = String(req.body.s3SecretAccessKey).trim();
    }
    if (req.body.s3Prefix !== undefined) config.s3Prefix = String(req.body.s3Prefix).trim();
    if (req.body.s3CustomEndpoint !== undefined) config.s3CustomEndpoint = String(req.body.s3CustomEndpoint).trim();
  }

  saveConfig();
  scanAllPendingJournalsForS3().catch(() => {});
  if (config.peerSyncEnabled && getBoxSourcePeers().length > 0) {
    syncAllBoxShotsFromPeer().catch(() => {});
  }
  res.json({ success: true, config });
});

// -------------------------------------------------------------
// AWS S3 Cloud Upload & Client Proof Sharing Endpoints
// -------------------------------------------------------------

// Resolve effective S3 configuration for a specific client (Jaguar vs Mustang)
function getEffectiveS3Config(customConfig = {}, clientName = null) {
  const targetClient = clientName || customConfig.client || config.activeClient || 'Mustang';
  const targetProfile = config.clientProfiles?.[targetClient] || {};

  const bucket = (customConfig.s3Bucket || targetProfile.s3Bucket || (targetClient === config.activeClient ? config.s3Bucket : '') || process.env.AWS_S3_BUCKET || '').trim();
  const region = (customConfig.s3Region || targetProfile.s3Region || (targetClient === config.activeClient ? config.s3Region : '') || process.env.AWS_REGION || 'ap-southeast-1').trim();
  const accessKeyId = (customConfig.s3AccessKeyId || targetProfile.s3AccessKeyId || (targetClient === config.activeClient ? config.s3AccessKeyId : '') || process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (customConfig.s3SecretAccessKey || targetProfile.s3SecretAccessKey || (targetClient === config.activeClient ? config.s3SecretAccessKey : '') || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  let prefix = (customConfig.s3Prefix || targetProfile.s3Prefix || (targetClient === config.activeClient ? config.s3Prefix : '') || (targetClient === 'Jaguar' ? 'Phase-09/Lot-156J/' : 'journal-proofs/')).trim();
  if (prefix && !prefix.endsWith('/')) prefix += '/';
  const customEndpoint = (customConfig.s3CustomEndpoint || targetProfile.s3CustomEndpoint || (targetClient === config.activeClient ? config.s3CustomEndpoint : '') || process.env.AWS_S3_ENDPOINT || '').trim();

  const profileEnabled = targetProfile.s3Enabled !== undefined ? targetProfile.s3Enabled : (targetClient === config.activeClient ? config.s3Enabled : false);
  const enabled = customConfig.s3Enabled !== undefined
    ? Boolean(customConfig.s3Enabled)
    : (profileEnabled !== false || Boolean(customConfig.forceUpload) || Boolean(customConfig.manualTrigger));

  return {
    client: targetClient,
    s3Enabled: enabled,
    s3Bucket: bucket,
    s3Region: region,
    s3AccessKeyId: accessKeyId,
    s3SecretAccessKey: secretAccessKey,
    s3Prefix: prefix,
    s3CustomEndpoint: customEndpoint,
    isConfigured: Boolean(bucket && accessKeyId && secretAccessKey)
  };
}

// S3 Client factory helper
function getS3Client(effOrConfig = {}, clientName = null) {
  const eff = (effOrConfig && effOrConfig.isConfigured !== undefined)
    ? effOrConfig
    : getEffectiveS3Config(effOrConfig, clientName);
  if (!eff.s3AccessKeyId || !eff.s3SecretAccessKey) {
    return null;
  }

  const clientOptions = {
    region: eff.s3Region,
    credentials: {
      accessKeyId: eff.s3AccessKeyId,
      secretAccessKey: eff.s3SecretAccessKey
    }
  };

  if (eff.s3CustomEndpoint) {
    clientOptions.endpoint = eff.s3CustomEndpoint;
    clientOptions.forcePathStyle = true;
  }

  return new S3Client(clientOptions);
}
const createS3Client = getS3Client;

// S3 Test Connection
app.post('/api/s3/test-connection', async (req, res) => {
  try {
    const eff = getEffectiveS3Config(req.body || {});
    const targetBucket = eff.s3Bucket;
    const targetRegion = eff.s3Region;
    const accessKeyId = eff.s3AccessKeyId;
    const secretAccessKey = eff.s3SecretAccessKey;
    const customEndpoint = eff.s3CustomEndpoint;

    if (!accessKeyId || !secretAccessKey) {
      return res.status(400).json({ success: false, error: 'AWS Access Key ID and Secret Access Key are required' });
    }
    if (!targetBucket) {
      return res.status(400).json({ success: false, error: 'AWS S3 Bucket name is required' });
    }

    const s3 = getS3Client({
      s3Region: targetRegion,
      s3AccessKeyId: accessKeyId,
      s3SecretAccessKey: secretAccessKey,
      s3CustomEndpoint: customEndpoint
    });

    if (!s3) {
      return res.status(400).json({ success: false, error: 'Could not create S3 client with provided credentials' });
    }

    try {
      await s3.send(new HeadBucketCommand({ Bucket: targetBucket }));
    } catch (headErr) {
      await s3.send(new ListObjectsV2Command({ Bucket: targetBucket, MaxKeys: 1 }));
    }

    res.json({
      success: true,
      message: `Connected successfully to S3 Bucket '${targetBucket}' in region '${targetRegion}'`,
      bucket: targetBucket,
      region: targetRegion
    });
  } catch (err) {
    console.error('[S3] Connection test error:', err);
    res.status(400).json({
      success: false,
      error: `S3 Connection failed: ${err.message || 'Check Bucket Name, Region, and Access Keys'}`
    });
  }
});

// Helper: Format date as YYYY-MM-DD in local time
function formatLocalDate(dateInput) {
  if (!dateInput) return formatLocalDate(new Date());
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return formatLocalDate(new Date());
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Helper: Determine the capture date for an ISBN from metadata or local filesystem timestamps
function getIsbnCaptureDate(cleanIsbn, folderPath, metadata) {
  if (!metadata) {
    metadata = readIsbnMetadata(cleanIsbn);
  }

  // 1. Check metadata shots: prioritize journal-specific shots (3..7)
  if (metadata?.shots) {
    for (let s = 3; s <= 7; s++) {
      const shot = metadata.shots[s];
      if (shot && (shot.savedAt || shot.capturedAt)) {
        return formatLocalDate(shot.savedAt || shot.capturedAt);
      }
    }
  }

  // 2. Check metadata level timestamps
  if (metadata?.completedAt) return formatLocalDate(metadata.completedAt);
  if (metadata?.capturedAt) return formatLocalDate(metadata.capturedAt);
  if (metadata?.updatedAt) return formatLocalDate(metadata.updatedAt);

  // 3. Check actual journal picture files in local folderPath (excluding box shots)
  if (folderPath && fs.existsSync(folderPath)) {
    try {
      const files = fs.readdirSync(folderPath);
      const imgFiles = files.filter(f => f.match(/\.(jpg|jpeg|png)$/i) && !f.startsWith('.'));
      const journalImgs = imgFiles.filter(f => !f.toLowerCase().includes('box'));

      for (const f of journalImgs) {
        const stat = fs.statSync(path.join(folderPath, f));
        const fileTime = stat.mtime || stat.birthtime;
        if (fileTime) {
          return formatLocalDate(fileTime);
        }
      }
    } catch (e) {}
  }

  // 4. Default to current local date
  return formatLocalDate(new Date());
}

// Active in-progress S3 uploads mutex to prevent duplicate simultaneous uploads of the same ISBN
const activeUploadsInProgress = new Map(); // cleanIsbn -> Promise

// Core helper: Upload proof folder for a specific ISBN to S3 (Pictures ONLY, no metadata.json)
async function uploadIsbnToS3(cleanIsbn, customConfig = {}) {
  if (activeUploadsInProgress.has(cleanIsbn)) {
    console.log(`[S3 Auto-Upload] Upload for ${cleanIsbn} already in progress. Awaiting existing task...`);
    return activeUploadsInProgress.get(cleanIsbn);
  }

  const uploadTask = (async () => {
    const folderPath = getFolderForIdentifier(cleanIsbn);
    if (!fs.existsSync(folderPath)) {
      throw new Error(`No local folder found for ISBN ${cleanIsbn}`);
    }

    // Ensure box shots (Shot 1 & Shot 2) are pulled from Box Source peers & inherited before checking completeness or uploading
    let meta = readIsbnMetadata(cleanIsbn);
    const baseIsbn = getBaseIsbn(cleanIsbn);
    const manifestMatch = findManifestItem(baseIsbn, null) || findManifestItem(cleanIsbn, null);
    const resolvedLot = (manifestMatch?.lotNumber && !isUnassignedLot(manifestMatch.lotNumber))
      ? manifestMatch.lotNumber
      : (meta?.lotNumber || manifestMatch?.lotNumber || '');
    const resolvedBox = (manifestMatch?.boxNumber && canonicalizeBoxNumber(manifestMatch.boxNumber))
      ? manifestMatch.boxNumber
      : (meta?.boxNumber || manifestMatch?.boxNumber || '');
    if (resolvedBox && (!findShotFileInFolder(folderPath, 1, cleanIsbn) || !findShotFileInFolder(folderPath, 2, cleanIsbn))) {
      await pullSingleBoxShotsFromPeer(resolvedLot, resolvedBox).catch(() => {});
      await applyBoxShotsToIsbn(cleanIsbn, resolvedLot, resolvedBox, folderPath).catch(() => {});
      meta = readIsbnMetadata(cleanIsbn) || meta;
    }

    const itemClient = getItemClient(cleanIsbn, meta, folderPath);
    const eff = getEffectiveS3Config(customConfig, itemClient);
    const targetBucket = eff.s3Bucket;
    const targetRegion = eff.s3Region;
    let prefix = (customConfig.s3Prefix || eff.s3Prefix || (itemClient === 'Jaguar' ? 'Phase-09/Lot-160J/' : 'innoscanmussgp1/JournalVerificationImages/')).trim();
    if (prefix && !prefix.endsWith('/')) prefix += '/';

    // Strict cross-client bucket guard: never upload Mustang items to a Jaguar bucket or vice versa
    const bucketIsJaguar = targetBucket.toLowerCase().includes('jag');
    const bucketIsMustang = targetBucket.toLowerCase().includes('mussgp') || targetBucket.toLowerCase().includes('mustang');
    if (itemClient === 'Mustang' && bucketIsJaguar) {
      throw new Error(`Cross-client upload blocked: ISBN ${cleanIsbn} (Lot: ${resolvedLot || 'Mustang'}) belongs to Mustang and cannot be uploaded to Jaguar bucket (${targetBucket}).`);
    }
    if (itemClient === 'Jaguar' && bucketIsMustang) {
      throw new Error(`Cross-client upload blocked: ISBN ${cleanIsbn} (Lot: ${resolvedLot || 'Jaguar'}) belongs to Jaguar and cannot be uploaded to Mustang bucket (${targetBucket}).`);
    }
    if (itemClient === 'Jaguar' && manifestData?.items?.length > 0 && !manifestMatch && !customConfig.forceUpload) {
      throw new Error(`Upload blocked: ISBN ${cleanIsbn} is not in the uploaded manifest and will not be auto-uploaded to Jaguar S3.`);
    }

    const s3 = getS3Client(eff);

    if (!s3 || !targetBucket) {
      throw new Error(`S3 is not configured for ${itemClient}. Please enter AWS Bucket and Access Keys for ${itemClient} in Settings.`);
    }

    // Clean up any stray legacy metadata.json from photo folder
    const legacyMetaPath = path.join(folderPath, 'metadata.json');
    if (fs.existsSync(legacyMetaPath)) {
      try {
        const data = await fs.readJson(legacyMetaPath);
        await saveIsbnMetadata(cleanIsbn, data);
        await fs.remove(legacyMetaPath);
      } catch (e) {}
    }

    // Detect multi-part book sets
    const allFilesInFolder = await fs.readdir(folderPath);
    const partNum = getPartNumber(cleanIsbn);
    const partTag = partNum !== null ? `_part${partNum}`.toLowerCase() : null;
    const existingParts = await findExistingParts(baseIsbn, allFilesInFolder);
    const isMultiPart = partNum !== null || (existingParts && existingParts.length > 0);

    // If upload is requested for base ISBN but the journal has parts, upload each part individually
    if (partNum === null && existingParts && existingParts.length > 0) {
      console.log(`[S3 Auto-Upload] Base ISBN ${cleanIsbn} has ${existingParts.length} parts. Uploading individual parts and purging un-parted duplicates...`);
      const results = [];
      for (const p of existingParts) {
        if (p.isComplete || customConfig.forceUpload) {
          try {
            const r = await uploadIsbnToS3(p.identifier, customConfig);
            results.push(r);
          } catch (partErr) {
            console.error(`[S3 Auto-Upload] Error uploading part ${p.identifier}:`, partErr.message);
          }
        }
      }
      return results[0] || { success: true, baseIsbn, partsUploaded: results.length };
    }

    // Clean up any stale un-parted duplicate image files on local disk if this is a multi-part book
    if (isMultiPart) {
      for (const f of allFilesInFolder) {
        if (!/_part\d+/i.test(f) && !/_copy\d+/i.test(f) && /\.(jpe?g|png)$/i.test(f)) {
          console.log(`[Storage Cleanup] Purging stale un-parted duplicate from local folder: ${f}`);
          await fs.remove(path.join(folderPath, f)).catch(() => {});
        }
      }
    }

    // Only upload valid photo image files (exclude json/zip/hidden/backup files like bak.* or .bak_*)
    let imageFiles = allFilesInFolder.filter(filename => {
      if (!filename.match(/\.(jpg|jpeg|png)$/i)) return false;
      if (filename.startsWith('.')) return false;
      const lower = filename.toLowerCase();
      if (lower.startsWith('bak') || lower.includes('.bak') || lower.includes('_bak') || lower.includes('bak.') || lower.includes('backup')) {
        return false;
      }
      if (partTag) {
        return lower.includes(partTag);
      }
      if (isMultiPart) {
        return /_part\d+/i.test(lower);
      }
      return true;
    });

    if (imageFiles.length === 0) {
      throw new Error(`Folder for ISBN ${cleanIsbn} contains no captured picture files.`);
    }

    // Check if journal verification is complete before uploading to S3
    let shotsCount = 0;
    for (let s = 1; s <= 7; s++) {
      if (findShotFileInFolder(folderPath, s, cleanIsbn)) shotsCount++;
    }
    // Also check if this is a base folder containing complete multi-part captures
    if (shotsCount < 7 && !partTag) {
      if (existingParts.length > 0 && existingParts.every(p => p.isComplete || p.shotsCount >= 7)) {
        shotsCount = 7;
      }
    }

    // Strict 7/7 completeness check: all 7 shots (Box A, Box B, Front, Spine, Title, Edition, Back) are required before S3 upload
    const isComplete = shotsCount >= 7 || Boolean(customConfig.forceUpload);
    if (!isComplete) {
      throw new Error(`Journal verification for ISBN ${cleanIsbn} is incomplete (${shotsCount}/7 shots). All 7 required pictures (Box A, Box B, and Shots 3–7) must be present before sending to S3.`);
    }

    const uploadedFiles = [];

    // Determine capture date for this specific ISBN
    const captureDate = getIsbnCaptureDate(cleanIsbn, folderPath, meta);

    // Build S3 folder key incorporating the item's actual lot and capture date
    let s3FolderPrefix = prefix;

    // Support placeholders {lot} / {lotNumber} and {project}
    if (/\{lot(?:number)?\}/i.test(s3FolderPrefix) && resolvedLot) {
      s3FolderPrefix = s3FolderPrefix.replace(/\{lot(?:number)?\}/gi, resolvedLot);
    } else if (itemClient === 'Jaguar' && resolvedLot && !isUnassignedLot(resolvedLot) && /j/i.test(resolvedLot)) {
      const cleanLot = resolvedLot.trim();
      if (/(Phase-\d+\/)Lot-[^/]+\//i.test(s3FolderPrefix)) {
        // Prevent cross-lot leakage (e.g. Lot-159J books uploading into hardcoded Phase-09/Lot-160J/ prefix)
        s3FolderPrefix = s3FolderPrefix.replace(/(Phase-\d+\/)Lot-[^/]+\//i, `$1${cleanLot}/`);
      } else if (/^Phase-\d+\/$/i.test(s3FolderPrefix)) {
        // Ensure a bare Phase-09/ prefix always places uploads inside Phase-09/<Lot>/
        s3FolderPrefix = `${s3FolderPrefix}${cleanLot}/`;
      }
    } else if (itemClient === 'Mustang') {
      // Organize Mustang uploads into innoscanmussgp1/JournalVerificationImages/<Lot>/<YYYY-MM-DD>/<ISBN>/
      let lotFolder = 'Unassigned-Lot';
      if (resolvedLot && !isUnassignedLot(resolvedLot)) {
        lotFolder = String(resolvedLot).trim().replace(/\s+/g, ' ').replace(/^lot\s+(\d+)/i, 'Lot-$1').replace(/^lot-/i, 'Lot-').replace(/[\/\\]+/g, '-');
      }
      if (/JournalVerificationImages\/$/i.test(s3FolderPrefix)) {
        s3FolderPrefix = `${s3FolderPrefix}${lotFolder}/`;
      } else if (/JournalVerificationImages\/[^/]+\/$/i.test(s3FolderPrefix) && !/\/\d{4}-\d{2}-\d{2}\/$/.test(s3FolderPrefix)) {
        s3FolderPrefix = s3FolderPrefix.replace(/(JournalVerificationImages\/)[^/]+\/$/i, `$1${lotFolder}/`);
      }
    }
    if (/\{project\}/i.test(s3FolderPrefix) && manifestMatch?.project) {
      s3FolderPrefix = s3FolderPrefix.replace(/\{project\}/gi, manifestMatch.project);
    }

    // Incorporate capture date
    let effectiveCaptureDate = captureDate;
    if (/\{date\}/i.test(s3FolderPrefix)) {
      s3FolderPrefix = s3FolderPrefix.replace(/\{date\}/gi, effectiveCaptureDate);
    } else if (/\/\d{4}-\d{2}-\d{2}\/$/.test(s3FolderPrefix)) {
      // If prefix already ends with an explicit date folder, substitute with the ISBN's actual capture date
      s3FolderPrefix = s3FolderPrefix.replace(/\/\d{4}-\d{2}-\d{2}\/$/, `/${effectiveCaptureDate}/`);
    } else {
      // Otherwise automatically append the capture date subfolder
      s3FolderPrefix = `${s3FolderPrefix}${effectiveCaptureDate}/`;
    }

    if (!s3FolderPrefix.endsWith('/')) s3FolderPrefix += '/';

    // Preserve the ORIGINAL Shots 3-7 capture date folder on S3:
    // If this ISBN already exists under an earlier date folder in the same lot (e.g. captured on PC 2 on 2026-12-03
    // and later synced to another PC on 2026-12-09), ALWAYS reuse that earliest original capture date folder
    // instead of creating a duplicate folder under a later date.
    const lotDateParentPrefix = s3FolderPrefix.replace(/\d{4}-\d{2}-\d{2}\/$/, '');
    const duplicateLaterPrefixesToPurge = [];
    try {
      if (lotDateParentPrefix && lotDateParentPrefix !== s3FolderPrefix) {
        const dateListRes = await s3.send(new ListObjectsV2Command({
          Bucket: targetBucket,
          Prefix: lotDateParentPrefix,
          Delimiter: '/'
        }));
        const allDatePrefixes = (dateListRes.CommonPrefixes || [])
          .map(p => p.Prefix)
          .filter(p => p && /\d{4}-\d{2}-\d{2}\/$/.test(p))
          .sort(); // ascending YYYY-MM-DD (earliest date first)

        const matchingDatePrefixes = [];
        for (const dp of allDatePrefixes) {
          const checkRes = await s3.send(new ListObjectsV2Command({
            Bucket: targetBucket,
            Prefix: `${dp}${baseIsbn}/`,
            MaxKeys: 1
          }));
          if (checkRes.Contents && checkRes.Contents.length > 0) {
            matchingDatePrefixes.push(dp);
          }
        }

        if (matchingDatePrefixes.length > 0) {
          const earliestExisting = matchingDatePrefixes[0];
          const earliestDateMatch = earliestExisting.match(/(\d{4}-\d{2}-\d{2})\/$/);
          const earliestDateStr = earliestDateMatch ? earliestDateMatch[1] : effectiveCaptureDate;

          // Keep the earliest date folder (original Shots 3-7 capture date)
          if (earliestDateStr <= effectiveCaptureDate) {
            if (earliestExisting !== s3FolderPrefix) {
              console.log(`[S3 Date Lock] Reusing original Shots 3-7 capture date folder ${earliestExisting}${baseIsbn}/ instead of creating duplicate under ${s3FolderPrefix}`);
            }
            s3FolderPrefix = earliestExisting;
            effectiveCaptureDate = earliestDateStr;
          }

          // Mark any other sibling date folders for this ISBN as duplicates to purge after upload
          for (const mp of matchingDatePrefixes) {
            if (mp !== s3FolderPrefix) duplicateLaterPrefixesToPurge.push(mp);
          }
        }
      }
    } catch (dateLockErr) {
      console.warn(`[S3 Date Lock] Warning checking existing date folders for ${baseIsbn}:`, dateLockErr.message);
    }

    // In multi-part sets, all parts are stored in 1 single base ISBN folder, not separated folders
    const s3BaseFolderKey = `${s3FolderPrefix}${baseIsbn}`;

    // 1. Inspect existing files on S3 to skip re-uploading pictures that already exist and purge stale duplicate/un-parted files
    const existingS3Files = new Map(); // filename (lowercase) -> { size: number, key: string }
    try {
      const listRes = await s3.send(new ListObjectsV2Command({
        Bucket: targetBucket,
        Prefix: `${s3BaseFolderKey}/`
      }));

      if (listRes.Contents && listRes.Contents.length > 0) {
        for (const obj of listRes.Contents) {
          const objKey = obj.Key;
          const baseName = (objKey.split('/').pop() || '').toLowerCase();
          
          // Check if this object is a stale un-parted duplicate in a multi-part book folder
          const isStaleUnpartedDuplicate = isMultiPart && 
            !/_part\d+/i.test(baseName) && 
            /\.(jpe?g|png)$/i.test(baseName);

          // Delete backup, temporary, hidden files, and stale un-parted duplicates
          if (isStaleUnpartedDuplicate || baseName.includes('bak') || baseName.startsWith('.') || baseName.includes('backup') || baseName.endsWith('.tmp')) {
            console.log(`[S3 Cleanup] Removing stale duplicate/backup file from S3: ${objKey}`);
            await s3.send(new DeleteObjectCommand({
              Bucket: targetBucket,
              Key: objKey
            })).catch(() => {});
          } else if (baseName) {
            existingS3Files.set(baseName, { size: obj.Size || 0, key: objKey });
          }
        }
      }
    } catch (cleanErr) {
      console.warn('[S3 Cleanup] Non-critical warning listing existing S3 files:', cleanErr.message);
    }

    // 2. Identify which specific files actually need uploading (skipping pictures already on S3 with matching size)
    const filesToUpload = [];

    for (const filename of imageFiles) {
      const filePath = path.join(folderPath, filename);
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) continue;

      const s3Key = `${s3BaseFolderKey}/${filename}`;
      const baseNameLower = filename.toLowerCase();
      const existingObj = existingS3Files.get(baseNameLower);

      // If file is already in S3 with matching size (> 100 bytes), DO NOT re-upload!
      if (existingObj && existingObj.size === stat.size && stat.size > 100) {
        const directUrl = `https://${targetBucket}.s3.${targetRegion}.amazonaws.com/${encodeURI(existingObj.key)}`;
        uploadedFiles.push({
          filename,
          s3Key: existingObj.key,
          s3Url: directUrl,
          presignedUrl: directUrl,
          sizeBytes: stat.size,
          alreadyExisted: true
        });
      } else {
        filesToUpload.push({ filename, filePath, s3Key, size: stat.size });
      }
    }

    if (filesToUpload.length === 0) {
      console.log(`[S3 Auto-Sync] All ${uploadedFiles.length} picture(s) for ${cleanIsbn} already exist in S3. 0 pictures re-sent.`);
    } else {
      console.log(`[S3 Auto-Sync] Uploading ${filesToUpload.length} missing/updated picture(s) for ${cleanIsbn} (${uploadedFiles.length} already in S3)...`);

      // Upload missing/updated pictures in parallel (concurrency 4 for optimal speed and reliability)
      const CONCURRENCY = 4;
      for (let i = 0; i < filesToUpload.length; i += CONCURRENCY) {
        const chunk = filesToUpload.slice(i, i + CONCURRENCY);
        await Promise.all(chunk.map(async ({ filename, filePath, s3Key, size }) => {
          const fileBuffer = await fs.readFile(filePath);
          let contentType = 'image/jpeg';
          if (filename.endsWith('.png')) contentType = 'image/png';

          let putSuccess = false;
          let lastErr = null;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              await s3.send(new PutObjectCommand({
                Bucket: targetBucket,
                Key: s3Key,
                Body: fileBuffer,
                ContentType: contentType
              }));
              putSuccess = true;
              break;
            } catch (uploadErr) {
              lastErr = uploadErr;
              console.warn(`[S3 Upload] Attempt ${attempt}/3 failed for ${s3Key}:`, uploadErr.message);
              if (attempt < 3) {
                await new Promise(r => setTimeout(r, 400 * attempt));
              }
            }
          }

          if (!putSuccess) {
            throw new Error(`Failed to upload ${filename} to S3 after 3 attempts: ${lastErr?.message}`);
          }

          const directUrl = `https://${targetBucket}.s3.${targetRegion}.amazonaws.com/${encodeURI(s3Key)}`;
          uploadedFiles.push({
            filename,
            s3Key,
            s3Url: directUrl,
            presignedUrl: directUrl,
            sizeBytes: size,
            alreadyExisted: false
          });
        }));
      }
    }

    const s3FolderUri = `s3://${targetBucket}/${s3BaseFolderKey}/`;

    // Purge any duplicate sibling date folders detected earlier (always keeping the earliest original Shots 3-7 capture date folder)
    if (duplicateLaterPrefixesToPurge.length > 0) {
      try {
        for (const dupDatePrefix of duplicateLaterPrefixesToPurge) {
          const dupIsbnPrefix = `${dupDatePrefix}${baseIsbn}/`;
          const dupObjsRes = await s3.send(new ListObjectsV2Command({
            Bucket: targetBucket,
            Prefix: dupIsbnPrefix
          }));
          const dupKeys = (dupObjsRes.Contents || []).map(o => o.Key).filter(Boolean);
          if (dupKeys.length > 0) {
            await s3.send(new DeleteObjectsCommand({
              Bucket: targetBucket,
              Delete: {
                Objects: dupKeys.map(Key => ({ Key })),
                Quiet: true
              }
            }));
            console.log(`[S3 Dedupe Guard] Purged duplicate folder s3://${targetBucket}/${dupIsbnPrefix} (${dupKeys.length} objects) — kept original date ${s3FolderUri}`);
          }
        }
      } catch (dedupeErr) {
        console.warn(`[S3 Dedupe Guard] Warning purging duplicate date folders for ${baseIsbn}:`, dedupeErr.message);
      }
    }
    
    // Choose best shareable link (generate pre-signed URL for the primary cover photo)
    const mainPhoto = uploadedFiles.find(f => f.filename.includes('front cover') || f.filename.includes('box') || f.filename.endsWith('.jpg'));
    let shareableLink = `https://${targetBucket}.s3.${targetRegion}.amazonaws.com/${s3BaseFolderKey}/`;
    if (mainPhoto) {
      try {
        const presigned = await getSignedUrl(s3, new GetObjectCommand({
          Bucket: targetBucket,
          Key: mainPhoto.s3Key
        }), { expiresIn: 604800 });
        if (presigned) {
          shareableLink = presigned;
          mainPhoto.presignedUrl = presigned;
        }
      } catch (e) {}
    }

    // Save S3 upload record into centralized .metadata/ directory
    let metadata = readIsbnMetadata(cleanIsbn) || {
      identifier: cleanIsbn,
      isbn: getBaseIsbn(cleanIsbn),
      shots: {}
    };
    const isCloudVerified = Boolean(uploadedFiles.length >= 7 || hasAllBookShots);
    metadata.s3Upload = {
      uploadedAt: new Date().toISOString(),
      bucket: targetBucket,
      region: targetRegion,
      captureDate: effectiveCaptureDate,
      s3FolderUri,
      shareableLink,
      fileCount: uploadedFiles.length,
      cloudVerified: isCloudVerified,
      cloudVerifiedAt: new Date().toISOString()
    };
    await saveIsbnMetadata(cleanIsbn, metadata);

    // If this was a multi-part upload, also update the base ISBN metadata so it reflects the shared S3 folder
    if (cleanIsbn !== baseIsbn) {
      let baseMeta = readIsbnMetadata(baseIsbn);
      if (baseMeta) {
        baseMeta.s3Upload = {
          ...(baseMeta.s3Upload || {}),
          uploadedAt: metadata.s3Upload.uploadedAt,
          bucket: targetBucket,
          region: targetRegion,
          captureDate: effectiveCaptureDate,
          s3FolderUri,
          shareableLink,
          fileCount: uploadedFiles.length,
          cloudVerified: isCloudVerified,
          cloudVerifiedAt: metadata.s3Upload.cloudVerifiedAt
        };
        await saveIsbnMetadata(baseIsbn, baseMeta);
      }
    }

    if (currentSession.activeIsbn === cleanIsbn && currentSession.metadata) {
      currentSession.metadata.s3Upload = metadata.s3Upload;
    }

    broadcastSession('S3_AUTO_UPLOADED', {
      isbn: cleanIsbn,
      s3Upload: metadata.s3Upload
    });

    console.log(`[S3 Auto-Upload] Verification for ${cleanIsbn} fully synchronized to ${s3FolderUri} (Capture Date: ${effectiveCaptureDate})`);

    return {
      success: true,
      isbn: cleanIsbn,
      bucket: targetBucket,
      region: targetRegion,
      captureDate: effectiveCaptureDate,
      prefix: s3FolderPrefix,
      s3FolderUri,
      shareableLink,
      uploadedAt: metadata.s3Upload.uploadedAt,
      files: uploadedFiles
    };
  })();

  activeUploadsInProgress.set(cleanIsbn, uploadTask);
  try {
    return await uploadTask;
  } finally {
    activeUploadsInProgress.delete(cleanIsbn);
  }
}

// -------------------------------------------------------------
// Background S3 Auto-Sync Queue & Periodic Scanner Engine
// -------------------------------------------------------------
let isSyncingS3 = false;
let s3QueueForceUpload = false;
const s3SyncQueue = new Set();
let s3SyncProgress = {
  isSyncing: false,
  totalPending: 0,
  completedCount: 0,
  failedCount: 0,
  currentIsbn: null,
  lastSyncAt: null,
  lastError: null
};

function enqueueS3Upload(cleanIsbn, forceUpload = false, highPriority = false) {
  if (!cleanIsbn || cleanIsbn.startsWith('.') || cleanIsbn.startsWith('_')) return;
  if (forceUpload) s3QueueForceUpload = true;
  if (highPriority) {
    // Jump straight to the front of the queue so live user captures upload immediately without delay
    const existing = Array.from(s3SyncQueue).filter(x => x !== cleanIsbn);
    s3SyncQueue.clear();
    s3SyncQueue.add(cleanIsbn);
    for (const it of existing) s3SyncQueue.add(it);
  } else {
    s3SyncQueue.add(cleanIsbn);
  }
  processS3Queue(s3QueueForceUpload).catch(err => console.error('[S3 Queue Error]', err));
}

async function processS3Queue(forceUpload = false) {
  if (isSyncingS3 || s3SyncQueue.size === 0) return;
  const anyConfigured = Object.keys(config.clientProfiles || { Mustang: 1, Jaguar: 1 }).some(c => {
    const cEff = getEffectiveS3Config({ forceUpload, manualTrigger: true }, c);
    return cEff.isConfigured;
  });
  if (!anyConfigured) {
    return;
  }

  isSyncingS3 = true;
  s3SyncProgress.isSyncing = true;
  s3SyncProgress.completedCount = 0;
  s3SyncProgress.failedCount = 0;
  s3SyncProgress.lastError = null;
  s3SyncProgress.totalPending = s3SyncQueue.size;

  try {
    while (s3SyncQueue.size > 0) {
      const nextIsbn = Array.from(s3SyncQueue)[0];
      s3SyncQueue.delete(nextIsbn);
      s3SyncProgress.currentIsbn = nextIsbn;

      try {
        await uploadIsbnToS3(nextIsbn, { forceUpload: forceUpload || s3QueueForceUpload });
        s3SyncProgress.completedCount++;
      } catch (err) {
        console.error(`[S3 Auto-Sync] Error uploading ${nextIsbn}:`, err.message);
        s3SyncProgress.failedCount++;
        s3SyncProgress.lastError = `${nextIsbn}: ${err.message}`;
      }
    }
  } finally {
    isSyncingS3 = false;
    s3QueueForceUpload = false;
    s3SyncProgress.isSyncing = false;
    s3SyncProgress.currentIsbn = null;
    s3SyncProgress.lastSyncAt = new Date().toISOString();
  }
}

// Helper: Get all journal folders across active storage path, all client profiles, and legacy root directory
async function getAllCandidateJournalFolders(allowedClients = null) {
  const folderMap = new Map(); // entryName -> fullFolderPath
  const reservedNames = new Set(['mustang', 'jaguar', '_boxes', '.metadata', 'storage', '.backups']);
  const seenRoots = new Set();

  const scanRoot = async (rootDir) => {
    if (!rootDir) return;
    const normRoot = path.normalize(rootDir).toLowerCase();
    if (seenRoots.has(normRoot) || !fs.existsSync(rootDir)) return;
    seenRoots.add(normRoot);
    try {
      const entries = await fs.readdir(rootDir, { withFileTypes: true });
      for (const dirent of entries) {
        if (!dirent.isDirectory()) continue;
        const entry = dirent.name;
        if (entry.startsWith('.') || entry.startsWith('_')) continue;
        if (reservedNames.has(entry.toLowerCase())) continue;
        if (folderMap.has(entry)) continue;
        folderMap.set(entry, path.join(rootDir, entry));
      }
    } catch (e) {}
  };

  if (Array.isArray(allowedClients) && allowedClients.length > 0) {
    for (const clientKey of allowedClients) {
      const p = config.clientProfiles?.[clientKey];
      if (p?.storagePath) {
        await scanRoot(p.storagePath);
      } else if (process.platform === 'win32') {
        await scanRoot(`C:\\Journal_Proofs\\${clientKey}`);
      }
    }
    return folderMap;
  }

  await scanRoot(config.storagePath);

  if (config.clientProfiles) {
    for (const p of Object.values(config.clientProfiles)) {
      if (p.storagePath && p.storagePath !== config.storagePath) {
        await scanRoot(p.storagePath);
      }
    }
  }

  if (config.storagePath) {
    const parentDir = path.dirname(config.storagePath);
    if (parentDir && parentDir !== config.storagePath) {
      await scanRoot(parentDir);
    }
  }

  if (process.platform === 'win32') {
    await scanRoot('C:\\Journal_Proofs\\Mustang');
    await scanRoot('C:\\Journal_Proofs\\Jaguar');
    await scanRoot('C:\\Journal_Proofs');
  }

  return folderMap;
}

let isScanningS3 = false;

async function scanAllPendingJournalsForS3(forceAll = false, manualTrigger = false) {
  if (isScanningS3 && !manualTrigger) {
    return { eligible: true, queued: 0, totalQueueSize: s3SyncQueue.size };
  }
  isScanningS3 = true;
  try {
    const clientKeys = config.clientProfiles ? Object.keys(config.clientProfiles) : ['Jaguar', 'Mustang'];
    const enabledClients = clientKeys.filter(c => {
      const cEff = getEffectiveS3Config({ forceUpload: forceAll, manualTrigger }, c);
      return cEff.isConfigured && (cEff.s3Enabled || manualTrigger || forceAll);
    });

    if (enabledClients.length === 0) {
      return { eligible: false, message: 'S3 credentials not configured for any client. Please check AWS Bucket and Access Keys in Settings.' };
    }

    // Only scan storage roots for clients that actually have S3 enabled (avoids scanning thousands of disabled-client folders every minute)
    const folderMap = await getAllCandidateJournalFolders((manualTrigger || forceAll) ? null : enabledClients);
    if (folderMap.size === 0) {
      return { eligible: true, queued: 0, totalQueueSize: s3SyncQueue.size };
    }

    // Pre-stat directory mtimes asynchronously in yielded batches (avoids 150,000+ sync fs.statSync calls inside Array.sort)
    const rawEntries = Array.from(folderMap.entries());
    const entriesWithMtime = [];
    const STAT_BATCH = 64;
    for (let i = 0; i < rawEntries.length; i += STAT_BATCH) {
      const batch = rawEntries.slice(i, i + STAT_BATCH);
      const stated = await Promise.all(
        batch.map(async ([entry, folderPath]) => {
          try {
            const st = await fs.promises.stat(folderPath);
            return [entry, folderPath, st.mtimeMs || 0];
          } catch (e) {
            return [entry, folderPath, 0];
          }
        })
      );
      entriesWithMtime.push(...stated);
      await new Promise(r => setImmediate(r));
    }

    entriesWithMtime.sort((a, b) => b[2] - a[2]);
    const folderEntries = entriesWithMtime.map(([entry, folderPath]) => [entry, folderPath]);

    let queuedCount = 0;
    let processedIdx = 0;

    for (const [entry, folderPath] of folderEntries) {
      processedIdx++;
      if (processedIdx % 30 === 0) {
        await new Promise(r => setImmediate(r));
      }

      let meta = readIsbnMetadata(entry);

      const allFiles = await fs.readdir(folderPath).catch(() => []);
      let imageFiles = allFiles.filter(f => f.match(/\.(jpg|jpeg|png)$/i) && !f.startsWith('.'));
      if (imageFiles.length === 0) continue;

      // Clean up legacy metadata.json from photo folder
      if (allFiles.includes('metadata.json')) {
        const strayMeta = path.join(folderPath, 'metadata.json');
        try {
          const m = await fs.readJson(strayMeta);
          await saveIsbnMetadata(entry, m);
          await fs.remove(strayMeta);
        } catch (e) {}
      }

      // Only check multi-part if filenames actually contain _Part<N>
      const hasPartFiles = imageFiles.some(f => /_part\d+/i.test(f));
      if (hasPartFiles) {
        const existingParts = await findExistingParts(entry, allFiles);
        if (existingParts.length > 0) {
          for (const p of existingParts) {
            let pMeta = readIsbnMetadata(p.identifier);
            const manifestMatch = findManifestItem(entry) || findManifestItem(p.identifier);
            const resolvedLot = pMeta?.lotNumber || manifestMatch?.lotNumber || '';
            const resolvedBox = pMeta?.boxNumber || manifestMatch?.boxNumber || '';
            if (resolvedBox && (!findShotFileInFolder(folderPath, 1, p.identifier, allFiles) || !findShotFileInFolder(folderPath, 2, p.identifier, allFiles))) {
              await applyBoxShotsToIsbn(p.identifier, resolvedLot, resolvedBox, folderPath).catch(() => {});
              pMeta = readIsbnMetadata(p.identifier) || pMeta;
            }

            let pShotsFound = 0;
            for (let s = 1; s <= 7; s++) {
              if (findShotFileInFolder(folderPath, s, p.identifier)) pShotsFound++;
            }
            // Strict 7/7 rule: require all 7 shots (including Box A & Box B) before S3 upload
            const pComplete = pShotsFound >= 7;
            const pHasUploaded = Boolean(pMeta?.s3Upload?.uploadedAt);
            const partTag = `_part${p.partNumber}`.toLowerCase();
            const partImageCount = imageFiles.filter(f => f.toLowerCase().includes(partTag)).length;
            const pUploadedCount = pMeta?.s3Upload?.fileCount || 0;

            let pHasNewerFiles = false;
            if (pHasUploaded && pMeta?.s3Upload?.uploadedAt) {
              const lastUploadMs = new Date(pMeta.s3Upload.uploadedAt).getTime();
              for (const f of imageFiles) {
                if (f.toLowerCase().includes(partTag)) {
                  try {
                    const st = fs.statSync(path.join(folderPath, f));
                    if (st.mtimeMs > lastUploadMs) { pHasNewerFiles = true; break; }
                  } catch (e) {}
                }
              }
            }

            const pClient = getItemClient(p.identifier, pMeta, folderPath);
            const pEff = getEffectiveS3Config({ forceUpload: forceAll, manualTrigger }, pClient);
            if (!pEff.isConfigured) continue;
            if (!pEff.s3Enabled && !manualTrigger && !forceAll) continue;

            // Pictures are directed to S3 when completed only
            if (pComplete) {
              if (!pHasUploaded || partImageCount > pUploadedCount || pHasNewerFiles || forceAll) {
                s3SyncQueue.add(p.identifier);
                queuedCount++;
              }
            }
          }
          continue;
        }
      }

      const hasUploaded = Boolean(meta?.s3Upload?.uploadedAt);
      const uploadedFileCount = meta?.s3Upload?.fileCount || 0;

      const itemClient = getItemClient(entry, meta, folderPath);
      const itemEff = getEffectiveS3Config({ forceUpload: forceAll, manualTrigger }, itemClient);
      if (!itemEff.isConfigured) {
        continue;
      }
      if (!itemEff.s3Enabled && !manualTrigger && !forceAll) {
        continue;
      }

      const baseIsbn = getBaseIsbn(entry);
      const manifestMatch = findManifestItem(baseIsbn) || findManifestItem(entry);
      const resolvedLot = meta?.lotNumber || manifestMatch?.lotNumber || '';
      const resolvedBox = meta?.boxNumber || manifestMatch?.boxNumber || '';

      // Inherit Shot 1 (Box A) & Shot 2 (Box B) if captured in local _boxes before checking completeness
      if (resolvedBox && (!findShotFileInFolder(folderPath, 1, entry, allFiles) || !findShotFileInFolder(folderPath, 2, entry, allFiles))) {
        const resInherit = await applyBoxShotsToIsbn(entry, resolvedLot, resolvedBox, folderPath).catch(() => ({ inherited1: false, inherited2: false }));
        if (resInherit && (resInherit.inherited1 || resInherit.inherited2)) {
          meta = readIsbnMetadata(entry) || meta;
          const refreshedFiles = await fs.readdir(folderPath).catch(() => []);
          imageFiles = refreshedFiles.filter(f => f.match(/\.(jpg|jpeg|png)$/i) && !f.startsWith('.'));
        }
      }

      let shotsFound = 0;
      for (let s = 1; s <= 7; s++) {
        if (findShotFileInFolder(folderPath, s, entry, imageFiles)) shotsFound++;
      }
      // Strict 7/7 rule: require all 7 shots (including Box A & Box B) before S3 upload
      const isComplete = shotsFound >= 7;

      // Pictures are directed to S3 when completed only
      if (!isComplete) {
        continue;
      }

      let hasNewerFiles = false;
      if (hasUploaded && meta?.s3Upload?.uploadedAt) {
        const lastUploadMs = new Date(meta.s3Upload.uploadedAt).getTime();
        for (const f of imageFiles) {
          try {
            const st = fs.statSync(path.join(folderPath, f));
            if (st.mtimeMs > (lastUploadMs + 5000)) { hasNewerFiles = true; break; }
          } catch (e) {}
        }
      }

      // Queue for S3 upload ONLY if 100% complete and not yet uploaded, or if new images exist locally, or if forced
      if (!hasUploaded || imageFiles.length > uploadedFileCount || hasNewerFiles || forceAll) {
        s3SyncQueue.add(entry);
        queuedCount++;
      }
    }

    if (queuedCount > 0) {
      if (forceAll) s3QueueForceUpload = true;
      console.log(`[S3 Auto-Sync Daemon] Detected ${queuedCount} complete unuploaded journal(s). Automatically uploading in background...`);
      processS3Queue(forceAll).catch(err => console.error('[S3 Queue Error]', err));
    }

    return {
      eligible: true,
      queued: queuedCount,
      totalOnDisk: folderMap.size,
      totalQueueSize: s3SyncQueue.size
    };
  } catch (err) {
    console.error('[S3 Scanner Error]', err);
    return { eligible: false, error: err.message };
  } finally {
    isScanningS3 = false;
  }
}

// Endpoint: Trigger full scan & sync of all pending journals to S3
app.post('/api/s3/sync-all', async (req, res) => {
  try {
    const force = Boolean(req.body?.force);
    await migrateAllLegacyMetadata();
    const result = await scanAllPendingJournalsForS3(force, true);
    res.json({ success: result.eligible !== false, ...result, progress: s3SyncProgress });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint: Get current S3 background auto-sync status
app.get('/api/s3/sync-status', (req, res) => {
  const clientKeys = config.clientProfiles ? Object.keys(config.clientProfiles) : ['Jaguar', 'Mustang'];
  const anyConfigured = clientKeys.some(c => {
    const cEff = getEffectiveS3Config({}, c);
    return cEff.isConfigured && cEff.s3Enabled;
  });
  const eff = getEffectiveS3Config();
  res.json({
    success: true,
    queueSize: s3SyncQueue.size,
    progress: s3SyncProgress,
    s3Configured: Boolean((eff.s3Enabled && eff.isConfigured) || anyConfigured)
  });
});

// Upload proof folder for a specific ISBN to S3
app.post('/api/s3/upload-isbn', async (req, res) => {
  try {
    const { isbn } = req.body;
    if (!isbn) {
      return res.status(400).json({ error: 'ISBN is required' });
    }

    const cleanIsbn = sanitizeIsbn(isbn);
    const result = await uploadIsbnToS3(cleanIsbn, req.body);
    res.json(result);
  } catch (err) {
    console.error('[S3] Upload error:', err);
    res.status(500).json({ error: `Failed to upload to S3: ${err.message}` });
  }
});

// Automated S3 Audit, Reconciliation & Self-Healing Engine
app.post('/api/s3/audit-reconcile', async (req, res) => {
  try {
    const { client, lotNumber, boxNumber, autoHeal = true } = req.body || {};
    const targetClient = client || config.activeClient || 'Jaguar';
    const eff = getEffectiveS3Config({}, targetClient);

    if (!eff.isConfigured) {
      return res.status(400).json({ error: `AWS S3 credentials not configured for client ${targetClient}. Please check Settings.` });
    }

    const s3 = getS3Client(eff);
    const targetBucket = eff.s3Bucket;
    const targetRegion = eff.s3Region;
    let basePrefix = eff.s3Prefix || '';
    if (lotNumber && /\{lot(?:number)?\}/i.test(basePrefix)) {
      basePrefix = basePrefix.replace(/\{lot(?:number)?\}/gi, lotNumber);
    }

    console.log(`[S3 Audit Engine] Auditing S3 bucket ${targetBucket} (prefix: "${basePrefix}") for ${targetClient}...`);

    // List all objects in S3 under prefix with pagination
    const s3Objects = new Map();
    let continuationToken = null;
    let totalS3Objects = 0;
    do {
      const listParams = {
        Bucket: targetBucket,
        Prefix: basePrefix,
        ContinuationToken: continuationToken
      };
      const listRes = await s3.send(new ListObjectsV2Command(listParams));
      if (listRes.Contents) {
        for (const obj of listRes.Contents) {
          totalS3Objects++;
          s3Objects.set(obj.Key, obj.Size || 0);
        }
      }
      continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : null;
    } while (continuationToken);

    console.log(`[S3 Audit Engine] Found ${totalS3Objects} total objects on S3 under "${basePrefix}".`);

    const folderMap = await getAllCandidateJournalFolders();
    const auditResults = [];
    let fullyVerifiedCount = 0;
    let missingFilesCount = 0;
    let autoHealedCount = 0;

    for (const [cleanIsbn, folderPath] of folderMap.entries()) {
      let meta = readIsbnMetadata(cleanIsbn);
      const baseIsbn = getBaseIsbn(cleanIsbn);
      const manifestMatch = findManifestItem(baseIsbn) || findManifestItem(cleanIsbn);
      const itemClient = getItemClient(cleanIsbn, meta);
      if (itemClient.toLowerCase() !== targetClient.toLowerCase()) continue;

      const itemLot = meta?.lotNumber || manifestMatch?.lotNumber || '';
      const itemBox = meta?.boxNumber || manifestMatch?.boxNumber || '';
      if (lotNumber && !isMatchingLotNumber(itemLot, lotNumber)) continue;
      if (boxNumber && !isMatchingBoxNumber(itemBox, boxNumber)) continue;

      // Inherit box shots if missing before checking completeness
      if (itemBox && (!findShotFileInFolder(folderPath, 1, cleanIsbn) || !findShotFileInFolder(folderPath, 2, cleanIsbn))) {
        await applyBoxShotsToIsbn(cleanIsbn, itemLot, itemBox, folderPath).catch(() => {});
        meta = readIsbnMetadata(cleanIsbn) || meta;
      }

      const allFiles = await fs.readdir(folderPath).catch(() => []);
      const imageFiles = allFiles.filter(f => f.match(/\.(jpg|jpeg|png)$/i) && !f.startsWith('.'));
      if (imageFiles.length === 0) continue;

      let shotsPresent = 0;
      for (let s = 1; s <= 7; s++) {
        if (findShotFileInFolder(folderPath, s, cleanIsbn, imageFiles)) shotsPresent++;
      }
      const hasFrontCover = Boolean(findShotFileInFolder(folderPath, 3, cleanIsbn, imageFiles));
      const hasSpine = Boolean(findShotFileInFolder(folderPath, 4, cleanIsbn, imageFiles));
      const hasTitlePage = Boolean(findShotFileInFolder(folderPath, 5, cleanIsbn, imageFiles));
      const hasEditionNotice = Boolean(findShotFileInFolder(folderPath, 6, cleanIsbn, imageFiles));
      const hasBackCover = Boolean(findShotFileInFolder(folderPath, 7, cleanIsbn, imageFiles));
      const hasAllBookShots = hasFrontCover && hasSpine && hasTitlePage && hasEditionNotice && hasBackCover;
      const isLocallyComplete = shotsPresent >= 7 || hasAllBookShots || meta?.isComplete;
      if (!isLocallyComplete) continue;

      const captureDate = getIsbnCaptureDate(cleanIsbn, folderPath, meta);
      let s3FolderPrefix = eff.s3Prefix || '';
      if (/\{lot(?:number)?\}/i.test(s3FolderPrefix) && itemLot) {
        s3FolderPrefix = s3FolderPrefix.replace(/\{lot(?:number)?\}/gi, itemLot);
      }
      if (/\{project\}/i.test(s3FolderPrefix) && manifestMatch?.project) {
        s3FolderPrefix = s3FolderPrefix.replace(/\{project\}/gi, manifestMatch.project);
      }
      if (/\{date\}/i.test(s3FolderPrefix)) {
        s3FolderPrefix = s3FolderPrefix.replace(/\{date\}/gi, captureDate);
      } else if (/\/\d{4}-\d{2}-\d{2}\/$/.test(s3FolderPrefix)) {
        s3FolderPrefix = s3FolderPrefix.replace(/\/\d{4}-\d{2}-\d{2}\/$/, `/${captureDate}/`);
      } else {
        s3FolderPrefix = `${s3FolderPrefix}${captureDate}/`;
      }
      if (!s3FolderPrefix.endsWith('/')) s3FolderPrefix += '/';
      const s3BaseFolderKey = `${s3FolderPrefix}${baseIsbn}`;

      // Purge any stale un-parted duplicate files on S3 if this journal has parts
      const hasPartFiles = imageFiles.some(f => /_part\d+/i.test(f));
      if (hasPartFiles && autoHeal) {
        for (const [s3Key] of s3Objects.entries()) {
          if (s3Key.startsWith(`${s3BaseFolderKey}/`)) {
            const baseName = (s3Key.split('/').pop() || '').toLowerCase();
            if (!/_part\d+/i.test(baseName) && (/\.(jpe?g|png)$/i.test(baseName) || baseName.includes('bak') || baseName.includes('backup') || baseName.endsWith('.tmp'))) {
              console.log(`[S3 Self-Heal] Deleting stale duplicate/backup file from S3: ${s3Key}`);
              await s3.send(new DeleteObjectCommand({
                Bucket: targetBucket,
                Key: s3Key
              })).catch(() => {});
              s3Objects.delete(s3Key);
            }
          }
        }
      }

      const missingOnS3 = [];
      const presentOnS3 = [];

      for (const img of imageFiles) {
        const expectedKey = `${s3BaseFolderKey}/${img}`;
        const s3Size = s3Objects.get(expectedKey);
        if (typeof s3Size === 'number' && s3Size > 100) {
          presentOnS3.push(img);
        } else {
          missingOnS3.push(img);
        }
      }

      const isVerified = missingOnS3.length === 0 && (presentOnS3.length >= 7 || hasAllBookShots);
      if (isVerified) {
        fullyVerifiedCount++;
        if (!meta) meta = { identifier: cleanIsbn, isbn: baseIsbn };
        if (!meta.s3Upload) meta.s3Upload = {};
        meta.s3Upload.cloudVerified = true;
        meta.s3Upload.cloudVerifiedAt = meta.s3Upload.cloudVerifiedAt || new Date().toISOString();
        meta.s3Upload.bucket = targetBucket;
        meta.s3Upload.region = targetRegion;
        meta.s3Upload.s3FolderUri = `s3://${targetBucket}/${s3BaseFolderKey}/`;
        meta.s3Upload.fileCount = presentOnS3.length;
        await saveIsbnMetadata(cleanIsbn, meta);
      } else {
        missingFilesCount += missingOnS3.length;
        if (autoHeal) {
          console.log(`[S3 Self-Heal] Journal ${cleanIsbn} has ${missingOnS3.length} missing picture(s) on S3. Queuing for immediate upload...`);
          enqueueS3Upload(cleanIsbn, false, true);
          autoHealedCount++;
        }
      }

      auditResults.push({
        isbn: cleanIsbn,
        lotNumber: itemLot,
        boxNumber: itemBox,
        locallyComplete: isLocallyComplete,
        verifiedInS3: isVerified,
        presentCount: presentOnS3.length,
        missingCount: missingOnS3.length,
        missingFiles: missingOnS3,
        s3FolderUri: `s3://${targetBucket}/${s3BaseFolderKey}/`
      });
    }

    invalidateMetadataIndex();
    invalidateBoxesDiskCache();

    res.json({
      success: true,
      client: targetClient,
      bucket: targetBucket,
      totalS3ObjectsFound: totalS3Objects,
      auditedCount: auditResults.length,
      fullyVerifiedCount,
      missingFilesCount,
      autoHealedCount,
      items: auditResults
    });
  } catch (err) {
    console.error('[S3 Audit Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// S3 Cloud Explorer & Automated QC Verification Engine
// -------------------------------------------------------------
const KNOWN_S3_BUCKETS = [
  'innoscanjagjx1-s3',
  'innoscanmussgp1-s3'
];

const s3ExplorerCaches = new Map();
const activeExplorerFetches = new Map();

// Helper to select 1 canonical image per shot (7 shots total), eliminating duplicates and part-duplicates
function getShotType(fn) {
  fn = (fn || '').toLowerCase();
  // Book shots
  if (fn.includes('front cover') || fn.includes('front_cover') || fn.includes('shot_3') || fn.includes('shot3') || /(?:^|[^0-9])3_front/i.test(fn) || (fn.includes('front') && !fn.includes('matter'))) return 'front';
  if (fn.includes('back cover') || fn.includes('back_cover') || fn.includes('shot_7') || fn.includes('shot7') || /(?:^|[^0-9])7_back/i.test(fn) || fn.includes('back')) return 'back';
  if (fn.includes('title page') || fn.includes('title_page') || fn.includes('shot_5') || fn.includes('shot5') || /(?:^|[^0-9])5_title/i.test(fn) || fn.includes('title')) return 'title';
  if (fn.includes('spine') || fn.includes('shot_4') || fn.includes('shot4') || /(?:^|[^0-9])4_spine/i.test(fn)) return 'spine';
  if (fn.includes('edition notice') || fn.includes('edition_notice') || fn.includes('front_matter') || fn.includes('front matter') || fn.includes('shot_6') || fn.includes('shot6') || /(?:^|[^0-9])6_edition/i.test(fn) || fn.includes('edition')) return 'edition';
  // Box B checked before Box A to prevent false matches on "1_box" from ISBN ending with 1
  if (fn.includes('box b') || fn.includes('box_b') || fn.includes('unbox') || fn.includes('shot_2') || fn.includes('shot2') || /(?:^|[^0-9])2_box/i.test(fn)) return 'boxB';
  // Box A
  if (fn.includes('box a') || fn.includes('box_a') || fn.includes('shot_1') || fn.includes('shot1') || /(?:^|[^0-9])1_box/i.test(fn) || fn.endsWith('box.jpg') || fn.includes('_box.jpg')) return 'boxA';
  return 'other';
}

// Detect genuine multi-part books: only if at least 2 distinct parts have book shots
function detectPartsCount(files = []) {
  const partsWithBookShots = new Set();
  for (const f of files) {
    const fn = typeof f === 'string' ? f : f.filename || f.key || '';
    const p = getPartNumber(fn);
    const shot = getShotType(fn);
    if (p !== null && ['front', 'back', 'title', 'spine', 'edition'].includes(shot)) {
      partsWithBookShots.add(p);
    }
  }
  return partsWithBookShots.size >= 2 ? Math.max(...partsWithBookShots) : 1;
}

// Helper to select clean canonical images (eliminating duplicate shots within each part)
function getCanonicalJournalFiles(files = [], partsCount = 1) {
  if (!Array.isArray(files) || files.length === 0) return [];

  const getRank = (fn) => {
    const shot = getShotType(fn);
    switch (shot) {
      case 'front': return 1;
      case 'back': return 2;
      case 'title': return 3;
      case 'spine': return 4;
      case 'edition': return 5;
      case 'boxA': return 6;
      case 'boxB': return 7;
      default: return 99;
    }
  };

  const sorted = [...files].sort((a, b) => {
    const fnA = typeof a === 'string' ? a : a.filename || a.key || '';
    const fnB = typeof b === 'string' ? b : b.filename || b.key || '';
    return fnA.localeCompare(fnB, undefined, { numeric: true });
  });

  if (partsCount > 1) {
    const partShotsMap = new Map();
    const sharedBoxMap = new Map();
    const unranked = [];

    const isNewerFile = (cand, cur) => {
      const tA = cand && typeof cand === 'object' && cand.lastModified ? Date.parse(cand.lastModified) : 0;
      const tB = cur && typeof cur === 'object' && cur.lastModified ? Date.parse(cur.lastModified) : 0;
      return tA > tB;
    };

    for (const f of sorted) {
      const fn = typeof f === 'string' ? f : f.filename || f.key || '';
      if (fn.startsWith('.') || fn.includes('.bak') || fn.endsWith('.json')) continue;
      const rank = getRank(fn);
      const part = getPartNumber(fn);

      if (rank >= 1 && rank <= 7) {
        if (part !== null) {
          const key = `${part}_${rank}`;
          if (!partShotsMap.has(key) || isNewerFile(f, partShotsMap.get(key))) {
            partShotsMap.set(key, f);
          }
        } else {
          if (rank === 6 || rank === 7) {
            if (!sharedBoxMap.has(rank) || isNewerFile(f, sharedBoxMap.get(rank))) sharedBoxMap.set(rank, f);
          } else {
            const key = `1_${rank}`;
            if (!partShotsMap.has(key) || isNewerFile(f, partShotsMap.get(key))) partShotsMap.set(key, f);
          }
        }
      } else {
        unranked.push(f);
      }
    }

    const res = [];
    for (let p = 1; p <= partsCount; p++) {
      // 1..7: Front, Back, Title, Spine, Edition, Box A, Box B for this part
      for (let r = 1; r <= 7; r++) {
        const k = `${p}_${r}`;
        if (partShotsMap.has(k)) {
          res.push(partShotsMap.get(k));
        }
      }
    }

    // If box shots were shared (not parted), append shared Box A and Box B
    const hasAnyPartedBox = Array.from(partShotsMap.keys()).some(k => k.endsWith('_6') || k.endsWith('_7'));
    if (!hasAnyPartedBox) {
      if (sharedBoxMap.has(6)) res.push(sharedBoxMap.get(6));
      if (sharedBoxMap.has(7)) res.push(sharedBoxMap.get(7));
    }

    return res.length > 0 ? [...res, ...unranked] : sorted;
  } else {
    const shotMap = new Map();
    const unranked = [];

    const isNewerFile = (cand, cur) => {
      const tA = cand && typeof cand === 'object' && cand.lastModified ? Date.parse(cand.lastModified) : 0;
      const tB = cur && typeof cur === 'object' && cur.lastModified ? Date.parse(cur.lastModified) : 0;
      return tA > tB;
    };

    for (const f of sorted) {
      const fn = typeof f === 'string' ? f : f.filename || f.key || '';
      if (fn.startsWith('.') || fn.includes('.bak') || fn.endsWith('.json')) continue;
      const rank = getRank(fn);
      if (rank >= 1 && rank <= 7) {
        if (!shotMap.has(rank) || isNewerFile(f, shotMap.get(rank))) shotMap.set(rank, f);
      } else {
        unranked.push(f);
      }
    }
    const res = [];
    for (let r = 1; r <= 7; r++) {
      if (shotMap.has(r)) res.push(shotMap.get(r));
    }
    return res.length > 0 ? [...res, ...unranked] : sorted;
  }
}

function verifyJournalShots(files = [], expectedParts = null) {
  const filenames = files.map(f => (typeof f === 'string' ? f : f.filename || f.key || '').toLowerCase());
  
  const detectedParts = detectPartsCount(files);
  const targetParts = expectedParts && expectedParts > 1 ? expectedParts : detectedParts;
  const isMultiPart = targetParts > 1;

  const boxA = filenames.some(f => getShotType(f) === 'boxA');
  const boxB = filenames.some(f => getShotType(f) === 'boxB');

  let frontCover = false;
  let backCover = false;
  let titlePage = false;
  let spine = false;
  let editionNotice = false;
  let allPartsComplete = false;

  if (isMultiPart) {
    let partsOk = true;
    for (let p = 1; p <= targetParts; p++) {
      const partFiles = filenames.filter(f => getPartNumber(f) === p);
      const pFront = partFiles.some(f => getShotType(f) === 'front');
      const pBack = partFiles.some(f => getShotType(f) === 'back');
      const pTitle = partFiles.some(f => getShotType(f) === 'title');
      const pSpine = partFiles.some(f => getShotType(f) === 'spine');
      const pEdition = partFiles.some(f => getShotType(f) === 'edition');
      if (!pFront || !pBack || !pTitle || !pSpine || !pEdition) {
        partsOk = false;
      }
    }
    allPartsComplete = partsOk;
    frontCover = filenames.some(f => getShotType(f) === 'front');
    backCover = filenames.some(f => getShotType(f) === 'back');
    titlePage = filenames.some(f => getShotType(f) === 'title');
    spine = filenames.some(f => getShotType(f) === 'spine');
    editionNotice = filenames.some(f => getShotType(f) === 'edition');
  } else {
    frontCover = filenames.some(f => getShotType(f) === 'front');
    backCover = filenames.some(f => getShotType(f) === 'back');
    titlePage = filenames.some(f => getShotType(f) === 'title');
    spine = filenames.some(f => getShotType(f) === 'spine');
    editionNotice = filenames.some(f => getShotType(f) === 'edition');
    allPartsComplete = Boolean(frontCover && backCover && titlePage && spine && editionNotice);
  }

  // Box complete: Box A and Box B, or Box A if station captured 1 box photo
  const boxComplete = (boxA && boxB) || (boxA && !boxB && filenames.length >= (isMultiPart ? 1 + targetParts * 5 : 6));
  const allComplete = Boolean(boxComplete && allPartsComplete);

  const hasPartedBox = filenames.some(f => {
    const s = getShotType(f);
    return (s === 'boxA' || s === 'boxB') && getPartNumber(f) !== null;
  });

  return {
    frontCover: Boolean(frontCover),
    backCover: Boolean(backCover),
    titlePage: Boolean(titlePage),
    spine: Boolean(spine),
    editionNotice: Boolean(editionNotice),
    boxA: Boolean(boxA),
    boxB: Boolean(boxB),
    allComplete,
    allPartsComplete,
    actualParts: targetParts,
    expectedParts: targetParts,
    filesCount: files.length,
    expectedCount: isMultiPart ? (hasPartedBox ? targetParts * 7 : 2 + targetParts * 5) : 7
  };
}

async function loadS3ExplorerData({ targetBucket = 'innoscanjagjx1-s3', basePrefix = '', forceRefresh = false, client = null } = {}) {
  const isMustang = targetBucket.includes('mussgp') || targetBucket.includes('mustang');
  const clientName = client || (isMustang ? 'Mustang' : 'Jaguar');
  const eff = getEffectiveS3Config({}, clientName);
  const s3 = getS3Client(eff);
  const bucket = targetBucket || eff.s3Bucket || 'innoscanjagjx1-s3';
  
  let prefix = basePrefix !== undefined && basePrefix !== '' ? basePrefix : '';
  if (!prefix || prefix === 'innoscanmussgp1/') {
    prefix = isMustang ? 'innoscanmussgp1/JournalVerificationImages/' : 'Phase-09/Lot-159J/';
  }

  const safeKey = `${bucket}_${prefix}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cachePath = path.join(__dirname, 'data', `s3_cache_${safeKey}.json`);

  // 1. Check in-memory cache
  const memCached = s3ExplorerCaches.get(safeKey);
  const now = Date.now();
  if (memCached && !forceRefresh && (now - memCached.timestamp < 3600000)) { // 1 hr TTL
    return memCached;
  }

  // 2. Check on-disk cache if not forcing refresh
  if (!forceRefresh && fs.existsSync(cachePath)) {
    try {
      const diskData = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (diskData && diskData.isbns) {
        const restored = {
          timestamp: diskData.timestamp || now,
          bucket: diskData.bucket || bucket,
          prefix: diskData.prefix || prefix,
          dates: diskData.dates || [],
          isbns: new Map(diskData.isbns),
          stats: diskData.stats || {}
        };
        s3ExplorerCaches.set(safeKey, restored);
        console.log(`[S3 Explorer Engine] Loaded disk cache for ${safeKey} (${restored.isbns.size} journals).`);
        return restored;
      }
    } catch (diskErr) {
      console.warn(`[S3 Explorer Engine] Failed reading disk cache for ${safeKey}:`, diskErr.message);
    }
  }

  // 3. Deduplicate active in-flight fetches
  if (activeExplorerFetches.has(safeKey)) {
    return await activeExplorerFetches.get(safeKey);
  }

  const fetchPromise = (async () => {
    console.log(`[S3 Explorer Engine] Fetching S3 listing for bucket "${bucket}", prefix "${prefix}"...`);

    const isbns = new Map();
    const dateCounts = new Map();
    let totalObjects = 0;

    if (eff.isConfigured && s3) {
      try {
        let continuationToken = null;
        do {
          const listRes = await s3.send(new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken
          }));

          if (listRes.Contents) {
            for (const obj of listRes.Contents) {
              totalObjects++;
              const parts = obj.Key.split('/');
              let date = 'All';
              let isbn = '';
              let filename = '';

              if (parts.length >= 5 && parts[0].toLowerCase().startsWith('phase')) {
                date = parts[2];
                isbn = parts[3];
                filename = parts.slice(4).join('/');
              } else if (parts.length >= 6 && parts[0] === 'innoscanmussgp1' && parts[1] === 'JournalVerificationImages' && /^\d{4}-\d{2}-\d{2}$/.test(parts[3])) {
                // Mustang Lot structure: innoscanmussgp1/JournalVerificationImages/<Lot>/<YYYY-MM-DD>/<ISBN>/<filename>
                date = parts[3];
                isbn = parts[4];
                filename = parts.slice(5).join('/');
              } else if (parts.length >= 5 && parts[0] === 'innoscanmussgp1' && parts[1] === 'JournalVerificationImages' && /^\d{4}-\d{2}-\d{2}$/.test(parts[2])) {
                date = parts[2];
                isbn = parts[3];
                filename = parts.slice(4).join('/');
              } else if (parts.length >= 4 && parts[0] === 'innoscanmussgp1' && parts[1] === 'JournalVerificationImages') {
                isbn = parts[2];
                filename = parts.slice(3).join('/');
                date = obj.LastModified ? (typeof obj.LastModified.toISOString === 'function' ? obj.LastModified.toISOString().slice(0, 10) : String(obj.LastModified).slice(0, 10)) : 'All';
              } else if (parts.length >= 3 && parts[0] === 'innoscanmussgp1') {
                isbn = parts[1];
                filename = parts.slice(2).join('/');
                date = obj.LastModified ? (typeof obj.LastModified.toISOString === 'function' ? obj.LastModified.toISOString().slice(0, 10) : String(obj.LastModified).slice(0, 10)) : 'All';
              } else if (parts.length >= 3) {
                filename = parts[parts.length - 1];
                isbn = parts[parts.length - 2];
                date = parts[parts.length - 3] || 'All';
              } else if (parts.length === 2 && parts[1]) {
                isbn = parts[1].replace(/\.[^/.]+$/, '');
                filename = parts[1];
                date = 'All';
              }

              if (!isbn || !filename || filename.startsWith('.') || filename.includes('.bak')) {
                continue;
              }

              dateCounts.set(date, (dateCounts.get(date) || 0) + 1);

              if (!isbns.has(isbn)) {
                isbns.set(isbn, {
                  isbn,
                  date,
                  s3Path: `${bucket}/${parts.slice(0, parts.length - 1).join('/')}`,
                  files: []
                });
              }
              isbns.get(isbn).files.push({
                filename,
                size: obj.Size || 0,
                key: obj.Key,
                etag: (obj.ETag || '').replace(/"/g, ''),
                lastModified: obj.LastModified ? (typeof obj.LastModified.toISOString === 'function' ? obj.LastModified.toISOString() : String(obj.LastModified)) : ''
              });
            }
          }
          continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : null;
        } while (continuationToken);
      } catch (err) {
        console.warn('[S3 Explorer Engine] S3 list warning:', err.message);
      }
    }

    // Merge local folders if needed for Jaguar Lot-159J
    if (!isMustang && prefix.includes('Lot-159J')) {
      try {
        const folderMap = await getAllCandidateJournalFolders();
        for (const [cleanIsbn, folderPath] of folderMap.entries()) {
          if (!isbns.has(cleanIsbn)) {
            let localFiles = [];
            try {
              localFiles = fs.readdirSync(folderPath).filter(f => !f.startsWith('.'));
            } catch (e) {}
            if (localFiles.length >= 7) {
              const dateStr = new Date().toISOString().slice(0, 10);
              isbns.set(cleanIsbn, {
                isbn: cleanIsbn,
                date: dateStr,
                s3Path: `${bucket}/Phase-09/Lot-159J/${dateStr}/${cleanIsbn}`,
                files: localFiles.map(f => ({ filename: f, size: 50000, key: `Phase-09/Lot-159J/${dateStr}/${cleanIsbn}/${f}` }))
              });
            }
          }
        }
      } catch (localErr) {
        console.warn('[S3 Explorer Engine] Local folder merge warning:', localErr.message);
      }
    }

    // Compute stats
    let completeJournals = 0;
    let incompleteJournals = 0;
    let multiPartJournals = 0;

    for (const [isbn, data] of isbns.entries()) {
      const partsCount = detectPartsCount(data.files);
      data.partsCount = partsCount;
      data.canonicalFiles = getCanonicalJournalFiles(data.files, partsCount);

      const shots = verifyJournalShots(data.files, partsCount);
      data.shots = shots;

      if (partsCount > 1) {
        multiPartJournals++;
      }
      if (shots.allComplete) {
        completeJournals++;
      } else {
        incompleteJournals++;
      }
    }

    const sortedDates = Array.from(dateCounts.keys()).sort().reverse().map(d => ({
      date: d,
      journalCount: Array.from(isbns.values()).filter(i => i.date === d).length,
      objectCount: dateCounts.get(d) || 0
    }));

    const result = {
      timestamp: Date.now(),
      bucket,
      prefix,
      dates: sortedDates,
      isbns,
      stats: {
        totalJournals: isbns.size,
        completeJournals,
        incompleteJournals,
        multiPartJournals,
        totalObjects,
        lastUpdated: new Date().toISOString()
      }
    };

    s3ExplorerCaches.set(safeKey, result);

    // Save to disk cache asynchronously
    try {
      const serialized = {
        timestamp: result.timestamp,
        bucket,
        prefix,
        dates: sortedDates,
        isbns: Array.from(isbns.entries()),
        stats: result.stats
      };
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify(serialized), 'utf8');
      console.log(`[S3 Explorer Engine] Persisted disk cache for ${safeKey} (${isbns.size} journals).`);
    } catch (saveErr) {
      console.warn(`[S3 Explorer Engine] Disk cache write failed:`, saveErr.message);
    }

    return result;
  })();

  activeExplorerFetches.set(safeKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    activeExplorerFetches.delete(safeKey);
  }
}

// -------------------------------------------------------------
// Helper: Build structured S3 Photo Paths map from canonical S3 files
// -------------------------------------------------------------
function buildS3PhotoPathsFromFiles(bucket, files = []) {
  const result = {
    frontCover: [],
    backCover: [],
    titlePage: [],
    spine: [],
    editionNotice: [],
    boxA: [],
    boxB: [],
    all: []
  };
  if (!Array.isArray(files)) return result;
  for (const f of files) {
    const key = typeof f === 'string' ? f : (f.key || '');
    const fn = typeof f === 'string' ? f : (f.filename || f.key || '');
    if (!key) continue;
    const s3Uri = key.startsWith('s3://') ? key : `s3://${bucket}/${key}`;
    result.all.push(s3Uri);
    const shotType = getShotType(fn);
    if (shotType === 'front') result.frontCover.push(s3Uri);
    else if (shotType === 'back') result.backCover.push(s3Uri);
    else if (shotType === 'title') result.titlePage.push(s3Uri);
    else if (shotType === 'spine') result.spine.push(s3Uri);
    else if (shotType === 'edition') result.editionNotice.push(s3Uri);
    else if (shotType === 'boxA') result.boxA.push(s3Uri);
    else if (shotType === 'boxB') result.boxB.push(s3Uri);
  }
  return result;
}

// -------------------------------------------------------------
// S3 QC, Physical Book Inspection & Arun Pre-Processing Inventory Report Generator
// -------------------------------------------------------------
async function generateJaguarQcExport({ targetLot = 'Lot-159J', scope = 'captured', targetBox = '', targetDate = '', client = 'Jaguar', search = '', filter = 'all' }) {
  const isMustang = client.toLowerCase() === 'mustang' || targetLot.toLowerCase().includes('journalverificationimages') || targetLot.toLowerCase().includes('mustang');
  const bucket = isMustang ? 'innoscanmussgp1-s3' : 'innoscanjagjx1-s3';
  const cleanTargetLot = targetLot || (isMustang ? 'JournalVerificationImages' : 'Lot-159J');
  const basePrefix = isMustang
    ? (cleanTargetLot && cleanTargetLot !== 'JournalVerificationImages'
        ? `innoscanmussgp1/JournalVerificationImages/${cleanTargetLot}/`
        : 'innoscanmussgp1/JournalVerificationImages/')
    : `Phase-09/${cleanTargetLot}/`;

  let s3Map = new Map();
  try {
    const explorerData = await loadS3ExplorerData({ targetBucket: bucket, basePrefix, forceRefresh: false, client: isMustang ? 'Mustang' : 'Jaguar' });
    s3Map = explorerData.isbns || new Map();
  } catch (s3Err) {
    console.warn(`[QC Export] S3 load fallback for ${cleanTargetLot}:`, s3Err.message);
  }

  console.log(`[QC Export + Book Inspection] Building Arun Pre-Processing Inventory Report for ${cleanTargetLot} (${client}, scope: ${scope}, date: ${targetDate || 'ALL'})...`);

  // Load saved database inspections for this lot (and global fallback by ISBN)
  const allDbInspections = listInspections();
  const lotDbInspections = listInspections({ lotNumber: cleanTargetLot });
  const inspectionByIsbn = new Map();
  for (const rec of allDbInspections) {
    if (!inspectionByIsbn.has(rec.isbn)) inspectionByIsbn.set(rec.isbn, rec);
    if (rec.baseIsbn && !inspectionByIsbn.has(rec.baseIsbn)) inspectionByIsbn.set(rec.baseIsbn, rec);
  }
  // Prefer lot-specific inspection records over global matches
  for (const rec of lotDbInspections) {
    inspectionByIsbn.set(rec.isbn, rec);
    if (rec.baseIsbn) inspectionByIsbn.set(rec.baseIsbn, rec);
  }

  // Load manifest
  let manifestItems = [];
  try {
    const allItems = manifestData.items || [];
    if (isMustang) {
      const normMustangLot = (s) => String(s || '').trim().replace(/\s+/g, ' ').replace(/^lot\s+(\d+)/i, 'Lot-$1').replace(/^lot-/i, 'Lot-').replace(/[\/\\]+/g, '-').toLowerCase();
      const targetNorm = normMustangLot(cleanTargetLot);
      manifestItems = allItems.filter(it => {
        const isMus = (it.client || '').toLowerCase() === 'mustang' || (it.reason || '').toLowerCase().includes('mustang') || (it.notes || '').toLowerCase().includes('mustang');
        if (!isMus) return false;
        if (cleanTargetLot && cleanTargetLot !== 'JournalVerificationImages') {
          if (targetNorm === 'unassigned-lot') return !it.lotNumber;
          return normMustangLot(it.lotNumber) === targetNorm;
        }
        return true;
      });
    } else {
      manifestItems = allItems.filter(it => isMatchingLotNumber(it.lotNumber || '', cleanTargetLot));
    }
  } catch (mErr) {
    console.warn(`[QC Export] Manifest read warning:`, mErr.message);
  }

  if (targetBox) {
    manifestItems = manifestItems.filter(it => isMatchingBoxNumber(it.boxNumber || '', targetBox));
  }

  manifestItems.sort((a, b) => (parseInt(a.sNo, 10) || 0) - (parseInt(b.sNo, 10) || 0));

  const HEADERS = [
    'Project',
    'Lot No.',
    'Box No.',
    'ISBN',
    'Counts',
    'Order',
    'Print ISSN',
    'Journal name',
    'Publisher',
    'Publication Year',
    'Volume',
    'Issues',
    'Parts',
    'Inventory Status  PH (Dropdown)',
    'S3 Path Image',
    'Front Cover Image (Client)',
    'Back Cover Image (Internal)',
    'Title Page Image (Client)',
    'Spine Image (Client)',
    'Edition Notice Image (Client)',
    'Box A Image (Internal)',
    'Box B Image (Internal)',
    'QA STATUS'
  ];

  const projectLabel = isMustang ? 'Mustang Journal' : 'Jaguar Journal';

  function buildRow(item, _sNoVal, s3Entry) {
    const cleanIsbn = String(item.isbn || '').trim();
    const data = s3Entry || s3Map.get(cleanIsbn);
    const dbRec = item._dbInspection || inspectionByIsbn.get(cleanIsbn) || inspectionByIsbn.get(getBaseIsbn(cleanIsbn)) || null;
    const partsCount = data?.partsCount || (data ? detectPartsCount(data.files) : (parseInt(dbRec?.part || item.parts, 10) || 1));
    const files = data ? (data.canonicalFiles || getCanonicalJournalFiles(data.files, partsCount)) : [];
    const shots = verifyJournalShots(data?.files || files, partsCount);
    const isCaptured = Boolean(data && files.length > 0);
    const s3Paths = isCaptured
      ? buildS3PhotoPathsFromFiles(bucket, files)
      : (dbRec?.s3PhotoPaths && typeof dbRec.s3PhotoPaths === 'object' ? dbRec.s3PhotoPaths : buildS3PhotoPathsFromFiles(bucket, []));

    const partsVal = dbRec?.part || partsCount;
    const boxRaw = dbRec?.boxNumber || item.boxNumber || '';
    const boxNo = boxRaw ? (isNaN(boxRaw) ? boxRaw : Number(boxRaw)) : '';
    const isbnVal = isNaN(cleanIsbn) ? cleanIsbn : Number(cleanIsbn);
    const yearRaw = dbRec?.pubYear || item.publicationYear || '';
    const pubYear = yearRaw ? (isNaN(yearRaw) ? yearRaw : Number(yearRaw)) : '';
    const volRaw = dbRec?.volume || item.volume || '';
    const volVal = volRaw ? (isNaN(volRaw) ? volRaw : Number(volRaw)) : '';
    const issRaw = dbRec?.issue || item.issues || '';
    const issueVal = issRaw ? (isNaN(issRaw) ? issRaw : Number(issRaw)) : '';
    const orderVal = item.order || (isMustang ? 'Mustang Order' : 'Jag Journals Order 2');

    // Inventory Status PH (Dropdown): automatically set to "Done Inventory and Image Capture"
    const inventoryStatus = 'Done Inventory and Image Capture';
    const folderS3Path = (isCaptured ? (data?.s3Path || '') : '') || dbRec?.imageVerificationPath || '';

    return [
      projectLabel,
      dbRec?.lotNumber || item.lotNumber || cleanTargetLot,
      boxNo,
      isbnVal,
      1,
      orderVal,
      dbRec?.printIssn || item.printIssn || '',
      dbRec?.journalName || item.title || item.journalName || (isMustang ? 'Mustang Journal Proofs' : ''),
      dbRec?.publisher || item.publisher || '',
      pubYear,
      volVal,
      issueVal,
      partsVal,
      inventoryStatus,
      folderS3Path,
      '', // Front Cover Image (Client)
      '', // Back Cover Image (Internal)
      '', // Title Page Image (Client)
      '', // Spine Image (Client)
      '', // Edition Notice Image (Client)
      '', // Box A Image (Internal)
      '', // Box B Image (Internal)
      ''  // QA STATUS
    ];
  }

  let itemsToExport = [];
  const seenExportIsbns = new Set();

  if (scope === 'all' || scope === 'full') {
    for (const m of manifestItems) {
      const cleanIsbn = String(m.isbn || '').trim();
      if (targetDate && targetDate !== 'all') {
        const s3 = s3Map.get(cleanIsbn);
        if (!s3 || s3.date !== targetDate) continue;
      }
      seenExportIsbns.add(cleanIsbn);
      itemsToExport.push(m);
    }
    // Also append any S3-captured or DB-inspected items for this lot not listed in manifest (e.g. Others / non-Excess)
    for (const rec of lotDbInspections) {
      if (rec.finalDisposition?.toLowerCase().startsWith('excess')) continue;
      if (!seenExportIsbns.has(rec.isbn)) {
        seenExportIsbns.add(rec.isbn);
        itemsToExport.push({
          sNo: String(itemsToExport.length + 1),
          isbn: rec.isbn,
          lotNumber: rec.lotNumber || cleanTargetLot,
          boxNumber: rec.boxNumber || '',
          title: rec.journalName || 'Inspected Journal',
          publisher: rec.publisher || '',
          printIssn: rec.printIssn || '',
          publicationYear: rec.pubYear || '',
          volume: rec.volume || '',
          issues: rec.issue || '',
          _dbInspection: rec
        });
      }
    }
  } else {
    // Captured + Inspected items
    const manifestByIsbn = new Map(manifestItems.map(it => [String(it.isbn).trim(), it]));
    for (const [isbn, s3Data] of s3Map.entries()) {
      if (targetDate && targetDate !== 'all' && s3Data.date !== targetDate) continue;
      seenExportIsbns.add(isbn);
      const mItem = manifestByIsbn.get(isbn);
      if (mItem) {
        itemsToExport.push({ ...mItem, _s3Data: s3Data });
      } else {
        itemsToExport.push({
          sNo: String(itemsToExport.length + 1),
          isbn,
          lotNumber: cleanTargetLot,
          boxNumber: '',
          title: 'Verified Captured Journal',
          publisher: '',
          printIssn: '',
          publicationYear: '',
          volume: '',
          issues: '',
          _s3Data: s3Data
        });
      }
    }
    // Also include DB-inspected books in this lot even if not yet on S3
    for (const rec of lotDbInspections) {
      if (rec.finalDisposition?.toLowerCase().startsWith('excess')) continue;
      if (!seenExportIsbns.has(rec.isbn)) {
        seenExportIsbns.add(rec.isbn);
        const mItem = manifestByIsbn.get(rec.isbn);
        itemsToExport.push({
          ...(mItem || {}),
          sNo: mItem?.sNo || String(itemsToExport.length + 1),
          isbn: rec.isbn,
          lotNumber: rec.lotNumber || cleanTargetLot,
          boxNumber: rec.boxNumber || mItem?.boxNumber || '',
          title: rec.journalName || mItem?.title || 'Inspected Journal',
          publisher: rec.publisher || mItem?.publisher || '',
          printIssn: rec.printIssn || mItem?.printIssn || '',
          publicationYear: rec.pubYear || mItem?.publicationYear || '',
          volume: rec.volume || mItem?.volume || '',
          issues: rec.issue || mItem?.issues || '',
          _dbInspection: rec
        });
      }
    }
  }

  // Apply S3 Explorer search (including multi-ISBN search) & status filter so export matches the shown list
  const cleanSearch = String(search || '').toLowerCase().trim();
  const cleanFilter = String(filter || 'all').toLowerCase().trim();
  if (cleanSearch || (cleanFilter && cleanFilter !== 'all')) {
    const searchTokens = cleanSearch.split(/[\s,;]+/).filter(Boolean);
    const multiIsbnSearch = searchTokens.length > 1 && searchTokens.every(token => /^[0-9x-]{8,}$/.test(token));
    const normalizedSearchTokens = searchTokens.map(token => token.replace(/-/g, ''));

    itemsToExport = itemsToExport.filter((it) => {
      const isbnStr = String(it.isbn || '').trim();
      const s3Data = it._s3Data || s3Map.get(isbnStr);
      const partsCount = s3Data?.partsCount || (s3Data ? detectPartsCount(s3Data.files) : (parseInt(it.parts, 10) || 1));
      const shots = s3Data?.shots || verifyJournalShots(s3Data?.files || [], partsCount);
      const isComplete = Boolean(shots.allComplete);
      const isMultiPart = Boolean(partsCount > 1);

      if (cleanFilter === 'complete' && !isComplete) return false;
      if (cleanFilter === 'incomplete' && isComplete) return false;
      if (cleanFilter === 'multipart' && !isMultiPart) return false;

      if (cleanSearch) {
        const normalizedIsbn = isbnStr.toLowerCase().replace(/-/g, '');
        const matchIsbn = multiIsbnSearch
          ? normalizedSearchTokens.includes(normalizedIsbn)
          : normalizedIsbn.includes(cleanSearch.replace(/-/g, ''));
        const title = String(it.title || it.journalName || '').toLowerCase();
        const boxNo = String(it.boxNumber || '').toLowerCase();
        const publisher = String(it.publisher || '').toLowerCase();
        if (!matchIsbn && !title.includes(cleanSearch) && !boxNo.includes(cleanSearch) && !publisher.includes(cleanSearch)) {
          return false;
        }
      }
      return true;
    });
  }

  // Sort by numeric sNo
  itemsToExport.sort((a, b) => (parseInt(a.sNo, 10) || 0) - (parseInt(b.sNo, 10) || 0));

  const rows = [HEADERS];
  const dispositionCounts = {};
  for (const d of FINAL_DISPOSITIONS) dispositionCounts[d] = 0;
  dispositionCounts['Pending Physical Inspection (Images Complete)'] = 0;
  dispositionCounts['Incomplete (Missing Shots)'] = 0;
  dispositionCounts['Physical book not received'] = 0;

  let okCount = 0;
  let inspectedCount = 0;
  let heldRejectedCount = 0;
  let missingCount = 0;

  itemsToExport.forEach((it, idx) => {
    const sNoVal = (scope === 'all' || scope === 'full') ? (parseInt(it.sNo, 10) || idx + 1) : (idx + 1);
    const row = buildRow(it, sNoVal, it._s3Data);
    const cleanIsbn = String(it.isbn || '').trim();
    const dbRec = it._dbInspection || inspectionByIsbn.get(cleanIsbn) || inspectionByIsbn.get(getBaseIsbn(cleanIsbn)) || null;
    const statusVal = row[13];

    if (dispositionCounts[statusVal] === undefined) dispositionCounts[statusVal] = 0;
    dispositionCounts[statusVal]++;

    if (dbRec) inspectedCount++;
    if (dbRec?.finalDisposition?.toLowerCase() === 'ok for scanning' || statusVal === 'Done Inventory and Image Capture') {
      okCount++;
    } else if (dbRec) {
      heldRejectedCount++;
    } else {
      missingCount++;
    }
    rows.push(row);
  });

  const totalCount = itemsToExport.length;

  const wb = XLSX.utils.book_new();

  // 1. Manifest (Export QC Verification Template)
  const wsPacking = XLSX.utils.aoa_to_sheet(rows);
  wsPacking['!cols'] = [
    { wch: 18 },  // Project
    { wch: 12 },  // Lot No.
    { wch: 12 },  // Box No.
    { wch: 16 },  // ISBN
    { wch: 8 },   // Counts
    { wch: 24 },  // Order
    { wch: 14 },  // Print ISSN
    { wch: 45 },  // Journal name
    { wch: 35 },  // Publisher
    { wch: 18 },  // Publication Year
    { wch: 10 },  // Volume
    { wch: 14 },  // Issues
    { wch: 8 },   // Parts
    { wch: 36 },  // Inventory Status  PH (Dropdown)
    { wch: 70 },  // S3 Path Image
    { wch: 26 },  // Front Cover Image (Client)
    { wch: 26 },  // Back Cover Image (Internal)
    { wch: 24 },  // Title Page Image (Client)
    { wch: 20 },  // Spine Image (Client)
    { wch: 28 },  // Edition Notice Image (Client)
    { wch: 22 },  // Box A Image (Internal)
    { wch: 22 },  // Box B Image (Internal)
    { wch: 16 }   // QA STATUS
  ];
  XLSX.utils.book_append_sheet(wb, wsPacking, 'Manifest');

  // 2. Inspection_Checklist_DB (Full 12-item physical inspection checklist matrix)
  const checklistHeaders = [
    'Inspection ID',
    'Lot No.',
    'Box No.',
    'ISBN',
    'Print ISSN',
    'Journal Name',
    'Publisher',
    'Pub Year',
    'Volume',
    'Issue (Verified)',
    'Issue (Manifest)',
    'Part',
    '1. Title Matches Physical & ILMS',
    '2. Volume & Issue Verified',
    '3. Pub Year & ISBN/ISSN Checked',
    '4. Publisher & Pub Details Checked',
    '5. No Unauthorized Reproduction',
    '6. Authenticity Verified via Refs',
    '7. Inventory Records Checked',
    '8. Not Already Sourced (No Dup)',
    '9. Complete Pages',
    '10. Covers, Edition Notice & Parts Present',
    '11. No Missing/Torn/Illegible Pages',
    '12. No Water/Mold Contamination',
    'Checklist Score',
    'Final Disposition',
    'Release For Scanning',
    'PH Remarks',
    'Inspector',
    'Inspected At',
    'Image Verification Path (S3)',
    'All Inspection Photo S3 Paths'
  ];
  const checklistRows = [checklistHeaders];
  for (const rec of lotDbInspections) {
    const c = rec.checklist || {};
    const pf = (k) => (c[k] === 'pass' ? 'PASS' : c[k] === 'fail' ? 'FAIL' : 'N/A');
    const allPhotos = Array.isArray(rec.s3PhotoPaths?.all) ? rec.s3PhotoPaths.all.join(' | ') : '';
    checklistRows.push([
      rec.id,
      rec.lotNumber,
      rec.boxNumber,
      rec.isbn,
      rec.printIssn,
      rec.journalName,
      rec.publisher,
      rec.pubYear,
      rec.volume,
      rec.issue,
      rec.manifestIssue,
      rec.part,
      pf('id_title_matches'),
      pf('id_volume_issue'),
      pf('id_year_isbn_issn'),
      pf('auth_publisher_checked'),
      pf('auth_no_unauthorized'),
      pf('auth_verified_refs'),
      pf('dup_records_checked'),
      pf('dup_not_already_sourced'),
      pf('cond_complete_pages'),
      pf('cond_covers_edition_parts'),
      pf('cond_no_page_defects'),
      pf('cond_no_contamination'),
      `${rec.checklistPassCount}/${CHECKLIST_KEYS.length}`,
      rec.finalDisposition,
      rec.releaseForScanning ? 'YES - OK FOR SCANNING' : 'NO - HOLD',
      rec.phRemarks,
      rec.inspectorName,
      rec.updatedAt,
      rec.imageVerificationPath,
      allPhotos
    ]);
  }
  const wsChecklist = XLSX.utils.aoa_to_sheet(checklistRows);
  wsChecklist['!cols'] = checklistHeaders.map((h) => ({ wch: Math.max(16, Math.min(55, h.length + 6)) }));
  XLSX.utils.book_append_sheet(wb, wsChecklist, 'Inspection_Checklist_DB');

  // 3. Excess (Automatically populated from DB inspections marked Excess)
  const excessRecords = lotDbInspections.filter(r => (r.finalDisposition || '').toLowerCase().startsWith('excess'));
  dispositionCounts['Excess – Physical copy received but not listed in the packing list and ILMS.'] = excessRecords.length;
  const excessRows = [
    ['ISBN', 'Print ISSN', 'Journal name', 'Publisher', 'Publication Year', 'Volume', 'Issues', 'Parts', 'Inventory Status PH (Dropdown)', 'Inventory Remarks PH', 'S3 Path Image', 'Inspector', 'Inspected At']
  ];
  for (const ex of excessRecords) {
    excessRows.push([
      ex.isbn,
      ex.printIssn,
      ex.journalName,
      ex.publisher,
      ex.pubYear,
      ex.volume,
      ex.issue,
      ex.part,
      ex.finalDisposition,
      ex.phRemarks,
      ex.imageVerificationPath,
      ex.inspectorName,
      ex.updatedAt
    ]);
  }
  const wsExcess = XLSX.utils.aoa_to_sheet(excessRows);
  wsExcess['!cols'] = [
    { wch: 16 }, { wch: 14 }, { wch: 45 }, { wch: 35 }, { wch: 18 }, { wch: 10 }, { wch: 12 }, { wch: 8 }, { wch: 45 }, { wch: 40 }, { wch: 65 }, { wch: 20 }, { wch: 24 }
  ];
  XLSX.utils.book_append_sheet(wb, wsExcess, 'Excess');

  // 4. Summary (Live Pre-Processing Gate Status for Arun)
  const pendingCount = Math.max(0, totalCount - inspectedCount);
  const gateReady = totalCount > 0 && pendingCount === 0 && heldRejectedCount === 0;
  const summaryRows = [
    ['Inventory Status / Physical Inspection Disposition', 'No. of books per inventory'],
    ['OK for Scanning', dispositionCounts['OK for Scanning'] || 0],
    ['Counterfeit / Authenticity or Provenance Unverified', dispositionCounts['Counterfeit / Authenticity or Provenance Unverified'] || 0],
    ['Duplicate', dispositionCounts['Duplicate'] || 0],
    ['Damaged / Incomplete / Unscannable', dispositionCounts['Damaged / Incomplete / Unscannable'] || 0],
    ['Incorrect / Not an Approved Title', dispositionCounts['Incorrect / Not an Approved Title'] || 0],
    ['On Hold — For Review', dispositionCounts['On Hold — For Review'] || 0],
    ['Incomplete Part Set – No part number listed in the packing list but with part number in the physical copy', dispositionCounts['Incomplete Part Set – No part number listed in the packing list but with part number in the physical copy'] || 0],
    ['Excess – Physical copy received but not listed in the packing list and ILMS.', excessRecords.length],
    ['Others – Physical copy received but not found in ILMS.', dispositionCounts['Others – Physical copy received but not found in ILMS.'] || 0],
    ['Pending Physical Inspection (Images Complete)', dispositionCounts['Pending Physical Inspection (Images Complete)'] || 0],
    ['Incomplete (Missing Shots)', dispositionCounts['Incomplete (Missing Shots)'] || 0],
    ['Physical book not received', dispositionCounts['Physical book not received'] || 0],
    ['Grand Total (Packing List + Excess)', totalCount + excessRecords.length],
    [],
    ['Pre-Processing Readiness Gate (Arun Report)', gateReady ? 'READY FOR SCANNING PROCESSING' : 'HOLD — PENDING INSPECTIONS / EXCEPTIONS TO RESOLVE'],
    ['Total Inspected in Database', inspectedCount + excessRecords.length],
    ['Released for Scanning (OK)', okCount],
    ['Held / Rejected / Exceptions', heldRejectedCount + excessRecords.length],
    ['Pending Inspection', pendingCount],
    ['Report Generated At (UTC)', new Date().toISOString()]
  ];
  const summaryAoa = [
    [`Arun Pre-Processing Inventory & Physical Inspection Summary — ${cleanTargetLot} (${client})`],
    [],
    ...summaryRows
  ];
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryAoa);
  wsSummary['!cols'] = [
    { wch: 95 }, { wch: 45 }
  ];
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary');

  // 5. Drop down
  const dropdownRows = [
    ...FINAL_DISPOSITIONS.map(d => [d]),
    ['Physical book not received']
  ];
  const wsDropdown = XLSX.utils.aoa_to_sheet(dropdownRows);
  wsDropdown['!cols'] = [
    { wch: 95 }
  ];
  XLSX.utils.book_append_sheet(wb, wsDropdown, 'Drop down');

  const dateSuffix = targetDate && targetDate !== 'all' ? `_${targetDate}` : '';
  const filenameBase = (scope === 'all' || scope === 'full')
    ? `${cleanTargetLot}_Arun_Inventory_Inspection_Report${dateSuffix}`
    : `${cleanTargetLot}_Captured_Journals_QC_Verification${dateSuffix}`;

  return {
    wb,
    rows,
    checklistRows,
    excessRows,
    summaryRows,
    dropdownRows,
    filenameBase,
    totalCount,
    inspectedCount: inspectedCount + excessRecords.length,
    okCount,
    heldRejectedCount: heldRejectedCount + excessRecords.length,
    pendingCount,
    missingCount
  };
}

/**
 * Automatically generates and saves Arun's Pre-Processing Inventory Report (.xlsx)
 * to disk and logs the generation record in the SQLite database.
 */
const activeAutoReportBuilds = new Map();

async function autoGenerateArunInventoryReport(lotNumber, client = 'Jaguar', triggerReason = 'auto_inspection_save') {
  const cleanLot = String(lotNumber || '').trim() || 'Lot-160J';
  const lockKey = `${client}::${cleanLot}`;
  if (activeAutoReportBuilds.has(lockKey)) {
    return await activeAutoReportBuilds.get(lockKey);
  }

  const buildPromise = (async () => {
    const safeLot = cleanLot.replace(/[^a-zA-Z0-9_-]/g, '_');
    const reportsDir = getDbInfo().reportsDir;
    fs.ensureDirSync(reportsDir);

    const qcResult = await generateJaguarQcExport({
      targetLot: cleanLot,
      scope: 'full',
      client
    });

    const filename = `${safeLot}_Arun_PreProcessing_Inventory_Report.xlsx`;
    const filePath = path.join(reportsDir, filename);
    const buffer = await writeXlsxWorkbookAsync(qcResult.wb);
    const tmpFilePath = `${filePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await fs.writeFile(tmpFilePath, buffer);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.move(tmpFilePath, filePath, { overwrite: true });
        break;
      } catch (moveErr) {
        if ((moveErr.code === 'EBUSY' || moveErr.code === 'EPERM') && attempt < 3) {
          await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
          continue;
        }
        await fs.remove(tmpFilePath).catch(() => {});
        throw moveErr;
      }
    }

    const record = recordGeneratedReport({
      lotNumber: cleanLot,
      client,
      filename,
      filePath,
      totalBooks: qcResult.totalCount,
      inspectedCount: qcResult.inspectedCount,
      okForScanningCount: qcResult.okCount,
      heldRejectedCount: qcResult.heldRejectedCount,
      pendingCount: qcResult.pendingCount,
      triggerReason
    });

    console.log(`[Auto Report] Generated Arun Inventory Report: ${filename} (${qcResult.inspectedCount}/${qcResult.totalCount} inspected, ${qcResult.okCount} OK)`);
    return record;
  })().finally(() => {
    activeAutoReportBuilds.delete(lockKey);
  });

  activeAutoReportBuilds.set(lockKey, buildPromise);
  return await buildPromise;
}

// -------------------------------------------------------------
// S3 Cloud Explorer API Endpoints
// -------------------------------------------------------------

// 1. Bucket and Folder Tree
app.get('/api/s3/explorer/tree', async (req, res) => {
  try {
    const bucket = req.query.bucket || 'innoscanjagjx1-s3';
    const isMustang = bucket.includes('mussgp') || bucket.includes('mustang');
    const client = isMustang ? 'Mustang' : 'Jaguar';
    const eff = getEffectiveS3Config({}, client);
    const s3 = getS3Client(eff);

    // Dynamically query actual lot folders from S3 (Phase-09/ for Jaguar, JournalVerificationImages/ for Mustang)
    let availableLots = [];
    if (isMustang) {
      if (eff.isConfigured && s3) {
        try {
          const lotRes = await s3.send(new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: 'innoscanmussgp1/JournalVerificationImages/',
            Delimiter: '/'
          }));
          if (lotRes.CommonPrefixes && lotRes.CommonPrefixes.length > 0) {
            availableLots = lotRes.CommonPrefixes
              .map(cp => cp.Prefix.replace(/^innoscanmussgp1\/JournalVerificationImages\//, '').replace(/\/$/, '').trim())
              .filter(name => name && !/^\d{4}-\d{2}-\d{2}$/.test(name));
          }
        } catch (err) {
          console.warn('[S3 Explorer Tree] Error discovering Mustang lots from S3:', err.message);
        }
      }
      if (availableLots.length === 0) {
        availableLots = ['JournalVerificationImages'];
      } else {
        availableLots.sort((a, b) => {
          if (a === 'Unassigned-Lot') return 1;
          if (b === 'Unassigned-Lot') return -1;
          return b.localeCompare(a, undefined, { numeric: true });
        });
      }
    } else {
      if (eff.isConfigured && s3) {
        try {
          const lotRes = await s3.send(new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: 'Phase-09/',
            Delimiter: '/'
          }));
          if (lotRes.CommonPrefixes && lotRes.CommonPrefixes.length > 0) {
            availableLots = lotRes.CommonPrefixes.map(cp => {
              return cp.Prefix.replace(/^Phase-09\//, '').replace(/\/$/, '').trim();
            }).filter(Boolean);
          }
        } catch (err) {
          console.warn('[S3 Explorer Tree] Error discovering lots from S3:', err.message);
        }
      }
      if (availableLots.length === 0) {
        availableLots = ['Lot-159J', 'Lot-156J'];
      }
      availableLots.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    }

    const defaultLot = availableLots[0] || (isMustang ? 'JournalVerificationImages' : 'Lot-159J');
    const requestedLot = req.query.lotNumber !== undefined && req.query.lotNumber !== '' ? String(req.query.lotNumber).trim() : '';
    const normLotKey = (val) => String(val || '').trim().toLowerCase().replace(/^lot[\s_-]*/i, '').replace(/[^a-z0-9]/g, '');
    let matchedLot = '';
    if (requestedLot && (!isMustang || requestedLot !== 'JournalVerificationImages' || availableLots.includes('JournalVerificationImages'))) {
      const exactMatch = availableLots.find(l => l.toLowerCase() === requestedLot.toLowerCase());
      if (exactMatch) {
        matchedLot = exactMatch;
      } else {
        const reqKey = normLotKey(requestedLot);
        if (reqKey && reqKey !== 'unassigned' && reqKey !== 'unassignedlot') {
          matchedLot = availableLots.find(l => normLotKey(l) === reqKey) || '';
        }
      }
    }
    const lotNumber = matchedLot || defaultLot;
    const prefix = isMustang
      ? (lotNumber && lotNumber !== 'JournalVerificationImages'
          ? `innoscanmussgp1/JournalVerificationImages/${lotNumber}/`
          : 'innoscanmussgp1/JournalVerificationImages/')
      : (lotNumber ? `Phase-09/${lotNumber}/` : 'Phase-09/Lot-159J/');

    const data = await loadS3ExplorerData({ targetBucket: bucket, basePrefix: prefix, forceRefresh: false, client });

    res.json({
      activeBucket: data.bucket,
      activePrefix: data.prefix,
      phase: isMustang ? 'innoscanmussgp1/JournalVerificationImages' : 'Phase-09',
      lot: lotNumber,
      availableLots,
      buckets: KNOWN_S3_BUCKETS,
      dates: data.dates,
      stats: data.stats
    });
  } catch (err) {
    console.error('[S3 Explorer Tree Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Folder Items & 7-Shot Automated Verification
app.get('/api/s3/explorer/items', async (req, res) => {
  try {
    const bucket = req.query.bucket || 'innoscanjagjx1-s3';
    const isMustang = bucket.includes('mussgp') || bucket.includes('mustang');
    const defaultLot = isMustang ? 'JournalVerificationImages' : 'Lot-159J';
    const lotNumber = req.query.lotNumber !== undefined && req.query.lotNumber !== '' ? req.query.lotNumber : defaultLot;
    const targetDate = req.query.date || 'all';
    const search = (req.query.search || '').toLowerCase().trim();
    const searchTokens = search.split(/[\s,;]+/).filter(Boolean);
    const multiIsbnSearch = searchTokens.length > 1 && searchTokens.every(token => /^[0-9x-]{8,}$/.test(token));
    const normalizedSearchTokens = searchTokens.map(token => token.replace(/-/g, ''));
    const filter = req.query.filter || 'all'; // 'all', 'complete', 'incomplete', 'multipart'
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 50;

    const client = isMustang ? 'Mustang' : 'Jaguar';
    const prefix = isMustang
      ? (lotNumber && lotNumber !== 'JournalVerificationImages'
          ? `innoscanmussgp1/JournalVerificationImages/${lotNumber}/`
          : 'innoscanmussgp1/JournalVerificationImages/')
      : (lotNumber ? `Phase-09/${lotNumber}/` : 'Phase-09/Lot-159J/');
    const data = await loadS3ExplorerData({ targetBucket: bucket, basePrefix: prefix, forceRefresh: false, client });

    // Build manifest lookup map
    const manifestMap = new Map();
    if (isMustang) {
      for (const item of (manifestData.items || [])) {
        if ((item.client || '').toLowerCase() === 'mustang' || (item.reason || '').toLowerCase().includes('mustang') || (item.notes || '').toLowerCase().includes('mustang')) {
          manifestMap.set(String(item.isbn).trim(), item);
        }
      }
    } else {
      const manifestItems = (manifestData.items || []).filter(it => isMatchingLotNumber(it.lotNumber || '', lotNumber));
      for (const item of manifestItems) {
        manifestMap.set(String(item.isbn).trim(), item);
      }
    }

    const items = [];
    let counter = 1;

    // Load DB inspections to overlay physical inspection disposition in S3 Explorer
    const dbInspMap = new Map();
    for (const rec of listInspections({ lotNumber })) {
      dbInspMap.set(rec.isbn, rec);
      if (rec.baseIsbn) dbInspMap.set(rec.baseIsbn, rec);
    }

    for (const [isbn, s3Data] of data.isbns.entries()) {
      if (targetDate && targetDate !== 'all' && s3Data.date !== targetDate) continue;

      const m = manifestMap.get(isbn) || {};
      const partsCount = s3Data.partsCount || detectPartsCount(s3Data.files);
      const shots = s3Data.shots || verifyJournalShots(s3Data.files, partsCount);
      const isComplete = Boolean(shots.allComplete);
      const isMultiPart = Boolean(partsCount > 1);
      const dbInsp = dbInspMap.get(isbn) || dbInspMap.get(getBaseIsbn(isbn)) || null;

      if (filter === 'complete' && !isComplete) continue;
      if (filter === 'incomplete' && isComplete) continue;
      if (filter === 'multipart' && !isMultiPart) continue;

      const title = m.title || m.journalName || (isMustang ? 'Mustang Journal Proofs' : 'Unknown Title');
      const boxNo = m.boxNumber || '';
      const publisher = m.publisher || '';

      if (search) {
        const normalizedIsbn = isbn.toLowerCase().replace(/-/g, '');
        const matchIsbn = multiIsbnSearch
          ? normalizedSearchTokens.includes(normalizedIsbn)
          : normalizedIsbn.includes(search.replace(/-/g, ''));
        const matchTitle = title.toLowerCase().includes(search);
        const matchBox = boxNo.toLowerCase().includes(search);
        const matchPub = publisher.toLowerCase().includes(search);
        if (!matchIsbn && !matchTitle && !matchBox && !matchPub) continue;
      }

      const canonicalFiles = s3Data.canonicalFiles || getCanonicalJournalFiles(s3Data.files, partsCount);

      items.push({
        sNo: m.sNo ? parseInt(m.sNo, 10) : counter++,
        isbn,
        lotNo: isMustang ? (m.lotNumber || 'Mustang') : lotNumber,
        boxNo: boxNo || 'N/A',
        order: m.order || (isMustang ? 'Mustang Order' : 'Jag Journals Order 2'),
        printIssn: m.printIssn || '',
        journalName: title,
        publisher,
        publicationYear: m.publicationYear || '',
        volume: m.volume || '',
        issues: m.issues || '',
        parts: partsCount,
        noidaRemarks: isMustang ? 'Mustang Verification' : 'Jaguar Phase-09',
        inventoryStatus: dbInsp?.finalDisposition || (isComplete ? 'Ok For Scanning' : 'Incomplete'),
        inspection: dbInsp,
        shots: {
          frontCover: Boolean(shots.frontCover),
          backCover: Boolean(shots.backCover),
          titlePage: Boolean(shots.titlePage),
          spine: Boolean(shots.spine),
          editionNotice: Boolean(shots.editionNotice),
          boxA: Boolean(shots.boxA),
          boxB: Boolean(shots.boxB)
        },
        allImagesComplete: isComplete,
        allPartsComplete: Boolean(shots.allPartsComplete),
        fileCount: canonicalFiles.length,
        s3Path: s3Data.s3Path,
        captureDate: s3Data.date,
        files: canonicalFiles
      });
    }

    // Sort by S.No
    items.sort((a, b) => a.sNo - b.sNo);

    const total = items.length;
    const startIndex = (page - 1) * limit;
    const paginatedItems = items.slice(startIndex, startIndex + limit);

    res.json({
      items: paginatedItems,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
      stats: data.stats
    });
  } catch (err) {
    console.error('[S3 Explorer Items Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// Download a ZIP containing the selected ISBN pictures from S3 Explorer.
app.post('/api/s3/explorer/download-multiple', async (req, res) => {
  try {
    const bucket = req.body?.bucket || 'innoscanjagjx1-s3';
    const lotNumber = req.body?.lotNumber || (bucket.includes('mussgp') ? 'JournalVerificationImages' : 'Lot-159J');
    const targetDate = req.body?.date || 'all';
    const requestedIsbns = Array.isArray(req.body?.isbns) ? req.body.isbns : [];
    const cleanIsbns = [...new Set(
      requestedIsbns
        .filter(isbn => typeof isbn === 'string')
        .map(isbn => sanitizeIsbn(isbn))
        .filter(Boolean)
    )];

    if (cleanIsbns.length === 0) {
      return res.status(400).json({ error: 'At least one ISBN is required' });
    }

    const isMustang = bucket.includes('mussgp') || bucket.includes('mustang');
    const client = isMustang ? 'Mustang' : 'Jaguar';
    const prefix = isMustang
      ? (lotNumber && lotNumber !== 'JournalVerificationImages'
          ? `innoscanmussgp1/JournalVerificationImages/${lotNumber}/`
          : 'innoscanmussgp1/JournalVerificationImages/')
      : (lotNumber ? `Phase-09/${lotNumber}/` : 'Phase-09/Lot-159J/');

    const data = await loadS3ExplorerData({ targetBucket: bucket, basePrefix: prefix, forceRefresh: false, client });
    const eff = getEffectiveS3Config({}, client);
    const s3 = getS3Client(eff);
    if (!s3 || !eff.isConfigured) {
      return res.status(503).json({ error: `S3 credentials not configured for client: ${client}` });
    }

    const downloads = [];
    for (const isbn of cleanIsbns) {
      const s3Data = data.isbns.get(isbn);
      if (!s3Data || (targetDate !== 'all' && s3Data.date !== targetDate)) continue;
      const partsCount = s3Data.partsCount || detectPartsCount(s3Data.files);
      const canonicalFiles = getCanonicalJournalFiles(s3Data.files, partsCount);
      for (const file of canonicalFiles) {
        if (!file?.key || !/\.(jpg|jpeg|png)$/i.test(file.filename || file.key)) continue;
        downloads.push({ isbn, key: file.key, filename: file.filename || file.key.split('/').pop() });
      }
    }

    if (downloads.length === 0) {
      return res.status(404).json({ error: 'No S3 pictures found for the selected ISBNs' });
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="S3_Selected_${cleanIsbns.length}_ISBNs.zip"`);

    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', (err) => {
      console.error('[S3 Multi-ISBN Zip Export Error]:', err);
      if (!res.headersSent) res.status(500).send({ error: err.message });
    });
    archive.pipe(res);

    for (const download of downloads) {
      const s3Obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: download.key }));
      if (!s3Obj?.Body) continue;
      const bytes = await s3Obj.Body.transformToByteArray();
      archive.append(Buffer.from(bytes), { name: `${download.isbn}/${download.filename}` });
    }

    await archive.finalize();
  } catch (err) {
    console.error('Failed to export selected S3 ISBN zip:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// 3. Force Refresh S3 Cache
app.post('/api/s3/explorer/refresh', async (req, res) => {
  try {
    const bucket = req.body?.bucket || 'innoscanjagjx1-s3';
    const isMustang = bucket.includes('mussgp') || bucket.includes('mustang');
    const client = isMustang ? 'Mustang' : 'Jaguar';
    const lotNumber = req.body?.lotNumber || (isMustang ? 'JournalVerificationImages' : 'Lot-159J');
    const prefix = isMustang
      ? (lotNumber && lotNumber !== 'JournalVerificationImages'
          ? `innoscanmussgp1/JournalVerificationImages/${lotNumber}/`
          : 'innoscanmussgp1/JournalVerificationImages/')
      : `Phase-09/${lotNumber}/`;

    const data = await loadS3ExplorerData({ targetBucket: bucket, basePrefix: prefix, forceRefresh: true, client });
    res.json({ success: true, stats: data.stats, totalDates: data.dates.length });
  } catch (err) {
    console.error('[S3 Explorer Refresh Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 3b. Live Single-Journal S3 Sync (100% real-time sync with S3 Browser retakes without full-lot rescan)
app.get('/api/s3/explorer/item-live', async (req, res) => {
  try {
    const bucket = req.query.bucket || 'innoscanjagjx1-s3';
    const isMustang = bucket.includes('mussgp') || bucket.includes('mustang');
    const client = isMustang ? 'Mustang' : 'Jaguar';
    const eff = getEffectiveS3Config({}, client);
    const s3 = getS3Client(eff);
    if (!s3 || !eff.isConfigured) {
      return res.status(503).json({ error: 'S3 credentials not configured for client: ' + client });
    }

    let folderPrefix = String(req.query.s3Path || '').trim();
    if (folderPrefix.startsWith(`${bucket}/`)) {
      folderPrefix = folderPrefix.slice(bucket.length + 1);
    }
    if (!folderPrefix) {
      const lotNumber = String(req.query.lotNumber || (isMustang ? 'JournalVerificationImages' : 'Lot-159J')).trim();
      const date = String(req.query.date || '').trim();
      const isbn = String(req.query.isbn || '').trim();
      if (!isbn) return res.status(400).json({ error: 'Missing s3Path or isbn' });
      folderPrefix = isMustang
        ? (lotNumber && lotNumber !== 'JournalVerificationImages'
            ? (date && date !== 'All' ? `innoscanmussgp1/JournalVerificationImages/${lotNumber}/${date}/${isbn}` : `innoscanmussgp1/JournalVerificationImages/${lotNumber}/${isbn}`)
            : (date && date !== 'All' ? `innoscanmussgp1/JournalVerificationImages/${date}/${isbn}` : `innoscanmussgp1/JournalVerificationImages/${isbn}`))
        : `Phase-09/${lotNumber}/${date}/${isbn}`;
    }
    folderPrefix = folderPrefix.replace(/^\/+/, '').replace(/\/+$/, '') + '/';

    const liveFiles = [];
    let continuationToken = null;
    do {
      const listRes = await s3.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: folderPrefix,
        ContinuationToken: continuationToken
      }));
      for (const obj of (listRes.Contents || [])) {
        if (!obj.Key || obj.Key.endsWith('/')) continue;
        const filename = obj.Key.slice(folderPrefix.length);
        if (!filename || filename.includes('/') || filename.startsWith('.') || filename.includes('.bak') || filename.endsWith('.json')) continue;
        liveFiles.push({
          filename,
          size: obj.Size || 0,
          key: obj.Key,
          etag: (obj.ETag || '').replace(/"/g, ''),
          lastModified: obj.LastModified ? new Date(obj.LastModified).toISOString() : ''
        });
      }
      continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : null;
    } while (continuationToken);

    const partsCount = detectPartsCount(liveFiles);
    const canonicalFiles = getCanonicalJournalFiles(liveFiles, partsCount);
    const shots = verifyJournalShots(liveFiles, partsCount);
    const isbn = String(req.query.isbn || folderPrefix.split('/').filter(Boolean).pop() || '').trim();

    // Update in-memory S3 Explorer cache immediately so table view stays 100% synced
    for (const [, cache] of s3ExplorerCaches.entries()) {
      if (cache && cache.bucket === bucket && cache.isbns && cache.isbns.has(isbn)) {
        const entry = cache.isbns.get(isbn);
        entry.files = liveFiles;
        entry.partsCount = partsCount;
        entry.canonicalFiles = canonicalFiles;
        entry.shots = shots;
      }
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.json({
      success: true,
      isbn,
      s3Path: `${bucket}/${folderPrefix.replace(/\/$/, '')}`,
      parts: partsCount,
      shots: {
        frontCover: Boolean(shots.frontCover),
        backCover: Boolean(shots.backCover),
        titlePage: Boolean(shots.titlePage),
        spine: Boolean(shots.spine),
        editionNotice: Boolean(shots.editionNotice),
        boxA: Boolean(shots.boxA),
        boxB: Boolean(shots.boxB)
      },
      allImagesComplete: Boolean(shots.allComplete),
      allPartsComplete: Boolean(shots.allPartsComplete),
      fileCount: canonicalFiles.length,
      files: canonicalFiles,
      syncedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('[S3 Explorer Live Item Sync Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 4. Image Proxy & Direct Streamer (100% S3-Authoritative with ETag-Versioned Full + Thumbnail Cache)
const inFlightS3ImageFetches = new Map();
const S3_IMAGE_CACHE_DIR = path.join(__dirname, 'data', 's3_image_cache');

app.get('/api/s3/image-proxy', async (req, res) => {
  try {
    let key = req.query.key;
    if (!key) return res.status(400).send('Missing key parameter');
    key = decodeURIComponent(key);

    const bucket = req.query.bucket || (config.activeClient === 'Jaguar' ? 'innoscanjagjx1-s3' : 'innoscanmussgp1-s3');
    const isMustang = bucket.includes('mussgp') || bucket.includes('mustang');
    const client = req.query.client || (isMustang ? 'Mustang' : 'Jaguar');
    const filename = path.basename(key);
    const versionTag = String(req.query.v || req.query.etag || '').replace(/[^a-zA-Z0-9._-]/g, '');
    const forceLive = req.query.live === '1' || req.query.live === 'true';
    const wantThumb = req.query.thumb === '1' || req.query.thumb === 'true';

    // When an ETag/version tag is supplied, browser caching is safe and instant (any S3 retake produces a new ETag URL)
    if (!forceLive && versionTag) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('ETag', `"${versionTag}${wantThumb ? '-t' : ''}"`);
    } else {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }

    const defaultContentType = filename.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    const safeBaseKey = `${bucket}_${key}`.replace(/[^a-zA-Z0-9._-]/g, '_');
    const versionedCachePath = versionTag
      ? path.join(S3_IMAGE_CACHE_DIR, `${safeBaseKey}__${versionTag}`)
      : null;
    const versionedThumbPath = versionTag
      ? path.join(S3_IMAGE_CACHE_DIR, `${safeBaseKey}__${versionTag}__thumb.jpg`)
      : null;

    // 1. Fast path: ETag-versioned thumbnail cache hit
    if (!forceLive && wantThumb && versionedThumbPath && fs.existsSync(versionedThumbPath) && isValidImageFile(versionedThumbPath)) {
      res.setHeader('Content-Type', 'image/jpeg');
      return res.sendFile(versionedThumbPath);
    }

    // 2. Fast path: ETag-versioned full image cache hit (also generates thumb on-the-fly if requested)
    if (!forceLive && versionedCachePath && fs.existsSync(versionedCachePath) && isValidImageFile(versionedCachePath)) {
      if (!wantThumb) {
        res.setHeader('Content-Type', defaultContentType);
        return res.sendFile(versionedCachePath);
      }
      try {
        const thumbBuf = await sharp(versionedCachePath)
          .rotate()
          .resize({ width: 360, height: 360, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 78, mozjpeg: true })
          .toBuffer();
        fs.ensureDir(S3_IMAGE_CACHE_DIR).then(() => {
          fs.writeFile(versionedThumbPath, thumbBuf).catch(() => {});
        }).catch(() => {});
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Content-Length', thumbBuf.length);
        return res.send(thumbBuf);
      } catch (e) {
        res.setHeader('Content-Type', defaultContentType);
        return res.sendFile(versionedCachePath);
      }
    }

    // 3. Optional redirect mode if explicitly requested (?redirect=true)
    if (req.query.redirect === 'true') {
      const eff = getEffectiveS3Config({}, client);
      const s3 = getS3Client(eff);
      if (s3) {
        const presigned = await getSignedUrl(s3, new GetObjectCommand({
          Bucket: bucket,
          Key: key
        }), { expiresIn: 3600 });
        return res.redirect(presigned);
      }
    }

    // 4. Fetch from AWS S3 with in-flight deduplication (avoids duplicate downloads for grid + lightbox + filmstrip)
    const dedupeKey = `${bucket}|${key}|${versionTag}|${forceLive ? '1' : '0'}`;
    let fetchPromise = inFlightS3ImageFetches.get(dedupeKey);
    if (!fetchPromise) {
      fetchPromise = (async () => {
        const eff = getEffectiveS3Config({}, client);
        const s3 = getS3Client(eff);
        if (!s3 || !eff.isConfigured) {
          const err = new Error('S3 credentials not configured for client: ' + client);
          err.statusCode = 503;
          throw err;
        }
        const s3Obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!s3Obj || !s3Obj.Body) {
          const err = new Error('Image object body not available from S3');
          err.statusCode = 404;
          throw err;
        }
        const bytes = await s3Obj.Body.transformToByteArray();
        const buffer = Buffer.from(bytes);
        const liveEtag = (s3Obj.ETag || '').replace(/[^a-zA-Z0-9._-]/g, '');
        const contentType = s3Obj.ContentType || defaultContentType;

        const targetCachePath = liveEtag
          ? path.join(S3_IMAGE_CACHE_DIR, `${safeBaseKey}__${liveEtag}`)
          : versionedCachePath;
        if (targetCachePath) {
          fs.ensureDir(S3_IMAGE_CACHE_DIR).then(() => {
            fs.writeFile(targetCachePath, buffer).catch(() => {});
          }).catch(() => {});
        }
        return { buffer, liveEtag, contentType };
      })().finally(() => {
        inFlightS3ImageFetches.delete(dedupeKey);
      });
      inFlightS3ImageFetches.set(dedupeKey, fetchPromise);
    }

    const { buffer, liveEtag, contentType } = await fetchPromise;

    if (wantThumb) {
      try {
        const thumbBuf = await sharp(buffer)
          .rotate()
          .resize({ width: 360, height: 360, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 78, mozjpeg: true })
          .toBuffer();
        const targetThumbPath = liveEtag
          ? path.join(S3_IMAGE_CACHE_DIR, `${safeBaseKey}__${liveEtag}__thumb.jpg`)
          : versionedThumbPath;
        if (targetThumbPath) {
          fs.ensureDir(S3_IMAGE_CACHE_DIR).then(() => {
            fs.writeFile(targetThumbPath, thumbBuf).catch(() => {});
          }).catch(() => {});
        }
        res.setHeader('Content-Type', 'image/jpeg');
        if (liveEtag) res.setHeader('ETag', `"${liveEtag}-t"`);
        res.setHeader('Content-Length', thumbBuf.length);
        return res.send(thumbBuf);
      } catch (e) {}
    }

    res.setHeader('Content-Type', contentType);
    if (liveEtag) res.setHeader('ETag', `"${liveEtag}"`);
    res.setHeader('Content-Length', buffer.length);
    return res.send(buffer);
  } catch (err) {
    console.error('[S3 Image Proxy Error]:', err.message);
    res.status(err.statusCode || 500).send('Could not fetch S3 image: ' + err.message);
  }
});

// 5. 1-Click Export S3 Delivery Certificate & QC Verification (Supports GET & POST for large multi-ISBN searches)
app.all(['/api/s3/export-delivery-certificate', '/api/s3/export-qc-report'], async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const params = req.method === 'POST' ? { ...(req.query || {}), ...(req.body || {}) } : (req.query || {});
    const client = params.client || config.activeClient || 'Jaguar';
    const targetLot = params.lotNumber || 'Lot-159J';
    const targetBox = params.boxNumber || '';
    const targetDate = params.date || '';
    const search = params.search || '';
    const filter = params.filter || 'all';
    const scope = (params.scope || 'captured').toLowerCase();
    const isJaguar = client.toLowerCase() === 'jaguar' || targetLot.toLowerCase().includes('159') || targetLot.toLowerCase().includes('156');
    const isMustang = client.toLowerCase() === 'mustang' || targetLot.toLowerCase().includes('journalverificationimages');
    const requestedFormat = (params.format || 'xlsx').toLowerCase();

    // Export the official Book Confirmation and QC Verification document
    if (isJaguar || isMustang || req.path.includes('export-qc-report') || scope === 'captured') {
      const qcResult = await generateJaguarQcExport({
        targetLot,
        scope,
        targetBox,
        targetDate,
        search,
        filter,
        client: isMustang ? 'Mustang' : 'Jaguar'
      });

      if (requestedFormat === 'xlsx') {
        const buffer = await writeXlsxWorkbookAsync(qcResult.wb);
        const filename = `${qcResult.filenameBase}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.status(200).send(buffer);
      } else {
        const formatCsvField = (val) => {
          if (val === null || val === undefined) return '';
          const s = String(val);
          if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
            return `"${s.replace(/"/g, '""')}"`;
          }
          return s;
        };

        const packingCsv = qcResult.rows.map(r => r.map(formatCsvField).join(',')).join('\r\n');
        const excessCsv = (qcResult.excessRows || []).map(r => r.map(formatCsvField).join(',')).join('\r\n');
        const summaryCsv = (qcResult.summaryRows || []).map(r => r.map(formatCsvField).join(',')).join('\r\n');
        const dropdownCsv = (qcResult.dropdownRows || []).map(r => r.map(formatCsvField).join(',')).join('\r\n');

        const csvContent = `${packingCsv}\r\n${excessCsv}\r\n,\r\n${summaryCsv}\r\n${dropdownCsv}\r\n`;
        const filename = `${qcResult.filenameBase}.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.status(200).send(csvContent);
      }
    }

    // Default Mustang delivery certificate format
    const folderMap = await getAllCandidateJournalFolders();
    const rows = [
      ['Client', 'Lot Number', 'Box Number', 'ISBN / Identifier', 'Title', 'Author', 'Publisher', 'Publication Year', 'Total Photos In Cloud', 'Cloud Verification Status', 'AWS S3 Bucket', 'S3 Folder URI', 'Verified At (UTC)']
    ];

    for (const [cleanIsbn, folderPath] of folderMap.entries()) {
      const meta = readIsbnMetadata(cleanIsbn);
      const baseIsbn = getBaseIsbn(cleanIsbn);
      const manifestMatch = findManifestItem(baseIsbn) || findManifestItem(cleanIsbn);
      const itemClient = getItemClient(cleanIsbn, meta);
      if (itemClient.toLowerCase() !== client.toLowerCase()) continue;

      const lot = meta?.lotNumber || manifestMatch?.lotNumber || '';
      const box = meta?.boxNumber || manifestMatch?.boxNumber || '';
      if (targetLot && !isMatchingLotNumber(lot, targetLot)) continue;
      if (targetBox && !isMatchingBoxNumber(box, targetBox)) continue;

      const isVerified = Boolean(meta?.s3Upload?.cloudVerified === true || (meta?.s3Upload?.fileCount >= 7));
      const statusText = isVerified ? '100% CLOUD VERIFIED ✓' : (meta?.s3Upload?.uploadedAt ? 'PARTIALLY UPLOADED' : 'PENDING UPLOAD');

      rows.push([
        itemClient,
        lot || 'N/A',
        box || 'N/A',
        cleanIsbn,
        meta?.bookDetails?.title || manifestMatch?.title || 'Unknown Title',
        meta?.bookDetails?.authors || manifestMatch?.author || '',
        meta?.bookDetails?.publisher || manifestMatch?.publisher || '',
        meta?.bookDetails?.publishYear || manifestMatch?.publicationYear || '',
        meta?.s3Upload?.fileCount || 0,
        statusText,
        meta?.s3Upload?.bucket || '',
        meta?.s3Upload?.s3FolderUri || '',
        meta?.s3Upload?.cloudVerifiedAt || meta?.s3Upload?.uploadedAt || ''
      ]);
    }

    const csvContent = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const filename = `S3_Delivery_Certificate_${client}_${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.status(200).send(csvContent);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.post('/api/system/open-folder', (req, res) => {
  const { isbn, targetPath } = req.body;
  let folderToOpen = targetPath || config.storagePath;

  if (isbn) {
    const cleanIsbn = sanitizeIsbn(isbn);
    const specificFolder = getFolderForIdentifier(cleanIsbn);
    if (fs.existsSync(specificFolder)) {
      folderToOpen = specificFolder;
    } else {
      folderToOpen = config.storagePath;
    }
  }

  if (!fs.existsSync(folderToOpen)) {
    fs.ensureDirSync(folderToOpen);
  }

  const normalizedPath = path.resolve(folderToOpen);

  if (process.platform === 'win32') {
    exec(`explorer.exe "${normalizedPath}"`, (err) => {
      if (err && err.code !== 1 && err.code !== 0) {
        console.warn('Explorer launch warning:', err.message);
      }
    });
    return res.json({ success: true, path: normalizedPath });
  } else if (process.platform === 'darwin') {
    exec(`open "${normalizedPath}"`, () => {});
    return res.json({ success: true, path: normalizedPath });
  } else {
    exec(`xdg-open "${normalizedPath}"`, () => {});
    return res.json({ success: true, path: normalizedPath });
  }
});

// -------------------------------------------------------------
// Metadata Automated Lookup
// -------------------------------------------------------------
app.get('/api/lookup/isbn/:isbn', async (req, res) => {
  try {
    const rawIsbn = req.params.isbn;
    const cleanIsbn = sanitizeIsbn(rawIsbn);
    const numericOnly = rawIsbn.replace(/[^0-9Xx]/g, '');

    if (!cleanIsbn) {
      return res.status(400).json({ error: 'ISBN is required' });
    }

    // 1. Instant check in manifest first (0ms)
    const manifestMatch = findManifestItem(cleanIsbn) || findManifestItem(rawIsbn);
    if (manifestMatch && manifestMatch.title) {
      const mData = {
        title: manifestMatch.title,
        authors: manifestMatch.author || '',
        publisher: manifestMatch.publisher || '',
        publishYear: manifestMatch.publicationYear || '',
        printIssn: manifestMatch.printIssn || '',
        volume: manifestMatch.volume || '',
        issues: manifestMatch.issues || '',
        source: 'Manifest'
      };
      metadataCache.set(cleanIsbn, mData);
      return res.json({ success: true, found: true, source: 'manifest', data: mData });
    }

    if (metadataCache.has(cleanIsbn)) {
      return res.json({ success: true, found: true, source: 'cache', data: metadataCache.get(cleanIsbn) });
    }

    let bookData = null;

    if (numericOnly.length >= 9) {
      try {
        const olUrl = `https://openlibrary.org/api/books?bibkeys=ISBN:${numericOnly}&format=json&jscmd=data`;
        const olRes = await fetch(olUrl, {
          headers: { 'User-Agent': 'VerificationImages/2.0' },
          signal: AbortSignal.timeout(2000)
        });
        if (olRes.ok) {
          const olJson = await olRes.json();
          const olKey = `ISBN:${numericOnly}`;
          if (olJson[olKey]) {
            const item = olJson[olKey];
            bookData = {
              title: item.title || '',
              subtitle: item.subtitle || '',
              authors: item.authors?.map(a => a.name).join(', ') || '',
              publisher: item.publishers?.map(p => p.name).join(', ') || '',
              publishDate: item.publish_date || '',
              publishYear: item.publish_date ? (item.publish_date.match(/\d{4}/)?.[0] || item.publish_date) : '',
              numberOfPages: item.number_of_pages || null,
              subjects: item.subjects?.slice(0, 4).map(s => s.name) || [],
              coverUrl: item.cover?.medium || item.cover?.small || null,
              source: 'OpenLibrary'
            };
          }
        }
      } catch (e) {}
    }

    if (!bookData && numericOnly.length >= 8) {
      try {
        const gbUrl = `https://www.googleapis.com/books/v1/volumes?q=isbn:${numericOnly}`;
        const gbRes = await fetch(gbUrl, {
          headers: { 'User-Agent': 'VerificationImages/2.0' },
          signal: AbortSignal.timeout(2000)
        });
        if (gbRes.ok) {
          const gbJson = await gbRes.json();
          if (gbJson.items && gbJson.items.length > 0) {
            const vol = gbJson.items[0].volumeInfo || {};
            bookData = {
              title: vol.title || '',
              subtitle: vol.subtitle || '',
              authors: vol.authors?.join(', ') || '',
              publisher: vol.publisher || '',
              publishDate: vol.publishedDate || '',
              publishYear: vol.publishedDate ? vol.publishedDate.substring(0, 4) : '',
              description: vol.description ? vol.description.substring(0, 180) + '...' : '',
              pageCount: vol.pageCount || null,
              categories: vol.categories || [],
              coverUrl: vol.imageLinks?.thumbnail || vol.imageLinks?.smallThumbnail || null,
              source: 'GoogleBooks'
            };
          }
        }
      } catch (e) {}
    }

    if (bookData) {
      metadataCache.set(cleanIsbn, bookData);
      return res.json({ success: true, found: true, data: bookData });
    }

    return res.json({ success: true, found: false, data: null });
  } catch (err) {
    console.error('Metadata lookup error:', err);
    res.json({ success: false, found: false, error: err.message });
  }
});

// -------------------------------------------------------------
// Capture & Storage Endpoints (7 Verification Shots)
// Box-Level Shared Storage & Inheritance Helpers
// -------------------------------------------------------------
function parseTimestampMs(isoOrDate) {
  if (!isoOrDate) return 0;
  const ms = Date.parse(isoOrDate);
  return Number.isFinite(ms) ? ms : 0;
}

function getBoxDirFreshnessMs(boxDir, boxShots) {
  let latest = 0;
  if (boxShots?.boxMeta) {
    latest = Math.max(
      latest,
      parseTimestampMs(boxShots.boxMeta.updatedAt),
      parseTimestampMs(boxShots.boxMeta.shots?.[1]?.savedAt),
      parseTimestampMs(boxShots.boxMeta.shots?.[2]?.savedAt)
    );
  }
  try {
    const s1 = path.join(boxDir, 'shot_1_box_a.jpg');
    if (fs.existsSync(s1)) latest = Math.max(latest, fs.statSync(s1).mtimeMs);
  } catch (e) {}
  try {
    const s2 = path.join(boxDir, 'shot_2_box_b.jpg');
    if (fs.existsSync(s2)) latest = Math.max(latest, fs.statSync(s2).mtimeMs);
  } catch (e) {}
  return latest;
}

function dirHasBoxShots(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  return isValidImageFile(path.join(dirPath, 'shot_1_box_a.jpg')) ||
         isValidImageFile(path.join(dirPath, 'shot_1_box.jpg')) ||
         isValidImageFile(path.join(dirPath, 'shot_2_box_b.jpg')) ||
         isValidImageFile(path.join(dirPath, 'shot_2_unbox.jpg')) ||
         Boolean(findShotFileInFolder(dirPath, 1, 'shot_1')) ||
         Boolean(findShotFileInFolder(dirPath, 2, 'shot_2'));
}

// Helper to gather all existing candidate _boxes directories across clients & storage paths
function getAllCandidateBoxesDirs() {
  const dirs = new Set();
  if (config.storagePath) {
    dirs.add(path.join(config.storagePath, '_boxes'));
    dirs.add(path.join(path.dirname(config.storagePath), '_boxes'));
  }
  if (config.clientProfiles) {
    for (const p of Object.values(config.clientProfiles)) {
      if (p.storagePath) {
        dirs.add(path.join(p.storagePath, '_boxes'));
        dirs.add(path.join(path.dirname(p.storagePath), '_boxes'));
      }
    }
  }
  if (process.platform === 'win32') {
    dirs.add('C:\\Journal_Proofs\\_boxes');
    dirs.add('C:\\Journal_Proofs\\Jaguar\\_boxes');
    dirs.add('C:\\Journal_Proofs\\Mustang\\_boxes');
  } else {
    dirs.add(path.resolve(__dirname, 'storage/journal_proofs/_boxes'));
    dirs.add(path.resolve(__dirname, 'storage/journal_proofs/Jaguar/_boxes'));
    dirs.add(path.resolve(__dirname, 'storage/journal_proofs/Mustang/_boxes'));
  }
  return Array.from(dirs).filter(d => Boolean(d) && fs.existsSync(d));
}

// Helper to scan a _boxes directory for matching folder (strict Lot + Box match)
function scanBoxesDirForMatch(boxesBaseDir, normLot, boxNumber) {
  if (!fs.existsSync(boxesBaseDir) || !boxNumber) return null;
  try {
    const entries = fs.readdirSync(boxesBaseDir);
    for (const entry of entries) {
      const parsed = parseBoxKey(entry);
      if (parsed) {
        const entryLotNorm = normalizeLotString(parsed.lotNumber);
        if (entryLotNorm === normLot && isMatchingBoxNumber(parsed.boxNumber, boxNumber)) {
          const candidate = path.join(boxesBaseDir, entry);
          if (dirHasBoxShots(candidate)) return candidate;
        }
      }
    }
  } catch (err) {
    console.warn('[Box Storage] Error searching _boxes directory:', err.message);
  }
  return null;
}

var cachedDiskBoxesIndex = null;
var cachedDiskBoxesTimestamp = 0;
var diskBoxesRefreshPromise = null;
var boxesIndexVersion = 0;
const DISK_BOXES_CACHE_TTL_MS = 60000; // 60s stale-while-revalidate (incremental updates keep it immediately fresh)

function invalidateBoxesDiskCache() {
  // Mark stale for async background refresh instead of blocking next request with 1,745 sync disk scans
  cachedDiskBoxesTimestamp = 0;
  boxesIndexVersion++;
  invalidateBoxesListResponseCache();
  refreshDiskBoxesIndexAsync().catch(() => {});
}

function getPreferredClientStorageForLot(lotNumber) {
  const isJag = isJaguarLot(lotNumber);
  const targetClient = isJag ? 'Jaguar' : 'Mustang';
  return config.clientProfiles?.[targetClient]?.storagePath || config.storagePath;
}

function shouldReplaceDiskBoxRecord(existing, candidate) {
  if (!existing) return true;
  const expectedStorage = getPreferredClientStorageForLot(candidate.entryLot);
  const expectedBoxesDir = expectedStorage ? path.normalize(path.join(expectedStorage, '_boxes')).toLowerCase() : '';
  const existingIsPreferred = expectedBoxesDir && path.normalize(path.dirname(existing.boxDir)).toLowerCase() === expectedBoxesDir;
  const candidateIsPreferred = expectedBoxesDir && path.normalize(path.dirname(candidate.boxDir)).toLowerCase() === expectedBoxesDir;
  if (candidateIsPreferred !== existingIsPreferred) {
    return candidateIsPreferred;
  }
  const existingCount = (existing.boxShots.hasBoxShot ? 1 : 0) + (existing.boxShots.hasUnboxShot ? 1 : 0);
  const candidateCount = (candidate.boxShots.hasBoxShot ? 1 : 0) + (candidate.boxShots.hasUnboxShot ? 1 : 0);
  if (candidateCount !== existingCount) {
    return candidateCount > existingCount;
  }
  return candidate.freshnessMs > existing.freshnessMs;
}

function updateBoxInDiskCache(lotNumber, boxNumber, boxDir = null) {
  const key = getBoxKey(lotNumber, boxNumber);
  if (!key) {
    invalidateBoxesDiskCache();
    return;
  }
  if (!cachedDiskBoxesIndex) {
    boxesIndexVersion++;
    invalidateBoxesListResponseCache();
    refreshDiskBoxesIndexAsync().catch(() => {});
    return;
  }

  const parsed = parseBoxKey(key);
  const entryLot = parsed ? parsed.lotNumber : (lotNumber || 'Unassigned');
  const entryBox = parsed ? parsed.boxNumber : String(boxNumber);
  const normLot = normalizeLotString(entryLot);
  const stripBox = stripBoxForIndex(entryBox);
  const lotStripKey = stripBox ? `${normLot}__${stripBox}` : null;

  const targetDir = boxDir || path.join(getPreferredClientStorageForLot(entryLot), '_boxes', key);
  const boxShots = fs.existsSync(targetDir) ? getBoxShotsFromDir(targetDir) : { hasBoxShot: false, hasUnboxShot: false };

  if (boxShots.hasBoxShot || boxShots.hasUnboxShot) {
    const record = {
      entry: key,
      entryLot,
      entryBox,
      boxDir: targetDir,
      boxShots,
      freshnessMs: getBoxDirFreshnessMs(targetDir, boxShots)
    };
    cachedDiskBoxesIndex.byExactKey.set(key, record);
    if (lotStripKey) {
      cachedDiskBoxesIndex.byLotAndStrip.set(lotStripKey, record);
    }
  } else {
    cachedDiskBoxesIndex.byExactKey.delete(key);
    if (lotStripKey) {
      const existing = cachedDiskBoxesIndex.byLotAndStrip.get(lotStripKey);
      if (existing && existing.entry === key) {
        cachedDiskBoxesIndex.byLotAndStrip.delete(lotStripKey);
      }
    }
  }

  boxesIndexVersion++;
  invalidateBoxesListResponseCache();
}

async function getBoxShotsFromDirAsync(boxDir) {
  if (!boxDir) {
    return { boxKey: null, hasBoxShot: false, hasUnboxShot: false, hasBoxAShot: false, hasBoxBShot: false, boxShotUrl: null, unboxShotUrl: null, boxMeta: null };
  }
  let files = [];
  try {
    files = await fs.promises.readdir(boxDir);
  } catch (e) {
    return { boxKey: null, hasBoxShot: false, hasUnboxShot: false, hasBoxAShot: false, hasBoxBShot: false, boxShotUrl: null, unboxShotUrl: null, boxMeta: null };
  }

  const isValidAsync = async (fname) => {
    if (!fname || !files.includes(fname)) return false;
    try {
      const st = await fs.promises.stat(path.join(boxDir, fname));
      return st.isFile() && st.size > 1024;
    } catch (e) {
      return false;
    }
  };

  let shot1File = null;
  if (await isValidAsync('shot_1_box_a.jpg')) shot1File = 'shot_1_box_a.jpg';
  else if (await isValidAsync('shot_1_box.jpg')) shot1File = 'shot_1_box.jpg';
  else shot1File = findShotFileInFolder(boxDir, 1, 'shot_1', files);

  let shot2File = null;
  if (await isValidAsync('shot_2_box_b.jpg')) shot2File = 'shot_2_box_b.jpg';
  else if (await isValidAsync('shot_2_unbox.jpg')) shot2File = 'shot_2_unbox.jpg';
  else shot2File = findShotFileInFolder(boxDir, 2, 'shot_2', files);

  const hasBoxShot = Boolean(shot1File);
  const hasUnboxShot = Boolean(shot2File);

  let boxMeta = null;
  if ((hasBoxShot || hasUnboxShot) && files.includes('box_meta.json')) {
    try {
      const raw = await fs.promises.readFile(path.join(boxDir, 'box_meta.json'), 'utf8');
      boxMeta = JSON.parse(raw);
    } catch (e) {}
  }

  const key = path.basename(boxDir);
  return {
    boxKey: key,
    hasBoxShot,
    hasBoxAShot: hasBoxShot,
    hasUnboxShot,
    hasBoxBShot: hasUnboxShot,
    boxShotUrl: hasBoxShot ? `/proofs/_boxes/${encodeURIComponent(key)}/${encodeURIComponent(shot1File)}` : null,
    unboxShotUrl: hasUnboxShot ? `/proofs/_boxes/${encodeURIComponent(key)}/${encodeURIComponent(shot2File)}` : null,
    boxMeta
  };
}

async function refreshDiskBoxesIndexAsync() {
  if (diskBoxesRefreshPromise) {
    return diskBoxesRefreshPromise;
  }

  diskBoxesRefreshPromise = (async () => {
    const byExactKey = new Map();
    const byLotAndStrip = new Map();

    const candidateDirs = getAllCandidateBoxesDirs();
    const BATCH_SIZE = 32;

    for (const bDir of candidateDirs) {
      if (!fs.existsSync(bDir)) continue;
      try {
        const entries = await fs.promises.readdir(bDir);
        for (let i = 0; i < entries.length; i += BATCH_SIZE) {
          const batch = entries.slice(i, i + BATCH_SIZE);
          const records = await Promise.all(
            batch.map(async (entry) => {
              const parsed = parseBoxKey(entry);
              if (!parsed) return null;
              const boxDir = path.join(bDir, entry);
              const boxShots = await getBoxShotsFromDirAsync(boxDir);
              if (!boxShots.hasBoxShot && !boxShots.hasUnboxShot) return null;
              return {
                entry,
                entryLot: parsed.lotNumber,
                entryBox: parsed.boxNumber,
                boxDir,
                boxShots,
                freshnessMs: getBoxDirFreshnessMs(boxDir, boxShots)
              };
            })
          );

          for (const record of records) {
            if (!record) continue;
            if (shouldReplaceDiskBoxRecord(byExactKey.get(record.entry), record)) {
              byExactKey.set(record.entry, record);
            }
            const normLot = normalizeLotString(record.entryLot);
            const stripBox = stripBoxForIndex(record.entryBox);
            if (stripBox) {
              const lotStripKey = `${normLot}__${stripBox}`;
              if (shouldReplaceDiskBoxRecord(byLotAndStrip.get(lotStripKey), record)) {
                byLotAndStrip.set(lotStripKey, record);
              }
            }
          }
          await new Promise(r => setImmediate(r));
        }
      } catch (e) {}
    }

    cachedDiskBoxesIndex = { byExactKey, byLotAndStrip };
    cachedDiskBoxesTimestamp = Date.now();
    boxesIndexVersion++;
    invalidateBoxesListResponseCache();
    return cachedDiskBoxesIndex;
  })().finally(() => {
    diskBoxesRefreshPromise = null;
  });

  return diskBoxesRefreshPromise;
}

async function getCachedDiskBoxesIndexAsync() {
  const now = Date.now();
  if (cachedDiskBoxesIndex) {
    if ((now - cachedDiskBoxesTimestamp) >= DISK_BOXES_CACHE_TTL_MS && !diskBoxesRefreshPromise) {
      refreshDiskBoxesIndexAsync().catch(() => {});
    }
    return cachedDiskBoxesIndex;
  }
  return await refreshDiskBoxesIndexAsync();
}

function getCachedDiskBoxesIndex() {
  const now = Date.now();
  if (cachedDiskBoxesIndex) {
    if ((now - cachedDiskBoxesTimestamp) >= DISK_BOXES_CACHE_TTL_MS && !diskBoxesRefreshPromise) {
      refreshDiskBoxesIndexAsync().catch(() => {});
    }
    return cachedDiskBoxesIndex;
  }
  // If index hasn't warmed yet, trigger async build and return empty maps so event loop never blocks synchronously
  refreshDiskBoxesIndexAsync().catch(() => {});
  return { byExactKey: new Map(), byLotAndStrip: new Map() };
}

// Strict Lot + Box resolver to locate the exact Box storage directory on disk (O(1) via cache).
// NEVER falls back across different lots or to Unassigned for a real lot.
function findBoxStorageDir(lotNumber, boxNumber) {
  if (!boxNumber || !canonicalizeBoxNumber(boxNumber)) return null;
  const directKey = getBoxKey(lotNumber, boxNumber);
  if (!cachedDiskBoxesIndex) {
    // Fast O(1) direct check while initial async box index is warming up
    refreshDiskBoxesIndexAsync().catch(() => {});
    if (directKey) {
      for (const bDir of getAllCandidateBoxesDirs()) {
        const cand = path.join(bDir, directKey);
        if (fs.existsSync(cand) && dirHasBoxShots(cand)) return cand;
      }
    }
    return null;
  }
  const idx = getCachedDiskBoxesIndex();
  if (directKey && idx.byExactKey.has(directKey)) {
    return idx.byExactKey.get(directKey).boxDir;
  }

  const stripBox = stripBoxForIndex(boxNumber);
  if (stripBox) {
    const normLot = normalizeLotString(lotNumber);
    const byLotStrip = idx.byLotAndStrip.get(`${normLot}__${stripBox}`);
    if (byLotStrip) return byLotStrip.boxDir;
  }

  return null;
}

function getBoxStorageDir(lotNumber, boxNumber) {
  const found = findBoxStorageDir(lotNumber, boxNumber);
  if (found) return found;
  const key = getBoxKey(lotNumber, boxNumber);
  if (!key) return null;
  const clientStorage = getPreferredClientStorageForLot(lotNumber);
  return path.join(clientStorage, '_boxes', key);
}

function getBoxShotsFromDir(boxDir) {
  if (!boxDir || !fs.existsSync(boxDir)) {
    return { boxKey: null, hasBoxShot: false, hasUnboxShot: false, hasBoxAShot: false, hasBoxBShot: false, boxShotUrl: null, unboxShotUrl: null, boxMeta: null };
  }

  let files = [];
  try {
    files = fs.readdirSync(boxDir);
  } catch (e) {
    files = [];
  }

  const shot1File = (files.includes('shot_1_box_a.jpg') && isValidImageFile(path.join(boxDir, 'shot_1_box_a.jpg'))) ? 'shot_1_box_a.jpg' :
                    (files.includes('shot_1_box.jpg') && isValidImageFile(path.join(boxDir, 'shot_1_box.jpg'))) ? 'shot_1_box.jpg' :
                    findShotFileInFolder(boxDir, 1, 'shot_1', files);
  const shot2File = (files.includes('shot_2_box_b.jpg') && isValidImageFile(path.join(boxDir, 'shot_2_box_b.jpg'))) ? 'shot_2_box_b.jpg' :
                    (files.includes('shot_2_unbox.jpg') && isValidImageFile(path.join(boxDir, 'shot_2_unbox.jpg'))) ? 'shot_2_unbox.jpg' :
                    findShotFileInFolder(boxDir, 2, 'shot_2', files);

  const hasBoxShot = Boolean(shot1File);
  const hasUnboxShot = Boolean(shot2File);

  let boxMeta = null;
  if (files.includes('box_meta.json')) {
    try {
      boxMeta = fs.readJsonSync(path.join(boxDir, 'box_meta.json'));
    } catch (e) {}
  }

  const key = path.basename(boxDir);
  return {
    boxKey: key,
    hasBoxShot,
    hasBoxAShot: hasBoxShot,
    hasUnboxShot,
    hasBoxBShot: hasUnboxShot,
    boxShotUrl: hasBoxShot ? `/proofs/_boxes/${encodeURIComponent(key)}/${encodeURIComponent(shot1File)}` : null,
    unboxShotUrl: hasUnboxShot ? `/proofs/_boxes/${encodeURIComponent(key)}/${encodeURIComponent(shot2File)}` : null,
    boxMeta
  };
}

function getBoxShots(lotNumber, boxNumber) {
  if (!boxNumber || !canonicalizeBoxNumber(boxNumber)) {
    return { boxKey: null, hasBoxShot: false, hasUnboxShot: false, hasBoxAShot: false, hasBoxBShot: false, boxShotUrl: null, unboxShotUrl: null, boxMeta: null };
  }
  const directKey = getBoxKey(lotNumber, boxNumber);
  if (!cachedDiskBoxesIndex) {
    refreshDiskBoxesIndexAsync().catch(() => {});
    if (directKey) {
      for (const bDir of getAllCandidateBoxesDirs()) {
        const cand = path.join(bDir, directKey);
        if (fs.existsSync(cand)) {
          const shots = getBoxShotsFromDir(cand);
          if (shots.hasBoxShot || shots.hasUnboxShot) return shots;
        }
      }
    }
    return { boxKey: directKey, hasBoxShot: false, hasUnboxShot: false, hasBoxAShot: false, hasBoxBShot: false, boxShotUrl: null, unboxShotUrl: null, boxMeta: null };
  }
  const idx = getCachedDiskBoxesIndex();
  if (directKey && idx.byExactKey.has(directKey)) {
    return idx.byExactKey.get(directKey).boxShots;
  }
  const stripBox = stripBoxForIndex(boxNumber);
  if (stripBox) {
    const normLot = normalizeLotString(lotNumber);
    const byLotStrip = idx.byLotAndStrip.get(`${normLot}__${stripBox}`);
    if (byLotStrip) return byLotStrip.boxShots;
  }
  return { boxKey: null, hasBoxShot: false, hasUnboxShot: false, hasBoxAShot: false, hasBoxBShot: false, boxShotUrl: null, unboxShotUrl: null, boxMeta: null };
}

async function saveBoxShotToFile(lotNumber, boxNumber, shotNumber, buffer, blurScore, client = null, sourceStation = null, savedAtOverride = null) {
  if (!buffer || buffer.length < 100) return null;
  const key = getBoxKey(lotNumber, boxNumber);
  if (!key) return null;

  // Authoritative lot check: if lotNumber is explicitly assigned, never let a wrong activeClient misfile Box A/B
  const hasAssignedLot = Boolean(lotNumber && !isUnassignedLot(lotNumber));
  const isJag = hasAssignedLot ? isJaguarLot(lotNumber, '', client) : (client ? /jaguar/i.test(client) : isJaguarLot(lotNumber, '', client));
  const targetClient = isJag ? 'Jaguar' : (hasAssignedLot ? 'Mustang' : (client || (config.activeClient || 'Mustang')));
  const clientStorage = config.clientProfiles?.[targetClient]?.storagePath || config.storagePath;

  const primaryBoxDir = path.join(clientStorage, '_boxes', key);
  fs.ensureDirSync(primaryBoxDir);

  const filename = shotNumber === 1 ? 'shot_1_box_a.jpg' : 'shot_2_box_b.jpg';
  const filePath = path.join(primaryBoxDir, filename);

  // Backup existing file before overwrite for undo capability (stored cleanly in .metadata/backups)
  if (fs.existsSync(filePath) && isValidImageFile(filePath)) {
    try {
      const backupBoxDir = path.join(getMetadataDir(), 'backups', '_boxes', key);
      await fs.ensureDir(backupBoxDir);
      await fs.copy(filePath, path.join(backupBoxDir, filename));
    } catch (e) {}
  }

  // Clean up any stray legacy .bak files in primaryBoxDir
  try {
    const boxFiles = await fs.readdir(primaryBoxDir);
    for (const f of boxFiles) {
      if (f.toLowerCase().includes('bak')) {
        await fs.remove(path.join(primaryBoxDir, f)).catch(() => {});
      }
    }
  } catch (e) {}

  const tmpBoxFilePath = `${filePath}.tmp_${Date.now()}`;
  await fs.writeFile(tmpBoxFilePath, buffer);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.move(tmpBoxFilePath, filePath, { overwrite: true });
      break;
    } catch (moveErr) {
      if ((moveErr.code === 'EBUSY' || moveErr.code === 'EPERM') && attempt < 3) {
        await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
        continue;
      }
      await fs.remove(tmpBoxFilePath).catch(() => {});
      throw moveErr;
    }
  }

  const resolvedSourceStation = (sourceStation && String(sourceStation).trim()) || getLocalStationName();
  const effectiveSavedAt = (savedAtOverride && parseTimestampMs(savedAtOverride) > 0)
    ? savedAtOverride
    : new Date().toISOString();
  const metaPath = path.join(primaryBoxDir, 'box_meta.json');
  let meta = {
    lotNumber: isUnassignedLot(lotNumber) ? 'Unassigned' : String(lotNumber).trim(),
    boxNumber: boxNumber || '',
    sourceStation: resolvedSourceStation,
    updatedAt: effectiveSavedAt,
    shots: {}
  };
  if (fs.existsSync(metaPath)) {
    try { meta = fs.readJsonSync(metaPath); } catch (e) {}
  }
  if (meta.shots && meta.shots[shotNumber]) {
    meta._backups = meta._backups || {};
    meta._backups[shotNumber] = { ...meta.shots[shotNumber] };
  }
  meta.lotNumber = isUnassignedLot(lotNumber) ? 'Unassigned' : String(lotNumber).trim();
  meta.boxNumber = String(boxNumber || '');
  meta.sourceStation = resolvedSourceStation;
  meta.updatedAt = effectiveSavedAt;
  meta.shots = meta.shots || {};
  meta.shots[shotNumber] = {
    filename,
    savedAt: effectiveSavedAt,
    type: SHOT_DEFINITIONS[shotNumber]?.type || (shotNumber === 1 ? 'Box A' : 'Box B'),
    blurScore: blurScore || null,
    sourceStation: resolvedSourceStation
  };
  await fs.writeJson(metaPath, meta, { spaces: 2 });

  updateBoxInDiskCache(lotNumber, boxNumber, primaryBoxDir);
  return filename;
}

// Fast single-box parallel peer pull across Box Source PCs (PC 1 & PC 2) first, then relay fallback peers
async function pullSingleBoxShotsFromPeer(lotNumber, boxNumber) {
  if (!config.peerSyncEnabled) return false;
  if (!boxNumber || !canonicalizeBoxNumber(boxNumber)) return false;
  const primaryPeers = getPrimaryBoxSourcePeers().filter(addr => isPeerAvailable(addr));
  const fallbackPeers = getFallbackRelayPeers().filter(addr => isPeerAvailable(addr));
  if (primaryPeers.length === 0 && fallbackPeers.length === 0) return false;

  const peerBoxKey = getBoxKey(lotNumber, boxNumber);
  if (!peerBoxKey) return false;

  const isJag = isJaguarLot(lotNumber);
  const targetClient = isJag ? 'Jaguar' : 'Mustang';
  const targetStorage = config.clientProfiles?.[targetClient]?.storagePath || config.storagePath;
  const destBoxDir = path.join(targetStorage, '_boxes', peerBoxKey);

  const queryPeerList = async (peerList) => {
    if (peerList.length === 0) return false;
    const results = await Promise.allSettled(
      peerList.map(async (peerAddr) => {
        try {
          const peerApiUrl = `http://${peerAddr}/api/sync/get-box-shots?lotNumber=${encodeURIComponent(lotNumber || '')}&boxNumber=${encodeURIComponent(boxNumber || '')}&client=${encodeURIComponent(targetClient)}`;
          const apiRes = await fetch(peerApiUrl, {
            headers: getLocalHeadersForPeer(),
            signal: AbortSignal.timeout(2500)
          }).catch(() => null);

          if (!apiRes) {
            markPeerFailure(peerAddr);
            return false;
          }
          markPeerSuccess(peerAddr);
          if (!apiRes.ok) return false;

          const apiData = await apiRes.json().catch(() => null);
          if (!apiData?.boxShots) return false;

          const want1 = Boolean(
            apiData.boxShots.hasBoxShot &&
            apiData.boxShots.boxShotUrl &&
            doesBoxUrlMatchLotAndBox(apiData.boxShots.boxShotUrl, lotNumber, boxNumber, { allowBothUnassigned: true }) &&
            !isValidImageFile(path.join(destBoxDir, 'shot_1_box_a.jpg'))
          );
          const want2 = Boolean(
            apiData.boxShots.hasUnboxShot &&
            apiData.boxShots.unboxShotUrl &&
            doesBoxUrlMatchLotAndBox(apiData.boxShots.unboxShotUrl, lotNumber, boxNumber, { allowBothUnassigned: true }) &&
            !isValidImageFile(path.join(destBoxDir, 'shot_2_box_b.jpg'))
          );

          const [pulled1, pulled2] = await Promise.all([
            want1 ? (async () => {
              const imgRes = await fetch(`http://${peerAddr}${apiData.boxShots.boxShotUrl}`, {
                headers: getLocalHeadersForPeer(),
                signal: AbortSignal.timeout(4000)
              }).catch(() => null);
              if (imgRes && imgRes.ok) {
                const buf = Buffer.from(await imgRes.arrayBuffer());
                if (buf.length > 1024) {
                  await writeBufferAtomically(path.join(destBoxDir, 'shot_1_box_a.jpg'), buf);
                  return true;
                }
              }
              return false;
            })() : Promise.resolve(false),
            want2 ? (async () => {
              const imgRes2 = await fetch(`http://${peerAddr}${apiData.boxShots.unboxShotUrl}`, {
                headers: getLocalHeadersForPeer(),
                signal: AbortSignal.timeout(4000)
              }).catch(() => null);
              if (imgRes2 && imgRes2.ok) {
                const buf2 = Buffer.from(await imgRes2.arrayBuffer());
                if (buf2.length > 1024) {
                  await writeBufferAtomically(path.join(destBoxDir, 'shot_2_box_b.jpg'), buf2);
                  return true;
                }
              }
              return false;
            })() : Promise.resolve(false)
          ]);
          const pulledAny = pulled1 || pulled2;

          if (pulledAny) {
            const peerEntry = peerRegistry.get(peerAddr);
            const metaPath = path.join(destBoxDir, 'box_meta.json');
            let existingMeta = {};
            try {
              if (fs.existsSync(metaPath)) existingMeta = await fs.readJson(metaPath);
            } catch (e) {}
            const mergedShots = { ...(existingMeta?.shots || {}), ...(apiData.boxShots.boxMeta?.shots || {}) };
            const mergedBoxMeta = {
              ...existingMeta,
              ...(apiData.boxShots.boxMeta || {}),
              lotNumber: isUnassignedLot(lotNumber) ? 'Unassigned' : String(lotNumber).trim(),
              boxNumber: String(boxNumber),
              sourceStation: apiData.boxShots.boxMeta?.sourceStation || existingMeta?.sourceStation || peerEntry?.stationName || peerAddr.split(':')[0],
              shots: mergedShots
            };
            try {
              await fs.writeJson(metaPath, mergedBoxMeta, { spaces: 2 });
            } catch (e) {}
            return true;
          }
          return false;
        } catch (e) {
          return false;
        }
      })
    );
    return results.some(r => r.status === 'fulfilled' && r.value === true);
  };

  let anyPulled = await queryPeerList(primaryPeers);
  const stillMissing = !isValidImageFile(path.join(destBoxDir, 'shot_1_box_a.jpg')) || !isValidImageFile(path.join(destBoxDir, 'shot_2_box_b.jpg'));
  if (stillMissing && fallbackPeers.length > 0) {
    const fallbackPulled = await queryPeerList(fallbackPeers);
    anyPulled = anyPulled || fallbackPulled;
  }

  if (anyPulled) {
    updateBoxInDiskCache(lotNumber, boxNumber, destBoxDir);
    return true;
  }
  return false;
}

// Automatically inherit Shot 1 & 2 from local _boxes into an ISBN folder (purely local, 0ms)
async function applyBoxShotsToIsbn(cleanIsbn, lotNumber, boxNumber, folderPath, forceOverwrite = false) {
  const manifestMatch = findManifestItem(getBaseIsbn(cleanIsbn)) || findManifestItem(cleanIsbn);

  // If boxNumber or lotNumber is missing/unassigned, resolve from manifest
  if (manifestMatch) {
    if (!boxNumber && manifestMatch.boxNumber) {
      boxNumber = manifestMatch.boxNumber;
    }
    if (isUnassignedLot(lotNumber) && manifestMatch.lotNumber && !isUnassignedLot(manifestMatch.lotNumber)) {
      lotNumber = manifestMatch.lotNumber;
    }
  }

  if (!boxNumber || !canonicalizeBoxNumber(boxNumber) || !folderPath) {
    return { inherited1: false, inherited2: false };
  }

  // Strict Accuracy Guard: If manifest defines both Lot and Box for this ISBN, NEVER inherit from a different Lot or Box
  if (
    manifestMatch &&
    manifestMatch.lotNumber && !isUnassignedLot(manifestMatch.lotNumber) &&
    manifestMatch.boxNumber && canonicalizeBoxNumber(manifestMatch.boxNumber)
  ) {
    if (!isMatchingLotAndBox(lotNumber, boxNumber, manifestMatch.lotNumber, manifestMatch.boxNumber)) {
      console.warn(
        `[applyBoxShotsToIsbn] Blocked cross-lot/box inheritance for ${cleanIsbn}: requested (${lotNumber}, ${boxNumber}) != manifest (${manifestMatch.lotNumber}, ${manifestMatch.boxNumber})`
      );
      return { inherited1: false, inherited2: false };
    }
  }

  const boxDir = findBoxStorageDir(lotNumber, boxNumber);
  if (!boxDir || !fs.existsSync(boxDir)) return { inherited1: false, inherited2: false };

  const resolvedBoxKey = path.basename(boxDir);
  let inherited1 = false;
  let inherited2 = false;

  const targetShot1 = getShotFilename(1, cleanIsbn);
  const targetShot2 = getShotFilename(2, cleanIsbn);
  const targetPath1 = path.join(folderPath, targetShot1);
  const targetPath2 = path.join(folderPath, targetShot2);

  const sourceFile1 = isValidImageFile(path.join(boxDir, 'shot_1_box_a.jpg')) ? 'shot_1_box_a.jpg' :
                      isValidImageFile(path.join(boxDir, 'shot_1_box.jpg')) ? 'shot_1_box.jpg' :
                      findShotFileInFolder(boxDir, 1, 'shot_1');
  const sourceFile2 = isValidImageFile(path.join(boxDir, 'shot_2_box_b.jpg')) ? 'shot_2_box_b.jpg' :
                      isValidImageFile(path.join(boxDir, 'shot_2_unbox.jpg')) ? 'shot_2_unbox.jpg' :
                      findShotFileInFolder(boxDir, 2, 'shot_2');

  const sourcePath1 = sourceFile1 ? path.join(boxDir, sourceFile1) : null;
  const sourcePath2 = sourceFile2 ? path.join(boxDir, sourceFile2) : null;

  const existingMeta = readIsbnMetadata(cleanIsbn);

  const isInheritedMismatch1 = Boolean(
    existingMeta?.shots?.[1]?.inheritedFromBox &&
    existingMeta?.shots?.[1]?.inheritedBoxKey &&
    existingMeta.shots[1].inheritedBoxKey !== resolvedBoxKey
  );
  const isInheritedMismatch2 = Boolean(
    existingMeta?.shots?.[2]?.inheritedFromBox &&
    existingMeta?.shots?.[2]?.inheritedBoxKey &&
    existingMeta.shots[2].inheritedBoxKey !== resolvedBoxKey
  );

  const shouldCopy1 = sourcePath1 && isValidImageFile(sourcePath1) && (
    !isValidImageFile(targetPath1) ||
    forceOverwrite ||
    isInheritedMismatch1 ||
    (existingMeta?.shots?.[1]?.inheritedFromBox && fs.statSync(sourcePath1).mtimeMs > fs.statSync(targetPath1).mtimeMs)
  );

  if (shouldCopy1) {
    try {
      fs.ensureDirSync(folderPath);
      fs.copySync(sourcePath1, targetPath1);
      inherited1 = true;
    } catch (e) {
      console.warn('[applyBoxShotsToIsbn] Error copying Shot 1:', e.message);
    }
  } else if (isValidImageFile(targetPath1)) {
    inherited1 = true;
  }

  const shouldCopy2 = sourcePath2 && isValidImageFile(sourcePath2) && (
    !isValidImageFile(targetPath2) ||
    forceOverwrite ||
    isInheritedMismatch2 ||
    (existingMeta?.shots?.[2]?.inheritedFromBox && fs.statSync(sourcePath2).mtimeMs > fs.statSync(targetPath2).mtimeMs)
  );

  if (shouldCopy2) {
    try {
      fs.ensureDirSync(folderPath);
      fs.copySync(sourcePath2, targetPath2);
      inherited2 = true;
    } catch (e) {
      console.warn('[applyBoxShotsToIsbn] Error copying Shot 2:', e.message);
    }
  } else if (isValidImageFile(targetPath2)) {
    inherited2 = true;
  }

  if (inherited1 || inherited2) {
    let boxMeta = null;
    try {
      const bmPath = path.join(boxDir, 'box_meta.json');
      if (fs.existsSync(bmPath)) boxMeta = fs.readJsonSync(bmPath);
    } catch (e) {}
    const sourceStation1 = boxMeta?.shots?.[1]?.sourceStation || boxMeta?.sourceStation || 'Box Station';
    const sourceStation2 = boxMeta?.shots?.[2]?.sourceStation || boxMeta?.sourceStation || 'Box Station';

    let metadata = existingMeta || {
      identifier: cleanIsbn,
      isbn: getBaseIsbn(cleanIsbn),
      lotNumber: lotNumber || 'Unassigned',
      boxNumber: boxNumber || '',
      updatedAt: new Date().toISOString(),
      shots: {}
    };
    metadata.shots = metadata.shots || {};
    if (shouldCopy1 && inherited1) {
      metadata.shots[1] = {
        filename: targetShot1,
        savedAt: boxMeta?.shots?.[1]?.savedAt || new Date().toISOString(),
        type: SHOT_DEFINITIONS[1].type,
        scope: SHOT_DEFINITIONS[1].scope,
        inheritedFromBox: true,
        inheritedFromStation: sourceStation1,
        inheritedFromLot: lotNumber || 'Unassigned',
        inheritedFromBoxNumber: String(boxNumber || ''),
        inheritedBoxKey: resolvedBoxKey
      };
    } else if (inherited1 && !metadata.shots[1]) {
      metadata.shots[1] = {
        filename: targetShot1,
        savedAt: boxMeta?.shots?.[1]?.savedAt || new Date().toISOString(),
        type: SHOT_DEFINITIONS[1].type,
        scope: SHOT_DEFINITIONS[1].scope,
        inheritedFromBox: true,
        inheritedFromStation: sourceStation1,
        inheritedFromLot: lotNumber || 'Unassigned',
        inheritedFromBoxNumber: String(boxNumber || ''),
        inheritedBoxKey: resolvedBoxKey
      };
    }
    if (shouldCopy2 && inherited2) {
      metadata.shots[2] = {
        filename: targetShot2,
        savedAt: boxMeta?.shots?.[2]?.savedAt || new Date().toISOString(),
        type: SHOT_DEFINITIONS[2].type,
        scope: SHOT_DEFINITIONS[2].scope,
        inheritedFromBox: true,
        inheritedFromStation: sourceStation2,
        inheritedFromLot: lotNumber || 'Unassigned',
        inheritedFromBoxNumber: String(boxNumber || ''),
        inheritedBoxKey: resolvedBoxKey
      };
    } else if (inherited2 && !metadata.shots[2]) {
      metadata.shots[2] = {
        filename: targetShot2,
        savedAt: boxMeta?.shots?.[2]?.savedAt || new Date().toISOString(),
        type: SHOT_DEFINITIONS[2].type,
        scope: SHOT_DEFINITIONS[2].scope,
        inheritedFromBox: true,
        inheritedFromStation: sourceStation2,
        inheritedFromLot: lotNumber || 'Unassigned',
        inheritedFromBoxNumber: String(boxNumber || ''),
        inheritedBoxKey: resolvedBoxKey
      };
    }
    metadata.updatedAt = new Date().toISOString();
    await saveIsbnMetadata(cleanIsbn, metadata);
  }

  return { inherited1, inherited2 };
}

async function findExistingCopies(baseIsbn) {
  if (!baseIsbn) return [];
  const cleanBase = sanitizeIsbn(baseIsbn);
  const baseFolder = getFolderForIdentifier(cleanBase);
  const parentDir = path.dirname(baseFolder);
  if (!fs.existsSync(parentDir)) return [];

  const candidateNames = [];
  if (fs.existsSync(path.join(parentDir, cleanBase))) {
    candidateNames.push(cleanBase);
  }
  for (let c = 2; c <= 10; c++) {
    const copyName = `${cleanBase}_Copy${c}`;
    if (fs.existsSync(path.join(parentDir, copyName))) {
      candidateNames.push(copyName);
    } else if (c >= 3) {
      break;
    }
  }

  const copies = [];
  for (const name of candidateNames) {
    const folderPath = path.join(parentDir, name);
    const files = await fs.readdir(folderPath).catch(() => []);
    let shotsCount = 0;
    for (let s = 1; s <= 7; s++) {
      const foundFile = findShotFileInFolder(folderPath, s, name, files);
      if (foundFile) shotsCount++;
    }

    const meta = readIsbnMetadata(name);
    const copyMatch = name.match(/_Copy(\d+)$/i);
    const copyNumber = copyMatch ? parseInt(copyMatch[1], 10) : 1;

    copies.push({
      identifier: name,
      copyNumber,
      shotsCount,
      isComplete: shotsCount >= 7,
      metadata: meta
    });
  }

  copies.sort((a, b) => a.copyNumber - b.copyNumber);
  return copies;
}

// Helper to detect multi-part book sets (e.g. 9788120309869_Part1, Part2, Part3) without scanning all 1,500 folders
async function findExistingParts(baseIsbn, preloadedBaseFiles = null) {
  if (!baseIsbn) return [];

  const cleanBase = getBaseIsbn(sanitizeIsbn(baseIsbn));
  const partsMap = new Map();

  // 1. Check inside base ISBN directory (single folder containing all 21 pictures)
  const baseFolder = getFolderForIdentifier(cleanBase);
  const parentDir = path.dirname(baseFolder);
  let baseFiles = Array.isArray(preloadedBaseFiles) ? preloadedBaseFiles : null;

  if (!baseFiles && fs.existsSync(baseFolder)) {
    try {
      baseFiles = await fs.readdir(baseFolder);
    } catch (e) {
      baseFiles = [];
    }
  }

  if (baseFiles && baseFiles.length > 0) {
    for (const f of baseFiles) {
      const m = f.match(/_Part(\d+)(?:_|\.|$)/i);
      if (m) {
        const pNum = parseInt(m[1], 10);
        if (!partsMap.has(pNum)) {
          partsMap.set(pNum, {
            identifier: `${cleanBase}_Part${pNum}`,
            partNumber: pNum,
            shotsCount: 0,
            isComplete: false,
            shots: {}
          });
        }
      }
    }
  }

  // 2. Check dedicated part directories directly (e.g. 9788120309869_Part1..Part10) in O(1)
  if (fs.existsSync(parentDir)) {
    for (let pNum = 1; pNum <= 10; pNum++) {
      const partDirName = `${cleanBase}_Part${pNum}`;
      if (fs.existsSync(path.join(parentDir, partDirName))) {
        if (!partsMap.has(pNum)) {
          partsMap.set(pNum, {
            identifier: partDirName,
            partNumber: pNum,
            shotsCount: 0,
            isComplete: false,
            shots: {}
          });
        }
      } else if (pNum >= 4 && !partsMap.has(pNum)) {
        break;
      }
    }
  }

  for (const [pNum, partInfo] of partsMap.entries()) {
    const partFolder = getFolderForIdentifier(partInfo.identifier);
    const filesForPart = (partFolder === baseFolder && baseFiles) ? baseFiles : (await fs.readdir(partFolder).catch(() => []));
    let count = 0;
    for (let s = 1; s <= 7; s++) {
      const found = findShotFileInFolder(partFolder, s, partInfo.identifier, filesForPart);
      if (found) {
        count++;
        partInfo.shots[s] = `/proofs/${encodeURIComponent(cleanBase)}/${encodeURIComponent(found)}`;
      } else {
        partInfo.shots[s] = null;
      }
    }
    partInfo.shotsCount = count;
    partInfo.isComplete = count >= 7;
    const meta = readIsbnMetadata(partInfo.identifier);
    if (meta) partInfo.metadata = meta;
  }

  const parts = Array.from(partsMap.values());
  parts.sort((a, b) => a.partNumber - b.partNumber);
  return parts;
}

// Initialize ISBN verification session
app.post('/api/capture/init-isbn', async (req, res) => {
  try {
    const { isbn, client: reqClient, forceNewCopy, forceNewPart, targetPartNumber, partNumber: reqPartNumber, totalParts: reqTotalParts, targetIdentifier, lotNumber, boxNumber } = req.body;
    if (!isbn || !isbn.trim()) {
      return res.status(400).json({ error: 'ISBN is required' });
    }

    const targetClient = reqClient || config.activeClient;
    const validation = validateAndCleanBarcode(isbn, manifestData.items, targetClient);
    if (!validation.valid) {
      const statusCode = validation.clientMismatch ? 403 : 400;
      return res.status(statusCode).json({
        error: validation.error || `Invalid barcode format: "${isbn}"`,
        clientMismatch: Boolean(validation.clientMismatch),
        itemClient: validation.itemClient,
        isDoubleScan: Boolean(validation.isDoubleScan),
        isMerged: Boolean(validation.isMerged)
      });
    }

    const effectiveIsbn = validation.cleaned;
    const cleanBaseIsbn = sanitizeIsbn(effectiveIsbn);
    const baseIsbnOnly = getBaseIsbn(cleanBaseIsbn);

    // Universal manifest matching
    const manifestMatch = validation.manifestMatch || findManifestItem(cleanBaseIsbn, targetClient) || findManifestItem(effectiveIsbn, targetClient) || findManifestItem(baseIsbnOnly, targetClient);
    let isProcessable = true;
    let nonProcessableReason = '';

    if (manifestMatch) {
      isProcessable = manifestMatch.isProcessable;
      if (!isProcessable) {
        nonProcessableReason = manifestMatch.reason || 'Journal is marked as Not Processable in the imported manifest.';
      }
    } else if (manifestData.items && manifestData.items.length > 0) {
      return res.status(400).json({
        error: `ISBN/Barcode "${effectiveIsbn}" is not listed in the imported manifest. Verification session cannot be created.`
      });
    }

    const existingCopies = await findExistingCopies(baseIsbnOnly);
    const existingParts = await findExistingParts(baseIsbnOnly);

    let activeIdentifier = cleanBaseIsbn;
    let copyNumber = 1;
    let partNumber = null;
    let totalParts = reqTotalParts || (existingParts.length > 0 ? Math.max(existingParts.length, 3) : undefined);

    if (forceNewPart) {
      const maxPart = existingParts.reduce((max, p) => Math.max(max, p.partNumber), 0);
      const nextPartNum = Math.max(maxPart + 1, 2);
      activeIdentifier = `${baseIsbnOnly}_Part${nextPartNum}`;
      partNumber = nextPartNum;
    } else if (targetPartNumber !== undefined && targetPartNumber !== null) {
      activeIdentifier = `${baseIsbnOnly}_Part${targetPartNumber}`;
      partNumber = Number(targetPartNumber);
    } else if (reqPartNumber !== undefined && reqPartNumber !== null) {
      activeIdentifier = `${baseIsbnOnly}_Part${reqPartNumber}`;
      partNumber = Number(reqPartNumber);
    } else if (forceNewCopy) {
      const maxCopy = existingCopies.reduce((max, c) => Math.max(max, c.copyNumber), 0);
      const nextCopyNum = Math.max(maxCopy + 1, 2);
      activeIdentifier = `${baseIsbnOnly}_Copy${nextCopyNum}`;
      copyNumber = nextCopyNum;
    } else if (targetIdentifier) {
      activeIdentifier = sanitizeIsbn(targetIdentifier);
      const copyMatch = activeIdentifier.match(/_Copy(\d+)$/i);
      copyNumber = copyMatch ? parseInt(copyMatch[1], 10) : 1;
      const partMatch = activeIdentifier.match(/_Part(\d+)$/i);
      if (partMatch) {
        partNumber = parseInt(partMatch[1], 10);
      }
    } else if (existingParts.length > 0) {
      const incomplete = existingParts.find(p => !p.isComplete);
      const chosen = incomplete || existingParts[0];
      activeIdentifier = chosen.identifier;
      partNumber = chosen.partNumber;
    }

    if (partNumber === null) {
      partNumber = getPartNumber(activeIdentifier);
    }

    if (currentSession.activeIsbn && currentSession.activeIsbn !== activeIdentifier) {
      cleanupSingleEmptyProofFolder(currentSession.activeIsbn).catch(() => {});
    }

    const folderPath = getFolderForIdentifier(activeIdentifier);
    await fs.ensureDir(folderPath);
    const alreadyExists = fs.existsSync(folderPath);
    let metadata = alreadyExists ? readIsbnMetadata(activeIdentifier) : null;

    // Authoritative Lot & Box resolution: Manifest is ground truth; NEVER inherit currentSession from a different ISBN
    const isSameActiveIsbn = Boolean(currentSession.activeIsbn && currentSession.activeIsbn === activeIdentifier);
    const validReqLot = (lotNumber && !isUnassignedLot(lotNumber) && lotNumber !== 'Lot-1') ? lotNumber : '';
    const validReqBox = (boxNumber && canonicalizeBoxNumber(boxNumber)) ? boxNumber : '';

    const resolvedLot = (manifestMatch?.lotNumber && !isUnassignedLot(manifestMatch.lotNumber))
      ? manifestMatch.lotNumber
      : (validReqLot || (metadata?.lotNumber && !isUnassignedLot(metadata.lotNumber) ? metadata.lotNumber : '') || (isSameActiveIsbn && !isUnassignedLot(currentSession.lotNumber) ? currentSession.lotNumber : '') || 'Unassigned Lot');

    const resolvedBox = (manifestMatch?.boxNumber && canonicalizeBoxNumber(manifestMatch.boxNumber))
      ? manifestMatch.boxNumber
      : (validReqBox || (metadata?.boxNumber && canonicalizeBoxNumber(metadata.boxNumber) ? metadata.boxNumber : '') || (isSameActiveIsbn && canonicalizeBoxNumber(currentSession.boxNumber) ? currentSession.boxNumber : '') || '');

    let boxShots = getBoxShots(resolvedLot, resolvedBox);
    if (resolvedBox && (!boxShots.hasBoxShot || !boxShots.hasUnboxShot)) {
      const pulled = await pullSingleBoxShotsFromPeer(resolvedLot, resolvedBox);
      if (pulled) {
        boxShots = getBoxShots(resolvedLot, resolvedBox);
      }
    }

    // Detect if previously-inherited shots came from a mismatched Lot or Box and force-heal them
    const prevShot1Lot = metadata?.shots?.[1]?.inheritedFromLot || metadata?.lotNumber || '';
    const prevShot1Box = metadata?.shots?.[1]?.inheritedFromBoxNumber || metadata?.boxNumber || '';
    const prevShot2Lot = metadata?.shots?.[2]?.inheritedFromLot || metadata?.lotNumber || '';
    const prevShot2Box = metadata?.shots?.[2]?.inheritedFromBoxNumber || metadata?.boxNumber || '';
    const prevInheritedMismatch = Boolean(
      (metadata?.shots?.[1]?.inheritedFromBox && resolvedBox && !isMatchingLotAndBox(prevShot1Lot, prevShot1Box, resolvedLot, resolvedBox, { allowBothUnassigned: true })) ||
      (metadata?.shots?.[2]?.inheritedFromBox && resolvedBox && !isMatchingLotAndBox(prevShot2Lot, prevShot2Box, resolvedLot, resolvedBox, { allowBothUnassigned: true }))
    );

    // Automatically inherit Shot 1 (Box) & Shot 2 (Unbox) if captured for this exact (Lot, Box) (e.g. by PC 1)
    const { inherited1, inherited2 } = await applyBoxShotsToIsbn(activeIdentifier, resolvedLot, resolvedBox, folderPath, prevInheritedMismatch);
    if (inherited1 || inherited2) {
      metadata = readIsbnMetadata(activeIdentifier);
    }

    const folderFiles = await fs.readdir(folderPath).catch(() => []);
    const existingShots = {};
    let shotsFoundCount = 0;

    for (let s = 1; s <= 7; s++) {
      const foundFile = findShotFileInFolder(folderPath, s, activeIdentifier, folderFiles);
      if (alreadyExists && foundFile) {
        existingShots[s] = foundFile;
        shotsFoundCount++;
      }
    }

    // If local folder has missing shots, check S3 cache so operators can review/inspect S3 photos
    if (shotsFoundCount < 7) {
      for (const [, cache] of s3ExplorerCaches.entries()) {
        const s3Item = cache?.isbns?.get(activeIdentifier) || cache?.isbns?.get(baseIsbnOnly);
        if (s3Item && s3Item.files && s3Item.files.length > 0) {
          for (let s = 1; s <= 7; s++) {
            if (!existingShots[s]) {
              const s3Match = s3Item.files.find(f => {
                const fn = f.filename.toLowerCase();
                if (s === 1 && (fn.includes('box a') || fn.includes('box_a') || fn.endsWith('box.jpg') || fn.includes('_box.jpg'))) return true;
                if (s === 2 && (fn.includes('box b') || fn.includes('box_b') || fn.includes('unbox'))) return true;
                if (s === 3 && (fn.includes('front cover') || fn.includes('front_cover') || fn.includes('3_front'))) return true;
                if (s === 4 && (fn.includes('spine') || fn.includes('4_spine'))) return true;
                if (s === 5 && (fn.includes('title page') || fn.includes('title_page') || fn.includes('5_title'))) return true;
                if (s === 6 && (fn.includes('edition notice') || fn.includes('edition_notice') || fn.includes('6_edition') || fn.includes('front_matter'))) return true;
                if (s === 7 && (fn.includes('back cover') || fn.includes('back_cover') || fn.includes('7_back'))) return true;
                return false;
              });
              if (s3Match) {
                existingShots[s] = s3Match.filename;
                shotsFoundCount++;
              }
            }
          }
        }
      }
    }

    let metadataModified = false;

    // Self-healing: remove inherited shots if the file is corrupt/empty (< 1KB) or belongs to a mismatched Lot or Box
    if (!boxShots.hasBoxShot && metadata?.shots?.[1]?.inheritedFromBox) {
      const shot1Target = path.join(folderPath, getShotFilename(1, activeIdentifier));
      const isCorruptOrEmpty = !fs.existsSync(shot1Target) || fs.statSync(shot1Target).size < 1024;
      const recordedLot1 = metadata.shots[1].inheritedFromLot || metadata.lotNumber || '';
      const recordedBox1 = metadata.shots[1].inheritedFromBoxNumber || metadata.boxNumber || '';
      const isMismatchedLotOrBox = Boolean(
        resolvedBox &&
        ((recordedBox1 && !isMatchingBoxNumber(recordedBox1, resolvedBox)) ||
         (recordedLot1 && !isUnassignedLot(recordedLot1) && !isUnassignedLot(resolvedLot) && !isMatchingLotNumber(recordedLot1, resolvedLot)))
      );
      if (isCorruptOrEmpty || isMismatchedLotOrBox) {
        if (fs.existsSync(shot1Target)) {
          try { fs.removeSync(shot1Target); } catch (e) {}
        }
        delete existingShots[1];
        delete metadata.shots[1];
        metadataModified = true;
      }
    }

    if (!boxShots.hasUnboxShot && metadata?.shots?.[2]?.inheritedFromBox) {
      const shot2Target = path.join(folderPath, getShotFilename(2, activeIdentifier));
      const isCorruptOrEmpty = !fs.existsSync(shot2Target) || fs.statSync(shot2Target).size < 1024;
      const recordedLot2 = metadata.shots[2].inheritedFromLot || metadata.lotNumber || '';
      const recordedBox2 = metadata.shots[2].inheritedFromBoxNumber || metadata.boxNumber || '';
      const isMismatchedLotOrBox = Boolean(
        resolvedBox &&
        ((recordedBox2 && !isMatchingBoxNumber(recordedBox2, resolvedBox)) ||
         (recordedLot2 && !isUnassignedLot(recordedLot2) && !isUnassignedLot(resolvedLot) && !isMatchingLotNumber(recordedLot2, resolvedLot)))
      );
      if (isCorruptOrEmpty || isMismatchedLotOrBox) {
        if (fs.existsSync(shot2Target)) {
          try { fs.removeSync(shot2Target); } catch (e) {}
        }
        delete existingShots[2];
        delete metadata.shots[2];
        metadataModified = true;
      }
    }

    if (metadataModified && metadata) {
      metadata.updatedAt = new Date().toISOString();
      await saveIsbnMetadata(activeIdentifier, metadata);
    }

    // Recalculate shots found count after self-healing
    shotsFoundCount = 0;
    for (let s = 1; s <= 7; s++) {
      if (existingShots[s]) shotsFoundCount++;
    }

    // Fallback: If Shot 1 or Shot 2 were not yet in book folder, but box has them in _boxes/
    if (!existingShots[1] && boxShots.hasBoxShot) {
      existingShots[1] = 'shot_1_box_a.jpg';
      shotsFoundCount++;
    }
    if (!existingShots[2] && boxShots.hasUnboxShot) {
      existingShots[2] = 'shot_2_box_b.jpg';
      shotsFoundCount++;
    }

    // Determine initial capture step (first missing shot)
    let initialStep = 'CAPTURE_SHOT_1';
    for (let s = 1; s <= 7; s++) {
      if (!existingShots[s]) {
        initialStep = `CAPTURE_SHOT_${s}`;
        break;
      }
    }
    if (shotsFoundCount >= 7) {
      initialStep = 'COMPLETE';
    }

    const shotsState = {};
    for (let s = 1; s <= 7; s++) {
      if (existingShots[s]) {
        const isBoxFallback = existingShots[s].startsWith('shot_');
        shotsState[s] = {
          filename: existingShots[s],
          savedAt: metadata?.shots?.[s]?.savedAt || new Date().toISOString(),
          type: SHOT_DEFINITIONS[s].type,
          scope: SHOT_DEFINITIONS[s].scope,
          previewDataUrl: isBoxFallback && s === 1 && boxShots.boxShotUrl ? boxShots.boxShotUrl :
                          isBoxFallback && s === 2 && boxShots.unboxShotUrl ? boxShots.unboxShotUrl :
                          `/proofs/${encodeURIComponent(activeIdentifier)}/${encodeURIComponent(existingShots[s])}`,
          blurScore: metadata?.shots?.[s]?.blurScore
        };
      } else {
        shotsState[s] = null;
      }
    }

    currentSession = {
      activeIsbn: activeIdentifier,
      baseIsbn: baseIsbnOnly,
      lotNumber: resolvedLot,
      boxNumber: resolvedBox,
      currentStep: initialStep,
      shots: shotsState,
      metadata,
      bookDetails: metadata?.bookDetails || (manifestMatch?.title ? { 
        title: manifestMatch.title, 
        authors: manifestMatch.author || '',
        publisher: manifestMatch.publisher || '',
        publishYear: manifestMatch.publicationYear || '',
        printIssn: manifestMatch.printIssn || '',
        volume: manifestMatch.volume || '',
        issues: manifestMatch.issues || '',
        source: 'Manifest'
      } : null),
      copyNumber,
      partNumber: partNumber !== null ? partNumber : undefined,
      totalParts,
      existingParts,
      isProcessable
    };

    broadcastSession('ISBN_INITIALIZED', {
      isbn: activeIdentifier,
      baseIsbn: baseIsbnOnly,
      lotNumber: resolvedLot,
      boxNumber: resolvedBox,
      currentStep: initialStep,
      copyNumber,
      partNumber: partNumber !== null ? partNumber : undefined,
      totalParts,
      existingParts,
      isProcessable,
      nonProcessableReason,
      manifestMatch,
      boxShots
    });

    res.json({
      success: true,
      isbn: activeIdentifier,
      baseIsbn: baseIsbnOnly,
      lotNumber: resolvedLot,
      boxNumber: resolvedBox,
      currentStep: initialStep,
      copyNumber,
      partNumber: partNumber !== null ? partNumber : undefined,
      totalParts,
      hasParts: existingParts.length > 0,
      existingParts,
      folderPath,
      exists: alreadyExists,
      shotsCount: shotsFoundCount,
      existingShots,
      boxShots,
      metadata,
      bookDetails: currentSession.bookDetails,
      isProcessable,
      nonProcessableReason,
      manifestMatch,
      existingCopies,
      hasDuplicateCopies: existingCopies.length > 1 || (existingCopies.length === 1 && existingCopies[0].isComplete)
    });
  } catch (err) {
    console.error('Error initializing ISBN folder:', err);
    res.status(500).json({ error: 'Failed to initialize ISBN folder', details: err.message });
  }
});

// Convert standard single-book captures to multi-part (_Part1)
app.post('/api/capture/convert-to-parts', async (req, res) => {
  try {
    const { isbn, totalParts = 3 } = req.body;
    if (!isbn) return res.status(400).json({ error: 'ISBN is required' });

    const cleanIsbn = sanitizeIsbn(isbn);
    const baseIsbn = getBaseIsbn(cleanIsbn);
    const folderPath = getFolderForIdentifier(baseIsbn);

    // 1. Cancel pending S3 auto-upload for base ISBN
    s3SyncQueue.delete(baseIsbn);
    s3SyncQueue.delete(cleanIsbn);

    // 2. Rename local files to _Part1, and remove any leftover un-parted duplicate files
    if (fs.existsSync(folderPath)) {
      const files = await fs.readdir(folderPath);
      for (const f of files) {
        if (f.startsWith(`${baseIsbn}_`) && !/_Part\d+/i.test(f) && !/_Copy\d+/i.test(f) && /\.(jpe?g|png)$/i.test(f)) {
          const ext = path.extname(f);
          const baseWithoutExt = f.slice(0, -ext.length);
          const newName = `${baseWithoutExt}_Part1${ext}`;
          try {
            const oldPath = path.join(folderPath, f);
            const newPath = path.join(folderPath, newName);
            if (fs.existsSync(newPath)) {
              await fs.remove(oldPath);
            } else {
              await fs.rename(oldPath, newPath);
            }
          } catch (e) {
            console.warn('[convertToParts] Rename/cleanup failed:', e.message);
          }
        } else if (f.startsWith(`${baseIsbn}_Part1_`)) {
          // Backward compatibility: Rename legacy ISBN_Part1_front cover.jpg -> ISBN_front cover_Part1.jpg
          const ext = path.extname(f);
          const remainder = f.substring(`${baseIsbn}_Part1_`.length).slice(0, -ext.length);
          const newName = `${baseIsbn}_${remainder}_Part1${ext}`;
          try {
            await fs.rename(path.join(folderPath, f), path.join(folderPath, newName));
          } catch (e) {}
        }
      }
    }

    const oldMeta = readIsbnMetadata(baseIsbn);
    const part1Meta = oldMeta ? { ...oldMeta } : {};
    part1Meta.identifier = `${baseIsbn}_Part1`;
    part1Meta.isbn = baseIsbn;
    part1Meta.partNumber = 1;
    part1Meta.totalParts = totalParts;
    if (part1Meta.shots) {
      for (const s of Object.keys(part1Meta.shots)) {
        if (part1Meta.shots[s]?.filename) {
          const fn = part1Meta.shots[s].filename;
          const ext = path.extname(fn);
          if (fn.includes('_Part1_')) {
            const remainder = fn.substring(`${baseIsbn}_Part1_`.length).slice(0, -ext.length);
            part1Meta.shots[s].filename = `${baseIsbn}_${remainder}_Part1${ext}`;
          } else if (!fn.includes('_Part')) {
            const baseWithoutExt = fn.slice(0, -ext.length);
            part1Meta.shots[s].filename = `${baseWithoutExt}_Part1${ext}`;
          }
        }
      }
    }
    await saveIsbnMetadata(`${baseIsbn}_Part1`, part1Meta);

    // Clean base metadata so it doesn't appear as a completed single book
    if (oldMeta) {
      const cleanedBaseMeta = { ...oldMeta };
      delete cleanedBaseMeta.shots;
      cleanedBaseMeta.isComplete = false;
      cleanedBaseMeta.isMultiPart = true;
      cleanedBaseMeta.totalParts = totalParts;
      cleanedBaseMeta.updatedAt = new Date().toISOString();
      await saveIsbnMetadata(baseIsbn, cleanedBaseMeta);
    }

    // 3. Immediately clean up un-parted duplicate files on S3 if S3 is configured
    try {
      const itemClient = getItemClient(baseIsbn, part1Meta);
      const eff = getEffectiveS3Config({}, itemClient);
      if (eff.isConfigured) {
        const s3 = getS3Client(eff);
        const captureDate = getIsbnCaptureDate(baseIsbn, folderPath, part1Meta);
        let s3FolderPrefix = eff.s3Prefix || '';
        const resolvedLot = part1Meta?.lotNumber || '';
        if (/\{lot(?:number)?\}/i.test(s3FolderPrefix) && resolvedLot) {
          s3FolderPrefix = s3FolderPrefix.replace(/\{lot(?:number)?\}/gi, resolvedLot);
        }
        if (/\{date\}/i.test(s3FolderPrefix)) {
          s3FolderPrefix = s3FolderPrefix.replace(/\{date\}/gi, captureDate);
        } else if (/\/\d{4}-\d{2}-\d{2}\/$/.test(s3FolderPrefix)) {
          s3FolderPrefix = s3FolderPrefix.replace(/\/\d{4}-\d{2}-\d{2}\/$/, `/${captureDate}/`);
        } else {
          s3FolderPrefix = `${s3FolderPrefix}${captureDate}/`;
        }
        if (!s3FolderPrefix.endsWith('/')) s3FolderPrefix += '/';
        const s3BaseFolderKey = `${s3FolderPrefix}${baseIsbn}`;

        const listRes = await s3.send(new ListObjectsV2Command({
          Bucket: eff.s3Bucket,
          Prefix: `${s3BaseFolderKey}/`
        }));

        if (listRes.Contents && listRes.Contents.length > 0) {
          for (const obj of listRes.Contents) {
            const baseName = (obj.Key.split('/').pop() || '').toLowerCase();
            if (!/_part\d+/i.test(baseName) && (/\.(jpe?g|png)$/i.test(baseName) || baseName.includes('bak') || baseName.includes('backup') || baseName.endsWith('.tmp'))) {
              console.log(`[convertToParts] Deleting duplicate un-parted file from S3: ${obj.Key}`);
              await s3.send(new DeleteObjectCommand({
                Bucket: eff.s3Bucket,
                Key: obj.Key
              })).catch(() => {});
            }
          }
        }
      }
    } catch (s3CleanErr) {
      console.warn('[convertToParts] S3 un-parted duplicate cleanup warning:', s3CleanErr.message);
    }

    // 4. Enqueue Part 1 for immediate upload if complete
    if (part1Meta.isComplete || Object.keys(part1Meta.shots || {}).length >= 7) {
      enqueueS3Upload(`${baseIsbn}_Part1`, false, true);
    }

    const existingParts = await findExistingParts(baseIsbn);
    res.json({
      success: true,
      isbn: `${baseIsbn}_Part1`,
      baseIsbn,
      partNumber: 1,
      totalParts,
      existingParts
    });
  } catch (err) {
    console.error('[convertToParts] Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Remove an excess part from a multi-part book set (e.g., user accidentally added Part 5 when ISBN only has 4 parts)
app.post('/api/capture/remove-part', async (req, res) => {
  try {
    const { isbn, partNumber: rawPartNumber, totalParts: reqTotalParts } = req.body;
    if (!isbn) return res.status(400).json({ error: 'ISBN is required' });
    const partNumber = parseInt(String(rawPartNumber), 10);
    if (!Number.isInteger(partNumber) || partNumber < 2) {
      return res.status(400).json({ error: 'Only excess parts (Part 2 or higher) can be removed' });
    }

    const cleanIsbn = sanitizeIsbn(isbn);
    const baseIsbn = getBaseIsbn(cleanIsbn);
    const partIdentifier = `${baseIsbn}_Part${partNumber}`;
    const baseFolder = getFolderForIdentifier(baseIsbn);
    const partMeta = readIsbnMetadata(partIdentifier);
    const baseMeta = readIsbnMetadata(baseIsbn);

    // 1. Delete local image files belonging to this part in the base ISBN folder
    let deletedLocalFiles = 0;
    if (fs.existsSync(baseFolder)) {
      const files = await fs.readdir(baseFolder);
      for (const file of files) {
        if (getPartNumber(file) === partNumber) {
          await fs.remove(path.join(baseFolder, file));
          deletedLocalFiles++;
        }
      }
    }

    // Also remove any legacy separated part directory (e.g. ISBN_Part5/)
    const parentDir = path.dirname(baseFolder);
    const legacyPartDir = path.join(parentDir, partIdentifier);
    if (fs.existsSync(legacyPartDir)) {
      await fs.remove(legacyPartDir);
    }

    // 2. Delete metadata JSON for this part from all storage roots and remove from in-memory index
    const metaDirs = new Set();
    if (config.storagePath) metaDirs.add(path.join(config.storagePath, '.metadata'));
    if (config.clientProfiles) {
      for (const profile of Object.values(config.clientProfiles)) {
        if (profile?.storagePath) metaDirs.add(path.join(profile.storagePath, '.metadata'));
      }
    }
    for (const metaDir of metaDirs) {
      const metaFile = path.join(metaDir, `${partIdentifier}.json`);
      if (fs.existsSync(metaFile)) {
        await fs.remove(metaFile).catch(() => {});
      }
    }
    if (cachedMetadataIndex) {
      cachedMetadataIndex.delete(partIdentifier);
    }
    metadataIndexVersion++;
    if (typeof invalidateBoxesListResponseCache === 'function') {
      invalidateBoxesListResponseCache();
    }

    // 3. Best-effort cleanup of this part's files on S3 if S3 is configured
    try {
      const itemClient = getItemClient(baseIsbn, partMeta || baseMeta);
      const eff = getEffectiveS3Config({}, itemClient);
      if (eff.isConfigured) {
        const s3 = getS3Client(eff);
        const captureDate = getIsbnCaptureDate(baseIsbn, baseFolder, partMeta || baseMeta);
        let s3FolderPrefix = eff.s3Prefix || '';
        const resolvedLot = partMeta?.lotNumber || baseMeta?.lotNumber || '';
        if (/\{lot(?:number)?\}/i.test(s3FolderPrefix) && resolvedLot) {
          s3FolderPrefix = s3FolderPrefix.replace(/\{lot(?:number)?\}/gi, resolvedLot);
        }
        if (/\{date\}/i.test(s3FolderPrefix)) {
          s3FolderPrefix = s3FolderPrefix.replace(/\{date\}/gi, captureDate);
        } else if (/\/\d{4}-\d{2}-\d{2}\/$/.test(s3FolderPrefix)) {
          s3FolderPrefix = s3FolderPrefix.replace(/\/\d{4}-\d{2}-\d{2}\/$/, `/${captureDate}/`);
        } else {
          s3FolderPrefix = `${s3FolderPrefix}${captureDate}/`;
        }
        if (!s3FolderPrefix.endsWith('/')) s3FolderPrefix += '/';
        const s3BaseFolderKey = `${s3FolderPrefix}${baseIsbn}`;

        const listRes = await s3.send(new ListObjectsV2Command({
          Bucket: eff.s3Bucket,
          Prefix: `${s3BaseFolderKey}/`
        }));

        if (listRes.Contents && listRes.Contents.length > 0) {
          for (const obj of listRes.Contents) {
            const fileName = obj.Key.split('/').pop() || '';
            if (getPartNumber(fileName) === partNumber) {
              console.log(`[removePart] Deleting removed part file from S3: ${obj.Key}`);
              await s3.send(new DeleteObjectCommand({
                Bucket: eff.s3Bucket,
                Key: obj.Key
              })).catch(() => {});
            }
          }
        }
      }
    } catch (s3CleanErr) {
      console.warn('[removePart] S3 cleanup warning:', s3CleanErr.message);
    }

    // 4. Recalculate existing parts and updated totalParts
    const existingParts = await findExistingParts(baseIsbn);
    const maxRemainingPart = existingParts.reduce((max, p) => Math.max(max, p.partNumber), 1);
    const requestedTotal = Number(reqTotalParts);
    const newTotalParts = Number.isInteger(requestedTotal) && requestedTotal >= maxRemainingPart
      ? requestedTotal
      : Math.max(maxRemainingPart, partNumber - 1);

    // Update totalParts in base metadata and remaining parts' metadata
    if (baseMeta) {
      baseMeta.totalParts = newTotalParts;
      baseMeta.updatedAt = new Date().toISOString();
      await saveIsbnMetadata(baseIsbn, baseMeta);
    }
    for (const p of existingParts) {
      if (p.metadata) {
        p.metadata.totalParts = newTotalParts;
        p.metadata.updatedAt = new Date().toISOString();
        await saveIsbnMetadata(p.identifier, p.metadata);
      }
    }

    if (currentSession && getBaseIsbn(currentSession.activeIsbn) === baseIsbn) {
      currentSession.totalParts = newTotalParts;
      currentSession.existingParts = existingParts;
    }

    res.json({
      success: true,
      baseIsbn,
      removedPartNumber: partNumber,
      deletedLocalFiles,
      totalParts: newTotalParts,
      existingParts
    });
  } catch (err) {
    console.error('[removePart] Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Save a captured shot (1 through 7)
app.post('/api/capture/save-shot', async (req, res) => {
  try {
    const { 
      isbn, 
      shotNumber, 
      imageBase64, 
      operatorName, 
      bookDetails,
      lotNumber,
      boxNumber,
      blurScore
    } = req.body;

    if (!isbn || !shotNumber || !imageBase64) {
      return res.status(400).json({ error: 'Missing required parameters (isbn, shotNumber, imageBase64)' });
    }

    const sNum = parseInt(shotNumber, 10);
    if (sNum < 1 || sNum > 7) {
      return res.status(400).json({ error: 'Shot number must be between 1 and 7' });
    }

    const cleanIsbn = sanitizeIsbn(isbn);
    const baseIsbnOnly = getBaseIsbn(cleanIsbn);
    const copyNumber = getCopyNumber(cleanIsbn);
    const partNumber = getPartNumber(cleanIsbn);
    const totalParts = req.body.totalParts || currentSession?.totalParts;
    const folderPath = getFolderForIdentifier(cleanIsbn);
    await fs.ensureDir(folderPath);

    const shotDef = SHOT_DEFINITIONS[sNum];
    const filename = getShotFilename(sNum, cleanIsbn);
    const filePath = path.join(folderPath, filename);

    // Detect if this shot already exists (Retake scenario) and create backup for Undo capability
    const existingFilename = findShotFileInFolder(folderPath, sNum, cleanIsbn);
    let wasRetake = false;
    if (existingFilename && isValidImageFile(path.join(folderPath, existingFilename))) {
      wasRetake = true;
      try {
        // Store backup cleanly outside the photo folder in .metadata/backups
        const backupDir = path.join(getMetadataDir(), 'backups', cleanIsbn);
        await fs.ensureDir(backupDir);
        await fs.copy(path.join(folderPath, existingFilename), path.join(backupDir, `${sNum}_${filename}`));
      } catch (e) {}

      // If existing filename differs from the standard target filename, clean it up so no duplicate or previous file remains
      if (existingFilename !== filename) {
        try { await fs.remove(path.join(folderPath, existingFilename)); } catch (e) {}
      }
    }

    // Clean up any stray backup or bak files inside folderPath to keep directory 100% clean
    try {
      const folderFiles = await fs.readdir(folderPath);
      for (const f of folderFiles) {
        const lower = f.toLowerCase();
        if (lower.startsWith('.bak') || lower.startsWith('bak') || lower.includes('.bak') || lower.includes('bak.') || lower.includes('_bak')) {
          await fs.remove(path.join(folderPath, f)).catch(() => {});
        }
      }
    } catch (e) {}

    // Save image buffer to disk atomically (with brief EBUSY/EPERM retry on Windows)
    const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    const tmpFilePath = `${filePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await fs.writeFile(tmpFilePath, buffer);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.move(tmpFilePath, filePath, { overwrite: true });
        break;
      } catch (moveErr) {
        if ((moveErr.code === 'EBUSY' || moveErr.code === 'EPERM') && attempt < 3) {
          await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
          continue;
        }
        await fs.remove(tmpFilePath).catch(() => {});
        throw moveErr;
      }
    }

    // Universal manifest lookup for lot & box (manifest is authoritative; never bleed from a different active ISBN)
    const manifestLookupClient = (req.body.client && typeof req.body.client === 'string') ? req.body.client.trim() : null;
    const manifestMatchForShot = findManifestItem(baseIsbnOnly, manifestLookupClient) || findManifestItem(cleanIsbn, manifestLookupClient) || findManifestItem(isbn, manifestLookupClient);
    const isSameSessionIsbn = Boolean(currentSession.activeIsbn && currentSession.activeIsbn === cleanIsbn);
    const validShotLot = (lotNumber && !isUnassignedLot(lotNumber) && lotNumber !== 'Lot-1') ? lotNumber : '';
    const validShotBox = (boxNumber && canonicalizeBoxNumber(boxNumber)) ? boxNumber : '';

    const resolvedLot = (manifestMatchForShot?.lotNumber && !isUnassignedLot(manifestMatchForShot.lotNumber))
      ? manifestMatchForShot.lotNumber
      : (validShotLot || (isSameSessionIsbn && !isUnassignedLot(currentSession.lotNumber) ? currentSession.lotNumber : '') || 'Unassigned Lot');

    const resolvedBox = (manifestMatchForShot?.boxNumber && canonicalizeBoxNumber(manifestMatchForShot.boxNumber))
      ? manifestMatchForShot.boxNumber
      : (validShotBox || (isSameSessionIsbn && canonicalizeBoxNumber(currentSession.boxNumber) ? currentSession.boxNumber : '') || '');

    const callerStationName = (req.body.stationName && String(req.body.stationName).trim()) || config.watermarkStation || os.hostname();
    let metadata = readIsbnMetadata(cleanIsbn) || {
      identifier: cleanIsbn,
      isbn: baseIsbnOnly,
      copyNumber,
      partNumber: partNumber !== null ? partNumber : undefined,
      totalParts: totalParts || undefined,
      lotNumber: resolvedLot,
      boxNumber: resolvedBox,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      operator: operatorName || 'Inventory Operator',
      station: callerStationName,
      bookDetails: bookDetails || null,
      shots: {}
    };

    if (wasRetake && metadata.shots && metadata.shots[sNum]) {
      metadata._backups = metadata._backups || {};
      metadata._backups[sNum] = { ...metadata.shots[sNum] };
    }

    metadata.lotNumber = resolvedLot;
    metadata.boxNumber = resolvedBox;
    metadata.updatedAt = new Date().toISOString();
    if (operatorName && String(operatorName).trim()) {
      metadata.operator = String(operatorName).trim();
    }
    if (bookDetails) {
      metadata.bookDetails = { ...(metadata.bookDetails || {}), ...bookDetails };
    }

    metadata.shots = metadata.shots || {};
    metadata.shots[sNum] = {
      filename,
      sizeBytes: buffer.length,
      savedAt: new Date().toISOString(),
      type: shotDef.type,
      scope: shotDef.scope,
      blurScore: blurScore !== undefined ? blurScore : null,
      operator: operatorName && String(operatorName).trim() ? String(operatorName).trim() : (metadata.operator || 'Inventory Operator'),
      station: callerStationName
    };

    const totalShots = Object.keys(metadata.shots).length;
    metadata.isComplete = totalShots >= 7;

    await saveIsbnMetadata(cleanIsbn, metadata);

    const shotRelativeUrl = `/proofs/${encodeURIComponent(cleanIsbn)}/${encodeURIComponent(filename)}?t=${Date.now()}`;
    const newShotInfo = {
      filename,
      savedAt: new Date().toISOString(),
      type: shotDef.type,
      scope: shotDef.scope,
      previewDataUrl: shotRelativeUrl,
      blurScore
    };

    currentSession.shots[sNum] = newShotInfo;
    currentSession.metadata = metadata;
    if (bookDetails) currentSession.bookDetails = bookDetails;

    // Track in session undo history
    if (!currentSession.undoHistory) currentSession.undoHistory = [];
    currentSession.undoHistory.push({
      isbn: cleanIsbn,
      shotNumber: sNum,
      wasRetake,
      timestamp: Date.now()
    });

    // Calculate next step
    let nextStep = 'COMPLETE';
    for (let s = 1; s <= 7; s++) {
      if (!currentSession.shots[s]) {
        nextStep = `CAPTURE_SHOT_${s}`;
        break;
      }
    }
    currentSession.currentStep = nextStep;

    // If Shot 1 (Box) or Shot 2 (Unbox), save to box-level storage immediately before broadcasting
    const boxSavedAt = newShotInfo.savedAt;
    if ((sNum === 1 || sNum === 2) && resolvedBox) {
      const shotClient = (resolvedLot && !isUnassignedLot(resolvedLot))
        ? (isJaguarLot(resolvedLot, '', req.body.client) ? 'Jaguar' : 'Mustang')
        : (req.body.client || (isJaguarLot(resolvedLot) ? 'Jaguar' : 'Mustang'));
      await saveBoxShotToFile(resolvedLot, resolvedBox, sNum, buffer, blurScore, shotClient, callerStationName, boxSavedAt);
    }

    const boxShotsData = (resolvedBox) ? getBoxShots(resolvedLot, resolvedBox) : null;
    const resolvedBoxKey = (resolvedBox) ? getBoxKey(resolvedLot, resolvedBox) : null;

    broadcastSession('SHOT_SAVED', {
      isbn: cleanIsbn,
      shotNumber: sNum,
      shotInfo: newShotInfo,
      wasRetake,
      isComplete: totalShots >= 7,
      currentStep: nextStep,
      session: currentSession,
      lotNumber: resolvedLot,
      boxNumber: resolvedBox,
      boxKey: resolvedBoxKey,
      boxShots: boxShotsData
    });

    // In 'full_mirror' mode, replicate every individual book shot to peers.
    // In 'box_only' mode (Option 1 — recommended for 7 PCs), Shots 3-7 stay on the capturing PC and upload directly to S3,
    // while Shots 1 & 2 (Box A & Box B) are always broadcast via replicateBoxShotToPeer() below.
    if (!req.body.isReplication && config.peerSyncEnabled && config.peerSyncMode === 'full_mirror') {
      setImmediate(() => {
        replicateToPeer({
          isbn: cleanIsbn,
          shotNumber: sNum,
          imageBase64,
          operatorName,
          bookDetails,
          blurScore,
          metadata
        });
      });
    }

    if (sNum === 1 || sNum === 2) {
      broadcastSession('BOX_SHOT_SAVED', {
        lotNumber: resolvedLot,
        boxNumber: resolvedBox,
        boxKey: resolvedBoxKey,
        shotNumber: sNum,
        boxShots: boxShotsData,
        session: currentSession
      });

      if (resolvedBox) {
        const reqClientForBox = (resolvedLot && !isUnassignedLot(resolvedLot))
          ? (isJaguarLot(resolvedLot, '', req.body.client) ? 'Jaguar' : 'Mustang')
          : (req.body.client || (isJaguarLot(resolvedLot) ? 'Jaguar' : 'Mustang'));
        const isRep = Boolean(req.body.isReplication);
        setImmediate(async () => {
          try {
            if (!isRep && config.peerSyncEnabled) {
              replicateBoxShotToPeer({
                lotNumber: resolvedLot,
                boxNumber: resolvedBox,
                shotNumber: sNum,
                imageBase64,
                blurScore,
                client: reqClientForBox,
                sourceStation: getLocalStationName(),
                savedAt: boxSavedAt
              });
            }
            const matchingItems = getManifestItemsForBox(resolvedLot, resolvedBox);
            for (const item of matchingItems) {
              const itemClean = sanitizeIsbn(item.isbn);
              if (itemClean !== cleanIsbn) {
                const itemFolder = getFolderForIdentifier(itemClean);
                if (fs.existsSync(itemFolder)) {
                  await applyBoxShotsToIsbn(itemClean, resolvedLot, resolvedBox, itemFolder, true);
                  // If Shots 3–7 were already captured before Box A/B arrived, trigger immediate S3 upload on 7/7
                  let siblingShots = 0;
                  for (let ss = 1; ss <= 7; ss++) {
                    if (findShotFileInFolder(itemFolder, ss, itemClean)) siblingShots++;
                  }
                  if (siblingShots >= 7) {
                    const sibMeta = readIsbnMetadata(itemClean);
                    const sibClient = getItemClient(itemClean, sibMeta, itemFolder);
                    const sibEff = getEffectiveS3Config({}, sibClient);
                    if (sibEff.isConfigured && sibEff.s3Enabled) {
                      enqueueS3Upload(itemClean, false, true);
                    }
                  }
                }
              }
            }
          } catch (e) {}
        });
      }
    }

    if (config.autoOpenExplorer && totalShots >= 7) {
      if (process.platform === 'win32') {
        exec(`explorer.exe "${path.resolve(folderPath)}"`, () => {});
      }
    }

    // Automatic S3 Upload upon full verification completion (all required pictures captured)
    if (resolvedBox && (!findShotFileInFolder(folderPath, 1, cleanIsbn) || !findShotFileInFolder(folderPath, 2, cleanIsbn))) {
      await applyBoxShotsToIsbn(cleanIsbn, resolvedLot, resolvedBox, folderPath).catch(() => {});
      metadata = readIsbnMetadata(cleanIsbn) || metadata;
    }

    let actualShotsCount = 0;
    for (let s = 1; s <= 7; s++) {
      if (findShotFileInFolder(folderPath, s, cleanIsbn)) actualShotsCount++;
    }

    // Strict 7/7 completeness: only mark complete & auto-upload to S3 when all 7 shots (Box A, Box B, and Shots 3–7) exist
    const isVerificationComplete = actualShotsCount >= 7;

    if (isVerificationComplete && !metadata.isComplete) {
      metadata.isComplete = true;
      metadata.completedAt = new Date().toISOString();
      await saveIsbnMetadata(cleanIsbn, metadata);
    }

    const itemClient = getItemClient(cleanIsbn, metadata, folderPath);
    const itemEff = getEffectiveS3Config({}, itemClient);

    if (isVerificationComplete && itemEff.isConfigured && itemEff.s3Enabled) {
      console.log(`[S3 Auto-Upload] Verification capture 100% complete for ${cleanIsbn} [${itemClient}] (${actualShotsCount}/7 shots on disk). Directly sending all pictures to S3 (${itemEff.s3Bucket})...`);
      enqueueS3Upload(cleanIsbn, false, true);
    }

    const updatedParts = (partNumber !== null || (currentSession.existingParts && currentSession.existingParts.length > 0))
      ? await findExistingParts(baseIsbnOnly)
      : [];
    res.json({
      success: true,
      isbn: cleanIsbn,
      baseIsbn: baseIsbnOnly,
      partNumber: partNumber !== null ? partNumber : undefined,
      totalParts,
      existingParts: updatedParts,
      shotNumber: sNum,
      wasRetake,
      filename,
      filePath,
      relativeUrl: `/proofs/${encodeURIComponent(cleanIsbn)}/${filename}`,
      totalShotsSaved: actualShotsCount,
      isComplete: isVerificationComplete,
      currentStep: nextStep,
      metadata
    });
  } catch (err) {
    console.error('Error saving shot:', err);
    res.status(500).json({ error: 'Failed to save photo to disk', details: err.message });
  }
});

// Undo a captured or retaken shot (Reverts to previous image or cancels capture)
app.post('/api/capture/undo-shot', async (req, res) => {
  try {
    const { isbn, shotNumber } = req.body;
    const cleanIsbn = sanitizeIsbn(isbn || currentSession.activeIsbn);
    if (!cleanIsbn) {
      return res.status(400).json({ error: 'Active ISBN required for undo' });
    }

    const folderPath = getFolderForIdentifier(cleanIsbn);
    let metadata = readIsbnMetadata(cleanIsbn) || currentSession.metadata;

    let sNum = shotNumber ? parseInt(shotNumber, 10) : null;
    let lastHistoryItem = null;

    if (!sNum) {
      if (currentSession.undoHistory && currentSession.undoHistory.length > 0) {
        for (let i = currentSession.undoHistory.length - 1; i >= 0; i--) {
          if (currentSession.undoHistory[i].isbn === cleanIsbn) {
            lastHistoryItem = currentSession.undoHistory.splice(i, 1)[0];
            sNum = lastHistoryItem.shotNumber;
            break;
          }
        }
      }
    }

    if (!sNum && metadata?.shots) {
      const shotNums = Object.keys(metadata.shots).map(n => parseInt(n, 10)).filter(n => !isNaN(n));
      if (shotNums.length > 0) {
        sNum = Math.max(...shotNums);
      }
    }

    if (!sNum) {
      return res.status(400).json({ error: 'No shot available to undo for this journal' });
    }

    const shotDef = SHOT_DEFINITIONS[sNum];
    const shotFilename = getShotFilename(sNum, cleanIsbn);
    const targetFilePath = path.join(folderPath, shotFilename);
    const extBackupPath = path.join(getMetadataDir(), 'backups', cleanIsbn, `${sNum}_${shotFilename}`);
    const legacyBackupPath = path.join(folderPath, `.bak_${shotFilename}`);
    const backupPath = fs.existsSync(extBackupPath) ? extBackupPath : legacyBackupPath;

    let wasRetake = false;
    let restoredShotInfo = null;

    if (fs.existsSync(backupPath) && isValidImageFile(backupPath)) {
      // 1. Retake restore: Restore previous image from backup
      wasRetake = true;
      await fs.copy(backupPath, targetFilePath);
      await fs.remove(backupPath);

      const restoredMeta = metadata?._backups?.[sNum] || {
        filename: shotFilename,
        savedAt: new Date().toISOString(),
        type: shotDef?.type || `Shot ${sNum}`,
        scope: shotDef?.scope || 'book_level'
      };

      if (metadata) {
        metadata.shots = metadata.shots || {};
        metadata.shots[sNum] = restoredMeta;
        if (metadata._backups) delete metadata._backups[sNum];
        metadata.updatedAt = new Date().toISOString();
        const totalShots = Object.keys(metadata.shots).length;
        metadata.isComplete = totalShots >= 7;
        await saveIsbnMetadata(cleanIsbn, metadata);
      }

      restoredShotInfo = {
        filename: shotFilename,
        savedAt: new Date().toISOString(),
        type: shotDef?.type || `Shot ${sNum}`,
        scope: shotDef?.scope || 'book_level',
        previewDataUrl: `/proofs/${encodeURIComponent(cleanIsbn)}/${encodeURIComponent(shotFilename)}?t=${Date.now()}`
      };

      if (currentSession.shots) {
        currentSession.shots[sNum] = restoredShotInfo;
        currentSession.metadata = metadata;
      }
    } else {
      // 2. Accidental new capture undo: delete file and remove from metadata
      const foundFile = findShotFileInFolder(folderPath, sNum, cleanIsbn);
      if (foundFile) {
        const delPath = path.join(folderPath, foundFile);
        if (fs.existsSync(delPath)) await fs.remove(delPath);
      }
      if (fs.existsSync(targetFilePath)) {
        await fs.remove(targetFilePath);
      }

      if (metadata?.shots?.[sNum]) {
        delete metadata.shots[sNum];
        metadata.updatedAt = new Date().toISOString();
        const totalShots = Object.keys(metadata.shots).length;
        metadata.isComplete = totalShots >= 7;
        await saveIsbnMetadata(cleanIsbn, metadata);
      }

      if (currentSession.shots) {
        currentSession.shots[sNum] = null;
        currentSession.metadata = metadata;
      }
    }

    // Determine target step after undo
    let newStep = `CAPTURE_SHOT_${sNum}`;
    if (wasRetake) {
      let allFilled = true;
      for (let s = 1; s <= 7; s++) {
        if (!currentSession.shots?.[s]) {
          allFilled = false;
          newStep = `CAPTURE_SHOT_${s}`;
          break;
        }
      }
      if (allFilled) newStep = 'COMPLETE';
    }
    currentSession.currentStep = newStep;

    broadcastSession('SHOT_UNDO', {
      isbn: cleanIsbn,
      shotNumber: sNum,
      wasRetake,
      restoredShotInfo,
      currentStep: newStep,
      session: currentSession
    });

    res.json({
      success: true,
      restored: true,
      wasRetake,
      shotNumber: sNum,
      currentStep: newStep,
      shots: currentSession.shots,
      metadata,
      message: wasRetake 
        ? `Restored previous photo for Shot ${sNum} (${shotDef?.type || ''})` 
        : `Undid capture for Shot ${sNum} (${shotDef?.type || ''}). Ready to capture again.`
    });
  } catch (err) {
    console.error('Error undoing shot:', err);
    res.status(500).json({ error: 'Failed to undo shot', details: err.message });
  }
});

// Get all Boxes from manifest with Box & Unbox status and completion stats
app.get('/api/boxes/list', async (req, res) => {
  try {
    const isAll = req.query.all === 'true' || req.query.client === 'all';
    const includeItems = req.query.includeItems === 'true';
    const boxesOnly = req.query.boxesOnly === 'true';
    const targetClient = isAll ? null : (req.query.client || config.activeClient);

    // 1. Use fast persistent async _boxes index (0ms on cache hit, never blocks event loop)
    const idx = await getCachedDiskBoxesIndexAsync();

    // Fast path for LAN Peer Sync (?boxesOnly=true): returns only physical boxes with shots in <1ms
    if (boxesOnly) {
      const peerBoxes = [];
      for (const [entry, info] of idx.byExactKey.entries()) {
        const { entryLot, entryBox, boxShots } = info;
        if (!boxShots.hasBoxShot && !boxShots.hasUnboxShot) continue;
        const itemClient = isJaguarLot(entryLot) ? 'Jaguar' : 'Mustang';
        if (targetClient && itemClient.toLowerCase() !== targetClient.toLowerCase()) {
          continue;
        }
        peerBoxes.push({
          lotNumber: entryLot,
          boxNumber: entryBox,
          boxKey: entry,
          hasBoxShot: boxShots.hasBoxShot,
          hasUnboxShot: boxShots.hasUnboxShot,
          boxShotUrl: boxShots.boxShotUrl,
          unboxShotUrl: boxShots.unboxShotUrl,
          boxMeta: boxShots.boxMeta || null
        });
      }
      return res.json({ success: true, totalBoxes: peerBoxes.length, boxes: peerBoxes });
    }

    // 2. Fast persistent async metadata index for completed & cloud verified book counts
    const metaIndex = await getMetadataIndexAsync();

    // Return cached response immediately if nothing changed (0ms CPU on repeat UI polls)
    const cacheKey = `${targetClient || 'ALL'}|${includeItems ? '1' : '0'}`;
    const versionKey = `${manifestVersion}|${metadataIndexVersion}|${boxesIndexVersion}`;
    const cachedResp = cachedBoxesListResponses.get(cacheKey);
    if (cachedResp && cachedResp.versionKey === versionKey) {
      return res.json(cachedResp.payload);
    }

    const boxesMap = new Map();

    // 3. Group manifest items into boxes in pure memory (0 disk calls per item)
    if (manifestData.items && manifestData.items.length > 0) {
      for (const item of manifestData.items) {
        const itemClient = item.client || (isJaguarLot(item.lotNumber, item.project) ? 'Jaguar' : 'Mustang');
        if (targetClient && itemClient.toLowerCase() !== targetClient.toLowerCase()) {
          continue;
        }
        const lot = item.lotNumber || 'Unassigned';
        const box = item.boxNumber || 'Unassigned';
        const key = getBoxKey(lot, box);
        if (!key) continue;

        let b = boxesMap.get(key);
        if (!b) {
          const boxShots = getBoxShots(lot, box);
          b = {
            lotNumber: lot,
            boxNumber: box,
            boxKey: key,
            totalBooks: 0,
            completedBooks: 0,
            s3VerifiedBooks: 0,
            isS3FullyVerified: false,
            s3VerifiedPercent: 0,
            hasBoxShot: boxShots.hasBoxShot,
            hasUnboxShot: boxShots.hasUnboxShot,
            boxShotUrl: boxShots.boxShotUrl,
            unboxShotUrl: boxShots.unboxShotUrl,
            boxMeta: boxShots.boxMeta || null,
            sampleIsbn: item.isbn
          };
          if (includeItems) b.items = [];
          boxesMap.set(key, b);
        }

        b.totalBooks++;
        const cleanIsbn = sanitizeIsbn(item.isbn);
        const meta = cleanIsbn ? (metaIndex.get(cleanIsbn) || metaIndex.get(getBaseIsbn(cleanIsbn))) : null;
        if (meta) {
          if (meta.isComplete) b.completedBooks++;
          if (meta.cloudVerified) b.s3VerifiedBooks++;
        }
        if (includeItems) b.items.push(item);
      }
    }

    // 4. Also include any physical boxes stored on disk that weren't in the manifest
    for (const [entry, info] of idx.byExactKey.entries()) {
      if (!boxesMap.has(entry)) {
        const { entryLot, entryBox, boxShots } = info;
        const itemClient = isJaguarLot(entryLot) ? 'Jaguar' : 'Mustang';
        if (targetClient && itemClient.toLowerCase() !== targetClient.toLowerCase()) {
          continue;
        }
        const b = {
          lotNumber: entryLot,
          boxNumber: entryBox,
          boxKey: entry,
          totalBooks: 0,
          completedBooks: 0,
          s3VerifiedBooks: 0,
          isS3FullyVerified: false,
          s3VerifiedPercent: 0,
          hasBoxShot: boxShots.hasBoxShot,
          hasUnboxShot: boxShots.hasUnboxShot,
          boxShotUrl: boxShots.boxShotUrl,
          unboxShotUrl: boxShots.unboxShotUrl,
          boxMeta: boxShots.boxMeta || null,
          sampleIsbn: `BOX_${entryBox}`
        };
        if (includeItems) b.items = [];
        boxesMap.set(entry, b);
      }
    }

    // 5. Finalize box-level cloud verification status
    for (const b of boxesMap.values()) {
      b.isS3FullyVerified = Boolean(
        b.totalBooks > 0 &&
        b.s3VerifiedBooks >= b.totalBooks &&
        b.hasBoxShot &&
        b.hasUnboxShot
      );
      b.s3VerifiedPercent = b.totalBooks > 0 ? Math.round((b.s3VerifiedBooks / b.totalBooks) * 100) : 0;
    }

    const boxes = Array.from(boxesMap.values());
    const payload = { success: true, totalBoxes: boxes.length, boxes };
    if (!includeItems) {
      cachedBoxesListResponses.set(cacheKey, { versionKey, payload });
    }
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Initialize a Box session (PC 1: Receiving / Box Level)
app.post('/api/capture/init-box', async (req, res) => {
  try {
    const { lotNumber, boxNumber } = req.body;
    if (!boxNumber) {
      return res.status(400).json({ error: 'Box number is required' });
    }

    const resolvedLot = lotNumber || 'Unassigned';
    let boxShots = getBoxShots(resolvedLot, boxNumber);

    // If box shots are missing locally, attempt fast single-box fetch from peer PC (with circuit breaker)
    if (!boxShots.hasBoxShot || !boxShots.hasUnboxShot) {
      const pulled = await pullSingleBoxShotsFromPeer(resolvedLot, boxNumber);
      if (pulled) {
        boxShots = getBoxShots(resolvedLot, boxNumber);
      }
    }

    const boxBooks = getManifestItemsForBox(resolvedLot, boxNumber);
    const sampleIsbn = boxBooks.length > 0 ? boxBooks[0].isbn : `BOX_${sanitizeIsbn(boxNumber)}`;

    const shotsState = {
      1: boxShots.hasBoxShot ? {
        filename: 'shot_1_box_a.jpg',
        savedAt: boxShots.boxMeta?.shots?.[1]?.savedAt || new Date().toISOString(),
        type: SHOT_DEFINITIONS[1].type,
        scope: SHOT_DEFINITIONS[1].scope,
        previewDataUrl: boxShots.boxShotUrl
      } : null,
      2: boxShots.hasUnboxShot ? {
        filename: 'shot_2_box_b.jpg',
        savedAt: boxShots.boxMeta?.shots?.[2]?.savedAt || new Date().toISOString(),
        type: SHOT_DEFINITIONS[2].type,
        scope: SHOT_DEFINITIONS[2].scope,
        previewDataUrl: boxShots.unboxShotUrl
      } : null,
      3: null, 4: null, 5: null, 6: null, 7: null
    };

    let initialStep = 'CAPTURE_SHOT_1';
    if (boxShots.hasBoxShot && !boxShots.hasUnboxShot) {
      initialStep = 'CAPTURE_SHOT_2';
    } else if (boxShots.hasBoxShot && boxShots.hasUnboxShot) {
      initialStep = 'CAPTURE_SHOT_3';
    }

    const boxSummary = {
      lotNumber: resolvedLot,
      boxNumber: String(boxNumber),
      totalBooks: boxBooks.length,
      hasBoxShot: boxShots.hasBoxShot,
      hasUnboxShot: boxShots.hasUnboxShot,
      boxShotUrl: boxShots.boxShotUrl,
      unboxShotUrl: boxShots.unboxShotUrl,
      books: boxBooks
    };

    currentSession = {
      activeIsbn: sampleIsbn,
      baseIsbn: sampleIsbn,
      lotNumber: resolvedLot,
      boxNumber: String(boxNumber),
      currentStep: initialStep,
      shots: shotsState,
      metadata: {
        lotNumber: resolvedLot,
        boxNumber: String(boxNumber),
        shots: boxShots.boxMeta?.shots || {}
      },
      bookDetails: boxBooks.length > 0 ? {
        title: `Box ${boxNumber} (${boxBooks.length} Journals in Manifest)`,
        authors: `Lot: ${resolvedLot}`
      } : {
        title: `Box ${boxNumber}`,
        authors: `Lot: ${resolvedLot}`
      },
      copyNumber: 1,
      isProcessable: true,
      boxSummary
    };

    broadcastSession('BOX_INITIALIZED', {
      lotNumber: resolvedLot,
      boxNumber: String(boxNumber),
      currentStep: initialStep,
      boxSummary
    });

    res.json({
      success: true,
      lotNumber: resolvedLot,
      boxNumber: String(boxNumber),
      sampleIsbn,
      currentStep: initialStep,
      shots: shotsState,
      boxSummary
    });
  } catch (err) {
    console.error('Error in init-box:', err);
    res.status(500).json({ error: 'Failed to initialize box session', details: err.message });
  }
});

// Save Shot 1 (Box) or Shot 2 (Unbox) directly for a specific Box (Box Station: PC 1 & PC 2)
app.post('/api/boxes/save-shot', async (req, res) => {
  try {
    const { lotNumber, boxNumber, shotNumber, imageBase64, blurScore, client, sourceStation: reqSourceStation } = req.body;
    const sNum = parseInt(shotNumber, 10);
    if (!boxNumber || !imageBase64 || (sNum !== 1 && sNum !== 2)) {
      return res.status(400).json({ error: 'Valid boxNumber, shotNumber (1 or 2), and base64 image required' });
    }

    const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    const targetClient = (lotNumber && !isUnassignedLot(lotNumber))
      ? (isJaguarLot(lotNumber, '', client) ? 'Jaguar' : 'Mustang')
      : (client || (isJaguarLot(lotNumber) ? 'Jaguar' : 'Mustang'));
    const sourceStation = (reqSourceStation && String(reqSourceStation).trim()) || getLocalStationName();
    const boxSavedAt = new Date().toISOString();

    const filename = await saveBoxShotToFile(lotNumber, boxNumber, sNum, buffer, blurScore, targetClient, sourceStation, boxSavedAt);
    const boxShots = getBoxShots(lotNumber, boxNumber);

    broadcastSession('BOX_SHOT_SAVED', {
      lotNumber,
      boxNumber,
      boxKey: getBoxKey(lotNumber, boxNumber),
      shotNumber: sNum,
      boxShots
    });

    const isRep = Boolean(req.body.isReplication);
    setImmediate(async () => {
      try {
        if (!isRep && config.peerSyncEnabled) {
          replicateBoxShotToPeer({
            lotNumber,
            boxNumber,
            shotNumber: sNum,
            imageBase64,
            blurScore,
            client: targetClient,
            sourceStation,
            savedAt: boxSavedAt
          });
        }
        const matchingItems = getManifestItemsForBox(lotNumber, boxNumber);
        for (const item of matchingItems) {
          const itemClean = sanitizeIsbn(item.isbn);
          const itemFolder = getFolderForIdentifier(itemClean);
          if (fs.existsSync(itemFolder)) {
            await applyBoxShotsToIsbn(itemClean, lotNumber, boxNumber, itemFolder, true);
          }
        }
      } catch (e) {}
    });

    res.json({
      success: true,
      lotNumber,
      boxNumber,
      shotNumber: sNum,
      filename,
      boxShots
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Synchronize all available box shots from Box Source PCs (PC 1 & PC 2) first; fall back to relay peers only if no Box PC responded
let isSyncingFromPeer = false;
async function syncAllBoxShotsFromPeer() {
  if (!config.peerSyncEnabled) return 0;
  const primaryPeers = getPrimaryBoxSourcePeers().filter(addr => isPeerAvailable(addr));
  const fallbackPeers = getFallbackRelayPeers().filter(addr => isPeerAvailable(addr));
  if (primaryPeers.length === 0 && fallbackPeers.length === 0) return 0;
  if (isSyncingFromPeer) return 0;
  isSyncingFromPeer = true;

  let totalSyncedCount = 0;
  const isLocalBoxStation = config.stationRole === 'box_level' || config.stationRole === 'all_in_one' || config.stationRole === 'box_spine';
  try {
    const localDiskIdx = await getCachedDiskBoxesIndexAsync();

    const syncFromPeerList = async (peerList) => {
      if (peerList.length === 0) return { responded: 0, synced: 0 };
      let responded = 0;
      let synced = 0;
      const peerResults = await Promise.allSettled(
        peerList.map(async (peerAddr) => {
          try {
            const peerUrl = `http://${peerAddr}/api/boxes/list?all=true&boxesOnly=true`;
            const res = await fetch(peerUrl, {
              headers: getLocalHeadersForPeer(),
              signal: AbortSignal.timeout(8000)
            }).catch(() => null);
            if (!res) {
              markPeerFailure(peerAddr);
              return { ok: false, count: 0 };
            }
            markPeerSuccess(peerAddr);
            if (!res.ok) return { ok: false, count: 0 };

            const data = await res.json().catch(() => null);
            const peerBoxes = (data?.boxes || []).filter(b => b.hasBoxShot || b.hasUnboxShot);
            if (peerBoxes.length === 0) return { ok: true, count: 0 };

            const peerEntry = peerRegistry.get(peerAddr);
            const isPeerBoxStation = peerEntry?.stationRole !== 'book_level';
            // Box Stations (PC 1 & PC 2) never allow a book_level relay peer to overwrite existing local captures
            const allowOverwriteNewer = !isLocalBoxStation || isPeerBoxStation;
            let syncedCount = 0;
            let processedIdx = 0;
            for (const b of peerBoxes) {
              processedIdx++;
              if (processedIdx % 50 === 0) {
                await new Promise(r => setImmediate(r));
              }
              if (!b.boxNumber || !canonicalizeBoxNumber(b.boxNumber)) continue;
              const canonicalKey = getBoxKey(b.lotNumber, b.boxNumber);
              if (!canonicalKey) continue;

              // Fast 0-disk-I/O check against in-memory local box index
              const localRec = localDiskIdx.byExactKey.get(canonicalKey);
              const localShots = localRec?.boxShots || null;
              const localMeta = localShots?.boxMeta || null;

              const peerSavedAt1 = b.boxMeta?.shots?.[1]?.savedAt;
              const localSavedAt1 = localMeta?.shots?.[1]?.savedAt;
              const isNewer1 = Boolean(
                allowOverwriteNewer &&
                parseTimestampMs(peerSavedAt1) > 0 &&
                parseTimestampMs(localSavedAt1) > 0 &&
                parseTimestampMs(peerSavedAt1) > parseTimestampMs(localSavedAt1) + 1000
              );
              const needShot1 = Boolean(
                b.hasBoxShot &&
                b.boxShotUrl &&
                doesBoxUrlMatchLotAndBox(b.boxShotUrl, b.lotNumber, b.boxNumber, { allowBothUnassigned: true }) &&
                (!localShots?.hasBoxShot || isNewer1)
              );

              const peerSavedAt2 = b.boxMeta?.shots?.[2]?.savedAt;
              const localSavedAt2 = localMeta?.shots?.[2]?.savedAt;
              const isNewer2 = Boolean(
                allowOverwriteNewer &&
                parseTimestampMs(peerSavedAt2) > 0 &&
                parseTimestampMs(localSavedAt2) > 0 &&
                parseTimestampMs(peerSavedAt2) > parseTimestampMs(localSavedAt2) + 1000
              );
              const needShot2 = Boolean(
                b.hasUnboxShot &&
                b.unboxShotUrl &&
                doesBoxUrlMatchLotAndBox(b.unboxShotUrl, b.lotNumber, b.boxNumber, { allowBothUnassigned: true }) &&
                (!localShots?.hasUnboxShot || isNewer2)
              );

              if (!needShot1 && !needShot2) continue;

              const isJag = isJaguarLot(b.lotNumber);
              const targetClient = isJag ? 'Jaguar' : 'Mustang';
              const targetStorage = config.clientProfiles?.[targetClient]?.storagePath || config.storagePath;
              const boxDir = path.join(targetStorage, '_boxes', canonicalKey);
              const metaPath = path.join(boxDir, 'box_meta.json');

              let boxUpdated = false;
              let updatedShot1Meta = null;
              let updatedShot2Meta = null;

              if (needShot1) {
                const shot1Target = path.join(boxDir, 'shot_1_box_a.jpg');
                const s1Res = await fetch(`http://${peerAddr}${b.boxShotUrl}`, {
                  headers: getLocalHeadersForPeer(),
                  signal: AbortSignal.timeout(6000)
                }).catch(() => null);
                if (s1Res && s1Res.ok) {
                  const bBuf1 = Buffer.from(await s1Res.arrayBuffer());
                  if (bBuf1.length > 1024) {
                    await writeBufferAtomically(shot1Target, bBuf1);
                    updatedShot1Meta = b.boxMeta?.shots?.[1] || {
                      filename: 'shot_1_box_a.jpg',
                      savedAt: peerSavedAt1 || new Date().toISOString(),
                      type: 'Box A',
                      sourceStation: b.boxMeta?.sourceStation || peerEntry?.stationName || peerAddr.split(':')[0]
                    };
                    syncedCount++;
                    boxUpdated = true;
                  }
                }
              }

              if (needShot2) {
                const shot2Target = path.join(boxDir, 'shot_2_box_b.jpg');
                const s2Res = await fetch(`http://${peerAddr}${b.unboxShotUrl}`, {
                  headers: getLocalHeadersForPeer(),
                  signal: AbortSignal.timeout(6000)
                }).catch(() => null);
                if (s2Res && s2Res.ok) {
                  const bBuf2 = Buffer.from(await s2Res.arrayBuffer());
                  if (bBuf2.length > 1024) {
                    await writeBufferAtomically(shot2Target, bBuf2);
                    updatedShot2Meta = b.boxMeta?.shots?.[2] || {
                      filename: 'shot_2_box_b.jpg',
                      savedAt: peerSavedAt2 || new Date().toISOString(),
                      type: 'Box B',
                      sourceStation: b.boxMeta?.sourceStation || peerEntry?.stationName || peerAddr.split(':')[0]
                    };
                    syncedCount++;
                    boxUpdated = true;
                  }
                }
              }

              // If local box shots were updated, update box_meta.json, notify UI, and propagate to local journals in this exact (Lot, Box)
              if (boxUpdated) {
                const mergedShots = { ...(localMeta?.shots || {}), ...(b.boxMeta?.shots || {}) };
                if (updatedShot1Meta) mergedShots[1] = updatedShot1Meta;
                if (updatedShot2Meta) mergedShots[2] = updatedShot2Meta;
                const mergedMeta = {
                  ...(localMeta || {}),
                  ...(b.boxMeta || {}),
                  lotNumber: isUnassignedLot(b.lotNumber) ? 'Unassigned' : String(b.lotNumber).trim(),
                  boxNumber: String(b.boxNumber),
                  sourceStation: b.boxMeta?.sourceStation || peerEntry?.stationName || peerAddr.split(':')[0],
                  shots: mergedShots
                };
                try { await fs.writeJson(metaPath, mergedMeta, { spaces: 2 }); } catch (e) {}
                updateBoxInDiskCache(b.lotNumber, b.boxNumber, boxDir);
                const matchingItems = getManifestItemsForBox(b.lotNumber, b.boxNumber);
                for (const item of matchingItems) {
                  const itemClean = sanitizeIsbn(item.isbn);
                  const itemFolder = getFolderForIdentifier(itemClean);
                  if (fs.existsSync(itemFolder)) {
                    await applyBoxShotsToIsbn(itemClean, b.lotNumber, b.boxNumber, itemFolder, true);
                  }
                }
                const updatedBoxShots = getBoxShots(b.lotNumber, b.boxNumber);
                broadcastSession('BOX_SHOT_SAVED', {
                  lotNumber: b.lotNumber,
                  boxNumber: b.boxNumber,
                  boxKey: canonicalKey,
                  boxShots: updatedBoxShots
                });
              }
            }

            return { ok: true, count: syncedCount };
          } catch (e) {
            return { ok: false, count: 0 };
          }
        })
      );

      for (const r of peerResults) {
        if (r.status === 'fulfilled' && r.value) {
          if (r.value.ok) responded++;
          synced += r.value.count || 0;
        }
      }
      return { responded, synced };
    };

    const primaryRes = await syncFromPeerList(primaryPeers);
    totalSyncedCount += primaryRes.synced;

    // Only hit book_level relay peers when no primary Box Station responded (prevents wasted LAN traffic on 7 PCs)
    if (primaryRes.responded === 0 && fallbackPeers.length > 0) {
      const fallbackRes = await syncFromPeerList(fallbackPeers);
      totalSyncedCount += fallbackRes.synced;
    }

    if (totalSyncedCount > 0) {
      console.log(`[PeerSync] Automatically synchronized ${totalSyncedCount} new box shot(s) from peer(s)`);
      broadcastSession('PEER_BOXES_SYNCED', { count: totalSyncedCount });
    }
    return totalSyncedCount;
  } finally {
    isSyncingFromPeer = false;
  }
}

// Undo Shot 1 (Box A) or Shot 2 (Box B) for Box-level capture
app.post('/api/boxes/undo-shot', async (req, res) => {
  try {
    const { lotNumber, boxNumber, shotNumber } = req.body;
    const sNum = parseInt(shotNumber, 10);
    if (!boxNumber || (sNum !== 1 && sNum !== 2)) {
      return res.status(400).json({ error: 'Valid boxNumber and shotNumber (1 or 2) required' });
    }

    // Protect PC 1 & PC 2 Box A/B shots: never let a book_level station (PC 3-7) delete box-level captures
    const senderRole = typeof req.headers['x-peer-role'] === 'string' ? req.headers['x-peer-role'].trim() : '';
    const callerRole = (req.body.stationRole && String(req.body.stationRole).trim()) || senderRole || config.stationRole;
    const isLocalBoxStation = config.stationRole === 'box_level' || config.stationRole === 'all_in_one' || config.stationRole === 'box_spine';
    const isCallerBoxStation = callerRole === 'box_level' || callerRole === 'all_in_one' || callerRole === 'box_spine';
    if (req.body.isReplication && isLocalBoxStation && senderRole === 'book_level') {
      return res.json({ success: true, ignored: true, reason: 'Protected Box A/B shots on Box Station' });
    }
    if (!req.body.isReplication && !isCallerBoxStation) {
      return res.status(403).json({ error: 'Only Box Stations (PC 1 / PC 2) can delete Box A/B shots.' });
    }

    const key = getBoxKey(lotNumber, boxNumber);
    if (!key) return res.status(400).json({ error: 'Invalid lot and box' });
    const targetBoxDir = findBoxStorageDir(lotNumber, boxNumber) || path.join(config.storagePath, '_boxes', key);
    const filename = sNum === 1 ? 'shot_1_box_a.jpg' : 'shot_2_box_b.jpg';
    const filePath = path.join(targetBoxDir, filename);
    const extBackupPath = path.join(getMetadataDir(), 'backups', '_boxes', key, filename);
    const legacyBackupPath = path.join(targetBoxDir, `.bak_${filename}`);
    const backupPath = fs.existsSync(extBackupPath) ? extBackupPath : legacyBackupPath;

    const metaPath = path.join(targetBoxDir, 'box_meta.json');
    let meta = fs.existsSync(metaPath) ? fs.readJsonSync(metaPath) : null;

    let wasRetake = false;

    if (fs.existsSync(backupPath) && isValidImageFile(backupPath)) {
      wasRetake = true;
      await fs.copy(backupPath, filePath);
      await fs.remove(backupPath);
      if (meta && meta._backups && meta._backups[sNum]) {
        meta.shots = meta.shots || {};
        meta.shots[sNum] = meta._backups[sNum];
        delete meta._backups[sNum];
        await fs.writeJson(metaPath, meta, { spaces: 2 });
      }
    } else {
      for (const bDir of getAllCandidateBoxesDirs()) {
        const candFile = path.join(bDir, key, filename);
        if (fs.existsSync(candFile)) {
          await fs.remove(candFile).catch(() => {});
        }
      }
      if (fs.existsSync(filePath)) {
        await fs.remove(filePath).catch(() => {});
      }
      if (meta && meta.shots && meta.shots[sNum]) {
        delete meta.shots[sNum];
        await fs.writeJson(metaPath, meta, { spaces: 2 });
      }

      // Clean up inherited copies from matching books in background
      setImmediate(() => {
        try {
          const matchingItems = getManifestItemsForBox(lotNumber, boxNumber);
          for (const item of matchingItems) {
            const itemClean = sanitizeIsbn(item.isbn);
            const itemFolder = getFolderForIdentifier(itemClean);
            if (!fs.existsSync(itemFolder)) continue;
            const itemShotFile = findShotFileInFolder(itemFolder, sNum, itemClean);
            const itemMeta = readIsbnMetadata(itemClean);
            if (itemMeta?.shots?.[sNum]?.inheritedFromBox && itemShotFile) {
              try {
                fs.removeSync(path.join(itemFolder, itemShotFile));
                delete itemMeta.shots[sNum];
                saveIsbnMetadata(itemClean, itemMeta);
              } catch (e) {}
            }
          }
        } catch (e) {}
      });
    }

    updateBoxInDiskCache(lotNumber, boxNumber, targetBoxDir);
    const boxShots = getBoxShots(lotNumber, boxNumber);

    broadcastSession('BOX_SHOT_SAVED', {
      lotNumber,
      boxNumber,
      boxKey: key,
      shotNumber: sNum,
      wasRetake,
      boxShots
    });

    if (!req.body.isReplication && config.peerSyncEnabled) {
      setImmediate(async () => {
        for (const peerAddr of getAllTargetPeers()) {
          try {
            await fetch(`http://${peerAddr}/api/boxes/undo-shot`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...getLocalHeadersForPeer() },
              body: JSON.stringify({ lotNumber, boxNumber, shotNumber: sNum, isReplication: true }),
              signal: AbortSignal.timeout(4000)
            });
          } catch (e) {}
        }
      });
    }

    res.json({
      success: true,
      restored: true,
      wasRetake,
      lotNumber,
      boxNumber,
      shotNumber: sNum,
      boxShots,
      message: wasRetake ? `Restored previous photo for Box Shot ${sNum}` : `Undid Box Shot ${sNum}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Asynchronous parallel peer replication helpers (supports 7+ workstations without stalling on offline peers)
async function replicateToPeer(shotData) {
  if (!config.peerSyncEnabled) return;
  const peers = getAllTargetPeers().filter(addr => isPeerAvailable(addr));
  if (peers.length === 0) return;

  await Promise.allSettled(
    peers.map(async (peerAddr) => {
      try {
        const peerUrl = `http://${peerAddr}/api/sync/receive-shot`;
        const res = await fetch(peerUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getLocalHeadersForPeer() },
          body: JSON.stringify({ ...shotData, isReplication: true }),
          signal: AbortSignal.timeout(12000)
        });
        if (res.ok) {
          markPeerSuccess(peerAddr);
        } else {
          console.warn(`[PeerSync] Replicating to ${peerUrl} status: ${res.status}`);
        }
      } catch (err) {
        markPeerFailure(peerAddr);
        console.warn(`[PeerSync] Could not replicate shot to peer ${peerAddr}:`, err.message);
      }
    })
  );
}

async function replicateBoxShotToPeer(boxShotData) {
  if (!config.peerSyncEnabled) return;
  const isJag = isJaguarLot(boxShotData.lotNumber);
  const client = boxShotData.client || (isJag ? 'Jaguar' : 'Mustang');
  const sourceStation = boxShotData.sourceStation || getLocalStationName();
  const peers = getAllTargetPeers().filter(addr => isPeerAvailable(addr));
  if (peers.length === 0) return;

  // Broadcast Box A & Box B simultaneously to all Book PCs (PC 3-7) and peer Box PC (PC 1/PC 2)
  await Promise.allSettled(
    peers.map(async (peerAddr) => {
      try {
        const peerUrl = `http://${peerAddr}/api/sync/receive-box-shot`;
        const res = await fetch(peerUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getLocalHeadersForPeer() },
          body: JSON.stringify({ ...boxShotData, client, sourceStation, isReplication: true }),
          signal: AbortSignal.timeout(12000)
        });
        if (res.ok) {
          markPeerSuccess(peerAddr);
        } else {
          console.warn(`[PeerSync] Replicating box shot to ${peerUrl} status: ${res.status}`);
        }
      } catch (err) {
        markPeerFailure(peerAddr);
        console.warn(`[PeerSync] Could not replicate box shot to peer ${peerAddr}:`, err.message);
      }
    })
  );
}

// -------------------------------------------------------------
// Multi-PC Peer Synchronization Endpoints
// -------------------------------------------------------------
let isSyncingJournalsFromPeer = false;

async function syncAllJournalsFromPeer(specificLot = null) {
  if (!config.peerSyncEnabled) return 0;
  if (isSyncingJournalsFromPeer) return 0;
  isSyncingJournalsFromPeer = true;
  let syncedFilesCount = 0;
  try {
    const peers = getAllTargetPeers();
    if (peers.length === 0) return 0;

    for (const peerAddr of peers) {
      try {
        const query = specificLot ? `?lot=${encodeURIComponent(specificLot)}` : '';
        const manifestUrl = `http://${peerAddr}/api/sync/journal-manifest${query}`;
        const res = await fetch(manifestUrl, {
          headers: getLocalHeadersForPeer(),
          signal: AbortSignal.timeout(6000)
        }).catch(() => null);

        if (!res || !res.ok) continue;
        const data = await res.json().catch(() => null);
        const peerJournals = data?.journals || [];
        if (!peerJournals || peerJournals.length === 0) continue;

        for (const pj of peerJournals) {
          const cleanIsbn = sanitizeIsbn(pj.isbn);
          const folderPath = getFolderForIdentifier(cleanIsbn);

          // Update or merge metadata
          if (pj.metadata) {
            const localMeta = readIsbnMetadata(cleanIsbn);
            if (!localMeta || (pj.metadata.updatedAt && (!localMeta.updatedAt || pj.metadata.updatedAt > localMeta.updatedAt))) {
              saveIsbnMetadata(cleanIsbn, { ...(localMeta || {}), ...pj.metadata });
            }
          }

          // Check each shot 1 to 7
          if (pj.shots) {
            for (const [shotNumStr, shotInfo] of Object.entries(pj.shots)) {
              const sNum = parseInt(shotNumStr, 10);
              const filename = shotInfo.filename || getShotFilename(sNum, cleanIsbn);
              const targetFile = path.join(folderPath, filename);

              let needsDownload = false;
              if (!isValidImageFile(targetFile)) {
                needsDownload = true;
              } else if (shotInfo.size) {
                try {
                  const st = fs.statSync(targetFile);
                  if (st.size < 1024) needsDownload = true;
                } catch (e) {
                  needsDownload = true;
                }
              }

              if (needsDownload) {
                const shotDownloadUrl = `http://${peerAddr}/proofs/${encodeURIComponent(cleanIsbn)}/${encodeURIComponent(filename)}`;
                const dlRes = await fetch(shotDownloadUrl, {
                  headers: getLocalHeadersForPeer(),
                  signal: AbortSignal.timeout(6000)
                }).catch(() => null);

                if (dlRes && dlRes.ok) {
                  const buf = Buffer.from(await dlRes.arrayBuffer());
                  if (buf.length > 1024) {
                    fs.ensureDirSync(folderPath);
                    await fs.writeFile(targetFile, buf);
                    syncedFilesCount++;

                    // Also propagate box shot if shot 1 or 2
                    if (sNum === 1 || sNum === 2) {
                      const peerLot = pj.metadata?.lotNumber || pj.lotNumber;
                      const peerBox = pj.metadata?.boxNumber || pj.boxNumber;
                      if (peerBox) {
                        await saveBoxShotToFile(peerLot, peerBox, sNum, buf, shotInfo.blurScore);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      } catch (err) {
        console.warn(`[PeerSync] Journal sync error with ${peerAddr}:`, err.message);
      }
    }
  } finally {
    isSyncingJournalsFromPeer = false;
  }
  return syncedFilesCount;
}

app.get('/api/sync/journal-manifest', async (req, res) => {
  try {
    const targetLot = req.query.lot ? normalizeLotString(req.query.lot) : null;
    const folderMap = await getAllCandidateJournalFolders();
    const journals = [];

    for (const [entryName, folderPath] of folderMap.entries()) {
      const meta = readIsbnMetadata(entryName);
      if (targetLot) {
        const itemLotNorm = normalizeLotString(meta?.lotNumber);
        if (itemLotNorm !== targetLot) continue;
      }

      const allFiles = await fs.readdir(folderPath).catch(() => []);
      const shots = {};
      for (let s = 1; s <= 7; s++) {
        const found = findShotFileInFolder(folderPath, s, entryName, allFiles);
        if (found) {
          try {
            const st = fs.statSync(path.join(folderPath, found));
            shots[s] = { filename: found, size: st.size };
          } catch (e) {
            shots[s] = { filename: found, size: 0 };
          }
        }
      }

      if (Object.keys(shots).length > 0) {
        journals.push({
          isbn: entryName,
          lotNumber: meta?.lotNumber || '',
          boxNumber: meta?.boxNumber || '',
          shots,
          metadata: meta
        });
      }
    }

    res.json({ success: true, count: journals.length, journals });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

let isSyncingManifestFromPeer = false;

async function replicateManifestToPeers(options = {}) {
  const { allowEmpty = false } = options;
  if (!config.peerSyncEnabled) return 0;
  const peers = getAllTargetPeers().filter(addr => isPeerAvailable(addr));
  if (peers.length === 0) return 0;

  const payload = JSON.stringify({
    manifestData,
    allowEmpty,
    sourceStation: getLocalStationName(),
    isReplication: true
  });

  let successCount = 0;
  await Promise.allSettled(
    peers.map(async (peerAddr) => {
      try {
        const res = await fetch(`http://${peerAddr}/api/sync/receive-manifest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getLocalHeadersForPeer() },
          body: payload,
          signal: AbortSignal.timeout(20000)
        });
        if (res.ok) {
          markPeerSuccess(peerAddr);
          successCount++;
        } else {
          console.warn(`[ManifestSync] Replication to ${peerAddr} returned HTTP ${res.status}`);
        }
      } catch (err) {
        markPeerFailure(peerAddr);
        console.warn(`[ManifestSync] Could not replicate manifest to ${peerAddr}:`, err.message);
      }
    })
  );
  if (successCount > 0) {
    console.log(`[ManifestSync] Replicated manifest (${manifestData.totalCount} items) to ${successCount} peer PC(s).`);
  }
  return successCount;
}

async function syncManifestFromPeers() {
  if (!config.peerSyncEnabled) return false;
  if (isSyncingManifestFromPeer) return false;
  const primaryPeers = getPrimaryBoxSourcePeers().filter(addr => isPeerAvailable(addr));
  const fallbackPeers = getFallbackRelayPeers().filter(addr => isPeerAvailable(addr));
  if (primaryPeers.length === 0 && fallbackPeers.length === 0) return false;

  isSyncingManifestFromPeer = true;
  try {
    const localCount = manifestData.totalCount || (Array.isArray(manifestData.items) ? manifestData.items.length : 0);
    const localUpdatedMs = parseTimestampMs(manifestData.lastUpdated);

    const probePeers = async (peerList) => {
      if (peerList.length === 0) return [];
      const probes = await Promise.allSettled(
        peerList.map(async (peerAddr) => {
          try {
            const res = await fetch(`http://${peerAddr}/api/manifest/version`, {
              headers: getLocalHeadersForPeer(),
              signal: AbortSignal.timeout(2500)
            }).catch(() => null);
            if (!res) {
              markPeerFailure(peerAddr);
              return null;
            }
            markPeerSuccess(peerAddr);
            if (!res.ok) return null;
            const v = await res.json().catch(() => null);
            if (!v || !v.totalCount || v.totalCount <= 0) return null;
            return { peerAddr, ...v, updatedMs: parseTimestampMs(v.lastUpdated) };
          } catch (e) {
            return null;
          }
        })
      );
      return probes.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
    };

    // Probe Box Stations (PC 1 & PC 2) first; fall back to relay peers only if no Box Station has a manifest
    let candidates = await probePeers(primaryPeers);
    if (candidates.length === 0 && fallbackPeers.length > 0) {
      candidates = await probePeers(fallbackPeers);
    }

    if (candidates.length === 0) return false;

    candidates.sort((a, b) => {
      const aIsBox = a.stationRole === 'box_level' ? 0 : (a.stationRole === 'all_in_one' || a.stationRole === 'box_spine' ? 1 : 2);
      const bIsBox = b.stationRole === 'box_level' ? 0 : (b.stationRole === 'all_in_one' || b.stationRole === 'box_spine' ? 1 : 2);
      if (aIsBox !== bIsBox) return aIsBox - bIsBox;
      return (b.updatedMs || 0) - (a.updatedMs || 0);
    });

    const best = candidates[0];
    const shouldPull =
      localCount === 0 ||
      (best.updatedMs > 0 && best.updatedMs > localUpdatedMs + 1000) ||
      (best.stationRole === 'box_level' && best.totalCount !== localCount && best.updatedMs >= localUpdatedMs);

    if (!shouldPull) return false;

    const fullRes = await fetch(`http://${best.peerAddr}/api/manifest`, {
      headers: getLocalHeadersForPeer(),
      signal: AbortSignal.timeout(20000)
    }).catch(() => null);
    if (!fullRes || !fullRes.ok) return false;

    const incoming = await fullRes.json().catch(() => null);
    const applied = applyManifestSnapshot(incoming, {
      allowEmpty: false,
      sourceStation: best.stationName || best.peerAddr
    });
    if (applied) {
      console.log(`[ManifestSync] Pulled manifest (${incoming.items.length} items) from ${best.stationName || best.peerAddr}`);
    }
    return applied;
  } finally {
    isSyncingManifestFromPeer = false;
  }
}

app.post('/api/sync/receive-manifest', (req, res) => {
  try {
    const { manifestData: incoming, allowEmpty = false, sourceStation = '' } = req.body || {};
    if (!incoming || !Array.isArray(incoming.items)) {
      return res.status(400).json({ error: 'Valid manifestData.items array required' });
    }
    // Never let an empty peer overwrite a non-empty manifest unless explicitly allowed from a Box Station
    if (incoming.items.length === 0 && !allowEmpty) {
      return res.json({ success: true, ignored: true, reason: 'Empty manifest ignored' });
    }
    const senderRole = typeof req.headers['x-peer-role'] === 'string' ? req.headers['x-peer-role'].trim() : '';
    if (allowEmpty && incoming.items.length === 0 && senderRole === 'book_level') {
      return res.json({ success: true, ignored: true, reason: 'book_level cannot clear manifest' });
    }
    const applied = applyManifestSnapshot(incoming, {
      allowEmpty: Boolean(allowEmpty),
      sourceStation: sourceStation || (typeof req.headers['x-peer-station'] === 'string' ? req.headers['x-peer-station'].trim() : '')
    });
    res.json({ success: applied, totalCount: manifestData.totalCount, lastUpdated: manifestData.lastUpdated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.all('/api/sync/pull-manifest', async (req, res) => {
  try {
    const updated = await syncManifestFromPeers();
    res.json({ success: true, updated, totalCount: manifestData.totalCount, lastUpdated: manifestData.lastUpdated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.all('/api/sync/pull-all', async (req, res) => {
  try {
    const manifestUpdated = await syncManifestFromPeers();
    const boxCount = await syncAllBoxShotsFromPeer();
    const journalCount = await syncAllJournalsFromPeer();
    broadcastSession('JOURNALS_SYNCED', { boxCount, journalCount, manifestUpdated, total: boxCount + journalCount });
    res.json({ success: true, count: boxCount + journalCount, boxCount, journalCount, manifestUpdated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/sync/pull-lot', async (req, res) => {
  try {
    const { lotNumber } = req.body;
    if (!lotNumber) return res.status(400).json({ error: 'lotNumber is required' });
    const count = await syncAllJournalsFromPeer(lotNumber);
    await syncAllBoxShotsFromPeer();
    broadcastSession('JOURNALS_SYNCED', { lotNumber, count });
    res.json({ success: true, lotNumber, count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/sync/status', (req, res) => {
  const peers = getDetailedPeerList();
  const reachableCount = peers.filter(p => p.reachable).length;
  const boxPeerCount = peers.filter(p => p.reachable && p.isBoxSource).length;
  res.json({
    peerSyncEnabled: Boolean(config.peerSyncEnabled),
    peerSyncMode: config.peerSyncMode || 'box_only',
    stationName: getLocalStationName(),
    stationRole: config.stationRole || 'box_level',
    peerIp: config.peerIp || '',
    peerIps: getManualPeerAddrs(),
    peerPort: config.peerPort || 3001,
    isReachable: reachableCount > 0,
    reachableCount,
    boxPeerCount,
    peers,
    discoveredPeers: Array.from(discoveredPeers),
    localIps: getNetworkIps()
  });
});

app.post('/api/sync/set-station', (req, res) => {
  try {
    const { stationRole, stationName, peerSyncMode } = req.body || {};
    if (stationRole === 'box_level' || stationRole === 'book_level' || stationRole === 'all_in_one' || stationRole === 'box_spine') {
      config.stationRole = stationRole;
    }
    if (typeof stationName === 'string') {
      config.stationName = stationName.trim();
    }
    if (peerSyncMode === 'box_only' || peerSyncMode === 'full_mirror') {
      config.peerSyncMode = peerSyncMode;
    }
    saveConfig();

    // Immediately broadcast an updated UDP beacon so other PCs learn this PC's updated role/name without waiting 4s
    if (udpSocket && config.peerSyncEnabled) {
      try {
        const beacon = Buffer.from(JSON.stringify({
          app: 'JournalInventory',
          port: PORT,
          host: os.hostname(),
          stationName: getLocalStationName(),
          stationRole: config.stationRole || 'box_level'
        }));
        udpSocket.send(beacon, 0, beacon.length, UDP_DISCOVERY_PORT, '255.255.255.255', () => {});
      } catch (e) {}
    }

    res.json({
      success: true,
      stationName: getLocalStationName(),
      stationRole: config.stationRole,
      peerSyncMode: config.peerSyncMode
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/toggle', async (req, res) => {
  try {
    const { enabled } = req.body;
    config.peerSyncEnabled = typeof enabled === 'boolean' ? enabled : !config.peerSyncEnabled;
    saveConfig();

    broadcastSession('PEER_SYNC_TOGGLED', {
      peerSyncEnabled: config.peerSyncEnabled,
      peerSyncMode: config.peerSyncMode || 'box_only',
      peerIp: config.peerIp || '',
      peerPort: config.peerPort || 3001,
      isReachable: isPeerReachable()
    });

    if (config.peerSyncEnabled) {
      setImmediate(async () => {
        const targets = getAllTargetPeers();
        await Promise.allSettled(
          targets.map(async (peerAddr) => {
            try {
              const testRes = await fetch(`http://${peerAddr}/api/health`, {
                headers: getLocalHeadersForPeer(),
                signal: AbortSignal.timeout(2000)
              });
              if (testRes.ok) {
                const h = await testRes.json().catch(() => ({}));
                markPeerSuccess(peerAddr, {
                  hostname: h.hostname || '',
                  stationName: h.stationName || '',
                  stationRole: h.stationRole || ''
                });
              }
            } catch (e) {
              markPeerFailure(peerAddr);
            }
          })
        );
        syncAllBoxShotsFromPeer().catch(() => {});
        if (config.peerSyncMode === 'full_mirror') {
          syncAllJournalsFromPeer().catch(() => {});
        }
      });
    }

    res.json({
      success: true,
      peerSyncEnabled: config.peerSyncEnabled,
      isReachable: isPeerReachable()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function addAndProbePeer(rawIp, rawPort = 3001) {
  const peerAddr = normalizePeerAddr(String(rawIp || ''), parseInt(rawPort, 10) || 3001);
  if (!peerAddr) {
    return { error: 'Valid LAN IP address (not this PC or localhost) is required' };
  }
  const [cleanIp, portStr] = peerAddr.split(':');
  const parsedPort = parseInt(portStr, 10) || 3001;

  if (!Array.isArray(config.peerIps)) config.peerIps = [];
  if (!config.peerIps.includes(peerAddr)) {
    config.peerIps.push(peerAddr);
  }
  config.peerIp = cleanIp;
  config.peerPort = parsedPort;
  config.peerSyncEnabled = true;
  registerPeer(peerAddr, { source: 'manual', touchLastSeen: false });
  saveConfig();

  let reachable = false;
  let health = {};
  try {
    const testRes = await fetch(`http://${peerAddr}/api/health`, {
      headers: getLocalHeadersForPeer(),
      signal: AbortSignal.timeout(3000)
    });
    reachable = testRes.ok;
    if (reachable) {
      health = await testRes.json().catch(() => ({}));
      markPeerSuccess(peerAddr, {
        hostname: health.hostname || '',
        stationName: health.stationName || '',
        stationRole: health.stationRole || '',
        source: 'manual'
      });
    } else {
      markPeerFailure(peerAddr);
    }
  } catch (e) {
    markPeerFailure(peerAddr);
  }

  if (reachable) {
    setImmediate(() => {
      syncManifestFromPeers().catch(() => {});
      syncAllBoxShotsFromPeer().catch(() => {});
      if (config.peerSyncMode === 'full_mirror') {
        syncAllJournalsFromPeer().catch(() => {});
      }
    });
  }

  broadcastSession('PEER_CONNECTED', {
    peerIp: cleanIp,
    peerPort: parsedPort,
    stationName: health.stationName || '',
    stationRole: health.stationRole || '',
    reachable
  });

  return {
    success: true,
    address: peerAddr,
    peerIp: cleanIp,
    peerPort: parsedPort,
    stationName: health.stationName || '',
    stationRole: health.stationRole || '',
    reachable,
    peers: getDetailedPeerList()
  };
}

app.post('/api/sync/set-peer', async (req, res) => {
  try {
    const { peerIp, peerPort = 3001 } = req.body;
    if (!peerIp) return res.status(400).json({ error: 'peerIp is required' });
    const result = await addAndProbePeer(peerIp, peerPort);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/add-peer', async (req, res) => {
  try {
    const { peerIp, peerPort = 3001 } = req.body;
    if (!peerIp) return res.status(400).json({ error: 'peerIp is required' });
    const result = await addAndProbePeer(peerIp, peerPort);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/remove-peer', (req, res) => {
  try {
    const { address, peerIp } = req.body || {};
    const target = normalizePeerAddr(String(address || peerIp || ''), config.peerPort || 3001);
    if (!target) return res.status(400).json({ error: 'address or peerIp is required' });

    if (Array.isArray(config.peerIps)) {
      config.peerIps = config.peerIps.filter(p => normalizePeerAddr(p, config.peerPort || 3001) !== target);
    }
    if (normalizePeerAddr(config.peerIp, config.peerPort || 3001) === target) {
      config.peerIp = config.peerIps[0] ? config.peerIps[0].split(':')[0] : '';
    }
    discoveredPeers.delete(target);
    peerRegistry.delete(target);
    saveConfig();

    res.json({ success: true, removed: target, peers: getDetailedPeerList() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/scan-peers', async (req, res) => {
  try {
    const found = await scanLocalSubnetForPeers();
    res.json({
      success: true,
      count: found.length,
      peers: getDetailedPeerList(),
      discoveredPeers: Array.from(discoveredPeers),
      localIps: getNetworkIps()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.all('/api/sync/pull-boxes', async (req, res) => {
  try {
    const synced = await syncAllBoxShotsFromPeer();
    res.json({ success: true, count: synced });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/sync/receive-box-shot', async (req, res) => {
  try {
    const { lotNumber, boxNumber, shotNumber, imageBase64, blurScore, client, sourceStation, savedAt } = req.body;
    const sNum = parseInt(shotNumber, 10);
    if (!boxNumber || !imageBase64 || (sNum !== 1 && sNum !== 2)) {
      return res.status(400).json({ error: 'Valid boxNumber and shotNumber required' });
    }
    const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    const targetClient = (lotNumber && !isUnassignedLot(lotNumber))
      ? (isJaguarLot(lotNumber, '', client) ? 'Jaguar' : 'Mustang')
      : (client || (isJaguarLot(lotNumber) ? 'Jaguar' : 'Mustang'));
    const resolvedSourceStation =
      (sourceStation && String(sourceStation).trim()) ||
      (typeof req.headers['x-peer-station'] === 'string' && req.headers['x-peer-station'].trim()) ||
      'Box Station';
    // Protect PC 1 & PC 2 Box A/B shots: never let a book_level PC overwrite an existing capture on a Box Station
    const senderRole = typeof req.headers['x-peer-role'] === 'string' ? req.headers['x-peer-role'].trim() : '';
    const isLocalBoxStation = config.stationRole === 'box_level' || config.stationRole === 'all_in_one' || config.stationRole === 'box_spine';
    if (isLocalBoxStation && senderRole === 'book_level') {
      const existingLocalBox = getBoxShots(lotNumber, boxNumber);
      const alreadyHasShot = sNum === 1 ? existingLocalBox.hasBoxShot : existingLocalBox.hasUnboxShot;
      if (alreadyHasShot) {
        return res.json({ success: true, ignored: true, reason: 'Existing Box A/B shot protected on Box Station' });
      }
    }

    await saveBoxShotToFile(lotNumber, boxNumber, sNum, buffer, blurScore, targetClient, resolvedSourceStation, savedAt || null);
    const boxShots = getBoxShots(lotNumber, boxNumber);
    const boxKey = getBoxKey(lotNumber, boxNumber);

    // If current session on this PC is working on this EXACT (Lot, Box), update live session state too
    if (
      currentSession.boxNumber &&
      isMatchingLotAndBox(currentSession.lotNumber, currentSession.boxNumber, lotNumber, boxNumber)
    ) {
      const shotUrl = sNum === 1 ? boxShots.boxShotUrl : boxShots.unboxShotUrl;
      if (shotUrl) {
        currentSession.shots = currentSession.shots || {};
        currentSession.shots[sNum] = {
          filename: sNum === 1 ? 'shot_1_box_a.jpg' : 'shot_2_box_b.jpg',
          savedAt: savedAt || new Date().toISOString(),
          type: SHOT_DEFINITIONS[sNum].type,
          scope: SHOT_DEFINITIONS[sNum].scope,
          previewDataUrl: shotUrl,
          blurScore
        };
      }
    }

    broadcastSession('BOX_SHOT_SAVED', {
      lotNumber,
      boxNumber,
      boxKey,
      shotNumber: sNum,
      boxShots
    });

    // Propagate to any existing book folders belonging to this box in background so HTTP responds in <15ms
    setImmediate(async () => {
      try {
        const matchingItems = getManifestItemsForBox(lotNumber, boxNumber);
        for (const item of matchingItems) {
          const itemClean = sanitizeIsbn(item.isbn);
          const itemFolder = getFolderForIdentifier(itemClean);
          if (fs.existsSync(itemFolder)) {
            await applyBoxShotsToIsbn(itemClean, lotNumber, boxNumber, itemFolder, true);
          }
        }
      } catch (e) {}
    });

    res.json({ success: true, replicated: true, lotNumber, boxNumber, shotNumber: sNum });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint: Query box shots for peer LAN pull
app.get('/api/sync/get-box-shots', async (req, res) => {
  try {
    const lotNumber = req.query.lotNumber || 'Unassigned';
    const boxNumber = req.query.boxNumber || '';
    if (!boxNumber) return res.status(400).json({ error: 'boxNumber is required' });
    const boxShots = getBoxShots(lotNumber, boxNumber);
    res.json({ success: true, lotNumber, boxNumber, boxShots });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/receive-shot', async (req, res) => {
  try {
    const { isbn, shotNumber, imageBase64, operatorName, bookDetails, blurScore, metadata: incomingMeta } = req.body;
    const sNum = parseInt(shotNumber, 10);
    if (!isbn || !imageBase64 || sNum < 1 || sNum > 7) {
      return res.status(400).json({ error: 'Valid ISBN, shotNumber, and base64 image required' });
    }

    const cleanIsbn = sanitizeIsbn(isbn);
    const folderPath = getFolderForIdentifier(cleanIsbn);
    await fs.ensureDir(folderPath);

    const shotDef = SHOT_DEFINITIONS[sNum];
    const filename = getShotFilename(sNum, cleanIsbn);
    const filePath = path.join(folderPath, filename);

    const cleanBase64 = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    const tmpFilePath = `${filePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await fs.writeFile(tmpFilePath, buffer);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.move(tmpFilePath, filePath, { overwrite: true });
        break;
      } catch (moveErr) {
        if ((moveErr.code === 'EBUSY' || moveErr.code === 'EPERM') && attempt < 3) {
          await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
          continue;
        }
        await fs.remove(tmpFilePath).catch(() => {});
        throw moveErr;
      }
    }

    let metadata = incomingMeta || readIsbnMetadata(cleanIsbn) || {
      identifier: cleanIsbn,
      isbn: getBaseIsbn(cleanIsbn),
      operator: operatorName || 'Peer Station',
      station: 'Peer Station',
      shots: {}
    };

    if (incomingMeta) {
      metadata = { ...metadata, ...incomingMeta, updatedAt: new Date().toISOString() };
    }
    if (bookDetails) {
      metadata.bookDetails = { ...(metadata.bookDetails || {}), ...bookDetails };
    }

    metadata.shots = metadata.shots || {};
    metadata.shots[sNum] = {
      filename,
      savedAt: new Date().toISOString(),
      type: shotDef.type,
      scope: shotDef.scope,
      blurScore
    };

    // Also inherit local box shots if available on this PC
    if (metadata.boxNumber) {
      await applyBoxShotsToIsbn(cleanIsbn, metadata.lotNumber, metadata.boxNumber, folderPath);
      const refreshedMeta = readIsbnMetadata(cleanIsbn);
      if (refreshedMeta?.shots) {
        metadata.shots = { ...refreshedMeta.shots, ...metadata.shots };
      }
    }

    const totalShots = Object.keys(metadata.shots).length;
    metadata.isComplete = totalShots >= 7;

    await saveIsbnMetadata(cleanIsbn, metadata);

    // If received shot is Shot 1 or 2, ensure it is also saved into _boxes storage on this PC
    if (sNum === 1 || sNum === 2) {
      let peerLot = incomingMeta?.lotNumber || metadata.lotNumber || '';
      let peerBox = incomingMeta?.boxNumber || metadata.boxNumber || '';
      if (!peerBox) {
        const match = findManifestItem(cleanIsbn);
        if (match) {
          peerBox = match.boxNumber || '';
          peerLot = match.lotNumber || peerLot;
        }
      }
      if (peerBox) {
        await saveBoxShotToFile(peerLot, peerBox, sNum, buffer, blurScore);
      }
    }

    const shotInfo = {
      filename,
      savedAt: new Date().toISOString(),
      type: shotDef.type,
      scope: shotDef.scope,
      previewDataUrl: `/proofs/${encodeURIComponent(cleanIsbn)}/${encodeURIComponent(filename)}?t=${Date.now()}`,
      blurScore
    };

    // If active session matches this ISBN on peer PC, update live state
    let nextStep = currentSession.currentStep;
    if (currentSession.activeIsbn === cleanIsbn) {
      currentSession.shots[sNum] = shotInfo;
      currentSession.metadata = metadata;

      nextStep = 'COMPLETE';
      for (let s = 1; s <= 7; s++) {
        if (!currentSession.shots[s]) {
          nextStep = `CAPTURE_SHOT_${s}`;
          break;
        }
      }
      currentSession.currentStep = nextStep;
    }

    let repShotsCount = 0;
    for (let s = 1; s <= 7; s++) {
      if (findShotFileInFolder(folderPath, s, cleanIsbn)) repShotsCount++;
    }
    const hasFrontCover = Boolean(findShotFileInFolder(folderPath, 3, cleanIsbn));
    const hasSpine = Boolean(findShotFileInFolder(folderPath, 4, cleanIsbn));
    const hasTitlePage = Boolean(findShotFileInFolder(folderPath, 5, cleanIsbn));
    const hasEditionNotice = Boolean(findShotFileInFolder(folderPath, 6, cleanIsbn));
    const hasBackCover = Boolean(findShotFileInFolder(folderPath, 7, cleanIsbn));
    const hasAllBookShots = hasFrontCover && hasSpine && hasTitlePage && hasEditionNotice && hasBackCover;
    const isRepComplete = repShotsCount >= 7 || hasAllBookShots;

    broadcastSession('SHOT_SAVED', {
      isbn: cleanIsbn,
      shotNumber: sNum,
      shotInfo,
      isComplete: isRepComplete,
      currentStep: nextStep
    });

    // Do NOT auto-enqueue S3 upload for replicated shots — the capturing PC uploads once to avoid duplicate S3 uploads across 7 PCs.
    res.json({ success: true, replicated: true, isbn: cleanIsbn, shotNumber: sNum, isComplete: isRepComplete });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save replicated photo', details: err.message });
  }
});

// Download ZIP of proof package (Pictures ONLY, no metadata.json)
app.get('/api/capture/zip/:isbn', async (req, res) => {
  const cleanIsbn = sanitizeIsbn(req.params.isbn);
  const folderPath = getFolderForIdentifier(cleanIsbn);

  if (!fs.existsSync(folderPath)) {
    return res.status(404).json({ error: 'Folder not found for this ISBN' });
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="Verification_${cleanIsbn}.zip"`);

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('error', (err) => {
    res.status(500).send({ error: err.message });
  });

  archive.pipe(res);
  try {
    const allFiles = await fs.readdir(folderPath);
    const imageFiles = allFiles.filter(f => {
      if (!f.match(/\.(jpg|jpeg|png)$/i)) return false;
      if (f.startsWith('.')) return false;
      const lower = f.toLowerCase();
      if (lower.startsWith('bak') || lower.includes('.bak') || lower.includes('bak.') || lower.includes('_bak') || lower.includes('backup')) return false;
      return true;
    });
    for (const file of imageFiles) {
      archive.file(path.join(folderPath, file), { name: file });
    }
    archive.finalize();
  } catch (err) {
    archive.finalize();
  }
});

// Download one ZIP containing pictures from multiple selected ISBN folders.
app.post('/api/capture/zip-multiple', async (req, res) => {
  try {
    const requestedIsbns = Array.isArray(req.body?.isbns) ? req.body.isbns : [];
    const cleanIsbns = [...new Set(
      requestedIsbns
        .filter(isbn => typeof isbn === 'string')
        .map(isbn => sanitizeIsbn(isbn))
        .filter(Boolean)
    )];

    if (cleanIsbns.length === 0) {
      return res.status(400).json({ error: 'At least one ISBN is required' });
    }

    const folders = cleanIsbns
      .map(isbn => ({ isbn, folderPath: getFolderForIdentifier(isbn) }))
      .filter(entry => fs.existsSync(entry.folderPath));

    if (folders.length === 0) {
      return res.status(404).json({ error: 'No folders found for the selected ISBNs' });
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="Verification_Selected_${folders.length}_ISBNs.zip"`);

    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', (err) => {
      console.error('[Multi-ISBN Zip Export Error]:', err);
      if (!res.headersSent) res.status(500).send({ error: err.message });
    });
    archive.pipe(res);

    for (const entry of folders) {
      const allFiles = await fs.readdir(entry.folderPath).catch(() => []);
      const imageFiles = allFiles.filter(f => {
        if (!f.match(/\.(jpg|jpeg|png)$/i) || f.startsWith('.')) return false;
        const lower = f.toLowerCase();
        return !lower.startsWith('bak') && !lower.includes('.bak') && !lower.includes('bak.') && !lower.includes('_bak') && !lower.includes('backup');
      });
      for (const file of imageFiles) {
        archive.file(path.join(entry.folderPath, file), { name: `${entry.isbn}/${file}` });
      }
    }

    await archive.finalize();
  } catch (err) {
    console.error('Failed to export selected ISBN zip:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// Lot-Level 100% Completeness Audit & Strict Export Gate
// -------------------------------------------------------------
async function auditLotCompleteness(lotNumber, autoPullFromPeer = false) {
  const normTarget = normalizeLotString(lotNumber);

  if (autoPullFromPeer) {
    try {
      await syncAllJournalsFromPeer(lotNumber);
    } catch (e) {}
  }

  // 1. Gather all manifest items for this lot
  let manifestItems = [];
  if (manifestData && Array.isArray(manifestData.items)) {
    manifestItems = manifestData.items.filter(i => {
      const itemLotNorm = normalizeLotString(i.lotNumber);
      return itemLotNorm === normTarget;
    });
  }

  // 2. Gather all candidate folders on disk
  const folderMap = await getAllCandidateJournalFolders();
  const processedIdentifiers = new Set();
  const auditedItems = [];
  let completedCount = 0;

  for (const mItem of manifestItems) {
    const cleanIsbn = sanitizeIsbn(mItem.isbn);
    processedIdentifiers.add(cleanIsbn);
    const folderPath = getFolderForIdentifier(cleanIsbn);
    let meta = readIsbnMetadata(cleanIsbn);

    let shotsFound = {};
    let shotCount = 0;
    let missingShots = [];

    if (fs.existsSync(folderPath)) {
      const allFiles = await fs.readdir(folderPath).catch(() => []);
      for (let s = 1; s <= 7; s++) {
        const found = findShotFileInFolder(folderPath, s, cleanIsbn, allFiles);
        if (found) {
          shotsFound[s] = found;
          shotCount++;
        } else {
          missingShots.push(s);
        }
      }
    } else {
      missingShots = [1, 2, 3, 4, 5, 6, 7];
    }

    const hasFrontCover = Boolean(shotsFound[3]);
    const hasSpine = Boolean(shotsFound[4]);
    const hasTitlePage = Boolean(shotsFound[5]);
    const hasEditionNotice = Boolean(shotsFound[6]);
    const hasBackCover = Boolean(shotsFound[7]);
    const hasAllBookShots = hasFrontCover && hasSpine && hasTitlePage && hasEditionNotice && hasBackCover;
    const isComplete = shotCount >= 7 || hasAllBookShots;
    if (isComplete) completedCount++;

    auditedItems.push({
      isbn: cleanIsbn,
      title: mItem.title || meta?.bookDetails?.title || '',
      authors: mItem.author || meta?.bookDetails?.authors || '',
      boxNumber: mItem.boxNumber || meta?.boxNumber || '',
      lotNumber: mItem.lotNumber || lotNumber,
      shotCount,
      shotsFound,
      missingShots,
      isComplete,
      folderExists: fs.existsSync(folderPath)
    });
  }

  // Also check any captured items on disk for this lot that weren't in manifestItems
  for (const [entryName, folderPath] of folderMap.entries()) {
    if (processedIdentifiers.has(entryName)) continue;
    const meta = readIsbnMetadata(entryName);
    const itemLotNorm = normalizeLotString(meta?.lotNumber);
    if (itemLotNorm === normTarget) {
      processedIdentifiers.add(entryName);
      const allFiles = await fs.readdir(folderPath).catch(() => []);
      let shotsFound = {};
      let shotCount = 0;
      let missingShots = [];
      for (let s = 1; s <= 7; s++) {
        const found = findShotFileInFolder(folderPath, s, entryName, allFiles);
        if (found) {
          shotsFound[s] = found;
          shotCount++;
        } else {
          missingShots.push(s);
        }
      }
      const hasFrontCover = Boolean(shotsFound[3]);
      const hasSpine = Boolean(shotsFound[4]);
      const hasTitlePage = Boolean(shotsFound[5]);
      const hasEditionNotice = Boolean(shotsFound[6]);
      const hasBackCover = Boolean(shotsFound[7]);
      const hasAllBookShots = hasFrontCover && hasSpine && hasTitlePage && hasEditionNotice && hasBackCover;
      const isComplete = shotCount >= 7 || hasAllBookShots;
      if (isComplete) completedCount++;
      auditedItems.push({
        isbn: entryName,
        title: meta?.bookDetails?.title || '',
        authors: meta?.bookDetails?.authors || '',
        boxNumber: meta?.boxNumber || '',
        lotNumber: meta?.lotNumber || lotNumber,
        shotCount,
        shotsFound,
        missingShots,
        isComplete,
        folderExists: true
      });
    }
  }

  const totalJournals = auditedItems.length;
  const incompleteItems = auditedItems.filter(i => !i.isComplete);
  const is100Percent = totalJournals > 0 && incompleteItems.length === 0;
  const completionPercentage = totalJournals > 0 ? Math.round((completedCount / totalJournals) * 100) : 0;

  return {
    lotNumber,
    totalJournals,
    completedJournals: completedCount,
    incompleteCount: incompleteItems.length,
    is100Percent,
    completionPercentage,
    incompleteItems,
    items: auditedItems
  };
}

app.get('/api/lot/audit/:lotNumber', async (req, res) => {
  try {
    const lotNumber = req.params.lotNumber;
    const autoPull = req.query.pull !== 'false';
    const audit = await auditLotCompleteness(lotNumber, autoPull);
    res.json({ success: true, ...audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/lot/verify', async (req, res) => {
  try {
    const { lotNumber, pull = true } = req.body;
    if (!lotNumber) return res.status(400).json({ error: 'lotNumber is required' });
    const audit = await auditLotCompleteness(lotNumber, pull);
    res.json({ success: true, ...audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/lot/export-zip/:lotNumber', async (req, res) => {
  try {
    const lotNumber = req.params.lotNumber;
    const strict = req.query.strict !== 'false';
    const bypass = req.query.bypass === 'true';

    const audit = await auditLotCompleteness(lotNumber, true);

    if (audit.totalJournals === 0) {
      return res.status(404).json({ error: 'NO_JOURNALS_FOUND', message: `No journals found for Lot "${lotNumber}".` });
    }

    if (strict && !bypass && !audit.is100Percent) {
      return res.status(400).json({
        error: 'INCOMPLETE_LOT',
        message: `Transmission Blocked: Lot "${lotNumber}" is only ${audit.completionPercentage}% complete (${audit.completedJournals}/${audit.totalJournals} journals). Strict rule requires 100% completion before transmitting.`,
        audit
      });
    }

    const cleanLotName = String(lotNumber).replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `Lot_${cleanLotName}_100Percent_Verified_${new Date().toISOString().slice(0, 10)}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', (err) => {
      console.error('[Lot Zip Export Error]:', err);
      if (!res.headersSent) res.status(500).send({ error: err.message });
    });
    archive.pipe(res);

    const csvRows = [
      ['Lot Number', 'Box Number', 'ISBN / Identifier', 'Journal Title', 'Authors', 'Shot 1 (Box A)', 'Shot 2 (Box B)', 'Shot 3 (Front Cover)', 'Shot 4 (Spine)', 'Shot 5 (Title Page)', 'Shot 6 (Edition Notice)', 'Shot 7 (Back Cover)', 'Verification Status', 'Verified Date']
    ];

    for (const item of audit.items) {
      const folderPath = getFolderForIdentifier(item.isbn);
      if (fs.existsSync(folderPath)) {
        const allFiles = await fs.readdir(folderPath).catch(() => []);
        const imageFiles = allFiles.filter(f => f.match(/\.(jpg|jpeg|png)$/i) && !f.startsWith('.'));
        for (const img of imageFiles) {
          archive.file(path.join(folderPath, img), { name: `${cleanLotName}/${item.isbn}/${img}` });
        }
      }

      csvRows.push([
        item.lotNumber,
        item.boxNumber,
        item.isbn,
        item.title,
        item.authors,
        item.shotsFound[1] || 'Missing',
        item.shotsFound[2] || 'Missing',
        item.shotsFound[3] || 'Missing',
        item.shotsFound[4] || 'Missing',
        item.shotsFound[5] || 'Missing',
        item.shotsFound[6] || 'Missing',
        item.shotsFound[7] || 'Missing',
        item.isComplete ? '100% COMPLETE & VERIFIED' : 'INCOMPLETE',
        new Date().toISOString()
      ]);
    }

    const csvContent = csvRows.map(row => row.map(escapeCsv).join(',')).join('\n');
    archive.append(csvContent, { name: `${cleanLotName}/AUDIT_CERTIFICATE_100_PERCENT.csv` });

    const summaryJson = JSON.stringify({
      lotNumber,
      exportedAt: new Date().toISOString(),
      totalJournals: audit.totalJournals,
      completedJournals: audit.completedJournals,
      complianceStatus: audit.is100Percent ? '100% PASS' : 'SUPERVISOR_BYPASS_INCOMPLETE',
      operator: 'Verification Images System'
    }, null, 2);
    archive.append(summaryJson, { name: `${cleanLotName}/AUDIT_SUMMARY.json` });

    await archive.finalize();
  } catch (err) {
    console.error('Failed to export lot zip:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------
// Gallery, History & CSV Export Endpoints (7 Shots)
// -------------------------------------------------------------
function escapeCsv(val) {
  if (val === null || val === undefined) return '""';
  const str = String(val).replace(/"/g, '""');
  return `"${str}"`;
}

app.get('/api/gallery/export-csv', async (req, res) => {
  try {
    if (!fs.existsSync(config.storagePath)) {
      return res.status(400).send('No storage directory found');
    }

    const entries = await fs.readdir(config.storagePath, { withFileTypes: true });
    const dirEntries = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'));

    const rows = [];
    const headers = [
      'Folder Identifier',
      'Lot Number',
      'Box Number',
      'ISBN / ISSN',
      'Copy #',
      'Part #',
      'Journal / Book Title',
      'Authors',
      'Publisher',
      'Publication Year',
      'Processable Status',
      'Shot 1 (Box A)',
      'Shot 2 (Box B)',
      'Shot 3 (Front Cover)',
      'Shot 4 (Spine)',
      'Shot 5 (Title Page)',
      'Shot 6 (Edition Notice)',
      'Shot 7 (Back Cover)',
      'Verification Status',
      'Operator',
      'Workstation',
      'Date Created',
      'Date Modified',
      'Local Storage Path'
    ];
    rows.push(headers.map(escapeCsv).join(','));

    for (const dir of dirEntries) {
      const folderPath = path.join(config.storagePath, dir.name);
      let meta = readIsbnMetadata(dir.name);

      let stat = null;
      let folderFiles = [];
      try {
        stat = await fs.stat(folderPath);
        folderFiles = await fs.readdir(folderPath);
      } catch (e) {}

      // Multi-part detection: only check if filenames contain _PartN
      const hasPartFiles = folderFiles.some(f => /_part\d+/i.test(f));
      const existingParts = hasPartFiles ? await findExistingParts(dir.name, folderFiles) : [];

      if (existingParts.length > 0) {
        for (const p of existingParts) {
          const pMeta = readIsbnMetadata(p.identifier) || meta;
          const shotsStatus = {};
          let shotsCount = 0;
          for (let s = 1; s <= 7; s++) {
            const foundFile = findShotFileInFolder(folderPath, s, p.identifier, folderFiles);
            if (foundFile) {
              shotsStatus[s] = foundFile;
              shotsCount++;
            } else {
              shotsStatus[s] = 'Missing';
            }
          }

          const baseIsbn = pMeta?.isbn || getBaseIsbn(dir.name);
          const manifestMatch = findManifestItem(baseIsbn) || findManifestItem(dir.name);

          let lotNum = pMeta?.lotNumber || meta?.lotNumber;
          if (!lotNum || lotNum === 'Unassigned' || lotNum === 'Unassigned Lot' || (lotNum === 'Lot-1' && manifestMatch?.lotNumber && manifestMatch.lotNumber !== 'Lot-1')) {
            if (manifestMatch?.lotNumber) lotNum = manifestMatch.lotNumber;
          }
          if (!lotNum) lotNum = 'Unassigned Lot';

          let boxNum = pMeta?.boxNumber || meta?.boxNumber;
          if (!boxNum || boxNum === 'Unassigned' || boxNum === 'Unassigned Box') {
            if (manifestMatch?.boxNumber) boxNum = manifestMatch.boxNumber;
          }
          if (!boxNum) boxNum = '';

          const title = pMeta?.bookDetails?.title || meta?.bookDetails?.title || manifestMatch?.title || '';
          const authors = pMeta?.bookDetails?.authors || meta?.bookDetails?.authors || manifestMatch?.author || '';
          const publisher = pMeta?.bookDetails?.publisher || meta?.bookDetails?.publisher || manifestMatch?.publisher || '';
          const year = pMeta?.bookDetails?.publishYear || meta?.bookDetails?.publishYear || manifestMatch?.publicationYear || '';
          const operator = pMeta?.operator || meta?.operator || 'Inventory Operator';
          const station = pMeta?.station || meta?.station || config.watermarkStation || '';
          const createdAt = pMeta?.createdAt ? new Date(pMeta.createdAt).toLocaleString() : (meta?.createdAt ? new Date(meta.createdAt).toLocaleString() : '');
          const modifiedAt = stat?.mtime ? new Date(stat.mtime).toLocaleString() : '';

          const row = [
            p.identifier,
            lotNum,
            boxNum,
            baseIsbn,
            '1',
            `Part ${p.partNumber}`,
            title,
            authors,
            publisher,
            year,
            'Processable',
            shotsStatus[1],
            shotsStatus[2],
            shotsStatus[3],
            shotsStatus[4],
            shotsStatus[5],
            shotsStatus[6],
            shotsStatus[7],
            shotsCount >= 7 ? 'Complete (7/7)' : `Partial (${shotsCount}/7)`,
            operator,
            station,
            createdAt,
            modifiedAt,
            folderPath
          ];

          rows.push(row.map(escapeCsv).join(','));
        }
        continue;
      }

      const shotsStatus = {};
      let shotsCount = 0;
      for (let s = 1; s <= 7; s++) {
        const foundFile = findShotFileInFolder(folderPath, s, dir.name, folderFiles);
        if (foundFile) {
          shotsStatus[s] = foundFile;
          shotsCount++;
        } else {
          shotsStatus[s] = 'Missing';
        }
      }

      const copyMatch = dir.name.match(/_Copy(\d+)$/i);
      const copyNum = meta?.copyNumber || (copyMatch ? copyMatch[1] : '1');
      const baseIsbn = meta?.isbn || getBaseIsbn(dir.name);
      const manifestMatch = findManifestItem(baseIsbn) || findManifestItem(dir.name);

      // Robust Lot Resolution
      let lotNum = meta?.lotNumber;
      if (!lotNum || lotNum === 'Unassigned' || lotNum === 'Unassigned Lot' || (lotNum === 'Lot-1' && manifestMatch?.lotNumber && manifestMatch.lotNumber !== 'Lot-1')) {
        if (manifestMatch?.lotNumber) lotNum = manifestMatch.lotNumber;
      }
      if (!lotNum) lotNum = 'Unassigned Lot';

      // Robust Box Resolution
      let boxNum = meta?.boxNumber;
      if (!boxNum || boxNum === 'Unassigned' || boxNum === 'Unassigned Box') {
        if (manifestMatch?.boxNumber) boxNum = manifestMatch.boxNumber;
      }
      if (!boxNum) boxNum = '';

      const title = meta?.bookDetails?.title || manifestMatch?.title || '';
      const authors = meta?.bookDetails?.authors || manifestMatch?.author || '';
      const publisher = meta?.bookDetails?.publisher || manifestMatch?.publisher || '';
      const year = meta?.bookDetails?.publishYear || manifestMatch?.publicationYear || '';
      const operator = meta?.operator || 'Inventory Operator';
      const station = meta?.station || config.watermarkStation || '';
      const createdAt = meta?.createdAt ? new Date(meta.createdAt).toLocaleString() : '';
      const modifiedAt = stat?.mtime ? new Date(stat.mtime).toLocaleString() : '';

      const row = [
        dir.name,
        lotNum,
        boxNum,
        baseIsbn,
        copyNum,
        meta?.partNumber ? `Part ${meta.partNumber}` : (getPartNumber(dir.name) ? `Part ${getPartNumber(dir.name)}` : 'Single Book'),
        title,
        authors,
        publisher,
        year,
        'Processable',
        shotsStatus[1],
        shotsStatus[2],
        shotsStatus[3],
        shotsStatus[4],
        shotsStatus[5],
        shotsStatus[6],
        shotsStatus[7],
        shotsCount >= 7 ? 'Complete (7/7)' : `Partial (${shotsCount}/7)`,
        operator,
        station,
        createdAt,
        modifiedAt,
        folderPath
      ];

      rows.push(row.map(escapeCsv).join(','));
    }

    const csvContent = '\uFEFF' + rows.join('\r\n');
    const filename = `Verification_Images_Report_${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csvContent);
  } catch (err) {
    console.error('Error generating CSV export:', err);
    res.status(500).send('Failed to generate CSV export');
  }
});

app.get('/api/gallery/list', async (req, res) => {
  try {
    const activeClient = config.activeClient || 'Mustang';
    const isMustang = activeClient === 'Mustang';
    const targetBucket = isMustang ? 'innoscanmussgp1-s3' : 'innoscanjagjx1-s3';
    const prefix = isMustang ? 'innoscanmussgp1/JournalVerificationImages/' : 'Phase-09/Lot-159J/';
    const s3Data = await loadS3ExplorerData({ targetBucket, basePrefix: prefix, forceRefresh: false, client: activeClient }).catch(() => null);

    const folderMap = await getAllCandidateJournalFolders();
    const items = [];
    const processedIsbns = new Set();

    if (folderMap.size > 0) {
      const dirEntries = Array.from(folderMap.entries()).map(([name, fullPath]) => ({ name, fullPath }));
      let processedCount = 0;
      for (const dir of dirEntries) {
        processedIsbns.add(dir.name);
        processedCount++;
        if (processedCount % 40 === 0) {
          await new Promise(r => setImmediate(r));
        }

        const folderPath = dir.fullPath;
        let metadata = readIsbnMetadata(dir.name);

        let stat = null;
        let folderFiles = [];
        try {
          stat = await fs.stat(folderPath);
          folderFiles = await fs.readdir(folderPath);
        } catch (e) {}

        // Multi-part detection: only check if filenames contain _PartN
        const hasPartFiles = folderFiles.some(f => /_part\d+/i.test(f));
        const existingParts = hasPartFiles ? await findExistingParts(dir.name, folderFiles) : [];
        if (existingParts.length > 0) {
          for (const p of existingParts) {
            const pMeta = readIsbnMetadata(p.identifier) || metadata;
            const pShots = {};
            let pCount = 0;
            for (let s = 1; s <= 7; s++) {
              const foundFile = findShotFileInFolder(folderPath, s, p.identifier, folderFiles);
              if (foundFile) {
                pShots[s] = `/proofs/${encodeURIComponent(dir.name)}/${encodeURIComponent(foundFile)}`;
                pCount++;
              } else {
                pShots[s] = null;
              }
            }

            const baseIsbn = dir.name;
            const manifestMatch = findManifestItem(baseIsbn);
            items.push({
              isbn: p.identifier,
              baseIsbn,
              lotNumber: pMeta?.lotNumber || metadata?.lotNumber || manifestMatch?.lotNumber || 'Unassigned Lot',
              boxNumber: pMeta?.boxNumber || metadata?.boxNumber || manifestMatch?.boxNumber || '',
              copyNumber: 1,
              partNumber: p.partNumber,
              totalParts: Math.max(existingParts.length, pMeta?.totalParts || 3),
              folderPath,
              shotsCount: pCount,
              isComplete: pCount >= 7,
              shots: pShots,
              shot1Url: pShots[1],
              shot2Url: pShots[2],
              shot3Url: pShots[3],
              shot4Url: pShots[4],
              shot5Url: pShots[5],
              shot6Url: pShots[6],
              shot7Url: pShots[7],
              modifiedAt: stat ? stat.mtime.toISOString() : null,
              metadata: pMeta || metadata
            });
          }
          continue;
        }

        const shots = {};
        let shotsCount = 0;
        for (let s = 1; s <= 7; s++) {
          const foundFile = findShotFileInFolder(folderPath, s, dir.name, folderFiles);
          if (foundFile) {
            shots[s] = `/proofs/${encodeURIComponent(dir.name)}/${encodeURIComponent(foundFile)}`;
            shotsCount++;
          } else {
            shots[s] = null;
          }
        }

        // Self-heal with S3 proofs if local directory has missing shots
        if (shotsCount < 7 && s3Data && s3Data.isbns) {
          const s3Item = s3Data.isbns.get(dir.name) || s3Data.isbns.get(getBaseIsbn(dir.name));
          if (s3Item && s3Item.files) {
            for (let s = 1; s <= 7; s++) {
              if (!shots[s]) {
                const s3Match = s3Item.files.find(f => {
                  const fn = f.filename.toLowerCase();
                  if (s === 1 && (fn.includes('box a') || fn.includes('box_a') || fn.endsWith('box.jpg') || fn.includes('_box.jpg'))) return true;
                  if (s === 2 && (fn.includes('box b') || fn.includes('box_b') || fn.includes('unbox'))) return true;
                  if (s === 3 && (fn.includes('front cover') || fn.includes('front_cover') || fn.includes('3_front'))) return true;
                  if (s === 4 && (fn.includes('spine') || fn.includes('4_spine'))) return true;
                  if (s === 5 && (fn.includes('title page') || fn.includes('title_page') || fn.includes('5_title'))) return true;
                  if (s === 6 && (fn.includes('edition notice') || fn.includes('edition_notice') || fn.includes('6_edition') || fn.includes('front_matter'))) return true;
                  if (s === 7 && (fn.includes('back cover') || fn.includes('back_cover') || fn.includes('7_back'))) return true;
                  return false;
                });
                if (s3Match) {
                  shots[s] = `/proofs/${encodeURIComponent(dir.name)}/${encodeURIComponent(s3Match.filename)}`;
                  shotsCount++;
                }
              }
            }
          }
        }

        const copyMatch = dir.name.match(/_Copy(\d+)$/i);
        const copyNumber = metadata?.copyNumber || (copyMatch ? parseInt(copyMatch[1], 10) : 1);
        const baseIsbn = metadata?.isbn || getBaseIsbn(dir.name);
        const manifestMatch = findManifestItem(baseIsbn) || findManifestItem(dir.name);

        // Robust Lot Resolution:
        let lotNumber = metadata?.lotNumber;
        if (!lotNumber || lotNumber === 'Unassigned' || lotNumber === 'Unassigned Lot' || (lotNumber === 'Lot-1' && manifestMatch?.lotNumber && manifestMatch.lotNumber !== 'Lot-1')) {
          if (manifestMatch?.lotNumber) {
            lotNumber = manifestMatch.lotNumber;
          }
        }
        if (!lotNumber) lotNumber = 'Unassigned Lot';

        // Robust Box Resolution:
        let boxNumber = metadata?.boxNumber;
        if (!boxNumber || boxNumber === 'Unassigned' || boxNumber === 'Unassigned Box') {
          if (manifestMatch?.boxNumber) {
            boxNumber = manifestMatch.boxNumber;
          }
        }
        if (!boxNumber) boxNumber = '';

        // Auto self-heal metadata on disk if it was missing Lot or Box
        if (metadata && (metadata.lotNumber !== lotNumber || metadata.boxNumber !== boxNumber || (!metadata.bookDetails && manifestMatch?.title))) {
          metadata.lotNumber = lotNumber;
          metadata.boxNumber = boxNumber;
          if (!metadata.bookDetails && manifestMatch?.title) {
            metadata.bookDetails = {
              title: manifestMatch.title,
              authors: manifestMatch.author || '',
              publisher: manifestMatch.publisher || '',
              publishYear: manifestMatch.publicationYear || '',
              printIssn: manifestMatch.printIssn || '',
              volume: manifestMatch.volume || '',
              issues: manifestMatch.issues || '',
              source: 'Manifest'
            };
          }
          saveIsbnMetadata(dir.name, metadata).catch(() => {});
        }

        const lightMeta = metadata ? {
          isbn: metadata.isbn,
          lotNumber: metadata.lotNumber,
          boxNumber: metadata.boxNumber,
          operator: metadata.operator,
          station: metadata.station,
          createdAt: metadata.createdAt,
          updatedAt: metadata.updatedAt,
          bookDetails: metadata.bookDetails,
          s3Upload: metadata.s3Upload,
          shots: metadata.shots
        } : null;

        items.push({
          isbn: dir.name,
          baseIsbn,
          lotNumber,
          boxNumber,
          copyNumber,
          folderPath,
          shotsCount,
          isComplete: shotsCount >= 7,
          shots,
          shot1Url: shots[1],
          shot2Url: shots[2],
          shot3Url: shots[3],
          shot4Url: shots[4],
          shot5Url: shots[5],
          shot6Url: shots[6],
          shot7Url: shots[7],
          modifiedAt: stat ? stat.mtime : null,
          metadata: lightMeta
        });
      }
    }

    // Merge S3 Cloud Explorer journals if local storage has fewer items
    if (items.length < 50) {
      const activeClient = config.activeClient || 'Mustang';
      const isMustang = activeClient === 'Mustang';
      const targetBucket = isMustang ? 'innoscanmussgp1-s3' : 'innoscanjagjx1-s3';
      const prefix = isMustang ? 'innoscanmussgp1/JournalVerificationImages/' : 'Phase-09/Lot-159J/';

      try {
        const s3Data = await loadS3ExplorerData({ targetBucket, basePrefix: prefix, forceRefresh: false, client: activeClient });
        if (s3Data && s3Data.isbns && s3Data.isbns.size > 0) {
          const manifestMap = new Map();
          for (const item of (manifestData.items || [])) {
            if (item.isbn) manifestMap.set(String(item.isbn).trim(), item);
          }

          let s3Count = 0;
          for (const [isbn, s3Item] of s3Data.isbns.entries()) {
            if (processedIsbns.has(isbn)) continue;
            processedIsbns.add(isbn);
            s3Count++;
            if (s3Count % 50 === 0) {
              await new Promise(r => setImmediate(r));
            }

            const m = manifestMap.get(isbn) || {};
            const shots = {};
            let shotsCount = 0;

            for (let s = 1; s <= 7; s++) {
              const expectedName = getShotFilename(s, isbn);
              const foundFile = s3Item.files?.find(f => {
                const fn = f.filename.toLowerCase();
                if (s === 1 && (fn.includes('box a') || fn.includes('box_a') || fn.endsWith('box.jpg') || fn.includes('_box.jpg'))) return true;
                if (s === 2 && (fn.includes('box b') || fn.includes('box_b') || fn.includes('unbox'))) return true;
                if (s === 3 && (fn.includes('front cover') || fn.includes('front_cover') || fn.includes('3_front'))) return true;
                if (s === 4 && (fn.includes('spine') || fn.includes('4_spine'))) return true;
                if (s === 5 && (fn.includes('title page') || fn.includes('title_page') || fn.includes('5_title'))) return true;
                if (s === 6 && (fn.includes('edition notice') || fn.includes('edition_notice') || fn.includes('6_edition') || fn.includes('front_matter'))) return true;
                if (s === 7 && (fn.includes('back cover') || fn.includes('back_cover') || fn.includes('7_back'))) return true;
                return false;
              });

              if (foundFile) {
                shots[s] = `/proofs/${encodeURIComponent(isbn)}/${encodeURIComponent(foundFile.filename)}`;
                shotsCount++;
              } else {
                shots[s] = `/proofs/${encodeURIComponent(isbn)}/${encodeURIComponent(expectedName)}`;
              }
            }

            const title = m.title || m.journalName || (isMustang ? 'Mustang Journal Proof' : 'Jaguar Journal Proof');
            const lotNumber = m.lotNumber || (isMustang ? 'JournalVerificationImages' : 'Lot-159J');
            const boxNumber = m.boxNumber || '';

            items.push({
              isbn,
              baseIsbn: isbn,
              lotNumber,
              boxNumber,
              copyNumber: 1,
              folderPath: s3Item.s3Path,
              shotsCount,
              isComplete: shotsCount >= 7,
              shots,
              shot1Url: shots[1],
              shot2Url: shots[2],
              shot3Url: shots[3],
              shot4Url: shots[4],
              shot5Url: shots[5],
              shot6Url: shots[6],
              shot7Url: shots[7],
              modifiedAt: s3Item.date,
              metadata: {
                isbn,
                lotNumber,
                boxNumber,
                bookDetails: {
                  title,
                  authors: m.author || '',
                  publisher: m.publisher || '',
                  publishYear: m.publicationYear || '',
                  printIssn: m.printIssn || '',
                  volume: m.volume || '',
                  issues: m.issues || '',
                  source: 'AWS S3 & Manifest'
                },
                s3Upload: {
                  cloudVerified: shotsCount >= 7,
                  fileCount: s3Item.files?.length || shotsCount,
                  s3FolderUri: `s3://${targetBucket}/${s3Item.s3Path}`,
                  uploadedAt: s3Item.date
                }
              }
            });
          }
        }
      } catch (s3Err) {
        console.warn('[/api/gallery/list S3 Integration Warning]:', s3Err.message);
      }
    }

    items.sort((a, b) => new Date(b.modifiedAt || 0) - new Date(a.modifiedAt || 0));
    res.json({ items, total: items.length });
  } catch (err) {
    console.error('Error fetching gallery:', err);
    res.status(500).json({ error: 'Failed to read verification proofs directory' });
  }
});

app.delete('/api/gallery/:isbn', async (req, res) => {
  try {
    const cleanIsbn = sanitizeIsbn(req.params.isbn);
    const folderPath = path.join(config.storagePath, cleanIsbn);

    if (fs.existsSync(folderPath)) {
      await fs.remove(folderPath);
    }

    res.json({ success: true, isbn: cleanIsbn });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete proof folder' });
  }
});

// =============================================================
// BOOK PHYSICAL INSPECTION & ARUN PRE-PROCESSING REPORT APIs
// =============================================================

// 1. List available Lots + DB info + recent auto-generated reports
app.get('/api/inspections/lots', async (req, res) => {
  try {
    const client = req.query.client || config.activeClient || 'Jaguar';
    const isMustang = client.toLowerCase() === 'mustang';
    const lotSet = new Set();

    // Always surface Lot-160J, Lot-159J, Lot-156J for Jaguar
    if (!isMustang) {
      lotSet.add('Lot-160J');
      lotSet.add('Lot-159J');
      lotSet.add('Lot-156J');
    } else {
      lotSet.add('JournalVerificationImages');
    }

    // Add lots from manifest
    for (const item of (manifestData.items || [])) {
      const lot = String(item.lotNumber || '').trim();
      if (!lot) continue;
      const itemIsJag = isJaguarLot(lot, undefined, item.client);
      if ((!isMustang && itemIsJag) || (isMustang && !itemIsJag)) {
        lotSet.add(lot);
      }
    }

    // Add lots from existing DB inspections
    for (const rec of listInspections({ client })) {
      if (rec.lotNumber) lotSet.add(rec.lotNumber);
    }

    const lots = Array.from(lotSet).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const reports = getLatestGeneratedReports();

    res.json({
      client,
      lots,
      dbInfo: getDbInfo(),
      latestReports: reports,
      dispositions: FINAL_DISPOSITIONS,
      checklistKeys: CHECKLIST_KEYS
    });
  } catch (err) {
    console.error('[Inspections Lots Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Unified Lot Inspection Queue (Manifest + S3 Photos + Local Proofs + DB Inspection Status)
app.get('/api/inspections/queue', async (req, res) => {
  try {
    const client = req.query.client || config.activeClient || 'Jaguar';
    const isMustang = client.toLowerCase() === 'mustang';
    const lotNumber = String(req.query.lotNumber || (isMustang ? 'JournalVerificationImages' : 'Lot-159J')).trim();
    const filter = String(req.query.filter || 'all').toLowerCase(); // all | pending | inspected | ok | held | missing_edition
    const search = String(req.query.search || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 60));

    const bucket = isMustang ? 'innoscanmussgp1-s3' : 'innoscanjagjx1-s3';
    const prefix = isMustang ? 'innoscanmussgp1/JournalVerificationImages/' : `Phase-09/${lotNumber}/`;

    let s3Map = new Map();
    try {
      const s3Data = await loadS3ExplorerData({ targetBucket: bucket, basePrefix: prefix, forceRefresh: false, client: isMustang ? 'Mustang' : 'Jaguar' });
      s3Map = s3Data.isbns || new Map();
    } catch (e) {
      // Lot may not have S3 objects yet (e.g., new Lot-160J)
    }

    // Build DB inspection lookup
    const dbLotInspections = listInspections({ lotNumber });
    const dbAllInspections = listInspections();
    const dbByIsbn = new Map();
    for (const r of dbAllInspections) {
      if (!dbByIsbn.has(r.isbn)) dbByIsbn.set(r.isbn, r);
      if (r.baseIsbn && !dbByIsbn.has(r.baseIsbn)) dbByIsbn.set(r.baseIsbn, r);
    }
    for (const r of dbLotInspections) {
      dbByIsbn.set(r.isbn, r);
      if (r.baseIsbn) dbByIsbn.set(r.baseIsbn, r);
    }

    // Build Manifest lookup for this lot
    const manifestItems = (manifestData.items || []).filter(it => {
      if (isMustang) {
        return (it.client || '').toLowerCase() === 'mustang' || (it.reason || '').toLowerCase().includes('mustang');
      }
      return isMatchingLotNumber(it.lotNumber || '', lotNumber);
    });
    const manifestByIsbn = new Map();
    for (const m of manifestItems) {
      const key = String(m.isbn || '').trim();
      if (key) manifestByIsbn.set(key, m);
    }

    // Merge all sources: S3 + Manifest + DB Inspections
    const mergedMap = new Map();

    // Source A: Manifest items for this lot
    for (const m of manifestItems) {
      const isbn = String(m.isbn || '').trim();
      if (!isbn) continue;
      mergedMap.set(isbn, { isbn, manifest: m, s3: s3Map.get(isbn) || null, db: dbByIsbn.get(isbn) || null });
    }

    // Source B: S3 items not in manifest
    for (const [isbn, s3Entry] of s3Map.entries()) {
      if (!mergedMap.has(isbn)) {
        mergedMap.set(isbn, { isbn, manifest: manifestByIsbn.get(isbn) || null, s3: s3Entry, db: dbByIsbn.get(isbn) || null });
      }
    }

    // Source C: DB inspected items in this lot (including Excess / Others)
    for (const rec of dbLotInspections) {
      if (!mergedMap.has(rec.isbn)) {
        mergedMap.set(rec.isbn, { isbn: rec.isbn, manifest: manifestByIsbn.get(rec.isbn) || null, s3: s3Map.get(rec.isbn) || null, db: rec });
      }
    }

    const queueAll = [];
    let stats = {
      total: 0,
      inspected: 0,
      pending: 0,
      okForScanning: 0,
      heldOrRejected: 0,
      missingEditionNotice: 0,
      withS3Images: 0,
      excessCount: 0
    };

    for (const [isbn, entry] of mergedMap.entries()) {
      const m = entry.manifest || {};
      const s3 = entry.s3;
      const db = entry.db;

      const partsCount = s3 ? (s3.partsCount || detectPartsCount(s3.files)) : (parseInt(db?.part || m.parts, 10) || 1);
      const canonicalFiles = s3 ? (s3.canonicalFiles || getCanonicalJournalFiles(s3.files, partsCount)) : [];
      const shots = s3
        ? (s3.shots || verifyJournalShots(s3.files, partsCount))
        : { frontCover: false, backCover: false, titlePage: false, spine: false, editionNotice: false, boxA: false, boxB: false, allComplete: false, allPartsComplete: false };

      const s3PhotoPaths = s3 ? buildS3PhotoPathsFromFiles(bucket, canonicalFiles) : (db?.s3PhotoPaths || buildS3PhotoPathsFromFiles(bucket, []));
      const photos = canonicalFiles.map((f) => ({
        filename: f.filename,
        key: f.key,
        size: f.size || 0,
        shotType: getShotType(f.filename),
        part: getPartNumber(f.filename),
        s3Uri: `s3://${bucket}/${f.key}`,
        previewUrl: `/api/s3/image-proxy?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(f.key)}`
      }));

      // Fallback to local disk proofs if no S3 photos exist yet
      let localFolder = null;
      if (photos.length === 0) {
        const localDir = path.join(config.storagePath, sanitizeIsbn(isbn));
        if (fs.existsSync(localDir)) {
          localFolder = localDir;
          try {
            const localFiles = fs.readdirSync(localDir).filter(f => /\.(jpg|jpeg|png|webp)$/i.test(f));
            for (const lf of localFiles) {
              const st = getShotType(lf);
              photos.push({
                filename: lf,
                key: lf,
                size: 0,
                shotType: st,
                part: getPartNumber(lf),
                s3Uri: db?.imageVerificationPath ? `${db.imageVerificationPath.replace(/\/$/, '')}/${lf}` : '',
                previewUrl: `/proofs/${encodeURIComponent(sanitizeIsbn(isbn))}/${encodeURIComponent(lf)}`
              });
              if (st === 'front') shots.frontCover = true;
              if (st === 'back') shots.backCover = true;
              if (st === 'title') shots.titlePage = true;
              if (st === 'spine') shots.spine = true;
              if (st === 'edition') shots.editionNotice = true;
              if (st === 'boxA') shots.boxA = true;
              if (st === 'boxB') shots.boxB = true;
            }
          } catch {}
        }
      }

      const journalName = db?.journalName || m.title || m.journalName || (s3 ? 'Captured Journal' : '');
      const printIssn = db?.printIssn || m.printIssn || '';
      const publisher = db?.publisher || m.publisher || '';
      const pubYear = db?.pubYear || m.publicationYear || '';
      const volume = db?.volume || m.volume || '';
      const manifestIssue = m.issues || '';
      const issue = db?.issue || manifestIssue || '';
      const boxNumber = db?.boxNumber || m.boxNumber || '';
      const imageVerificationPath = s3?.s3Path || db?.imageVerificationPath || (localFolder ? `s3://${bucket}/${prefix}${isbn}/` : '');

      stats.total++;
      if (s3) stats.withS3Images++;
      if (!shots.editionNotice && photos.length > 0) stats.missingEditionNotice++;
      if (db) {
        stats.inspected++;
        if (db.finalDisposition === 'OK for Scanning' && db.releaseForScanning) {
          stats.okForScanning++;
        } else {
          stats.heldOrRejected++;
        }
        if ((db.finalDisposition || '').toLowerCase().startsWith('excess')) {
          stats.excessCount++;
        }
      } else {
        stats.pending++;
      }

      const itemObj = {
        sNo: m.sNo ? parseInt(m.sNo, 10) : 999999,
        isbn,
        lotNumber: db?.lotNumber || m.lotNumber || lotNumber,
        boxNumber,
        part: db?.part || String(partsCount || 1),
        partsCount,
        client: db?.client || client,
        printIssn,
        journalName,
        publisher,
        pubYear: String(pubYear),
        volume: String(volume),
        issue: String(issue),
        manifestIssue: String(manifestIssue),
        imageVerificationPath,
        s3PhotoPaths,
        photos,
        shots: {
          frontCover: Boolean(shots.frontCover),
          backCover: Boolean(shots.backCover),
          titlePage: Boolean(shots.titlePage),
          spine: Boolean(shots.spine),
          editionNotice: Boolean(shots.editionNotice),
          boxA: Boolean(shots.boxA),
          boxB: Boolean(shots.boxB),
          allComplete: Boolean(shots.allComplete)
        },
        hasS3Images: Boolean(s3),
        inManifest: Boolean(entry.manifest),
        captureDate: s3?.date || '',
        inspection: db || null
      };

      // Filter
      if (filter === 'pending' && db) continue;
      if (filter === 'inspected' && !db) continue;
      if (filter === 'ok' && !(db && db.finalDisposition === 'OK for Scanning' && db.releaseForScanning)) continue;
      if (filter === 'held' && !(db && !(db.finalDisposition === 'OK for Scanning' && db.releaseForScanning))) continue;
      if (filter === 'missing_edition' && shots.editionNotice) continue;

      if (search) {
        const hay = `${isbn} ${journalName} ${printIssn} ${boxNumber} ${publisher} ${db?.finalDisposition || ''} ${db?.phRemarks || ''}`.toLowerCase();
        if (!hay.includes(search)) continue;
      }

      queueAll.push(itemObj);
    }

    // Sort: S3 items with missing edition or pending first, or by sNo
    queueAll.sort((a, b) => (a.sNo - b.sNo) || a.isbn.localeCompare(b.isbn));

    const totalFiltered = queueAll.length;
    const startIdx = (page - 1) * limit;
    const items = queueAll.slice(startIdx, startIdx + limit);
    const latestReports = getLatestGeneratedReports(lotNumber);

    res.json({
      lotNumber,
      client,
      items,
      total: totalFiltered,
      page,
      limit,
      totalPages: Math.ceil(totalFiltered / limit) || 1,
      stats,
      lotGateReady: stats.total > 0 && stats.pending === 0 && stats.heldOrRejected === 0,
      latestAutoReport: latestReports[0] || null,
      dbInfo: getDbInfo()
    });
  } catch (err) {
    console.error('[Inspections Queue Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Duplicate Check + Lookup for a specific ISBN / Title+Volume+Issue
app.get('/api/inspections/lookup/:isbn', async (req, res) => {
  try {
    const cleanIsbn = String(req.params.isbn || '').trim();
    const journalName = String(req.query.journalName || '').trim();
    const volume = String(req.query.volume || '').trim();
    const issue = String(req.query.issue || '').trim();
    const printIssn = String(req.query.printIssn || '').trim();

    const existingInspections = getInspectionsByIsbn(cleanIsbn);
    const manifestMatch = findManifestItem(cleanIsbn) || findManifestItem(getBaseIsbn(cleanIsbn)) || null;

    const effTitle = journalName || manifestMatch?.title || '';
    const effVol = volume || manifestMatch?.volume || '';
    const effIss = issue || manifestMatch?.issues || '';
    const effIssn = printIssn || manifestMatch?.printIssn || '';

    const dbDuplicates = findDuplicateInspections({
      isbn: cleanIsbn,
      journalName: effTitle,
      volume: effVol,
      issue: effIss,
      printIssn: effIssn
    });

    // Also check manifest for same Title/ISSN + Volume + Issue under a different ISBN
    const manifestDuplicates = [];
    if ((effTitle || effIssn) && effVol && effIss) {
      const nTitle = effTitle.toLowerCase();
      const nIssn = effIssn.toLowerCase();
      const nVol = String(effVol).toLowerCase();
      const nIss = String(effIss).toLowerCase();
      for (const m of (manifestData.items || [])) {
        const mIsbn = String(m.isbn || '').trim();
        if (mIsbn === cleanIsbn) continue;
        const sameJ = (nTitle && (m.title || '').toLowerCase() === nTitle) || (nIssn && (m.printIssn || '').toLowerCase() === nIssn);
        if (sameJ && String(m.volume || '').toLowerCase() === nVol && String(m.issues || '').toLowerCase() === nIss) {
          manifestDuplicates.push({
            isbn: mIsbn,
            lotNumber: m.lotNumber || '',
            boxNumber: m.boxNumber || '',
            title: m.title || '',
            volume: m.volume || '',
            issue: m.issues || '',
            source: 'Manifest'
          });
          if (manifestDuplicates.length >= 10) break;
        }
      }
    }

    res.json({
      isbn: cleanIsbn,
      existingInspections,
      manifestMatch,
      duplicateMatches: [
        ...dbDuplicates.map(d => ({
          isbn: d.isbn,
          lotNumber: d.lotNumber,
          boxNumber: d.boxNumber,
          title: d.journalName,
          volume: d.volume,
          issue: d.issue,
          finalDisposition: d.finalDisposition,
          source: 'Inspection DB'
        })),
        ...manifestDuplicates
      ]
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. List all saved inspections from SQLite DB
app.get('/api/inspections', (req, res) => {
  try {
    const items = listInspections({
      lotNumber: req.query.lotNumber || '',
      client: req.query.client || '',
      disposition: req.query.disposition || '',
      search: req.query.search || ''
    });
    res.json({ items, total: items.length, dbInfo: getDbInfo() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Save / Update Physical Book Inspection to SQLite DB + Auto-Generate Arun's Inventory Report
app.post('/api/inspections', async (req, res) => {
  try {
    const body = req.body || {};
    const isbn = String(body.isbn || '').trim();
    const finalDisposition = String(body.finalDisposition || '').trim();
    const checklist = body.checklist || {};
    const phRemarks = String(body.phRemarks || '').trim();

    if (!isbn) {
      return res.status(400).json({ error: 'ISBN / Identifier is required.' });
    }
    if (!finalDisposition || !FINAL_DISPOSITIONS.includes(finalDisposition)) {
      return res.status(400).json({ error: 'Please select a valid Final Disposition from the checklist.' });
    }

    // Verify all 12 checklist items are explicitly marked Pass or Fail
    const unanswered = CHECKLIST_KEYS.filter(k => checklist[k] !== 'pass' && checklist[k] !== 'fail');
    if (unanswered.length > 0) {
      return res.status(400).json({
        error: `Please complete all 12 inspection checklist items (${unanswered.length} remaining).`,
        unanswered
      });
    }

    const failedItems = CHECKLIST_KEYS.filter(k => checklist[k] === 'fail');

    // Enforce Guideline Rule: Only journals passing ALL checklist items may be marked "OK for Scanning"
    if (finalDisposition === 'OK for Scanning' && failedItems.length > 0) {
      return res.status(400).json({
        error: 'Cannot mark as "OK for Scanning" while one or more checklist items are marked Fail. Please place on Hold or select the appropriate rejection disposition.',
        failedItems
      });
    }

    // Enforce Guideline Rule: Record reason and supporting evidence for every rejected or held journal
    if (finalDisposition !== 'OK for Scanning' && phRemarks.length < 3) {
      return res.status(400).json({
        error: 'PH Remarks (reason and supporting evidence) are mandatory for every held, rejected, or exception journal.'
      });
    }

    const saved = upsertInspection({
      ...body,
      isbn,
      baseIsbn: getBaseIsbn(isbn),
      station: body.station || config.watermarkStation || os.hostname() || 'Station-01'
    });

    // Schedule non-blocking background report regeneration in worker thread so save responds immediately
    scheduleAutoGenerateArunReport(
      saved.lotNumber || 'Lot-160J',
      saved.client || config.activeClient || 'Jaguar',
      'auto_inspection_save'
    );

    res.json({
      success: true,
      inspection: saved,
      autoReport: null
    });
  } catch (err) {
    console.error('[Save Inspection Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// Debounced background scheduler for Arun's Pre-Processing Inventory Report
// Offloads heavy XLSX serialization to a worker thread and debounces 45s so active book scanning stays 0ms-lag
const autoReportTimers = new Map();
function scheduleAutoGenerateArunReport(lotNumber, client = 'Jaguar', triggerReason = 'scan_modal_verified') {
  const key = `${client}::${lotNumber || 'Lot-160J'}`;
  if (autoReportTimers.has(key)) {
    clearTimeout(autoReportTimers.get(key));
  }
  const timer = setTimeout(() => {
    autoReportTimers.delete(key);
    autoGenerateArunInventoryReport(lotNumber || 'Lot-160J', client, triggerReason)
      .catch((err) => console.warn('[Auto Report Background Warning]', err.message));
  }, 45000);
  autoReportTimers.set(key, timer);
}

// 5b. Save Physical Details Verification from Scan Modal (OK for Scanning OR Multi-Hold Discrepancies)
app.post('/api/verify-physical', async (req, res) => {
  try {
    const body = req.body || {};
    const isbn = String(body.isbn || '').trim();
    const status = String(body.status || 'ok').toLowerCase(); // 'ok' | 'hold'
    const client = String(body.client || config.activeClient || 'Jaguar').trim();
    const lotNumber = String(body.lotNumber || '').trim();
    const boxNumber = String(body.boxNumber || '').trim();
    const manifestDetails = body.manifestDetails || {};
    const holdReasons = Array.isArray(body.holdReasons) ? body.holdReasons : [];
    const correctedValues = body.correctedValues || {};
    const additionalRemarks = String(body.additionalRemarks || '').trim();

    if (!isbn) {
      return res.status(400).json({ error: 'ISBN is required.' });
    }

    // Build 12-item checklist state from verification modal decision
    const checklist = {};
    for (const key of CHECKLIST_KEYS) checklist[key] = 'pass';

    let finalDisposition = 'OK for Scanning';
    let phRemarks = additionalRemarks || 'All physical details verified against manifest — OK for Scanning.';

    let effIssn = String(manifestDetails.printIssn || '').trim();
    let effYear = String(manifestDetails.publicationYear || '').trim();
    let effVol = String(manifestDetails.volume || '').trim();
    let effIssue = String(manifestDetails.issue || '').trim();
    let effPub = String(manifestDetails.publisher || '').trim();
    let effPart = String(manifestDetails.partsInPackingList ?? '1');

    if (status === 'hold') {
      if (holdReasons.length === 0) {
        return res.status(400).json({ error: 'Select at least one Hold reason.' });
      }

      const reasonSummaryParts = [];
      const reasonMeta = {
        wrong_issn: { label: 'Wrong Print ISSN', manifest: manifestDetails.printIssn || '—' },
        wrong_year: { label: 'Wrong Year', manifest: manifestDetails.publicationYear || '—' },
        wrong_volume: { label: 'Wrong Volume', manifest: manifestDetails.volume || '—' },
        wrong_issue: { label: 'Wrong Issue', manifest: manifestDetails.issue || '—' },
        wrong_publisher: { label: 'Wrong Publisher', manifest: manifestDetails.publisher || '—' },
        no_part_in_manifest: { label: 'No part in manifest', manifest: `${manifestDetails.partsInPackingList ?? 0} Part(s)` },
        part_not_complete: { label: 'Part not complete', manifest: `${manifestDetails.partsInPackingList ?? 0} Part(s)` }
      };

      for (const r of holdReasons) {
        const corr = String(correctedValues[r] || '').trim();
        const meta = reasonMeta[r] || { label: r, manifest: '—' };
        reasonSummaryParts.push(`Hold – ${meta.label} (Manifest: ${meta.manifest} -> Physical: ${corr || 'N/A'})`);

        if (r === 'wrong_issn') {
          checklist.id_year_isbn_issn = 'fail';
          if (corr) effIssn = corr;
        } else if (r === 'wrong_year') {
          checklist.id_year_isbn_issn = 'fail';
          if (corr) effYear = corr;
        } else if (r === 'wrong_volume') {
          checklist.id_volume_issue = 'fail';
          if (corr) effVol = corr;
        } else if (r === 'wrong_issue') {
          checklist.id_volume_issue = 'fail';
          if (corr) effIssue = corr;
        } else if (r === 'wrong_publisher') {
          checklist.auth_publisher_checked = 'fail';
          if (corr) effPub = corr;
        } else if (r === 'no_part_in_manifest') {
          checklist.cond_covers_edition_parts = 'fail';
          if (corr) effPart = corr;
        } else if (r === 'part_not_complete') {
          checklist.cond_covers_edition_parts = 'fail';
          if (corr) effPart = corr;
        }
      }

      if (holdReasons.includes('no_part_in_manifest')) {
        finalDisposition = 'Incomplete Part Set – No part number listed in the packing list but with part number in the physical copy';
      } else if (holdReasons.includes('part_not_complete')) {
        finalDisposition = 'Damaged / Incomplete / Unscannable';
      } else {
        finalDisposition = 'On Hold — For Review';
      }

      phRemarks = reasonSummaryParts.join('; ') + (additionalRemarks ? ` | Remarks: ${additionalRemarks}` : '');
    }

    // Resolve S3 folder URI if already configured/known
    const isMustang = client.toLowerCase() === 'mustang';
    const bucket = isMustang ? 'innoscanmussgp1-s3' : 'innoscanjagjx1-s3';
    const prefix = isMustang ? 'innoscanmussgp1/JournalVerificationImages/' : `Phase-09/${lotNumber || 'Lot-160J'}/`;
    const existingMeta = readIsbnMetadata(sanitizeIsbn(isbn));
    const imageVerificationPath = existingMeta?.s3Upload?.s3FolderUri || `s3://${bucket}/${prefix}${sanitizeIsbn(isbn)}/`;

    const saved = upsertInspection({
      isbn,
      baseIsbn: getBaseIsbn(isbn),
      lotNumber,
      boxNumber,
      part: effPart,
      client,
      printIssn: effIssn,
      journalName: String(manifestDetails.title || '').trim(),
      publisher: effPub,
      pubYear: effYear,
      volume: effVol,
      issue: effIssue,
      manifestIssue: String(manifestDetails.issue || '').trim(),
      imageVerificationPath,
      s3PhotoPaths: {},
      checklist,
      finalDisposition,
      phRemarks,
      inspectorName: String(body.inspectorName || config.watermarkStation || 'Inventory Operator'),
      station: config.watermarkStation || os.hostname() || 'Station-01',
      source: 'SCAN_VERIFY_MODAL'
    });

    // Debounced background report regeneration so scan / capture flow remains 0ms-lag instant
    scheduleAutoGenerateArunReport(
      lotNumber || 'Lot-160J',
      client,
      status === 'hold' ? 'scan_modal_hold' : 'scan_modal_verified_ok'
    );

    res.json({
      success: true,
      inspection: saved
    });
  } catch (err) {
    console.error('[Verify Physical Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// 6. Delete an inspection record
app.delete('/api/inspections/:id', (req, res) => {
  try {
    const deleted = deleteInspection(req.params.id);
    res.json({ success: deleted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Audit Log for compliance tracking
app.get('/api/inspections/audit', (req, res) => {
  try {
    const logs = getAuditLogs(req.query.isbn || '', parseInt(req.query.limit, 10) || 100);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Arun's Pre-Processing Inventory Report Status & Manual Trigger
app.get('/api/inspections/report/status', (req, res) => {
  try {
    const lotNumber = req.query.lotNumber || '';
    const reports = getLatestGeneratedReports(lotNumber);
    res.json({ reports, latest: reports[0] || null, dbInfo: getDbInfo() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inspections/report/generate', async (req, res) => {
  try {
    const lotNumber = req.body?.lotNumber || 'Lot-160J';
    const client = req.body?.client || config.activeClient || 'Jaguar';
    const report = await autoGenerateArunInventoryReport(lotNumber, client, 'manual_generate');
    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 9. Download Arun's Pre-Processing Inventory & Inspection Report (.xlsx or .csv)
app.get('/api/inspections/report/download', async (req, res) => {
  try {
    const lotNumber = String(req.query.lotNumber || 'Lot-160J').trim();
    const client = String(req.query.client || config.activeClient || 'Jaguar').trim();
    const scope = String(req.query.scope || 'full').toLowerCase();
    const format = String(req.query.format || 'xlsx').toLowerCase();

    const qcResult = await generateJaguarQcExport({
      targetLot: lotNumber,
      scope,
      client
    });

    // Also persist the latest generated report copy on disk and log it
    const safeLot = lotNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
    const reportsDir = getDbInfo().reportsDir;
    fs.ensureDirSync(reportsDir);
    const xlsxBuffer = await writeXlsxWorkbookAsync(qcResult.wb);
    const savedFilename = `${safeLot}_Arun_PreProcessing_Inventory_Report.xlsx`;
    const savedFilePath = path.join(reportsDir, savedFilename);
    await fs.writeFile(savedFilePath, xlsxBuffer);

    recordGeneratedReport({
      lotNumber,
      client,
      filename: savedFilename,
      filePath: savedFilePath,
      totalBooks: qcResult.totalCount,
      inspectedCount: qcResult.inspectedCount,
      okForScanningCount: qcResult.okCount,
      heldRejectedCount: qcResult.heldRejectedCount,
      pendingCount: qcResult.pendingCount,
      triggerReason: 'download_export'
    });

    if (format === 'csv') {
      const formatCsvField = (val) => {
        if (val === null || val === undefined) return '';
        const s = String(val);
        if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      };
      const csvContent = '\uFEFF' + qcResult.rows.map(r => r.map(formatCsvField).join(',')).join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeLot}_Arun_Inventory_Inspection_Report.csv"`);
      return res.status(200).send(csvContent);
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${savedFilename}"`);
    return res.status(200).send(xlsxBuffer);
  } catch (err) {
    console.error('[Arun Report Download Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// Serve frontend in production
const FRONTEND_DIST = path.resolve(__dirname, '../frontend/dist');
if (fs.existsSync(FRONTEND_DIST)) {
  app.use(express.static(FRONTEND_DIST));
  app.get('*', (req, res) => {
    res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
  });
}

// Start HTTP server
const httpServer = http.createServer(app);
httpServer.keepAliveTimeout = 65000;
httpServer.headersTimeout = 66000;
httpServer.requestTimeout = 120000;
httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[CRITICAL ERROR] Port ${PORT} is already occupied by another running instance!`);
    console.error(`To release port ${PORT} on Windows, run this in CMD or PowerShell:`);
    console.error(`  taskkill /F /IM node.exe`);
    console.error(`Then start again: npm run dev\n`);
    process.exit(1);
  } else {
    console.error('[HTTP Server Error]', err);
  }
});
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`====================================================`);
  console.log(`  VERIFICATION IMAGES SERVER`);
  console.log(`  HTTP (PC Local):  http://localhost:${PORT}`);
  const ips = getNetworkIps();
  ips.forEach(ip => console.log(`  LAN HTTP:         http://${ip.address}:${PORT} (${ip.interface})`));
  console.log(`  Storage Root:     ${config.storagePath}`);
  console.log(`====================================================`);
  // Warm in-memory indexes asynchronously right after listening so UI loads instantaneously
  setImmediate(() => {
    refreshDiskBoxesIndexAsync().catch(() => {});
    refreshMetadataIndexAsync().catch(() => {});
  });
});

// Start HTTPS server for Mobile Devices (LAN local environments)
if (sslOptions && !process.env.RENDER) {
  try {
    const httpsServer = https.createServer(sslOptions, app);
    httpsServer.keepAliveTimeout = 65000;
    httpsServer.headersTimeout = 66000;
    httpsServer.requestTimeout = 120000;
    httpsServer.on('error', (err) => {
      console.warn('[HTTPS Server] LAN HTTPS listener warning (cloud/restricted port mode):', err.message);
    });
    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
      const ips = getNetworkIps();
      console.log(`  HTTPS (Mobile):   https://localhost:${HTTPS_PORT}`);
      ips.forEach(ip => console.log(`  Mobile HTTPS:     https://${ip.address}:${HTTPS_PORT}`));
      console.log(`====================================================`);
    });
  } catch (e) {
    console.warn('Could not start local HTTPS server:', e.message);
  }
}

// -------------------------------------------------------------
// Auto-Startup Daemon: Cleanup Metadata, Auto-Discover Peers & Sync
// -------------------------------------------------------------
setTimeout(async () => {
  console.log('[System Daemon] Starting UDP auto-discovery for peer workstations...');
  setupPeerDiscovery();

  if (config.peerSyncEnabled) {
    console.log('[System Daemon] Scanning local network for peer workstations...');
    scanLocalSubnetForPeers().catch(() => {});
  }

  console.log('[System Daemon] Running initial metadata migration & cleanup...');
  await migrateAllLegacyMetadata();

  if (config.peerSyncEnabled) {
    console.log(`[System Daemon] Syncing manifest & box shots from Box Station peer PCs (mode=${config.peerSyncMode || 'box_only'})...`);
    await syncManifestFromPeers();
    await syncAllBoxShotsFromPeer();
    if (config.peerSyncMode === 'full_mirror') {
      await syncAllJournalsFromPeer();
    }
  }

  console.log('[System Daemon] Scanning for unuploaded journals on disk to automatically upload to S3...');
  await scanAllPendingJournalsForS3();
}, 3000);

// Background peer box sync every 12 seconds (real-time push delivers new box shots instantly; this catches any missed shots with 0 disk overhead)
setInterval(() => {
  if (!config.peerSyncEnabled) return;
  syncAllBoxShotsFromPeer().catch(() => {});
  if (config.peerSyncMode === 'full_mirror') {
    syncAllJournalsFromPeer().catch(() => {});
  }
}, 12000);

// Lightweight manifest version check every 15 seconds (~120 bytes per peer; pulls full manifest only when PC 1 imports/updates)
setInterval(() => {
  if (!config.peerSyncEnabled) return;
  syncManifestFromPeers().catch(() => {});
}, 15000);

// Periodic subnet re-scan fallback every 60s when no peer is currently reachable (e.g. UDP broadcast blocked or PC booted later)
setInterval(() => {
  if (!config.peerSyncEnabled) return;
  if (!isPeerReachable()) {
    scanLocalSubnetForPeers().catch(() => {});
  }
}, 60000);

// Background S3 scan every 90 seconds (protected by isScanningS3 mutex & event-loop yielding)
setInterval(() => {
  scanAllPendingJournalsForS3().catch(() => {});
}, 90000);



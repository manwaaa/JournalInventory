import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(__dirname, '../data');
const DB_PATH = path.join(DATA_DIR, 'inspections.db');
const JSON_FALLBACK_PATH = path.join(DATA_DIR, 'inspections_db.json');

export const CHECKLIST_KEYS = [
  // Identification and Approval
  'id_title_matches',
  'id_volume_issue',
  'id_year_isbn_issn',
  // Authenticity and Provenance
  'auth_publisher_checked',
  'auth_no_unauthorized',
  'auth_verified_refs',
  // Duplicate Check
  'dup_records_checked',
  'dup_not_already_sourced',
  // Completeness and Physical Condition
  'cond_complete_pages',
  'cond_covers_edition_parts',
  'cond_no_page_defects',
  'cond_no_contamination'
];

export const FINAL_DISPOSITIONS = [
  'OK for Scanning',
  'Counterfeit / Authenticity or Provenance Unverified',
  'Duplicate',
  'Damaged / Incomplete / Unscannable',
  'Incorrect / Not an Approved Title',
  'On Hold — For Review',
  'Incomplete Part Set – No part number listed in the packing list but with part number in the physical copy',
  'Excess – Physical copy received but not listed in the packing list and ILMS.',
  'Others – Physical copy received but not found in ILMS.'
];

let sqliteDb = null;
let useSqlite = false;
let jsonStore = { inspections: [], auditLogs: [], generatedReports: [] };

/**
 * Initialize SQLite database (via native node:sqlite on Node 22.5+/24+)
 * with automatic persistent JSON fallback for older Node runtimes.
 */
export async function initInspectionDb() {
  fs.ensureDirSync(DATA_DIR);
  fs.ensureDirSync(path.join(DATA_DIR, 'reports'));

  try {
    const sqliteModule = await import('node:sqlite');
    const DatabaseSync = sqliteModule.DatabaseSync;
    sqliteDb = new DatabaseSync(DB_PATH);
    sqliteDb.exec('PRAGMA journal_mode = WAL;');
    sqliteDb.exec('PRAGMA foreign_keys = ON;');

    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS book_inspections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        isbn TEXT NOT NULL,
        base_isbn TEXT NOT NULL,
        lot_number TEXT NOT NULL DEFAULT '',
        box_number TEXT NOT NULL DEFAULT '',
        part TEXT NOT NULL DEFAULT '1',
        client TEXT NOT NULL DEFAULT 'Jaguar',
        print_issn TEXT NOT NULL DEFAULT '',
        journal_name TEXT NOT NULL DEFAULT '',
        publisher TEXT NOT NULL DEFAULT '',
        pub_year TEXT NOT NULL DEFAULT '',
        volume TEXT NOT NULL DEFAULT '',
        issue TEXT NOT NULL DEFAULT '',
        manifest_issue TEXT NOT NULL DEFAULT '',
        image_verification_path TEXT NOT NULL DEFAULT '',
        s3_photo_paths_json TEXT NOT NULL DEFAULT '{}',
        checklist_json TEXT NOT NULL DEFAULT '{}',
        checklist_pass_count INTEGER NOT NULL DEFAULT 0,
        checklist_fail_count INTEGER NOT NULL DEFAULT 0,
        final_disposition TEXT NOT NULL,
        release_for_scanning INTEGER NOT NULL DEFAULT 0,
        ph_remarks TEXT NOT NULL DEFAULT '',
        inspector_name TEXT NOT NULL DEFAULT '',
        station TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'MANUAL',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(isbn, lot_number, part)
      );

      CREATE INDEX IF NOT EXISTS idx_inspections_isbn ON book_inspections(isbn);
      CREATE INDEX IF NOT EXISTS idx_inspections_base_isbn ON book_inspections(base_isbn);
      CREATE INDEX IF NOT EXISTS idx_inspections_lot ON book_inspections(lot_number);
      CREATE INDEX IF NOT EXISTS idx_inspections_disposition ON book_inspections(final_disposition);
      CREATE INDEX IF NOT EXISTS idx_inspections_title_vol_iss ON book_inspections(journal_name, volume, issue);

      CREATE TABLE IF NOT EXISTS inspection_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inspection_id INTEGER,
        isbn TEXT NOT NULL,
        lot_number TEXT NOT NULL DEFAULT '',
        part TEXT NOT NULL DEFAULT '1',
        action TEXT NOT NULL,
        previous_disposition TEXT,
        new_disposition TEXT NOT NULL,
        inspector_name TEXT NOT NULL DEFAULT '',
        ph_remarks TEXT NOT NULL DEFAULT '',
        changed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS generated_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lot_number TEXT NOT NULL,
        client TEXT NOT NULL DEFAULT 'Jaguar',
        filename TEXT NOT NULL,
        file_path TEXT NOT NULL,
        total_books INTEGER NOT NULL DEFAULT 0,
        inspected_count INTEGER NOT NULL DEFAULT 0,
        ok_for_scanning_count INTEGER NOT NULL DEFAULT 0,
        held_rejected_count INTEGER NOT NULL DEFAULT 0,
        pending_count INTEGER NOT NULL DEFAULT 0,
        trigger_reason TEXT NOT NULL DEFAULT 'auto_inspection_save',
        generated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_reports_lot ON generated_reports(lot_number, generated_at DESC);
    `);

    useSqlite = true;
    console.log(`[Inspection DB] SQLite initialized at ${DB_PATH}`);
  } catch (err) {
    console.warn(`[Inspection DB] node:sqlite unavailable (${err.message}); using persistent JSON DB at ${JSON_FALLBACK_PATH}`);
    useSqlite = false;
    if (fs.existsSync(JSON_FALLBACK_PATH)) {
      try {
        jsonStore = fs.readJsonSync(JSON_FALLBACK_PATH);
        if (!Array.isArray(jsonStore.inspections)) jsonStore.inspections = [];
        if (!Array.isArray(jsonStore.auditLogs)) jsonStore.auditLogs = [];
        if (!Array.isArray(jsonStore.generatedReports)) jsonStore.generatedReports = [];
      } catch (readErr) {
        console.warn('[Inspection DB] Failed reading JSON fallback store, starting fresh:', readErr.message);
      }
    } else {
      saveJsonFallback();
    }
  }
}

function saveJsonFallback() {
  if (!useSqlite) {
    fs.writeJsonSync(JSON_FALLBACK_PATH, jsonStore, { spaces: 2 });
  }
}

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  if (typeof str === 'object') return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function formatInspectionRow(row) {
  if (!row) return null;
  const checklist = safeJsonParse(row.checklist_json, {});
  const s3PhotoPaths = safeJsonParse(row.s3_photo_paths_json, {});
  return {
    id: row.id,
    isbn: row.isbn,
    baseIsbn: row.base_isbn,
    lotNumber: row.lot_number || '',
    boxNumber: row.box_number || '',
    part: row.part || '1',
    client: row.client || 'Jaguar',
    printIssn: row.print_issn || '',
    journalName: row.journal_name || '',
    publisher: row.publisher || '',
    pubYear: row.pub_year || '',
    volume: row.volume || '',
    issue: row.issue || '',
    manifestIssue: row.manifest_issue || '',
    imageVerificationPath: row.image_verification_path || '',
    s3PhotoPaths,
    checklist,
    checklistPassCount: Number(row.checklist_pass_count || 0),
    checklistFailCount: Number(row.checklist_fail_count || 0),
    finalDisposition: row.final_disposition,
    releaseForScanning: Boolean(row.release_for_scanning),
    phRemarks: row.ph_remarks || '',
    inspectorName: row.inspector_name || '',
    station: row.station || '',
    source: row.source || 'MANUAL',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function getDbInfo() {
  return {
    engine: useSqlite ? 'SQLite (node:sqlite)' : 'Persistent JSON Store',
    dbPath: useSqlite ? DB_PATH : JSON_FALLBACK_PATH,
    reportsDir: path.join(DATA_DIR, 'reports')
  };
}

export function upsertInspection(payload) {
  const now = new Date().toISOString();
  const isbn = String(payload.isbn || '').trim();
  const baseIsbn = String(payload.baseIsbn || isbn.replace(/(_Copy\d+|_Part\d+)+$/i, '')).trim();
  const lotNumber = String(payload.lotNumber || '').trim();
  const boxNumber = String(payload.boxNumber || '').trim();
  const part = String(payload.part || '1').trim() || '1';
  const client = String(payload.client || 'Jaguar').trim();

  const checklist = {};
  let passCount = 0;
  let failCount = 0;
  for (const key of CHECKLIST_KEYS) {
    const val = payload.checklist?.[key];
    if (val === 'pass' || val === true) {
      checklist[key] = 'pass';
      passCount++;
    } else if (val === 'fail' || val === false) {
      checklist[key] = 'fail';
      failCount++;
    } else {
      checklist[key] = null;
    }
  }

  const finalDisposition = String(payload.finalDisposition || '').trim();
  const isOkDisposition = finalDisposition.toLowerCase() === 'ok for scanning';
  const releaseForScanning = (isOkDisposition && failCount === 0 && passCount === CHECKLIST_KEYS.length) ? 1 : 0;

  const s3PhotoPathsJson = JSON.stringify(payload.s3PhotoPaths || {});
  const checklistJson = JSON.stringify(checklist);

  if (useSqlite) {
    const existing = sqliteDb
      .prepare('SELECT id, final_disposition, created_at FROM book_inspections WHERE isbn = ? AND lot_number = ? AND part = ?')
      .get(isbn, lotNumber, part);

    let savedId;
    if (existing) {
      sqliteDb.prepare(`
        UPDATE book_inspections SET
          base_isbn = ?,
          box_number = ?,
          client = ?,
          print_issn = ?,
          journal_name = ?,
          publisher = ?,
          pub_year = ?,
          volume = ?,
          issue = ?,
          manifest_issue = ?,
          image_verification_path = ?,
          s3_photo_paths_json = ?,
          checklist_json = ?,
          checklist_pass_count = ?,
          checklist_fail_count = ?,
          final_disposition = ?,
          release_for_scanning = ?,
          ph_remarks = ?,
          inspector_name = ?,
          station = ?,
          source = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        baseIsbn,
        boxNumber,
        client,
        String(payload.printIssn || '').trim(),
        String(payload.journalName || '').trim(),
        String(payload.publisher || '').trim(),
        String(payload.pubYear || '').trim(),
        String(payload.volume || '').trim(),
        String(payload.issue || '').trim(),
        String(payload.manifestIssue || '').trim(),
        String(payload.imageVerificationPath || '').trim(),
        s3PhotoPathsJson,
        checklistJson,
        passCount,
        failCount,
        finalDisposition,
        releaseForScanning,
        String(payload.phRemarks || '').trim(),
        String(payload.inspectorName || '').trim(),
        String(payload.station || '').trim(),
        String(payload.source || 'MANUAL').trim(),
        now,
        existing.id
      );
      savedId = existing.id;

      sqliteDb.prepare(`
        INSERT INTO inspection_audit_log (inspection_id, isbn, lot_number, part, action, previous_disposition, new_disposition, inspector_name, ph_remarks, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        savedId,
        isbn,
        lotNumber,
        part,
        'UPDATE',
        existing.final_disposition,
        finalDisposition,
        String(payload.inspectorName || '').trim(),
        String(payload.phRemarks || '').trim(),
        now
      );
    } else {
      const info = sqliteDb.prepare(`
        INSERT INTO book_inspections (
          isbn, base_isbn, lot_number, box_number, part, client,
          print_issn, journal_name, publisher, pub_year, volume, issue, manifest_issue,
          image_verification_path, s3_photo_paths_json,
          checklist_json, checklist_pass_count, checklist_fail_count,
          final_disposition, release_for_scanning, ph_remarks,
          inspector_name, station, source, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        isbn,
        baseIsbn,
        lotNumber,
        boxNumber,
        part,
        client,
        String(payload.printIssn || '').trim(),
        String(payload.journalName || '').trim(),
        String(payload.publisher || '').trim(),
        String(payload.pubYear || '').trim(),
        String(payload.volume || '').trim(),
        String(payload.issue || '').trim(),
        String(payload.manifestIssue || '').trim(),
        String(payload.imageVerificationPath || '').trim(),
        s3PhotoPathsJson,
        checklistJson,
        passCount,
        failCount,
        finalDisposition,
        releaseForScanning,
        String(payload.phRemarks || '').trim(),
        String(payload.inspectorName || '').trim(),
        String(payload.station || '').trim(),
        String(payload.source || 'MANUAL').trim(),
        now,
        now
      );
      savedId = Number(info.lastInsertRowid);

      sqliteDb.prepare(`
        INSERT INTO inspection_audit_log (inspection_id, isbn, lot_number, part, action, previous_disposition, new_disposition, inspector_name, ph_remarks, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        savedId,
        isbn,
        lotNumber,
        part,
        'CREATE',
        null,
        finalDisposition,
        String(payload.inspectorName || '').trim(),
        String(payload.phRemarks || '').trim(),
        now
      );
    }

    const row = sqliteDb.prepare('SELECT * FROM book_inspections WHERE id = ?').get(savedId);
    return formatInspectionRow(row);
  }

  // Fallback JSON DB
  const existingIdx = jsonStore.inspections.findIndex(
    (r) => r.isbn === isbn && (r.lot_number || '') === lotNumber && (r.part || '1') === part
  );
  const prevDisposition = existingIdx >= 0 ? jsonStore.inspections[existingIdx].final_disposition : null;
  const id = existingIdx >= 0 ? jsonStore.inspections[existingIdx].id : (jsonStore.inspections.length > 0 ? Math.max(...jsonStore.inspections.map(x => x.id)) + 1 : 1);
  const record = {
    id,
    isbn,
    base_isbn: baseIsbn,
    lot_number: lotNumber,
    box_number: boxNumber,
    part,
    client,
    print_issn: String(payload.printIssn || '').trim(),
    journal_name: String(payload.journalName || '').trim(),
    publisher: String(payload.publisher || '').trim(),
    pub_year: String(payload.pubYear || '').trim(),
    volume: String(payload.volume || '').trim(),
    issue: String(payload.issue || '').trim(),
    manifest_issue: String(payload.manifestIssue || '').trim(),
    image_verification_path: String(payload.imageVerificationPath || '').trim(),
    s3_photo_paths_json: s3PhotoPathsJson,
    checklist_json: checklistJson,
    checklist_pass_count: passCount,
    checklist_fail_count: failCount,
    final_disposition: finalDisposition,
    release_for_scanning: releaseForScanning,
    ph_remarks: String(payload.phRemarks || '').trim(),
    inspector_name: String(payload.inspectorName || '').trim(),
    station: String(payload.station || '').trim(),
    source: String(payload.source || 'MANUAL').trim(),
    created_at: existingIdx >= 0 ? jsonStore.inspections[existingIdx].created_at : now,
    updated_at: now
  };

  if (existingIdx >= 0) {
    jsonStore.inspections[existingIdx] = record;
  } else {
    jsonStore.inspections.push(record);
  }

  jsonStore.auditLogs.push({
    id: jsonStore.auditLogs.length + 1,
    inspection_id: id,
    isbn,
    lot_number: lotNumber,
    part,
    action: existingIdx >= 0 ? 'UPDATE' : 'CREATE',
    previous_disposition: prevDisposition,
    new_disposition: finalDisposition,
    inspector_name: record.inspector_name,
    ph_remarks: record.ph_remarks,
    changed_at: now
  });

  saveJsonFallback();
  return formatInspectionRow(record);
}

export function listInspections({ lotNumber = '', client = '', disposition = '', search = '' } = {}) {
  let rows = [];
  if (useSqlite) {
    const clauses = [];
    const params = [];

    if (lotNumber && lotNumber !== 'all') {
      clauses.push("LOWER(REPLACE(REPLACE(lot_number, ' ', ''), '-', '')) LIKE ?");
      params.push(`%${String(lotNumber).toLowerCase().replace(/[^a-z0-9]/g, '')}%`);
    }
    if (client && client !== 'all') {
      clauses.push('LOWER(client) = ?');
      params.push(String(client).toLowerCase());
    }
    if (disposition && disposition !== 'all') {
      clauses.push('final_disposition = ?');
      params.push(disposition);
    }
    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      clauses.push('(LOWER(isbn) LIKE ? OR LOWER(base_isbn) LIKE ? OR LOWER(journal_name) LIKE ? OR LOWER(print_issn) LIKE ? OR LOWER(box_number) LIKE ? OR LOWER(ph_remarks) LIKE ?)');
      params.push(q, q, q, q, q, q);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    rows = sqliteDb.prepare(`SELECT * FROM book_inspections ${where} ORDER BY updated_at DESC`).all(...params);
  } else {
    rows = jsonStore.inspections.filter((r) => {
      if (lotNumber && lotNumber !== 'all') {
        const normA = String(r.lot_number || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const normB = String(lotNumber).toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!normA.includes(normB) && !normB.includes(normA)) return false;
      }
      if (client && client !== 'all' && (r.client || '').toLowerCase() !== client.toLowerCase()) return false;
      if (disposition && disposition !== 'all' && r.final_disposition !== disposition) return false;
      if (search && search.trim()) {
        const q = search.trim().toLowerCase();
        const hay = `${r.isbn} ${r.base_isbn} ${r.journal_name} ${r.print_issn} ${r.box_number} ${r.ph_remarks}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  }

  return rows.map(formatInspectionRow);
}

export function getInspectionsByIsbn(isbn) {
  const clean = String(isbn || '').trim();
  const base = clean.replace(/(_Copy\d+|_Part\d+)+$/i, '');
  if (useSqlite) {
    const rows = sqliteDb
      .prepare('SELECT * FROM book_inspections WHERE isbn = ? OR base_isbn = ? ORDER BY updated_at DESC')
      .all(clean, base);
    return rows.map(formatInspectionRow);
  }
  return jsonStore.inspections
    .filter((r) => r.isbn === clean || r.base_isbn === base)
    .map(formatInspectionRow);
}

export function findDuplicateInspections({ isbn = '', journalName = '', volume = '', issue = '', printIssn = '' }) {
  const normTitle = String(journalName || '').trim().toLowerCase();
  const normVol = String(volume || '').trim().toLowerCase();
  const normIss = String(issue || '').trim().toLowerCase();
  const normIssn = String(printIssn || '').trim().toLowerCase();
  const cleanIsbn = String(isbn || '').trim();

  if (!normTitle && !normIssn) return [];

  const all = listInspections();
  return all.filter((rec) => {
    if (rec.isbn === cleanIsbn) return false;
    const recTitle = (rec.journalName || '').trim().toLowerCase();
    const recVol = (rec.volume || '').trim().toLowerCase();
    const recIss = (rec.issue || '').trim().toLowerCase();
    const recIssn = (rec.printIssn || '').trim().toLowerCase();

    const sameJournal = (normTitle && recTitle && recTitle === normTitle) || (normIssn && recIssn && recIssn === normIssn);
    const sameVol = normVol && recVol && recVol === normVol;
    const sameIss = normIss && recIss && recIss === normIss;
    return sameJournal && sameVol && sameIss;
  });
}

export function deleteInspection(id) {
  const numId = Number(id);
  if (useSqlite) {
    const info = sqliteDb.prepare('DELETE FROM book_inspections WHERE id = ?').run(numId);
    return info.changes > 0;
  }
  const before = jsonStore.inspections.length;
  jsonStore.inspections = jsonStore.inspections.filter((r) => r.id !== numId);
  saveJsonFallback();
  return jsonStore.inspections.length < before;
}

export function recordGeneratedReport(meta) {
  const now = new Date().toISOString();
  if (useSqlite) {
    const info = sqliteDb.prepare(`
      INSERT INTO generated_reports (
        lot_number, client, filename, file_path,
        total_books, inspected_count, ok_for_scanning_count,
        held_rejected_count, pending_count, trigger_reason, generated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(meta.lotNumber || ''),
      String(meta.client || 'Jaguar'),
      String(meta.filename || ''),
      String(meta.filePath || ''),
      Number(meta.totalBooks || 0),
      Number(meta.inspectedCount || 0),
      Number(meta.okForScanningCount || 0),
      Number(meta.heldRejectedCount || 0),
      Number(meta.pendingCount || 0),
      String(meta.triggerReason || 'auto_inspection_save'),
      now
    );
    return { id: Number(info.lastInsertRowid), ...meta, generatedAt: now };
  }

  const entry = {
    id: jsonStore.generatedReports.length + 1,
    lot_number: String(meta.lotNumber || ''),
    client: String(meta.client || 'Jaguar'),
    filename: String(meta.filename || ''),
    file_path: String(meta.filePath || ''),
    total_books: Number(meta.totalBooks || 0),
    inspected_count: Number(meta.inspectedCount || 0),
    ok_for_scanning_count: Number(meta.okForScanningCount || 0),
    held_rejected_count: Number(meta.heldRejectedCount || 0),
    pending_count: Number(meta.pendingCount || 0),
    trigger_reason: String(meta.triggerReason || 'auto_inspection_save'),
    generated_at: now
  };
  jsonStore.generatedReports.push(entry);
  saveJsonFallback();
  return { ...meta, id: entry.id, generatedAt: now };
}

export function getLatestGeneratedReports(lotNumber = '') {
  if (useSqlite) {
    const rows = lotNumber
      ? sqliteDb.prepare('SELECT * FROM generated_reports WHERE LOWER(lot_number) = ? ORDER BY generated_at DESC LIMIT 20').all(String(lotNumber).toLowerCase())
      : sqliteDb.prepare('SELECT * FROM generated_reports ORDER BY generated_at DESC LIMIT 20').all();
    return rows.map((r) => ({
      id: r.id,
      lotNumber: r.lot_number,
      client: r.client,
      filename: r.filename,
      filePath: r.file_path,
      totalBooks: r.total_books,
      inspectedCount: r.inspected_count,
      okForScanningCount: r.ok_for_scanning_count,
      heldRejectedCount: r.held_rejected_count,
      pendingCount: r.pending_count,
      triggerReason: r.trigger_reason,
      generatedAt: r.generated_at
    }));
  }
  return jsonStore.generatedReports
    .filter((r) => !lotNumber || (r.lot_number || '').toLowerCase() === lotNumber.toLowerCase())
    .sort((a, b) => String(b.generated_at).localeCompare(String(a.generated_at)))
    .slice(0, 20)
    .map((r) => ({
      id: r.id,
      lotNumber: r.lot_number,
      client: r.client,
      filename: r.filename,
      filePath: r.file_path,
      totalBooks: r.total_books,
      inspectedCount: r.inspected_count,
      okForScanningCount: r.ok_for_scanning_count,
      heldRejectedCount: r.held_rejected_count,
      pendingCount: r.pending_count,
      triggerReason: r.trigger_reason,
      generatedAt: r.generated_at
    }));
}

export function getAuditLogs(isbn = '', limit = 50) {
  if (useSqlite) {
    const rows = isbn
      ? sqliteDb.prepare('SELECT * FROM inspection_audit_log WHERE isbn = ? ORDER BY changed_at DESC LIMIT ?').all(isbn, limit)
      : sqliteDb.prepare('SELECT * FROM inspection_audit_log ORDER BY changed_at DESC LIMIT ?').all(limit);
    return rows;
  }
  return jsonStore.auditLogs
    .filter((l) => !isbn || l.isbn === isbn)
    .slice(-limit)
    .reverse();
}

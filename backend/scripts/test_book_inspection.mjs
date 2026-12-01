import fs from 'fs-extra';
import path from 'path';
import http from 'http';
import XLSX from 'xlsx';
import {
  initInspectionDb,
  getDbInfo,
  upsertInspection,
  listInspections,
  deleteInspection,
  getLatestGeneratedReports,
  CHECKLIST_KEYS
} from '../db/inspectionDb.js';

function requestJson(method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: 3001,
      path: urlPath,
      method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const ct = res.headers['content-type'] || '';
        if (ct.includes('application/json')) {
          resolve({ status: res.statusCode, data: JSON.parse(raw.toString('utf8')) });
        } else {
          resolve({ status: res.statusCode, buffer: raw, headers: res.headers });
        }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function run() {
  await initInspectionDb();
  console.log('1. DB Info:', getDbInfo());

  const allPass = Object.fromEntries(CHECKLIST_KEYS.map(k => [k, 'pass']));
  const missingEdition = { ...allPass, cond_covers_edition_parts: 'fail' };

  // Test HTTP endpoints if server is running
  let serverLive = false;
  try {
    const h = await requestJson('GET', '/api/health');
    serverLive = h.status === 200;
  } catch {}

  if (!serverLive) {
    console.log('Backend not currently listening on 3001; verifying DB module directly...');
    const saved = upsertInspection({
      isbn: 'TEST-VERIFY-999999',
      lotNumber: 'Lot-160J',
      boxNumber: 'Box-01',
      part: '1',
      client: 'Jaguar',
      printIssn: '1234-5678',
      journalName: 'Verification Test Journal',
      publisher: 'Test Publisher',
      pubYear: '2026',
      volume: '10',
      issue: 'Issue 1-2',
      manifestIssue: 'Issue 1-2',
      imageVerificationPath: 's3://innoscanjagjx1-s3/Phase-09/Lot-160J/TEST-VERIFY-999999/',
      s3PhotoPaths: {
        frontCover: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/TEST-VERIFY-999999/TEST-VERIFY-999999_front cover.jpg'],
        editionNotice: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/TEST-VERIFY-999999/TEST-VERIFY-999999_edition notice.jpg'],
        all: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/TEST-VERIFY-999999/TEST-VERIFY-999999_front cover.jpg']
      },
      checklist: allPass,
      finalDisposition: 'OK for Scanning',
      phRemarks: 'All verified',
      inspectorName: 'Automated Verification'
    });
    console.log('Saved DB record ID:', saved.id, 'Release:', saved.releaseForScanning);
    deleteInspection(saved.id);
    console.log('Cleaned up test DB record.');
    return;
  }

  console.log('2. Testing GET /api/inspections/lots ...');
  const lotsRes = await requestJson('GET', '/api/inspections/lots?client=Jaguar');
  console.log('   Status:', lotsRes.status, 'Lots count:', lotsRes.data.lots?.length, 'DB:', lotsRes.data.dbInfo?.engine);

  console.log('3. Testing Rule Guardrail: Block OK for Scanning when Edition Notice fails...');
  const blockedRes = await requestJson('POST', '/api/inspections', {
    isbn: 'TEST-GUARDRAIL-01',
    lotNumber: 'Lot-160J',
    checklist: missingEdition,
    finalDisposition: 'OK for Scanning',
    phRemarks: 'Attempt bypass'
  });
  console.log('   Expected 400 -> Got:', blockedRes.status, '| Error:', blockedRes.data.error);
  if (blockedRes.status !== 400) throw new Error('Guardrail failed!');

  console.log('4. Testing Rule Guardrail: Require PH Remarks for Held/Rejected...');
  const remarksRes = await requestJson('POST', '/api/inspections', {
    isbn: 'TEST-GUARDRAIL-01',
    lotNumber: 'Lot-160J',
    checklist: missingEdition,
    finalDisposition: 'Damaged / Incomplete / Unscannable',
    phRemarks: ''
  });
  console.log('   Expected 400 -> Got:', remarksRes.status, '| Error:', remarksRes.data.error);
  if (remarksRes.status !== 400) throw new Error('PH Remarks rule failed!');

  console.log('5. Testing Valid Save to SQLite DB + Auto-Generate Arun Report...');
  const okRes = await requestJson('POST', '/api/inspections', {
    isbn: 'TEST-LOT160-001',
    lotNumber: 'Lot-160J',
    boxNumber: '101',
    part: '1',
    client: 'Jaguar',
    printIssn: '2045-2322',
    journalName: 'Scientific Reports Test',
    publisher: 'Springer Nature',
    pubYear: '2025',
    volume: '15',
    issue: 'Issue 1-2',
    manifestIssue: 'Issue 1-2',
    imageVerificationPath: 's3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/',
    s3PhotoPaths: {
      frontCover: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_front cover.jpg'],
      backCover: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_back cover.jpg'],
      titlePage: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_title page.jpg'],
      spine: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_spine.jpg'],
      editionNotice: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_edition notice.jpg'],
      boxA: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_box a.jpg'],
      boxB: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_box b.jpg'],
      all: ['s3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_front cover.jpg', 's3://innoscanjagjx1-s3/Phase-09/Lot-160J/2026-12-02/TEST-LOT160-001/TEST-LOT160-001_edition notice.jpg']
    },
    checklist: allPass,
    finalDisposition: 'OK for Scanning',
    phRemarks: 'Edition notice and manifest Issue 1-2 verified.',
    inspectorName: 'Francis QA'
  });
  console.log('   Status:', okRes.status, '| Saved ID:', okRes.data.inspection?.id, '| AutoReport:', okRes.data.autoReport?.filename);
  if (okRes.status !== 200 || !okRes.data.autoReport?.filePath) throw new Error('Save or AutoReport failed!');

  console.log('6. Verifying Auto-Generated Arun Excel Report sheets & S3 photo columns...');
  const wb = XLSX.readFile(okRes.data.autoReport.filePath);
  console.log('   Sheets:', wb.SheetNames);
  const packingRows = XLSX.utils.sheet_to_json(wb.Sheets['Packing_List'], { header: 1 });
  const checklistRows = XLSX.utils.sheet_to_json(wb.Sheets['Inspection_Checklist_DB'], { header: 1 });
  console.log('   Packing_List columns count:', packingRows[0].length);
  console.log('   Packing_List S3 Path headers:', packingRows[0].filter(h => String(h).includes('S3')));
  console.log('   Inspection_Checklist_DB rows:', checklistRows.length);

  // Clean up test record so DB remains spotless
  await requestJson('DELETE', `/api/inspections/${okRes.data.inspection.id}`);
  await fs.remove(okRes.data.autoReport.filePath);
  console.log('7. Cleaned up test record & test report file. ALL CHECKS PASSED!');
}

run().catch(err => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});

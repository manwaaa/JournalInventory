import fs from 'fs';
import path from 'path';
import XLSX from 'xlsx';

const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));
const manifestByIsbn = new Map();
for (const it of (manifest.items || [])) {
  const k = String(it.isbn || '').trim();
  if (k && !manifestByIsbn.has(k)) manifestByIsbn.set(k, it);
}

const rawEntries = [
  { box: 23,  isbn: '2989118677', pc: 'PC 7', shots: 'Front Cover', reason: 'Mismatch Front Cover' },
  { box: 213, isbn: '7594818536', pc: 'PC 3', shots: 'Back Cover', reason: 'Missing Back Cover' },
  { box: 213, isbn: '4066774997', pc: 'PC 3', shots: 'All Shots (1-7)', reason: 'Retake All' },
  { box: 213, isbn: '7594818536', pc: 'PC 3', shots: 'Back Cover', reason: 'Missing Back Cover' }, // duplicate
  { box: 144, isbn: '8808308914', pc: 'PC 7', shots: 'Back Cover, Title Page, Edition Notice', reason: 'Wrong Back Cover, Wrong Title Page, Wrong Edition Notice' },
  { box: 13,  isbn: '4385665450', pc: 'PC 5', shots: 'Front Cover', reason: 'Wrong Front Cover' },
  { box: 71,  isbn: '7504206447', pc: 'PC 5', shots: 'Title Page, Edition Notice', reason: 'Missing Title Page, Missing Edition Notice' },
  { box: 57,  isbn: '3992895798', pc: 'PC 4', shots: 'Title Page', reason: 'Missing Title Page' },
  { box: 280, isbn: '4194635757', pc: 'PC 5', shots: 'Spine', reason: 'Spine Details Not Visible' },
  { box: 227, isbn: '7988578453', pc: 'PC 6', shots: 'Spine', reason: 'Spine Details Not Visible' },
  { box: 278, isbn: '6532948861', pc: 'PC 4', shots: 'Back Cover', reason: 'Back Cover Wrong Orientation' },
  { box: 251, isbn: '3357553225', pc: 'PC 9', shots: 'Spine', reason: 'Spine Details Not Visible' },
  { box: 230, isbn: '5869384256', pc: 'PC 4', shots: 'Spine', reason: 'Spine Details Not Visible' }
];

// Deduplicate by box + isbn
const seen = new Set();
const uniqueEntries = [];
for (const e of rawEntries) {
  const key = `${e.box}::${e.isbn}`;
  if (seen.has(key)) continue;
  seen.add(key);
  uniqueEntries.push(e);
}

// Sort uniformly by Box Number ascending, then ISBN
uniqueEntries.sort((a, b) => (a.box - b.box) || a.isbn.localeCompare(b.isbn));

const headers = [
  'No.',
  'Lot No.',
  'Box No.',
  'ISBN',
  'Print ISSN',
  'Journal Name',
  'Publisher',
  'Year',
  'Volume',
  'Issues',
  'Station (PC)',
  'Shot(s) to Retake',
  'Issue / Retake Reason',
  'Retake Status',
  'Retaken By',
  'Date Retaken',
  'S3 Re-Upload Verified'
];

const rows = [headers];
const pcCounts = {};

uniqueEntries.forEach((e, idx) => {
  const m = manifestByIsbn.get(e.isbn) || {};
  pcCounts[e.pc] = (pcCounts[e.pc] || 0) + 1;
  rows.push([
    idx + 1,
    m.lotNumber || 'Lot-160J',
    e.box,
    e.isbn,
    m.printIssn || '',
    m.title || '',
    m.publisher || '',
    m.publicationYear || '',
    m.volume || '',
    m.issues || '',
    e.pc,
    e.shots,
    e.reason,
    'Pending',
    '',
    '',
    'N'
  ]);
});

const wb = XLSX.utils.book_new();
const wsRetake = XLSX.utils.aoa_to_sheet(rows);
wsRetake['!cols'] = [
  { wch: 6 },  // No.
  { wch: 12 }, // Lot No.
  { wch: 10 }, // Box No.
  { wch: 15 }, // ISBN
  { wch: 13 }, // Print ISSN
  { wch: 42 }, // Journal Name
  { wch: 32 }, // Publisher
  { wch: 8 },  // Year
  { wch: 9 },  // Volume
  { wch: 9 },  // Issues
  { wch: 14 }, // Station (PC)
  { wch: 34 }, // Shot(s) to Retake
  { wch: 48 }, // Issue / Retake Reason
  { wch: 15 }, // Retake Status
  { wch: 18 }, // Retaken By
  { wch: 16 }, // Date Retaken
  { wch: 22 }  // S3 Re-Upload Verified
];
XLSX.utils.book_append_sheet(wb, wsRetake, 'Retake_List');

// Summary by PC sheet
const summaryRows = [
  ['Station (PC)', 'Total Books for Retake'],
  ...Object.entries(pcCounts).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })),
  ['Grand Total', uniqueEntries.length]
];
const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
wsSummary['!cols'] = [{ wch: 18 }, { wch: 24 }];
XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary_by_PC');

const outPath = path.resolve('Retake_Sheet_Sorted_by_Box.xlsx');
XLSX.writeFile(wb, outPath);

console.log('Generated:', outPath);
console.log(JSON.stringify(rows.slice(1).map(r => ({
  no: r[0], lot: r[1], box: r[2], isbn: r[3], title: r[5], pc: r[10], shots: r[11], reason: r[12]
})), null, 2));

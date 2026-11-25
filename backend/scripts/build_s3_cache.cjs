const { S3Client, ListObjectsV2Command } = require('../node_modules/@aws-sdk/client-s3');
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '../config.json'), 'utf8'));

function getShotType(fn) {
  fn = (fn || '').toLowerCase();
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

function getPartNumber(fn) {
  const m = (fn || '').match(/_part\s*(\d+)/i) || (fn || '').match(/[_\-\s]p(\d+)[_\-\s\.]/i);
  return m ? parseInt(m[1], 10) : null;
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

    for (const f of sorted) {
      const fn = typeof f === 'string' ? f : f.filename || f.key || '';
      if (fn.startsWith('.') || fn.includes('.bak') || fn.endsWith('.json')) continue;
      const rank = getRank(fn);
      const part = getPartNumber(fn);

      if (rank >= 1 && rank <= 7) {
        if (part !== null) {
          const key = `${part}_${rank}`;
          if (!partShotsMap.has(key)) {
            partShotsMap.set(key, f);
          }
        } else {
          if (rank === 6 || rank === 7) {
            if (!sharedBoxMap.has(rank)) sharedBoxMap.set(rank, f);
          } else {
            const key = `1_${rank}`;
            if (!partShotsMap.has(key)) partShotsMap.set(key, f);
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

    for (const f of sorted) {
      const fn = typeof f === 'string' ? f : f.filename || f.key || '';
      if (fn.startsWith('.') || fn.includes('.bak') || fn.endsWith('.json')) continue;
      const rank = getRank(fn);
      if (rank >= 1 && rank <= 7) {
        if (!shotMap.has(rank)) shotMap.set(rank, f);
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

async function buildCache({ bucket, prefix, clientName }) {
  console.log(`[Cache Builder] Starting build for ${bucket} -> ${prefix} (${clientName})...`);
  const profile = cfg.clientProfiles?.[clientName] || {};
  const s3 = new S3Client({
    region: profile.s3Region || 'ap-southeast-1',
    credentials: {
      accessKeyId: profile.s3AccessKeyId,
      secretAccessKey: profile.s3SecretAccessKey
    }
  });

  const isbns = new Map();
  const dateCounts = new Map();
  let totalObjects = 0;
  let continuationToken = null;
  let pageCount = 0;

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: continuationToken
    }));

    if (res.Contents) {
      for (const obj of res.Contents) {
        totalObjects++;
        const parts = obj.Key.split('/');
        let date = 'All';
        let isbn = '';
        let filename = '';

        if (parts.length >= 5 && parts[0].toLowerCase().startsWith('phase')) {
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
          key: obj.Key
        });
      }
    }

    continuationToken = res.IsTruncated ? res.NextContinuationToken : null;
    pageCount++;
    if (pageCount % 10 === 0) {
      console.log(`[Cache Builder] Fetched ${pageCount} pages (${totalObjects} objects, ${isbns.size} journals)...`);
    }
  } while (continuationToken);

  console.log(`[Cache Builder] Finished S3 listing: ${totalObjects} objects across ${isbns.size} journals.`);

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

  const cacheObj = {
    timestamp: Date.now(),
    bucket,
    prefix,
    dates: sortedDates,
    isbns: Array.from(isbns.entries()),
    stats: {
      totalJournals: isbns.size,
      completeJournals,
      incompleteJournals,
      multiPartJournals,
      totalObjects,
      lastUpdated: new Date().toISOString()
    }
  };

  const safeKey = `${bucket}_${prefix}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cachePath = path.join(__dirname, '../data', `s3_cache_${safeKey}.json`);
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify(cacheObj), 'utf8');
  console.log(`[Cache Builder] Saved cache to ${cachePath} (${(fs.statSync(cachePath).size / 1024 / 1024).toFixed(2)} MB). Complete: ${completeJournals}, Incomplete: ${incompleteJournals}, Multi-Part: ${multiPartJournals}.`);
}

async function run() {
  // Jaguar Lot-156J
  await buildCache({
    bucket: 'innoscanjagjx1-s3',
    prefix: 'Phase-09/Lot-156J/',
    clientName: 'Jaguar'
  });

  // Jaguar Lot-159J
  await buildCache({
    bucket: 'innoscanjagjx1-s3',
    prefix: 'Phase-09/Lot-159J/',
    clientName: 'Jaguar'
  });

  console.log('ALL CACHES BUILT SUCCESSFULLY!');
}

run().catch(console.error);

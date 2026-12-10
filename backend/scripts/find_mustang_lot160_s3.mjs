import fs from 'fs';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const mus = cfg.clientProfiles?.Mustang || cfg;

const s3 = new S3Client({
  region: mus.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: mus.s3AccessKeyId,
    secretAccessKey: mus.s3SecretAccessKey
  }
});

const TARGET_ISBNS = [
  '6379688463','2946593157','6156792021','7806245802','5448340034','5105618223','2391216516','2748434196',
  '3731446540','7727572511','8682322772','8246056847','4075440169','8754057986','1290017301','4859820999',
  '2912705004','5486577958','2486835227','8231763866','2423484649','7663442268','5709828784','3864262089',
  '2920990038','8714064370','7697529885','2586245444','3738896717','5812393998','7954626534','7851166108',
  '2267101977','5121139310','8881628462','3928587739','2794239879','6188368442','2723408469','4645512163',
  '6210050513','5208443485','8438878051','7735621216','8972635061','4804294049','3212139062','4526736652',
  '2444207751','4932376164','4963947141','8422351090','4698308962','4755569573','7874367332','3793735547',
  '2617393930','8943888911','7547003698','3425580255','5755544596','2514741279','2174148403','5899094726',
  '3757127811','2160998246','6326905301','2391486568','2163926492','8423464780','7947987002','6509606194',
  '5852463466','3735893935','2566733239','4761403401','2482540480','5134851083','2100183358','3488941019',
  '2838137555','2133715374','3899933575','8546950997','2762540520','5603814708','5642564302','3567043856',
  '2545412762','2608860865','3309466248','2556104520','3235415614','2916266420','7564650733','3739497477',
  '6408156863','2660948944','7554770686','2592635776','6264366009','5416643332'
];
const targetSet = new Set(TARGET_ISBNS);

async function scanBucket(bucket, prefix) {
  let token = undefined;
  const found = new Map(); // isbn -> Map(folderPath -> count)
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key.endsWith('/')) continue;
      const parts = key.split('/');
      // Check if any path segment matches one of our target ISBNs
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        const base = seg.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();
        if (targetSet.has(seg) || targetSet.has(base)) {
          const folder = parts.slice(0, i + 1).join('/') + '/';
          if (!found.has(base)) found.set(base, new Map());
          const fmap = found.get(base);
          fmap.set(folder, (fmap.get(folder) || 0) + 1);
          break;
        }
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return found;
}

async function run() {
  console.log(`Searching for ${TARGET_ISBNS.length} Mustang Lot-160 ISBNs in s3://innoscanmussgp1-s3/innoscanmussgp1/JournalVerificationImages/ ...`);
  const foundMus = await scanBucket('innoscanmussgp1-s3', 'innoscanmussgp1/JournalVerificationImages/');

  const foundList = [];
  const missingList = [];
  const folderDateBreakdown = {};
  const incompleteList = [];
  const dupList = [];

  for (const isbn of TARGET_ISBNS) {
    if (foundMus.has(isbn)) {
      const fmap = foundMus.get(isbn);
      const entries = Array.from(fmap.entries()).map(([folder, count]) => ({ folder, count }));
      foundList.push({ isbn, entries });
      if (entries.length > 1) dupList.push({ isbn, entries });
      for (const e of entries) {
        const dateMatch = e.folder.match(/(\d{4}-\d{2}-\d{2})/);
        const d = dateMatch ? dateMatch[1] : 'no-date-folder';
        folderDateBreakdown[d] = (folderDateBreakdown[d] || 0) + 1;
        if (e.count < 7) incompleteList.push({ isbn, folder: e.folder, count: e.count });
      }
    } else {
      missingList.push(isbn);
    }
  }

  console.log('\n=== MUSTANG S3 SEARCH RESULTS ===');
  console.log(`Total requested: ${TARGET_ISBNS.length}`);
  console.log(`Found in innoscanmussgp1-s3/innoscanmussgp1/JournalVerificationImages/: ${foundList.length}`);
  console.log(`Missing from Mustang S3: ${missingList.length}`);
  console.log('Date folder breakdown:', folderDateBreakdown);
  console.log(`Incomplete (<7 files): ${incompleteList.length}`);
  console.log(`Duplicates across multiple folders: ${dupList.length}`);

  if (foundList.length > 0) {
    console.log('\nSample Found Paths:');
    for (const f of foundList.slice(0, 15)) {
      console.log(`  ${f.isbn} -> ${f.entries.map(e => `${e.folder} (${e.count} files)`).join(' | ')}`);
    }
  }
  if (missingList.length > 0) {
    console.log('\nMissing ISBNs:', missingList.join(', '));
  }
  if (incompleteList.length > 0) {
    console.log('\nIncomplete:', incompleteList);
  }
  if (dupList.length > 0) {
    console.log('\nDuplicates:', dupList);
  }

  // If any are missing from Mustang S3, check Jaguar S3 just in case!
  let foundInJag = new Map();
  if (missingList.length > 0) {
    console.log(`\nChecking s3://innoscanjagjx1-s3/Phase-09/ for the ${missingList.length} missing ISBNs just in case...`);
    foundInJag = await scanBucket('innoscanjagjx1-s3', 'Phase-09/');
    let jagHits = 0;
    for (const isbn of missingList) {
      if (foundInJag.has(isbn)) {
        jagHits++;
        console.log(`  FOUND IN JAGUAR S3: ${isbn} ->`, Array.from(foundInJag.get(isbn).entries()));
      }
    }
    console.log(`Total of missing found in Jaguar S3: ${jagHits}`);
  }

  fs.writeFileSync('backend/data/mustang_lot160_s3_lookup.json', JSON.stringify({
    checkedAt: new Date().toISOString(),
    totalRequested: TARGET_ISBNS.length,
    foundCount: foundList.length,
    missingCount: missingList.length,
    folderDateBreakdown,
    incompleteList,
    dupList,
    foundList,
    missingList
  }, null, 2));
}

run().catch(err => {
  console.error('Search error:', err);
  process.exit(1);
});

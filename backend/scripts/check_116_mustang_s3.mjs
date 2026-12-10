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

const ITEMS = [
  // RB-0562 (59) & RB-0566 (43)
  { box: 'RB-0562', isbn: '6379688463', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '2946593157', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0562', isbn: '6156792021', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '7806245802', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '5448340034', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '5105618223', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0566', isbn: '2391216516', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '2748434196', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '3731446540', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '7727572511', status: 'OK for Scanning', title: 'Hypertension' },
  { box: 'RB-0566', isbn: '8682322772', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '8246056847', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '4075440169', status: 'OK for Scanning', title: 'Nature Reviews Electrical Engineering' },
  { box: 'RB-0562', isbn: '8754057986', status: 'Hold - Wrong Issue', title: 'Journal of Infrared, Millimeter, and Terahertz Waves' },
  { box: 'RB-0562', isbn: '1290017301', status: 'OK for Scanning', title: 'Nature Cardiovascular Research' },
  { box: 'RB-0562', isbn: '4859820999', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '2912705004', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '5486577958', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '2486835227', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '8231763866', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '2423484649', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '7663442268', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '5709828784', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '3864262089', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '2920990038', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '8714064370', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '7697529885', status: 'Hold - Wrong Publisher', title: 'Communications of the ACM' },
  { box: 'RB-0562', isbn: '2586245444', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '3738896717', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '5812393998', status: 'OK for Scanning', title: 'Nature Reviews Electrical Engineering' },
  { box: 'RB-0562', isbn: '7954626534', status: 'Hold - Wrong Publisher', title: 'Communications of the ACM' },
  { box: 'RB-0566', isbn: '7851166108', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '2267101977', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0566', isbn: '5121139310', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '8881628462', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '3928587739', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0566', isbn: '2794239879', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '6188368442', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '2723408469', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '4645512163', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '6210050513', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '5208443485', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '8438878051', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '7735621216', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '8972635061', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '4804294049', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '3212139062', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '4526736652', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '2444207751', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '4932376164', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '4963947141', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '8422351090', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '4698308962', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '4755569573', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0562', isbn: '7874367332', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0566', isbn: '3793735547', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '2617393930', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '8943888911', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '7547003698', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0566', isbn: '3425580255', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0566', isbn: '5755544596', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0566', isbn: '2514741279', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0566', isbn: '2174148403', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '5899094726', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '3757127811', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '2160998246', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0562', isbn: '6326905301', status: 'OK for Scanning', title: 'Hypertension' },
  { box: 'RB-0562', isbn: '2391486568', status: 'OK for Scanning', title: 'Journal of Aircraft' },
  { box: 'RB-0562', isbn: '2163926492', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '8423464780', status: 'OK for Scanning', title: 'Computational Mechanics' },
  { box: 'RB-0562', isbn: '7947987002', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0562', isbn: '6509606194', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '5852463466', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0562', isbn: '3735893935', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0562', isbn: '2566733239', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0562', isbn: '4761403401', status: 'OK for Scanning', title: 'Hypertension' },
  { box: 'RB-0562', isbn: '2482540480', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0562', isbn: '5134851083', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '2100183358', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0562', isbn: '3488941019', status: 'OK for Scanning', title: 'European Heart Journal' },
  { box: 'RB-0566', isbn: '2838137555', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '2133715374', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '3899933575', status: 'OK for Scanning', title: 'Nature Biotechnology' },
  { box: 'RB-0566', isbn: '8546950997', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '2762540520', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '5603814708', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '5642564302', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0566', isbn: '3567043856', status: 'OK for Scanning', title: 'Nature Biotechnology' },
  { box: 'RB-0562', isbn: '2545412762', status: 'Hold - Wrong Year', title: 'MEDICINAL RESEARCH REVIEWS' },
  { box: 'RB-0562', isbn: '2608860865', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '3309466248', status: 'OK for Scanning', title: 'Nature Energy' },
  { box: 'RB-0562', isbn: '2556104520', status: 'OK for Scanning', title: 'Nature Energy' },
  { box: 'RB-0562', isbn: '3235415614', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '2916266420', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '7564650733', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '3739497477', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '6408156863', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '2660948944', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '7554770686', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '2592635776', status: 'OK for Scanning', title: 'WIREs Computational Molecular Science' },
  { box: 'RB-0562', isbn: '6264366009', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0562', isbn: '5416643332', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  // RB-0572 (14)
  { box: 'RB-0572', isbn: '2190399556', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0572', isbn: '4759209573', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0572', isbn: '4852482182', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0572', isbn: '2295236407', status: 'OK for Scanning', title: 'Circulation Research' },
  { box: 'RB-0572', isbn: '7974029263', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0572', isbn: '7947765485', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0572', isbn: '7942144728', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0572', isbn: '2259167615', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0572', isbn: '3700407329', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0572', isbn: '4681218779', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0572', isbn: '7969028619', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0572', isbn: '2460296152', status: 'OK for Scanning', title: 'Circulation' },
  { box: 'RB-0572', isbn: '6114194380', status: 'OK for Scanning', title: 'Neuro-Oncology' },
  { box: 'RB-0572', isbn: '5049243374', status: 'OK for Scanning', title: 'Circulation Research' }
];

const targetSet = new Set(ITEMS.map(x => x.isbn));

async function run() {
  let token = undefined;
  const found = new Map(); // isbn -> Map(folder -> count)
  const PREFIX = 'innoscanmussgp1/JournalVerificationImages/';

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: 'innoscanmussgp1-s3',
      Prefix: PREFIX,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key.endsWith('/')) continue;
      const parts = key.split('/');
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        const base = seg.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();
        if (targetSet.has(seg) || targetSet.has(base)) {
          const folder = parts.slice(0, i + 1).join('/') + '/';
          if (!found.has(base)) found.set(base, new Map());
          const fm = found.get(base);
          fm.set(folder, (fm.get(folder) || 0) + 1);
          break;
        }
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const byBox = {};
  const missing = [];
  const incomplete = [];
  const dateCounts = {};

  for (const it of ITEMS) {
    if (!byBox[it.box]) byBox[it.box] = { total: 0, found: 0, missing: 0 };
    byBox[it.box].total++;

    if (found.has(it.isbn)) {
      byBox[it.box].found++;
      for (const [folder, count] of found.get(it.isbn).entries()) {
        const m = folder.match(/(\d{4}-\d{2}-\d{2})/);
        const d = m ? m[1] : 'root';
        dateCounts[d] = (dateCounts[d] || 0) + 1;
        if (count < 7) incomplete.push({ ...it, folder, count });
      }
    } else {
      byBox[it.box].missing++;
      missing.push(it);
    }
  }

  console.log('=== ALL 116 MUSTANG LOT-160 CHECK ===');
  console.log(`Total: ${ITEMS.length} | Found: ${ITEMS.length - missing.length} | Missing: ${missing.length} | Incomplete (<7): ${incomplete.length}`);
  console.log('Date folders:', dateCounts);
  console.log('By Box:', byBox);
  console.log('Missing items:', missing);
  if (incomplete.length) console.log('Incomplete items:', incomplete);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});

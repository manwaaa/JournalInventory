import assert from 'node:assert/strict';
import {
  normalizeLotString,
  isUnassignedLot,
  isMatchingLotNumber,
  canonicalizeBoxNumber,
  stripBoxForIndex,
  isMatchingBoxNumber,
  isMatchingLotAndBox,
  getBoxKey,
  parseBoxKey,
  extractBoxKeyFromProofUrl,
  doesBoxUrlMatchLotAndBox
} from '../utils/boxIdentity.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

console.log('Running Box A & Box B 100% accuracy regression tests...');

test('Lot normalization handles spaces, hyphens, case, and Unassigned variants', () => {
  assert.equal(normalizeLotString('Lot-160J'), 'lot160j');
  assert.equal(normalizeLotString('Lot 160J'), 'lot160j');
  assert.equal(normalizeLotString('Lot_160j'), 'lot160j');
  assert.equal(normalizeLotString(''), 'unassigned');
  assert.equal(normalizeLotString('Unassigned'), 'unassigned');
  assert.equal(normalizeLotString('Unassigned Lot'), 'unassigned');
  assert.equal(isUnassignedLot('Unassigned Lot'), true);
  assert.equal(isUnassignedLot('Lot-160J'), false);
});

test('Lot matching NEVER matches across different lots or between assigned lot and Unassigned', () => {
  assert.equal(isMatchingLotNumber('Lot-160J', 'Lot 160J'), true);
  assert.equal(isMatchingLotNumber('Lot-160J', 'Lot-159J'), false);
  assert.equal(isMatchingLotNumber('Lot-160J', 'Lot-149'), false);
  assert.equal(isMatchingLotNumber('Lot-144(1)', 'Lot-144(2)'), false);
  assert.equal(isMatchingLotNumber('Lot-160J', 'Unassigned'), false);
  assert.equal(isMatchingLotNumber('Lot-160J', 'Unassigned Lot'), false);
  assert.equal(isMatchingLotNumber('Unassigned', 'Lot-160J'), false);
  assert.equal(isMatchingLotNumber('Unassigned', 'Unassigned'), false);
  assert.equal(isMatchingLotNumber('Unassigned', 'Unassigned Lot', { allowBothUnassigned: true }), true);
});

test('Box canonicalization preserves fractions without collisions (1/211 vs 12/11)', () => {
  assert.equal(canonicalizeBoxNumber('1/211'), 'frac:1/211');
  assert.equal(canonicalizeBoxNumber('01/211'), 'frac:1/211');
  assert.equal(canonicalizeBoxNumber('1_211'), 'frac:1/211');
  assert.equal(canonicalizeBoxNumber('12/11'), 'frac:12/11');
  assert.equal(isMatchingBoxNumber('1/211', '1_211'), true);
  assert.equal(isMatchingBoxNumber('1/211', '12/11'), false);
  assert.equal(isMatchingBoxNumber('11/211', '112/11'), false);
  assert.equal(isMatchingBoxNumber('148/287', '148_287'), true);
});

test('Box canonicalization preserves prefix distinctions (RB vs OB vs plain numbers)', () => {
  assert.equal(isMatchingBoxNumber('RB-0008', 'rb0008'), true);
  assert.equal(isMatchingBoxNumber('RB-0008', 'RB_8'), true);
  assert.equal(isMatchingBoxNumber('OB-0008', 'ob0008'), true);
  assert.equal(isMatchingBoxNumber('RB-0008', 'OB-0008'), false);
  assert.equal(isMatchingBoxNumber('RB-0008', '8'), false);
  assert.equal(isMatchingBoxNumber('OB-0008', '8'), false);
  assert.equal(isMatchingBoxNumber('Box 31', '31'), true);
  assert.equal(isMatchingBoxNumber('0031', '31'), true);
  assert.equal(stripBoxForIndex('Box 31'), stripBoxForIndex('31'));
});

test('Box matching rejects empty, Unassigned, and bare-prefix collisions', () => {
  assert.equal(isMatchingBoxNumber('', ''), false);
  assert.equal(isMatchingBoxNumber('Unassigned', 'Unassigned'), false);
  assert.equal(isMatchingBoxNumber('Unassigned Box', 'Unassigned'), false);
  assert.equal(isMatchingBoxNumber('Box', 'RB'), false);
  assert.equal(isMatchingBoxNumber('B', 'Box'), false);
});

test('Combined Lot + Box matching blocks cross-lot Box A & Box B overwrites', () => {
  // Same box number (31), different lots (Lot-160J vs Lot-149) -> MUST NOT MATCH
  assert.equal(isMatchingLotAndBox('Lot-160J', '31', 'Lot-149', '31'), false);
  // Same box number (31), real lot vs Unassigned -> MUST NOT MATCH
  assert.equal(isMatchingLotAndBox('Lot-160J', '31', 'Unassigned', '31'), false);
  assert.equal(isMatchingLotAndBox('Lot-160J', '31', 'Unassigned', '31', { allowBothUnassigned: true }), false);
  // Same lot (Lot-156J / Lot-156j), RB-0008 vs OB-0008 -> MUST NOT MATCH
  assert.equal(isMatchingLotAndBox('Lot-156J', 'RB-0008', 'Lot-156j', 'OB-0008'), false);
  // Exact same lot + box (including formatting differences) -> MUST MATCH
  assert.equal(isMatchingLotAndBox('Lot-160J', '31', 'Lot 160J', '031'), true);
  assert.equal(isMatchingLotAndBox('Lot-159J', '1/211', 'Lot_159J', '1_211'), true);
});

test('Box key generation, parsing, and proof URL verification are 100% strict', () => {
  const key = getBoxKey('Lot-160J', '31');
  assert.equal(key, 'Lot-160J__31');
  assert.deepEqual(parseBoxKey(key), { lotNumber: 'Lot-160J', boxNumber: '31' });
  assert.equal(getBoxKey('Unassigned Lot', '31'), 'Unassigned__31');
  assert.equal(getBoxKey('Lot-160J', 'Unassigned'), null);

  const url160 = '/proofs/_boxes/Lot-160J__31/shot_1_box_a.jpg?t=12345';
  const url149 = '/proofs/_boxes/Lot-149__31/shot_1_box_a.jpg';
  const urlUnassigned = '/proofs/_boxes/Unassigned__31/shot_1_box_a.jpg';
  const urlFrac = '/proofs/_boxes/Lot-159J__1_211/shot_2_box_b.jpg';

  assert.equal(extractBoxKeyFromProofUrl(url160), 'Lot-160J__31');
  assert.equal(doesBoxUrlMatchLotAndBox(url160, 'Lot-160J', '31'), true);
  assert.equal(doesBoxUrlMatchLotAndBox(url149, 'Lot-160J', '31'), false);
  assert.equal(doesBoxUrlMatchLotAndBox(urlUnassigned, 'Lot-160J', '31'), false);
  assert.equal(doesBoxUrlMatchLotAndBox(urlUnassigned, 'Lot-160J', '31', { allowBothUnassigned: true }), false);
  assert.equal(doesBoxUrlMatchLotAndBox(urlFrac, 'Lot-159J', '1/211'), true);
  assert.equal(doesBoxUrlMatchLotAndBox(urlFrac, 'Lot-159J', '12/11'), false);
});

console.log(`\nAll ${passed} box identity & accuracy tests passed!`);

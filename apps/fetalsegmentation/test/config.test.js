import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOutputFilenames,
  describePlan,
  distinctGroups,
  filterReportRows,
  parseGaWeeks,
  stripNiftiExtension,
} from '../src/config.js';

test('stripNiftiExtension and buildOutputFilenames follow SVRTK BOUNTI naming conventions', () => {
  assert.equal(stripNiftiExtension('dhcp-fetal-t2w-30w.nii.gz'), 'dhcp-fetal-t2w-30w');
  assert.equal(stripNiftiExtension('scan.nii'), 'scan');

  const bounti = buildOutputFilenames('dhcp-fetal-t2w-30w.nii.gz', 'bounti');
  assert.equal(bounti.segmentation, 'dhcp-fetal-t2w-30w-mask-brain_bounti-19.nii.gz');
  assert.equal(bounti.betMask, 'dhcp-fetal-t2w-30w-mask-bet-1.nii.gz');
  assert.equal(bounti.csv, 'dhcp-fetal-t2w-30w-mask-brain_bounti-19-volumetry.csv');
  assert.equal(bounti.json, 'dhcp-fetal-t2w-30w-mask-brain_bounti-19-volumetry.json');

  const bet = buildOutputFilenames('scan.nii', 'bet');
  assert.equal(bet.segmentation, 'scan-mask-bet-1.nii.gz');
});

test('describePlan summarizes model counts and sizes cleanly within 90 characters', () => {
  const std = describePlan({ protocol: 'bounti', mode: 'standard' });
  assert.match(std, /2 models/);
  assert.ok(std.length <= 90, `hint too long (${std.length}): ${std}`);

  const flip = describePlan({ protocol: 'bounti', mode: 'flip-tta' });
  assert.match(flip, /2 models/);
  assert.match(flip, /L\/R flip/);
  assert.ok(flip.length <= 90, `hint too long (${flip.length}): ${flip}`);

  const bet = describePlan({ protocol: 'bet' });
  assert.match(bet, /1 model/);
  assert.ok(bet.length <= 90);
});

test('parseGaWeeks accepts blank or 16–40 weeks and rejects invalid ages', () => {
  assert.equal(parseGaWeeks(''), null);
  assert.equal(parseGaWeeks(null), null);
  assert.equal(parseGaWeeks('18'), 18);
  assert.equal(parseGaWeeks('30.5'), 30.5);
  assert.throws(() => parseGaWeeks('15'), /16 and 40/);
  assert.throws(() => parseGaWeeks('45'), /16 and 40/);
  assert.throws(() => parseGaWeeks('abc'), /number/);
});

test('distinctGroups and filterReportRows filter BOUNTI structures by group, name, or ID', () => {
  const rows = [
    { id: 3, name: 'Cortical GM Left', group: 'cortical-gm', groupLabel: 'Cortical GM' },
    { id: 9, name: 'Cavum Septum Pellucidum', group: 'midline', groupLabel: 'Midline' },
    { id: 16, name: 'Thalamus Left', group: 'deep-gm', groupLabel: 'Deep GM' },
  ];
  assert.deepEqual(distinctGroups(rows).map((g) => g.id), ['cortical-gm', 'deep-gm', 'midline']);
  assert.equal(filterReportRows(rows, { group: 'deep-gm' }).length, 1);
  assert.equal(filterReportRows(rows, { query: 'cavum' })[0].id, 9);
  assert.equal(filterReportRows(rows, { query: '16' })[0].id, 16);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { isOtaCompatibleReleaseTag } from '../js/github.js';

test('accepts CalVer stable and beta tags from 26.5.0 onward', () => {
  for (const tag of [
    '26.5.0',
    '26.12.0',
    '26.12.1',
    '27.1.0',
    '26.12.0-beta.1',
    '26.12.0-beta.12',
    '27.1.0-beta.3',
  ]) {
    assert.equal(isOtaCompatibleReleaseTag(tag), true, `expected ${tag} to be accepted`);
  }
});

test('preserves legacy YYMMDD release tags >= 260527', () => {
  for (const tag of ['260527', '260528', '261201', '260910-hotfix']) {
    assert.equal(isOtaCompatibleReleaseTag(tag), true, `expected ${tag} to be accepted`);
  }
});

test('rejects pre-OTA, upstream semver, and malformed CalVer tags', () => {
  for (const tag of [
    '260513',
    '260410',
    '20260428EXP',
    '0.2.0',
    '0.6.9',
    '25.12.0',
    '26.4.0',
    '26.01.0',
    '26.13.0',
    '26.12.00',
    '26.12.256',
    '26.12.0-beta.0',
    '26.12.0-rc.1',
    'v26.12.0',
    '',
    null,
  ]) {
    assert.equal(isOtaCompatibleReleaseTag(tag), false, `expected ${tag} to be rejected`);
  }
});

import assert from 'node:assert';
import {
  DEFAULT_TGSTRM_URL,
  DEFAULT_TGSTRM_HOST,
  isLegacyTgStrmUrl,
  normalizeTgStrmUrl,
} from '../src/services/tgStreamerDefaults';

let passed = 0;
function it(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  PASS: ${name}`);
}

console.log('tgStreamerDefaults tests');

it('defaults to https://tgstrm.nbyte.org', () => {
  assert.strictEqual(DEFAULT_TGSTRM_URL, 'https://tgstrm.nbyte.org');
  assert.strictEqual(DEFAULT_TGSTRM_HOST, 'tgstrm.nbyte.org');
});

it('detects legacy URLs including tgstrm.julietmike.net and port 3033', () => {
  assert.strictEqual(isLegacyTgStrmUrl('https://tgstrm.julietmike.net'), true);
  assert.strictEqual(isLegacyTgStrmUrl('https://tgstrm.julietmike.net/'), true);
  assert.strictEqual(isLegacyTgStrmUrl('http://tgstrm.julietmike.net/health'), true);
  assert.strictEqual(isLegacyTgStrmUrl('TGSTRM.JULIETMIKE.NET'), true);
  assert.strictEqual(isLegacyTgStrmUrl('http://julietmike.net:3033'), true);
  assert.strictEqual(isLegacyTgStrmUrl('https://julietmike.net'), true);
  assert.strictEqual(isLegacyTgStrmUrl('https://www.julietmike.net'), true);
  assert.strictEqual(isLegacyTgStrmUrl('http://192.168.0.120:3033'), true);
});

it('does not falsely flag empty, custom, or query-string URLs as legacy', () => {
  assert.strictEqual(isLegacyTgStrmUrl(''), false);
  assert.strictEqual(isLegacyTgStrmUrl('   '), false);
  assert.strictEqual(isLegacyTgStrmUrl(undefined), false);
  assert.strictEqual(isLegacyTgStrmUrl('https://tgstrm.nbyte.org'), false);
  assert.strictEqual(isLegacyTgStrmUrl('https://custom.example.com'), false);
  assert.strictEqual(
    isLegacyTgStrmUrl('https://custom.example.com/?ref=tgstrm.julietmike.net'),
    false
  );
  assert.strictEqual(isLegacyTgStrmUrl('not a valid url :::'), false);
});

it('normalizes empty, whitespace, undefined, and legacy URLs to DEFAULT_TGSTRM_URL', () => {
  assert.strictEqual(normalizeTgStrmUrl(undefined), DEFAULT_TGSTRM_URL);
  assert.strictEqual(normalizeTgStrmUrl(''), DEFAULT_TGSTRM_URL);
  assert.strictEqual(normalizeTgStrmUrl('   '), DEFAULT_TGSTRM_URL);
  assert.strictEqual(normalizeTgStrmUrl('https://tgstrm.julietmike.net'), DEFAULT_TGSTRM_URL);
  assert.strictEqual(normalizeTgStrmUrl('https://tgstrm.julietmike.net/'), DEFAULT_TGSTRM_URL);
  assert.strictEqual(normalizeTgStrmUrl('http://julietmike.net:3033/tg'), DEFAULT_TGSTRM_URL);
});

it('preserves custom non-legacy URLs and strips trailing slashes', () => {
  assert.strictEqual(normalizeTgStrmUrl('https://custom.example.com///'), 'https://custom.example.com');
  assert.strictEqual(
    normalizeTgStrmUrl('https://custom.example.com/?ref=tgstrm.julietmike.net'),
    'https://custom.example.com/?ref=tgstrm.julietmike.net'
  );
  assert.strictEqual(normalizeTgStrmUrl('  https://tgstrm.nbyte.org/  '), 'https://tgstrm.nbyte.org');
});

console.log(`All ${passed} tgStreamerDefaults tests passed.`);

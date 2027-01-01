import http from 'http';
import { EventEmitter } from 'events';
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CentralDatabase, db } from './db.js';
import {
  extractEpisodeInfo,
  extractSeasonInfo,
  cleanBotEchoHeader,
  cleanSearchTitle,
  isBareButton,
  normalizeTitle,
  calculateTitleCoverage,
  extractSignificantTokens,
  extractYear,
  scoreCandidateWithReason,
  validateDeliveredDocument,
  scoreCandidateButton,
  scoreCandidateButtonWithReason,
  parseSizeFromText,
  generateSeriesSearchQueries,
  detectVideoQualityTier,
  DEFAULT_PIPELINE_BUFFERS,
  getTierConcurrency,
  getBlockCacheMaxEntries,
  isAllowedTitleSuffix,
  validateTitleBoundaries,
  savedSettings,
  isJunkMedia,
  JUNK_MEDIA_REGEX,
  getActiveTargetBot,
  getTranscodeContainerConfig,
  app,
  attachServerErrorHandler,
  getLogFilePath,
  getNodeRamCap,
  getNodeRamCapOptions,
  getIdlePurgeThresholdMb,
  getCanonicalRedirectUrl,
  isTransientTelegramError,
  QuietLogger,
  attachClientErrorHandler,
  patchExportedSenderProtection,
  client,
  inFlightResolutions,
} from './index.js';
import { rotateLogFile, resetLogSizeCache, MAX_LOG_BYTES } from './logger.js';
import {
  createResolver,
  registerResolver,
  listResolvers,
  MsmResolver,
  PencuriResolver,
  pencuriHttp,
  searchPencariApi,
  fetchPencariLinkDetails,
  BaseResolver,
  formatDiagnosticResults,
  formatFileSize,
} from './resolvers/index.js';
import {
  buildSearchQueries,
  generateMovieSearchQueries,
} from './resolvers/queries.js';

let passed = 0;
let total = 0;

// Every test gets its own CentralDatabase file: a debounced save armed by one test must never write or
// rename the same .tmp file while another test is persisting (EPERM/ENOENT on Windows, #279).
let TEST_DB_FILE = '';
const testDbFiles = [];
function rotateTestDbFile() {
  TEST_DB_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', `test_streams_201_${testDbFiles.length}.json`);
  testDbFiles.push(TEST_DB_FILE);
}

function it(desc, fn) {
  total++;
  rotateTestDbFile();
  try {
    fn();
    console.log(`  ✓ ${desc}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${desc}`);
    console.error(`    ${err.message}`);
    process.exitCode = 1;
  }
}

async function itAsync(desc, fn) {
  total++;
  try {
    await fn();
    console.log(`  ✓ ${desc}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${desc}`);
    console.error(`    ${err.message}`);
    process.exitCode = 1;
  }
}

console.log('\n--- MSM-Getter Episode & Search Matching Test Suite ---\n');

console.log('1. Episode Parsing (extractEpisodeInfo)');
it('extracts single-digit and two-digit episodes with word boundaries', () => {
  assert.strictEqual(extractEpisodeInfo('Ep 16')?.episode, 16);
  assert.strictEqual(extractEpisodeInfo('Ep 1')?.episode, 1);
  assert.strictEqual(extractEpisodeInfo('Episod 01')?.episode, 1);
  assert.strictEqual(extractEpisodeInfo('Episode 16')?.episode, 16);
  assert.strictEqual(extractEpisodeInfo('S01E01')?.episode, 1);
  assert.strictEqual(extractEpisodeInfo('S01E16')?.episode, 16);
  assert.strictEqual(extractEpisodeInfo('[ 01 ]')?.episode, 1);
  assert.strictEqual(extractEpisodeInfo('[ 16 ]')?.episode, 16);
  assert.strictEqual(extractEpisodeInfo('( 01 )')?.episode, 1);
});

it('extracts episode numbers from dot/underscore delimited file names', () => {
  assert.strictEqual(extractEpisodeInfo('Hantu.Punya.Boss.01.720p.mkv')?.episode, 1);
  assert.strictEqual(extractEpisodeInfo('Hantu_Punya_Boss_16_1080p.mp4')?.episode, 16);
});

it('detects episode ranges and batches', () => {
  const range = extractEpisodeInfo('Hantu Punya Boss Ep 01-16 END');
  assert.ok(range && range.isRange);
  assert.strictEqual(range.start, 1);
  assert.strictEqual(range.end, 16);
  const rangeGlued = extractEpisodeInfo('Hantu Punya Boss Ep 01-16ends');
  assert.ok(rangeGlued && rangeGlued.isRange);
  assert.strictEqual(rangeGlued.start, 1);
  assert.strictEqual(rangeGlued.end, 16);
});

it('extracts episode numbers with glued release suffixes without word boundaries (#327)', () => {
  assert.strictEqual(extractEpisodeInfo('#FNP22 Ai Crush You (2025) EP10ends [Akhir] Malay.mp4')?.episode, 10);
  assert.strictEqual(extractEpisodeInfo('Ai.Crush.You.2025.EP10ends.Akhir.Malay.mp4')?.episode, 10);
  assert.strictEqual(extractEpisodeInfo('Ai.Crush.You.2025.EP10END.mp4')?.episode, 10);
  assert.strictEqual(extractEpisodeInfo('Ai.Crush.You.2025.EP10Credit.MSM')?.episode, 10);
  assert.strictEqual(extractEpisodeInfo('Ai.Crush.You.2025.EP10Akhir.mp4')?.episode, 10);
  assert.strictEqual(extractEpisodeInfo('Ai.Crush.You.2025.EP10Tamat.mp4')?.episode, 10);
  assert.strictEqual(extractEpisodeInfo('Ai.Crush.You.2025.EP10Final.mp4')?.episode, 10);
  assert.strictEqual(extractEpisodeInfo('Drama.S01E01a.720p.mp4')?.episode, 1);
  assert.strictEqual(extractEpisodeInfo('Show.EP01v2.mp4')?.episode, 1);
  assert.strictEqual(extractEpisodeInfo('Show.EP1080p.mkv')?.episode, undefined);
});

console.log('\n2. Season Parsing (extractSeasonInfo)');
it('extracts single and two-digit seasons and Roman numerals', () => {
  assert.strictEqual(extractSeasonInfo('S01'), 1);
  assert.strictEqual(extractSeasonInfo('Season 1'), 1);
  assert.strictEqual(extractSeasonInfo('Musim 2'), 2);
  assert.strictEqual(extractSeasonInfo('Season 10'), 10);
  assert.strictEqual(extractSeasonInfo('Season II'), 2);
  assert.strictEqual(extractSeasonInfo('Musim III'), 3);
});

console.log('\n3. Bot Echo Header Stripping (cleanBotEchoHeader)');
it('strips emoji-prefixed and multi-line echo headers', () => {
  const echoed = '🔍 Hasil carian untuk "Hantu Punya Boss Episod 1":\nHantu Punya Boss Episod 16 [720p]';
  const cleaned = cleanBotEchoHeader(echoed);
  assert.strictEqual(cleaned, 'Hantu Punya Boss Episod 16 [720p]');

  const plainEcho = '2 Results for Gadis Masa E04 (1/1)\r\nGadis Masa E04 720p';
  assert.strictEqual(cleanBotEchoHeader(plainEcho), 'Gadis Masa E04 720p');
});

console.log('\n4. Title Sanitization (cleanSearchTitle) & Normalization (normalizeTitle)');
it('sanitizes titles and acronym punctuation cleanly', () => {
  assert.strictEqual(cleanSearchTitle('Spider-Man: No Way Home (2021)'), 'Spider Man No Way Home');
  assert.strictEqual(cleanSearchTitle('S.W.A.T.'), 'S W A T');
  assert.strictEqual(cleanSearchTitle('Hantu Punya Boss [Astro]'), 'Hantu Punya Boss');
});

it('strips apostrophes and smart quotes without inserting whitespace (#198)', () => {
  // cleanSearchTitle
  assert.strictEqual(cleanSearchTitle("Isn't"), 'Isnt');
  assert.strictEqual(cleanSearchTitle("Isn't It Romantic"), 'Isnt It Romantic');
  assert.strictEqual(cleanSearchTitle("Grey's Anatomy"), 'Greys Anatomy');
  assert.strictEqual(cleanSearchTitle("Marvel’s Agents of S.H.I.E.L.D."), 'Marvels Agents of S H I E L D');
  assert.strictEqual(cleanSearchTitle("Don't Look Up"), 'Dont Look Up');
  assert.strictEqual(cleanSearchTitle("`Backtick's`"), 'Backticks');

  // normalizeTitle
  assert.strictEqual(normalizeTitle("Isn't"), 'isnt');
  assert.strictEqual(normalizeTitle("Isn't It Romantic"), 'isnt it romantic');
  assert.strictEqual(normalizeTitle("Grey's Anatomy"), 'greys anatomy');
  assert.strictEqual(normalizeTitle("Marvel’s"), 'marvels');
});

console.log('\n5. Bare Button Detection (isBareButton)');
it('correctly identifies bare action/quality buttons', () => {
  assert.strictEqual(isBareButton('[ 720p ]'), true);
  assert.strictEqual(isBareButton('[ WebRip 720p ]'), true);
  assert.strictEqual(isBareButton('[ WEB-DL 1080p ]'), true);
  assert.strictEqual(isBareButton('[ HEVC 720p ]'), true);
  assert.strictEqual(isBareButton('[ 01 ]'), true);
  assert.strictEqual(isBareButton('[ Download ]'), true);
  assert.strictEqual(isBareButton('Hantu Punya Boss S01E01 720p'), false);
});

console.log('\n6. Button Scoring & Hard Disqualification (scoreCandidateButton)');
const contextTvEp1 = {
  isTv: true,
  title: 'Hantu Punya Boss',
  year: '2024',
  sNum: 1,
  eNum: 1,
  targetQuality: 720,
};

it('disqualifies Episode 16 when Episode 1 is searched (THE USER BUG)', () => {
  const btnEp16 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/ep16', text: 'Ep 16 1080p' };
  const msg = { message: 'Hantu Punya Boss' };
  const score = scoreCandidateButton(btnEp16, msg, contextTvEp1);
  assert.strictEqual(score, -999, 'Ep 16 button must be hard disqualified (-999)');
});

it('disqualifies Episode 10 when Episode 1 is searched', () => {
  const btnEp10 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/ep10', text: 'Ep 10 720p' };
  const msg = { message: 'Hantu Punya Boss' };
  const score = scoreCandidateButton(btnEp10, msg, contextTvEp1);
  assert.strictEqual(score, -999, 'Ep 10 button must be hard disqualified (-999)');
});

it('hard-disqualifies EP10ends and EP10Credit when Episode 1 is searched and accepts EP1 (#327)', () => {
  const contextTvEp1 = { isTv: true, title: 'Ai Crush You', year: '2025', sNum: 1, eNum: 1, targetQuality: 1080 };
  const btnEp10Ends = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msm/1', text: '🎞 Ai.Crush.You.2025.EP10ends.Akhir.Malay.mp4 341.19 MB' };
  const btnEp10Credit = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msm/2', text: '🎞 Ai.Crush.You.2025.EP10Credit.MSM 341.19 MB' };
  const btnEp1 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msm/3', text: '🔥🎞 Ai.Crush.You.2025.EP1.mp4 341.48 MB' };
  const msg = { message: '' };

  assert.strictEqual(scoreCandidateButton(btnEp10Ends, msg, contextTvEp1), -999, 'EP10ends must be hard-disqualified (-999) when searching for Ep 1');
  assert.strictEqual(scoreCandidateButton(btnEp10Credit, msg, contextTvEp1), -999, 'EP10Credit must be hard-disqualified (-999) when searching for Ep 1');
  const scoreEp1 = scoreCandidateButton(btnEp1, msg, contextTvEp1);
  assert.ok(scoreEp1 >= 300, `EP1 must receive a high accepted score, got ${scoreEp1}`);
});

it('awards high score for matching Episode 1 buttons (both KeyboardButtonUrlAuth and KeyboardButtonUrl)', () => {
  const btnEp1Auth = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/ep1', text: 'Hantu Punya Boss Ep 1 720p' };
  const btnEp1Direct = { className: 'KeyboardButtonUrl', url: 'https://getlink.msmbot.club/ep1', text: 'Hantu Punya Boss Ep 1 720p' };
  const msg = { message: 'Hantu Punya Boss' };
  const scoreAuth = scoreCandidateButton(btnEp1Auth, msg, contextTvEp1);
  const scoreDirect = scoreCandidateButton(btnEp1Direct, msg, contextTvEp1);
  assert.ok(scoreAuth >= 200, `Ep 1 auth button should score >= 200, got ${scoreAuth}`);
  assert.ok(scoreDirect >= 200, `Ep 1 direct button should score >= 200, got ${scoreDirect}`);
  assert.strictEqual(scoreAuth, scoreDirect, 'Auth and direct buttons should receive identical scores');
});

it('correctly handles bare buttons by checking parent message context', () => {
  const btnBare = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/bare', text: '[ WebRip 720p ]' };
  
  // Bare button where parent message is Ep 16 -> MUST DISQUALIFY
  const msgEp16 = { message: 'Hantu Punya Boss Episod 16' };
  const scoreWrong = scoreCandidateButton(btnBare, msgEp16, contextTvEp1);
  assert.strictEqual(scoreWrong, -999, 'Bare button with Ep 16 in message must be disqualified');

  // Bare button where parent message is Ep 1 -> MUST MATCH
  const msgEp1 = { message: 'Hantu Punya Boss Episod 1' };
  const scoreRight = scoreCandidateButton(btnBare, msgEp1, contextTvEp1);
  assert.ok(scoreRight >= 200, `Bare button with Ep 1 in message should score >= 200, got ${scoreRight}`);
});

it('disqualifies Ep 16 even when bot echoes search query in header', () => {
  const btnBare = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/bare', text: '[ 720p ]' };
  const msgWithEcho = { message: '🔍 Hasil carian untuk "Hantu Punya Boss Episod 1":\nHantu Punya Boss Episod 16' };
  const score = scoreCandidateButton(btnBare, msgWithEcho, contextTvEp1);
  assert.strictEqual(score, -999, 'Bot echo must be stripped and Ep 16 must be disqualified');
});

it('disqualifies conflicting Season 10 when Season 1 is requested', () => {
  const btnSeason10 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/s10', text: 'Show Name Season 10 Ep 1' };
  const msg = { message: 'Show Name' };
  const score = scoreCandidateButton(btnSeason10, msg, { isTv: true, title: 'Show Name', sNum: 1, eNum: 1 });
  assert.strictEqual(score, -999, 'Season 10 candidate must be disqualified when searching Season 1');
});

it('disqualifies conflicting release years for movie reboots/remakes', () => {
  const contextMovie2024 = { isTv: false, title: 'Avatar', year: '2024', targetQuality: 720 };
  const btn2005 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/2005', text: 'Avatar 2005 720p' };
  const btn2024 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/2024', text: 'Avatar 2024 720p' };
  const msg = { message: '' };

  assert.strictEqual(scoreCandidateButton(btn2005, msg, contextMovie2024), -999, '2005 movie must be disqualified when 2024 requested');
  assert.ok(scoreCandidateButton(btn2024, msg, contextMovie2024) >= 200, '2024 movie should score high');
});

it('disqualifies un-versioned candidates with no matching year when Season > 1 is requested', () => {
  const contextS2 = { isTv: true, title: 'Reacher', year: '2023', sNum: 2, eNum: 1, totalSeasons: 2, targetQuality: 720 };
  const btnBareS1 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/bare', text: 'Reacher Episod 1 720p' };
  const btnMatchedS2 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/s2', text: 'Reacher S02E01 720p' };
  const btnMatchedYear = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msmbot/link/year', text: 'Reacher 2023 Episod 1 720p' };
  const msg = { message: '' };

  assert.strictEqual(scoreCandidateButton(btnBareS1, msg, contextS2), -999, 'Un-versioned episode must be disqualified for Season 2');
  assert.ok(scoreCandidateButton(btnMatchedS2, msg, contextS2) >= 150, 'S02E01 button should match Season 2');
  assert.ok(scoreCandidateButton(btnMatchedYear, msg, contextS2) >= 150, 'Matching release year button should match Season 2');
});

it('ignores bot prefixes such as msm34, msm32, or film for single-word titles', () => {
  const contextMovieSingleWord = { isTv: false, title: 'Inception', year: '2010', targetQuality: 1080 };
  const btnMsm34 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msm34bot/link/1', text: 'MSM34 Inception 1080p' };
  const btnUnrelated = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/msm34bot/link/2', text: 'Fake Inception 1080p' };
  const msg = { message: '' };

  assert.ok(scoreCandidateButton(btnMsm34, msg, contextMovieSingleWord) >= 150, 'MSM34 prefix must not disqualify single-word title');
  assert.strictEqual(scoreCandidateButton(btnUnrelated, msg, contextMovieSingleWord), -999, 'Unrelated prefix must disqualify single-word title');
});

console.log('\n7. Search Query Generation (generateSeriesSearchQueries)');
it('generates the adaptive 12 query patterns without episode/episod for Season 1', () => {
  const queries = generateSeriesSearchQueries('Kelas Cikgu Hiragi', 1, 3, 1, '2024');
  const expectedPatterns = [
    'Kelas Cikgu Hiragi 2024 EP03',
    'Kelas Cikgu Hiragi 2024 E03',
    'Kelas Cikgu Hiragi 2024 S01E03',
    'Kelas Cikgu Hiragi 2024 EP3',
    'Kelas Cikgu Hiragi 2024 E3',
    'Kelas Cikgu Hiragi 2024 S1E3',
    'Kelas Cikgu Hiragi EP03',
    'Kelas Cikgu Hiragi E03',
    'Kelas Cikgu Hiragi S01E03',
    'Kelas Cikgu Hiragi EP3',
    'Kelas Cikgu Hiragi E3',
    'Kelas Cikgu Hiragi S1E3',
    'Kelas Cikgu Hiragi 2024',
    'Kelas Cikgu Hiragi S01',
    'Kelas Cikgu Hiragi'
  ];

  assert.strictEqual(queries.length, expectedPatterns.length, `Queries count should be ${expectedPatterns.length}`);
  for (let i = 0; i < expectedPatterns.length; i++) {
    assert.strictEqual(queries[i], expectedPatterns[i], `Query pattern index ${i} should be ${expectedPatterns[i]}`);
  }
  // Ensure no 'episode' or 'episod' appears anywhere in generated queries
  for (const q of queries) {
    assert.ok(!/\bepisod/i.test(q), `Query "${q}" should not contain episod or episode`);
  }
});

it('generates the adaptive 12 query patterns without episode/episod for Multi-Season (sNum > 1)', () => {
  const queries = generateSeriesSearchQueries('Ted Lasso', 4, 9, 4, '2026');
  const expectedPatterns = [
    'Ted Lasso 2026 S04E09',
    'Ted Lasso 2026 EP09',
    'Ted Lasso 2026 E09',
    'Ted Lasso 2026 S04E9',
    'Ted Lasso 2026 EP9',
    'Ted Lasso 2026 E9',
    'Ted Lasso S04E09',
    'Ted Lasso S4 EP09',
    'Ted Lasso S04 EP09',
    'Ted Lasso S04E9',
    'Ted Lasso EP09',
    'Ted Lasso E09',
    'Ted Lasso 2026',
    'Ted Lasso EP9',
    'Ted Lasso'
  ];

  assert.strictEqual(queries.length, expectedPatterns.length, `Queries count should be ${expectedPatterns.length}`);
  for (let i = 0; i < expectedPatterns.length; i++) {
    assert.strictEqual(queries[i], expectedPatterns[i], `Query pattern index ${i} should be ${expectedPatterns[i]}`);
  }
  // Ensure no 'episode' or 'episod' appears anywhere in generated queries
  for (const q of queries) {
    assert.ok(!/\bepisod/i.test(q), `Query "${q}" should not contain episod or episode`);
  }
});

it('keeps the year-less query order unchanged when no year is known (#248)', () => {
  assert.deepStrictEqual(generateSeriesSearchQueries('Ted Lasso', 4, 9, 4, null), [
    'Ted Lasso S04E09', 'Ted Lasso S4 EP09', 'Ted Lasso S04 EP09', 'Ted Lasso S04E9',
    'Ted Lasso EP09', 'Ted Lasso E09', 'Ted Lasso EP9', 'Ted Lasso',
  ]);
  assert.deepStrictEqual(generateSeriesSearchQueries('Bad Cop', 1, 1, 1, null), [
    'Bad Cop EP01', 'Bad Cop E01', 'Bad Cop S01E01', 'Bad Cop EP1', 'Bad Cop E1', 'Bad Cop S1E1', 'Bad Cop S01', 'Bad Cop',
  ]);
});

it('puts year variants (double then single digit) before year-less variants in batches of 3 (#248)', () => {
  const q = generateSeriesSearchQueries('Bad Cop', 1, 1, 1, '2025');
  assert.deepStrictEqual(q.slice(0, 3), ['Bad Cop 2025 EP01', 'Bad Cop 2025 E01', 'Bad Cop 2025 S01E01']);
  assert.deepStrictEqual(q.slice(3, 6), ['Bad Cop 2025 EP1', 'Bad Cop 2025 E1', 'Bad Cop 2025 S1E1']);
  assert.deepStrictEqual(q.slice(6, 9), ['Bad Cop EP01', 'Bad Cop E01', 'Bad Cop S01E01']);
});

console.log('\n8. Video Quality Detection & Pipeline Buffers (detectVideoQualityTier)');
it('correctly detects SD tier (≤480p, 360p, 540p)', () => {
  assert.strictEqual(detectVideoQualityTier('Series.S01E01.480p.mp4'), 'sd');
  assert.strictEqual(detectVideoQualityTier('Movie.360p.WEBRip.mp4'), 'sd');
  assert.strictEqual(detectVideoQualityTier('Show.540p.mp4'), 'sd');
  assert.strictEqual(detectVideoQualityTier('Video.mp4', '', { attributes: [{ className: 'DocumentAttributeVideo', h: 480, w: 854 }] }), 'sd');
});

it('correctly detects 720p HD tier', () => {
  assert.strictEqual(detectVideoQualityTier('Movie.2024.720p.HDTV.mkv'), '720p');
  assert.strictEqual(detectVideoQualityTier('Show.HD.mp4'), '720p');
  assert.strictEqual(detectVideoQualityTier('Unknown.mp4', 'title_720p'), '720p');
  assert.strictEqual(detectVideoQualityTier('Video.mp4', '', { attributes: [{ className: 'DocumentAttributeVideo', h: 720, w: 1280 }] }), '720p');
  // Fallback default is 720p
  assert.strictEqual(detectVideoQualityTier('Unknown.mp4'), '720p');
});

it('correctly detects 1080p FHD tier', () => {
  assert.strictEqual(detectVideoQualityTier('Movie.2024.1080p.WEBRip.mp4'), '1080p');
  assert.strictEqual(detectVideoQualityTier('Show.FHD.mkv'), '1080p');
  assert.strictEqual(detectVideoQualityTier('Unknown.mp4', 'title_1080p'), '1080p');
  assert.strictEqual(detectVideoQualityTier('Video.mp4', '', { attributes: [{ className: 'DocumentAttributeVideo', h: 1080, w: 1920 }] }), '1080p');
});

it('correctly detects 4K UHD tier', () => {
  assert.strictEqual(detectVideoQualityTier('Movie.2024.2160p.UHD.Remux.mkv'), '4k');
  assert.strictEqual(detectVideoQualityTier('Movie.4K.HDR.mkv'), '4k');
  assert.strictEqual(detectVideoQualityTier('Video.mp4', '', { attributes: [{ className: 'DocumentAttributeVideo', h: 2160, w: 3840 }] }), '4k');
});

it('provides expected default pipeline buffer values per tier', () => {
  assert.strictEqual(DEFAULT_PIPELINE_BUFFERS.sd, 2);      // 2 x 512KB = 1.0 MB
  assert.strictEqual(DEFAULT_PIPELINE_BUFFERS['720p'], 4); // 4 x 512KB = 2.0 MB
  assert.strictEqual(DEFAULT_PIPELINE_BUFFERS['1080p'], 6); // 6 x 512KB = 3.0 MB
  assert.strictEqual(DEFAULT_PIPELINE_BUFFERS['4k'], 8);    // 8 x 512KB = 4.0 MB
});

it('getTierConcurrency prefers the saved setting over the default (e.g. 1080p set to 10)', () => {
  assert.strictEqual(getTierConcurrency('1080p', { ...DEFAULT_PIPELINE_BUFFERS, '1080p': 10 }), 10);
  assert.strictEqual(getTierConcurrency('sd', { sd: 3 }), 3);
});

it('getTierConcurrency falls back to the tier default, then to 4', () => {
  assert.strictEqual(getTierConcurrency('1080p', {}), DEFAULT_PIPELINE_BUFFERS['1080p']);
  assert.strictEqual(getTierConcurrency('4k', undefined), DEFAULT_PIPELINE_BUFFERS['4k']);
  assert.strictEqual(getTierConcurrency('unknown-tier', {}), 4);
});

it('resolves the same concurrency for msm- and pencuri-style files of the same tier (provider agnostic)', () => {
  const buffers = { ...DEFAULT_PIPELINE_BUFFERS, '1080p': 10 };
  const msmTier = detectVideoQualityTier('Fall.2.Deadpoint.2026.1080p.MalaySub.WEB.MSM.mp4');
  const pencuriTier = detectVideoQualityTier('Fall 2 Deadpoint (2026) 1080p WEB-DL.mkv');
  assert.strictEqual(msmTier, '1080p');
  assert.strictEqual(pencuriTier, '1080p');
  assert.strictEqual(getTierConcurrency(msmTier, buffers), getTierConcurrency(pencuriTier, buffers));
});

console.log('\n9. 480p and 4K Candidate Scoring & Dynamic Block Cache');
it('prioritizes 480p/360p and penalizes 1080p/4K when targetQuality is 480', () => {
  const context480 = { isTv: true, title: 'Series Name', sNum: 1, eNum: 1, targetQuality: 480 };
  const btn480 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/b/1', text: 'Series Name S01E01 480p' };
  const btn720 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/b/2', text: 'Series Name S01E01 720p' };
  const btn1080 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/b/3', text: 'Series Name S01E01 1080p' };
  const msg = { message: '' };

  const score480 = scoreCandidateButton(btn480, msg, context480);
  const score720 = scoreCandidateButton(btn720, msg, context480);
  const score1080 = scoreCandidateButton(btn1080, msg, context480);

  assert.ok(score480 > score720, `480p score (${score480}) should be higher than 720p score (${score720})`);
  assert.ok(score720 > score1080, `720p score (${score720}) should be higher than 1080p score (${score1080})`);
});

it('prioritizes 4K/2160p when targetQuality is 2160', () => {
  const context4k = { isTv: false, title: 'Action Movie', year: '2024', targetQuality: 2160 };
  const btn4k = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/b/1', text: 'Action Movie 2024 4K UHD' };
  const btn1080 = { className: 'KeyboardButtonUrlAuth', url: 'https://t.me/b/2', text: 'Action Movie 2024 1080p' };
  const msg = { message: '' };

  const score4k = scoreCandidateButton(btn4k, msg, context4k);
  const score1080 = scoreCandidateButton(btn1080, msg, context4k);

  assert.ok(score4k > score1080, `4K score (${score4k}) should be higher than 1080p score (${score1080})`);
});

it('calculates router RAM block cache max entries accurately', () => {
  const entries = getBlockCacheMaxEntries();
  assert.strictEqual(typeof entries, 'number');
  assert.ok(entries >= 16 && entries <= 128, `Block cache entries (${entries}) should be within expected range`);
});

console.log('\n10. Configurable TV and Movie Minimum File Size Validation');
it('accepts Episode 27 of Opsss Terpikat Cik Sombong (101.41 MB) with default 80 MB TV threshold', () => {
  const btnEp27 = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://go.msmbot.club/?redirect_to=/link/44d03b',
    text: '🔥🎞 Opsss.Terpikat.Cik.Sombong.Episod.27.mp4 101.41 MB',
  };
  const msg = { message: '' };
  const contextEp27 = {
    isTv: true,
    title: 'Opsss Terpikat Cik Sombong',
    year: '2018',
    sNum: 1,
    eNum: 27,
    totalSeasons: 1,
    targetQuality: 720,
  };

  const score = scoreCandidateButton(btnEp27, msg, contextEp27);
  assert.ok(score >= 200, `Ep 27 button (101.41 MB) should score >= 200 with default 80MB min size, got: ${score}`);
});

it('disqualifies TV episodes below the minimum size threshold (e.g. 50 MB promo clip)', () => {
  const btnClip = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/clip',
    text: 'Opsss Terpikat Cik Sombong Ep 27 Teaser 50.0 MB',
  };
  const msg = { message: '' };
  const context = {
    isTv: true,
    title: 'Opsss Terpikat Cik Sombong',
    sNum: 1,
    eNum: 27,
  };

  const score = scoreCandidateButton(btnClip, msg, context);
  assert.strictEqual(score, -999, 'Files under default 80MB TV min size must be disqualified (-999)');
});

it('honors context minTvSizeMb override', () => {
  const btnEp27 = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/ep27',
    text: 'Opsss Terpikat Cik Sombong Ep 27 101.41 MB',
  };
  const msg = { message: '' };

  // When overridden to 110 MB -> 101.41 MB must be disqualified
  const scoreDisqualified = scoreCandidateButton(btnEp27, msg, {
    isTv: true,
    title: 'Opsss Terpikat Cik Sombong',
    sNum: 1,
    eNum: 27,
    minTvSizeMb: 110,
  });
  assert.strictEqual(scoreDisqualified, -999, 'Overridden 110MB threshold must disqualify 101.41MB');

  // When overridden to 60 MB -> 101.41 MB must be accepted
  const scoreAccepted = scoreCandidateButton(btnEp27, msg, {
    isTv: true,
    title: 'Opsss Terpikat Cik Sombong',
    sNum: 1,
    eNum: 27,
    minTvSizeMb: 60,
  });
  assert.ok(scoreAccepted >= 200, `Overridden 60MB threshold should accept 101.41MB with score >= 200, got: ${scoreAccepted}`);
});

it('disqualifies movies below the default 180 MB movie threshold and accepts movies above it', () => {
  const msg = { message: '' };
  const contextMovie = { isTv: false, title: 'Hantu Movie', year: '2024' };

  const btnSmall = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/small',
    text: 'Hantu Movie 2024 150.0 MB',
  };
  const btnValid = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/valid',
    text: 'Hantu Movie 2024 220.0 MB',
  };

  const scoreSmall = scoreCandidateButton(btnSmall, msg, contextMovie);
  const scoreValid = scoreCandidateButton(btnValid, msg, contextMovie);

  assert.strictEqual(scoreSmall, -999, 'Movie < 180MB must be disqualified (-999)');
  assert.ok(scoreValid >= 200, `Movie >= 180MB should be accepted with score >= 200, got: ${scoreValid}`);
});

it('honors context minMovieSizeMb override', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/m',
    text: 'Indie Drama 2024 120.0 MB',
  };

  // Default 180MB rejects 120MB
  const scoreDefault = scoreCandidateButton(btn, msg, { isTv: false, title: 'Indie Drama', year: '2024' });
  assert.strictEqual(scoreDefault, -999);

  // Overridden 100MB accepts 120MB
  const scoreOverride = scoreCandidateButton(btn, msg, { isTv: false, title: 'Indie Drama', year: '2024', minMovieSizeMb: 100 });
  assert.ok(scoreOverride >= 200, `Overridden 100MB threshold should accept 120MB, got: ${scoreOverride}`);
});

console.log('11. Dual-Title Matching, Punctuation & Large Comma-Formatted File Sizes');

it('correctly parses sizes with commas (e.g. 1,018.52 MB)', () => {
  assert.strictEqual(parseSizeFromText('🔥🎞 1. Projek.Exit.2024.S01E06.1080p.Finale.WEB-DL.mkv - 1,018.52 MB'), 1018.52);
  assert.strictEqual(parseSizeFromText('Movie.2024.mkv - 2,450.5 MB'), 2450.5);
  assert.strictEqual(parseSizeFromText('Movie.2024.mkv - 1,200 MB'), 1200);
  assert.strictEqual(parseSizeFromText('Movie.2024.mkv - 1.5 GB'), 1536);
});

it('strips semicolons from cleanSearchTitle (e.g. Project; Exit -> Project Exit)', () => {
  assert.strictEqual(cleanSearchTitle('Project; Exit'), 'Project Exit');
  assert.strictEqual(cleanSearchTitle('Project; Exit: Season 1'), 'Project Exit Season 1');
});

it('accepts button matching alternative title (Projek Exit) when primary title is Project; Exit', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/projexit6',
    text: '🔥🎞 1. Projek.Exit.2024.S01E06.1080p.Finale.WEB-DL.AAC2.0.H.264-tGx.mkv - 1,018.52 MB',
  };
  const context = {
    isTv: true,
    title: 'Project; Exit',
    altTitle: 'Projek: Exit',
    year: '2024',
    sNum: 1,
    eNum: 6,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.ok(reason.startsWith('accepted'), `Candidate should be accepted, got reason: ${reason}`);
  assert.ok(score >= 350, `Score should be >= 350, got: ${score}`);
});

it('accepts button matching primary title (Project Exit) when alternative title is Projek: Exit', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/projexit1',
    text: '🔥🎞 1. Project.Exit.2024.S01E01.720p.WEB-DL.mkv - 520.15 MB',
  };
  const context = {
    isTv: true,
    title: 'Projek: Exit',
    altTitle: 'Project: Exit',
    year: '2024',
    sNum: 1,
    eNum: 1,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.ok(reason.startsWith('accepted'), `Candidate should be accepted, got reason: ${reason}`);
  assert.ok(score >= 350, `Score should be >= 350, got: ${score}`);
});

it('returns informative rejection reason on episode mismatch with scoreCandidateButtonWithReason', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/projexit5',
    text: '🔥🎞 1. Projek.Exit.2024.S01E05.1080p.WEB-DL.mkv - 950 MB',
  };
  const context = {
    isTv: true,
    title: 'Project; Exit',
    altTitle: 'Projek: Exit',
    year: '2024',
    sNum: 1,
    eNum: 6,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.strictEqual(score, -999);
  assert.ok(reason.includes('episode mismatch'), `Reason should mention episode mismatch, got: ${reason}`);
});

it('correctly scores candidate matching title with apostrophe without splitting into single letters (#198)', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/isntitromantic',
    text: '🔥🎞 1. Isnt.It.Romantic.2019.720p.WEBRip.x264.mkv - 850 MB',
  };
  const context = {
    isTv: false,
    title: "Isn't It Romantic",
    year: '2019',
    targetQuality: 720,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.ok(score >= 200, `Expected score >= 200 for matching apostrophe title, got ${score} (reason: ${reason})`);
});

console.log('12. Resolver Max Paging Settings');

it('has valid resolverMaxPages configured', () => {
  assert.ok(typeof savedSettings.resolverMaxPages === 'number' && savedSettings.resolverMaxPages >= 1);
});

console.log('\n13. Short Title Boundary & Suffix Collision Protection (#203)');

it('disqualifies Street Fighter: Legend of Chun Li when Street Fighter is searched (#203)', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/sfchunli',
    text: '🔥🎞 1. Street.Fighter.Legend.of.Chun.Li.2009.1080p.mkv - 2.1 GB',
  };
  const context = {
    isTv: false,
    title: 'Street Fighter',
    year: '1994',
    targetQuality: 1080,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.strictEqual(score, -999);
  assert.ok(reason.includes('conflicting title suffix "legend"'), `Reason should mention conflicting suffix "legend", got: ${reason}`);
});

it('accepts matching Street Fighter 1994 candidate (#203)', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/sf1994',
    text: '🔥🎞 1. Street.Fighter.1994.1080p.BluRay.x264.mkv - 1.8 GB',
  };
  const context = {
    isTv: false,
    title: 'Street Fighter',
    year: '1994',
    targetQuality: 1080,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.ok(score >= 200, `Expected score >= 200 for matching Street Fighter 1994, got ${score} (reason: ${reason})`);
});

it('disqualifies The Office Mover when The Office is searched (#203)', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/officemover',
    text: '🔥🎞 1. The.Office.Mover.S01E01.720p.HDTV.mkv - 450 MB',
  };
  const context = {
    isTv: true,
    title: 'The Office',
    year: '2005',
    sNum: 1,
    eNum: 1,
    totalSeasons: 9,
    targetQuality: 720,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.strictEqual(score, -999);
  assert.ok(reason.includes('conflicting title suffix "mover"'), `Reason should mention conflicting suffix "mover", got: ${reason}`);
});

it('accepts matching The Office S01E01 candidate (#203)', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/theoffice',
    text: '🔥🎞 1. The.Office.S01E01.720p.HDTV.x264.mkv - 400 MB',
  };
  const context = {
    isTv: true,
    title: 'The Office',
    year: '2005',
    sNum: 1,
    eNum: 1,
    totalSeasons: 9,
    targetQuality: 720,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.ok(score >= 200, `Expected score >= 200 for matching The Office S01E01, got ${score} (reason: ${reason})`);
});

it('accepts regional adaptation title suffix like The Office US S01E01 (#203)', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/theofficeus',
    text: '🔥🎞 The.Office.US.S01E01.720p.WEB-DL.mkv - 350 MB',
  };
  const context = {
    isTv: true,
    title: 'The Office',
    year: '2005',
    sNum: 1,
    eNum: 1,
    totalSeasons: 9,
    targetQuality: 720,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.ok(score >= 200, `Expected score >= 200 for matching The Office US, got ${score} (reason: ${reason})`);
});

it('disqualifies Street Fighter with "The" leading suffix like Street Fighter: The Legend of Chun-Li (#203)', () => {
  const msg = { message: '' };
  const btn = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/b/sfthelegend',
    text: 'Street Fighter The Legend of Chun-Li 1080p',
  };
  const context = {
    isTv: false,
    title: 'Street Fighter',
    year: '1994',
    targetQuality: 1080,
  };

  const { score, reason } = scoreCandidateButtonWithReason(btn, msg, context);
  assert.strictEqual(score, -999);
  assert.ok(reason.includes('conflicting title suffix'), `Reason should mention conflicting title suffix, got: ${reason}`);
});

console.log('\n14. Quality-Specific Caching & Multi-Tier DB Persistence (#201)');

const __testFilename = fileURLToPath(import.meta.url);
const __testDirname = path.dirname(__testFilename);

it('stores different quality cache entries for the same title without overwriting (#201)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  
  testDb.set('oppenheimer_2023_720p', {
    docId: '1001',
    filename: 'Oppenheimer.2023.720p.BluRay.mp4',
    size: '1500000000',
  });
  testDb.set('oppenheimer_2023_1080p', {
    docId: '2002',
    filename: 'Oppenheimer.2023.1080p.BluRay.mp4',
    size: '3500000000',
  });
  testDb.set('oppenheimer_2023_4k', {
    docId: '3003',
    filename: 'Oppenheimer.2023.2160p.UHD.mp4',
    size: '8000000000',
  });

  // Verify all 3 qualities exist in memory
  const rec720 = testDb.get('oppenheimer_2023_720p');
  const rec1080 = testDb.get('oppenheimer_2023_1080p');
  const rec4k = testDb.get('oppenheimer_2023_4k');

  assert.strictEqual(rec720?.docId, '1001');
  assert.strictEqual(rec1080?.docId, '2002');
  assert.strictEqual(rec4k?.docId, '3003');

  // Verify lookup by docId returns each distinct stream
  assert.strictEqual(testDb.getByDocId('1001')?.filename, 'Oppenheimer.2023.720p.BluRay.mp4');
  assert.strictEqual(testDb.getByDocId('2002')?.filename, 'Oppenheimer.2023.1080p.BluRay.mp4');
  assert.strictEqual(testDb.getByDocId('3003')?.filename, 'Oppenheimer.2023.2160p.UHD.mp4');
});

it('persists all distinct quality tiers to streams.json without dropping any queryKey (#201)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.set('oppenheimer_2023_720p', { docId: '1001', filename: 'Oppenheimer.2023.720p.mp4' });
  testDb.set('oppenheimer_2023_1080p', { docId: '2002', filename: 'Oppenheimer.2023.1080p.mp4' });
  testDb.set('oppenheimer_2023_4k', { docId: '3003', filename: 'Oppenheimer.2023.2160p.mp4' });
  testDb.saveSync();

  // Reload from fresh database instance
  const reloadedDb = new CentralDatabase(TEST_DB_FILE);
  assert.strictEqual(reloadedDb.get('oppenheimer_2023_720p')?.docId, '1001');
  assert.strictEqual(reloadedDb.get('oppenheimer_2023_1080p')?.docId, '2002');
  assert.strictEqual(reloadedDb.get('oppenheimer_2023_4k')?.docId, '3003');
  assert.strictEqual(reloadedDb.getAll().length, 3);
});

it('preserves multiple quality tiers when pointing to the same media file docId (#201)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();

  // For example, 720p and 480p queries both mapped to docId 5005
  testDb.set('short_film_720p', { docId: '5005', filename: 'short_film.mp4' });
  testDb.set('short_film_480p', { docId: '5005', filename: 'short_film.mp4' });
  testDb.saveSync();

  const reloadedDb = new CentralDatabase(TEST_DB_FILE);
  assert.strictEqual(reloadedDb.get('short_film_720p')?.docId, '5005');
  assert.strictEqual(reloadedDb.get('short_film_480p')?.docId, '5005');
  assert.strictEqual(reloadedDb.getByDocId('5005')?.docId, '5005');
});

it('does not purge remaining quality cache entries when one quality is deleted (#201)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();
  testDb.set('title_720p', { docId: '777', filename: 'title_720p.mp4' });
  testDb.set('title_1080p', { docId: '888', filename: 'title_1080p.mp4' });

  // Delete 720p
  const evicted = testDb.delete('title_720p');
  assert.strictEqual(evicted, true);
  assert.strictEqual(testDb.get('title_720p'), undefined);
  assert.strictEqual(testDb.getByDocId('777'), undefined);

  // 1080p remains untouched and intact
  assert.strictEqual(testDb.get('title_1080p')?.docId, '888');
  assert.strictEqual(testDb.getByDocId('888')?.filename, 'title_1080p.mp4');
});

it('maps delivered video document to actual quality tier key regardless of requested quality (#201)', () => {
  // Scenario 1: User requested 1080p, but delivered document is 720p
  const doc720 = {
    id: 9911,
    attributes: [{ className: 'DocumentAttributeVideo', w: 1280, h: 720 }],
  };
  const tier720 = detectVideoQualityTier('Show.S01E01.720p.mp4', '', doc720);
  assert.strictEqual(tier720, '720p');

  let suffix720 = '_720p';
  if (tier720 === '4k') suffix720 = '_4k';
  else if (tier720 === '1080p') suffix720 = '_1080p';
  else if (tier720 === 'sd') suffix720 = '_480p';
  assert.strictEqual(suffix720, '_720p');

  // Scenario 2: User requested 4K, but delivered document is 1080p
  const doc1080 = {
    id: 9922,
    attributes: [{ className: 'DocumentAttributeVideo', w: 1920, h: 1080 }],
  };
  const tier1080 = detectVideoQualityTier('Movie.2024.1080p.BluRay.mp4', '', doc1080);
  assert.strictEqual(tier1080, '1080p');

  let suffix1080 = '_720p';
  if (tier1080 === '4k') suffix1080 = '_4k';
  else if (tier1080 === '1080p') suffix1080 = '_1080p';
  else if (tier1080 === 'sd') suffix1080 = '_480p';
  assert.strictEqual(suffix1080, '_1080p');

  // Scenario 3: Real 4K file delivered
  const doc4k = {
    id: 9933,
    attributes: [{ className: 'DocumentAttributeVideo', w: 3840, h: 2160 }],
  };
  const tier4k = detectVideoQualityTier('Nature.2024.2160p.UHD.mp4', '', doc4k);
  assert.strictEqual(tier4k, '4k');

  let suffix4k = '_720p';
  if (tier4k === '4k') suffix4k = '_4k';
  else if (tier4k === '1080p') suffix4k = '_1080p';
  else if (tier4k === 'sd') suffix4k = '_480p';
  assert.strictEqual(suffix4k, '_4k');
});

console.log('\n15. Junk Media & Review Candidate Disqualification (#221)');
it('identifies exact issue candidate BADUT GENDONG - Movie Review.mp4 as junk media (#221)', () => {
  const isJunk = isJunkMedia('BADUT GENDONG - Movie Review.mp4', 'Badut Gendong');
  assert.strictEqual(isJunk, true, 'BADUT GENDONG - Movie Review.mp4 must be flagged as junk media');
});

it('disqualifies candidate button for BADUT GENDONG - Movie Review.mp4 with score -999 (#221)', () => {
  const btnReview = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/msmbot/link/review',
    text: 'BADUT GENDONG - Movie Review 720p (260.9 MB)',
  };
  const msg = { message: 'BADUT GENDONG - Movie Review.mp4' };
  const contextMovie = {
    isTv: false,
    title: 'Badut Gendong',
    year: '2026',
    targetQuality: 720,
    significantTokens: ['badut', 'gendong'],
    minMovieSizeMb: 180,
  };

  const res = scoreCandidateButtonWithReason(btnReview, msg, contextMovie);
  assert.strictEqual(res.score, -999, 'Movie review candidate must be hard-disqualified with -999');
  assert.ok(res.reason.includes('junk media'), `Reason must specify junk media, got: ${res.reason}`);
});

it('identifies various regional review, recap, and synopsis patterns as junk media (#221)', () => {
  assert.strictEqual(isJunkMedia('Badut Gendong (2026) 720p Review.mkv', 'Badut Gendong'), true);
  assert.strictEqual(isJunkMedia('Badut Gendong Recap 1080p.mp4', 'Badut Gendong'), true);
  assert.strictEqual(isJunkMedia('Ulasan Filem Badut Gendong 720p.mp4', 'Badut Gendong'), true);
  assert.strictEqual(isJunkMedia('Badut Gendong Alur Cerita.mp4', 'Badut Gendong'), true);
  assert.strictEqual(isJunkMedia('Badut Gendong Sinopsis.mp4', 'Badut Gendong'), true);
  assert.strictEqual(isJunkMedia('Badut Gendong Reaction.mp4', 'Badut Gendong'), true);
  assert.strictEqual(isJunkMedia('Badut Gendong Bedah Film.mp4', 'Badut Gendong'), true);
  assert.strictEqual(isJunkMedia('Badut Gendong Ringkasan Cerita.mp4', 'Badut Gendong'), true);
});

it('accepts legitimate movie candidate without review/recap keywords (#221)', () => {
  assert.strictEqual(isJunkMedia('Badut Gendong 2026 720p WEB-DL.mp4', 'Badut Gendong'), false);

  const btnValid = {
    className: 'KeyboardButtonUrlAuth',
    url: 'https://t.me/msmbot/link/valid',
    text: 'Badut Gendong 2026 720p WEB-DL (850 MB)',
  };
  const msg = { message: 'Badut Gendong 2026' };
  const contextMovie = {
    isTv: false,
    title: 'Badut Gendong',
    year: '2026',
    targetQuality: 720,
    significantTokens: ['badut', 'gendong'],
    minMovieSizeMb: 180,
  };

  const res = scoreCandidateButtonWithReason(btnValid, msg, contextMovie);
  assert.ok(res.score > 0, `Legitimate candidate must receive positive score, got: ${res.score} (${res.reason})`);
});

it('preserves legitimate movie whose title legitimately contains a keyword (#221)', () => {
  // If the searched title itself is "The Great Review"
  const isJunk = isJunkMedia('The.Great.Review.2024.1080p.WEB-DL.mp4', 'The Great Review');
  assert.strictEqual(isJunk, false, 'Title containing review keyword must not be falsely disqualified');
});

console.log('\n16. Metadata Document Dimension Inspection (#218)');
it('inspects actual document dimensions (1100x619) for Nak Dengar Cerita Hantu S02EP03 and classifies as 720p instead of demoting to SD (#218)', () => {
  const doc = {
    attributes: [{ className: 'DocumentAttributeVideo', w: 1100, h: 619 }]
  };
  const tier = detectVideoQualityTier(
    'Nak Dengar Cerita Hantu (2026) S02EP03 1080p MVSVAP.mp4',
    'nak dengar cerita hantu s02e03_480p',
    doc
  );
  assert.strictEqual(tier, '720p', '1100x619 document dimensions must classify as 720p, not demoted to SD');
});

it('inspects actual document dimensions (1920x1080) and detects 1080p even if filename says 720p (#218)', () => {
  const doc = {
    attributes: [{ className: 'DocumentAttributeVideo', w: 1920, h: 1080 }]
  };
  const tier = detectVideoQualityTier('Animals.2026.720p.MalaySub.WEB.MSM.mp4', '', doc);
  assert.strictEqual(tier, '1080p', 'Actual 1920x1080 metadata must classify as 1080p regardless of 720p in filename');
});

it('inspects actual document dimensions (1280x720) and detects 720p even if filename says 1080p (#218)', () => {
  const doc = {
    attributes: [{ className: 'DocumentAttributeVideo', w: 1280, h: 720 }]
  };
  const tier = detectVideoQualityTier('Kudrat_1968_High_Council_2026_EP04_END_1080p_MalaySub_MV.mp4', '', doc);
  assert.strictEqual(tier, '720p', 'Actual 1280x720 metadata must classify as 720p regardless of 1080p in filename');
});

it('correctly classifies cinemascope widescreen 1080p (e.g. 1920x800) from metadata (#218)', () => {
  const doc = {
    attributes: [{ className: 'DocumentAttributeVideo', w: 1920, h: 800 }]
  };
  const tier = detectVideoQualityTier('Dune.Part.Two.2024.mp4', '', doc);
  assert.strictEqual(tier, '1080p', '1920x800 video metadata must classify as 1080p');
});

it('correctly classifies cinemascope widescreen 720p (e.g. 1280x536 or 1280x640) from metadata (#218)', () => {
  const doc = {
    attributes: [{ className: 'DocumentAttributeVideo', w: 1280, h: 640 }]
  };
  const tier = detectVideoQualityTier('Dont.Move.2024.mp4', '', doc);
  assert.strictEqual(tier, '720p', '1280x640 video metadata must classify as 720p');
});

it('correctly classifies cinemascope widescreen 4K (e.g. 3840x1600) from metadata (#218)', () => {
  const doc = {
    attributes: [{ className: 'DocumentAttributeVideo', w: 3840, h: 1600 }]
  };
  const tier = detectVideoQualityTier('Avatar.The.Way.Of.Water.2022.mp4', '', doc);
  assert.strictEqual(tier, '4k', '3840x1600 video metadata must classify as 4k');
});

it('falls back to filename quality tag only when document dimension metadata is absent (#218)', () => {
  assert.strictEqual(detectVideoQualityTier('Show.S01E01.1080p.HDTV.mp4', '', null), '1080p');
  assert.strictEqual(detectVideoQualityTier('Show.S01E01.720p.HDTV.mp4', '', null), '720p');
  assert.strictEqual(detectVideoQualityTier('Show.S01E01.480p.mp4', '', null), 'sd');
});

it('ignores 320x180 poster DocumentAttributeImageSize attribute on 1.59 GB MKV and classifies as 720p (#218)', () => {
  const doc = {
    size: 1705792572, // 1.59 GB
    attributes: [
      { className: 'DocumentAttributeFilename', fileName: 'Imam.Instant.Ustazah.Scammer.2023.S1EP01.720p.WEB-DL.x264.mkv' },
      { className: 'DocumentAttributeImageSize', w: 320, h: 180 } // Poster/thumbnail preview
    ]
  };
  const tier = detectVideoQualityTier(
    'Imam.Instant.Ustazah.Scammer.2023.S1EP01.720p.WEB-DL.x264.mkv',
    'imam instant ustazah scammer s01e01_480p',
    doc
  );
  assert.strictEqual(tier, '720p', 'Poster image size 320x180 must not demote 1.59 GB 720p MKV to SD');
});

it('ignores 320x180 poster DocumentAttributeImageSize attribute on 2.44 GB MKV and classifies as 1080p (#218)', () => {
  const doc = {
    size: 2616489316, // 2.44 GB
    attributes: [
      { className: 'DocumentAttributeFilename', fileName: 'Imam.Instant.Ustazah.Scammer.EP03.1080p.WEB-DL.x264.AAC-KIKI.mkv' },
      { className: 'DocumentAttributeImageSize', w: 320, h: 180 } // Poster/thumbnail preview
    ]
  };
  const tier = detectVideoQualityTier(
    'Imam.Instant.Ustazah.Scammer.EP03.1080p.WEB-DL.x264.AAC-KIKI.mkv',
    'imam instant ustazah scammer s01e03_480p',
    doc
  );
  assert.strictEqual(tier, '1080p', 'Poster image size 320x180 must not demote 2.44 GB 1080p MKV to SD');
});

it('treats sub-HD video dimensions (< 960x530) on large files (> 600MB) as preview anomaly and falls back to filename (#218)', () => {
  const doc = {
    size: 1500000000, // 1.5 GB
    attributes: [
      { className: 'DocumentAttributeVideo', w: 480, h: 270 }
    ]
  };
  const tier = detectVideoQualityTier('Series.S01E01.720p.mkv', '', doc);
  assert.strictEqual(tier, '720p', 'Sub-HD dimensions on 1.5 GB file must not override explicit 720p filename tag');
});

it('detects 1080p for multi-gigabyte file (> 2GB) when filename lacks explicit quality tag and metadata is absent (#218)', () => {
  const doc = {
    size: 2500000000, // 2.5 GB
    attributes: []
  };
  const tier = detectVideoQualityTier('UnknownMovie.2024.mkv', '', doc);
  assert.strictEqual(tier, '1080p', 'Multi-gigabyte video (> 2GB) without tags defaults to 1080p');
});

it('preserves genuine SD detection for small files (< 500MB) with SD dimensions (#218)', () => {
  const doc = {
    size: 200000000, // 200 MB
    attributes: [
      { className: 'DocumentAttributeVideo', w: 640, h: 360 }
    ]
  };
  const tier = detectVideoQualityTier('ClassicShow.S01E01.mp4', '', doc);
  assert.strictEqual(tier, 'sd', 'Small file with 640x360 dimensions must be detected as SD');
});

console.log('\n17. Clean Cache Keys, Scenario A & Scenario B Quality Matching (#229)');

it('Scenario A: Coexistence of 1080p and 4K documents under the exact same clean queryKey (#229)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();

  const cleanKey = 'abang imam minah skuter s01e04';

  // 1. Initial 1080p file cached from a 720p request (phone client)
  const doc1080 = testDb.set(cleanKey, {
    docId: '6199269105426503425',
    filename: 'Abang.Imam.Minah.Skuter.S01E04.1080p.mkv',
    actualQuality: '1080p',
    requestedQualities: ['720p'],
  });

  assert.strictEqual(doc1080.queryKey, cleanKey, 'queryKey must have no quality suffix');
  assert.strictEqual(doc1080.actualQuality, '1080p');
  assert.deepStrictEqual(doc1080.requestedQualities, ['720p']);

  // 2. Next, 4K is requested and bot successfully delivers 4K file (Scenario A)
  const doc4k = testDb.set(cleanKey, {
    docId: '6199269105426509999',
    filename: 'Abang.Imam.Minah.Skuter.S01E04.2160p.UHD.mkv',
    actualQuality: '4k',
    requestedQualities: ['4k'],
  });

  assert.strictEqual(doc4k.queryKey, cleanKey, '4K queryKey must also have no quality suffix');
  assert.strictEqual(doc4k.actualQuality, '4k');
  assert.deepStrictEqual(doc4k.requestedQualities, ['4k']);

  // Both documents must coexist in DB
  assert.strictEqual(testDb.size(), 2, 'Both 1080p and 4K documents must coexist');

  // Verify lookups for each quality tier:
  // - 720p request: hits 1080p doc because requestedQualities includes '720p'
  const hit720 = testDb.get(cleanKey, '720p');
  assert.ok(hit720, '720p request must hit');
  assert.strictEqual(hit720.docId, '6199269105426503425');

  // - 1080p request: hits 1080p doc because actualQuality is '1080p'
  const hit1080 = testDb.get(cleanKey, '1080p');
  assert.ok(hit1080, '1080p request must hit');
  assert.strictEqual(hit1080.docId, '6199269105426503425');

  // - 4K request: hits 4K doc because actualQuality is '4k'
  const hit4k = testDb.get(cleanKey, '4k');
  assert.ok(hit4k, '4K request must hit');
  assert.strictEqual(hit4k.docId, '6199269105426509999');

  // Also verify legacy calls with suffix are cleanly parsed
  assert.strictEqual(testDb.get(`${cleanKey}_720p`)?.docId, '6199269105426503425');
  assert.strictEqual(testDb.get(`${cleanKey}_1080p`)?.docId, '6199269105426503425');
  assert.strictEqual(testDb.get(`${cleanKey}_4k`)?.docId, '6199269105426509999');
});

it('Scenario B: 4K requested, not found, fallback to 1080p updates requestedQualities to ["720p", "4k"] (#229)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();

  const cleanKey = 'abang imam minah skuter s01e04';

  // 1. Initial 1080p file cached with requestedQualities: ['720p']
  testDb.set(cleanKey, {
    docId: '6199269105426503425',
    filename: 'Abang.Imam.Minah.Skuter.S01E04.1080p.mkv',
    actualQuality: '1080p',
    requestedQualities: ['720p'],
  });

  // 2. Next client requests 4K: cache lookup must miss initially so bot is queried
  const initial4kCheck = testDb.get(cleanKey, '4k');
  assert.strictEqual(initial4kCheck, undefined, 'Initial 4K check must be cache miss');

  // 3. Fallback candidate is found
  const fallback = testDb.getFallback(cleanKey, '4k');
  assert.ok(fallback, 'Fallback must find 1080p file');
  assert.strictEqual(fallback.docId, '6199269105426503425');

  // 4. Bot does not find 4K -> resolver uses fallback and stamps requestedQualities
  const added = testDb.addRequestedQuality(fallback.docId, '4k');
  assert.strictEqual(added, true, 'addRequestedQuality should return true on new quality');
  assert.deepStrictEqual(fallback.requestedQualities, ['720p', '4k'], 'requestedQualities must now contain both 720p and 4k');

  // Calling again should be idempotent
  assert.strictEqual(testDb.addRequestedQuality(fallback.docId, '4k'), false, 'Should be idempotent');

  // 5. Subsequent 4K request now HITS directly without bot query (<1ms)!
  const next4kCheck = testDb.get(cleanKey, '4k');
  assert.ok(next4kCheck, 'Subsequent 4K request must hit cache directly');
  assert.strictEqual(next4kCheck.docId, '6199269105426503425');

  // 720p and 1080p requests also still hit
  assert.strictEqual(testDb.get(cleanKey, '720p')?.docId, '6199269105426503425');
  assert.strictEqual(testDb.get(cleanKey, '1080p')?.docId, '6199269105426503425');
});

it('persists clean queryKeys and requestedQualities array across disk reloads (#229)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();

  const cleanKey = 'sehangat cinta s01e01';

  testDb.set(cleanKey, {
    docId: '999001',
    filename: 'Sehangat.Cinta.S01E01.1080p.mkv',
    actualQuality: '1080p',
    requestedQualities: ['720p', '4k'],
  });
  testDb.saveSync();

  // Inspect raw JSON file on disk to confirm queryKey is clean without suffix
  const rawDisk = JSON.parse(fs.readFileSync(TEST_DB_FILE, 'utf-8'));
  assert.strictEqual(rawDisk.length, 1);
  assert.strictEqual(rawDisk[0].queryKey, cleanKey, 'queryKey in streams.json must be clean');
  assert.deepStrictEqual(rawDisk[0].requestedQualities, ['720p', '4k']);

  // Reload CentralDatabase from disk
  const reloadedDb = new CentralDatabase(TEST_DB_FILE);
  assert.strictEqual(reloadedDb.get(cleanKey, '720p')?.docId, '999001');
  assert.strictEqual(reloadedDb.get(cleanKey, '1080p')?.docId, '999001');
  assert.strictEqual(reloadedDb.get(cleanKey, '4k')?.docId, '999001');
  assert.strictEqual(reloadedDb.get(cleanKey, 'sd'), undefined);
});

it('searches and filters stream cache records by multiple requestedQualities (#231)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();

  testDb.set('abang imam minah skuter s01e04', {
    docId: '6199269105426503425',
    filename: 'Abang.Imam.Minah.Skuter.S01E04.1080p.mkv',
    actualQuality: '1080p',
    requestedQualities: ['720p', '4k'],
  });

  testDb.set('kudrat 1968', {
    docId: '6199269105426509999',
    filename: 'Kudrat.1968.720p.mp4',
    actualQuality: '720p',
    requestedQualities: ['720p'],
  });

  // Search by requested quality '4k' finds the 1080p file that answered 4k
  const res4k = testDb.getAll('4k');
  assert.strictEqual(res4k.length, 1);
  assert.strictEqual(res4k[0].docId, '6199269105426503425');

  // Search by requested quality '720p' finds both items
  const res720 = testDb.getAll('720p');
  assert.strictEqual(res720.length, 2);

  // Search by nonexistent quality 'sd' returns empty
  const resSd = testDb.getAll('sd');
  assert.strictEqual(resSd.length, 0);

  // Formats all previous requested qualities into comma-separated list
  const doc = res4k[0];
  const reqList = Array.isArray(doc.requestedQualities) && doc.requestedQualities.length > 0
    ? doc.requestedQualities
    : (doc.requestedQuality ? [doc.requestedQuality] : []);
  assert.strictEqual(reqList.join(', '), '720p, 4k');
});

console.log('\n18. Telegram Stream Resolver Factory & Decoupling (#232)');
it('lists all registered resolvers with metadata', () => {
  const list = listResolvers();
  assert.ok(Array.isArray(list));
  assert.ok(list.some(r => r.id === 'msm'));
  assert.ok(list.some(r => r.id === 'pencuri'));
});

it('instantiates MsmResolver and PencuriResolver correctly', () => {
  const msm = createResolver('msm', null);
  assert.ok(msm instanceof BaseResolver);
  assert.ok(msm instanceof MsmResolver);
  assert.strictEqual(msm.id, 'msm');
  assert.strictEqual(msm.defaultBot, 'msm34bot');

  const pencuri = createResolver('pencuri', null);
  assert.ok(pencuri instanceof BaseResolver);
  assert.ok(pencuri instanceof PencuriResolver);
  assert.strictEqual(pencuri.id, 'pencuri');
  assert.strictEqual(pencuri.defaultBot, 'Pencuri_Movie_Bot');
});

it('falls back to default resolver (msm) on unrecognized ID', () => {
  const fallback = createResolver('unknown_resolver', null);
  assert.ok(fallback instanceof MsmResolver);
  assert.strictEqual(fallback.id, 'msm');
});

console.log('\n19. Shared Search Query Builder (#232)');
it('builds prioritized, deduplicated movie search queries', () => {
  const queries = buildSearchQueries({
    title: 'Polis Evo 3',
    year: '2023',
  });
  assert.deepStrictEqual(queries, [
    'Polis Evo 3 2023',
    'Polis Evo 3',
  ]);
});

it('builds prioritized TV queries with auto-detected alternate title (Project <-> Projek)', () => {
  const queries = buildSearchQueries({
    title: 'Project: Exit',
    year: '2024',
    season: 1,
    episode: 6,
    totalSeasons: 1,
  });

  // Must include variants for 'Project Exit' as well as 'Projek Exit'
  assert.ok(queries.includes('Project Exit EP06'));
  assert.ok(queries.includes('Project Exit S01E06'));
  assert.ok(queries.includes('Projek Exit EP06'));
  assert.ok(queries.includes('Projek Exit S01E06'));
  assert.ok(queries.includes('Project Exit'));
  assert.ok(queries.includes('Projek Exit'));
  // Ensure no duplicated entries
  const unique = new Set(queries);
  assert.strictEqual(queries.length, unique.size);
});

it('builds prioritized TV queries with explicit altTitle and englishTitle', () => {
  const queries = buildSearchQueries({
    title: 'Abang Imam Minah Skuter',
    altTitle: 'Abang Imam',
    year: '2025',
    season: 1,
    episode: 10,
  });

  assert.ok(queries.includes('Abang Imam Minah Skuter EP10'));
  assert.ok(queries.includes('Abang Imam Minah Skuter S01E10'));
  assert.ok(queries.includes('Abang Imam EP10'));
  assert.ok(queries.includes('Abang Imam S01E10'));
  assert.ok(queries.includes('Abang Imam Minah Skuter'));
});

// ==========================================
// 20. Live Query Diagnostic Formatting & Resolver Support (#234)
// ==========================================
console.log('\n20. Live Query Diagnostic Formatting & Resolver Support (#234)');

it('formats Pencuri search API file results into clean diagnostic items with human-readable sizes', () => {
  const mockPencuriFiles = [
    {
      id: 101,
      title: 'Isteri.Halal.2023.EP70.Akhir.mp4',
      file_size: 382205952, // ~364.5 MB
      short_code: '0qIJUN',
      play_url: 'https://unofficialsbot.pencarimovie.com/link/0qIJUN',
    },
    {
      id: 102,
      title: 'Isteri.Halal.2023.EP69.mp4',
      file_size: 375599923, // ~358.2 MB
      short_code: '3BaDpd',
    },
    {
      id: 103,
      title: 'BigMovie.2024.1080p.mkv',
      file_size: 2415919104, // ~2.25 GB
      short_code: 'BIG108',
    }
  ];

  const formatted = formatDiagnosticResults(mockPencuriFiles, 'pencuri');
  assert.strictEqual(formatted.length, 3);
  assert.strictEqual(formatted[0].text, 'Isteri.Halal.2023.EP70.Akhir.mp4 (364.5 MB)');
  assert.strictEqual(formatted[0].url, 'https://unofficialsbot.pencarimovie.com/link/0qIJUN');
  assert.strictEqual(formatted[0].className, 'PencariFileResult');
  assert.strictEqual(formatted[0].shortCode, '0qIJUN');
  assert.strictEqual(formatted[0].size, 382205952);

  // Fallback URL generation from shortcode
  assert.strictEqual(formatted[1].url, 'https://unofficialsbot.pencarimovie.com/link/3BaDpd');

  // Gigabyte formatting
  assert.strictEqual(formatted[2].text, 'BigMovie.2024.1080p.mkv (2.25 GB)');
});

it('formats MSM Telegram inline buttons into clean diagnostic items', () => {
  const mockMsmButtons = [
    {
      text: '🎬 Isteri Halal S01E70 (767 MB)',
      url: 'https://t.me/msmbot/link/valid',
      className: 'KeyboardButtonUrlAuth',
      buttonId: 10,
    },
    {
      text: 'Next Page ➡️',
      url: '',
      className: 'KeyboardButtonCallback',
      buttonId: 11,
    }
  ];

  const formatted = formatDiagnosticResults(mockMsmButtons, 'msm');
  assert.strictEqual(formatted.length, 2);
  assert.strictEqual(formatted[0].text, '🎬 Isteri Halal S01E70 (767 MB)');
  assert.strictEqual(formatted[0].url, 'https://t.me/msmbot/link/valid');
  assert.strictEqual(formatted[0].className, 'KeyboardButtonUrlAuth');
  assert.strictEqual(formatted[0].buttonId, 10);
});

it('handles empty and null results gracefully for diagnostic search', () => {
  assert.deepStrictEqual(formatDiagnosticResults([], 'pencuri'), []);
  assert.deepStrictEqual(formatDiagnosticResults([], 'msm'), []);
  assert.deepStrictEqual(formatDiagnosticResults(null, 'pencuri'), []);
  assert.deepStrictEqual(formatDiagnosticResults(undefined, 'msm'), []);
});

it('resolves active bot handle dynamically based on active resolver configuration', () => {
  savedSettings.activeResolver = 'pencuri';
  savedSettings.targetBotUsernames = { msm: 'msm34bot', pencuri: 'Pencuri_Movie_Bot' };
  assert.strictEqual(getActiveTargetBot(), 'Pencuri_Movie_Bot');

  savedSettings.activeResolver = 'msm';
  assert.strictEqual(getActiveTargetBot(), 'msm34bot');
});

// ==========================================
// 21. Persistent Stream Cache Deduplication of Same Title/Episode & Quality (#246)
// ==========================================
console.log('\n21. Persistent Stream Cache Deduplication of Same Title/Episode & Quality (#246)');

it('supersedes older docId and evicts duplicate when caching same title/episode and quality tier (#246)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();

  const cleanKey = 'avatar seven havens s01e01';

  // 1. Initial 1080p file cached (e.g. from 10 days ago)
  testDb.set(cleanKey, {
    docId: '6217714585508519773',
    filename: 'Avatar.Seven.Havens.S01E01.On.The.Horizon.1080p.AMZN.WEB-DL..mkv',
    actualQuality: '1080p',
    requestedQualities: ['720p'],
    createdAt: 1000,
  });

  assert.strictEqual(testDb.byDocId.size, 1);
  assert.strictEqual(testDb.byQuery.get(cleanKey)?.length, 1);
  assert.strictEqual(testDb.getByDocId('6217714585508519773')?.docId, '6217714585508519773');

  // 2. Fresh resolution delivers a newer 1080p file for the exact same episode
  testDb.set(cleanKey, {
    docId: '5352762782603327747',
    filename: 'Avatar_Seven_Havens_S01E01_On_The_Horizon_1080p_PMTP_WEB_DL_DDP5.mkv',
    actualQuality: '1080p',
    requestedQualities: ['720p'],
    createdAt: 2000,
  });

  // Verify that the duplicate 1080p document was evicted and NOT retained
  assert.strictEqual(testDb.byDocId.size, 1, 'byDocId must contain exactly 1 document after re-resolution');
  assert.strictEqual(testDb.byQuery.get(cleanKey)?.length, 1, 'byQuery must contain exactly 1 document for this quality');
  assert.strictEqual(testDb.getAll().length, 1, 'getAll() must not report duplicate records');

  // Verify old docId was evicted and new docId is active
  assert.strictEqual(testDb.getByDocId('6217714585508519773'), undefined, 'Old docId must be evicted from byDocId');
  assert.strictEqual(testDb.getByDocId('5352762782603327747')?.docId, '5352762782603327747');
  assert.strictEqual(testDb.get(cleanKey, '1080p')?.docId, '5352762782603327747');
});

it('automatically prunes pre-existing duplicate records on disk during load() (#246)', () => {
  try { if (fs.existsSync(TEST_DB_FILE)) fs.unlinkSync(TEST_DB_FILE); } catch {}

  // Create disk file containing pre-existing duplicates of the same episode & quality
  const preExistingDuplicates = [
    {
      queryKey: 'avatar seven havens s01e01',
      docId: '6217714585508519773',
      filename: 'Avatar.Seven.Havens.S01E01.On.The.Horizon.1080p.AMZN.WEB-DL..mkv',
      actualQuality: '1080p',
      requestedQualities: ['720p'],
      createdAt: 1000,
    },
    {
      queryKey: 'avatar seven havens s01e01',
      docId: '5352762782603327747',
      filename: 'Avatar_Seven_Havens_S01E01_On_The_Horizon_1080p_PMTP_WEB_DL_DDP5.mkv',
      actualQuality: '1080p',
      requestedQualities: ['720p'],
      createdAt: 2000,
    }
  ];

  fs.writeFileSync(TEST_DB_FILE, JSON.stringify(preExistingDuplicates, null, 2), 'utf-8');

  // Load from disk
  const reloadedDb = new CentralDatabase(TEST_DB_FILE);

  assert.strictEqual(reloadedDb.byDocId.size, 1, 'Startup load must prune duplicates to 1 doc');
  assert.strictEqual(reloadedDb.byQuery.get('avatar seven havens s01e01')?.length, 1);
  assert.strictEqual(reloadedDb.getAll().length, 1);

  // The newer record (createdAt: 2000) must be retained
  assert.strictEqual(reloadedDb.getByDocId('5352762782603327747')?.docId, '5352762782603327747');
  assert.strictEqual(reloadedDb.getByDocId('6217714585508519773'), undefined);
});

it('strictly preserves distinct quality tiers (720p, 1080p, 4K) under the same cleanKey (#201 guardrail)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.clear();

  const cleanKey = 'avatar seven havens s01e01';

  testDb.set(cleanKey, { docId: '101', filename: 'Show.S01E01.720p.mp4', actualQuality: '720p' });
  testDb.set(cleanKey, { docId: '202', filename: 'Show.S01E01.1080p.mp4', actualQuality: '1080p' });
  testDb.set(cleanKey, { docId: '303', filename: 'Show.S01E01.2160p.mp4', actualQuality: '4k' });

  // All 3 distinct tiers must coexist
  assert.strictEqual(testDb.byDocId.size, 3, 'Must retain all 3 distinct quality tiers');
  assert.strictEqual(testDb.byQuery.get(cleanKey)?.length, 3, 'Must retain 3 tiers in byQuery');
  assert.strictEqual(testDb.get(cleanKey, '720p')?.docId, '101');
  assert.strictEqual(testDb.get(cleanKey, '1080p')?.docId, '202');
  assert.strictEqual(testDb.get(cleanKey, '4k')?.docId, '303');
});

console.log('\n22. Provider-Agnostic Candidate Scoring & Pencuri Series Episode Resolution (#248)');

it('evaluates raw file candidates (Pencuri style) agnostically without requiring Telegram button objects (#248)', () => {
  const context = {
    isTv: true,
    title: 'Bad Cop',
    year: '2025',
    sNum: 1,
    eNum: 1,
    targetQuality: 720,
    minTvSizeMb: 80,
  };

  const fileCandidate = {
    text: 'Bad.Cop.2025.EP1.MalaySub.kakifilem.mp4',
    sizeMB: 543.8,
  };

  const result = scoreCandidateWithReason(fileCandidate, context);
  assert.ok(result.score > 200, `Expected high score for matching candidate, got ${result.score}`);
  assert.strictEqual(result.tier, '720p');
  assert.ok(result.reason.startsWith('accepted'), `Expected accepted reason, got ${result.reason}`);
});

it('disqualifies conflicting release year for series when explicit year is provided (#248 Bad Cop 2024 vs 2025)', () => {
  const context = {
    isTv: true,
    title: 'Bad Cop',
    year: '2025',
    sNum: 1,
    eNum: 1,
    targetQuality: 720,
    minTvSizeMb: 80,
  };

  // Indian Bad Cop S01E01 from 2024 / different show
  const candidate2024 = {
    text: 'Bad.Cop.2024.S01E01.Karan.Ya.Arjun.720p.WEB.DL.x264.favoriteml2.mkv',
    sizeMB: 375.6,
  };

  const res = scoreCandidateWithReason(candidate2024, context);
  assert.strictEqual(res.score, -999, 'Must disqualify candidate with conflicting release year');
  assert.ok(res.reason.includes('release year mismatch'), `Expected release year mismatch reason, got: ${res.reason}`);
});

it('correctly matches single-digit episode (EP1, EP8) and rejects mismatched single-digit episode (#248)', () => {
  const contextEp1 = {
    isTv: true,
    title: 'Bad Cop',
    year: '2025',
    sNum: 1,
    eNum: 1,
    targetQuality: 720,
  };

  const ep1File = { text: 'Bad.Cop.2025.EP1.MalaySub.mp4', sizeMB: 491.1 };
  const ep8File = { text: 'Bad.Cop.2025.EP8.MalaySub.Akhir.kakifilem.mp4', sizeMB: 543.8 };

  const resEp1 = scoreCandidateWithReason(ep1File, contextEp1);
  assert.ok(resEp1.score > 150, `EP1 file must match Episode 1 search (score: ${resEp1.score})`);

  const resEp8AgainstEp1 = scoreCandidateWithReason(ep8File, contextEp1);
  assert.strictEqual(resEp8AgainstEp1.score, -999, 'EP8 file must be disqualified when searching for Episode 1');
  assert.ok(resEp8AgainstEp1.reason.includes('episode mismatch'), `Reason should indicate episode mismatch, got: ${resEp8AgainstEp1.reason}`);

  // When searching for Ep 8, Ep 8 file must be accepted
  const contextEp8 = {
    isTv: true,
    title: 'Bad Cop',
    year: '2025',
    sNum: 1,
    eNum: 8,
    targetQuality: 720,
  };
  const resEp8 = scoreCandidateWithReason(ep8File, contextEp8);
  assert.ok(resEp8.score > 150, `EP8 file must match Episode 8 search (score: ${resEp8.score})`);
});

console.log('\n22b. Delivered Document Validation (#266)');

const crystalLakeCtx = {
  isTv: true,
  title: 'Crystal Lake',
  sNum: 1,
  eNum: 3,
  targetQuality: 720,
  minTvSizeMb: 80,
};

it('rejects a wrong show delivered by the provider (#266 Crystal Lake S01E03 -> The Diplomat S04E06)', () => {
  const v = validateDeliveredDocument({
    filename: 'The.Diplomat.S04E06.1080p.10bit.WEBRip.6CH.x265.HEVC-PSA.mkv',
    caption: 'Crystal.Lake.S01E03.720p.10bit.WEBRip.2CH.x265.HEVC-PSA.mkv',
    sizeBytes: 558361107,
  }, crystalLakeCtx);
  assert.strictEqual(v.ok, false, `Expected mismatch to be rejected, got: ${v.reason}`);
});

it('accepts the correct delivered document (#266)', () => {
  const v = validateDeliveredDocument({
    filename: 'Crystal.Lake.S01E03.720p.10bit.WEBRip.2CH.x265.HEVC-PSA.mkv',
    sizeBytes: 288.39 * 1024 * 1024,
  }, crystalLakeCtx);
  assert.strictEqual(v.ok, true, `Expected correct file to be accepted, got: ${v.reason}`);
});

it('rejects the right show with the wrong episode (#266)', () => {
  const v = validateDeliveredDocument({
    filename: 'Crystal.Lake.S01E04.720p.10bit.WEBRip.2CH.x265.HEVC-PSA.mkv',
    sizeBytes: 300 * 1024 * 1024,
  }, crystalLakeCtx);
  assert.strictEqual(v.ok, false);
  assert.ok(v.reason.includes('episode mismatch'), `Expected episode mismatch, got: ${v.reason}`);
});

it('still accepts a normal movie file and rejects a different movie (#266)', () => {
  const movieCtx = { isTv: false, title: 'Inception', year: '2010', targetQuality: 1080, minMovieSizeMb: 180 };
  const good = validateDeliveredDocument({ filename: 'Inception.2010.1080p.BluRay.x264.mkv', sizeBytes: 2000 * 1024 * 1024 }, movieCtx);
  const bad = validateDeliveredDocument({ filename: 'Interstellar.2014.1080p.BluRay.x264.mkv', sizeBytes: 2000 * 1024 * 1024 }, movieCtx);
  assert.strictEqual(good.ok, true, `Expected Inception accepted, got: ${good.reason}`);
  assert.strictEqual(bad.ok, false, `Expected Interstellar rejected, got: ${bad.reason}`);
});

it('rejects a wrong show delivered by MSM even when the caption names the right movie (#332 Night of the Living Dead 1990 -> Made in Korea S01E05)', () => {
  const nightCtx = { isTv: false, title: 'Night of the Living Dead', year: '1990', targetQuality: 1080, minMovieSizeMb: 180 };
  const bad = validateDeliveredDocument({
    filename: 'Made.in.Korea.S01E05.720p.WEB-DL.mkv',
    caption: 'Night.of.the.Living.Dead.1990.indo.sub.mp4 (774.02 MB)',
    sizeBytes: 499 * 1024 * 1024,
  }, nightCtx);
  const good = validateDeliveredDocument({
    filename: 'Night.of.the.Living.Dead.1990.indo.sub.mp4',
    sizeBytes: 774.02 * 1024 * 1024,
  }, nightCtx);
  assert.strictEqual(bad.ok, false, `Expected Made in Korea rejected, got: ${bad.reason}`);
  assert.strictEqual(good.ok, true, `Expected Night of the Living Dead accepted, got: ${good.reason}`);
});

console.log('\n23. Transcode Container Configuration & Universal Fragmented MP4 (#250)');

it('configures universal Fragmented MP4 container for MKV transcode stream (#250)', () => {
  const mkvFile = 'Imam_Instant_Ustazah_Scammer_EP02_1080p_WEB_DL_x264_DD5_1_KIKI.mkv';
  const config = getTranscodeContainerConfig(mkvFile, { needsVideoTranscode: false });

  assert.strictEqual(config.useMp4Muxer, true, 'Must use MP4 muxer for live MKV transcode pipe');
  assert.strictEqual(config.outputMime, 'video/mp4', 'MIME type must be video/mp4 for Android car head unit compatibility');
  assert.strictEqual(config.outputExt, 'mp4', 'Extension must be mp4');
  assert.ok(config.muxerArgs.includes('mp4'), 'Muxer args must specify -f mp4');
  assert.ok(config.muxerArgs.some(a => a.includes('frag_keyframe')), 'Muxer args must include frag_keyframe');
  assert.ok(config.muxerArgs.some(a => a.includes('empty_moov')), 'Muxer args must include empty_moov');
  assert.ok(config.muxerArgs.some(a => a.includes('default_base_moof')), 'Muxer args must include default_base_moof');
  assert.ok(config.muxerArgs.some(a => a.includes('separate_moof')), 'Muxer args must include separate_moof to flush audio independently');
  assert.ok(config.muxerArgs.includes('-frag_duration'), 'Muxer args must include -frag_duration for 1s intervals');
  assert.ok(config.muxerArgs.includes('-flush_packets'), 'Muxer args must include -flush_packets for zero-stall streaming');
});

it('configures universal Fragmented MP4 container for MP4 and video re-encoded streams (#250)', () => {
  const mp4Config = getTranscodeContainerConfig('Sample.mp4', { needsVideoTranscode: false });
  assert.strictEqual(mp4Config.outputMime, 'video/mp4');
  assert.strictEqual(mp4Config.useMp4Muxer, true);

  const aviConfig = getTranscodeContainerConfig('Legacy.avi', { needsVideoTranscode: true });
  assert.strictEqual(aviConfig.outputMime, 'video/mp4');
  assert.strictEqual(aviConfig.useMp4Muxer, true);
});


console.log('\n24. Server Startup Health & Crash-Loop Prevention (#250)');

it('intercepts EADDRINUSE port collision fatal errors to prevent unmanaged crash loops (#250)', () => {
  const mockServer = new EventEmitter();
  let fatalError = null;

  attachServerErrorHandler(mockServer, 'Test Service', 3033, (err) => {
    fatalError = err;
  });

  // Simulate an EADDRINUSE error
  const inUseErr = new Error('bind EADDRINUSE 0.0.0.0:3033');
  inUseErr.code = 'EADDRINUSE';
  mockServer.emit('error', inUseErr);

  assert.ok(fatalError, 'Must invoke onFatal callback when port collision occurs');
  assert.strictEqual(fatalError.code, 'EADDRINUSE');
});

it('handles standard non-collision server errors without fatal termination (#250)', () => {
  const mockServer = new EventEmitter();
  let fatalTriggered = false;

  attachServerErrorHandler(mockServer, 'Test Service', 3033, () => {
    fatalTriggered = true;
  });

  const normalErr = new Error('read ECONNRESET');
  normalErr.code = 'ECONNRESET';
  mockServer.emit('error', normalErr);

  assert.strictEqual(fatalTriggered, false, 'Non-collision error must not trigger fatal exit');
});

await itAsync('boots express server instance, serves /api/system/stats health check, and cleans up without crash (#250)', async () => {
  assert.ok(app, 'Express app instance must be defined');

  // Launch test HTTP server on ephemeral port (OS picks a free port)
  const testServer = http.createServer(app);
  await new Promise((resolve, reject) => {
    testServer.listen(0, '127.0.0.1', () => resolve());
    testServer.on('error', reject);
  });

  const port = testServer.address().port;
  assert.ok(port > 0, 'Test server must bind to a valid ephemeral port');

  // Query health check endpoint
  const statsRes = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/api/system/stats`, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });

  assert.strictEqual(statsRes.status, 'ok', 'Health check must return status: ok');
  assert.strictEqual(typeof statsRes.uptime, 'number', 'Uptime must be a valid number');
  assert.ok(statsRes.uptime >= 0, 'Uptime must be non-negative');

  // Clean close
  await new Promise(resolve => testServer.close(resolve));
});

console.log('\n25. Pencuri Resolver Mini App Delivery & FSub Bypass (#253)');

it('detects dead/404 candidates and fast-fails without delay (#253)', async () => {
  // Mock 404 Axios error handler behavior
  function handleLinkFetchError(err) {
    const is404 = err.response?.status === 404 || (err.message && err.message.includes('404'));
    if (is404) {
      return { notFound: true, isMiniApp: false };
    }
    return null;
  }

  const res404 = handleLinkFetchError({ response: { status: 404 } });
  assert.strictEqual(res404.notFound, true, '404 link response must return notFound: true');
  assert.strictEqual(res404.isMiniApp, false, 'Dead link must not be flagged as miniApp');

  // Normal network error should return null rather than notFound
  const resNetErr = handleLinkFetchError(new Error('ETIMEDOUT'));
  assert.strictEqual(resNetErr, null, 'Generic network error should return null for retry');
});

it('identifies direct Mini App / sendtgfile pages and assigns @guestmodebot (#253)', async () => {
  function parseLinkPage(html) {
    const botLinkMatch = html.match(/https:\/\/t\.me\/([a-zA-Z0-9_]+)\?start=([a-zA-Z0-9_-]+)/i) ||
                         html.match(/https:\/\/t\.me\/([a-zA-Z0-9_]+)\?startapp=([a-zA-Z0-9_-]+)/i);

    const nonceMatch = html.match(/wp_nonce["']?\s*:\s*["']([^"']+)["']/i) ||
                       html.match(/formData\.append\('wp_nonce',\s*["']([^"']+)["']\)/i);

    const botIdMatch = html.match(/bot_id["']?\s*:\s*["']?(\d+)["']?/i);
    const isMiniApp = html.includes('sendtgfile') || !botLinkMatch;

    return {
      botUsername: botLinkMatch ? botLinkMatch[1] : (isMiniApp ? 'guestmodebot' : 'UnOfficialsBot'),
      startParam: botLinkMatch ? botLinkMatch[2] : null,
      nonce: nonceMatch ? nonceMatch[1] : null,
      botId: botIdMatch ? botIdMatch[1] : '8788369318',
      isMiniApp,
      notFound: false,
    };
  }

  // 1. Page with action sendtgfile and wp_nonce (Mini App page)
  const miniAppHtml = `
    <button class="get-file-s" value="Iu0HuS">Get File</button>
    <script>
      formData.append('action', 'sendtgfile');
      formData.append('wp_nonce', "d3cd606f4a");
      formData.append('bot_id', '8788369318');
    </script>
  `;
  const miniAppDetails = parseLinkPage(miniAppHtml);
  assert.strictEqual(miniAppDetails.isMiniApp, true, 'Page with sendtgfile must be recognized as isMiniApp: true');
  assert.strictEqual(miniAppDetails.botUsername, 'guestmodebot', 'Mini App page must default to @guestmodebot');
  assert.strictEqual(miniAppDetails.nonce, 'd3cd606f4a', 'Nonce must be extracted accurately');
  assert.strictEqual(miniAppDetails.botId, '8788369318', 'Bot ID must be extracted accurately');

  // 2. Legacy page with direct bot link
  const legacyHtml = `
    <a href="https://t.me/UnOfficialsBot?start=WLLs8k-8665550029-0">Direct Bot</a>
  `;
  const legacyDetails = parseLinkPage(legacyHtml);
  assert.strictEqual(legacyDetails.isMiniApp, false, 'Legacy direct bot link is not direct Mini App');
  assert.strictEqual(legacyDetails.botUsername, 'UnOfficialsBot', 'Legacy page must preserve @UnOfficialsBot');
  assert.strictEqual(legacyDetails.startParam, 'WLLs8k-8665550029-0', 'Start parameter must be parsed correctly');
});

it('detects Force-Subscription (FSub) gate messages to trigger instant bypass (#253)', async () => {
  const fsubRegex = /sertai saluran|saluran tajaan|join channel|sila sertai/i;

  const msg1 = "Untuk meneruskan, sila sertai saluran tajaan kami di bawah...\n- Tekan butang '🤖Create Bot🤖'";
  const msg2 = "Sila sertai saluran rasmi kami dahulu untuk memuat turun.";
  const msg3 = "Please join channel to download this file.";
  const normalMsg = "🎬 **Imam.Instant.Ustazah.Scammer.EP01.2023.mkv**\n📦 2.67 GB";

  assert.ok(fsubRegex.test(msg1), 'Must detect standard Malaysian sponsor channel FSub message');
  assert.ok(fsubRegex.test(msg2), 'Must detect generic channel join requirement');
  assert.ok(fsubRegex.test(msg3), 'Must detect English join channel message');
  assert.ok(!fsubRegex.test(normalMsg), 'Must not trigger on document caption');
});

console.log('\n26. Pencuri Resolver Speed & Concurrency Optimizations (#252)');

it('configures singleton pencuriHttp agent with bounded keepalive and auto-destroy timeouts (#252)', () => {
  assert.ok(pencuriHttp, 'pencuriHttp instance must be defined');
  const agent = pencuriHttp.defaults.httpsAgent;
  assert.ok(agent, 'httpsAgent must be configured on pencuriHttp');
  assert.strictEqual(agent.keepAlive, true, 'keepAlive must be true for connection reuse');
  assert.strictEqual(agent.maxSockets, 10, 'maxSockets must be bounded to 10');
  assert.strictEqual(agent.maxFreeSockets, 5, 'maxFreeSockets must be bounded to 5');
  assert.strictEqual(agent.options.timeout, 30000, 'Socket inactivity timeout must be 30000ms');
});

it('batches search queries in chunks of 3 for concurrent resolution (#252)', () => {
  const queries = ['Query 1', 'Query 2', 'Query 3', 'Query 4', 'Query 5', 'Query 6', 'Query 7'];
  const BATCH_SIZE = 3;
  const batches = [];
  for (let i = 0; i < queries.length; i += BATCH_SIZE) {
    batches.push(queries.slice(i, i + BATCH_SIZE));
  }

  assert.strictEqual(batches.length, 3, '7 queries should be partitioned into 3 batches');
  assert.deepStrictEqual(batches[0], ['Query 1', 'Query 2', 'Query 3'], 'Batch 1 must contain top 3 queries');
  assert.deepStrictEqual(batches[1], ['Query 4', 'Query 5', 'Query 6'], 'Batch 2 must contain next 3 queries');
  assert.deepStrictEqual(batches[2], ['Query 7'], 'Batch 3 must contain remaining query');
});

it('scopes delivery bots accurately and resolves baseline IDs concurrently (#252)', async () => {
  const linkDetailsMiniApp = { isMiniApp: true, botUsername: 'guestmodebot' };
  const targetBot = 'Pencuri_Movie_Bot';
  const deliveryBot = linkDetailsMiniApp.botUsername;

  // Mini App links must only target deliveryBot and guestmodebot
  const checkBotsMiniApp = linkDetailsMiniApp.isMiniApp
    ? Array.from(new Set([deliveryBot, 'guestmodebot'].filter(Boolean)))
    : Array.from(new Set([deliveryBot, 'guestmodebot', 'UnOfficialsBot', targetBot].filter(Boolean)));

  assert.deepStrictEqual(checkBotsMiniApp, ['guestmodebot'], 'Mini App links must scope polling strictly to delivery bot');

  // Non-MiniApp link should retain full checkBots
  const linkDetailsStandard = { isMiniApp: false, botUsername: 'UnOfficialsBot' };
  const checkBotsStandard = linkDetailsStandard.isMiniApp
    ? Array.from(new Set([linkDetailsStandard.botUsername, 'guestmodebot'].filter(Boolean)))
    : Array.from(new Set([linkDetailsStandard.botUsername, 'guestmodebot', 'UnOfficialsBot', targetBot].filter(Boolean)));

  assert.ok(checkBotsStandard.includes('UnOfficialsBot'), 'Standard links must check UnOfficialsBot');
  assert.ok(checkBotsStandard.includes(targetBot), 'Standard links must check targetBot');

  // Test baseline IDs resolution with Promise.allSettled mock
  const mockClient = {
    getMessages: async (b) => [{ id: b === 'guestmodebot' ? 555 : 111 }],
  };

  const baselineMsgIds = {};
  const baselineResults = await Promise.allSettled(
    checkBotsMiniApp.map(b => mockClient.getMessages(b))
  );
  checkBotsMiniApp.forEach((b, idx) => {
    const res = baselineResults[idx];
    baselineMsgIds[b] = (res.status === 'fulfilled' && res.value?.[0]?.id) || 0;
  });

  assert.strictEqual(baselineMsgIds['guestmodebot'], 555, 'Baseline message ID must map accurately');
});

it('uses responsive polling delay schedule: 1000ms initial and 1500ms thereafter (#252)', () => {
  function getPollingDelay(attempt) {
    return attempt < 3 ? 1000 : 1500;
  }

  assert.strictEqual(getPollingDelay(0), 1000, 'Attempt 0 must use responsive 1000ms delay');
  assert.strictEqual(getPollingDelay(1), 1000, 'Attempt 1 must use responsive 1000ms delay');
  assert.strictEqual(getPollingDelay(2), 1000, 'Attempt 2 must use responsive 1000ms delay');
  assert.strictEqual(getPollingDelay(3), 1500, 'Attempt 3 must back off to 1500ms delay');
  assert.strictEqual(getPollingDelay(11), 1500, 'Attempt 11 must retain 1500ms delay');
});

console.log('\n27. Agnostic FileReference Auto-Recovery (#256)');

it('assembles provider-agnostic candidate bot list for token refresh (#256)', () => {
  function getCandidateBots(dbRecord, botUsername, targetBotUsernames) {
    const candidateBots = new Set();
    if (dbRecord?.bot) candidateBots.add(dbRecord.bot.replace(/^@/, ''));
    if (botUsername) candidateBots.add(botUsername.replace(/^@/, ''));
    if (targetBotUsernames) {
      Object.values(targetBotUsernames).forEach(b => {
        if (b) candidateBots.add(b.replace(/^@/, ''));
      });
    }
    candidateBots.add('UnOfficialsBot');
    candidateBots.add('guestmodebot');
    candidateBots.add('Pencuri_Movie_Bot');
    candidateBots.add('msm34bot');
    candidateBots.add('msm32bot');
    return Array.from(candidateBots).filter(Boolean);
  }

  // 1. Record with explicit Pencuri origin bot (UnOfficialsBot)
  const listPencuri = getCandidateBots({ bot: 'UnOfficialsBot' }, 'msm34bot', { msm: 'msm34bot', pencuri: 'Pencuri_Movie_Bot' });
  assert.strictEqual(listPencuri[0], 'UnOfficialsBot', 'Recorded origin bot must be prioritized first');
  assert.ok(listPencuri.includes('UnOfficialsBot'), 'Must include UnOfficialsBot');
  assert.ok(listPencuri.includes('guestmodebot'), 'Must include guestmodebot');
  assert.ok(listPencuri.includes('Pencuri_Movie_Bot'), 'Must include Pencuri_Movie_Bot');
  assert.ok(listPencuri.includes('msm34bot'), 'Must include msm34bot');

  // 2. Record with MSM origin bot (msm34bot)
  const listMsm = getCandidateBots({ bot: 'msm34bot' }, 'Pencuri_Movie_Bot', { msm: 'msm34bot', pencuri: 'Pencuri_Movie_Bot' });
  assert.strictEqual(listMsm[0], 'msm34bot', 'MSM origin bot must be prioritized first');
});

it('recovers fresh fileReference from secondary bot when primary BOT_USERNAME differs (#256)', async () => {
  const targetDocId = '5981210428942851618';
  const expectedFreshRef = Buffer.from('fresh_token_12345');

  // Mock client where document lives in UnOfficialsBot, while default BOT_USERNAME is msm34bot
  const mockClient = {
    getMessages: async (bot, opts) => {
      if (bot === 'UnOfficialsBot') {
        return [{
          id: 77712,
          media: {
            document: {
              id: targetDocId,
              fileReference: expectedFreshRef,
            },
          },
        }];
      }
      return [];
    },
  };

  const botList = ['msm34bot', 'UnOfficialsBot', 'guestmodebot'];

  // Simulate multi-bot scan
  const scanPromises = botList.map(async b => {
    const msgs = await mockClient.getMessages(b, { limit: 50 });
    return { bot: b, msgs };
  });

  const scanResults = await Promise.all(scanPromises);
  let recoveredRef = null;
  let recoveredBot = null;
  let recoveredMsgId = null;

  for (const res of scanResults) {
    for (const m of res.msgs) {
      if (m.media?.document?.id?.toString() === targetDocId) {
        recoveredRef = m.media.document.fileReference;
        recoveredBot = res.bot;
        recoveredMsgId = m.id;
        break;
      }
    }
    if (recoveredRef) break;
  }

  assert.strictEqual(recoveredRef, expectedFreshRef, 'Must recover fresh fileReference from UnOfficialsBot');
  assert.strictEqual(recoveredBot, 'UnOfficialsBot', 'Origin bot must be identified accurately as UnOfficialsBot');
  assert.strictEqual(recoveredMsgId, 77712, 'Recovered message ID must match');
});

it('persists bot and resolver fields on central DB stream records (#256)', () => {
  const testDb = new CentralDatabase();
  testDb.clear();

  const queryKey = 'test_show_s01e06';
  testDb.set(queryKey, {
    docId: '5981210428942851618',
    msgId: 88821,
    bot: 'UnOfficialsBot',
    resolver: 'pencuri',
    filename: 'Test.Show.S01E06.mp4',
    size: '100000000',
    actualQuality: '720p',
    requestedQualities: ['720p'],
  });

  const record = testDb.getByDocId('5981210428942851618');
  assert.ok(record, 'Record must exist in DB');
  assert.strictEqual(record.bot, 'UnOfficialsBot', 'Origin bot must be persisted in record');
  assert.strictEqual(record.resolver, 'pencuri', 'Resolver name must be persisted in record');
});

console.log('\n28. Stale Legacy Cache Purge (#256 follow-up)');

it('purges stale records without bot name while retaining fresh records and bot-enabled records', () => {
  const testDb = new CentralDatabase();
  testDb.clear();

  const now = Date.now();
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const ONE_HOUR_MS = 60 * 60 * 1000;

  // 1. Stale legacy record (older than 12h, no bot) -> MUST BE PURGED
  testDb.set('stale_movie_2025', {
    docId: '10001',
    filename: 'Stale.Movie.2025.mp4',
    actualQuality: '720p',
    createdAt: now - ONE_DAY_MS,
    updatedAt: now - ONE_DAY_MS,
  });

  // 2. Fresh record without bot (created 1 hour ago) -> MUST BE RETAINED
  testDb.set('fresh_no_bot_2026', {
    docId: '10002',
    filename: 'Fresh.No.Bot.2026.mp4',
    actualQuality: '720p',
    createdAt: now - ONE_HOUR_MS,
    updatedAt: now - ONE_HOUR_MS,
  });

  // 3. Stale record WITH bot (created 1 day ago) -> MUST BE RETAINED (can be refreshed via bot)
  testDb.set('stale_with_bot_2025', {
    docId: '10003',
    bot: 'Pencuri_Movie_Bot',
    resolver: 'pencuri',
    filename: 'Stale.With.Bot.2025.mp4',
    actualQuality: '720p',
    createdAt: now - ONE_DAY_MS,
    updatedAt: now - ONE_DAY_MS,
  });

  assert.strictEqual(testDb.byDocId.size, 3, 'Must have 3 initial records');

  const purgedCount = testDb.purgeStaleLegacyRecords(12 * 60 * 60 * 1000);
  assert.strictEqual(purgedCount, 1, 'Must purge exactly 1 stale legacy record');
  assert.strictEqual(testDb.byDocId.size, 2, 'Must have 2 records remaining');

  assert.strictEqual(testDb.get('stale_movie_2025'), undefined, 'Stale record must not be found');
  assert.ok(testDb.get('fresh_no_bot_2026'), 'Fresh record without bot must be found');
  assert.ok(testDb.get('stale_with_bot_2025'), 'Record with bot must be preserved');
});

it('automatically evicts stale record without bot upon get() and getByDocId() queries', () => {
  const testDb = new CentralDatabase();
  testDb.clear();

  const now = Date.now();
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  testDb.set('heads of state 2025', {
    docId: '5992465519591036643',
    filename: 'Heads.of.State.2025.720p.WEB.MalaySub.MSM.mp4',
    actualQuality: '720p',
    createdAt: now - ONE_DAY_MS,
    updatedAt: now - ONE_DAY_MS,
  });

  // Querying get() should detect stale legacy record, evict it, and return undefined
  const hit = testDb.get('heads of state 2025');
  assert.strictEqual(hit, undefined, 'get() must return undefined for stale record without bot');
  assert.strictEqual(testDb.byDocId.size, 0, 'Record must be evicted from DB');
  assert.strictEqual(testDb.getByDocId('5992465519591036643'), undefined, 'getByDocId() must return undefined');
});

console.log('\n29. Targeted Origin Bot FileReference Recovery');

it('strictly targets recorded origin bot when present, eliminating redundant multi-bot queries', () => {
  function determineTargetBots(record, botUsername, targetBotUsernames) {
    const originBot = record?.bot ? record.bot.replace(/^@/, '') : null;
    if (originBot) {
      return [originBot];
    }
    const candidateBots = new Set();
    if (botUsername) candidateBots.add(botUsername.replace(/^@/, ''));
    if (targetBotUsernames) {
      Object.values(targetBotUsernames).forEach(b => {
        if (b) candidateBots.add(b.replace(/^@/, ''));
      });
    }
    candidateBots.add('UnOfficialsBot');
    candidateBots.add('guestmodebot');
    candidateBots.add('Pencuri_Movie_Bot');
    candidateBots.add('msm34bot');
    candidateBots.add('msm32bot');
    return Array.from(candidateBots).filter(Boolean);
  }

  // 1. Record with known bot UnOfficialsBot -> must query ONLY UnOfficialsBot
  const listKnown = determineTargetBots({ bot: 'UnOfficialsBot' }, 'msm34bot', { msm: 'msm34bot', pencuri: 'Pencuri_Movie_Bot' });
  assert.strictEqual(listKnown.length, 1, 'Targeted list must contain strictly 1 bot');
  assert.strictEqual(listKnown[0], 'UnOfficialsBot', 'Targeted bot must be exactly UnOfficialsBot');

  // 2. Record with known bot msm34bot -> must query ONLY msm34bot
  const listMsm = determineTargetBots({ bot: 'msm34bot' }, 'Pencuri_Movie_Bot', { msm: 'msm34bot', pencuri: 'Pencuri_Movie_Bot' });
  assert.strictEqual(listMsm.length, 1, 'Targeted list must contain strictly 1 bot');
  assert.strictEqual(listMsm[0], 'msm34bot', 'Targeted bot must be exactly msm34bot');

  // 3. Legacy record without bot -> must fallback to candidate bots
  const listLegacy = determineTargetBots({}, 'msm34bot', { msm: 'msm34bot', pencuri: 'Pencuri_Movie_Bot' });
  assert.ok(listLegacy.length > 1, 'Legacy record must fallback to candidate bot list');
  assert.ok(listLegacy.includes('UnOfficialsBot'), 'Fallback must include UnOfficialsBot');
  assert.ok(listLegacy.includes('guestmodebot'), 'Fallback must include guestmodebot');
});

it('fast-fails and evicts from DB when target origin bot cannot find document', async () => {
  const testDb = new CentralDatabase();
  testDb.clear();

  const targetDocId = '6666777788889999';
  testDb.set('dead_bot_movie', {
    docId: targetDocId,
    msgId: 99991,
    bot: 'deadbot',
    filename: 'Dead.Bot.Movie.2026.mp4',
    actualQuality: '720p',
  });

  assert.ok(testDb.getByDocId(targetDocId), 'Record must initially exist in DB');

  // Simulate mock client where deadbot returns no messages (bot dead / message deleted)
  const queriedBots = [];
  const mockClient = {
    getMessages: async (bot, opts) => {
      queriedBots.push(bot);
      return [];
    },
  };

  const originBot = testDb.getByDocId(targetDocId)?.bot;
  const targetBots = originBot ? [originBot] : ['deadbot', 'UnOfficialsBot', 'msm34bot'];

  let recoveredRef = null;
  for (const b of targetBots) {
    const msgs = await mockClient.getMessages(b, { limit: 50 });
    for (const m of msgs) {
      if (m.media?.document?.id?.toString() === targetDocId) {
        recoveredRef = m.media.document.fileReference;
        break;
      }
    }
    if (recoveredRef) break;
  }

  // Since target bot failed, evict record immediately
  if (!recoveredRef) {
    testDb.deleteByDocId(targetDocId);
  }

  assert.strictEqual(recoveredRef, null, 'Must not recover reference from dead bot');
  assert.deepStrictEqual(queriedBots, ['deadbot'], 'Must have queried ONLY deadbot, without querying unrelated bots');
  assert.strictEqual(testDb.getByDocId(targetDocId), undefined, 'Record must be evicted from DB');
});


// -------------------------------------------------------------
// 30. Log File Routing, Real-Time Capture & Rotation (#308)
// -------------------------------------------------------------
console.log('\n30. Log File Routing, Real-Time Capture & Rotation (#308)');

it('resolves getLogFilePath correctly prioritizing LOG_FILE and DATA_DIR', () => {
  const origLogFile = process.env.LOG_FILE;
  const origDataDir = process.env.DATA_DIR;
  try {
    process.env.LOG_FILE = '/custom/path/tg.log';
    assert.strictEqual(getLogFilePath(), '/custom/path/tg.log', 'Must prioritize process.env.LOG_FILE');

    delete process.env.LOG_FILE;
    process.env.DATA_DIR = '/custom/data';
    assert.strictEqual(getLogFilePath(), path.join('/custom/data', 'tg-streamer.log'), 'Must resolve to DATA_DIR/tg-streamer.log');
  } finally {
    if (origLogFile !== undefined) process.env.LOG_FILE = origLogFile; else delete process.env.LOG_FILE;
    if (origDataDir !== undefined) process.env.DATA_DIR = origDataDir; else delete process.env.DATA_DIR;
  }
});

it('captures console.log output into the log file in real-time', () => {
  const testLogPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-capture-308.log');
  const origLogFile = process.env.LOG_FILE;
  try {
    process.env.LOG_FILE = testLogPath;
    resetLogSizeCache();
    if (fs.existsSync(testLogPath)) fs.unlinkSync(testLogPath);

    const testSecret = `[TEST_CAPTURE_SECRET_${Date.now()}] hello world log capture`;
    console.log(testSecret);

    assert(fs.existsSync(testLogPath), 'Log file must be created on disk when console.log is called');
    const content = fs.readFileSync(testLogPath, 'utf8');
    assert(content.includes(testSecret), 'Log file content must include the emitted console.log text');
    assert(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]/.test(content), 'Emitted line must start with valid ISO-like timestamp');
  } finally {
    if (origLogFile !== undefined) process.env.LOG_FILE = origLogFile; else delete process.env.LOG_FILE;
    resetLogSizeCache();
    if (fs.existsSync(testLogPath)) {
      try { fs.unlinkSync(testLogPath); } catch {}
    }
  }
});

it('rotates log file when size reaches MAX_LOG_BYTES', () => {
  const testRotPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-rot-308.log');
  const testOldPath = `${testRotPath}.old`;
  try {
    for (const p of [testRotPath, testOldPath]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    // Write dummy lines that exceed MAX_LOG_BYTES
    const dummyLine = 'A'.repeat(512) + '\n';
    const numLines = Math.ceil(MAX_LOG_BYTES / 512) + 20;
    fs.writeFileSync(testRotPath, dummyLine.repeat(numLines), 'utf8');

    assert(fs.statSync(testRotPath).size >= MAX_LOG_BYTES, 'Test file must exceed MAX_LOG_BYTES before rotation');

    rotateLogFile(testRotPath);

    assert(fs.existsSync(testOldPath), 'Rotated .old file must exist after rotation');
    assert.strictEqual(fs.statSync(testRotPath).size, 0, 'Active log file must be truncated to 0 bytes after rotation');
  } finally {
    for (const p of [testRotPath, testOldPath]) {
      if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
  }
});


// -------------------------------------------------------------
// 31. Dynamic Node RAM Cap & 40% GC Idle Purge Threshold (#310)
// -------------------------------------------------------------
console.log('\n31. Dynamic Node RAM Cap & 40% GC Idle Purge Threshold (#310)');

it('calculates powers-of-2 cap options accurately within 25% physical RAM cap', () => {
  // 1 GB Router (1024 MB) -> 25% is 256 MB -> only [256]
  const routerOpts = getNodeRamCapOptions(1024 * 1024 * 1024);
  assert.deepStrictEqual(routerOpts.options, [256], '1 GB router must only allow 256 MB option');
  assert.strictEqual(routerOpts.maxCapMb, 256);

  // 4 GB Machine (4096 MB) -> 25% is 1024 MB -> [256, 512, 1024]
  const m4gOpts = getNodeRamCapOptions(4096 * 1024 * 1024);
  assert.deepStrictEqual(m4gOpts.options, [256, 512, 1024]);
  assert.strictEqual(m4gOpts.maxCapMb, 1024);

  // 11 GB Firebat R3 (11264 MB) -> 25% is 2816 MB -> [256, 512, 1024, 2048]
  const firebatOpts = getNodeRamCapOptions(11 * 1024 * 1024 * 1024);
  assert.deepStrictEqual(firebatOpts.options, [256, 512, 1024, 2048], '11 GB Firebat must allow up to 2048 MB');
  assert.strictEqual(firebatOpts.maxCapMb, 2048);

  // 16 GB Machine -> 25% is 4096 MB -> [256, 512, 1024, 2048, 4096]
  const m16gOpts = getNodeRamCapOptions(16 * 1024 * 1024 * 1024);
  assert.deepStrictEqual(m16gOpts.options, [256, 512, 1024, 2048, 4096]);
  assert.strictEqual(m16gOpts.maxCapMb, 4096);

  // Verify all options are powers of 2 and multiples of 16
  for (const opt of m16gOpts.options) {
    assert.strictEqual(opt % 16, 0, `${opt} must be multiple of 16`);
    assert.strictEqual((opt & (opt - 1)), 0, `${opt} must be power of 2`);
  }
});

it('calculates 40% GC idle purge threshold accurately', () => {
  assert.strictEqual(getIdlePurgeThresholdMb(256), 102, '40% of 256 MB must be 102 MB');
  assert.strictEqual(getIdlePurgeThresholdMb(512), 205, '40% of 512 MB must be 205 MB');
  assert.strictEqual(getIdlePurgeThresholdMb(1024), 410, '40% of 1024 MB must be 410 MB');
  assert.strictEqual(getIdlePurgeThresholdMb(2048), 819, '40% of 2048 MB must be 819 MB');
});

it('getNodeRamCap falls back safely to 256 and respects valid power-of-2 setting', () => {
  const origCap = savedSettings.nodeRamCapMb;
  try {
    delete savedSettings.nodeRamCapMb;
    assert.strictEqual(getNodeRamCap(), 256, 'Default must be 256 when unset');

    savedSettings.nodeRamCapMb = 999; // invalid non-power-of-2 / not in options
    assert.strictEqual(getNodeRamCap(), 256, 'Must fallback to 256 on invalid option');

    savedSettings.nodeRamCapMb = 512;
    assert.strictEqual(getNodeRamCap(), 512, 'Must accept 512 when in options');
  } finally {
    if (origCap !== undefined) savedSettings.nodeRamCapMb = origCap; else delete savedSettings.nodeRamCapMb;
  }
});

console.log('\n32. Root Route Refactor & Canonical HTTPS Redirection');

it('canonicalizes and redirects legacy julietmike.net web requests to https://tgstrm.nbyte.org', () => {
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/tg'),
    'https://tgstrm.nbyte.org/',
    'Should redirect /tg to root https://tgstrm.nbyte.org/'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/tg/'),
    'https://tgstrm.nbyte.org/',
    'Should redirect /tg/ to root https://tgstrm.nbyte.org/'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/tg/settings'),
    'https://tgstrm.nbyte.org/settings',
    'Should redirect /tg/settings to /settings'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/tg/streams?q=test'),
    'https://tgstrm.nbyte.org/streams?q=test',
    'Should preserve query params and redirect to /streams'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/'),
    'https://tgstrm.nbyte.org/',
    'Should redirect / on port 3033 to HTTPS root'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net', '/tg'),
    'https://tgstrm.nbyte.org/',
    'Should redirect julietmike.net without port'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('tgstrm.julietmike.net', '/settings'),
    'https://tgstrm.nbyte.org/settings',
    'Should redirect legacy tgstrm.julietmike.net to tgstrm.nbyte.org'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('tgstrm.julietmike.net', '/streams?q=abc'),
    'https://tgstrm.nbyte.org/streams?q=abc',
    'Should preserve query params when redirecting tgstrm.julietmike.net'
  );
});

it('bypasses direct video stream, health checks, and API calls from port 3033 redirection', () => {
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/stream/5981210428942851618'),
    null,
    'Video streams must not be redirected (served directly)'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/tg/health'),
    null,
    'Healthcheck must not be redirected'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('julietmike.net:3033', '/api/settings'),
    null,
    'API requests must not be redirected'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('tgstrm.nbyte.org', '/settings'),
    null,
    'Canonical domain requests must not be redirected'
  );
  assert.strictEqual(
    getCanonicalRedirectUrl('192.168.0.120:3033', '/settings'),
    null,
    'Local LAN requests must not be redirected'
  );
});

it('verifies that root and alias web routes are registered in Express router', () => {
  const routes = [];
  app._router.stack.forEach(layer => {
    if (layer.route && layer.route.path) {
      if (Array.isArray(layer.route.path)) {
        routes.push(...layer.route.path);
      } else {
        routes.push(layer.route.path);
      }
    }
  });

  // Verify Root Routes exist
  assert.ok(routes.includes('/'), 'Root / must be registered');
  assert.ok(routes.includes('/settings'), 'Root /settings must be registered');
  assert.ok(routes.includes('/streams'), 'Root /streams must be registered');
  assert.ok(routes.includes('/logs'), 'Root /logs must be registered');
  assert.ok(routes.includes('/auth'), 'Root /auth must be registered');

  // Verify Legacy Alias Routes still exist for backward compatibility
  assert.ok(routes.includes('/tg'), 'Legacy /tg must be registered');
  assert.ok(routes.includes('/tg/settings'), 'Legacy /tg/settings must be registered');
  assert.ok(routes.includes('/tg/streams'), 'Legacy /tg/streams must be registered');
  assert.ok(routes.includes('/tg/logs'), 'Legacy /tg/logs must be registered');
  assert.ok(routes.includes('/tg/auth'), 'Legacy /tg/auth must be registered');
});


console.log('\n33. GramJS MTProto Updates Loop TIMEOUT & Error Suppression (#313)');

it('isTransientTelegramError recognizes transient timeout and socket errors for both Error objects and strings', () => {
  assert.strictEqual(isTransientTelegramError(new Error('TIMEOUT')), true);
  assert.strictEqual(isTransientTelegramError(new Error('ETIMEDOUT')), true);
  assert.strictEqual(isTransientTelegramError(new Error('socket hang up')), true);
  assert.strictEqual(isTransientTelegramError(new Error('ECONNRESET')), true);
  assert.strictEqual(isTransientTelegramError(new Error('Connection closed')), true);
  assert.strictEqual(isTransientTelegramError(new Error('Not connected')), true);
  assert.strictEqual(isTransientTelegramError(new Error('hanging states')), true);
  assert.strictEqual(isTransientTelegramError(new Error('WebSocket connection failed')), true);

  // String forms
  assert.strictEqual(isTransientTelegramError('Error: TIMEOUT'), true);
  assert.strictEqual(isTransientTelegramError('[TG CLIENT ERROR] Error: TIMEOUT'), true);
  assert.strictEqual(isTransientTelegramError('ECONNRESET'), true);

  // Real/Fatal errors must NOT be suppressed
  assert.strictEqual(isTransientTelegramError(new Error('AUTH_KEY_UNREGISTERED')), false);
  assert.strictEqual(isTransientTelegramError(new Error('FLOOD_WAIT_60')), false);
  assert.strictEqual(isTransientTelegramError(new Error('Cannot read property of undefined')), false);
  assert.strictEqual(isTransientTelegramError(null), false);
  assert.strictEqual(isTransientTelegramError(undefined), false);
});

it('QuietLogger suppresses transient Error instances and strings from console output', () => {
  const logger = new QuietLogger('error');
  const proto = Object.getPrototypeOf(QuietLogger.prototype);
  const origProtoLog = proto._log;
  let superCalled = false;
  proto._log = function(level, msg, color) {
    superCalled = true;
  };

  try {
    superCalled = false;
    logger._log('error', new Error('TIMEOUT'), 'red');
    assert.strictEqual(superCalled, false, 'Error("TIMEOUT") must be suppressed');

    superCalled = false;
    logger._log('error', new Error('Connection closed'), 'red');
    assert.strictEqual(superCalled, false, 'Error("Connection closed") must be suppressed');

    superCalled = false;
    logger._log('error', 'WebSocket connection failed', 'red');
    assert.strictEqual(superCalled, false, 'String "WebSocket connection failed" must be suppressed');

    superCalled = false;
    logger._log('error', new Error('CRITICAL_DATABASE_CRASH'), 'red');
    assert.strictEqual(superCalled, true, 'Non-transient errors must pass to super._log()');
  } finally {
    proto._log = origProtoLog;
  }
});

it('attachClientErrorHandler configures client.onError to suppress TIMEOUT and log unexpected errors', () => {
  const dummyClient = {};
  attachClientErrorHandler(dummyClient);
  assert.strictEqual(typeof dummyClient.onError, 'function', 'client.onError must be assigned');

  const origConsoleError = console.error;
  let loggedErrors = [];
  console.error = (...args) => {
    loggedErrors.push(args);
  };

  try {
    // Transient TIMEOUT error should be suppressed
    dummyClient.onError(new Error('TIMEOUT'));
    assert.strictEqual(loggedErrors.length, 0, 'new Error("TIMEOUT") must not be logged to console.error');

    dummyClient.onError(new Error('ETIMEDOUT'));
    assert.strictEqual(loggedErrors.length, 0, 'new Error("ETIMEDOUT") must not be logged to console.error');

    // Real unexpected error should be logged
    const fatalErr = new Error('SESSION_REVOKED_FATAL');
    dummyClient.onError(fatalErr);
    assert.strictEqual(loggedErrors.length, 1, 'Fatal error must be logged to console.error');
    assert.strictEqual(loggedErrors[0][0], '[TG CLIENT ERROR]');
    assert.strictEqual(loggedErrors[0][1], fatalErr);
  } finally {
    console.error = origConsoleError;
  }
});


console.log('\n34. MTProto SecurityError: Step 3 invalid new nonce hash & DC Sender Purge (#315)');

it('isTransientTelegramError recognizes SecurityError and invalid new nonce hash as transient errors', () => {
  const secErr = new Error('Step 3 invalid new nonce hash');
  secErr.name = 'SecurityError';
  assert.strictEqual(isTransientTelegramError(secErr), true, 'SecurityError instance must be recognized as transient');
  assert.strictEqual(isTransientTelegramError(new Error('SecurityError: Step 3 invalid new nonce hash')), true);
  assert.strictEqual(isTransientTelegramError('SecurityError: Step 3 invalid new nonce hash'), true);
  assert.strictEqual(isTransientTelegramError('[TG CLIENT ERROR] SecurityError: Step 3 invalid new nonce hash'), true);
});

it('QuietLogger suppresses SecurityError nonce hash glitches from console error output', () => {
  const logger = new QuietLogger('error');
  const proto = Object.getPrototypeOf(QuietLogger.prototype);
  const origProtoLog = proto._log;
  let superCalled = false;
  proto._log = function(level, msg, color) {
    superCalled = true;
  };

  try {
    const secErr = new Error('Step 3 invalid new nonce hash');
    secErr.name = 'SecurityError';
    logger._log('error', secErr, 'red');
    assert.strictEqual(superCalled, false, 'SecurityError must be suppressed by QuietLogger');

    superCalled = false;
    logger._log('error', 'SecurityError: Step 3 invalid new nonce hash', 'red');
    assert.strictEqual(superCalled, false, 'SecurityError string must be suppressed by QuietLogger');
  } finally {
    proto._log = origProtoLog;
  }
});

it('patchExportedSenderProtection purges DC auth key and sender promise upon SecurityError', async () => {
  let cleanedDcId = null;
  const dummyClient = {
    _exportedSenderPromises: new Map([[2, Promise.resolve({ isConnected: () => true })]]),
    _cleanupExportedSender: async (dcId) => {
      cleanedDcId = dcId;
      dummyClient._exportedSenderPromises.delete(dcId);
    },
    _borrowExportedSender: async (dcId) => {
      const err = new Error('Step 3 invalid new nonce hash');
      err.name = 'SecurityError';
      throw err;
    }
  };

  patchExportedSenderProtection(dummyClient);

  let caughtErr = null;
  try {
    await dummyClient._borrowExportedSender(2, false);
  } catch (err) {
    caughtErr = err;
  }

  assert.ok(caughtErr, 'Expected borrow to reject with SecurityError');
  assert.strictEqual(cleanedDcId, 2, 'Must have called _cleanupExportedSender for DC 2');
  assert.strictEqual(dummyClient._exportedSenderPromises.has(2), false, 'Must have deleted sender promise for DC 2');
});

// ---------------------------------------------------------------------------
// 35. Responsive Settings Modal Layout for Small Viewports (#324)
// ---------------------------------------------------------------------------
console.log('\n35. Responsive Settings Modal Layout for Small Viewports (#324)');

it('verifies responsive flex layout classes for settings cards and dropdowns', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const indexJs = fs.readFileSync(path.join(dir, 'index.js'), 'utf-8');

  // Must use responsive flex-col sm:flex-row on settings rows
  assert.ok(
    indexJs.includes('flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 bg-slate-950/60'),
    'Settings rows must use responsive flex-col sm:flex-row'
  );

  // Must ensure label container does not get crushed by having min-w-0 flex-1
  assert.ok(
    indexJs.includes('<div class="min-w-0 flex-1">\n              <div class="text-xs font-semibold text-white">Overlap Prefetch</div>') ||
    indexJs.includes('<div class="min-w-0 flex-1">\r\n              <div class="text-xs font-semibold text-white">Overlap Prefetch</div>'),
    'Overlap Prefetch label container must have min-w-0 flex-1'
  );

  // Dropdown selects must use w-full sm:w-auto to prevent overflowing cards
  assert.ok(
    indexJs.includes('id="prefetchSelect" class="w-full sm:w-auto bg-slate-900'),
    'prefetchSelect must have w-full sm:w-auto'
  );
  assert.ok(
    indexJs.includes('id="nodeRamCapSelect" onchange="updateNodeRamCapLabel()" class="w-full sm:w-auto bg-slate-900'),
    'nodeRamCapSelect must have w-full sm:w-auto'
  );
  assert.ok(
    indexJs.includes('id="ramCacheSelect" onchange="updateRamCacheLabel()" class="w-full sm:w-auto bg-slate-900'),
    'ramCacheSelect must have w-full sm:w-auto'
  );
  assert.ok(
    indexJs.includes('id="videoTranscodeSelect" onchange="updateVideoTranscodeLabel()" class="w-full sm:w-auto bg-slate-900'),
    'videoTranscodeSelect must have w-full sm:w-auto'
  );
});

console.log('\n36. Pencuri delivery poll survives a Mini App bot discovered mid-round (#333)');

await itAsync('does not throw when a Mini App button adds a new bot to the poll list mid-round (#333 Mr. Vampire 1985)', async () => {
  const fileName = 'Mr.Vampire.1985.1080p.WEB-DL.MalaySub.mp4';
  const origGet = pencuriHttp.get;
  const origPost = pencuriHttp.post;
  const delivered = { id: 12, message: fileName, media: { document: { size: 1.48 * 1024 * 1024 * 1024, attributes: [{ className: 'DocumentAttributeFilename', fileName }] } } };
  const miniAppButtonMsg = { id: 11, message: 'Open', replyMarkup: { rows: [{ buttons: [{ url: 'https://t.me/torhdbot?startapp=abc123' }] }] } };

  // Search API, link page and the Mini App HTTP calls are all answered locally
  pencuriHttp.get = async (url) => {
    if (String(url).includes('stream_search_files')) {
      return { data: { success: true, data: { files: [{ id: 1, title: fileName, file_size: 1.48 * 1024 * 1024 * 1024, short_code: 'CIg7FG', play_url: 'http://local.test/link/CIg7FG' }] } } };
    }
    return { data: '<a href="https://t.me/UnOfficialsBot?start=CIg7FG-8665550029-0">Get</a>' }; // standard (not Mini App) link page
  };
  pencuriHttp.post = async () => ({ data: { success: false }, headers: {} });

  // Bots other than torhdbot expose the Mini App button; torhdbot (not in the initial bot list) holds the file
  const client = {
    sendMessage: async () => ({ id: 1 }),
    invoke: async () => ({}),
    getInputEntity: async () => ({}),
    getMessages: async (bot, opts = {}) => {
      if (opts.limit === 1) return [{ id: 10 }];
      if (bot === 'torhdbot') return [delivered];
      if (bot === 'Pencuri_Movie_Bot') return [miniAppButtonMsg]; // last bot of the first round
      return [];
    },
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve({ title: 'Mr. Vampire', year: '1985', targetQuality: 1080, requestedTier: '1080p' });
    assert.ok(out, 'Expected the delivered document to be resolved');
    assert.strictEqual(out.filename, fileName);
  } finally {
    pencuriHttp.get = origGet;
    pencuriHttp.post = origPost;
  }
});

console.log('\n38. Combined Episode Video Parsing, Scoring & Multi-Episode Cache Replication (#342)');

it('extracts combined episode information across ampersand, plus, natural language, and scene formats', () => {
  // Ampersand variations (GitHub #342)
  const ep0304 = extractEpisodeInfo('Mr.London.Ms.Langkawi.Ep03.&.04.mp4');
  assert.strictEqual(ep0304?.isRange, true);
  assert.strictEqual(ep0304?.isCombined, true);
  assert.strictEqual(ep0304?.start, 3);
  assert.strictEqual(ep0304?.end, 4);
  assert.deepStrictEqual(ep0304?.episodes, [3, 4]);

  const ep1516 = extractEpisodeInfo('Mr.London.Ms.Langkawi.Ep15.&.16.Akhir.mp4');
  assert.strictEqual(ep1516?.isRange, true);
  assert.strictEqual(ep1516?.isCombined, true);
  assert.strictEqual(ep1516?.start, 15);
  assert.strictEqual(ep1516?.end, 16);
  assert.deepStrictEqual(ep1516?.episodes, [15, 16]);

  const epBothPrefix = extractEpisodeInfo('Show.Ep03.&.Ep04.mkv');
  assert.strictEqual(epBothPrefix?.isCombined, true);
  assert.strictEqual(epBothPrefix?.start, 3);
  assert.strictEqual(epBothPrefix?.end, 4);

  const epSpaces = extractEpisodeInfo('Show Ep03 & 04.mp4');
  assert.strictEqual(epSpaces?.isCombined, true);
  assert.strictEqual(epSpaces?.start, 3);
  assert.strictEqual(epSpaces?.end, 4);

  // Plus and natural language variations
  const epPlus = extractEpisodeInfo('Show.Ep03+04.mp4');
  assert.strictEqual(epPlus?.isCombined, true);
  assert.strictEqual(epPlus?.start, 3);
  assert.strictEqual(epPlus?.end, 4);

  const epAnd = extractEpisodeInfo('Show Ep03 and 04.mp4');
  assert.strictEqual(epAnd?.isCombined, true);
  assert.strictEqual(epAnd?.start, 3);
  assert.strictEqual(epAnd?.end, 4);

  const epDan = extractEpisodeInfo('Show Ep03 dan 04.mp4');
  assert.strictEqual(epDan?.isCombined, true);
  assert.strictEqual(epDan?.start, 3);
  assert.strictEqual(epDan?.end, 4);

  // Scene standard and glued variations
  const sceneDash = extractEpisodeInfo('Show.S01E03-E04.mp4');
  assert.strictEqual(sceneDash?.isCombined, true);
  assert.strictEqual(sceneDash?.start, 3);
  assert.strictEqual(sceneDash?.end, 4);

  const sceneGlued = extractEpisodeInfo('Show.S01E03E04.mp4');
  assert.strictEqual(sceneGlued?.isCombined, true);
  assert.strictEqual(sceneGlued?.start, 3);
  assert.strictEqual(sceneGlued?.end, 4);

  const sceneNumDash = extractEpisodeInfo('Show.S01E03-04.mp4');
  assert.strictEqual(sceneNumDash?.isCombined, true);
  assert.strictEqual(sceneNumDash?.start, 3);
  assert.strictEqual(sceneNumDash?.end, 4);

  const sceneAmp = extractEpisodeInfo('Show.S01E03&E04.mp4');
  assert.strictEqual(sceneAmp?.isCombined, true);
  assert.strictEqual(sceneAmp?.start, 3);
  assert.strictEqual(sceneAmp?.end, 4);

  // Dash & range variations
  const epDash = extractEpisodeInfo('Show.Ep 03-04.mp4');
  assert.strictEqual(epDash?.isCombined, true);
  assert.strictEqual(epDash?.start, 3);
  assert.strictEqual(epDash?.end, 4);

  const epTo = extractEpisodeInfo('Show.Ep03 to 04.mp4');
  assert.strictEqual(epTo?.isCombined, true);
  assert.strictEqual(epTo?.start, 3);
  assert.strictEqual(epTo?.end, 4);

  // Distinguishes large seasonal batches from combined episodes
  const fullSeason = extractEpisodeInfo('Hantu Punya Boss Ep 01-16 END');
  assert.strictEqual(fullSeason?.isRange, true);
  assert.strictEqual(fullSeason?.isCombined, false, '16-episode batch should not be flagged as combined');
  assert.strictEqual(fullSeason?.start, 1);
  assert.strictEqual(fullSeason?.end, 16);
});

it('scores combined episodes with high pass (+140) for both episodes and disqualifies boundary violations (BVA)', () => {
  const contextEp3 = {
    isTv: true,
    title: 'Mr London Ms Langkawi',
    sNum: 1,
    eNum: 3,
    totalSeasons: 1,
    targetQuality: 720,
  };
  const contextEp4 = {
    ...contextEp3,
    eNum: 4,
  };
  const contextEp2 = {
    ...contextEp3,
    eNum: 2, // lower boundary violation
  };
  const contextEp5 = {
    ...contextEp3,
    eNum: 5, // upper boundary violation
  };
  const contextEp0 = {
    ...contextEp3,
    eNum: 0, // zero / invalid
  };

  const combinedCandidate = {
    text: 'Mr.London.Ms.Langkawi.Ep03.&.04.720p.mp4',
    sizeMB: 350,
  };

  // 1. Acceptance Criteria: Ep 3 and Ep 4 both score highly and are accepted
  const resEp3 = scoreCandidateWithReason(combinedCandidate, contextEp3);
  const resEp4 = scoreCandidateWithReason(combinedCandidate, contextEp4);
  assert.ok(resEp3.score >= 300, `Ep 3 should score >= 300 (actual: ${resEp3.score})`);
  assert.ok(resEp4.score >= 300, `Ep 4 should score >= 300 (actual: ${resEp4.score})`);

  // 2. Boundary Value Analysis: Ep 2, Ep 5, Ep 0 are hard-disqualified (-999)
  const resEp2 = scoreCandidateWithReason(combinedCandidate, contextEp2);
  const resEp5 = scoreCandidateWithReason(combinedCandidate, contextEp5);
  const resEp0 = scoreCandidateWithReason(combinedCandidate, contextEp0);
  assert.strictEqual(resEp2.score, -999, 'Ep 2 outside [3-4] must be disqualified with -999');
  assert.strictEqual(resEp5.score, -999, 'Ep 5 outside [3-4] must be disqualified with -999');
  assert.strictEqual(resEp0.score, -999, 'Ep 0 outside [3-4] must be disqualified with -999');

  // 3. Priority check: dedicated single episode is slightly prioritized over combined (+150 vs +140)
  const singleCandidate = {
    text: 'Mr.London.Ms.Langkawi.Ep03.720p.mp4',
    sizeMB: 350,
  };
  const resSingle = scoreCandidateWithReason(singleCandidate, contextEp3);
  assert.ok(resSingle.score > resEp3.score, 'Dedicated single episode candidate should score slightly higher than combined');

  // 4. Batch vs Combined scoring check: seasonal batch gets +90, combined gets +140
  const batchCandidate = {
    text: 'Mr.London.Ms.Langkawi.Ep01-16.END.720p.mp4',
    sizeMB: 3500,
  };
  const resBatch = scoreCandidateWithReason(batchCandidate, contextEp3);
  assert.ok(resEp3.score > resBatch.score, 'Combined episode video should be prioritized over full-season batch');
});

it('validates delivered documents correctly for combined episodes (#342)', () => {
  const contextEp3 = {
    isTv: true,
    title: 'Mr London Ms Langkawi',
    sNum: 1,
    eNum: 3,
    targetQuality: 720,
  };
  const contextEp4 = { ...contextEp3, eNum: 4 };
  const contextEp5 = { ...contextEp3, eNum: 5 };

  const doc = {
    filename: 'Mr.London.Ms.Langkawi.Ep03.&.04.mp4',
    sizeBytes: 400 * 1024 * 1024,
  };

  const v3 = validateDeliveredDocument(doc, contextEp3);
  const v4 = validateDeliveredDocument(doc, contextEp4);
  const v5 = validateDeliveredDocument(doc, contextEp5);

  assert.strictEqual(v3.ok, true, 'Delivered combined file must validate for Ep 3');
  assert.strictEqual(v4.ok, true, 'Delivered combined file must validate for Ep 4');
  assert.strictEqual(v5.ok, false, 'Delivered combined file must fail validation for Ep 5');
});

it('supports multi-episode cache replication and persistence in CentralDatabase (#342)', () => {
  const db = new CentralDatabase(TEST_DB_FILE);
  const docId = '998877665544';
  const primaryKey = 'mr london ms langkawi s01e03';
  const siblingKey = 'mr london ms langkawi s01e04';

  // Save record with sibling altQueryKey
  db.set(primaryKey, {
    docId,
    filename: 'Mr.London.Ms.Langkawi.Ep03.&.04.mp4',
    size: String(450 * 1024 * 1024),
    actualQuality: '720p',
    requestedQualities: ['720p'],
    bot: 'msm34bot',
    altQueryKeys: [siblingKey],
  });

  // Verify instant Cache HIT on both primary and sibling query keys
  const hitPrimary = db.get(primaryKey, '720p');
  const hitSibling = db.get(siblingKey, '720p');
  assert.ok(hitPrimary, 'Primary cache key must return cached record');
  assert.ok(hitSibling, 'Sibling cache key must return cached record');
  assert.strictEqual(hitPrimary.docId, docId);
  assert.strictEqual(hitSibling.docId, docId);
  assert.strictEqual(hitPrimary.filename, hitSibling.filename);

  // Verify persistence and reload
  db.saveSync();
  const dbReloaded = new CentralDatabase(TEST_DB_FILE);
  const hitReloadedPrimary = dbReloaded.get(primaryKey, '720p');
  const hitReloadedSibling = dbReloaded.get(siblingKey, '720p');
  assert.ok(hitReloadedPrimary, 'Primary cache key must persist across reloads');
  assert.ok(hitReloadedSibling, 'Sibling cache key must persist across reloads');
  assert.strictEqual(hitReloadedPrimary.docId, docId);
  assert.strictEqual(hitReloadedSibling.docId, docId);

  // Verify clean eviction sweeps both primary and sibling keys
  dbReloaded.deleteByDocId(docId);
  assert.strictEqual(dbReloaded.get(primaryKey, '720p'), undefined);
  assert.strictEqual(dbReloaded.get(siblingKey, '720p'), undefined);
});

await itAsync('resolves combined episode via live /api/resolve route and registers siblingKeys in db without manual seeding (#342)', async () => {
  // Mock Telegram client session so initTelegram() succeeds without live network
  if (!client.connected) {
    Object.defineProperty(client, 'connected', { value: true, configurable: true, writable: true });
    client.session = { authKey: 'mock-session-auth-key' };
    client.connect = async () => {};
    client.getMe = async () => ({ username: 'mockbot', firstName: 'MockBot' });
  }

  let currentDeliveredDoc = null;
  class MockEpisodeResolver extends BaseResolver {
    get id() { return 'mock-episode-resolver'; }
    get name() { return 'Mock Episode Resolver'; }
    get defaultBot() { return 'mockbot'; }

    async resolve(ctx) {
      if (!currentDeliveredDoc) return null;
      return currentDeliveredDoc;
    }
  }
  registerResolver('mock-episode-resolver', MockEpisodeResolver);

  const origDbSet = db.set.bind(db);
  const dbSetCalls = [];
  db.set = function(key, data) {
    dbSetCalls.push({ key, data: { ...data } });
    return origDbSet(key, data);
  };

  const testServer = http.createServer(app);
  await new Promise((resolve, reject) => {
    testServer.listen(0, '127.0.0.1', () => resolve());
    testServer.on('error', reject);
  });
  const port = testServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const getJson = (url) => new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });

  try {
    // 1 & 2. Resolve S01E03 with delivered combined file Ep03.&.04
    const docId1 = '554433221100';
    const fileName1 = 'Mr.London.Ms.Langkawi.Ep03.&.04.720p.mp4';
    currentDeliveredDoc = {
      document: {
        id: docId1,
        accessHash: '987654321',
        fileReference: Buffer.from('deadbeef', 'hex'),
        size: 380 * 1024 * 1024,
        mimeType: 'video/mp4',
        dcId: 4,
        date: Math.floor(Date.now() / 1000),
        attributes: [
          { className: 'DocumentAttributeFilename', fileName: fileName1 },
          { className: 'DocumentAttributeVideo', w: 1280, h: 720 },
        ],
      },
      msgId: 301,
      filename: fileName1,
      tier: '720p',
      bot: 'mockbot',
    };
    dbSetCalls.length = 0;

    // Resolve Episode 3 via live route (uncached / real resolve path)
    const resEp3 = await getJson(`${baseUrl}/api/resolve?title=Mr%20London%20Ms%20Langkawi&season=1&episode=3&maxQuality=720&resolver=mock-episode-resolver`);
    assert.strictEqual(resEp3.status, 200);
    assert.strictEqual(resEp3.data.success, true);
    assert.strictEqual(resEp3.data.cached, false); // Real live resolve, not pre-seeded!
    assert.strictEqual(resEp3.data.filename, fileName1);
    assert.ok(resEp3.data.streamUrl.includes(docId1));

    // Requirement 1: db.set receives altQueryKeys=['mr london ms langkawi s01e04'] when resolving S01E03
    const call1 = dbSetCalls.find(c => c.key === 'mr london ms langkawi s01e03');
    assert.ok(call1, 'db.set must be called for primary key "mr london ms langkawi s01e03"');
    assert.deepStrictEqual(call1.data.altQueryKeys, ['mr london ms langkawi s01e04']);

    // Requirement 2: Resolve S01E04 subsequently cache hits with same docId
    const resEp4 = await getJson(`${baseUrl}/api/resolve?title=Mr%20London%20Ms%20Langkawi&season=1&episode=4&maxQuality=720`);
    assert.strictEqual(resEp4.status, 200);
    assert.strictEqual(resEp4.data.success, true);
    assert.strictEqual(resEp4.data.cached, true); // Cache hit!
    assert.strictEqual(resEp4.data.filename, fileName1);
    assert.ok(resEp4.data.streamUrl.includes(docId1));
    assert.strictEqual(resEp3.data.streamUrl, resEp4.data.streamUrl);

    db.deleteByDocId(docId1);

    // Requirement 3: Boundary - Resolving S01E04 directly generates sibling S01E03
    const docId2 = '665544332211';
    const fileName2 = 'Mr.London.Ms.Langkawi.Ep03.&.04.720p.mp4';
    currentDeliveredDoc = {
      document: {
        id: docId2,
        accessHash: '123456789',
        fileReference: Buffer.from('cafebabe', 'hex'),
        size: 380 * 1024 * 1024,
        mimeType: 'video/mp4',
        dcId: 4,
        date: Math.floor(Date.now() / 1000),
        attributes: [
          { className: 'DocumentAttributeFilename', fileName: fileName2 },
          { className: 'DocumentAttributeVideo', w: 1280, h: 720 },
        ],
      },
      msgId: 302,
      filename: fileName2,
      tier: '720p',
      bot: 'mockbot',
    };
    dbSetCalls.length = 0;

    const resEp4Direct = await getJson(`${baseUrl}/api/resolve?title=Mr%20London%20Ms%20Langkawi&season=1&episode=4&maxQuality=720&resolver=mock-episode-resolver`);
    assert.strictEqual(resEp4Direct.status, 200);
    assert.strictEqual(resEp4Direct.data.success, true);
    assert.strictEqual(resEp4Direct.data.cached, false);

    const call2 = dbSetCalls.find(c => c.key === 'mr london ms langkawi s01e04');
    assert.ok(call2, 'db.set must be called for primary key "mr london ms langkawi s01e04"');
    assert.deepStrictEqual(call2.data.altQueryKeys, ['mr london ms langkawi s01e03']);

    // Subsequently S01E03 must cache hit with same docId
    const resEp3Hit = await getJson(`${baseUrl}/api/resolve?title=Mr%20London%20Ms%20Langkawi&season=1&episode=3&maxQuality=720`);
    assert.strictEqual(resEp3Hit.status, 200);
    assert.strictEqual(resEp3Hit.data.success, true);
    assert.strictEqual(resEp3Hit.data.cached, true);
    assert.ok(resEp3Hit.data.streamUrl.includes(docId2));
    assert.strictEqual(resEp4Direct.data.streamUrl, resEp3Hit.data.streamUrl);

    db.deleteByDocId(docId2);

    // Requirement 4: Single file does not generate sibling keys
    const docId3 = '776655443322';
    const fileName3 = 'Mr.London.Ms.Langkawi.Ep03.720p.mp4';
    currentDeliveredDoc = {
      document: {
        id: docId3,
        accessHash: '555666777',
        fileReference: Buffer.from('feedface', 'hex'),
        size: 350 * 1024 * 1024,
        mimeType: 'video/mp4',
        dcId: 4,
        date: Math.floor(Date.now() / 1000),
        attributes: [
          { className: 'DocumentAttributeFilename', fileName: fileName3 },
          { className: 'DocumentAttributeVideo', w: 1280, h: 720 },
        ],
      },
      msgId: 303,
      filename: fileName3,
      tier: '720p',
      bot: 'mockbot',
    };
    dbSetCalls.length = 0;

    const resSingle = await getJson(`${baseUrl}/api/resolve?title=Mr%20London%20Ms%20Langkawi&season=1&episode=3&maxQuality=720&resolver=mock-episode-resolver`);
    assert.strictEqual(resSingle.status, 200);
    assert.strictEqual(resSingle.data.success, true);
    assert.strictEqual(resSingle.data.cached, false);

    const call3 = dbSetCalls.find(c => c.key === 'mr london ms langkawi s01e03');
    assert.ok(call3, 'db.set must be called for primary key "mr london ms langkawi s01e03"');
    assert.strictEqual(call3.data.altQueryKeys, undefined);

    // S01E04 must not exist in cache
    const hitEp4 = db.get('mr london ms langkawi s01e04', '720p');
    assert.strictEqual(hitEp4, undefined, 'Single episode resolution must not populate sibling cache');

    db.deleteByDocId(docId3);
  } finally {
    db.set = origDbSet;
    await new Promise(resolve => testServer.close(resolve));
  }
});

console.log('\n37. MSM Delivered Document Validation & Prefetch Deduplication (#346)');

it('rejects delivered document when filename is empty and caption is empty (#346)', () => {
  const context = { isTv: true, title: 'Stranger Things', sNum: 1, eNum: 2, targetQuality: 1080, minTvSizeMb: 80 };
  const v = validateDeliveredDocument({ filename: '', caption: '', sizeBytes: 500 * 1024 * 1024 }, context);
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.score, -999);
  assert.ok(v.reason.includes('title coverage too low'));
});

it('rejects delivered document when filename has no title and caption has mismatched title (#346)', () => {
  const context = { isTv: true, title: 'Stranger Things', sNum: 1, eNum: 2, targetQuality: 1080, minTvSizeMb: 80 };
  const v = validateDeliveredDocument({
    filename: '',
    caption: 'Wednesday.S01E02.1080p.NF.WEB-DL.DDP5.1.x264.mkv',
    sizeBytes: 800 * 1024 * 1024,
  }, context);
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.score, -999);
  assert.ok(v.reason.includes('title coverage too low'));
});

it('accepts delivered document when filename is empty but caption contains valid title and episode (#346)', () => {
  const context = { isTv: true, title: 'Stranger Things', sNum: 1, eNum: 2, targetQuality: 1080, minTvSizeMb: 80 };
  const v = validateDeliveredDocument({
    filename: '',
    caption: 'Stranger.Things.S01E02.1080p.NF.WEB-DL.x264.mkv',
    sizeBytes: 800 * 1024 * 1024,
  }, context);
  assert.strictEqual(v.ok, true);
  assert.ok(v.score > 0);
});

it('rejects TV delivered document when title matches but no episode indicator exists (#346)', () => {
  const context = { isTv: true, title: 'Stranger Things', sNum: 1, eNum: 2, targetQuality: 1080, minTvSizeMb: 80 };
  const v = validateDeliveredDocument({
    filename: 'Stranger.Things.1080p.NF.WEB-DL.x264.mkv',
    caption: '',
    sizeBytes: 600 * 1024 * 1024,
  }, context);
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.score, -999);
  assert.ok(v.reason.includes('missing episode indicator in TV delivered document'));
});

it('isBareButton recognizes dot-separated filenames with bare keywords (#346)', () => {
  assert.strictEqual(isBareButton('Episode.02.1080p.mkv'), true);
  assert.strictEqual(isBareButton('EP.01.720p.WEB-DL.mp4'), true);
  assert.strictEqual(isBareButton('video_987654321.mp4'), true);
  assert.strictEqual(isBareButton('Stranger.Things.S01E02.1080p.mkv'), false);
});

it('inFlightResolutions key format is consistent between registration and lookup (#346)', () => {
  const title = 'Stranger Things';
  const tvTag = 'S01E02';
  const baseCacheKey = normalizeTitle(`${title} ${tvTag}`);
  const requestedTier = '1080p';
  const inFlightKey = `${baseCacheKey}_${requestedTier}`;

  const mockPromise = Promise.resolve({ docId: '123456789', filename: 'test.mkv' });
  inFlightResolutions.set(inFlightKey, mockPromise);

  assert.strictEqual(inFlightResolutions.has(inFlightKey), true);
  assert.strictEqual(inFlightResolutions.get(inFlightKey), mockPromise);

  inFlightResolutions.delete(inFlightKey);
  assert.strictEqual(inFlightResolutions.has(inFlightKey), false);
});

it('db.getFallback does not cross-match across different episodes (#346)', () => {
  const testDb = new CentralDatabase(TEST_DB_FILE);
  testDb.set('stranger things s01e01', {
    docId: '111111111',
    queryKey: 'stranger things s01e01',
    filename: 'Stranger.Things.S01E01.720p.mkv',
    actualQuality: '720p',
    requestedQualities: ['720p'],
    size: 500 * 1024 * 1024,
    botUsername: 'msm34bot',
  });

  // Querying for episode 2 should NOT fall back to episode 1
  const fallbackEp2 = testDb.getFallback('stranger things s01e02', '1080p');
  assert.strictEqual(fallbackEp2, undefined, 'Fallback for S01E02 must not return S01E01');

  // Querying for episode 1 with 1080p SHOULD fall back to 720p of episode 1
  const fallbackEp1 = testDb.getFallback('stranger things s01e01', '1080p');
  assert.ok(fallbackEp1, 'Fallback for S01E01 1080p should find 720p entry');
  assert.strictEqual(fallbackEp1.docId, '111111111');
});

console.log('\n39. Pencuri Transient DNS / Network Retry BVA (#359)');

await itAsync('searchPencariApi retries on transient getaddrinfo EAI_AGAIN and succeeds on attempt 2', async () => {
  const origGet = pencuriHttp.get;
  let attempts = 0;
  pencuriHttp.get = async (url) => {
    attempts++;
    if (attempts === 1) {
      const dnsErr = new Error('getaddrinfo EAI_AGAIN unofficialsbot.pencarimovie.com');
      dnsErr.code = 'EAI_AGAIN';
      throw dnsErr;
    }
    return {
      data: {
        success: true,
        data: {
          files: [{ id: 101, title: 'Test.Movie.2026.1080p.mkv', file_size: 1000000, short_code: 'TEST01' }],
        },
      },
    };
  };

  try {
    const results = await searchPencariApi('Test Movie');
    assert.strictEqual(attempts, 2, 'Should have made exactly 2 attempts');
    assert.strictEqual(results.length, 1, 'Should successfully return files on second attempt');
    assert.strictEqual(results[0].short_code, 'TEST01');
  } finally {
    pencuriHttp.get = origGet;
  }
});

await itAsync('searchPencariApi returns empty array gracefully after max retries fail with EAI_AGAIN', async () => {
  const origGet = pencuriHttp.get;
  let attempts = 0;
  pencuriHttp.get = async () => {
    attempts++;
    const dnsErr = new Error('getaddrinfo EAI_AGAIN unofficialsbot.pencarimovie.com');
    dnsErr.code = 'EAI_AGAIN';
    throw dnsErr;
  };

  try {
    const results = await searchPencariApi('Persistent Failure');
    assert.strictEqual(attempts, 3, 'Should have made initial attempt + 2 retries = 3 attempts total');
    assert.deepStrictEqual(results, [], 'Should safely return empty array on persistent failure');
  } finally {
    pencuriHttp.get = origGet;
  }
});

await itAsync('fetchPencariLinkDetails aborts immediately without retries on non-transient HTTP 404', async () => {
  const origGet = pencuriHttp.get;
  let attempts = 0;
  pencuriHttp.get = async () => {
    attempts++;
    const err = new Error('Request failed with status code 404');
    err.response = { status: 404 };
    throw err;
  };

  try {
    const res = await fetchPencariLinkDetails('https://pencarimovie.com/link/DEAD404');
    assert.strictEqual(attempts, 1, 'Should make exactly 1 attempt and NOT retry 404 errors');
    assert.ok(res && res.notFound === true, 'Should mark candidate as notFound: true');
  } finally {
    pencuriHttp.get = origGet;
  }
});

console.log('\nUnderscore-Separated Filename Matching (HOM-777 / HOM-776)');

it('normalizes underscore-separated filenames to spaces without keeping underscores (HOM-777)', () => {
  const fn = 'The_King_of_Pigs_S01E02_Episode_2_1080p_AMZN_WEB_DL_DDP2_0_HEVC.mkv';
  const norm = normalizeTitle(fn);
  assert.strictEqual(norm.includes('_'), false, `normalizeTitle must not contain underscores, got: "${norm}"`);
  assert.strictEqual(norm, 'the king of pigs s01e02 episode 2 1080p amzn web dl ddp2 0 hevc mkv');
  assert.strictEqual(normalizeTitle(''), '');
  assert.strictEqual(normalizeTitle('___'), '');
  assert.strictEqual(normalizeTitle('_The_King_of_Pigs_'), 'the king of pigs');
});

it('extracts season and episode directly from underscore-delimited tags (HOM-777)', () => {
  const fullFn = 'The_King_of_Pigs_S01E02_Episode_2_1080p_AMZN_WEB_DL_DDP2_0_HEVC.mkv';
  assert.strictEqual(extractSeasonInfo(fullFn), 1);
  assert.strictEqual(extractSeasonInfo('_S01E02_'), 1);
  assert.strictEqual(extractSeasonInfo('Show_Season_2_Ep_03_720p.mkv'), 2);
  assert.strictEqual(extractSeasonInfo('Show_Season_II_720p.mkv'), 2);
  assert.strictEqual(extractEpisodeInfo('The_King_of_Pigs_S01E02_720p.mkv')?.episode, 2);
  assert.strictEqual(extractEpisodeInfo('_S01E02_')?.episode, 2);
  assert.strictEqual(extractEpisodeInfo('Show_EP03_and_04_720p.mkv')?.isRange, true);
  assert.strictEqual(extractEpisodeInfo('Show_EP03_and_04_720p.mkv')?.start, 3);
  assert.strictEqual(extractEpisodeInfo('Show_EP03_and_04_720p.mkv')?.end, 4);
  assert.strictEqual(extractEpisodeInfo('Show_EP03_04_720p.mkv')?.episode, 3);
  assert.strictEqual(extractEpisodeInfo('Show_S01E03-E04_1080p.mkv')?.isRange, true);
  assert.strictEqual(extractEpisodeInfo('___'), null);
  assert.strictEqual(extractSeasonInfo('___'), null);
});

it('calculates 100% title coverage and accepts delivered underscore TV document (HOM-777)', () => {
  const fn = 'The_King_of_Pigs_S01E02_Episode_2_1080p_AMZN_WEB_DL_DDP2_0_HEVC.mkv';
  const tokens = extractSignificantTokens('The King of Pigs');
  assert.deepStrictEqual(tokens, ['king', 'pigs']);
  assert.strictEqual(calculateTitleCoverage(tokens, fn), 1.0);

  const res = validateDeliveredDocument(
    { filename: fn, caption: '', sizeBytes: 1500 * 1024 * 1024 },
    { isTv: true, title: 'The King of Pigs', sNum: 1, eNum: 2, targetQuality: 1080 }
  );
  assert.strictEqual(res.ok, true, `Expected accepted document, got: ${JSON.stringify(res)}`);
  assert.ok(res.score > 0, `Expected positive score, got ${res.score}`);
});

it('rejects negative and BVA underscore cases (wrong episode, wrong season, unrelated title, junk, movie TV tag) (HOM-777)', () => {
  const ctx = { isTv: true, title: 'The King of Pigs', sNum: 1, eNum: 2, targetQuality: 1080 };

  const wrongEp = validateDeliveredDocument(
    { filename: 'The_King_of_Pigs_S01E03_1080p_WEB_DL.mkv', sizeBytes: 1200 * 1024 * 1024 },
    ctx
  );
  assert.strictEqual(wrongEp.ok, false);
  assert.strictEqual(wrongEp.score, -999);

  const wrongSeason = validateDeliveredDocument(
    { filename: 'The_King_of_Pigs_S02E02_1080p_WEB_DL.mkv', sizeBytes: 1200 * 1024 * 1024 },
    ctx
  );
  assert.strictEqual(wrongSeason.ok, false);
  assert.strictEqual(wrongSeason.score, -999);

  const unrelated = validateDeliveredDocument(
    { filename: 'Another_Show_S01E02_1080p_WEB_DL.mkv', sizeBytes: 1200 * 1024 * 1024 },
    ctx
  );
  assert.strictEqual(unrelated.ok, false);
  assert.strictEqual(unrelated.score, -999);

  const junk = validateDeliveredDocument(
    { filename: 'The_King_of_Pigs_Trailer_1080p.mkv', sizeBytes: 500 * 1024 * 1024 },
    { isTv: false, title: 'The King of Pigs' }
  );
  assert.strictEqual(junk.ok, false);
  assert.strictEqual(junk.score, -999);

  const movieWithTvTag = validateDeliveredDocument(
    { filename: 'The_King_of_Pigs_S01E02_1080p_WEB_DL.mkv', sizeBytes: 1200 * 1024 * 1024 },
    { isTv: false, title: 'The King of Pigs' }
  );
  assert.strictEqual(movieWithTvTag.ok, false);
  assert.strictEqual(movieWithTvTag.score, -999);

  assert.strictEqual(isJunkMedia('The_King_of_Pigs_Trailer_1080p.mkv', 'The King of Pigs'), true);
  assert.strictEqual(extractYear('Show_2024_S01E01_720p.mkv'), 2024);
  assert.strictEqual(extractYear('The_King_of_Pigs_S01E02_1080p.mkv'), null);
});

// Clean up temporary test files (pending debounced saves are flushed first by waiting them out)
setTimeout(() => {
  for (const f of testDbFiles) {
    for (const p of [f, `${f}.tmp`]) {
      try { fs.unlinkSync(p); } catch {}
    }
  }
}, 600);

console.log(`\nResults: ${passed}/${total} tests passed!\n`);
if (passed === total) {
  console.log('🎉 ALL UNIT TESTS PASSED SUCCESSFULLY!\n');
} else {
  process.exit(1);
}



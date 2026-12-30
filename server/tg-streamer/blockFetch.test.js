import assert from 'assert';
import fs from 'fs';
import {
  DEFAULT_BLOCK_FETCH_TIMEOUT_MS,
  MIN_BLOCK_FETCH_TIMEOUT_MS,
  MAX_BLOCK_FETCH_TIMEOUT_MS,
  BLOCK_FETCH_TIMEOUT_CODE,
  parseBlockFetchTimeoutMs,
  isBlockFetchTimeoutError,
  invokeBlockWithTimeout,
  drainStaleSenderState,
  evictClientExportedSender,
  sleepWithSignal,
  createSenderCoordinator,
  getSharedSenderCoordinator,
} from './blockFetch.js';

let passed = 0;
let total = 0;

async function test(desc, fn) {
  total++;
  await fn();
  console.log(`  ✓ ${desc}`);
  passed++;
}

console.log('\n======================================================================');
console.log('tg-streamer blockFetch.js Test Suite');
console.log('======================================================================\n');

// -----------------------------------------------------------------------------
// 1. Regression test: old un-timed invoke hangs vs new timeout wrapper
// -----------------------------------------------------------------------------
console.log('--- 1. Regression: stalled invokeWithSender ---');

await test('Regression: un-timed promise hangs past budget while invokeBlockWithTimeout rejects promptly', async () => {
  const hangingInvoke = () => new Promise(() => {});

  // Un-timed behavior: still pending after 60ms.
  let untimedSettled = false;
  hangingInvoke().then(() => { untimedSettled = true; });
  await new Promise(r => setTimeout(r, 60));
  assert.strictEqual(untimedSettled, false, 'Un-timed invoke should remain stuck');

  // New behavior: rejects with BLOCK_FETCH_TIMEOUT quickly.
  const started = Date.now();
  let caught = null;
  try {
    await invokeBlockWithTimeout(hangingInvoke, 50, { blockIdx: 4, dcId: 1 });
  } catch (err) {
    caught = err;
  }
  const elapsed = Date.now() - started;
  assert.ok(caught, 'Expected timeout error');
  assert.strictEqual(caught.code, BLOCK_FETCH_TIMEOUT_CODE);
  assert.strictEqual(isBlockFetchTimeoutError(caught), true);
  assert.ok(caught.message.includes('block 4'), 'Error should include block index');
  assert.ok(caught.message.includes('DC 1'), 'Error should include DC id');
  assert.ok(elapsed < 500, `Expected prompt timeout, took ${elapsed}ms`);
});

// -----------------------------------------------------------------------------
// 2. BVA: parseBlockFetchTimeoutMs
// -----------------------------------------------------------------------------
console.log('\n--- 2. BVA: parseBlockFetchTimeoutMs ---');

await test('Invalid / empty / non-integer values fall back to default (15000ms)', async () => {
  const invalids = [
    undefined,
    null,
    '',
    '   ',
    'abc',
    '15000.5',
    '15000ms',
    '1e4',
    '-5000',
    '0',
    0,
    -1,
    12.5,
    NaN,
    Infinity,
    -Infinity,
    true,
    false,
    {},
    [],
  ];
  for (const val of invalids) {
    assert.strictEqual(
      parseBlockFetchTimeoutMs(val),
      DEFAULT_BLOCK_FETCH_TIMEOUT_MS,
      `Expected default for ${String(val)}`
    );
  }
});

await test('Boundary clamping: below min -> 1000, above max -> 120000, valid strings/numbers preserved', async () => {
  assert.strictEqual(parseBlockFetchTimeoutMs('500'), MIN_BLOCK_FETCH_TIMEOUT_MS);
  assert.strictEqual(parseBlockFetchTimeoutMs(1), MIN_BLOCK_FETCH_TIMEOUT_MS);
  assert.strictEqual(parseBlockFetchTimeoutMs('1000'), MIN_BLOCK_FETCH_TIMEOUT_MS);
  assert.strictEqual(parseBlockFetchTimeoutMs('120000'), MAX_BLOCK_FETCH_TIMEOUT_MS);
  assert.strictEqual(parseBlockFetchTimeoutMs('999999'), MAX_BLOCK_FETCH_TIMEOUT_MS);
  assert.strictEqual(parseBlockFetchTimeoutMs(999999), MAX_BLOCK_FETCH_TIMEOUT_MS);
  assert.strictEqual(parseBlockFetchTimeoutMs(' 20000 '), 20000);
  assert.strictEqual(parseBlockFetchTimeoutMs(25000), 25000);
  // Custom fallback honored.
  assert.strictEqual(parseBlockFetchTimeoutMs('bad', 8000), 8000);
});

// -----------------------------------------------------------------------------
// 3. Branch, abort & unhandledRejection safety
// -----------------------------------------------------------------------------
console.log('\n--- 3. Branch, AbortSignal & Rejection Hygiene ---');

await test('Fast resolve returns result cleanly', async () => {
  const res = await invokeBlockWithTimeout(
    async () => ({ bytes: Buffer.from('ok') }),
    500,
    { blockIdx: 0, dcId: 4 }
  );
  assert.strictEqual(res.bytes.toString(), 'ok');
});

await test('Upstream rejection propagates immediately', async () => {
  let caught = null;
  try {
    await invokeBlockWithTimeout(
      async () => { throw new Error('CONNECTION_NOT_INITED'); },
      5000,
      { blockIdx: 1, dcId: 4 }
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught && caught.message === 'CONNECTION_NOT_INITED');
  assert.strictEqual(isBlockFetchTimeoutError(caught), false);
});

await test('Late rejection after timeout triggers zero unhandledRejection events', async () => {
  const unhandled = [];
  const handler = (err) => unhandled.push(err);
  process.on('unhandledRejection', handler);
  try {
    await assert.rejects(
      () => invokeBlockWithTimeout(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error('late boom')), 60)),
        20,
        { blockIdx: 2, dcId: 1 }
      ),
      (err) => err.code === BLOCK_FETCH_TIMEOUT_CODE
    );
    await new Promise(r => setTimeout(r, 100));
    assert.strictEqual(unhandled.length, 0, `Unexpected unhandledRejection: ${unhandled}`);
  } finally {
    process.off('unhandledRejection', handler);
  }
});

await test('AbortSignal already aborted skips invokeFn and resolves null', async () => {
  const ac = new AbortController();
  ac.abort();
  let called = false;
  const res = await invokeBlockWithTimeout(
    async () => { called = true; return { bytes: Buffer.from('x') }; },
    5000,
    { blockIdx: 3, dcId: 1, signal: ac.signal }
  );
  assert.strictEqual(res, null);
  assert.strictEqual(called, false);
});

await test('AbortSignal firing mid-flight resolves null immediately with no unhandledRejection', async () => {
  const ac = new AbortController();
  const unhandled = [];
  const handler = (err) => unhandled.push(err);
  process.on('unhandledRejection', handler);
  try {
    const started = Date.now();
    setTimeout(() => ac.abort(), 25);
    const res = await invokeBlockWithTimeout(
      () => new Promise((_, reject) => setTimeout(() => reject(new Error('aborted late')), 100)),
      5000,
      { blockIdx: 5, dcId: 1, signal: ac.signal }
    );
    const elapsed = Date.now() - started;
    assert.strictEqual(res, null);
    assert.ok(elapsed < 300, `Expected immediate abort resolution, took ${elapsed}ms`);
    await new Promise(r => setTimeout(r, 120));
    assert.strictEqual(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', handler);
  }
});

// -----------------------------------------------------------------------------
// 4. Concurrency: monotonic epoch deduplication prevents reconnect storm
// -----------------------------------------------------------------------------
console.log('\n--- 4. Concurrency: createSenderCoordinator ---');

await test('8 concurrent timeouts on same GramJS-reused sender object disconnect and reconnect exactly once', async () => {
  let disconnects = 0;
  let acquires = 0;

  // GramJS _borrowExportedSender reconnects and returns the exact same MTProtoSender instance.
  const reusedSender = {
    dcId: 1,
    connected: true,
    isConnected() { return this.connected; },
    async disconnect() {
      disconnects++;
      this.connected = false;
      await new Promise(r => setTimeout(r, 15));
    },
  };

  const coord = createSenderCoordinator({
    getSender: async () => {
      acquires++;
      await new Promise(r => setTimeout(r, 15));
      reusedSender.connected = true;
      return reusedSender;
    },
  });

  const initial = await coord.getOrAcquireSender(1);
  assert.strictEqual(initial.sender, reusedSender);
  assert.strictEqual(initial.epoch, 1);
  assert.strictEqual(acquires, 1);

  // 8 sibling blocks all time out on epoch 1 and ask to force-reconnect.
  const results = await Promise.all(
    Array.from({ length: 8 }, () => coord.getOrAcquireSender(1, true, initial.epoch))
  );

  assert.strictEqual(disconnects, 1, `Expected 1 disconnect, got ${disconnects}`);
  assert.strictEqual(acquires, 2, `Expected 2 total acquires (initial + 1 reconnect), got ${acquires}`);
  for (const h of results) {
    assert.strictEqual(h.sender, reusedSender);
    assert.strictEqual(h.epoch, 2, 'All sibling blocks should share epoch 2');
  }

  // Subsequent late sibling calling forceReconnect with stale epoch 1 still reuses epoch 2.
  const late = await coord.getOrAcquireSender(1, true, initial.epoch);
  assert.strictEqual(late.epoch, 2);
  assert.strictEqual(disconnects, 1);
  assert.strictEqual(acquires, 2);
});

await test('forceReconnect with no failedEpoch still disconnects current sender and bumps epoch', async () => {
  let disconnects = 0;
  const reusedSender = {
    dcId: 1,
    isConnected: () => true,
    async disconnect() { disconnects++; },
  };
  const coord = createSenderCoordinator({
    getSender: async () => reusedSender,
  });
  const h1 = await coord.getOrAcquireSender(1);
  const h2 = await coord.getOrAcquireSender(1, true);
  assert.strictEqual(h1.epoch, 1);
  assert.strictEqual(h2.epoch, 2);
  assert.strictEqual(disconnects, 1);
});

// -----------------------------------------------------------------------------
// 5. Simulated E2E: stalled DC1 sender times out, reconnects, and delivers block
// -----------------------------------------------------------------------------
console.log('\n--- 5. Simulated E2E: Stalled Sender Recovery ---');

await test('Stalled sender on attempt 1 times out, reconnects once, and succeeds on attempt 2', async () => {
  let reconnects = 0;
  const reusedSender = {
    dcId: 1,
    isConnected: () => true,
    async disconnect() { reconnects++; },
  };
  const coord = createSenderCoordinator({
    getSender: async () => reusedSender,
  });

  const invokeOnEpoch = async (epoch) => {
    if (epoch === 1) {
      return new Promise(() => {}); // Stalled DC1 socket on generation 1
    }
    return { bytes: Buffer.alloc(16, 7) };
  };

  let nextOpts = {};
  let delivered = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const h = await coord.getOrAcquireSender(1, !!nextOpts.forceReconnect, nextOpts.failedEpoch ?? null);
    try {
      const result = await invokeBlockWithTimeout(
        () => invokeOnEpoch(h.epoch),
        40,
        { blockIdx: 4, dcId: 1 }
      );
      delivered = result.bytes;
      break;
    } catch (err) {
      if (isBlockFetchTimeoutError(err)) {
        nextOpts = { forceReconnect: true, failedEpoch: h.epoch };
      } else {
        throw err;
      }
    }
  }

  assert.ok(delivered && delivered.length === 16, 'Expected block delivered after reconnect');
  assert.strictEqual(reconnects, 1, 'Expected exactly 1 sender disconnect/reconnect');
  assert.strictEqual(coord.getCurrentEpoch(), 2);
});

await test('DC migration during in-flight acquire waits and returns sender for targetDc', async () => {
  const calls = [];
  const coord = createSenderCoordinator({
    getSender: async (dcId) => {
      calls.push(dcId);
      await new Promise(r => setTimeout(r, dcId === 4 ? 30 : 10));
      return {
        dcId,
        isConnected: () => true,
        async disconnect() {},
      };
    },
  });
  const [h4, h1] = await Promise.all([
    coord.getOrAcquireSender(4),
    coord.getOrAcquireSender(1, true),
  ]);
  assert.strictEqual(h4.sender.dcId, 4);
  assert.strictEqual(h1.sender.dcId, 1, 'Migrating block must receive DC 1 sender, not stale DC 4');
  assert.deepStrictEqual(calls, [4, 1]);
});

await test('index.js reads BLOCK_FETCH_TIMEOUT_MS after dotenv.config and rethrows timeout from reconnAttempt', async () => {
  const src = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const dotenvIdx = src.indexOf('dotenv.config(');
  const timeoutInitIdx = src.indexOf('const BLOCK_FETCH_TIMEOUT_MS = parseBlockFetchTimeoutMs(');
  assert.ok(dotenvIdx > 0, 'dotenv.config call must exist');
  assert.ok(timeoutInitIdx > dotenvIdx, 'BLOCK_FETCH_TIMEOUT_MS must be parsed AFTER dotenv.config()');
  assert.ok(
    /catch \(e2\) \{\s*if \(isBlockFetchTimeoutError\(e2\)\) \{\s*throw e2;\s*\}/.test(src),
    'reconnAttempt catch(e2) must immediately rethrow BLOCK_FETCH_TIMEOUT'
  );
  assert.ok(
    src.includes('getSharedSenderCoordinator('),
    'index.js must use process-wide shared sender coordinator per (client, dcId)'
  );
});

await test('Cross-pipeline getSharedSenderCoordinator shares epoch and prevents ping-pong disconnects', async () => {
  let disconnects = 0;
  let acquires = 0;
  const sharedSender = {
    dcId: 1,
    connected: true,
    isConnected() { return this.connected; },
    async disconnect() {
      disconnects++;
      this.connected = false;
      await new Promise(r => setTimeout(r, 15));
    },
  };
  const fakeClient = {
    getSender: async () => {
      acquires++;
      await new Promise(r => setTimeout(r, 15));
      sharedSender.connected = true;
      return sharedSender;
    },
  };

  // Pipeline A and Pipeline B obtain coordinator separately for same (client, dcId).
  const coordA = getSharedSenderCoordinator(fakeClient, 1);
  const coordB = getSharedSenderCoordinator(fakeClient, 1);
  assert.strictEqual(coordA, coordB);

  const hA = await coordA.getOrAcquireSender(1);
  const hB = await coordB.getOrAcquireSender(1);
  assert.strictEqual(hA.epoch, hB.epoch);

  // Pipeline A times out and disconnects; Pipeline B subsequently sees disconnect and calls forceReconnect.
  await coordA.getOrAcquireSender(1, true, hA.epoch);
  const hBAfter = await coordB.getOrAcquireSender(1, true, hB.epoch);
  assert.strictEqual(hBAfter.epoch, 2);
  assert.strictEqual(disconnects, 1, 'Pipeline B must reuse Pipeline A reconnect instead of disconnecting again');
  assert.strictEqual(acquires, 2);
});

await test('getOrAcquireSender bounds stalled getSender and lets one aborted pipeline exit without breaking another', async () => {
  // 1. Stalled getSender rejects with BLOCK_FETCH_TIMEOUT.
  const hangingCoord = createSenderCoordinator({
    getSender: () => new Promise(() => {}),
    acquireTimeoutMs: 40,
  });
  await assert.rejects(
    () => hangingCoord.getOrAcquireSender(1),
    (err) => err.code === BLOCK_FETCH_TIMEOUT_CODE
  );

  // 2. Pipeline A aborts while getSender is in flight; Pipeline B still receives the sender.
  const sharedCoord = createSenderCoordinator({
    getSender: async (dcId) => {
      await new Promise(r => setTimeout(r, 50));
      return { dcId, isConnected: () => true, async disconnect() {} };
    },
    acquireTimeoutMs: 500,
  });
  const acA = new AbortController();
  const pA = sharedCoord.getOrAcquireSender(1, false, null, acA.signal);
  const pB = sharedCoord.getOrAcquireSender(1, false, null, null);
  setTimeout(() => acA.abort(), 15);
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.strictEqual(resA, null, 'Aborted pipeline A must exit immediately with null');
  assert.ok(resB && resB.sender.dcId === 1, 'Pipeline B must still succeed');
});

await test('drainStaleSenderState rejects and clears GramJS _pendingState and _sendQueue before reconnect', async () => {
  const rejected = [];
  const pendingState = new Map([
    ['1', { reject: (e) => rejected.push(`pending:${e.message}`) }],
    ['2', { reject: (e) => rejected.push(`pending:${e.message}`) }],
  ]);
  const sendQueue = {
    _queue: [{ reject: (e) => rejected.push(`queue:${e.message}`) }],
    clear() { this._queue = []; },
  };
  const mockSender = { _pendingState: pendingState, _sendQueue: sendQueue };
  const count = drainStaleSenderState(mockSender, new Error('reset'));
  assert.strictEqual(count, 3);
  assert.strictEqual(pendingState.size, 0);
  assert.strictEqual(sendQueue._queue.length, 0);
  assert.strictEqual(rejected.length, 3);
});

await test('FILE_MIGRATE_ to newDc acquires once without disconnecting healthy newDc sender across 8 blocks', async () => {
  let disconnects = 0;
  let acquires = 0;
  const fakeClient = {
    getSender: async (dcId) => {
      acquires++;
      await new Promise(r => setTimeout(r, 10));
      return {
        dcId,
        isConnected: () => true,
        async disconnect() { disconnects++; },
      };
    },
  };
  const dc1Coord = getSharedSenderCoordinator(fakeClient, 1);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => dc1Coord.getOrAcquireSender(1, false))
  );
  assert.strictEqual(disconnects, 0);
  assert.strictEqual(acquires, 1);
  for (const h of results) {
    assert.strictEqual(h.sender.dcId, 1);
  }
});

await test('Acquire timeout attaches failedEpoch so concurrent retries do not disconnect a freshly recovered sender', async () => {
  let disconnects = 0;
  let acquires = 0;
  const coord = createSenderCoordinator({
    getSender: async (dcId) => {
      acquires++;
      if (acquires === 1) {
        return new Promise(() => {}); // First acquire stalls past acquireTimeoutMs
      }
      return {
        dcId,
        isConnected: () => true,
        async disconnect() { disconnects++; },
      };
    },
    acquireTimeoutMs: 40,
  });

  const errors = await Promise.all(
    Array.from({ length: 4 }, () => coord.getOrAcquireSender(1).catch((err) => err))
  );
  for (const err of errors) {
    assert.strictEqual(err.code, BLOCK_FETCH_TIMEOUT_CODE);
    assert.strictEqual(err.failedEpoch, 0, 'Acquire timeout must carry pre-acquire epoch (0)');
  }

  // First retry recovers sender (epoch 1); remaining 3 retries with failedEpoch=0 must reuse epoch 1.
  const handles = await Promise.all(
    errors.map((err) => coord.getOrAcquireSender(1, true, err.failedEpoch))
  );
  assert.strictEqual(disconnects, 0, 'Must not disconnect the newly acquired epoch-1 sender');
  assert.strictEqual(acquires, 2);
  for (const h of handles) {
    assert.strictEqual(h.epoch, 1);
  }
});

await test('Mid-flight abort on getOrAcquireSender followed by late acquire rejection triggers zero unhandledRejection', async () => {
  const unhandled = [];
  const handler = (err) => unhandled.push(err);
  process.on('unhandledRejection', handler);
  try {
    const coord = createSenderCoordinator({
      getSender: () => new Promise(() => {}),
      acquireTimeoutMs: 60,
    });
    const ac = new AbortController();
    const p = coord.getOrAcquireSender(1, false, null, ac.signal);
    setTimeout(() => ac.abort(), 15);
    const res = await p;
    assert.strictEqual(res, null);
    await new Promise(r => setTimeout(r, 120));
    assert.strictEqual(unhandled.length, 0, `Unexpected unhandledRejection: ${unhandled}`);
  } finally {
    process.off('unhandledRejection', handler);
  }
});

await test('drainStaleSenderState clears Array _pendingStates and sets _userConnected=false / userDisconnected=true before queue.clear()', async () => {
  const rejected = [];
  let userConnectedWhenCleared = null;
  let userDisconnectedWhenCleared = null;
  const sender = {
    _userConnected: true,
    userDisconnected: false,
    _pendingState: new Map([['p', { reject: (e) => rejected.push(`p:${e.message}`) }]]),
    _sendQueue: {
      // Real GramJS MessagePacker initializes _pendingStates as an Array ([]), not a Map.
      _pendingStates: [{ reject: (e) => rejected.push(`ps:${e.message}`) }],
      _queue: [{ reject: (e) => rejected.push(`q:${e.message}`) }],
      clear() {
        userConnectedWhenCleared = sender._userConnected;
        userDisconnectedWhenCleared = sender.userDisconnected;
        this._queue = [];
      },
    },
  };
  const count = drainStaleSenderState(sender, new Error('reset'));
  assert.strictEqual(count, 3);
  assert.strictEqual(userConnectedWhenCleared, false);
  assert.strictEqual(userDisconnectedWhenCleared, true);
  assert.strictEqual(sender._pendingState.size, 0);
  assert.strictEqual(sender._sendQueue._pendingStates.length, 0);
  assert.strictEqual(sender._sendQueue._queue.length, 0);
  assert.strictEqual(rejected.length, 3);
});

await test('evictClientExportedSender clears release timeout and deletes stuck exported sender promise', async () => {
  let fired = false;
  const timer = setTimeout(() => { fired = true; }, 40);
  const fakeClient = {
    _exportedSenderReleaseTimeouts: new Map([[1, timer]]),
    _exportedSenderPromises: new Map([[1, new Promise(() => {})]]),
  };
  evictClientExportedSender(fakeClient, 1);
  assert.strictEqual(fakeClient._exportedSenderReleaseTimeouts.has(1), false);
  assert.strictEqual(fakeClient._exportedSenderPromises.has(1), false);
  await new Promise(r => setTimeout(r, 70));
  assert.strictEqual(fired, false, 'Cleared release timeout must not fire');
});

await test('Stalled getSender triggers evictSender so subsequent retry recovers instead of livelocking', async () => {
  let evicted = 0;
  let calls = 0;
  const coord = createSenderCoordinator({
    getSender: async (dcId) => {
      calls++;
      if (calls === 1) return new Promise(() => {}); // Wedged _connectSender loop
      return { dcId, isConnected: () => true, async disconnect() {} };
    },
    evictSender: () => { evicted++; },
    acquireTimeoutMs: 40,
  });
  await assert.rejects(() => coord.getOrAcquireSender(1), (e) => e.code === BLOCK_FETCH_TIMEOUT_CODE);
  assert.strictEqual(evicted, 1, 'Stalled acquire must evict wedged sender promise');
  const h = await coord.getOrAcquireSender(1);
  assert.strictEqual(h.sender.dcId, 1);
  assert.strictEqual(calls, 2);
});

await test('sleepWithSignal resolves immediately on abort and isBlockFetchTimeoutError rejects unrelated substring', async () => {
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 20);
  await sleepWithSignal(5000, ac.signal);
  assert.ok(Date.now() - started < 300);

  assert.strictEqual(isBlockFetchTimeoutError({ code: 'OTHER', message: 'mentions BLOCK_FETCH_TIMEOUT' }), false);
  assert.strictEqual(isBlockFetchTimeoutError({ code: BLOCK_FETCH_TIMEOUT_CODE, message: 'x' }), true);
  assert.strictEqual(isBlockFetchTimeoutError({ message: `${BLOCK_FETCH_TIMEOUT_CODE}: block 1 on DC 1 exceeded 1000ms` }), true);
});

console.log(`\nResults: ${passed}/${total} passed.\n`);

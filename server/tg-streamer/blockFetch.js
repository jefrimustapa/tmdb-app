export const DEFAULT_BLOCK_FETCH_TIMEOUT_MS = 15000;
export const MIN_BLOCK_FETCH_TIMEOUT_MS = 1000;
export const MAX_BLOCK_FETCH_TIMEOUT_MS = 120000;
export const BLOCK_FETCH_TIMEOUT_CODE = 'BLOCK_FETCH_TIMEOUT';
const DISCONNECT_TIMEOUT_MS = 5000;

/**
 * Strictly parse BLOCK_FETCH_TIMEOUT_MS from env or numeric config.
 * Accepts only positive finite integers (or trimmed digit-only strings).
 * Clamps valid values to [1000, 120000] ms; falls back on invalid inputs.
 */
export function parseBlockFetchTimeoutMs(raw, fallback = DEFAULT_BLOCK_FETCH_TIMEOUT_MS) {
  let value = null;
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw > 0) {
      value = raw;
    }
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        value = parsed;
      }
    }
  }
  if (value === null) return fallback;
  if (value < MIN_BLOCK_FETCH_TIMEOUT_MS) return MIN_BLOCK_FETCH_TIMEOUT_MS;
  if (value > MAX_BLOCK_FETCH_TIMEOUT_MS) return MAX_BLOCK_FETCH_TIMEOUT_MS;
  return value;
}

export function isBlockFetchTimeoutError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === BLOCK_FETCH_TIMEOUT_CODE) return true;
  if (err.code === undefined && typeof err.message === 'string') {
    return err.message.startsWith(`${BLOCK_FETCH_TIMEOUT_CODE}:`);
  }
  return false;
}

function attachFailedEpoch(err, epoch) {
  if (err && typeof err === 'object' && Object.isExtensible(err) && err.failedEpoch === undefined) {
    err.failedEpoch = epoch;
  }
}

/**
 * Abort-aware sleep used for retry backoff so aborted pipelines exit immediately.
 */
export function sleepWithSignal(ms, signal) {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve();
    };
    timer = setTimeout(() => {
      timer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Wrap an async operation (block fetch or sender acquire/disconnect) with a
 * timeout and optional AbortSignal. Always clears the timer and abort listener
 * in `finally`, and swallows late rejections on the losing promise.
 */
export function invokeBlockWithTimeout(
  invokeFn,
  timeoutMs = DEFAULT_BLOCK_FETCH_TIMEOUT_MS,
  { blockIdx, dcId, signal } = {}
) {
  if (signal?.aborted) {
    return Promise.resolve(null);
  }

  let timer = null;
  let onAbort = null;

  const workPromise = Promise.resolve().then(() => invokeFn());
  // Prevent unhandledRejection if timeout or abort wins the race.
  workPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(
        `${BLOCK_FETCH_TIMEOUT_CODE}: block ${blockIdx ?? '?'} on DC ${dcId ?? '?'} exceeded ${timeoutMs}ms`
      );
      err.code = BLOCK_FETCH_TIMEOUT_CODE;
      err.blockIdx = blockIdx;
      err.dcId = dcId;
      err.timeoutMs = timeoutMs;
      reject(err);
    }, timeoutMs);
  });

  const racers = [workPromise, timeoutPromise];
  if (signal) {
    const abortPromise = new Promise((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    racers.push(abortPromise);
  }

  return Promise.race(racers).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  });
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  promise.catch(() => {});
  if (signal.aborted) {
    return Promise.resolve(null);
  }
  let onAbort = null;
  const abortPromise = new Promise((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  });
}

/**
 * Mark a stalled GramJS MTProtoSender as disconnected and reject/clear stale
 * `_pendingState`, `_sendQueue._pendingStates`, and `_sendQueue._queue` entries
 * before reconnecting so zombie `upload.GetFile` requests are not re-sent.
 */
export function drainStaleSenderState(sender, reason = new Error('Sender reconnected after stall')) {
  let drained = 0;
  if (!sender || typeof sender !== 'object') return drained;

  // Prevent `_sendLoop` from sending another packet when `sendQueue.clear()` wakes it,
  // and prevent concurrent `invokeWithSender` callers (`users.js:41`) from enqueueing onto it.
  if ('_userConnected' in sender) {
    sender._userConnected = false;
  }
  if ('userDisconnected' in sender) {
    sender.userDisconnected = true;
  }

  const rejectState = (state) => {
    drained++;
    try {
      if (typeof state?.reject === 'function') state.reject(reason);
    } catch {}
  };

  const pending = sender._pendingState;
  if (pending && typeof pending.values === 'function' && typeof pending.clear === 'function') {
    const states = Array.from(pending.values());
    pending.clear();
    for (const state of states) rejectState(state);
  }

  const sendQueue = sender._sendQueue;
  if (sendQueue && typeof sendQueue === 'object') {
    const packedPending = sendQueue._pendingStates;
    if (Array.isArray(packedPending)) {
      const states = packedPending.slice();
      packedPending.length = 0;
      for (const state of states) rejectState(state);
    } else if (packedPending && typeof packedPending.values === 'function' && typeof packedPending.clear === 'function') {
      const states = Array.from(packedPending.values());
      packedPending.clear();
      for (const state of states) rejectState(state);
    }
    if (Array.isArray(sendQueue._queue)) {
      const queued = sendQueue._queue.slice();
      for (const state of queued) rejectState(state);
    }
    if (typeof sendQueue.clear === 'function') {
      try {
        sendQueue.clear();
      } catch {}
    }
  }

  return drained;
}

/**
 * Evict a stalled exported sender promise and release timeout from a GramJS client
 * so subsequent `getSender(dcId)` calls cannot livelock on a wedged `_connectSender`
 * loop or fire a stale `EXPORTED_SENDER_RELEASE_TIMEOUT` timer.
 */
export function evictClientExportedSender(client, dcId) {
  if (!client || typeof client !== 'object') return;
  const releaseTimeouts = client._exportedSenderReleaseTimeouts;
  if (releaseTimeouts && typeof releaseTimeouts.get === 'function') {
    const t = releaseTimeouts.get(dcId);
    if (t) {
      clearTimeout(t);
      releaseTimeouts.delete(dcId);
    }
  }
  const promises = client._exportedSenderPromises;
  if (promises && typeof promises.delete === 'function') {
    promises.delete(dcId);
  }
}

/**
 * Serialize sender acquisition and deduplicate forced reconnects for a single
 * `(client, dcId)` pair using a monotonic generation epoch (GramJS reuses the
 * same MTProtoSender instance when reconnecting an exported sender).
 *
 * The shared acquisition promise is bounded by `acquireTimeoutMs` (never by an
 * individual caller's AbortSignal), while each caller races its own wait
 * against its `signal` so one aborted stream never cancels another stream's
 * in-flight reconnect.
 */
export function createSenderCoordinator({
  getSender,
  evictSender = () => {},
  acquireTimeoutMs = DEFAULT_BLOCK_FETCH_TIMEOUT_MS,
  disconnectTimeoutMs = Math.min(acquireTimeoutMs, DISCONNECT_TIMEOUT_MS),
}) {
  let sender = null;
  let senderEpoch = 0;
  let senderAcquisitionPromise = null;
  let senderAcquisitionDc = null;
  let cfgAcquireTimeoutMs = acquireTimeoutMs;
  let cfgDisconnectTimeoutMs = disconnectTimeoutMs;

  function updateTimeouts(nextAcquireMs, nextDisconnectMs) {
    if (typeof nextAcquireMs === 'number' && Number.isFinite(nextAcquireMs) && nextAcquireMs > 0) {
      cfgAcquireTimeoutMs = nextAcquireMs;
      cfgDisconnectTimeoutMs =
        typeof nextDisconnectMs === 'number' && Number.isFinite(nextDisconnectMs) && nextDisconnectMs > 0
          ? nextDisconnectMs
          : Math.min(nextAcquireMs, DISCONNECT_TIMEOUT_MS);
    }
  }

  async function getOrAcquireSender(targetDc, forceReconnect = false, failedEpoch = null, signal = null) {
    for (let contention = 0; contention < 3; contention++) {
      if (signal?.aborted) return null;

      if (!forceReconnect && sender && sender.isConnected() && sender.dcId === targetDc) {
        return { sender, epoch: senderEpoch };
      }
      // If another concurrent block/pipeline already reconnected since `failedEpoch`,
      // reuse it even when GramJS returned the exact same MTProtoSender object reference.
      if (
        forceReconnect &&
        failedEpoch !== null &&
        sender &&
        sender.isConnected() &&
        sender.dcId === targetDc &&
        senderEpoch !== failedEpoch
      ) {
        return { sender, epoch: senderEpoch };
      }

      if (senderAcquisitionPromise && senderAcquisitionDc !== targetDc) {
        await raceWithSignal(senderAcquisitionPromise.catch(() => null), signal);
        if (signal?.aborted) return null;
        continue;
      }

      if (!senderAcquisitionPromise) {
        senderAcquisitionDc = targetDc;
        senderAcquisitionPromise = (async () => {
          try {
            if (forceReconnect) {
              if (
                failedEpoch !== null &&
                sender &&
                sender.isConnected() &&
                sender.dcId === targetDc &&
                senderEpoch !== failedEpoch
              ) {
                return { sender, epoch: senderEpoch };
              }
              if (sender && (failedEpoch === null || senderEpoch === failedEpoch)) {
                const toDisconnect = sender;
                sender = null;
                // Clear zombie pending/queued requests and release timer before disconnect/reconnect.
                const drainErr = new Error(`${BLOCK_FETCH_TIMEOUT_CODE}: sender on DC ${targetDc} reset after stall`);
                drainErr.code = BLOCK_FETCH_TIMEOUT_CODE;
                drainErr.dcId = targetDc;
                drainStaleSenderState(toDisconnect, drainErr);
                try {
                  await invokeBlockWithTimeout(
                    () => toDisconnect.disconnect?.(),
                    cfgDisconnectTimeoutMs,
                    { blockIdx: 'disconnect', dcId: targetDc }
                  );
                } catch {
                  // If disconnect timed out or threw, force socket drop & evict cached sender promise.
                  try {
                    if (toDisconnect._connection && typeof toDisconnect._connection.disconnect === 'function') {
                      Promise.resolve(toDisconnect._connection.disconnect()).catch(() => {});
                    }
                  } catch {}
                  evictSender(targetDc, toDisconnect);
                }
              }
            }
            const preAcquireEpoch = senderEpoch;
            let next;
            try {
              next = await invokeBlockWithTimeout(
                () => getSender(targetDc),
                cfgAcquireTimeoutMs,
                { blockIdx: 'acquire', dcId: targetDc }
              );
            } catch (err) {
              // Evict wedged `_connectSender` promise so retries do not livelock forever.
              evictSender(targetDc, sender);
              attachFailedEpoch(err, preAcquireEpoch);
              throw err;
            }
            if (!next) {
              sender = null;
              return null;
            }
            sender = next;
            senderEpoch++;
            return { sender, epoch: senderEpoch };
          } finally {
            senderAcquisitionPromise = null;
            senderAcquisitionDc = null;
          }
        })();
      }

      return await raceWithSignal(senderAcquisitionPromise, signal);
    }

    throw new Error(`Sender acquisition contention exceeded for DC ${targetDc}`);
  }

  return {
    getOrAcquireSender,
    updateTimeouts,
    getCurrentEpoch: () => senderEpoch,
    getCurrentSender: () => sender,
  };
}

const clientDcCoordinators = new WeakMap();

/**
 * Return the process-wide shared coordinator for `(client, dcId)` so multiple
 * concurrent pipelines/seeks/probes share one epoch and never ping-pong
 * disconnect GramJS's globally cached exported sender.
 */
export function getSharedSenderCoordinator(client, dcId, options = {}) {
  let dcMap = clientDcCoordinators.get(client);
  if (!dcMap) {
    dcMap = new Map();
    clientDcCoordinators.set(client, dcMap);
  }
  let coord = dcMap.get(dcId);
  if (!coord) {
    coord = createSenderCoordinator({
      getSender: (targetDc) => client.getSender(targetDc),
      evictSender: (targetDc) => evictClientExportedSender(client, targetDc),
      acquireTimeoutMs: options.acquireTimeoutMs ?? DEFAULT_BLOCK_FETCH_TIMEOUT_MS,
      disconnectTimeoutMs: options.disconnectTimeoutMs,
    });
    dcMap.set(dcId, coord);
  } else if (options.acquireTimeoutMs !== undefined || options.disconnectTimeoutMs !== undefined) {
    coord.updateTimeouts(options.acquireTimeoutMs, options.disconnectTimeoutMs);
  }
  return coord;
}

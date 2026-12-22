// Bounded model of multi-replica Valkey shared-cache coherence:
//   - src/pool-server/valkey-cache/tag-manifest.ts (UPDATE_TAGS_SCRIPT, entryEpochScript,
//     TAG_MANIFEST_CLOCK_FIELD monotonic high-water clock, areTagsExpired, areTagsStale,
//     evaluateEntry)
//   - src/pool-server/valkey-cache/use-cache-handler.ts (STORE_USE_CACHE_ENTRY_SCRIPT,
//     prepareForInvocation, localEntries front, version slot invalidation, future tagExpiresAt)
//   - src/pool-server/valkey-cache/incremental-cache-handler.ts (STORE_INCREMENTAL_ENTRY_SCRIPT
//     + Option-D onCacheEntryV2 epoch-fenced persistence)
//
// Models 1 cached key tagged with 1 tag, logical server clock 0..2 (including a backward
// NTP/failover clock step), ground-truth DB versions 0..2, Replica 1 performing slow renders
// (including failed preflight "unknown" epoch), and Replica 2 performing hard/profiled
// revalidations + serving from its local staging front.

// Ground-truth application data version; incremented on each hard invalidation.
let dbVersion = 0;
// True after a hardRevalidate until an explicit future-expire SWR profile overwrites `expired`
// (matching upstream Next.js default.js:176, which replaces `expired` with `now + expire*1000`
// when durations.expire is set, while preserving `expired` when durations.expire is omitted).
let hardExpireActive = false;

// Valkey server wall clock (ms bucket 0..2). May advance or take a 1-tick backward step.
let serverNow = 0;
let clockSteppedBack = false;

// Valkey shared tag manifest for the single tag (unset watermarks represented by -1).
let manifestEpoch = 0;
// Monotonic high-water server clock persisted on the tag manifest hash (`\u001fadapter-k8s-clock`),
// updated on both entry stores and tag updates so a backward NTP/failover step never drops a
// hard invalidation against a previously-stored entry whose tag had no prior watermark.
let manifestClock = 0;
let tagExpiredAt = -1;
let tagExpiredEpoch = 0;
let tagStaleAt = -1;
let tagStaleEpoch = 0;
let tagAt = 0;

// Valkey stored entry for the single key (storedVal = -1 means cache miss / empty).
let storedVal = -1;
let storedTs = 0;
let storedEpoch = 0;
let slotVersion = 0;

// Replica 1: in-flight slow render state.
// r1PreflightEpoch: -2 = idle, -1 = failed preflight ("unknown"), >=0 = captured manifestEpoch.
let r1PreflightEpoch = -2;
let r1StartTs = 0;
let r1RenderVal = 0;

// Replica 2: local staging front (use-cache-handler.ts `localEntries`).
let r2HasLocal = false;
let r2LocalVal = -1;
let r2LocalEpoch = 0;
let r2LocalSlotVer = 0;
let r2LocalTagSigExpiredAt = -1;
let r2LocalTagSigExpiredEpoch = 0;
let r2LocalTagSigStaleAt = -1;
let r2LocalTagSigStaleEpoch = 0;
// Earliest future tag expiry captured when warming local front (-1 = none / Infinity).
let r2LocalTagExpiresAt = -1;
// Last preflighted manifestEpoch on Replica 2 (-1 = unprepared / outage).
let r2PreflightEpoch = -1;

// Observation latches for local-front soundness checks.
let servedStaleAfterHardInvalidation = false;
let servedPastFutureTagExpiry = false;

function clearR2Local() {
  r2HasLocal = false;
  r2LocalVal = -1;
  r2LocalEpoch = 0;
  r2LocalSlotVer = 0;
  r2LocalTagSigExpiredAt = -1;
  r2LocalTagSigExpiredEpoch = 0;
  r2LocalTagSigStaleAt = -1;
  r2LocalTagSigStaleEpoch = 0;
  r2LocalTagExpiresAt = -1;
}

// --- Server Clock ---
export const tickForward = () => {
  if (serverNow < 2) {
    serverNow += 1;
  }
};

export const clockStepBackward = () => {
  if (!clockSteppedBack && serverNow > 0) {
    serverNow -= 1;
    clockSteppedBack = true;
  }
};

// --- Replica 2: Tag Invalidations (UPDATE_TAGS_SCRIPT) ---

// Hard revalidateTag(tag) with no profile: sets expired = effNow, expiredEpoch = ++epoch,
// preserving any stored stale watermark (M12 per-dimension merge).
export const hardRevalidate = () => {
  if (dbVersion < 2 && manifestEpoch < 2) {
    dbVersion += 1;
    hardExpireActive = true;
    manifestEpoch += 1;
    let effNow = serverNow >= tagAt ? serverNow : tagAt;
    if (manifestClock > effNow) effNow = manifestClock;
    manifestClock = effNow;
    tagAt = effNow;
    tagExpiredAt = effNow;
    tagExpiredEpoch = manifestEpoch;
    clearR2Local();
    r2PreflightEpoch = -1;
  }
};

// Profiled SWR revalidateTag(tag, {}) without expire: sets stale = effNow and preserves
// any existing hard expired watermark (M12 per-dimension merge).
export const swrRevalidateNoExpire = () => {
  if (manifestEpoch < 2) {
    manifestEpoch += 1;
    let effNow = serverNow >= tagAt ? serverNow : tagAt;
    if (manifestClock > effNow) effNow = manifestClock;
    manifestClock = effNow;
    tagAt = effNow;
    tagStaleAt = effNow;
    tagStaleEpoch = manifestEpoch;
    clearR2Local();
    r2PreflightEpoch = -1;
  }
};

// Profiled SWR revalidateTag(tag, { expire: 1 }): sets stale = effNow and future expired = effNow + 1.
export const swrRevalidateWithFutureExpire = () => {
  if (manifestEpoch < 2) {
    let effNow = serverNow >= tagAt ? serverNow : tagAt;
    if (manifestClock > effNow) effNow = manifestClock;
    if (effNow < 2) {
      manifestEpoch += 1;
      manifestClock = effNow;
      tagAt = effNow;
      tagStaleAt = effNow;
      tagStaleEpoch = manifestEpoch;
      tagExpiredAt = effNow + 1;
      tagExpiredEpoch = manifestEpoch;
      hardExpireActive = false;
      clearR2Local();
      r2PreflightEpoch = -1;
    }
  }
};

// --- Replica 1: Slow Render & Epoch-Fenced Store ---

export const r1StartPreparedRender = () => {
  if (r1PreflightEpoch === -2) {
    r1PreflightEpoch = manifestEpoch;
    r1StartTs = serverNow;
    r1RenderVal = dbVersion;
  }
};

export const r1StartFailedPreflightRender = () => {
  if (r1PreflightEpoch === -2) {
    // Failed preflight passes "unknown" to entryEpochScript; write must always be rejected.
    r1PreflightEpoch = -1;
    r1StartTs = serverNow;
    r1RenderVal = dbVersion;
  }
};

// Mirrors STORE_USE_CACHE_ENTRY_SCRIPT + entryEpochScript:
//   1. Clamps storedTimestamp to min(serverNow, r1StartTs) in Valkey's clock domain.
//   2. Rejects if existing storedTs > storedTimestamp (reverse-order completion protection).
//   3. Rejects if expected epoch !== current manifestEpoch (including "unknown" = -1).
//   4. Advances manifestClock to max(manifestClock, storedTimestamp).
export const r1CommitRender = () => {
  if (r1PreflightEpoch !== -2) {
    const candidateTs = serverNow < r1StartTs ? serverNow : r1StartTs;
    const olderThanStored = storedVal !== -1 && storedTs > candidateTs;
    const epochMatches = r1PreflightEpoch === manifestEpoch;
    if (!olderThanStored && epochMatches && slotVersion < 2) {
      storedVal = r1RenderVal;
      storedTs = candidateTs;
      storedEpoch = manifestEpoch;
      if (candidateTs > manifestClock) manifestClock = candidateTs;
      slotVersion += 1;
    }
    r1PreflightEpoch = -2;
    r1StartTs = 0;
    r1RenderVal = 0;
  }
};

// --- Replica 2: Preflight, Warm Local Front, & Serve ---

// Mirrors prepareForInvocation(): reads manifestEpoch + slotVersion; on epoch change rechecks
// tagSignature; drops local entry if tagSignature changed OR slotVersion changed.
export const r2PrepareForInvocation = () => {
  const prevEpoch = r2PreflightEpoch;
  if (prevEpoch === -1) {
    clearR2Local();
  } else if (manifestEpoch !== prevEpoch && r2HasLocal) {
    const sigMatches =
      r2LocalTagSigExpiredAt === tagExpiredAt &&
      r2LocalTagSigExpiredEpoch === tagExpiredEpoch &&
      r2LocalTagSigStaleAt === tagStaleAt &&
      r2LocalTagSigStaleEpoch === tagStaleEpoch;
    if (!sigMatches) {
      clearR2Local();
    }
  }
  if (r2HasLocal && r2LocalSlotVer !== slotVersion) {
    clearR2Local();
  }
  r2PreflightEpoch = manifestEpoch;
};

export const r2PreflightOutage = () => {
  clearR2Local();
  r2PreflightEpoch = -1;
};

// Mirrors readStored() + warmLocalEntry() (only caches fresh entries into local front).
export const r2WarmLocalFromValkey = () => {
  if (r2PreflightEpoch !== -1 && r2PreflightEpoch === manifestEpoch && storedVal !== -1) {
    const effNow = serverNow >= tagAt ? serverNow : tagAt;
    const expiredByTag =
      tagExpiredAt !== -1 &&
      tagExpiredAt <= effNow &&
      (tagExpiredAt > storedTs || (tagExpiredAt === storedTs && tagExpiredEpoch > storedEpoch));
    const staleByTag =
      tagStaleAt !== -1 &&
      (tagStaleAt > storedTs || (tagStaleAt === storedTs && tagStaleEpoch > storedEpoch));
    if (!expiredByTag && !staleByTag) {
      r2HasLocal = true;
      r2LocalVal = storedVal;
      r2LocalEpoch = storedEpoch;
      r2LocalSlotVer = slotVersion;
      r2LocalTagSigExpiredAt = tagExpiredAt;
      r2LocalTagSigExpiredEpoch = tagExpiredEpoch;
      r2LocalTagSigStaleAt = tagStaleAt;
      r2LocalTagSigStaleEpoch = tagStaleEpoch;
      r2LocalTagExpiresAt = tagExpiredAt !== -1 && tagExpiredAt > storedTs ? tagExpiredAt : -1;
    }
  }
};

// Mirrors prepared get() reading from local front right after prepareForInvocation().
export const r2ReadLocalAfterPreflight = () => {
  if (r2PreflightEpoch === manifestEpoch && r2HasLocal) {
    const futureExpired = r2LocalTagExpiresAt !== -1 && serverNow >= r2LocalTagExpiresAt;
    if (!futureExpired) {
      const effNow = serverNow >= tagAt ? serverNow : tagAt;
      const hardExpiredNow =
        tagExpiredAt !== -1 &&
        tagExpiredAt <= effNow &&
        (tagExpiredAt > storedTs || (tagExpiredAt === storedTs && tagExpiredEpoch > r2LocalEpoch));
      if (hardExpiredNow || (hardExpireActive && r2LocalVal < dbVersion)) {
        servedStaleAfterHardInvalidation = true;
      }
      if (r2LocalTagExpiresAt !== -1 && serverNow >= r2LocalTagExpiresAt) {
        servedPastFutureTagExpiry = true;
      }
    }
  }
};

// --- Safety Invariants ---

// 1. A slow render that started before an invalidation (same-ms or earlier, or with
//    a failed preflight) can never leave Valkey classifying a pre-invalidation value as fresh.
//    When no later explicit future-expire profile overrode `expired`, it must be hard-expired;
//    if a future-expire SWR profile followed, it must at minimum be stale (never fresh).
export const valkeyNeverFreshWithPreInvalidationValue = () => {
  if (storedVal === -1 || storedVal === dbVersion) return true;
  const effNow = serverNow >= tagAt ? serverNow : tagAt;
  const isExpired =
    tagExpiredAt !== -1 &&
    tagExpiredAt <= effNow &&
    (tagExpiredAt > storedTs || (tagExpiredAt === storedTs && tagExpiredEpoch > storedEpoch));
  const isStale =
    tagStaleAt !== -1 &&
    (tagStaleAt > storedTs || (tagStaleAt === storedTs && tagStaleEpoch > storedEpoch));
  if (hardExpireActive) return isExpired;
  return isExpired || isStale;
};

// 2. Replica 2's preflighted local front never serves a hard-invalidated entry as fresh.
export const localFrontNeverServesHardExpired = () => !servedStaleAfterHardInvalidation;

// 3. Replica 2's local front respects future tagExpiresAt even without a manifest epoch bump.
export const localFrontHonorsFutureTagExpiry = () => !servedPastFutureTagExpiry;

// 4. Once a hard invalidation happened (dbVersion > 0), a no-expire SWR profile never
//    erases the stored tagExpiredAt watermark.
export const hardExpireWatermarkNeverLost = () => dbVersion === 0 || tagExpiredAt !== -1;

// 5. Monotonic manifest clock never decreases behind any stored entry timestamp or tag event.
export const manifestClockDominatesStoredAndTagAt = () =>
  (storedVal === -1 || manifestClock >= storedTs) && manifestClock >= tagAt;

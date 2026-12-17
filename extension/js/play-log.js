// Play-history capture - a durable, append-only, local record of what gets
// played on SoundCloud, gathered going forward for a year-end recap.
//
// See docs/decisions/005-play-history-capture.md. This rides the same player
// surface that feeds the progress bar and moments: capture is driven by the
// player's progress and play-state callbacks, not a separate observer.
//
// Durability mirrors moments (docs/decisions/002-moments-durability.md):
// - Validate shape on read; a non-array value is corruption, not first run
// - Write-ahead backup to scq-plays-prev before every persist
// - Surface persist failures via the onError callback (never a silent catch)
// - Serialize all writes via writeChain so sessions and checkpoints can't race
// - Schema-version every entry with _v
// - A long set is checkpointed while in progress so a killed tab can't lose it

const PLAYS_KEY = 'scq-plays';
const PLAYS_BACKUP_KEY = 'scq-plays-prev';
const HEALTH_KEY = 'scq-plays-health';
const SCHEMA_VERSION = 1;

// ── Tunables (change the threshold here) ─────────────────────
// A play is only recorded once the user has actually listened this long.
// 30s filters out a few-seconds skip; for a two-hour set it just means they
// genuinely started. This is the one knob for "what counts as a play".
const MIN_LISTENED_MS = 30 * 1000;
// Cap on the wall-clock gap counted between two progress ticks. Normal ticks
// are ~250ms apart; the clamp stops a stall or a missed pause from inflating
// listened time.
const MAX_TICK_GAP_MS = 3 * 1000;
// How often an in-progress (already-qualified) session rewrites its entry, so
// a killed tab loses at most this much of a long listen.
const CHECKPOINT_INTERVAL_MS = 20 * 1000;
// Throttle for persisting "last activity" into the health record.
const HEALTH_PERSIST_INTERVAL_MS = 60 * 1000;
// Watchdog: if the audio element is playing and advancing but no progress tick
// has reached us for this long, the capture pipeline is considered broken.
const LIVENESS_GAP_MS = 45 * 1000;

let plays = [];
let health = null;
let storageHealthy = true;
let onErrorCallback = null;
let onExternalChangeCallback = null;
let onHealthChangeCallback = null;
let writeChain = Promise.resolve();

// In-memory active session. Not persisted directly; it is materialized into the
// store as an entry once it qualifies, then checkpointed.
let active = null;
let lastProgressWall = 0;      // wall time of the last progress tick we received
let lastHealthPersistWall = 0; // throttle for health "last activity" writes
let watchPrevPositionMs = -1;  // previous audio position seen by the watchdog

function now() {
  return Date.now();
}

function reportError(msg) {
  console.error('[Sift plays]', msg);
  if (onErrorCallback) onErrorCallback(msg);
}

function isValidPlayArray(value) {
  return Array.isArray(value);
}

function trackKey(track) {
  if (!track) return null;
  // track_id is the stable identity; permalink is a fallback for odd items.
  return track.track_id != null ? `id:${track.track_id}` : `url:${track.permalink_url || ''}`;
}

export function initPlayLog({ onError, onExternalChange, onHealthChange } = {}) {
  onErrorCallback = onError || null;
  onExternalChangeCallback = onExternalChange || null;
  onHealthChangeCallback = onHealthChange || null;

  // Multi-tab sync: when another Sift tab writes the log, refresh our copy.
  // Same pattern as moments (docs/decisions/003 mitigation #5).
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[PLAYS_KEY]) {
      const newValue = changes[PLAYS_KEY].newValue;
      if (isValidPlayArray(newValue)) {
        plays = newValue;
        if (onExternalChangeCallback) onExternalChangeCallback();
      }
    }
    if (changes[HEALTH_KEY]) {
      const nv = changes[HEALTH_KEY].newValue;
      if (nv && typeof nv === 'object') {
        health = nv;
        if (onHealthChangeCallback) onHealthChangeCallback();
      }
    }
  });
}

export async function loadPlayLog() {
  let result;
  try {
    result = await chrome.storage.local.get([PLAYS_KEY, PLAYS_BACKUP_KEY, HEALTH_KEY]);
  } catch (err) {
    storageHealthy = false;
    plays = [];
    reportError(`Could not read play history. Capture is paused until you reload Sift.`);
    return plays;
  }

  const main = result[PLAYS_KEY];
  const backup = result[PLAYS_BACKUP_KEY];

  health = normalizeHealth(result[HEALTH_KEY]);

  // First run: nothing to load
  if (main === undefined && backup === undefined) {
    plays = [];
    return plays;
  }

  // Normal: main is a valid array
  if (isValidPlayArray(main)) {
    plays = main;
    return plays;
  }

  // Main corrupt or missing, backup valid: restore, lock writes
  if (isValidPlayArray(backup)) {
    plays = backup;
    storageHealthy = false;
    reportError(`Play history was unreadable. Restored ${backup.length} from backup. Capture is paused until you reload Sift.`);
    return plays;
  }

  // Both corrupt: trust nothing, refuse to write
  storageHealthy = false;
  plays = [];
  reportError(`Play history is corrupted in both primary and backup. Capture is paused until you reload Sift. Data may still be recoverable in chrome.storage.local.`);
  return plays;
}

function normalizeHealth(raw) {
  const base = {
    _v: SCHEMA_VERSION,
    startedTrackingAt: null,
    lastCapturedAt: null,
    lastActiveAt: null,
    totalCaptured: 0,
    observerBroken: false,
    brokenSince: null,
  };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...base, ...raw, _v: SCHEMA_VERSION };
  }
  return base;
}

// Persist the health record. Best-effort: a health write failing must not take
// down capture, but we still surface it so a broken signal isn't itself silent.
function persistHealth() {
  if (onHealthChangeCallback) onHealthChangeCallback();
  writeChain = writeChain
    .then(() => chrome.storage.local.set({ [HEALTH_KEY]: health }))
    .catch((err) => {
      reportError(`Could not save capture health. Reload Sift if the problem persists.`);
    });
  return writeChain;
}

// Read-modify-write the one entry for the active session (insert if new), with
// the moments write-ahead backup discipline. Only ever touches that one entry.
function commitActiveEntry() {
  if (!storageHealthy || !active) return Promise.resolve(false);

  const entry = buildEntry(active);
  // Optimistic in-memory update keeps reads and UI consistent.
  const idx = plays.findIndex((p) => p.id === entry.id);
  if (idx === -1) plays = [...plays, entry];
  else {
    const next = [...plays];
    next[idx] = entry;
    plays = next;
  }

  writeChain = writeChain
    .then(async () => {
      const current = await chrome.storage.local.get(PLAYS_KEY);
      if (isValidPlayArray(current[PLAYS_KEY])) {
        await chrome.storage.local.set({ [PLAYS_BACKUP_KEY]: current[PLAYS_KEY] });
      }
      await chrome.storage.local.set({ [PLAYS_KEY]: plays });
      return true;
    })
    .catch((err) => {
      reportError(`Failed to save a play to history. Reload Sift if this keeps happening.`);
      return false;
    });
  return writeChain;
}

function buildEntry(session) {
  return {
    _v: SCHEMA_VERSION,
    id: session.id,
    trackId: session.trackId,
    title: session.title,
    artist: session.artist,
    url: session.url,
    source: session.source,
    startedAt: session.startedAt,
    endedAt: new Date().toISOString(),
    listenedMs: Math.round(session.listenedMs),
    durationMs: session.durationMs,
    final: session.final === true,
  };
}

function beginSession(track, durationMs) {
  active = {
    id: crypto.randomUUID(),
    key: trackKey(track),
    trackId: track.track_id,
    title: track.title,
    artist: track.artist,
    url: track.permalink_url,
    source: track.source,
    startedAt: new Date().toISOString(),
    durationMs: durationMs || track.duration_ms || 0,
    listenedMs: 0,
    final: false,
    committed: false,
    lastCheckpointWall: 0,
  };
  if (!health.startedTrackingAt) {
    health.startedTrackingAt = active.startedAt;
    persistHealth();
  }
}

// Finalize the active session. If it qualified it is written as final; if it
// never reached the threshold it is dropped (a skip is not a play). Any entry
// already checkpointed to storage is flipped to final here.
function finalizeSession() {
  if (!active) return;
  const qualified = active.listenedMs >= MIN_LISTENED_MS;

  if (qualified) {
    active.final = true;
    if (!active.committed) {
      // Threshold reached but never checkpointed (short qualifying play).
      active.committed = true;
      health.totalCaptured = (health.totalCaptured || 0) + 1;
      health.lastCapturedAt = new Date().toISOString();
    } else {
      health.lastCapturedAt = new Date().toISOString();
    }
    commitActiveEntry();
    persistHealth();
    console.log('[Sift plays] captured', { listenedSec: Math.round(active.listenedMs / 1000) });
  }
  active = null;
  watchPrevPositionMs = -1;
}

// ── Signals from the player (via app.js) ─────────────────────

// A new, deliberate play began (track click, next/prev, moment jump, play from
// idle). Finalizes any prior session and starts a fresh one, so replays count.
export function notePlayStart(track, durationMs) {
  if (!track) return;
  finalizeSession();
  beginSession(track, durationMs);
  lastProgressWall = now();
}

// Progress tick while audio plays (~4/s). Primary capture driver. Also the
// self-healing path: if a tick arrives with no active session, or for a
// different track than the active one, it starts the right session.
export function noteProgress(track, positionMs, durationMs) {
  const t = now();
  lastProgressWall = t;

  if (!track) return;

  const key = trackKey(track);
  if (!active || active.key !== key) {
    finalizeSession();
    beginSession(track, durationMs);
    active.lastTickWall = t;
    maybePersistActivity(t);
    return;
  }

  if (durationMs > 0) active.durationMs = durationMs;

  if (active.lastTickWall != null) {
    const delta = t - active.lastTickWall;
    if (delta > 0) active.listenedMs += Math.min(delta, MAX_TICK_GAP_MS);
  }
  active.lastTickWall = t;

  // Qualify and checkpoint so a long listen survives a killed tab.
  if (!active.committed && active.listenedMs >= MIN_LISTENED_MS) {
    active.committed = true;
    health.totalCaptured = (health.totalCaptured || 0) + 1;
    health.lastCapturedAt = new Date().toISOString();
    active.lastCheckpointWall = t;
    commitActiveEntry();
    persistHealth();
    console.log('[Sift plays] capture started');
  } else if (active.committed && t - active.lastCheckpointWall >= CHECKPOINT_INTERVAL_MS) {
    active.lastCheckpointWall = t;
    health.lastCapturedAt = new Date().toISOString();
    commitActiveEntry();
    persistHealth();
  }

  maybePersistActivity(t);

  // Any progress clears a prior broken flag: the pipeline is delivering again.
  if (health.observerBroken) {
    health.observerBroken = false;
    health.brokenSince = null;
    persistHealth();
  }
}

// Record that playback is alive. Throttled: the "last activity" floor only
// needs minute resolution, and the menu indicator does not need per-tick redraws.
function maybePersistActivity(t) {
  health.lastActiveAt = new Date().toISOString();
  if (t - lastHealthPersistWall >= HEALTH_PERSIST_INTERVAL_MS) {
    lastHealthPersistWall = t;
    persistHealth();
  }
}

// Play/pause toggled. On pause we stop counting without ending the session, so
// pause then resume stays one play.
export function notePlayState(playing) {
  if (!active) return;
  if (!playing) {
    active.lastTickWall = null; // next tick after resume won't count the gap
  }
}

// The track played to its end. Finalize promptly (don't wait for the next
// track's first tick, which may never come for the last item in the queue).
export function noteEnded() {
  finalizeSession();
}

// Tab is closing. Best-effort final write; checkpoints already protect long
// listens, so at most CHECKPOINT_INTERVAL_MS of a set can be lost here.
export function finalizeActiveSession() {
  finalizeSession();
}

// ── Liveness watchdog (outside the progress pipeline) ────────
//
// snapshot = { hasSource, paused, positionMs } read directly from the <audio>
// element by the player. If audio is clearly playing and advancing but no
// progress tick has reached us, the capture pipeline is broken and we say so.
export function checkLiveness(snapshot) {
  const t = now();
  const s = snapshot || {};

  const advancing = s.positionMs != null && s.positionMs !== watchPrevPositionMs;
  const playingNow = s.hasSource && !s.paused && advancing;
  watchPrevPositionMs = s.positionMs != null ? s.positionMs : watchPrevPositionMs;

  if (!playingNow) return;

  const sincePipeline = t - lastProgressWall;
  if (sincePipeline > LIVENESS_GAP_MS) {
    if (!health.observerBroken) {
      health.observerBroken = true;
      health.brokenSince = new Date().toISOString();
      persistHealth();
      reportError('Play capture stopped responding. Reload Sift so your listening keeps getting recorded.');
      console.error('[Sift plays] observer liveness check failed');
    }
  } else {
    // Audio is advancing and the pipeline is fresh: healthy heartbeat.
    health.lastActiveAt = new Date().toISOString();
    if (t - lastHealthPersistWall >= HEALTH_PERSIST_INTERVAL_MS) {
      lastHealthPersistWall = t;
      persistHealth();
    }
  }
}

// ── Reads ────────────────────────────────────────────────────

export function getPlayHealth() {
  return health;
}

// Self-describing, lossless export envelope. Mirrors the moments export shape
// in docs/decisions/002-moments-durability.md (Tier 2).
export function buildPlaysExport(extensionVersion) {
  return {
    format: 'sift-plays-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    extensionVersion: extensionVersion || '',
    playCount: plays.length,
    plays,
  };
}

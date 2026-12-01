// scripts/report.mjs
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readSnapshot, listSnapshotsByMtime } from './lib/snapshot.mjs';
import { snapshotDir, snapshotFileName, resolveSessionId } from './lib/config-dir.mjs';
import { lastAssistantUsage, countCompactions } from './lib/transcript.mjs';
import { usedTokens, percentage, headroom, effectiveWindow, numOrNull } from './lib/token-math.mjs';
import { formatDuration, clockHM } from './lib/time.mjs';

function isProviderModel(id, env = process.env) {
  const s = String(id ?? '').toLowerCase();
  if (s.includes('anthropic.claude-')) return true; // Bedrock model ids
  if (s.includes('@')) return true; // Vertex uses '@' as version separator
  return env?.CLAUDE_CODE_USE_BEDROCK === '1' || env?.CLAUDE_CODE_USE_VERTEX === '1';
}

export function resolveReport({
  now,
  sessionId = null,
  snapshotDir: dir,
  deps = fs,
  env = process.env,
}) {
  // 1. Prefer THIS session's own keyed snapshot; else the newest in the dir.
  let read = null;
  let identified = false;
  if (sessionId && dir) {
    read = readSnapshot(path.join(dir, snapshotFileName(sessionId)), { now, deps });
    if (read) identified = true;
  }
  if (!read && dir) {
    // Try snapshots newest-first, stopping at the first that PARSES (fresh or stale —
    // both return non-null). A corrupt / cross-version / zero-byte newest file is skipped
    // so it can't mask a valid older snapshot and wrongly report the user as not set up
    // (I1). If none parse, `read` stays null → the honest not-set-up state.
    for (const candidate of listSnapshotsByMtime(dir, { deps })) {
      read = readSnapshot(candidate, { now, deps });
      if (read) break;
    }
  }

  // 2. Fresh snapshot → collector state.
  if (read && read.fresh) {
    const s = read.snapshot;
    // `compactions` is intentionally counted at REPORT time, not read from the snapshot:
    // it is a monotonic tally the report can always obtain current (a boundary count
    // needs no window to interpret), so unlike context/rate_limits/cost it is never
    // snapshot-stale. It can therefore be fresher than the other fields — a compaction
    // landing after capture bumps the count while context still shows the pre-capture
    // value; only context carries snapshot_age_seconds. This is by design, not drift.
    // No transcript_path (degenerate/malformed stdin) → the count is unobservable, same as
    // an unreadable transcript: null, not a fabricated 0. Honors the facts-only contract.
    const compactions = s.transcript_path ? countCompactions(s.transcript_path, deps) : null;
    let rateLimitsStatus = 'available';
    if (!s.rate_limits)
      rateLimitsStatus = isProviderModel(s.model?.id, env)
        ? 'unavailable_provider'
        : 'unavailable_plan';
    return {
      source: 'collector',
      model: s.model ?? {},
      context: s.context ?? null,
      rateLimits: s.rate_limits ?? null,
      rateLimitsStatus,
      cost: numOrNull(s.cost?.total_cost_usd),
      compactions,
      sessionSelection: identified ? 'session_id' : 'unverified-snapshot',
      snapshotAgeSeconds: read.ageSeconds,
      setupRequired: false,
      ...firstOf(s),
    };
  }

  // 3. NO snapshot has EVER been written → not-set-up. Skip ALL transcript I/O: the
  //    compaction count is unknown (null, not 0), and no window is ever inferred.
  if (!read) {
    return {
      source: 'unavailable',
      model: {},
      context: null,
      rateLimits: null,
      rateLimitsStatus: 'unavailable_collector',
      cost: null,
      compactions: null,
      sessionSelection: null,
      snapshotAgeSeconds: null,
      setupRequired: true,
    };
  }

  // 4. A snapshot exists but is STALE (collector idle). It still carries the real
  //    window size and its age; we must never tell an already-set-up user to run setup.
  const staleSnapshot = read.snapshot;
  const staleAge = read.ageSeconds;
  const knownWindow = numOrNull(staleSnapshot?.context?.window_size);
  // Provenance follows whether the snapshot is THIS session's own keyed file (identified)
  // or the newest-in-dir fallback — exactly as the fresh branch (:47) labels it.
  const sessionSelection = identified ? 'session_id' : 'unverified-snapshot';

  // Size usage and count compactions from the snapshot's OWN transcript_path (as the
  // fresh branch does at :36) — NOT a separately-resolved transcript. This keeps the
  // window (from the snapshot) and the usage/compactions (from the transcript) describing
  // the SAME session. Pairing THIS session's transcript usage with a foreign newest
  // snapshot's window produced a used_percentage that could be several-fold wrong while
  // still stamped session_id (C1); reading the snapshot's own transcript removes the
  // cross-session read at its source, so the label honestly covers every number.
  const staleTranscript = staleSnapshot?.transcript_path ?? null;
  const compactions = staleTranscript ? countCompactions(staleTranscript, deps) : null;

  // Read the transcript's latest usage ONLY when the snapshot supplied a real window
  // to size it against (§2.1). Without a real window we never infer — we fall back to
  // the snapshot's own context field below.
  const usage =
    knownWindow > 0 && staleTranscript ? lastAssistantUsage(staleTranscript, deps) : null;

  if (usage) {
    const used = usedTokens(usage);
    return {
      source: 'transcript',
      model: { id: usage.model_id ?? '', display_name: '' },
      context: {
        window_size: knownWindow,
        used_tokens: used,
        used_percentage: percentage(used, knownWindow),
        input_tokens: usage.input_tokens,
        cache_read_tokens: usage.cache_read_input_tokens,
        cache_creation_tokens: usage.cache_creation_input_tokens,
        output_tokens: usage.output_tokens,
        // Settings-derived, like window_size: carried over from the stale snapshot.
        auto_compact_window: numOrNull(staleSnapshot?.context?.auto_compact_window),
        auto_compact_window_source: staleSnapshot?.context?.auto_compact_window_source ?? null,
      },
      rateLimits: null,
      rateLimitsStatus: 'unavailable_stale',
      cost: null,
      compactions,
      sessionSelection,
      snapshotAgeSeconds: staleAge,
      setupRequired: false,
      ...firstOf(staleSnapshot),
    };
  }

  // Transcript yielded no usage: fall back to the stale snapshot's OWN context field
  // (it already carries the real window). Provenance is `collector` — the numbers come
  // from the snapshot — distinguished from a live reading only by unavailable_stale +
  // the reported age.
  return {
    source: 'collector',
    model: staleSnapshot?.model ?? {},
    context: staleSnapshot?.context ?? null,
    rateLimits: null,
    rateLimitsStatus: 'unavailable_stale',
    cost: null,
    compactions,
    sessionSelection,
    snapshotAgeSeconds: staleAge,
    setupRequired: false,
    ...firstOf(staleSnapshot),
  };
}

// The session's first rate-limit reading, a past fact: passed through as stored, in the
// stale states too (it does not age).
function firstOf(s) {
  return { firstRateLimits: s?.first_rate_limits ?? null, firstAt: s?.first_at ?? null };
}

const COLD_START_HUMAN = `ctx-meter — collector not configured

No resource facts are available for this session yet: the usage collector
has not recorded a snapshot, so there is nothing to measure.

To enable reporting — context %, 5-hour / 7-day usage, session cost, and
compaction count — run:

    /ctx-meter:setup

That wires a statusline helper which captures the figures Claude Code sends
only to the statusline. Once it has run, this report returns live numbers.`;

function modelName(model) {
  return model?.display_name || model?.id || 'unknown';
}
function kt(n) {
  if (n == null) return '—';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

// Reset countdowns are rounded to the nearest MINUTE (not second): the human block
// only ever prints minute resolution (via formatDuration), and second-level jitter
// (e.g. "5396s" vs "5400s" depending on the exact instant the report runs) would
// make the JSON value tell a different, more precise story than the prose next to
// it. Rounding both from one shared value keeps them consistent.
function resetsInSeconds(resetsAt, now) {
  const ms = resetsAt ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(ms)) return null;
  const minutes = Math.round((ms - now) / 60_000);
  return Math.max(0, minutes * 60);
}

function windowJson(w, now) {
  if (!w) return null;
  return {
    used_percentage: w.used_percentage ?? null,
    resets_at: w.resets_at ?? null,
    resets_in_seconds: resetsInSeconds(w.resets_at, now),
  };
}

// The configured auto-compact window is reported raw; usage and headroom are measured
// against the window Claude Code actually applies (capped at the model's window).
function autoCompactJson(c) {
  const acw = numOrNull(c?.auto_compact_window);
  if (acw == null) {
    return {
      auto_compact_window: null,
      auto_compact_window_source: null,
      auto_compact_used_percentage: null,
      auto_compact_headroom_tokens: null,
    };
  }
  const eff = effectiveWindow(c.window_size, acw);
  return {
    auto_compact_window: acw,
    auto_compact_window_source: c.auto_compact_window_source ?? null,
    auto_compact_used_percentage: percentage(c.used_tokens, eff),
    auto_compact_headroom_tokens: headroom(c.used_tokens, eff),
  };
}

const AUTO_COMPACT_SOURCE_LABEL = {
  env: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  local: 'local settings',
  project: 'project settings',
  user: 'user settings',
};

function buildJson(r, now) {
  const c = r.context;
  const context = c
    ? {
        used_percentage: c.used_percentage,
        used_tokens: c.used_tokens,
        window_size: c.window_size,
        headroom_tokens: headroom(c.used_tokens, c.window_size),
        input_tokens: c.input_tokens,
        cache_read_tokens: c.cache_read_tokens,
        cache_creation_tokens: c.cache_creation_tokens,
        output_tokens: c.output_tokens,
        ...autoCompactJson(c),
      }
    : {
        used_percentage: null,
        used_tokens: null,
        window_size: null,
        headroom_tokens: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
        ...autoCompactJson(null),
      };
  const json = {
    model: r.model ?? {},
    context,
    rate_limits: {
      five_hour: r.rateLimits ? windowJson(r.rateLimits.five_hour, now) : null,
      seven_day: r.rateLimits ? windowJson(r.rateLimits.seven_day, now) : null,
    },
    cost_usd: r.cost,
    compactions: r.compactions,
    source: r.source,
    rate_limits_status: r.rateLimitsStatus,
    setup_required: !!r.setupRequired,
    snapshot_age_seconds: r.snapshotAgeSeconds,
    first_rate_limits: r.firstRateLimits ?? null,
    first_at: r.firstAt ?? null,
    generated_at: new Date(now).toISOString(),
  };
  if (r.sessionSelection) json.session_selection = r.sessionSelection;
  return json;
}

function rlLine(label, r, w, now) {
  if (r.rateLimitsStatus === 'available' && w && w.used_percentage != null) {
    const secs = resetsInSeconds(w.resets_at, now);
    let when = '';
    if (secs != null) {
      const ms = Date.parse(w.resets_at);
      const dur = formatDuration(secs);
      const withinDay = ms - now < 24 * 3600 * 1000;
      when = ` · resets in ${dur}${withinDay ? ` (at ${clockHM(new Date(ms))})` : ''}`;
    }
    return `${label}: ${w.used_percentage}% used${when}`;
  }
  // Status is available but THIS window wasn't reported (null window, or a window with
  // no used_percentage). The collector is running, so don't tell the user to enable it.
  if (r.rateLimitsStatus === 'available') {
    return `${label}: unavailable — not reported for this window`;
  }
  switch (r.rateLimitsStatus) {
    case 'unavailable_plan':
      return `${label}: unavailable — no subscription usage reported (API-key account, or before the first Pro/Max response)`;
    case 'unavailable_provider':
      return `${label}: unavailable — subscription usage not reported on this provider (Bedrock/Vertex)`;
    case 'unavailable_stale':
      return `${label}: unavailable — last collector reading ${r.snapshotAgeSeconds}s ago (idle; send a message to refresh)`;
    default:
      return `${label}: unavailable — enable the collector with /ctx-meter:setup`;
  }
}

function sessionNote(r) {
  if (r.sessionSelection === 'unverified-snapshot')
    return ' · session: unverified (newest snapshot)';
  return '';
}

function sourceLine(r) {
  if (r.source === 'collector') {
    const stale = r.rateLimitsStatus === 'unavailable_stale' ? ' (stale)' : '';
    return `Source: collector · snapshot ${r.snapshotAgeSeconds}s old${stale}${sessionNote(r)}`;
  }
  if (r.source === 'transcript') {
    const age =
      r.snapshotAgeSeconds != null ? ` · snapshot ${r.snapshotAgeSeconds}s old (stale)` : '';
    // The transcript branch always stamps session_id or unverified-snapshot (report.mjs
    // resolves sessionSelection from `identified`), so these two cases are exhaustive.
    const sess =
      r.sessionSelection === 'session_id' ? 'this session' : 'unverified (newest snapshot)';
    return `Source: transcript fallback · context only · window from snapshot${age} · session: ${sess}`;
  }
  return 'Source: unavailable';
}

function buildHuman(r, now) {
  if (r.setupRequired) return COLD_START_HUMAN;
  const lines = [`ctx-meter — ${modelName(r.model)}`];
  const c = r.context;
  if (c && c.used_percentage == null) {
    lines.push('Context: unavailable — window size not reported yet');
  } else if (c) {
    let line = `Context: ${c.used_percentage}% used · ${kt(c.used_tokens)} / ${kt(c.window_size)} tokens · ${kt(headroom(c.used_tokens, c.window_size))} headroom`;
    const ac = autoCompactJson(c);
    if (ac.auto_compact_window != null) {
      const label = AUTO_COMPACT_SOURCE_LABEL[ac.auto_compact_window_source];
      line += ` · auto-compact window ${kt(ac.auto_compact_window)}${label ? ` (${label})` : ''} · ${ac.auto_compact_used_percentage}% used · ${kt(ac.auto_compact_headroom_tokens)} headroom`;
    }
    lines.push(line);
  } else {
    lines.push(
      'Context: unavailable — no measurement yet (no assistant turn recorded, collector off)',
    );
  }
  lines.push(rlLine('Session (5h)', r, r.rateLimits?.five_hour, now));
  lines.push(rlLine('Weekly (7d)', r, r.rateLimits?.seven_day, now));
  lines.push(
    `Cost: ${r.cost != null ? `$${r.cost.toFixed(2)}` : 'unavailable'} · Compactions: ${r.compactions ?? 'unavailable'}`,
  );
  const first = firstLine(r);
  if (first) lines.push(first);
  lines.push(sourceLine(r));
  return lines.join('\n');
}

// "First reading: 5h 12% · 7d 58% at 2026-07-07 09:15" (local time), or null.
function firstLine(r) {
  const f = r.firstRateLimits;
  const ms = Date.parse(r.firstAt ?? '');
  if (!f || !Number.isFinite(ms)) return null;
  const pct = (w) => (w?.used_percentage == null ? 'n/a' : `${w.used_percentage}%`);
  const d = new Date(ms);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `First reading: 5h ${pct(f.five_hour)} · 7d ${pct(f.seven_day)} at ${day} ${clockHM(d)}`;
}

// Compact duration for the brief form: 3d17h, 4h48m, 12m.
function shortDuration(totalSeconds) {
  const m = Math.floor(totalSeconds / 60);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${m % 60}m`;
  return `${m}m`;
}

function briefWindow(label, r, w, now) {
  if (r.rateLimitsStatus !== 'available' || !w || w.used_percentage == null) return `${label} n/a`;
  let out = `${label} ${w.used_percentage}%`;
  const secs = resetsInSeconds(w.resets_at, now);
  if (secs != null) {
    const ms = Date.parse(w.resets_at);
    const dur = shortDuration(secs);
    out +=
      ms - now < 24 * 3600 * 1000 ? ` reset ${clockHM(new Date(ms))} (${dur})` : ` reset ${dur}`;
  }
  return out;
}

// At most three lines: the figures, the provenance, and (only when something is missing)
// one fact line. Same facts as the JSON block, no labels or recommendations.
function buildBrief(r, now) {
  const c = r.context;
  const ctx =
    c && c.used_percentage != null
      ? `ctx ${c.used_percentage}% ${kt(c.used_tokens)}/${kt(c.window_size)}`
      : 'ctx n/a';
  const line1 = [
    ctx,
    briefWindow('5h', r, r.rateLimits?.five_hour, now),
    briefWindow('7d', r, r.rateLimits?.seven_day, now),
    r.cost != null ? `$${r.cost.toFixed(2)}` : 'cost n/a',
    `compactions ${r.compactions ?? 'n/a'}`,
  ].join(' · ');
  const line2 = [`source=${r.source}`];
  if (r.snapshotAgeSeconds != null) line2.push(`age=${r.snapshotAgeSeconds}s`);
  line2.push(`limits=${r.rateLimitsStatus}`);
  if (r.sessionSelection) line2.push(`session=${r.sessionSelection}`);
  const lines = [line1, line2.join(' ')];
  if (r.setupRequired) {
    lines.push('setup_required=true (no collector snapshot has been written; /ctx-meter:setup)');
  } else if (r.rateLimitsStatus === 'unavailable_stale') {
    lines.push(
      `stale: last collector reading ${r.snapshotAgeSeconds}s ago; 5h, 7d and cost unavailable`,
    );
  } else if (r.rateLimitsStatus !== 'available') {
    lines.push('5h and 7d unavailable: no subscription usage reported');
  }
  return lines.join('\n');
}

export function assembleReport(r, now) {
  return { human: buildHuman(r, now), json: buildJson(r, now), brief: buildBrief(r, now) };
}

export const FORMATS = ['brief', 'human', 'json', 'both'];

export function renderReport(r, now, format = 'both') {
  const { human, json, brief } = assembleReport(r, now);
  const block = `\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\`\n`;
  switch (format) {
    case 'brief':
      return `${brief}\n`;
    case 'human':
      return `${human}\n`;
    case 'json':
      return block;
    default:
      return `${human}\n\n${block}`;
  }
}

export function parseFormat(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = a === '--format' ? argv[i + 1] : a.startsWith('--format=') ? a.slice(9) : undefined;
    if (v !== undefined) return FORMATS.includes(v) ? v : 'both';
  }
  return 'both';
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  const now = Date.now();
  const sessionId = resolveSessionId({ argv: process.argv, env: process.env });
  const resolution = resolveReport({
    now,
    sessionId,
    snapshotDir: snapshotDir(process.env),
    deps: fs,
    env: process.env,
  });
  process.stdout.write(renderReport(resolution, now, parseFormat(process.argv.slice(2))));
}

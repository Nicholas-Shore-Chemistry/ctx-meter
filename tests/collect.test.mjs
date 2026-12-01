import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { buildSnapshot, compactLine, runCli } from '../plugins/ctx-meter/scripts/collect.mjs';

const stdin = {
  model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
  context_window: {
    context_window_size: 200000,
    used_percentage: 46,
    current_usage: {
      input_tokens: 1200,
      cache_read_input_tokens: 88000,
      cache_creation_input_tokens: 2800,
      output_tokens: 0,
    },
  },
  cost: { total_cost_usd: 0.42 },
  rate_limits: {
    five_hour: { used_percentage: 25, resets_at: 1751898600 },
    seven_day: { used_percentage: 61, resets_at: 1752166800 },
  },
  transcript_path: '/Users/x/session.jsonl',
};

test('buildSnapshot maps stdin, prefers native %, converts epoch seconds', () => {
  const s = buildSnapshot(stdin, 1751895000000);
  assert.equal(s.context.window_size, 200000);
  assert.equal(s.context.used_tokens, 92000);
  assert.equal(s.context.used_percentage, 46);
  assert.equal(s.rate_limits.five_hour.used_percentage, 25);
  assert.equal(s.rate_limits.five_hour.resets_at, new Date(1751898600000).toISOString());
  assert.equal(s.cost.total_cost_usd, 0.42);
  assert.equal(s.transcript_path, '/Users/x/session.jsonl');
});

test('buildSnapshot computes % when native absent, and nulls rate_limits when absent', () => {
  const s = buildSnapshot(
    { context_window: { context_window_size: 200000, current_usage: { input_tokens: 100000 } } },
    0,
  );
  assert.equal(s.context.used_percentage, 50);
  assert.equal(s.rate_limits, null);
});

test('buildSnapshot treats native used_percentage=0 as unpopulated and computes from tokens', () => {
  const s = buildSnapshot(
    {
      context_window: {
        context_window_size: 200000,
        used_percentage: 0,
        current_usage: {
          input_tokens: 1200,
          cache_read_input_tokens: 88000,
          cache_creation_input_tokens: 2800,
        },
      },
    },
    0,
  );
  assert.equal(s.context.used_percentage, 46); // 92000 / 200000, not the literal 0
});

// 1h 49m before the fixture's five_hour reset; seven_day is then 3d 4h away.
const NOW = 1751898600000 - 109 * 60_000;

test('compactLine shows tokens, percentage and reset countdowns', () => {
  assert.equal(
    compactLine(buildSnapshot(stdin, 0), NOW),
    'Context 92k/200k 46% · 5h 25% 1h 49m · 7d 61% 3d 4h',
  );
});

test('compactLine on a fresh session', () => {
  assert.equal(
    compactLine(buildSnapshot({ context_window: { context_window_size: 1000000 } }, 0), 0),
    'Context 0/1M 0%',
  );
});

test('compactLine without a window size', () => {
  const s = buildSnapshot({ context_window: { current_usage: { input_tokens: 83709 } } }, 0);
  assert.equal(compactLine(s, 0), 'Context 84k');
});

test('compactLine countdown never goes negative', () => {
  const s = buildSnapshot(stdin, 0);
  assert.match(compactLine(s, 1751898600000 + 10 * 60_000), / · 5h 25% <1m · /);
});

test('compactLine omits the countdown when resets_at is null', () => {
  const s = buildSnapshot(
    {
      ...stdin,
      rate_limits: { five_hour: { used_percentage: 25 }, seven_day: stdin.rate_limits.seven_day },
    },
    0,
  );
  assert.match(compactLine(s, NOW), / · 5h 25% · 7d 61% 3d 4h$/);
});

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

test('golden: real statusline stdin maps without losing fields', () => {
  const raw = JSON.parse(readFileSync(path.join(here, 'fixtures', 'real-stdin.json'), 'utf8'));
  const s = buildSnapshot(raw, 0);
  assert.equal(typeof s.context.window_size, 'number');
  assert.ok(s.context.used_percentage === null || typeof s.context.used_percentage === 'number');
  // If this capture carried rate_limits, they must survive mapping as ISO resets.
  if (raw.rate_limits?.five_hour) {
    assert.ok(s.rate_limits, 'rate_limits in stdin must map to a non-null snapshot block');
    assert.match(s.rate_limits.five_hour.resets_at ?? '', /^\d{4}-\d\d-\d\dT/);
  }
});

test('buildSnapshot records the stdin session id (for keying + provenance)', () => {
  assert.equal(buildSnapshot({ session_id: 'sid-1', context_window: {} }, 0).session_id, 'sid-1');
  assert.equal(buildSnapshot({ context_window: {} }, 0).session_id, null);
});

test('runCli writes a session-keyed snapshot so concurrent sessions never share a file', async () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-run-'));
  const raw = JSON.stringify({
    session_id: 'sid-xyz',
    context_window: { context_window_size: 200000, current_usage: { input_tokens: 100000 } },
  });
  await runCli({
    argv: ['node', 'collect', '--silent'],
    now: 0,
    readInput: async () => raw,
    env: { CLAUDE_CONFIG_DIR: cfg },
  });
  const p = path.join(cfg, 'ctx-meter', 'snapshot-sid-xyz.json');
  assert.ok(fs.existsSync(p), 'snapshot written to the session-keyed path');
  const snap = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(snap.session_id, 'sid-xyz');
  assert.equal(snap.context.used_percentage, 50);
});

test('runCli statusline carries no marker when the snapshot persists', async () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ok-'));
  const raw = JSON.stringify({
    session_id: 'sid-ok',
    context_window: { context_window_size: 200000, current_usage: { input_tokens: 100000 } },
  });
  let out = '';
  await runCli({
    argv: ['node', 'collect'],
    now: 0,
    readInput: async () => raw,
    env: { CLAUDE_CONFIG_DIR: cfg },
    write: (s) => {
      out += s;
    },
  });
  assert.equal(out.trim(), 'Context 100k/200k 50%');
  assert.doesNotMatch(out, /snapshot not saved/);
});

test('runCli flags a genuine write failure in the statusline (S1 discovery path)', async () => {
  // A read-only/full FS: every write throws and nothing durable is persisted. existsSync
  // returns true here (a stale snapshot from a prior run sits on disk) — the masking case
  // an existence check would misread as healthy — so the marker must be driven by the
  // write result, not the file's presence.
  const failingDeps = {
    existsSync: () => true,
    statSync: () => {
      throw new Error('nope');
    },
    readFileSync: () => {
      throw new Error('nope');
    },
    mkdirSync: () => {},
    chmodSync: () => {},
    writeFileSync: () => {
      throw new Error('EROFS: read-only file system');
    },
    renameSync: () => {},
    unlinkSync: () => {},
  };
  const raw = JSON.stringify({
    session_id: 'sid-fail',
    context_window: { context_window_size: 200000, current_usage: { input_tokens: 100000 } },
  });
  let out = '';
  await runCli({
    argv: ['node', 'collect'],
    now: 0,
    readInput: async () => raw,
    env: { CLAUDE_CONFIG_DIR: os.tmpdir() },
    deps: failingDeps,
    write: (s) => {
      out += s;
    },
  });
  assert.match(out, /^Context 100k\/200k 50% · snapshot not saved$/m);
});

const stdin1m = {
  ...stdin,
  context_window: { ...stdin.context_window, context_window_size: 1000000, used_percentage: 9 },
};

test('buildSnapshot stores the auto-compact window next to the model window', () => {
  const s = buildSnapshot(stdin1m, 0, { tokens: 400000, source: 'user' });
  assert.equal(s.context.auto_compact_window, 400000);
  assert.equal(s.context.auto_compact_window_source, 'user');
  assert.equal(s.context.window_size, 1000000);
  assert.equal(s.context.used_percentage, 9);
  const plain = buildSnapshot(stdin1m, 0);
  assert.equal(plain.context.auto_compact_window, null);
  assert.equal(plain.context.auto_compact_window_source, null);
});

test('compactLine adds tokens against the auto-compact window', () => {
  const s = buildSnapshot(stdin1m, 0, { tokens: 400000, source: 'user' });
  assert.equal(
    compactLine(s, NOW),
    'Context 92k/1M 9% · 92k/400k 23% · 5h 25% 1h 49m · 7d 61% 3d 4h',
  );
  assert.equal(
    compactLine(buildSnapshot(stdin1m, 0), NOW),
    'Context 92k/1M 9% · 5h 25% 1h 49m · 7d 61% 3d 4h',
  );
});

test('compactLine caps the auto-compact window at the model window', () => {
  const s = buildSnapshot(stdin, 0, { tokens: 400000, source: 'user' });
  assert.match(compactLine(s, NOW), /^Context 92k\/200k 46% · 92k\/200k 46% · /);
});

test('runCli reads the auto-compact window from the config dir settings', async () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-acw-'));
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ autoCompactWindow: 400000 }));
  const raw = JSON.stringify({
    session_id: 'sid-acw',
    context_window: { context_window_size: 1000000, current_usage: { input_tokens: 100000 } },
  });
  await runCli({
    argv: ['node', 'collect', '--silent'],
    now: 0,
    readInput: async () => raw,
    env: { CLAUDE_CONFIG_DIR: cfg },
  });
  const snap = JSON.parse(
    fs.readFileSync(path.join(cfg, 'ctx-meter', 'snapshot-sid-acw.json'), 'utf8'),
  );
  assert.equal(snap.context.auto_compact_window, 400000);
  assert.equal(snap.context.auto_compact_window_source, 'user');
});

// S1: the first rate-limit reading this session's collector saw is kept as a raw fact.
test('buildSnapshot sets first_rate_limits and first_at on the first reading', () => {
  const s = buildSnapshot({ ...stdin, session_id: 'sid-f' }, 1751895000000);
  assert.deepEqual(s.first_rate_limits, s.rate_limits);
  assert.equal(s.first_at, new Date(1751895000000).toISOString());
});

test('buildSnapshot keeps the previous first reading of the same session', () => {
  const first = buildSnapshot({ ...stdin, session_id: 'sid-f' }, 1000);
  const later = {
    ...stdin,
    session_id: 'sid-f',
    rate_limits: {
      five_hour: { used_percentage: 40, resets_at: 1751898600 },
      seven_day: { used_percentage: 70, resets_at: 1752166800 },
    },
  };
  const s = buildSnapshot(later, 2000, undefined, first);
  assert.equal(s.rate_limits.five_hour.used_percentage, 40);
  assert.equal(s.first_rate_limits.five_hour.used_percentage, 25);
  assert.equal(s.first_rate_limits.seven_day.used_percentage, 61);
  assert.equal(s.first_at, new Date(1000).toISOString());
});

test('buildSnapshot waits for the first reading that has rate_limits (API key, early ticks)', () => {
  const bare = { session_id: 'sid-k', context_window: {} };
  const s1 = buildSnapshot(bare, 1000);
  assert.equal(s1.first_rate_limits, null);
  assert.equal(s1.first_at, null);
  const s2 = buildSnapshot(bare, 2000, undefined, s1);
  assert.equal(s2.first_rate_limits, null);
  const s3 = buildSnapshot({ ...stdin, session_id: 'sid-k' }, 3000, undefined, s2);
  assert.equal(s3.first_rate_limits.five_hour.used_percentage, 25);
  assert.equal(s3.first_at, new Date(3000).toISOString());
});

test('buildSnapshot never carries a first reading across sessions', () => {
  const other = buildSnapshot({ ...stdin, session_id: 'sid-a' }, 1000);
  const s = buildSnapshot({ ...stdin, session_id: 'sid-b' }, 2000, undefined, other);
  assert.equal(s.first_at, new Date(2000).toISOString());
  // No session id: the shared 'unknown' file must not hand one session's reading to another.
  const noId = buildSnapshot({ ...stdin }, 3000, undefined, buildSnapshot({ ...stdin }, 1000));
  assert.equal(noId.first_at, new Date(3000).toISOString());
});

test('runCli carries the first reading over later writes of the same session', async () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-first-'));
  const tick = async (now, five) =>
    runCli({
      argv: ['node', 'collect', '--silent'],
      now,
      readInput: async () =>
        JSON.stringify({
          ...stdin,
          session_id: 'sid-first',
          rate_limits: { ...stdin.rate_limits, five_hour: { used_percentage: five, resets_at: 1 } },
        }),
      env: { CLAUDE_CONFIG_DIR: cfg },
    });
  await tick(0, 10);
  await tick(60_000, 30); // past the write throttle, content changed
  const snap = JSON.parse(
    fs.readFileSync(path.join(cfg, 'ctx-meter', 'snapshot-sid-first.json'), 'utf8'),
  );
  assert.equal(snap.rate_limits.five_hour.used_percentage, 30);
  assert.equal(snap.first_rate_limits.five_hour.used_percentage, 10);
  assert.equal(snap.first_at, new Date(0).toISOString());
});

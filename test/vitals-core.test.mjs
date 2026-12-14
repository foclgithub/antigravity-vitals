import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  AggregateScanner,
  VitalsTracker,
  analyzeConversation,
  classifyModel,
  decodeGenMetadataBlob,
  findAppDataDirs,
  getLocalDateKey,
  getLocalLastWeekRange,
  getLocalWeekStartMs,
  parseTranscriptLines,
} from '../sidecars/vitals/vitals-core.mjs';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const __testDir = dirname(fileURLToPath(import.meta.url));

test('calculates exact tok/s when PLANNER_RESPONSE is followed by GENERIC tool step', () => {
  const lines = [
    JSON.stringify({
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-15T00:00:00Z',
      content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:00:00Z',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 539,
      tool_calls: [{ name: 'run_command' }],
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-15T00:00:10Z',
      content: 'Created At: 2026-11-15T00:00:10Z\nCompleted At: 2026-11-15T00:00:12Z',
    }),
    JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:00:12Z',
      input_tokens: 1500,
      cache_read_tokens: 9500,
      output_tokens: 1007,
      tool_calls: [{ name: 'read_file' }],
    }),
    JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-15T00:00:29Z',
      content: 'Created At: 2026-11-15T00:00:29Z\nCompleted At: 2026-11-15T00:00:30Z',
    }),
  ].join('\n');

  const res = analyzeConversation(lines, {
    conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    nowMs: Date.parse('2026-11-15T00:10:00Z'),
  });

  assert.equal(res.titlePreview, 'Hello');
  assert.equal(res.recentPlannerSteps.length, 2);
  assert.equal(res.recentPlannerSteps[0].durationSec, 10);
  assert.equal(res.recentPlannerSteps[0].tokPerSec, 53.9);
  assert.equal(res.recentPlannerSteps[1].durationSec, 17);
  assert.equal(res.recentPlannerSteps[1].tokPerSec, 59.2);
  assert.equal(res.lastTokPerSec, 59.2);
  assert.equal(res.totals.avgTokPerSec, 57.3); // (539+1007)/27 = 57.259 -> 57.3
});

test('turn-ending PLANNER_RESPONSE uses stepFinishTimes/fileMtimeMs and never subtracts USER_INPUT idle time', () => {
  const lines = [
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:00:00Z',
      input_tokens: 500,
      cache_read_tokens: 4500,
      output_tokens: 400,
    }),
    // User replied 1 hour later
    JSON.stringify({
      step_index: 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-15T01:00:00Z',
      content: 'Next turn',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T01:00:00Z',
      input_tokens: 600,
      cache_read_tokens: 5400,
      output_tokens: 500,
    }),
  ].join('\n');

  const finishMap = new Map();
  const tailMtime = Date.parse('2026-11-15T01:00:10Z');
  const res = analyzeConversation(lines, {
    fileMtimeMs: tailMtime,
    stepFinishTimes: finishMap,
    nowMs: Date.parse('2026-11-15T01:01:00Z'),
  });

  // Step 1 had no recorded finish time and was followed by USER_INPUT -> unknown duration
  assert.equal(res.recentPlannerSteps[0].durationKnown, false);
  assert.equal(res.recentPlannerSteps[0].tokPerSec, null);

  // Step 3 was the DONE tail -> used fileMtimeMs and persisted into finishMap
  assert.equal(res.recentPlannerSteps[1].durationKnown, true);
  assert.equal(res.recentPlannerSteps[1].durationSec, 10);
  assert.equal(res.recentPlannerSteps[1].tokPerSec, 50);
  assert.equal(finishMap.get(3), tailMtime);

  // When a new USER_INPUT arrives later, step 3 keeps its recorded finish time
  const linesAfterUser =
    lines +
    '\n' +
    JSON.stringify({
      step_index: 4,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-15T01:05:00Z',
      content: 'Another turn',
    });
  const res2 = analyzeConversation(linesAfterUser, {
    fileMtimeMs: Date.parse('2026-11-15T01:05:00Z'),
    stepFinishTimes: finishMap,
    nowMs: Date.parse('2026-11-15T01:05:02Z'),
  });
  assert.equal(res2.recentPlannerSteps[1].durationSec, 10);
  assert.equal(res2.recentPlannerSteps[1].tokPerSec, 50);
});

test('computes context %, nearCompaction, cacheHitRate, and auto-compaction drop', () => {
  const lines = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:00:00Z',
      input_tokens: 10000,
      cache_read_tokens: 210000,
      output_tokens: 2000,
    }),
    // Compaction drop > 5000, then fills up past 85%
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:01:00Z',
      input_tokens: 5000,
      cache_read_tokens: 75000,
      output_tokens: 1000,
    }),
    JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:02:00Z',
      input_tokens: 20000,
      cache_read_tokens: 200000,
      output_tokens: 1000,
    }),
  ].join('\n');

  const res = analyzeConversation(lines, { contextLimit: 256000 });
  assert.equal(res.compactions.length, 1);
  assert.equal(res.compactions[0].stepIndex, 2);
  assert.equal(res.compactions[0].beforeTokens, 220000);
  assert.equal(res.compactions[0].afterTokens, 80000);
  assert.equal(res.compactions[0].droppedTokens, 140000);

  // Latest context = 20000 + 200000 + 1000 = 221000 -> 86.3%
  assert.equal(res.contextUsed, 221000);
  assert.equal(res.usagePercent, 86.3);
  assert.equal(res.remainTokens, 35000);
  assert.equal(res.nearCompaction, true);
  // Cache hit rate = 200000 / 220000 = 90.9%
  assert.equal(res.cacheHitRate, 90.9);
});

test('detects live activity states: generating, tool_running, and idle', () => {
  const nowMs = Date.parse('2026-11-15T00:00:20Z');

  const afterUser = JSON.stringify({
    step_index: 1,
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-11-15T00:00:15Z',
    content: 'hi',
  });
  const s1 = analyzeConversation(afterUser, { nowMs });
  assert.equal(s1.activity.state, 'generating');
  assert.equal(s1.activity.elapsedSec, 5);

  const runningTool = JSON.stringify({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-15T00:00:10Z',
    tool_calls: [{ name: 'run_command' }],
  });
  const s2 = analyzeConversation(runningTool, {
    fileMtimeMs: Date.parse('2026-11-15T00:00:12Z'),
    nowMs,
  });
  assert.equal(s2.activity.state, 'tool_running');
  assert.deepEqual(s2.activity.activeTools, ['run_command']);
  assert.equal(s2.activity.elapsedSec, 8);

  const afterGeneric = [
    runningTool,
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-15T00:00:13Z',
      content: 'Completed At: 2026-11-15T00:00:16Z',
    }),
  ].join('\n');
  const s3 = analyzeConversation(afterGeneric, { nowMs });
  assert.equal(s3.activity.state, 'generating');
  assert.equal(s3.activity.elapsedSec, 4);

  const finalDone = [
    afterGeneric,
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:00:18Z',
      output_tokens: 100,
    }),
  ].join('\n');
  const s4 = analyzeConversation(finalDone, {
    fileMtimeMs: Date.parse('2026-11-15T00:00:20Z'),
    nowMs,
  });
  assert.equal(s4.activity.state, 'idle');
});

test('tolerates corrupted or truncated trailing JSONL lines without throwing', () => {
  const raw = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-15T00:00:00Z',
      input_tokens: 100,
      cache_read_tokens: 900,
      output_tokens: 50,
    }),
    '{"step_index":2,"type":"PLANNER_RESPONSE","trun',
  ].join('\n');

  const parsed = parseTranscriptLines(raw);
  assert.equal(parsed.steps.length, 1);
  assert.equal(parsed.skippedLines, 1);

  const res = analyzeConversation(raw);
  assert.equal(res.skippedLines, 1);
  assert.equal(res.contextUsed, 1050);
});

test('AggregateScanner computes 5h rolling window, today totals, and reuses mtime cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'vitals-test-'));
  try {
    const appData = join(root, 'antigravity');
    const c1 = '11111111-1111-1111-1111-111111111111';
    const c2 = '22222222-2222-2222-2222-222222222222';
    mkdirSync(join(appData, 'brain', c1, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'brain', c2, '.system_generated', 'logs'), { recursive: true });

    const nowMs = new Date(2026, 10, 15, 10, 0, 0).getTime();
    const tWithin2h = new Date(nowMs - 2 * 3600 * 1000).toISOString();
    const tWithin4h = new Date(nowMs - 4 * 3600 * 1000).toISOString();
    const tToday7hAgo = new Date(nowMs - 7 * 3600 * 1000).toISOString(); // 03:00 local, today but >5h
    const tYesterday = new Date(nowMs - 24 * 3600 * 1000).toISOString();

    const p1 = join(appData, 'brain', c1, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      p1,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tYesterday,
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tToday7hAgo,
          input_tokens: 200,
          cache_read_tokens: 800,
          output_tokens: 100,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tWithin2h,
          input_tokens: 300,
          cache_read_tokens: 700,
          output_tokens: 50,
        }),
      ].join('\n'),
    );

    const p2 = join(appData, 'brain', c2, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      p2,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tWithin4h,
        input_tokens: 400,
        cache_read_tokens: 1600,
        output_tokens: 200,
      }),
    );

    utimesSync(p1, new Date(nowMs - 1000), new Date(nowMs - 1000));
    utimesSync(p2, new Date(nowMs - 2000), new Date(nowMs - 2000));

    const scanner = new AggregateScanner({ appDataDirs: [appData], scanThrottleMs: 10000 });
    const agg1 = scanner.scan(nowMs);

    // 5h window: c1 step3 (1050) + c2 step1 (2200) = 3250
    assert.equal(agg1.rolling5h.conversations, 2);
    assert.equal(agg1.rolling5h.plannerSteps, 2);
    assert.equal(agg1.rolling5h.totalTokens, 3250);
    // Earliest in 5h is 4h ago -> resets in ~1h
    assert.equal(agg1.rolling5h.resetInMs, 1 * 3600 * 1000);

    // Today: c1 step2 (1100) + c1 step3 (1050) + c2 step1 (2200) = 4350
    assert.equal(agg1.today.conversations, 2);
    assert.equal(agg1.today.plannerSteps, 3);
    assert.equal(agg1.today.totalTokens, 4350);

    // Recent sorted newest mtime first -> c1 then c2
    assert.equal(agg1.recentConversations[0].conversationId, c1);
    assert.equal(agg1.recentConversations[1].conversationId, c2);

    // Cache entry exists and is reused when mtime/size unchanged
    const cachedRef = scanner.fileCache.get(p1);
    const agg2 = scanner.scan(nowMs + 500);
    assert.equal(scanner.fileCache.get(p1), cachedRef);
    assert.equal(agg2.rolling5h.totalTokens, 3250);

    // VitalsTracker also works end-to-end
    const tracker = new VitalsTracker({
      appDataDirs: [appData],
      timingsFilePath: join(root, 'timings.json'),
    });
    const snap = tracker.getSnapshot({ nowMs });
    assert.equal(snap.resolvedConversationId, c1);
    assert.equal(snap.resolvedMode, 'latest_active');
    assert.equal(snap.conversation.totals.plannerSteps, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function pbVarint(n) {
  const bytes = [];
  let v = Math.floor(n);
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0);
  return Buffer.from(bytes);
}

function pbFieldVarint(fieldNo, val) {
  return Buffer.concat([pbVarint(fieldNo * 8), pbVarint(val)]);
}

function pbFieldBytes(fieldNo, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([pbVarint(fieldNo * 8 + 2), pbVarint(buf.length), buf]);
}

function pbDuration(sec, nanos) {
  return Buffer.concat([pbFieldVarint(1, sec), pbFieldVarint(2, nanos)]);
}

function pbKv(key, val) {
  return Buffer.concat([pbFieldBytes(1, key), pbFieldBytes(2, val)]);
}

function makeGenMetadataBlob({
  lastStepIndex,
  modelCode,
  modelId,
  modelDisplayName,
  modelEnum,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  thinkingTokens,
  responseTokens,
  contextUsed,
  contextLimit,
  ttftSec,
  ttftNanos = 0,
  streamSec,
  streamNanos = 0,
}) {
  const usage = Buffer.concat([
    pbFieldVarint(1, modelCode),
    pbFieldVarint(2, inputTokens),
    pbFieldVarint(3, outputTokens),
    pbFieldVarint(5, cacheReadTokens),
    pbFieldVarint(9, thinkingTokens),
    pbFieldVarint(10, responseTokens),
  ]);
  const ctxInner = Buffer.concat([pbFieldVarint(1, contextUsed), pbFieldVarint(4, contextLimit)]);
  const ctxOuter = pbFieldBytes(10, ctxInner);
  const genMeta = Buffer.concat([
    pbFieldVarint(3, modelCode),
    pbFieldBytes(4, usage),
    pbFieldBytes(9, ctxOuter),
    pbFieldBytes(11, pbDuration(ttftSec, ttftNanos)),
    pbFieldBytes(12, pbDuration(streamSec, streamNanos)),
    pbFieldBytes(19, modelId),
    pbFieldBytes(20, pbKv('last_step_index', String(lastStepIndex))),
    pbFieldBytes(20, pbKv('model_enum', modelEnum)),
    pbFieldBytes(21, modelDisplayName),
  ]);
  return pbFieldBytes(1, genMeta);
}

test('decodes gen_metadata protobuf & attributes per-model speed, TTFT, thinking, and budget from SQLite', () => {
  const root = mkdtempSync(join(tmpdir(), 'vitals-sql-test-'));
  try {
    const appData = join(root, 'antigravity');
    const convId = '33333333-3333-3333-3333-333333333333';
    mkdirSync(join(appData, 'brain', convId, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'conversations'), { recursive: true });

    const blobCarbon = makeGenMetadataBlob({
      lastStepIndex: 1, // maps to targetStepIndex = 2
      modelCode: 1667,
      modelId: 'gemini-pro-orchestrator',
      modelDisplayName: 'Orchestrator (Carbon)',
      modelEnum: 'MODEL_PLACEHOLDER_M667',
      inputTokens: 2000,
      outputTokens: 600,
      cacheReadTokens: 8000,
      thinkingTokens: 400,
      responseTokens: 200,
      contextUsed: 10600,
      contextLimit: 512000,
      ttftSec: 4,
      streamSec: 6,
    });

    const decoded = decodeGenMetadataBlob(blobCarbon);
    assert.equal(decoded.targetStepIndex, 2);
    assert.equal(decoded.modelId, 'gemini-pro-orchestrator');
    assert.equal(decoded.modelDisplayName, 'Orchestrator (Carbon)');
    assert.equal(decoded.modelFamily, 'carbon');
    assert.equal(decoded.ttftSec, 4);
    assert.equal(decoded.streamSec, 6);
    assert.equal(decoded.thinkingTokens, 400);
    assert.equal(decoded.responseTokens, 200);
    assert.equal(decoded.contextLimit, 512000);

    const blobHydrogen = makeGenMetadataBlob({
      lastStepIndex: 3, // maps to targetStepIndex = 4 (turn-ending step, NO stepFinishTimes!)
      modelCode: 1669,
      modelId: 'gemini-flash-worker-agy',
      modelDisplayName: 'Gemini 4 Hydrogen (Orchestrator)',
      modelEnum: 'MODEL_PLACEHOLDER_M669',
      inputTokens: 1000,
      outputTokens: 1000,
      cacheReadTokens: 9000,
      thinkingTokens: 300,
      responseTokens: 700,
      contextUsed: 11000,
      contextLimit: 512000,
      ttftSec: 1,
      streamSec: 4,
    });

    const dbPath = join(appData, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0)');
    const stmt = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
    stmt.run(0, blobCarbon, blobCarbon.length);
    stmt.run(1, blobHydrogen, blobHydrogen.length);
    db.close();

    const nowMs = Date.now();
    const tStep2 = new Date(nowMs - 60_000).toISOString();
    const tStep4 = new Date(nowMs - 10_000).toISOString();

    const transcriptPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: tStep2,
          content: 'Model benchmark',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tStep2,
          input_tokens: 2000,
          cache_read_tokens: 8000,
          output_tokens: 600,
          tool_calls: [{ name: 'run_command' }],
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tStep4,
          input_tokens: 1000,
          cache_read_tokens: 9000,
          output_tokens: 1000,
        }),
      ].join('\n'),
    );

    const tracker = new VitalsTracker({
      appDataDirs: [appData],
      timingsFilePath: join(root, 'timings.json'),
    });
    const snap = tracker.getSnapshot({ conversationId: convId, contextLimit: 'auto', nowMs });

    assert.equal(snap.contextLimitMode, 'auto');
    assert.equal(snap.detectedContextLimit, 512000);
    assert.equal(snap.contextLimit, 512000);

    const c = snap.conversation;
    assert.equal(c.activeModel.modelLabel, 'Gemini 4 Hydrogen (Orchestrator)');
    assert.equal(c.activeModel.modelFamily, 'hydrogen');
    assert.equal(c.totals.thinkingTokens, 700);
    // Turn-ending step 4 got duration 1 + 4 = 5s from gen_metadata without stepFinishTimes!
    assert.equal(c.lastTokPerSec, 200);
    assert.equal(c.lastStreamTokPerSec, 250);
    assert.equal(c.lastTtftSec, 1);

    assert.equal(c.byModel.length, 2);
    // Hydrogen total = 11000, Carbon total = 10600 -> sorted descending by totalTokens
    const mH = c.byModel[0];
    const mC = c.byModel[1];
    assert.equal(mH.modelLabel, 'Gemini 4 Hydrogen (Orchestrator)');
    assert.equal(mH.steps, 1);
    assert.equal(mH.avgTokPerSec, 200);
    assert.equal(mH.avgStreamTokPerSec, 250);
    assert.equal(mH.avgTtftSec, 1);
    assert.equal(mH.thinkingTokens, 300);

    assert.equal(mC.modelLabel, 'Orchestrator (Carbon)');
    assert.equal(mC.steps, 1);
    assert.equal(mC.avgTokPerSec, 60); // 600 / (4+6)
    assert.equal(mC.avgStreamTokPerSec, 100); // 600 / 6
    assert.equal(mC.avgTtftSec, 4);
    assert.equal(mC.thinkingTokens, 400);

    // Aggregate today & 5h window also expose byModel breakdown
    assert.equal(snap.rolling5h.byModel.length, 2);
    assert.equal(snap.today.byModel.length, 2);
    assert.equal(snap.today.thinkingTokens, 700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('falls back gracefully to Unknown model when conversation .db is missing', () => {
  const lines = JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-15T00:00:00Z',
    input_tokens: 100,
    cache_read_tokens: 900,
    output_tokens: 50,
  });

  const res = analyzeConversation(lines);
  assert.equal(res.byModel.length, 1);
  assert.equal(res.byModel[0].modelKey, 'Unknown');
  assert.equal(res.byModel[0].modelFamily, 'other');
  assert.equal(res.byModel[0].sharePercent, 100);
  assert.equal(res.activeModel, null);
});

test('getLocalWeekStartMs resolves Monday 00:00 across Sunday, Monday, and mid-week', () => {
  // 2026-12-06 is Sunday -> Monday 2026-11-30
  const sun = new Date(2026, 11, 6, 15, 30, 0).getTime();
  assert.equal(getLocalDateKey(getLocalWeekStartMs(sun)), '2026-11-30');

  // 2026-11-30 is Monday -> Monday 2026-11-30
  const mon = new Date(2026, 10, 30, 8, 15, 0).getTime();
  assert.equal(getLocalDateKey(getLocalWeekStartMs(mon)), '2026-11-30');

  // 2026-12-03 is Thursday -> Monday 2026-11-30
  const thu = new Date(2026, 11, 3, 22, 0, 0).getTime();
  assert.equal(getLocalDateKey(getLocalWeekStartMs(thu)), '2026-11-30');
});

test('AggregateScanner computes thisWeek (Monday start), full history daily buckets, and persists incremental disk cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'vitals-hist-test-'));
  try {
    const appData = join(root, 'antigravity');
    const cachePath = join(root, 'vitals-history-cache.json');
    const c1 = '44444444-4444-4444-4444-444444444444';
    const c2 = '55555555-5555-5555-5555-555555555555';
    mkdirSync(join(appData, 'brain', c1, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'brain', c2, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'conversations'), { recursive: true });

    // Anchor on Sunday 2026-12-06 14:00 local -> week is 2026-11-30 (Mon) .. 2026-12-06 (Sun)
    const nowMs = new Date(2026, 11, 6, 14, 0, 0).getTime();
    const tPrevWeekSun = new Date(2026, 10, 29, 21, 0, 0).toISOString(); // Previous week
    const tThisMon = new Date(2026, 10, 30, 9, 0, 0).toISOString(); // This week Mon
    const tThisWed = new Date(2026, 11, 2, 11, 0, 0).toISOString(); // This week Wed
    const tToday2hAgo = new Date(2026, 11, 6, 12, 0, 0).toISOString(); // Today (inside 5h)

    // c1 spans prev week Sun (1100) + this week Mon (2200) + today (3300)
    const p1 = join(appData, 'brain', c1, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      p1,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tPrevWeekSun,
          input_tokens: 100,
          cache_read_tokens: 900,
          output_tokens: 100,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tThisMon,
          input_tokens: 200,
          cache_read_tokens: 1800,
          output_tokens: 200,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tToday2hAgo,
          input_tokens: 300,
          cache_read_tokens: 2700,
          output_tokens: 300,
        }),
      ].join('\n'),
    );

    // c2 has one step on Wednesday (5500) with SQLite gen_metadata for model attribution
    const p2 = join(appData, 'brain', c2, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      p2,
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tThisWed,
        input_tokens: 500,
        cache_read_tokens: 4500,
        output_tokens: 500,
      }),
    );
    const blobCarbon = makeGenMetadataBlob({
      lastStepIndex: 1,
      modelCode: 1667,
      modelId: 'gemini-pro-orchestrator',
      modelDisplayName: 'Orchestrator (Carbon)',
      modelEnum: 'MODEL_PLACEHOLDER_M667',
      inputTokens: 500,
      outputTokens: 500,
      cacheReadTokens: 4500,
      thinkingTokens: 150,
      responseTokens: 350,
      contextUsed: 5500,
      contextLimit: 256000,
      ttftSec: 2,
      streamSec: 5,
    });
    const db2 = new DatabaseSync(join(appData, 'conversations', `${c2}.db`));
    db2.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0)');
    db2.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, blobCarbon, blobCarbon.length);
    db2.close();

    utimesSync(p1, new Date(nowMs - 5000), new Date(nowMs - 5000));
    utimesSync(p2, new Date(2026, 11, 2, 11, 1, 0), new Date(2026, 11, 2, 11, 1, 0));

    const scanner1 = new AggregateScanner({
      appDataDirs: [appData],
      historyCachePath: cachePath,
      cacheFlushThrottleMs: 0,
    });
    const agg1 = scanner1.scan(nowMs);

    // Today: c1 step3 (3300)
    assert.equal(agg1.today.conversations, 1);
    assert.equal(agg1.today.plannerSteps, 1);
    assert.equal(agg1.today.totalTokens, 3300);

    // This week (2026-11-30 .. 2026-12-06): c1 Mon (2200) + c1 Sun (3300) + c2 Wed (5500) = 11000
    // c1 spans 2 days in this week, must only count once in conversations -> 2 total
    assert.equal(agg1.thisWeek.weekStartDate, '2026-11-30');
    assert.equal(agg1.thisWeek.conversations, 2);
    assert.equal(agg1.thisWeek.plannerSteps, 3);
    assert.equal(agg1.thisWeek.totalTokens, 11000);
    assert.equal(agg1.thisWeek.thinkingTokens, 150);
    assert.equal(agg1.thisWeek.byModel.length, 2);

    // History: prev week Sun (1100) + this week (11000) = 12100 across 4 distinct days
    assert.equal(agg1.history.conversations, 2);
    assert.equal(agg1.history.plannerSteps, 4);
    assert.equal(agg1.history.totalTokens, 12100);
    assert.equal(agg1.history.firstDate, '2026-11-29');
    assert.equal(agg1.history.lastDate, '2026-12-06');
    assert.equal(agg1.history.activeDays, 4);
    assert.deepEqual(
      agg1.history.daily.map((d) => [d.date, d.totalTokens, d.conversations]),
      [
        ['2026-11-29', 1100, 1],
        ['2026-11-30', 2200, 1],
        ['2026-12-02', 5500, 1],
        ['2026-12-06', 3300, 1],
      ],
    );
    assert.equal(agg1.history.daily[2].topModelShort, 'Carbon · Orch');
    assert.equal(agg1.history.daily[2].topModelFamily, 'carbon');

    // Warm reload via persisted disk cache in a fresh scanner instance
    const scanner2 = new AggregateScanner({
      appDataDirs: [appData],
      historyCachePath: cachePath,
      cacheFlushThrottleMs: 0,
    });
    assert.equal(scanner2.fileCache.size, 2);
    const preRef = scanner2.fileCache.get(p2);
    const agg2 = scanner2.scan(nowMs);
    // Cold session p2 must be served directly from disk cache without rebuilding entry
    assert.equal(scanner2.fileCache.get(p2), preRef);
    assert.equal(agg2.rolling5h.totalTokens, 3300);
    assert.equal(agg2.today.totalTokens, 3300);
    assert.equal(agg2.thisWeek.totalTokens, 11000);
    assert.equal(agg2.history.totalTokens, 12100);
    assert.deepEqual(agg2.history.daily, agg1.history.daily);

    // Modifying p1 invalidates its cache entry and updates totals
    writeFileSync(
      p1,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tPrevWeekSun,
          input_tokens: 100,
          cache_read_tokens: 900,
          output_tokens: 100,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tThisMon,
          input_tokens: 200,
          cache_read_tokens: 1800,
          output_tokens: 200,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tToday2hAgo,
          input_tokens: 300,
          cache_read_tokens: 2700,
          output_tokens: 300,
        }),
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 60_000).toISOString(),
          input_tokens: 400,
          cache_read_tokens: 600,
          output_tokens: 100,
        }),
      ].join('\n'),
    );
    utimesSync(p1, new Date(nowMs), new Date(nowMs));
    const agg3 = scanner2.scan(nowMs + 1000);
    assert.equal(agg3.today.totalTokens, 4400);
    assert.equal(agg3.thisWeek.totalTokens, 12100);
    assert.equal(agg3.history.totalTokens, 13200);

    // Corrupt cache file gracefully falls back to clean rebuild
    writeFileSync(cachePath, '{broken json', 'utf8');
    const scanner3 = new AggregateScanner({
      appDataDirs: [appData],
      historyCachePath: cachePath,
      cacheFlushThrottleMs: 0,
    });
    const agg4 = scanner3.scan(nowMs + 1000);
    assert.equal(agg4.history.totalTokens, 13200);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AggregateScanner handles midnight/week rollover, pruning, malformed cache entries, future timestamps, and 6h aging release', () => {
  const root = mkdtempSync(join(tmpdir(), 'vitals-edge-test-'));
  try {
    const appData = join(root, 'antigravity');
    const cachePath = join(root, 'vitals-history-cache.json');
    const c1 = '66666666-6666-6666-6666-666666666666';
    const c2 = '77777777-7777-7777-7777-777777777777';
    mkdirSync(join(appData, 'brain', c1, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'brain', c2, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'conversations'), { recursive: true });

    // Sunday 2026-12-06 10:00 -> step1 at 09:00, future step2 at 12:00
    const sun10 = new Date(2026, 11, 6, 10, 0, 0).getTime();
    const tSun09 = new Date(2026, 11, 6, 9, 0, 0).toISOString();
    const tSun12 = new Date(2026, 11, 6, 12, 0, 0).toISOString();

    const p1 = join(appData, 'brain', c1, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      p1,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tSun09,
          input_tokens: 100,
          cache_read_tokens: 900,
          output_tokens: 100,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tSun12,
          input_tokens: 200,
          cache_read_tokens: 1800,
          output_tokens: 200,
        }),
      ].join('\n'),
    );
    const p2 = join(appData, 'brain', c2, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      p2,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tSun09,
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 50,
      }),
    );

    const db1Path = join(appData, 'conversations', `${c1}.db`);
    const db1 = new DatabaseSync(db1Path);
    db1.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0)');
    db1.close();

    utimesSync(p1, new Date(sun10 - 1000), new Date(sun10 - 1000));
    utimesSync(p2, new Date(sun10 - 2000), new Date(sun10 - 2000));

    const scanner = new AggregateScanner({
      appDataDirs: [appData],
      historyCachePath: cachePath,
      scanThrottleMs: 0,
      cacheFlushThrottleMs: 0,
    });

    // 1) Future timestamp step (12:00) excluded when nowMs = 10:00, and longTermMemo skipped
    const aggAt10 = scanner.scan(sun10);
    assert.equal(aggAt10.today.totalTokens, 1650); // c1 step1 (1100) + c2 step1 (550)
    assert.equal(aggAt10.thisWeek.totalTokens, 1650);
    assert.equal(aggAt10.history.totalTokens, 1650);
    assert.equal(scanner.longTermMemo, null);

    // 2) At 13:00 same day, step2 is now in the past -> included and memoized
    const sun13 = new Date(2026, 11, 6, 13, 0, 0).getTime();
    const aggAt13 = scanner.scan(sun13);
    assert.equal(aggAt13.today.totalTokens, 3850); // 1100 + 2200 + 550
    assert.equal(aggAt13.thisWeek.totalTokens, 3850);
    assert.ok(scanner.longTermMemo !== null);
    assert.ok(scanner.fileCache.get(p1).rollingRecords !== null);

    // 3) Rollover past midnight into Monday 2026-12-07 01:00 (new day & new week, >6h after 12:00)
    const mon01 = new Date(2026, 11, 7, 1, 0, 0).getTime();
    const aggMon = scanner.scan(mon01);
    assert.equal(aggMon.today.totalTokens, 0);
    assert.equal(aggMon.thisWeek.weekStartDate, '2026-12-07');
    assert.equal(aggMon.thisWeek.totalTokens, 0);
    assert.equal(aggMon.history.totalTokens, 3850);
    // 6h aging release cleared per-step rollingRecords and genCache entry
    assert.equal(scanner.fileCache.get(p1).rollingRecords, null);
    assert.equal(scanner.genCache.cache.has(db1Path), false);

    // 4) Deleting c2 prunes cache and increments dataRevision
    const revBeforeDelete = scanner.dataRevision;
    rmSync(join(appData, 'brain', c2), { recursive: true, force: true });
    const aggAfterDelete = scanner.scan(mon01 + 1000, true);
    assert.ok(scanner.dataRevision > revBeforeDelete);
    assert.equal(scanner.fileCache.has(p2), false);
    assert.equal(aggAfterDelete.history.totalTokens, 3300);

    // 5) Malformed item.days (missing models array / array days) does not throw TypeError
    writeFileSync(
      cachePath,
      JSON.stringify({
        schemaVersion: 2,
        tzOffsetMin: new Date().getTimezoneOffset(),
        entries: {
          [p1]: {
            conversationId: c1,
            mtimeMs: sun10 - 1000,
            size: 10,
            dbSig: '',
            minStepMs: sun10 - 3600_000,
            maxStepMs: sun10 + 7200_000,
            summary: { titlePreview: '', contextUsed: 0, lastTokPerSec: null, activeModel: null, activityState: 'idle' },
            days: { '2026-12-06': { plannerSteps: 1, inputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1, thinkingTokens: 0, totalTokens: 2 } },
          },
        },
      }),
      'utf8',
    );
    const scannerMalformed = new AggregateScanner({ appDataDirs: [appData], historyCachePath: cachePath });
    assert.equal(scannerMalformed.fileCache.size, 0);
    const aggRecovered = scannerMalformed.scan(mon01);
    assert.equal(aggRecovered.history.totalTokens, 3300);

    // 6) schemaVersion / tzOffsetMin mismatch invalidates persisted cache cleanly
    writeFileSync(
      cachePath,
      JSON.stringify({
        schemaVersion: 999,
        tzOffsetMin: new Date().getTimezoneOffset() + 60,
        entries: { fake: {} },
      }),
      'utf8',
    );
    const scannerMismatch = new AggregateScanner({ appDataDirs: [appData], historyCachePath: cachePath });
    assert.equal(scannerMismatch.fileCache.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('classifyModel normalizes Gemini 4 Neon labels and cli.mjs --history prints week and daily summary', () => {
  assert.equal(classifyModel({ modelDisplayName: 'Gemini 4 Neon (XHigh)' }).modelShort, 'Neon XHigh');
  assert.equal(classifyModel({ modelDisplayName: 'Gemini 4 Neon (XHigh)' }).modelFamily, 'carbon');
  assert.equal(classifyModel({ modelDisplayName: 'Gemini 4 Neon (High)' }).modelShort, 'Neon High');
  assert.equal(classifyModel({ modelDisplayName: 'Gemini 4 Neon (Medium)' }).modelShort, 'Neon Med');
  assert.equal(classifyModel({ modelDisplayName: 'Orchestrator (Neon)' }).modelShort, 'Neon · Orch');
  assert.equal(classifyModel({ modelDisplayName: 'Orchestrator (Neon)' }).modelFamily, 'carbon');

  const root = mkdtempSync(join(tmpdir(), 'vitals-cli-test-'));
  try {
    const appData = join(root, 'antigravity');
    const c1 = '88888888-8888-8888-8888-888888888888';
    mkdirSync(join(appData, 'brain', c1, '.system_generated', 'logs'), { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(appData, 'brain', c1, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500,
      }),
    );

    const out = execFileSync(process.execPath, [join(__testDir, '..', 'cli.mjs'), '--history'], {
      env: {
        ...process.env,
        TMPDIR: root,
        ANTIGRAVITY_APP_DATA_DIR: appData,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
        ANTIGRAVITY_CONVERSATION_ID: '',
      },
      encoding: 'utf8',
    });
    assert.match(out, /本周累计:/);
    assert.match(out, /上周累计:/);
    assert.match(out, /历史累计:/);
    assert.match(out, /历史按天明细 \(全部\):/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getLocalLastWeekRange and AggregateScanner.lastWeek aggregate exact previous Mon-Sun without double-counting', () => {
  // Monday 2026-12-14 -> last week is 2026-12-07..2026-12-13
  const mon14 = new Date(2026, 11, 14, 10, 0, 0).getTime();
  assert.deepEqual(
    { startDate: getLocalLastWeekRange(mon14).startDate, endDate: getLocalLastWeekRange(mon14).endDate },
    { startDate: '2026-12-07', endDate: '2026-12-13' },
  );
  // Sunday 2026-12-20 -> last week is still 2026-12-07..2026-12-13
  const sun20 = new Date(2026, 11, 20, 23, 59, 0).getTime();
  assert.deepEqual(
    { startDate: getLocalLastWeekRange(sun20).startDate, endDate: getLocalLastWeekRange(sun20).endDate },
    { startDate: '2026-12-07', endDate: '2026-12-13' },
  );

  const root = mkdtempSync(join(tmpdir(), 'vitals-lastweek-test-'));
  try {
    const appData = join(root, 'antigravity');
    const c1 = '99999999-9999-9999-9999-999999999991';
    const c2 = '99999999-9999-9999-9999-999999999992';
    mkdirSync(join(appData, 'brain', c1, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'brain', c2, '.system_generated', 'logs'), { recursive: true });

    const iso = (y, m, d, h) => new Date(y, m - 1, d, h, 0, 0).toISOString();
    // c1 spans previous Sunday (out), last Monday (in), last Sunday (in), this Monday (out)
    writeFileSync(
      join(appData, 'brain', c1, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(2026, 12, 6, 12), input_tokens: 900, cache_read_tokens: 0, output_tokens: 100 }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(2026, 12, 7, 10), input_tokens: 100, cache_read_tokens: 900, output_tokens: 50 }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(2026, 12, 13, 18), input_tokens: 200, cache_read_tokens: 800, output_tokens: 50 }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(2026, 12, 14, 9), input_tokens: 500, cache_read_tokens: 500, output_tokens: 100 }),
      ].join('\n'),
    );
    // c2 has 1 step on last Wednesday (in)
    writeFileSync(
      join(appData, 'brain', c2, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(2026, 12, 9, 14), input_tokens: 300, cache_read_tokens: 700, output_tokens: 100 }),
    );

    const scanner = new AggregateScanner({ appDataDirs: [appData] });
    const agg = scanner.scan(mon14);
    assert.equal(agg.lastWeek.weekStartDate, '2026-12-07');
    assert.equal(agg.lastWeek.weekEndDate, '2026-12-13');
    assert.equal(agg.lastWeek.conversations, 2);
    assert.equal(agg.lastWeek.plannerSteps, 3);
    assert.equal(agg.lastWeek.totalTokens, 1050 + 1050 + 1100);
    assert.equal(agg.thisWeek.totalTokens, 1100);
    assert.equal(agg.history.totalTokens, 1000 + 1050 + 1050 + 1100 + 1100);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findAppDataDirs in Sidecar mode includes sibling antigravity-cli brain dir when present', () => {
  const root = mkdtempSync(join(tmpdir(), 'vitals-sidecar-dirs-'));
  try {
    const desk = join(root, '.gemini', 'antigravity');
    const cli = join(root, '.gemini', 'antigravity-cli');
    const other = join(root, '.gemini', 'antigravity-backup');
    const execDataDir = join(desk, 'sidecar_data', 'antigravity-vitals', 'vitals', 'data');
    mkdirSync(join(desk, 'brain'), { recursive: true });
    mkdirSync(execDataDir, { recursive: true });
    mkdirSync(join(other, 'brain'), { recursive: true });

    // Without cli/brain -> desktop only (other sibling dirs are NOT pulled in)
    assert.deepEqual(findAppDataDirs({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir }, root), [desk]);
    assert.deepEqual(findAppDataDirs({ ANTIGRAVITY_APP_DATA_DIR: desk }, root), [desk]);

    // With cli/brain -> [desktop, cli] for both Sidecar and ANTIGRAVITY_APP_DATA_DIR modes
    mkdirSync(join(cli, 'brain'), { recursive: true });
    assert.deepEqual(findAppDataDirs({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir }, root), [desk, cli]);
    assert.deepEqual(findAppDataDirs({ ANTIGRAVITY_APP_DATA_DIR: desk }, root), [desk, cli]);
    // Trailing slash on antigravity-cli must not duplicate the CLI directory
    assert.deepEqual(findAppDataDirs({ ANTIGRAVITY_APP_DATA_DIR: `${cli}/` }, root), [cli]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

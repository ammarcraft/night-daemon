import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { Scout } from './src/agents/scout.js';
import { Patch } from './src/agents/patch.js';
import { Brief } from './src/agents/brief.js';
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationTrace,
  agentOrchestrationPlanToJson,
  summarizeAgentOrchestrationPlan
} from '@future-agi/omega-core/agent-orchestration';

const ROOT_DIR = process.cwd();
const RUNS_DIR = path.join(ROOT_DIR, 'runs');
const STATE_FILE = path.join(RUNS_DIR, 'state.json');
const LOG_FILE = path.join(RUNS_DIR, 'night-shift.log');
const OMEGA_PLAN_FILE = path.join(RUNS_DIR, 'omega-plan.json');
const SECRET_ENV_KEYS = [
  'SONAR_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OMEGA_API_KEY'
];

function loadDotEnv(envPath) {
  let content = '';
  try {
    content = fsSync.readFileSync(envPath, 'utf8');
  } catch {
    return;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let value = cleaned.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!Object.hasOwn(process.env, key) || process.env[key] === '') {
      process.env[key] = value;
    }
  }
}

loadDotEnv(path.join(ROOT_DIR, '.env'));

function parsePositiveNumber(value, fallback, min = 0.01) {
  const num = Number.parseFloat(String(value ?? ''));
  return Number.isFinite(num) && num >= min ? num : fallback;
}

function redact(input) {
  let text = String(input ?? '');
  const secretValues = SECRET_ENV_KEYS
    .map((key) => process.env[key])
    .filter((val) => typeof val === 'string' && val.length >= 6)
    .sort((a, b) => b.length - a.length);

  for (const secret of secretValues) {
    text = text.split(secret).join('***REDACTED***');
  }

  return text
    .replaceAll(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1***REDACTED***')
    .replaceAll(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '***REDACTED***')
    .replaceAll(/\bsk-[0-9A-Za-z_-]{16,}\b/g, '***REDACTED***')
    .replaceAll(/\bgh[pousr]_[0-9A-Za-z]{20,}\b/g, '***REDACTED***')
    .replaceAll(/\bsq[upa]_[0-9A-Za-z]{16,}\b/g, '***REDACTED***');
}

let logChain = Promise.resolve();
const log = (msg) => {
  logChain = logChain
    .then(async () => {
      await fs.mkdir(RUNS_DIR, { recursive: true });
      const line = `[${new Date().toISOString()}] ${redact(msg)}\n`;
      process.stdout.write(line);
      await fs.appendFile(LOG_FILE, line, 'utf8');
    })
    .catch(() => {});
  return logChain;
};

let writeChain = Promise.resolve();
function writeJsonAtomic(filePath, data) {
  writeChain = writeChain.then(async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tmpPath, filePath);
  });
  return writeChain;
}

const saveState = (state) => writeJsonAtomic(STATE_FILE, state);

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      shiftStartedAt: parsed.shiftStartedAt || Date.now(),
      lastResumeAt: parsed.lastResumeAt || null,
      branchName: parsed.branchName || process.env.NIGHT_SHIFT_BRANCH || `night-shift/${new Date().toISOString().slice(0, 10)}`,
      crashRecoveries: Array.isArray(parsed.crashRecoveries) ? parsed.crashRecoveries : [],
      cyclesCompleted: Number.isInteger(parsed.cyclesCompleted) ? parsed.cyclesCompleted : 0,
      omega: parsed.omega || null,
      queue: Array.isArray(parsed.queue) ? parsed.queue : []
    };
  } catch {
    return {
      shiftStartedAt: Date.now(),
      lastResumeAt: null,
      branchName: process.env.NIGHT_SHIFT_BRANCH || `night-shift/${new Date().toISOString().slice(0, 10)}`,
      crashRecoveries: [],
      cyclesCompleted: 0,
      omega: null,
      queue: []
    };
  }
}

async function buildOmegaPlan(state, cycleNumber, targetRepo) {
  const planId = `night-daemon-cycle-${cycleNumber}-${Date.now()}`;
  const plan = createAgentOrchestrationPlan({
    planId,
    createdAt: new Date().toISOString(),
    conversationId: `night-shift-${state.branchName}`,
    objective: `Run autonomous tech-debt cycle ${cycleNumber} on ${targetRepo} using branch ${state.branchName}`,
    participants: [
      { endpoint: { id: 'operator', name: 'NightDaemon Orchestrator' }, role: 'operator', required: true },
      { endpoint: { id: 'scout', name: 'Scout Agent' }, role: 'researcher', required: true },
      { endpoint: { id: 'patch', name: 'Patch Agent' }, role: 'owner', required: true },
      { endpoint: { id: 'brief', name: 'Brief Agent' }, role: 'reviewer', required: true }
    ],
    workItems: [
      {
        id: `scan-c${cycleNumber}`,
        title: 'Scan target repository',
        objective: 'Pull open issues via SonarQube Cloud API or fall back to local static scan',
        ownerId: 'scout',
        successCriteria: ['Queue persisted atomically to runs/scout-queue.json']
      },
      {
        id: `patch-c${cycleNumber}`,
        title: 'Patch SAFE items on isolated branch',
        objective: `Apply minimal tirion --prompt fixes strictly on ${state.branchName}, verify, commit or revert`,
        ownerId: 'patch',
        reviewerId: 'operator',
        dependsOn: [`scan-c${cycleNumber}`],
        successCriteria: ['Protected branches untouched', 'Atomic state checkpoint persisted per phase']
      },
      {
        id: `brief-c${cycleNumber}`,
        title: 'Generate morning report',
        objective: 'Write runs/morning-report.html and runs/morning-report.json with recovery timestamps',
        ownerId: 'brief',
        dependsOn: [`patch-c${cycleNumber}`],
        successCriteria: ['All 4 honest handover sections populated']
      }
    ]
  });

  const trace = createAgentOrchestrationTrace(plan);
  const planJson = agentOrchestrationPlanToJson(plan);
  const summary = summarizeAgentOrchestrationPlan(plan);

  const resolvedPlanId = plan.planId || plan.id || planId;
  const resolvedRunId = trace.id || `trace-${resolvedPlanId}`;

  await writeJsonAtomic(OMEGA_PLAN_FILE, {
    updatedAt: new Date().toISOString(),
    cycleNumber,
    planId: resolvedPlanId,
    runId: resolvedRunId,
    summary,
    plan: planJson,
    trace
  });

  return {
    planId: resolvedPlanId,
    runId: resolvedRunId,
    receiptStatus: 'plan_active'
  };
}

function mergeQueue(existingQueue, scannedItems) {
  const seen = new Set(existingQueue.map((item) => item.id));
  let added = 0;
  for (const item of scannedItems) {
    if (!seen.has(item.id)) {
      existingQueue.push(item);
      seen.add(item.id);
      added++;
    }
  }
  return added;
}

function countByStatus(queue) {
  return {
    fixed: queue.filter((i) => i.status === 'COMMITTED').length,
    reverted: queue.filter((i) => i.status === 'REVERTED').length,
    skipped: queue.filter((i) => i.risk === 'RISKY' || i.status === 'SKIPPED').length,
    pending: queue.filter((i) => i.risk !== 'RISKY' && ['PENDING', 'PATCHING', 'VERIFYING'].includes(i.status)).length
  };
}

let running = false;
async function runCycle() {
  if (running) {
    await log('Cycle skipped: previous cycle still running.');
    return null;
  }

  running = true;
  try {
    await fs.mkdir(RUNS_DIR, { recursive: true });
    const state = await loadState();
    const cycleNumber = state.cyclesCompleted + 1;
    const targetRepo = path.resolve(process.env.TARGET_REPO_PATH || '/workspaces/target-repo');
    const maxItems = Math.max(1, Math.floor(parsePositiveNumber(process.env.MAX_ITEMS_PER_CYCLE, 3, 1)));

    const omegaInfo = await buildOmegaPlan(state, cycleNumber, targetRepo);
    state.omega = omegaInfo;
    await saveState(state);
    await log(`Omega: Orchestration plan created (${omegaInfo.planId}, trace=${omegaInfo.runId})`);

    const scout = new Scout(process.env, log);
    const patch = new Patch(process.env, log, async (phase, itemId, extras = {}) => {
      const item = state.queue.find((entry) => entry.id === itemId);
      if (item) {
        Object.assign(item, { status: phase, ...extras });
        if (extras.branchName) state.branchName = extras.branchName;
        await saveState(state);
      }
    });
    const brief = new Brief(process.env, log);

    await log(`Cycle ${cycleNumber} started | target=${targetRepo} | branch=${state.branchName} | maxItems=${maxItems}`);

    // 1. Crash recovery first: resume any interrupted PATCHING/VERIFYING item
    let processed = 0;
    const inFlight = state.queue.filter((i) => ['PATCHING', 'VERIFYING'].includes(i.status));
    if (inFlight.length > 0) {
      const resumeIso = new Date().toISOString();
      state.lastResumeAt = resumeIso;
      for (const item of inFlight) {
        const resumedPhase = item.status;
        state.crashRecoveries.push({ timestamp: resumeIso, itemId: item.id, resumedPhase });
        await saveState(state);
        await log(`Recovery: Resuming ${item.id} from ${resumedPhase}`);
        await patch.patch(item, state.branchName);
        processed++;
      }
    }

    // 2. Scan when queue is empty or no SAFE pending items remain
    const pendingBeforeScan = state.queue.filter((i) => i.risk !== 'RISKY' && i.status === 'PENDING');
    if (state.queue.length === 0 || pendingBeforeScan.length === 0) {
      const scanned = await scout.scan();
      const added = mergeQueue(state.queue, scanned);
      await saveState(state);
      await log(`Scout: Merged ${added} new item(s) into queue (total=${state.queue.length}).`);
    }

    // 3. Process up to maxItems SAFE pending items this cycle
    const remainingSlots = Math.max(0, maxItems - processed);
    const nextItems = state.queue
      .filter((i) => i.risk !== 'RISKY' && i.status === 'PENDING')
      .slice(0, remainingSlots);

    if (nextItems.length === 0 && processed === 0) {
      await log('Cycle: No SAFE pending items to patch right now.');
    }

    for (const item of nextItems) {
      await patch.patch(item, state.branchName);
      processed++;
    }

    // 4. Finalize cycle state & regenerate honest Morning Report
    state.cyclesCompleted = cycleNumber;
    if (state.omega) state.omega.receiptStatus = 'cycle_completed';
    await saveState(state);
    await brief.generate(state);

    const counts = countByStatus(state.queue);
    await log(
      `Cycle ${cycleNumber} finished | processed=${processed} | fixed=${counts.fixed} reverted=${counts.reverted} skipped=${counts.skipped} pending=${counts.pending}`
    );
    return state;
  } finally {
    running = false;
  }
}

async function sleepWithHeartbeat(targetMs, shiftEndMs, heartbeatMs) {
  while (Date.now() < Math.min(targetMs, shiftEndMs)) {
    const remainingWait = Math.min(heartbeatMs, targetMs - Date.now(), shiftEndMs - Date.now());
    if (remainingWait <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, remainingWait));
    const state = await loadState();
    const counts = countByStatus(state.queue);
    const nextMins = Math.max(0, Math.ceil((targetMs - Date.now()) / 60000));
    const shiftMins = Math.max(0, Math.ceil((shiftEndMs - Date.now()) / 60000));
    await log(
      `HEARTBEAT | cycles=${state.cyclesCompleted} | fixed=${counts.fixed} reverted=${counts.reverted} skipped=${counts.skipped} pending=${counts.pending} | nextCycle~${nextMins}m | shiftLeft~${shiftMins}m`
    );
  }
}

async function main() {
  const onceMode = process.argv.includes('--once');
  const cycleMinutes = parsePositiveNumber(process.env.CYCLE_INTERVAL_MINUTES, 45, 1);
  const heartbeatSeconds = parsePositiveNumber(process.env.HEARTBEAT_SECONDS, 90, 10);
  const shiftHours = parsePositiveNumber(process.env.SHIFT_HOURS, 7, 0.05);

  const cycleMs = cycleMinutes * 60 * 1000;
  const heartbeatMs = heartbeatSeconds * 1000;
  const shiftEndMs = Date.now() + shiftHours * 60 * 60 * 1000;

  if (onceMode) {
    await log('NightDaemon starting in --once mode.');
    await runCycle();
    await log('NightDaemon --once run complete.');
    return;
  }

  await log(
    `NightDaemon overnight shift started | shiftHours=${shiftHours} | cycleInterval=${cycleMinutes}m | heartbeat=${heartbeatSeconds}s`
  );

  while (Date.now() < shiftEndMs) {
    try {
      await runCycle();
    } catch (err) {
      await log(`Cycle error (will retry next cycle): ${err?.stack || err?.message || err}`);
    }

    const nextCycleMs = Date.now() + cycleMs;
    if (Date.now() >= shiftEndMs) break;
    await sleepWithHeartbeat(nextCycleMs, shiftEndMs, heartbeatMs);
  }

  await log('NightDaemon shift duration completed cleanly.');
}

main().catch(async (err) => {
  await log(`Fatal NightDaemon error: ${err?.stack || err?.message || err}`);
  process.exit(1);
});

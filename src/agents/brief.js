import fs from 'node:fs/promises';
import path from 'node:path';

export class Brief {
  constructor(env, logger) {
    this.env = env || process.env;
    this.logger = logger || (async (msg) => console.log(msg));
    this.runsDir = path.join(process.cwd(), 'runs');
  }

  escape(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[ch]));
  }

  formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return 'N/A';
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${hours}h ${minutes}m ${seconds}s`;
  }

  async generate(state) {
    await fs.mkdir(this.runsDir, { recursive: true });
    const queue = Array.isArray(state.queue) ? state.queue : [];
    const fixed = queue.filter((i) => i.status === 'COMMITTED');
    const reverted = queue.filter((i) => i.status === 'REVERTED');
    const skipped = queue.filter((i) => i.risk === 'RISKY' || i.status === 'SKIPPED');
    const pending = queue.filter((i) => ['PENDING', 'PATCHING', 'VERIFYING'].includes(i.status));
    const recoveries = Array.isArray(state.crashRecoveries) ? state.crashRecoveries : [];
    const startedMs = typeof state.shiftStartedAt === 'number' ? state.shiftStartedAt : Date.parse(state.shiftStartedAt || '');
    const duration = Number.isFinite(startedMs) ? this.formatDuration(Date.now() - startedMs) : 'N/A';
    const approvalBranch = state.branchName || fixed[0]?.branchName || 'none';

    const reportData = {
      generatedAt: new Date().toISOString(),
      shiftStartedAt: Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : null,
      duration,
      cyclesCompleted: state.cyclesCompleted || 0,
      approvalBranch,
      omega: state.omega || null,
      crashRecoveries: recoveries,
      counts: {
        total: queue.length,
        fixed: fixed.length,
        reverted: reverted.length,
        skipped: skipped.length,
        pending: pending.length
      },
      fixed,
      reverted,
      skipped,
      pending
    };

    const renderList = (items, emptyText, renderRow) =>
      items.length === 0
        ? `<p class="empty">${this.escape(emptyText)}</p>`
        : `<ul>${items.map(renderRow).join('')}</ul>`;

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>NightDaemon Morning Report</title>
  <style>
    body { margin: 0; background: #0b0f17; color: #e5e7eb; font-family: system-ui, -apple-system, sans-serif; line-height: 1.5; }
    main { max-width: 960px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { margin: 0 0 8px; font-size: 28px; color: #f9fafb; }
    h2 { margin: 0 0 12px; font-size: 18px; color: #f3f4f6; }
    .meta { color: #9ca3af; font-size: 14px; margin-bottom: 24px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 24px; }
    .stat { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 14px; }
    .stat strong { display: block; font-size: 24px; color: #f9fafb; }
    .stat span { font-size: 12px; color: #9ca3af; text-transform: uppercase; letter-spacing: 0.04em; }
    section { background: #111827; border: 1px solid #1f2937; border-radius: 12px; padding: 18px 20px; margin-bottom: 16px; }
    ul { margin: 0; padding-left: 18px; }
    li { margin-bottom: 10px; word-break: break-word; }
    code { background: #1f2937; padding: 2px 6px; border-radius: 5px; font-size: 13px; color: #93c5fd; }
    .empty { color: #9ca3af; font-style: italic; margin: 0; }
    .ok { color: #34d399; }
    .warn { color: #fbbf24; }
    .bad { color: #f87171; }
    .note { color: #cbd5e1; font-size: 13px; display: block; margin-top: 2px; }
  </style>
</head>
<body>
  <main>
    <h1>NightDaemon Morning Report</h1>
    <p class="meta">Generated: ${this.escape(reportData.generatedAt)} · Duration: ${this.escape(duration)} · Cycles: ${this.escape(reportData.cyclesCompleted)} · Branch: <code>${this.escape(approvalBranch)}</code></p>
    <div class="stats">
      <div class="stat"><strong class="ok">${fixed.length}</strong><span>Fixed &amp; Passed</span></div>
      <div class="stat"><strong class="bad">${reverted.length}</strong><span>Tried &amp; Reverted</span></div>
      <div class="stat"><strong class="warn">${skipped.length}</strong><span>Skipped (Risky)</span></div>
      <div class="stat"><strong>${pending.length}</strong><span>Still Pending</span></div>
      <div class="stat"><strong>${recoveries.length}</strong><span>Crash Recoveries</span></div>
    </div>

    <section>
      <h2>1. Fixed &amp; Passed</h2>
      ${renderList(fixed, 'No verified fixes committed yet.', (i) =>
        `<li><code>${this.escape(i.file)}:${this.escape(i.line || 1)}</code> — ${this.escape(i.rule)} <span class="note">Commit: <code>${this.escape(i.commitHash || 'n/a')}</code> · Verified via: ${this.escape(i.verificationMethod || 'checks')} · Attempts: ${this.escape(i.attempts || 1)}</span></li>`
      )}
    </section>

    <section>
      <h2>2. Tried &amp; Reverted (What Broke)</h2>
      ${renderList(reverted, 'No items reverted.', (i) =>
        `<li><code>${this.escape(i.file)}:${this.escape(i.line || 1)}</code> — ${this.escape(i.rule)} <span class="note">Attempts: ${this.escape(i.attempts || 0)} · Reason: ${this.escape(i.failureReason || 'Verification failed')}</span></li>`
      )}
    </section>

    <section>
      <h2>3. Skipped (Too Risky)</h2>
      ${renderList(skipped, 'No risky items flagged.', (i) =>
        `<li><code>${this.escape(i.file)}:${this.escape(i.line || 1)}</code> — ${this.escape(i.rule)} <span class="note">${this.escape(i.message || 'Requires human review')}</span></li>`
      )}
    </section>

    <section>
      <h2>4. Needs Your Approval</h2>
      <p>PR-ready branch: <code>${this.escape(approvalBranch)}</code> (main was never modified; nothing was auto-pushed or auto-merged).</p>
      <p class="note">${fixed.length} commit(s) ready for human diff review. ${pending.length} safe item(s) remain queued for future cycles.</p>
    </section>

    <section>
      <h2>Crash-Recovery Timestamps</h2>
      ${renderList(recoveries, 'No crash recoveries recorded yet.', (r) =>
        `<li><code>${this.escape(typeof r.timestamp === 'number' ? new Date(r.timestamp).toISOString() : r.timestamp)}</code> — resumed <code>${this.escape(r.itemId)}</code> from <code>${this.escape(r.resumedPhase)}</code></li>`
      )}
    </section>

    ${reportData.omega ? `<section><h2>Omega Orchestration Trace</h2><p class="note">Plan: <code>${this.escape(reportData.omega.planId || 'n/a')}</code> · Run: <code>${this.escape(reportData.omega.runId || 'n/a')}</code> · Receipt: <code>${this.escape(reportData.omega.receiptStatus || 'n/a')}</code></p></section>` : ''}
  </main>
</body>
</html>`;

    await fs.writeFile(path.join(this.runsDir, 'morning-report.json.tmp'), JSON.stringify(reportData, null, 2));
    await fs.rename(path.join(this.runsDir, 'morning-report.json.tmp'), path.join(this.runsDir, 'morning-report.json'));
    await fs.writeFile(path.join(this.runsDir, 'morning-report.html.tmp'), html);
    await fs.rename(path.join(this.runsDir, 'morning-report.html.tmp'), path.join(this.runsDir, 'morning-report.html'));

    await this.logger(
      `Brief: Fixed=${fixed.length}, Reverted=${reverted.length}, Skipped=${skipped.length}, Pending=${pending.length}, Recoveries=${recoveries.length}, Branch=${approvalBranch}`
    );
    return reportData;
  }
}

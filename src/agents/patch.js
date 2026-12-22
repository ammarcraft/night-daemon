import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const MAX_ATTEMPTS = 2;

export class Patch {
  constructor(env, logger, saveState) {
    this.env = env || process.env;
    this.logger = logger || (async (msg) => console.log(msg));
    this.saveState = saveState || (async () => {});
    this.repoPath = path.resolve(this.env.TARGET_REPO_PATH || '/workspaces/target-repo');
  }

  async ensureBranch(branchOverride) {
    const branchName = branchOverride || this.env.NIGHT_SHIFT_BRANCH || `night-shift/${new Date().toISOString().slice(0, 10)}`;
    const current = (await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: this.repoPath })).stdout.trim();
    if (current !== branchName) {
      try {
        await execFileAsync('git', ['checkout', branchName], { cwd: this.repoPath });
      } catch {
        await execFileAsync('git', ['checkout', '-b', branchName], { cwd: this.repoPath });
      }
    }
    const verified = (await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: this.repoPath })).stdout.trim();
    if (verified === 'main' || verified === 'master') {
      throw new Error(`Refusing to modify protected branch "${verified}"`);
    }
    return verified;
  }

  toRelPath(file) {
    if (!file) return '';
    const rel = path.isAbsolute(file) ? path.relative(this.repoPath, file) : file;
    return rel.replaceAll('\\', '/');
  }

  async hasFileDiff(relFile) {
    try {
      await execFileAsync('git', ['diff', '--quiet', '--', relFile], { cwd: this.repoPath });
      return false;
    } catch (err) {
      if (err && err.code === 1) return true;
      throw err;
    }
  }

  async revertTracked() {
    await execFileAsync('git', ['checkout', '--', '.'], { cwd: this.repoPath }).catch(async (err) => {
      await this.logger(`Patch: Revert warning: ${err.message}`);
    });
  }

  async verifyTarget(relFile) {
    const absFile = path.join(this.repoPath, relFile);
    const content = await fs.readFile(absFile, 'utf8');
    if (!content.trim()) {
      throw new Error(`Modified file ${relFile} is empty`);
    }

    await execFileAsync('git', ['diff', '--check', '--', relFile], { cwd: this.repoPath });

    const ext = path.extname(relFile);
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      await execFileAsync('node', ['--check', relFile], { cwd: this.repoPath, timeout: 60000 });
      return 'node --check';
    }

    const pkgPath = path.join(this.repoPath, 'package.json');
    const pkgRaw = await fs.readFile(pkgPath, 'utf8').catch(() => null);
    const nodeModulesOk = await fs.access(path.join(this.repoPath, 'node_modules')).then(() => true).catch(() => false);

    if (pkgRaw && nodeModulesOk) {
      const pkg = JSON.parse(pkgRaw);
      const testScript = pkg.scripts?.test || '';
      if (testScript && !testScript.includes('no test specified')) {
        await execFileAsync('npm', ['test'], {
          cwd: this.repoPath,
          timeout: 120000,
          env: { ...process.env, CI: 'true' }
        });
        return 'npm test';
      }

      const tscBin = path.join(this.repoPath, 'node_modules', '.bin', 'tsc');
      const hasTsc = await fs.access(tscBin).then(() => true).catch(() => false);
      if ((ext === '.ts' || ext === '.tsx') && hasTsc) {
        await execFileAsync(tscBin, ['--noEmit'], { cwd: this.repoPath, timeout: 120000 });
        return 'tsc --noEmit';
      }

      const eslintBin = path.join(this.repoPath, 'node_modules', '.bin', 'eslint');
      const hasEslint = await fs.access(eslintBin).then(() => true).catch(() => false);
      if (pkg.scripts?.lint && hasEslint) {
        await execFileAsync('npm', ['run', 'lint'], {
          cwd: this.repoPath,
          timeout: 120000,
          env: { ...process.env, CI: 'true' }
        });
        return 'npm run lint';
      }
    }

    return 'git diff --check (install target node_modules for tsc)';
  }

  async commitFile(relFile, item) {
    await execFileAsync('git', ['add', '--', relFile], { cwd: this.repoPath });
    const message = `fix(night-daemon): ${item.rule || item.id} in ${relFile}`;
    const hasEmail = await execFileAsync('git', ['config', 'user.email'], { cwd: this.repoPath })
      .then((res) => Boolean(res.stdout.trim()))
      .catch(() => false);

    const args = hasEmail
      ? ['commit', '-m', message]
      : ['-c', 'user.name=NightDaemon', '-c', 'user.email=nightdaemon@users.noreply.github.com', 'commit', '-m', message];

    await execFileAsync('git', args, { cwd: this.repoPath });
    const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: this.repoPath });
    return { commitHash: stdout.trim(), commitMessage: message };
  }

  async patch(item, branchOverride) {
    if (item.risk === 'RISKY') {
      await this.saveState('SKIPPED', item.id, { failureReason: 'Classified RISKY (human review required)', updatedAt: new Date().toISOString() });
      return { status: 'SKIPPED' };
    }

    const relFile = this.toRelPath(item.file);
    if (!relFile || relFile.startsWith('..')) {
      const reason = `Invalid or out-of-repo file path: ${item.file || '(empty)'}`;
      await this.saveState('REVERTED', item.id, { failureReason: reason, updatedAt: new Date().toISOString() });
      await this.logger(`Patch: Reverted ${item.id} (${reason})`);
      return { status: 'REVERTED', error: reason };
    }

    const startAttempt = Math.min((item.attempts || 0) + 1, MAX_ATTEMPTS);
    let lastError = 'Unknown patch failure';
    let branchName = branchOverride || '';

    for (let attempt = startAttempt; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        branchName = await this.ensureBranch(branchOverride);
        item.attempts = attempt;

        await this.saveState('PATCHING', item.id, {
          attempts: attempt,
          branchName,
          updatedAt: new Date().toISOString()
        });
        await this.logger(`Patch: [${attempt}/${MAX_ATTEMPTS}] PATCHING ${item.id} (${relFile}:${item.line || 1}) on ${branchName}`);

        const prompt = [
          `Fix only this single issue in "${relFile}" near line ${item.line || 1}.`,
          `Rule: ${item.rule}. Message: ${item.message || item.rule}.`,
          'Make the smallest safe edit directly in that file only.',
          'Do not modify other files, do not run git commit or git push.'
        ].join(' ');

        await execFileAsync(
          'tirion',
          ['--prompt', prompt, '--timeout', '180', '--access', 'auto', '--prompt-permission-mode', 'allow-and-record'],
          { cwd: this.repoPath, timeout: 210000, maxBuffer: 4 * 1024 * 1024 }
        );

        const changed = await this.hasFileDiff(relFile);
        if (!changed) {
          throw new Error(`No git diff produced in ${relFile}`);
        }

        await this.saveState('VERIFYING', item.id, {
          attempts: attempt,
          branchName,
          updatedAt: new Date().toISOString()
        });
        await this.logger(`Patch: [${attempt}/${MAX_ATTEMPTS}] VERIFYING ${item.id}`);

        const verificationMethod = await this.verifyTarget(relFile);
        const { commitHash, commitMessage } = await this.commitFile(relFile, item);
        await this.revertTracked();

        await this.saveState('COMMITTED', item.id, {
          attempts: attempt,
          branchName,
          commitHash,
          commitMessage,
          verificationMethod,
          failureReason: null,
          updatedAt: new Date().toISOString()
        });
        await this.logger(`Patch: COMMITTED ${item.id} (${commitHash}) via ${verificationMethod}`);
        return { status: 'COMMITTED', commitHash, branchName, verificationMethod };
      } catch (err) {
        lastError = (err && err.stderr ? `${err.message} | ${String(err.stderr).slice(0, 300)}` : err.message) || String(err);
        await this.revertTracked();
        await this.logger(`Patch: Attempt ${attempt}/${MAX_ATTEMPTS} failed for ${item.id}: ${lastError}`);
      }
    }

    await this.saveState('REVERTED', item.id, {
      attempts: MAX_ATTEMPTS,
      branchName,
      failureReason: lastError,
      updatedAt: new Date().toISOString()
    });
    await this.logger(`Patch: REVERTED ${item.id} after ${MAX_ATTEMPTS} attempts.`);
    return { status: 'REVERTED', error: lastError, branchName };
  }
}

import fs from 'node:fs/promises';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', 'runs']);
const SCAN_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);
const RISKY_RULE_PATTERN = /security|hotspot|secret|crypto|sql|xss|injection|auth|eval|password|token/i;
const HARDCODED_SECRET_PATTERN = /\b(?:api[_-]?key|secret|password|auth[_-]?token)\s*[:=]\s*['"][^'"]{12,}['"]/i;
const VAR_PATTERN = /\bvar\s+[a-zA-Z_$]/;
const ANY_PATTERN = /:\s*any\b/;
const TODO_PATTERN = /\/\/\s*(?:TODO|FIXME)\b/;

export class Scout {
  constructor(env, logger) {
    this.env = env || process.env;
    this.logger = logger || (async (msg) => console.log(msg));
  }

  extractRelPath(component, projectKey) {
    if (!component) return '';
    const prefix = projectKey ? `${projectKey}:` : '';
    if (prefix && component.startsWith(prefix)) return component.slice(prefix.length);
    const idx = component.indexOf(':');
    return idx >= 0 ? component.slice(idx + 1) : component;
  }

  classifySonarRisk(item, isHotspot) {
    if (isHotspot) return 'RISKY';
    if (item.type === 'VULNERABILITY') return 'RISKY';
    if (item.severity === 'BLOCKER' || item.severity === 'CRITICAL') return 'RISKY';
    if (RISKY_RULE_PATTERN.test(item.rule || '')) return 'RISKY';
    return 'SAFE';
  }

  async scan() {
    const merged = { ...process.env, ...this.env };
    const targetRepo = path.resolve(merged.TARGET_REPO_PATH || '/workspaces/target-repo');
    const sonarUrl = (merged.SONAR_URL || 'https://sonarcloud.io').replace(/\/+$/, '');
    const sonarToken = merged.SONAR_TOKEN;
    const projectKey = merged.SONAR_PROJECT_KEY;

    await this.logger(`Scout: Scanning target repo ${targetRepo}...`);
    let items = [];

    if (sonarToken && projectKey) {
      try {
        items = await this.scanSonarQube(sonarUrl, sonarToken, projectKey);
        await this.logger(`Scout: SonarQube returned ${items.length} items for ${projectKey}.`);
      } catch (err) {
        await this.logger(`Scout: SonarQube scan unavailable (${err.message}); falling back to local static scan.`);
      }
    } else {
      await this.logger('Scout: SONAR_TOKEN/SONAR_PROJECT_KEY not set; using local static scan.');
    }

    if (items.length === 0) {
      items = await this.localFallback(targetRepo);
      await this.logger(`Scout: Local static scan found ${items.length} items.`);
    }

    items.sort((a, b) => {
      if (a.risk === b.risk) return a.id.localeCompare(b.id);
      return a.risk === 'SAFE' ? -1 : 1;
    });

    await fs.mkdir('runs', { recursive: true });
    await fs.writeFile('runs/scout-queue.json.tmp', JSON.stringify(items, null, 2));
    await fs.rename('runs/scout-queue.json.tmp', 'runs/scout-queue.json');

    const safeCount = items.filter((i) => i.risk === 'SAFE').length;
    const riskyCount = items.length - safeCount;
    await this.logger(`Scout: Queue persisted (${safeCount} SAFE, ${riskyCount} RISKY).`);
    return items;
  }

  async scanSonarQube(baseUrl, token, projectKey) {
    const headers = { Authorization: `Bearer ${token}` };
    const issuesUrl = `${baseUrl}/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}&statuses=OPEN,CONFIRMED,REOPENED&ps=100`;
    const hotspotsUrl = `${baseUrl}/api/hotspots/search?projectKey=${encodeURIComponent(projectKey)}&status=TO_REVIEW&ps=100`;

    const issuesRes = await fetch(issuesUrl, { headers });
    if (issuesRes.status === 429) throw new Error('SonarQube API rate limited (429)');
    if (!issuesRes.ok) throw new Error(`SonarQube issues API HTTP ${issuesRes.status}`);
    const issuesData = await issuesRes.json();

    const hotspotsRes = await fetch(hotspotsUrl, { headers });
    if (hotspotsRes.status === 429) throw new Error('SonarQube hotspots API rate limited (429)');
    const hotspotsData = hotspotsRes.ok ? await hotspotsRes.json() : { hotspots: [] };

    const mappedIssues = (issuesData.issues || []).map((issue) => ({
      id: issue.key,
      file: this.extractRelPath(issue.component, projectKey),
      line: issue.line || 1,
      rule: issue.rule || 'sonarqube-issue',
      severity: issue.severity || 'MAJOR',
      type: issue.type || 'CODE_SMELL',
      message: issue.message || issue.rule || 'SonarQube issue',
      risk: this.classifySonarRisk(issue, false),
      source: 'sonarqube',
      status: 'PENDING',
      attempts: 0
    }));

    const mappedHotspots = (hotspotsData.hotspots || []).map((hs) => ({
      id: hs.key,
      file: this.extractRelPath(hs.component, projectKey),
      line: hs.line || 1,
      rule: hs.ruleKey || 'security-hotspot',
      severity: hs.vulnerabilityProbability || 'HIGH',
      type: 'SECURITY_HOTSPOT',
      message: hs.message || 'Security hotspot requires human review',
      risk: 'RISKY',
      source: 'sonarqube',
      status: 'SKIPPED',
      attempts: 0
    }));

    return [...mappedIssues, ...mappedHotspots].map((item) =>
      item.risk === 'RISKY' ? { ...item, status: 'SKIPPED' } : item
    );
  }

  async localFallback(repoPath) {
    const items = [];
    const files = await this.getFiles(repoPath);

    for (const absFile of files) {
      const stat = await fs.stat(absFile).catch(() => null);
      if (!stat || stat.size > 512 * 1024) continue;

      const relFile = path.relative(repoPath, absFile).replaceAll('\\', '/');
      const isTs = relFile.endsWith('.ts') || relFile.endsWith('.tsx');
      const content = await fs.readFile(absFile, 'utf8');
      const lines = content.split(/\r?\n/);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        const lineNo = i + 1;
        const isComment = trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');

        if (!isComment && (line.includes('eval(') || line.includes('new Function('))) {
          items.push(this.makeLocalItem(relFile, lineNo, 'no-eval', 'MAJOR', 'VULNERABILITY', 'Avoid dynamic code execution', 'RISKY'));
        }
        if (!isComment && line.includes('dangerouslySetInnerHTML')) {
          items.push(this.makeLocalItem(relFile, lineNo, 'react-dangerously-set-inner-html', 'MAJOR', 'SECURITY_HOTSPOT', 'Review raw HTML rendering for XSS', 'RISKY'));
        }
        if (!isComment && !line.includes('process.env') && !/placeholder|example|className/i.test(line) && HARDCODED_SECRET_PATTERN.test(line)) {
          items.push(this.makeLocalItem(relFile, lineNo, 'hardcoded-secret', 'CRITICAL', 'VULNERABILITY', 'Possible hardcoded secret or token', 'RISKY'));
        }
        if (!isComment && VAR_PATTERN.test(line)) {
          items.push(this.makeLocalItem(relFile, lineNo, 'no-var', 'MINOR', 'CODE_SMELL', 'Replace var with const or let', 'SAFE'));
        }
        if (!isComment && line.includes('console.log(')) {
          items.push(this.makeLocalItem(relFile, lineNo, 'no-console', 'INFO', 'CODE_SMELL', 'Remove leftover console.log statement', 'SAFE'));
        }
        if (!isComment && isTs && ANY_PATTERN.test(line)) {
          items.push(this.makeLocalItem(relFile, lineNo, 'no-explicit-any', 'MINOR', 'CODE_SMELL', 'Replace explicit any with a narrower TypeScript type', 'SAFE'));
        }
        if (TODO_PATTERN.test(line)) {
          items.push(this.makeLocalItem(relFile, lineNo, 'todo-comment', 'INFO', 'CODE_SMELL', 'Resolve or clean up TODO/FIXME comment', 'SAFE'));
        }
      }
    }

    return items;
  }

  makeLocalItem(file, line, rule, severity, type, message, risk) {
    return {
      id: `local:${rule}:${file}:${line}`,
      file,
      line,
      rule,
      severity,
      type,
      message,
      risk,
      source: 'local-static',
      status: risk === 'RISKY' ? 'SKIPPED' : 'PENDING',
      attempts: 0
    };
  }

  async getFiles(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const nested = await Promise.all(
      entries.map(async (entry) => {
        if (SKIP_DIRS.has(entry.name)) return [];
        const full = path.resolve(dir, entry.name);
        if (entry.isDirectory()) return this.getFiles(full);
        if (entry.name.endsWith('.d.ts')) return [];
        return SCAN_EXTS.has(path.extname(entry.name)) ? [full] : [];
      })
    );
    return nested.flat();
  }
}

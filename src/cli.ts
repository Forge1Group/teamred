#!/usr/bin/env node

import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, basename, join } from "node:path";
import { execSync } from "node:child_process";

// ── Config ─────────────────────────────────────────────────

const API_URL = "https://vqffjxmenskjjhjmbspa.supabase.co/functions/v1";
const POLL_INTERVAL = 3000;
const MAX_WAIT = 600000; // 10 minutes

interface Config {
  apiKey?: string;
  apiUrl?: string;
  threshold?: number;    // risk score threshold for exit code 1
  format?: "terminal" | "json" | "markdown";
  ignore?: string[];
}

// ── Helpers ────────────────────────────────────────────────

function loadConfig(): Config {
  const paths = [
    resolve(process.cwd(), ".teamredrc.json"),
    resolve(process.cwd(), ".teamredrc"),
    resolve(process.env.HOME || "~", ".teamredrc.json"),
  ];

  for (const p of paths) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, "utf-8"));
      } catch { /* ignore bad config */ }
    }
  }
  return {};
}

function getApiKey(config: Config): string {
  const key = process.env.TEAMRED_API_KEY || config.apiKey;
  if (!key) {
    console.error("Error: No API key found.");
    console.error("Set TEAMRED_API_KEY env var or add apiKey to .teamredrc.json");
    process.exit(1);
  }
  return key;
}

function color(text: string, code: string): string {
  if (!process.stdout.isTTY) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

const red = (t: string) => color(t, "31");
const yellow = (t: string) => color(t, "33");
const green = (t: string) => color(t, "32");
const cyan = (t: string) => color(t, "36");
const bold = (t: string) => color(t, "1");
const dim = (t: string) => color(t, "2");

function severityColor(severity: string): string {
  switch (severity.toUpperCase()) {
    case "CRITICAL": return red(severity);
    case "HIGH": return red(severity);
    case "MEDIUM": return yellow(severity);
    case "LOW": return green(severity);
    default: return severity;
  }
}

// ── API Client ─────────────────────────────────────────────

async function startDebate(code: string, filename: string, apiKey: string, apiUrl: string): Promise<string> {
  const res = await fetch(`${apiUrl}/debate-start`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
      "apikey": apiKey,
    },
    body: JSON.stringify({ code, filename }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`debate-start failed (${res.status}): ${err}`);
  }

  const data = await res.json();
  return data.debateId;
}

async function pollStatus(debateId: string, apiKey: string, apiUrl: string): Promise<any> {
  const res = await fetch(`${apiUrl}/debate-status?id=${debateId}`, {
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "apikey": apiKey,
    },
  });

  if (!res.ok) throw new Error(`debate-status failed (${res.status})`);
  return res.json();
}

async function waitForResult(debateId: string, apiKey: string, apiUrl: string): Promise<any> {
  const start = Date.now();
  let lastAgentCount = 0;

  while (Date.now() - start < MAX_WAIT) {
    const status = await pollStatus(debateId, apiKey, apiUrl);

    // Show progress
    const agents = status.agents || [];
    const completed = agents.filter((a: any) => a.status === "complete").length;
    if (completed > lastAgentCount) {
      const names = agents
        .filter((a: any) => a.status === "complete")
        .map((a: any) => a.agent)
        .join(", ");
      process.stderr.write(`\r${dim(`[${completed}/9 agents]`)} ${names}  `);
      lastAgentCount = completed;
    }

    if (status.status === "complete") {
      process.stderr.write("\n");
      return status;
    }

    if (status.status === "error") {
      throw new Error(status.error || "Debate failed");
    }

    await new Promise((r) => setTimeout(r, POLL_INTERVAL));
  }

  throw new Error("Debate timed out");
}

// ── Output Formatters ──────────────────────────────────────

function formatTerminal(result: any): string {
  const lines: string[] = [];

  lines.push("");
  lines.push(bold("  TEAMRED VERDICT"));
  lines.push("");

  // Score bar
  const score = result.riskScore || 0;
  const verdict = result.verdict || "UNKNOWN";
  const barWidth = 40;
  const filled = Math.round((score / 100) * barWidth);
  const bar = "\u2588".repeat(filled) + "\u2591".repeat(barWidth - filled);

  let verdictColored: string;
  if (score > 70) verdictColored = red(bold(verdict));
  else if (score > 30) verdictColored = yellow(bold(verdict));
  else verdictColored = green(bold(verdict));

  lines.push(`  Risk Score: ${bold(String(score))}/100  ${verdictColored}`);
  lines.push(`  ${dim("[")}${score > 70 ? red(bar) : score > 30 ? yellow(bar) : green(bar)}${dim("]")}`);
  lines.push("");

  // Findings
  const phases = result.phases || {};
  let allFindings: any[] = [];

  for (const [agent, data] of Object.entries(phases) as any[]) {
    if (!data?.output) continue;
    try {
      const parsed = typeof data.output === "string" ? JSON.parse(data.output) : data.output;
      const findings = parsed.findings || parsed.chains || [];
      for (const f of findings) {
        allFindings.push({ ...f, agent });
      }
    } catch { /* skip unparseable */ }
  }

  // Sort by severity
  const order: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  allFindings.sort((a, b) => (order[a.severity] ?? 4) - (order[b.severity] ?? 4));

  if (allFindings.length > 0) {
    lines.push(bold(`  ${allFindings.length} findings:`));
    lines.push("");

    for (const f of allFindings) {
      const sev = severityColor(f.severity || "UNKNOWN");
      const line = f.line ? dim(`:${f.line}`) : "";
      lines.push(`  ${sev}  ${f.title || f.name || "Unnamed finding"}${line}`);
      if (f.description) {
        lines.push(`         ${dim(f.description.slice(0, 120))}`);
      }
    }
  } else {
    lines.push(green("  No findings. Code looks clean."));
  }

  lines.push("");
  lines.push(dim("  \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500"));
  lines.push(dim("  teamred.me \u2014 We exploit them, so others can't."));
  lines.push("");

  return lines.join("\n");
}

function formatJson(result: any): string {
  return JSON.stringify({
    riskScore: result.riskScore,
    verdict: result.verdict,
    filename: result.filename,
    agents: result.agents,
    phases: result.phases,
  }, null, 2);
}

function formatMarkdown(result: any): string {
  const score = result.riskScore || 0;
  const verdict = result.verdict || "UNKNOWN";
  let md = `# TeamRed Report \u2014 ${result.filename || "untitled"}\n\n`;
  md += `**Risk Score:** ${score}/100 | **Verdict:** ${verdict}\n\n`;
  md += `---\n\n`;

  const phases = result.phases || {};
  for (const [agent, data] of Object.entries(phases) as any[]) {
    if (!data?.output) continue;
    md += `## ${agent}\n\n`;
    try {
      const parsed = typeof data.output === "string" ? JSON.parse(data.output) : data.output;
      const findings = parsed.findings || parsed.chains || [];
      for (const f of findings) {
        md += `- **${f.severity || "?"}** \u2014 ${f.title || f.name || "Finding"}`;
        if (f.line) md += ` (line ${f.line})`;
        md += `\n`;
        if (f.description) md += `  ${f.description}\n`;
      }
    } catch {
      md += `\`\`\`\n${String(data.output).slice(0, 500)}\n\`\`\`\n`;
    }
    md += `\n`;
  }

  return md;
}

// ── Commands ───────────────────────────────────────────────

async function reviewCommand(filePath: string, config: Config) {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    console.error(`File not found: ${resolved}`);
    process.exit(1);
  }

  const code = readFileSync(resolved, "utf-8");
  const filename = basename(resolved);
  const apiKey = getApiKey(config);
  const apiUrl = config.apiUrl || API_URL;
  const threshold = config.threshold ?? 30;
  const format = config.format || "terminal";

  console.error(bold(`\n  TEAMRED \u2014 reviewing ${cyan(filename)}...\n`));

  const debateId = await startDebate(code, filename, apiKey, apiUrl);
  console.error(dim(`  Debate ${debateId} started. 9 agents deploying...\n`));

  const result = await waitForResult(debateId, apiKey, apiUrl);

  // Output
  switch (format) {
    case "json":
      console.log(formatJson(result));
      break;
    case "markdown":
      console.log(formatMarkdown(result));
      break;
    default:
      console.log(formatTerminal(result));
  }

  // Exit code based on threshold
  const score = result.riskScore || 0;
  if (score > threshold) {
    process.exit(1);
  }
}

async function installHookCommand() {
  const gitDir = resolve(process.cwd(), ".git");
  if (!existsSync(gitDir)) {
    console.error("Error: Not a git repository. Run this from your repo root.");
    process.exit(1);
  }

  const hooksDir = join(gitDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });

  const hookPath = join(hooksDir, "pre-push");

  const hookScript = `#!/bin/sh
# TeamRed pre-push hook — scans changed files before pushing
# Installed by: npx teamred install-hook
# Remove by deleting this file: rm .git/hooks/pre-push

echo ""
echo "  TEAMRED — scanning changed files before push..."
echo ""

# Get list of changed files vs remote
CHANGED_FILES=$(git diff --name-only @{push}.. 2>/dev/null || git diff --name-only HEAD~1)

# Filter to code files only
CODE_FILES=$(echo "$CHANGED_FILES" | grep -E '\\.(ts|tsx|js|jsx|py|go|rs|java|rb|php|c|cpp|cs|swift|kt)$' || true)

if [ -z "$CODE_FILES" ]; then
  echo "  No code files changed. Skipping scan."
  exit 0
fi

# Count files
FILE_COUNT=$(echo "$CODE_FILES" | wc -l | tr -d ' ')
echo "  Scanning $FILE_COUNT changed file(s)..."
echo ""

# Scan each file
FAILED=0
for FILE in $CODE_FILES; do
  if [ -f "$FILE" ]; then
    npx teamred review "$FILE" --format terminal
    if [ $? -ne 0 ]; then
      FAILED=1
    fi
  fi
done

if [ $FAILED -ne 0 ]; then
  echo ""
  echo "  PUSH BLOCKED — TeamRed found vulnerabilities above threshold."
  echo "  Run 'npx teamred review <file>' for details."
  echo "  Use 'git push --no-verify' to bypass (not recommended)."
  echo ""
  exit 1
fi

exit 0
`;

  writeFileSync(hookPath, hookScript, { mode: 0o755 });
  console.log(green("\n  \u2713 Pre-push hook installed at .git/hooks/pre-push\n"));
  console.log(dim("  Every push will now scan changed code files with TeamRed."));
  console.log(dim("  Set TEAMRED_API_KEY env var or create .teamredrc.json with your key."));
  console.log(dim("  To remove: rm .git/hooks/pre-push\n"));
}

function printHelp() {
  console.log(`
  ${bold("TEAMRED")} \u2014 Adversarial code review

  ${bold("Usage:")}
    teamred review <file>           Scan a file with 9 AI agents
    teamred install-hook            Install git pre-push hook
    teamred help                    Show this help

  ${bold("Options:")}
    --format <terminal|json|md>     Output format (default: terminal)
    --threshold <0-100>             Fail threshold (default: 30)
    --api-key <key>                 API key (or set TEAMRED_API_KEY)

  ${bold("Config:")}
    Create .teamredrc.json in your project root:
    {
      "apiKey": "your-key",
      "threshold": 30,
      "format": "terminal",
      "ignore": ["node_modules", "dist"]
    }

  ${bold("Examples:")}
    npx teamred review src/api.ts
    npx teamred review src/api.ts --format json
    npx teamred review src/api.ts --threshold 50
    TEAMRED_API_KEY=xxx npx teamred review src/api.ts

  ${dim("teamred.me \u2014 We exploit them, so others can't.")}
`);
}

// ── CLI Entry Point ────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const config = loadConfig();

  // Parse flags
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--format" && args[i + 1]) {
      config.format = args[++i] as any;
    } else if (args[i] === "--threshold" && args[i + 1]) {
      config.threshold = parseInt(args[++i], 10);
    } else if (args[i] === "--api-key" && args[i + 1]) {
      config.apiKey = args[++i];
    }
  }

  const command = args.find((a) => !a.startsWith("--"));

  switch (command) {
    case "review": {
      const file = args[args.indexOf("review") + 1];
      if (!file || file.startsWith("--")) {
        console.error("Usage: teamred review <file>");
        process.exit(1);
      }
      await reviewCommand(file, config);
      break;
    }
    case "install-hook":
      await installHookCommand();
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      printHelp();
      break;
  }
}

main().catch((err) => {
  console.error(red(`\n  Error: ${err.message}\n`));
  process.exit(1);
});

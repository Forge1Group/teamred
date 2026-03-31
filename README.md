# TeamRed

**We don't scan for vulnerabilities. We exploit them, so others can't.**

9 AI agents run adversarial code review on your code — security scanning, red team exploit chains, performance analysis, schema validation, and more.

## Quick Start

```bash
npx teamred review src/api.ts
```

## Install Pre-Push Hook

```bash
npx teamred install-hook
```

Every `git push` will scan changed code files. Push is blocked if the risk score exceeds the threshold.

## GitHub Action

```yaml
- uses: forge1group/teamred-action@v1
  with:
    api-key: ${{ secrets.TEAMRED_API_KEY }}
    threshold: 30
```

## Config

Create `.teamredrc.json` in your project root:

```json
{
  "apiKey": "your-key",
  "threshold": 30,
  "format": "terminal"
}
```

Or set `TEAMRED_API_KEY` env var.

## Output Formats

- `terminal` — colored terminal output (default)
- `json` — machine-readable JSON
- `markdown` — for CI comments and docs

## How It Works

1. Your code is sent to TeamRed's 9-agent pipeline
2. Code analysis → Security scan → Performance → Schema → User/Admin personas → Red team exploit chains → Conflict resolution → Final verdict
3. Risk score (0-100) and findings returned
4. Score above threshold = blocked push / failed CI check

## License

AGPL-3.0

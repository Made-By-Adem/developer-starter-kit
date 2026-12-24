#!/usr/bin/env node
// Global PreToolUse (Edit|Write|MultiEdit) and UserPromptSubmit hook.
// It reminds Claude which skill to run when the work looks risky:
//
//   - Claude is about to edit a file in a risky area (payments, auth, uploads,
//     webhooks, tenant data, AI agents, secrets): "run threat-model first".
//   - A planning prompt mentions such an area: same reminder, and for a large
//     plan also "run red-team on the plan before building".
//   - A prompt says a fix or an e2e test keeps failing: "stop patching, run
//     science" (the two-fixes rule).
//
// It only ever ADDS a short note to Claude's context (additionalContext). It
// never blocks, never asks for permission, never changes a file in the project.
// Each reminder is given once per session per area (the two-fixes note twice),
// so a long session does not fill up with the same text. Any error prints `{}`
// and exits 0: a broken hook must never stop a session.
//
// State:  <hooks dir>/state/<session_id>.json  (dedupe; files older than 7 days are removed)
// Log:    <config dir>/logs/suggest-skill.jsonl (counts and area names only, never prompt text)
// Off:    set SUGGEST_SKILL=off in the `env` section of settings.json
// Stats:  node ~/.claude/hooks/suggest-skill-stats.cjs

const fs = require('fs');
const os = require('os');
const path = require('path');

const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// One entry per area. `path` is matched against a lowercased, hyphen-separated
// version of the file path (useSession.ts -> use-session.ts) with a word start
// in front of the term. `prompt` adds plain-language words for prompts.
const CATEGORIES = [
  {
    key: 'payments',
    label: 'payments or subscriptions',
    path: /(?<![a-z])(billing|payment|stripe|revenue-?cat|entitlement|subscription|dunning)/,
    prompt: /(?<![a-z])(billing|payment|betaling|betalen|stripe|revenue-?cat|entitlement|subscription|abonnement|dunning)/,
  },
  {
    key: 'webhooks',
    label: 'webhooks',
    path: /(?<![a-z])webhook/,
    prompt: /(?<![a-z])webhook/,
  },
  {
    key: 'auth',
    label: 'login, sessions or 2FA',
    path: /(?<![a-z])(auth(?!or)|login|session|magic|2fa|totp)/,
    prompt: /(?<![a-z])(auth(?!or)|login|inlog|inloggen|magic[- ]link|2fa|totp|wachtwoord|password)/,
  },
  {
    key: 'uploads',
    label: 'file uploads',
    path: /(?<![a-z])(upload|avatar)/,
    prompt: /(?<![a-z])(upload|avatar)/,
  },
  {
    key: 'tenant-data',
    label: 'tenant, school or child data, or database access rules',
    path: /(?<![a-z])(rls|migrations?|polic(y|ies)|tenant|organi[sz]ation|school|child)/,
    prompt: /(?<![a-z])(rls|migrations?|migratie|polic(y|ies)|tenant|organi[sz]ation|organisatie|school|scholen|child|children|kinderen)/,
  },
  {
    key: 'agents',
    label: 'AI agents or MCP',
    path: /(?<![a-z])mcp/,
    prompt: /(?<![a-z])mcp(?![a-z])/,
  },
  {
    key: 'secrets',
    label: 'secrets, API keys or tokens',
    path: /(?<![a-z])(api[-_]?key|secret|token)/,
    prompt: /(?<![a-z])(api[-_]?key|secret)/,
  },
];

// Paths that never count: docs, assets, lock files, build output, config dirs.
const SKIP_EXT = /\.(md|mdx|txt|lock|log|png|jpe?g|gif|svg|webp|ico|pdf)$/i;
const SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|coverage|\.next|\.nuxt|\.output|\.claude[^/]*|\.openclaw)(\/|$)/;
// Words that contain a category term but mean something else.
const NOISE = /(design[-_.]?tokens?|(privacy|cookie|terms)[-_]polic(y|ies)|child[-_]?process)/g;

const PLAN_WORD = /(?<![a-z])(implementatieplan|plan|plannen|planning|ontwerp|architectuur|architecture)(?![a-z])/;
const BIG_PLAN = /(?<![a-z])(groot|grote|omvangrijk|large|big|major)(?![a-z])|nieuwe (dienst|service)|new service|koppeling|integratie|integration/;
const MANY_FILES = /(\d+)\s*(bestanden|files)/;
const TWO_FIXES = [
  [/(?<![a-z])fix/, /(?<![a-z])(e2e|end-to-end)/],
  [/nog steeds|still|weer (dezelfde|hetzelfde)|same (error|failure)/, /fout|error|faalt|fail|kapot|broken/],
];

const LIMITS = { 'two-fixes': 2 };

function normalisePath(file) {
  return file
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[_.]/g, '-')
    .replace(NOISE, '');
}

function categoriesForPath(file, cwd) {
  if (typeof file !== 'string' || !file) return [];
  let rel = file;
  if (cwd && file.startsWith(cwd + path.sep)) rel = file.slice(cwd.length + 1);
  else rel = file.split(path.sep).slice(-3).join('/');
  const slashed = rel.split(path.sep).join('/');
  if (SKIP_EXT.test(slashed) || SKIP_DIR.test('/' + slashed)) return [];
  const text = normalisePath(slashed);
  return CATEGORIES.filter((c) => c.path.test(text));
}

function categoriesForPrompt(prompt) {
  const text = prompt.toLowerCase().replace(NOISE, '');
  return CATEGORIES.filter((c) => c.prompt.test(text));
}

function isBigPlan(prompt) {
  const text = prompt.toLowerCase();
  if (BIG_PLAN.test(text)) return true;
  const m = text.match(MANY_FILES);
  return Boolean(m && Number(m[1]) > 8);
}

function isTwoFixes(prompt) {
  const text = prompt.toLowerCase();
  return TWO_FIXES.some(([a, b]) => a.test(text) && b.test(text));
}

// Pure decision: returns the reminders to give now, given what was given before.
// `given` maps a reminder key to how many times it was already given.
function decide(hook, given) {
  const event = hook.hook_event_name;
  const wanted = []; // [{ key, text }]

  if (event === 'PreToolUse') {
    const tool = hook.tool_name;
    if (!/^(Edit|Write|MultiEdit)$/.test(tool || '')) return [];
    const file = hook.tool_input && hook.tool_input.file_path;
    for (const c of categoriesForPath(file, hook.cwd)) {
      wanted.push({
        key: c.key,
        text: `This touches ${c.label} (${path.basename(file)}). If no threat-model was done for this change in this session, run the threat-model skill first (or say why not).`,
      });
    }
  } else if (event === 'UserPromptSubmit') {
    const prompt = typeof hook.prompt === 'string' ? hook.prompt.slice(0, 20000) : '';
    if (!prompt) return [];
    if (PLAN_WORD.test(prompt.toLowerCase())) {
      const cats = categoriesForPrompt(prompt);
      for (const c of cats) {
        wanted.push({
          key: c.key,
          text: `This plan touches ${c.label}. If no threat-model was done for this change in this session, run the threat-model skill first (or say why not).`,
        });
      }
      if (cats.length && isBigPlan(prompt)) {
        wanted.push({
          key: 'red-team',
          text: 'This looks like a large plan (many files, or a new service or integration). Run the red-team skill on the plan before building.',
        });
      }
    }
    if (isTwoFixes(prompt)) {
      wanted.push({
        key: 'two-fixes',
        text: 'A fix or e2e test keeps failing. If the same error survived two fixes, stop patching and start a fresh diagnosis with the science skill. If this is an incident or a bug that keeps coming back, use root-cause afterwards.',
      });
    }
  }

  return wanted.filter((w) => (given[w.key] || 0) < (LIMITS[w.key] || 1));
}

function stateDir() {
  return process.env.SUGGEST_SKILL_STATE_DIR || path.join(__dirname, 'state');
}

function logDir() {
  if (process.env.SUGGEST_SKILL_LOG_DIR) return process.env.SUGGEST_SKILL_LOG_DIR;
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(configDir, 'logs');
}

function cleanOldState(dir, now) {
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > STATE_MAX_AGE_MS) fs.unlinkSync(file);
    } catch { /* another run removed it */ }
  }
}

function run(input) {
  const hook = JSON.parse(input);
  if (process.env.SUGGEST_SKILL === 'off') return {};

  const now = Date.now();
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  cleanOldState(dir, now);

  const session = String(hook.session_id || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  const file = path.join(dir, `${session}.json`);
  let state = { given: {} };
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state.given) state.given = {};
  } catch { /* first reminder of this session */ }

  const due = decide(hook, state.given);
  if (!due.length) return {};

  for (const w of due) state.given[w.key] = (state.given[w.key] || 0) + 1;
  state.transcript_path = hook.transcript_path || state.transcript_path || null;
  state.cwd = hook.cwd || state.cwd || null;
  state.updated = new Date(now).toISOString();
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
  fs.renameSync(`${file}.tmp`, file);

  try {
    const logs = logDir();
    fs.mkdirSync(logs, { recursive: true });
    fs.appendFileSync(
      path.join(logs, 'suggest-skill.jsonl'),
      due.map((w) => JSON.stringify({
        time: new Date(now).toISOString(),
        session: hook.session_id || null,
        event: hook.hook_event_name,
        key: w.key,
        transcript: hook.transcript_path || null,
      })).join('\n') + '\n',
    );
  } catch { /* the log is optional */ }

  return {
    hookSpecificOutput: {
      hookEventName: hook.hook_event_name,
      additionalContext: due.map((w) => w.text).join(' '),
    },
  };
}

module.exports = { decide, categoriesForPath, categoriesForPrompt, isBigPlan, isTwoFixes };

if (require.main === module) {
  let input = '';
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    let out = {};
    try {
      out = run(input);
    } catch {
      out = {}; // never block on hook failure
    }
    process.stdout.write(JSON.stringify(out));
    process.exit(0);
  });
}

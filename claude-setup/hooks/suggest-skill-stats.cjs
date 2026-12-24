#!/usr/bin/env node
// Shows whether the suggest-skill.cjs reminders lead to anything: how many
// reminders were given, and in how many of those sessions the matching skill
// (threat-model, red-team, science, root-cause) was run afterwards.
//
//   node ~/.claude/hooks/suggest-skill-stats.cjs            last 14 days
//   node ~/.claude/hooks/suggest-skill-stats.cjs --days 7
//
// It reads <config dir>/logs/suggest-skill.jsonl of every Claude config folder
// next to ~/.claude (~/.claude, ~/.claude-ac2, ...) and the session transcripts
// those lines point to. Read-only. Prompt text is never printed.

const fs = require('fs');
const os = require('os');
const path = require('path');

const daysArg = process.argv.indexOf('--days');
const days = daysArg > -1 ? Number(process.argv[daysArg + 1]) || 14 : 14;
const since = Date.now() - days * 24 * 60 * 60 * 1000;

// Which skill answers which reminder.
const ANSWERS = {
  'red-team': ['red-team'],
  'two-fixes': ['science', 'root-cause'],
};
const THREAT_MODEL = ['threat-model'];
const WATCHED = ['threat-model', 'red-team', 'science', 'root-cause'];

function configDirs() {
  const home = os.homedir();
  const dirs = new Set();
  if (process.env.CLAUDE_CONFIG_DIR) dirs.add(process.env.CLAUDE_CONFIG_DIR);
  for (const name of fs.readdirSync(home)) {
    if (name === '.claude' || name.startsWith('.claude-')) dirs.add(path.join(home, name));
  }
  return [...dirs];
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

// Skill runs in a transcript: [{ skill, time }]. Covers the Skill tool and a
// typed slash command such as /threat-model.
const skillCache = new Map();
function skillRuns(transcript) {
  if (!transcript) return [];
  if (skillCache.has(transcript)) return skillCache.get(transcript);
  const runs = [];
  for (const line of readLines(transcript)) {
    if (!line.includes('threat-model') && !line.includes('red-team') && !line.includes('science') && !line.includes('root-cause')) continue;
    const entry = parse(line);
    if (!entry) continue;
    const time = Date.parse(entry.timestamp) || 0;
    const content = entry.message && entry.message.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'tool_use' && block.name === 'Skill' && block.input && typeof block.input.skill === 'string') {
          runs.push({ skill: block.input.skill.replace(/^.*:/, ''), time });
        }
      }
    }
    if (entry.type === 'user') {
      const text = typeof content === 'string' ? content : '';
      const m = text.match(/<command-name>\/?([a-z-]+:)?([a-z-]+)<\/command-name>/);
      if (m) runs.push({ skill: m[2], time });
    }
  }
  skillCache.set(transcript, runs);
  return runs;
}

// First reminder per session and area.
const reminders = new Map();
for (const dir of configDirs()) {
  for (const line of readLines(path.join(dir, 'logs', 'suggest-skill.jsonl'))) {
    const r = parse(line);
    if (!r || !r.key) continue;
    const time = Date.parse(r.time) || 0;
    if (time < since) continue;
    const id = `${r.session}:${r.key}`;
    if (!reminders.has(id) || reminders.get(id).time > time) reminders.set(id, { ...r, time });
  }
}

const perKey = {};
const missingTranscripts = new Set();
for (const r of reminders.values()) {
  const row = (perKey[r.key] ??= { given: 0, followed: 0 });
  row.given += 1;
  const wanted = ANSWERS[r.key] || THREAT_MODEL;
  if (r.transcript && !fs.existsSync(r.transcript)) missingTranscripts.add(r.transcript);
  // 2 minutes of slack: the skill may be run in the same turn as the reminder.
  const followed = skillRuns(r.transcript).some((s) => wanted.includes(s.skill) && s.time >= r.time - 120000);
  if (followed) row.followed += 1;
}

const sessions = new Set([...reminders.values()].map((r) => r.session));
console.log(`suggest-skill, last ${days} days`);
console.log(`Reminders given: ${reminders.size} (in ${sessions.size} sessions)\n`);
console.log('Area             given  skill run afterwards');
for (const [key, row] of Object.entries(perKey).sort((a, b) => b[1].given - a[1].given)) {
  const pct = Math.round((row.followed / row.given) * 100);
  const wanted = (ANSWERS[key] || THREAT_MODEL).join('/');
  console.log(`${key.padEnd(16)} ${String(row.given).padStart(5)}  ${String(row.followed).padStart(3)} (${pct}%)  ${wanted}`);
}

// Context: how often the watched skills run at all in the sessions that got a reminder.
const totals = Object.fromEntries(WATCHED.map((s) => [s, 0]));
for (const transcript of new Set([...reminders.values()].map((r) => r.transcript).filter(Boolean))) {
  for (const s of skillRuns(transcript)) if (s.skill in totals) totals[s.skill] += 1;
}
console.log('\nSkill runs in those sessions: ' + WATCHED.map((s) => `${s} ${totals[s]}`).join(', '));
if (missingTranscripts.size) console.log(`Transcripts no longer on disk: ${missingTranscripts.size} (counted as "no skill run")`);
console.log('\nA reminder that was answered with "not needed, because ..." counts as no skill run here.');

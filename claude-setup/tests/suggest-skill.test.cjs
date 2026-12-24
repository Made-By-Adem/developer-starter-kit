// Run: node --test claude-setup/tests/suggest-skill.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'hooks', 'suggest-skill.cjs');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suggest-skill-'));
  return { state: path.join(root, 'state'), logs: path.join(root, 'logs'), root };
}

function run(input, box, extraEnv = {}) {
  const result = spawnSync('node', [HOOK], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: {
      ...process.env,
      SUGGEST_SKILL_STATE_DIR: box.state,
      SUGGEST_SKILL_LOG_DIR: box.logs,
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  return { status: result.status, out: JSON.parse(result.stdout), raw: result.stdout };
}

const edit = (file, session = 's1') => ({
  hook_event_name: 'PreToolUse',
  session_id: session,
  cwd: '/work/app',
  tool_name: 'Edit',
  tool_input: { file_path: file },
  transcript_path: '/tmp/t.jsonl',
});

const prompt = (text, session = 's1') => ({
  hook_event_name: 'UserPromptSubmit',
  session_id: session,
  cwd: '/work/app',
  prompt: text,
  transcript_path: '/tmp/t.jsonl',
});

const context = (r) => r.out.hookSpecificOutput && r.out.hookSpecificOutput.additionalContext;

test('a risky path gives a threat-model reminder in the hook output format', () => {
  const box = sandbox();
  const r = run(edit('/work/app/server/src/services/stripeWebhookService.js'), box);
  assert.equal(r.status, 0);
  assert.equal(r.out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(context(r), /threat-model/);
  assert.match(context(r), /payments or subscriptions/);
  assert.match(context(r), /webhooks/);
  assert.equal(r.out.permissionDecision, undefined);
  assert.equal(r.out.decision, undefined);
});

test('the same area a second time in the same session gives nothing', () => {
  const box = sandbox();
  assert.ok(context(run(edit('/work/app/src/billing/plan.ts'), box)));
  assert.deepEqual(run(edit('/work/app/src/billing/invoice.ts'), box).out, {});
});

test('a different session gets the reminder again', () => {
  const box = sandbox();
  assert.ok(context(run(edit('/work/app/src/billing/plan.ts', 'a'), box)));
  assert.ok(context(run(edit('/work/app/src/billing/plan.ts', 'b'), box)));
});

test('a different area in the same session still gets its own reminder', () => {
  const box = sandbox();
  assert.ok(context(run(edit('/work/app/src/billing/plan.ts'), box)));
  assert.match(context(run(edit('/work/app/src/auth/login.ts'), box)), /login, sessions or 2FA/);
});

test('a neutral path gives nothing', () => {
  const box = sandbox();
  assert.deepEqual(run(edit('/work/app/src/components/Button.vue'), box).out, {});
});

test('docs, lock files, build output and design tokens are ignored', () => {
  const box = sandbox();
  for (const file of [
    '/work/app/DOCUMENTATION/billing.md',
    '/work/app/node_modules/stripe/index.js',
    '/work/app/src/styles/design-tokens.css',
    '/work/app/src/pages/privacy-policy.vue',
    '/work/app/src/utils/child_process_helper.js',
    '/work/app/package-lock.json.lock',
  ]) {
    assert.deepEqual(run(edit(file), box).out, {}, file);
  }
});

test('the project folder name alone does not trigger', () => {
  const box = sandbox();
  const input = edit('/work/school-app/src/components/Button.vue');
  input.cwd = '/work/school-app';
  assert.deepEqual(run(input, box).out, {});
});

test('camelCase file names are split into words', () => {
  const box = sandbox();
  assert.match(context(run(edit('/work/app/src/composables/useSession.ts'), box)), /login, sessions or 2FA/);
  assert.match(context(run(edit('/work/app/src/lib/RevenueCat.ts'), box)), /payments/);
});

test('tools other than Edit, Write and MultiEdit are ignored', () => {
  const box = sandbox();
  const input = edit('/work/app/src/billing/plan.ts');
  input.tool_name = 'Read';
  assert.deepEqual(run(input, box).out, {});
});

test('a planning prompt with a risk word gives the reminder', () => {
  const box = sandbox();
  const r = run(prompt('Maak een implementatieplan voor betalingen met Stripe'), box);
  assert.equal(r.out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(context(r), /threat-model/);
  assert.doesNotMatch(context(r), /red-team/);
});

test('a large plan with a risk word adds the red-team reminder', () => {
  const box = sandbox();
  const r = run(prompt('Ontwerp een grote nieuwe koppeling voor uploads van scholen'), box);
  assert.match(context(r), /threat-model/);
  assert.match(context(r), /red-team/);
  const many = run(prompt('plan for login changes in 12 files'), sandbox());
  assert.match(context(many), /red-team/);
  const few = run(prompt('plan for login changes in 4 files'), sandbox());
  assert.doesNotMatch(context(few), /red-team/);
});

test('a risk word without a planning word gives nothing', () => {
  const box = sandbox();
  assert.deepEqual(run(prompt('Waarom is de upload van avatars traag?'), box).out, {});
});

test('a planning word without a risk word gives nothing', () => {
  const box = sandbox();
  assert.deepEqual(run(prompt('Maak een plan voor de nieuwe knop op de homepage'), box).out, {});
});

test('fix + e2e and "still" + error give the two-fixes reminder', () => {
  const a = run(prompt('fix de e2e test, hij faalt'), sandbox());
  assert.match(context(a), /science/);
  const b = run(prompt('het geeft nog steeds dezelfde fout'), sandbox());
  assert.match(context(b), /science/);
});

test('the two-fixes reminder is given at most twice per session', () => {
  const box = sandbox();
  const text = 'nog steeds een fout na de fix';
  assert.ok(context(run(prompt(text), box)));
  assert.ok(context(run(prompt(text), box)));
  assert.deepEqual(run(prompt(text), box).out, {});
});

test('a prompt reminder and a later edit in the same area are not given twice', () => {
  const box = sandbox();
  assert.ok(context(run(prompt('plan voor webhook retries'), box)));
  assert.deepEqual(run(edit('/work/app/server/webhooks/retry.js'), box).out, {});
});

test('broken input gives {} and exit code 0', () => {
  const box = sandbox();
  for (const input of ['', 'not json', '[]', 'null', '{"hook_event_name":"PreToolUse"}', '{"hook_event_name":"UserPromptSubmit","prompt":42}']) {
    const r = run(input, box);
    assert.equal(r.status, 0, input);
    assert.deepEqual(r.out, {}, input);
  }
});

test('an unwritable state folder gives {} and exit code 0', () => {
  const box = sandbox();
  fs.mkdirSync(box.root, { recursive: true });
  fs.writeFileSync(box.state, 'a file where the folder should be');
  const r = run(edit('/work/app/src/billing/plan.ts'), box);
  assert.equal(r.status, 0);
  assert.deepEqual(r.out, {});
});

test('SUGGEST_SKILL=off switches the hook off', () => {
  const box = sandbox();
  assert.deepEqual(run(edit('/work/app/src/billing/plan.ts'), box, { SUGGEST_SKILL: 'off' }).out, {});
});

test('state older than 7 days is removed, newer state stays', () => {
  const box = sandbox();
  fs.mkdirSync(box.state, { recursive: true });
  const old = path.join(box.state, 'old.json');
  const fresh = path.join(box.state, 'fresh.json');
  fs.writeFileSync(old, '{}');
  fs.writeFileSync(fresh, '{}');
  const eightDays = (Date.now() - 8 * 24 * 3600 * 1000) / 1000;
  fs.utimesSync(old, eightDays, eightDays);
  run(edit('/work/app/src/components/Button.vue'), box);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
});

test('a reminder is logged with the area name and no prompt text', () => {
  const box = sandbox();
  run(prompt('plan voor betalingen, geheim woord: kaboemba'), box);
  const log = fs.readFileSync(path.join(box.logs, 'suggest-skill.jsonl'), 'utf8');
  const line = JSON.parse(log.trim().split('\n')[0]);
  assert.equal(line.key, 'payments');
  assert.equal(line.event, 'UserPromptSubmit');
  assert.doesNotMatch(log, /kaboemba/);
});

#!/usr/bin/env node
// Fake agy for tests/antigravity-opinion.test.mjs. Behaves like `agy … --output-format stream-json -p <prompt>` as far as
// the script sees it: writes the permissions line to --log-file (built from the --settings file), prints one JSON event per
// line and exits. The shapes follow real agy 1.5.32 output. Set by environment variables:
//   FAKE_AGY_LOG       file that gets one JSON line per call: { argv, cwd, settings, request, update }
//   FAKE_AGY_PID       file that gets this process id
//   FAKE_AGY_SCENARIO  JSON file that changes the run:
//     events  the events to print (objects) or raw lines (strings); default: init, one step, a result
//     log     'ok' (default) | 'none' | 'split' (the line arrives in two parts) | 'allow' | 'nodeny' | any other text as it is
//     stderr  text for stderr
//     code    exit code (default 0)
//     hang    true: never ends by itself after the events
// `agy usage --json` (tests/reviewers.test.mjs) is answered apart from all of that:
//   FAKE_AGY_USAGE     the text to print; or 'hang' (never ends), 'fail' (exit 1). Default: usage left everywhere
//   FAKE_USAGE_LOG     file that gets one JSON line { tool, pid, cwd, argv, update }
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const FIXED_ID = '1c786b20-061b-4f28-90ee-000000000001';
const argv = process.argv.slice(2);
const value = (flag) => argv[argv.indexOf(flag) + 1];
const s = process.env.FAKE_AGY_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_AGY_SCENARIO, 'utf8')) : {};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (argv[0] === 'usage') {
  const usage = process.env.FAKE_AGY_USAGE;
  if (process.env.FAKE_USAGE_LOG) appendFileSync(process.env.FAKE_USAGE_LOG, `${JSON.stringify({ tool: 'agy', pid: process.pid, cwd: process.cwd(), argv, update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE })}\n`);
  process.stderr.write('account secret-account\n');
  if (usage === 'fail') process.exit(1);
  if (usage === 'hang') {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  const buckets = (prefix) => ['weekly', '5h'].map((w) => ({ id: `${prefix}-${w}`, name: w, remaining_fraction: 1 }));
  process.stdout.write(usage ?? JSON.stringify({ response: '', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: buckets('gemini') }, { name: 'Others', buckets: buckets('3p') }] } } }));
  process.exit(0);
}

const settings = JSON.parse(readFileSync(value('--settings'), 'utf8'));
const requestFile = /read the file (.+) and follow it/.exec(value('-p'))[1];
if (process.env.FAKE_AGY_PID) writeFileSync(process.env.FAKE_AGY_PID, String(process.pid));
if (process.env.FAKE_AGY_LOG) {
  const call = { argv, cwd: process.cwd(), settings, requestFile, request: readFileSync(requestFile, 'utf8'), update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE };
  appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(call)}\n`);
}

const line = (allow, deny) => `I1216 18:22:31.602090       1 cli_setting_manager.go:107] CLI settings initialized: permissions=&{Allow:[${allow.join(' ')}] Deny:[${deny.join(' ')}] Ask:[] V2Migrated:false}, toolPermission=request-review\n`;
const { deny } = settings.permissions;
const good = line([], deny);
const log = s.log ?? 'ok';
const write = (text) => appendFileSync(value('--log-file'), text);
if (log !== 'none') write('I1216 18:22:31.000000       1 main.go:1] starting\n');
if (log === 'ok') write(good);
else if (log === 'split') {
  // Cut inside the Deny list, where half a line looks like missing rules.
  const cut = good.indexOf('mcp(');
  write(good.slice(0, cut));
  await wait(400);
  write(good.slice(cut));
} else if (log === 'allow') write(line(['command(*)'], deny));
else if (log === 'nodeny') write(line([], []));
else if (log !== 'none') write(log);

const i = argv.indexOf('--conversation');
const id = i >= 0 ? argv[i + 1] : FIXED_ID;
const events = s.events ?? [
  { event: 'init', conversation_id: id, init: { model: value('--model'), cwd: process.cwd(), tools: ['view_file', 'search_web'], permission_mode: 'request-review' } },
  { event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'progress that the script must not print' } },
  { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'Choice 1: A\nWhy: fake.\nRisk: none\n', duration_seconds: 1, num_turns: 1 } },
];
for (const e of events) process.stdout.write(`${typeof e === 'string' ? e : JSON.stringify(e)}\n`);
if (s.stderr) process.stderr.write(s.stderr);
if (s.hang) setInterval(() => {}, 1000);
else process.exitCode = s.code ?? 0;

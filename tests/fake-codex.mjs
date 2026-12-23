#!/usr/bin/env node
// Fake codex for tests/codex-opinion.test.mjs. Behaves like `codex exec` as far as the
// script sees it: answers `--version`, reads the prompt from stdin and writes the last
// message to the --output-last-message file. With --json, stdout gets a line that is not JSON,
// a `thread.started` event (the resumed id after `resume <id>`, else FAKE_CODEX_THREAD or a fixed
// id) and other events. Set by environment variables:
//   FAKE_CODEX_MODE    ok (default) | fail | empty | hang | broken (--version fails)
//                      | noid (answers without thread.started) | noresume (resume fails: "no session", exit 1)
//   FAKE_CODEX_ANSWER  the answer to write in ok mode
//   FAKE_CODEX_THREAD  the session id a new run reports
//   FAKE_CODEX_LOG     file that gets one JSON line per exec call: { argv, stdin }
//   FAKE_CODEX_PID     file that gets this process id in hang mode
// `codex app-server` (tests/reviewers.test.mjs) answers initialize and account/rateLimits/read in pieces, between other
// messages of the server, and stays open until it is ended:
//   FAKE_CODEX_USAGE   the reply line to account/rateLimits/read as raw text; or 'hang' (never answers), 'fail' (exit 1),
//                      'refuse' (initialize gets an error)
//   FAKE_USAGE_LOG     file that gets one JSON line { tool, pid, cwd, argv } and one { tool, method } per message received
import { appendFileSync, writeFileSync } from 'node:fs';

const FIXED_THREAD = '019a2b3c-0000-7000-8000-000000000001';
const argv = process.argv.slice(2);
const mode = process.env.FAKE_CODEX_MODE || 'ok';

if (argv.includes('--version')) {
  if (mode === 'broken') {
    process.stderr.write('codex: cannot load config\n');
    process.exit(1);
  }
  process.stdout.write('codex-cli 0.160.0 (fake)\n');
  process.exit(0);
}

if (argv[0] === 'app-server') await appServer(process.env.FAKE_CODEX_USAGE);

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify({ argv, stdin })}\n`);
  const r = argv.indexOf('resume');
  const resumed = r >= 0 ? argv[r + 1] : null;
  process.stderr.write('[fake] reading files...\n');
  process.stdout.write('progress that the script must not print\n');
  if (mode === 'noresume' && resumed) {
    process.stderr.write(`error: no session ${resumed}\n`);
    process.exit(1);
  }
  if (argv.includes('--json')) {
    const event = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
    if (mode !== 'noid') event({ type: 'thread.started', thread_id: resumed || process.env.FAKE_CODEX_THREAD || FIXED_THREAD });
    event({ type: 'turn.started' });
    event({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'progress that the script must not print' } });
    // A later id must be ignored: only the first thread.started counts.
    if (mode !== 'noid') event({ type: 'thread.started', thread_id: '019a2b3c-0000-7000-8000-00000000ffff' });
  }
  if (mode === 'hang') {
    if (process.env.FAKE_CODEX_PID) writeFileSync(process.env.FAKE_CODEX_PID, String(process.pid));
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'fail') {
    process.stderr.write('error: not logged in\n');
    process.exit(3);
  }
  const i = argv.indexOf('--output-last-message');
  if ((mode === 'ok' || mode === 'noid' || mode === 'noresume') && i >= 0) {
    writeFileSync(argv[i + 1], process.env.FAKE_CODEX_ANSWER || 'Choice 1: A\nWhy: fake.\nRisk: none\n');
  }
  process.exit(0);
});

/** The app server: never returns; it ends by being killed, with 'fail', or when its stdin closes (so a failed test leaves none behind). */
async function appServer(usage) {
  const note = (o) => process.env.FAKE_USAGE_LOG && appendFileSync(process.env.FAKE_USAGE_LOG, `${JSON.stringify({ tool: 'codex', ...o })}\n`);
  note({ pid: process.pid, cwd: process.cwd(), argv });
  process.stderr.write('ERROR account secret-account is on fire\n');
  if (usage === 'fail') process.exit(1);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = async (line) => {
    const cut = Math.floor(line.length / 2);
    process.stdout.write(line.slice(0, cut));
    await wait(30);
    process.stdout.write(`${line.slice(cut)}\n`);
  };
  setInterval(() => {}, 1000);
  process.stdin.setEncoding('utf8');
  let buf = '';
  for await (const d of process.stdin) {
    const lines = (buf + d).split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const m = JSON.parse(line);
      note({ method: m.method });
      if (m.method === 'initialize') {
        await send(JSON.stringify(usage === 'refuse' ? { id: m.id, error: { code: -1, message: 'secret-account' } } : { id: m.id, result: { userAgent: 'fake' } }));
      } else if (m.method === 'account/rateLimits/read' && usage !== 'hang') {
        // A request of the server that happens to use the same id is not the reply.
        process.stdout.write(`{"method":"account/updated","params":{}}\n{"id":${m.id},"method":"server/asks","params":{}}\nnot json\n`);
        await send(usage ?? JSON.stringify({ id: m.id, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 1, resetsAt: 1798036285 }, secondary: null }, accountId: 'secret-account' } }));
      }
    }
  }
  process.exit(0);
}

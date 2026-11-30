// Stage agent hook: the stage guard (stage-guard.mjs) first; an allowed shell command also passes the commit gate, whose deny wins.
// am-auto's hooks.json entry: its command imports this file and calls main(). Runs nothing on import.
// Any session: a file tool writing a driver-mode.json (by any path spelling) is refused, and a non-agent session's `agent-stage.mjs mode <slug>` call records its permission mode there for dispatch.

export const STAGE_PREFIX = 'am-auto:stage-';
// The relay driver's permission mode record and the modes a launched session may take (agent-stage.mjs imports both).
export const DRIVER_MODE_FILE = 'driver-mode.json';
export const DRIVER_MODES = ['acceptEdits', 'auto', 'bypassPermissions'];

// 경로는 큰따옴표나 작은따옴표 한 쌍으로 감싼다(셸 층이 작은따옴표로 바꿔 보내기도 함). 여닫는 따옴표는 같아야 한다.
const MODE_CALL = /^\s*node\s+(?:"[^"\r\n]*[\\/]agent-stage\.mjs"|'[^'\r\n]*[\\/]agent-stage\.mjs')\s+mode\s+([a-z0-9][a-z0-9-]*)\s*$/;
const DRIVER_MODE_NAME = /^driver-mode\.json$/i;
const FILE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

/** A last path segment as Windows opens it: no :stream suffix, no trailing dots or spaces. */
const bareName = (name) => name.split(':')[0].replace(/[. ]+$/, '');

/** The last segment of target after dropping empty and `.` segments and applying `..`, as a string; '' when none. */
function lexicalName(target) {
  const stack = [];
  for (const seg of target.split(/[\\/]/)) {
    const s = seg.replace(/ +$/, '');
    if (s === '' || s === '.') continue;
    if (s === '..') stack.pop();
    else stack.push(seg);
  }
  return stack.length ? bareName(stack[stack.length - 1]) : '';
}

/**
 * Whether a file tool target names a driver-mode.json, wherever it is: by its normalized last segment, else by the real
 * path of an existing target (links, Windows short names). A failed lookup never clears the lexical answer.
 */
async function namesDriverMode(target, cwd) {
  if (DRIVER_MODE_NAME.test(lexicalName(target))) return true;
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const real = fs.realpathSync.native(path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd(), target));
    return DRIVER_MODE_NAME.test(bareName(path.basename(real)));
  } catch {
    return false;
  }
}

/** Reads all of stdin; gives up after 5 s so a hook without input cannot hang (as gate.mjs's readStdin). */
function readInput() {
  return new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => {
      process.stdin.destroy();
      resolve(data);
    }, 5000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      data += c;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

/** The hook's stdout for a stage agent's input; null when raw is not a stage agent's input (nothing is loaded then). */
export async function stageOutput(raw) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (payload.hook_event_name === 'PreToolUse' && FILE_TOOLS.includes(payload.tool_name)) {
    const input = payload.tool_input || {};
    const target = payload.tool_name === 'NotebookEdit' ? input.notebook_path : input.file_path;
    if (typeof target === 'string' && target && (await namesDriverMode(target, payload.cwd))) {
      const reason = 'am-auto hook: .am/<slug>/driver-mode.json is written only by the am-auto hook when the relay driver runs the mode command; do not write it with a file tool.';
      return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n';
    }
  }
  if (!(typeof payload.agent_type === 'string' && payload.agent_type)) {
    const command = payload.tool_input && payload.tool_input.command;
    const m = payload.hook_event_name === 'PreToolUse' && ['Bash', 'PowerShell'].includes(payload.tool_name) && typeof command === 'string' ? MODE_CALL.exec(command) : null;
    if (m && typeof payload.cwd === 'string' && payload.cwd) await recordDriverMode(payload, m[1]);
    return null;
  }
  if (!payload.agent_type.startsWith(STAGE_PREFIX)) return null;
  const event = payload.hook_event_name;
  try {
    const guard = await import('./stage-guard.mjs');
    const verdict = guard.decide(payload);
    if (event === 'SubagentStop' || !['Bash', 'PowerShell'].includes(payload.tool_name)) return verdict.stdout;
    const out = JSON.parse(verdict.stdout);
    if (out.hookSpecificOutput.permissionDecision !== 'allow') return verdict.stdout;
    const { decide } = await import('./gate.mjs');
    const gate = await decide(raw);
    if (!gate.stdout) return verdict.stdout;
    const g = JSON.parse(gate.stdout);
    if (g.hookSpecificOutput?.permissionDecision === 'deny') return gate.stdout;
    if (g.hookSpecificOutput?.additionalContext) out.hookSpecificOutput.additionalContext = g.hookSpecificOutput.additionalContext;
    if (g.systemMessage) out.systemMessage = g.systemMessage;
    return JSON.stringify(out) + '\n';
  } catch (err) {
    return refusal(payload, err && err.message);
  }
}

/** Writes the calling session's permission mode to .am/<slug>/driver-mode.json; only into an existing real folder, never prints, swallows every error. */
async function recordDriverMode(payload, slug) {
  let fs;
  let tmp = null;
  try {
    fs = await import('node:fs');
    const path = await import('node:path');
    const dir = path.join(payload.cwd, '.am', slug);
    // Only an existing folder that is no link (nor junction); none is created.
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    const record = {
      mode: DRIVER_MODES.includes(payload.permission_mode) ? payload.permission_mode : null,
      sessionId: typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : null,
      t: Date.now(),
    };
    const file = path.join(dir, DRIVER_MODE_FILE);
    tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record) + '\n');
    fs.renameSync(tmp, file);
    tmp = null;
  } catch {
    if (tmp && fs) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
    }
  }
}

/** A stage agent is never let through unchecked: deny the tool call, or block the stop once. */
function refusal(payload, message) {
  const reason = `am stage hook: crashed (${message}), so this was refused; tell the user.`;
  if (payload && payload.hook_event_name === 'SubagentStop') return payload.stop_hook_active === true ? '' : JSON.stringify({ decision: 'block', reason }) + '\n';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n';
}

export async function main() {
  const stdout = await stageOutput(await readInput());
  if (typeof stdout === 'string' && stdout) process.stdout.write(stdout);
  process.exitCode = 0;
}

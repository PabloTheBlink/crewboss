/** Newline-delimited JSON-RPC MCP server. stdout is reserved for protocol messages. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

import { localActor } from './auth.js';
import { loadConfig } from './config.js';
import { executeOperation, OPERATION_BY_MCP, ParamsError, TOOLS } from './operations.js';
import { syncConfigTasks } from './recurring.js';
import { openStore } from './store.js';
import { withMemoryStore } from './memory-store.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function stamp(file) {
  try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}`; }
  catch { return null; }
}
function toolResult(value) {
  const result = Array.isArray(value) ? { items: value } : value;
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
}
function toolError(error) {
  return { isError: true, content: [{ type: 'text', text: error.message }], structuredContent: { error: error.message } };
}

function resolveMcpActor(db, { user = null, token = null, env = process.env } = {}) {
  const effectiveToken = token ?? env?.CREWBOSS_MCP_TOKEN ?? null;
  if (effectiveToken) {
    const found = db.findUserByToken(effectiveToken);
    if (!found) throw new Error('invalid MCP token');
    return { ...found, auth: 'token', authenticated: true };
  }
  const effectiveUser = user ?? env?.CREWBOSS_MCP_USER ?? null;
  if (effectiveUser) {
    const found = db.getUser(effectiveUser);
    if (!found) throw new Error(`user not found: ${effectiveUser}`);
    return { ...found, auth: 'user', authenticated: true };
  }
  return localActor(env);
}

/** Serve until stdin ends. All collaborators are injectable for stream and process tests. */
export async function startMcpServer(config, {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env,
  user = null, token = null,
  spawn = nodeSpawn, store = undefined, syncExtensions = undefined, syncSpawn = undefined, syncKill = undefined,
  kill = undefined, isAlive = undefined, stopGraceMs = undefined, sleep = undefined, getRunner = undefined,
  git = undefined, fetch = undefined, lock = undefined, which = undefined, platform = undefined,
  unitDir = undefined, agentsDir = undefined, binPath = undefined, checkWritable = undefined,
  clock = Date.now,
} = {}) {
  const db = store ?? openStore(config.root);
  let current = config;
  let configStamp = stamp(config.path);
  syncConfigTasks(db, current);
  const actor = resolveMcpActor(db, { user, token, env });
  const refresh = () => {
    const nextStamp = stamp(config.path);
    if (nextStamp === configStamp) return;
    configStamp = nextStamp;
    try {
      const next = loadConfig(config.path);
      if (next.root !== current.root) throw new Error(`root changed from ${current.root} to ${next.root}; restart crewboss mcp to use it`);
      current = next;
      syncConfigTasks(db, current);
    } catch (err) { stderr.write(`crewboss mcp: keeping the previous configuration: ${err.message}\n`); }
  };
  const send = (message) => stdout.write(`${JSON.stringify(message)}\n`);
  const error = (idValue, code, message) => send({ jsonrpc: '2.0', id: idValue, error: { code, message } });
  const operationTools = () => {
    return TOOLS;
  };
  try {
    for await (const line of readline.createInterface({ input: stdin, crlfDelay: Infinity })) {
      let request;
      try { request = JSON.parse(line); } catch { error(null, -32700, 'Parse error'); continue; }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' || ('id' in request && !(typeof request.id === 'string' || typeof request.id === 'number'))) {
        error(object(request) && 'id' in request ? request.id : null, -32600, 'Invalid Request');
        continue;
      }
      if (!('id' in request)) continue;
      try {
        let result;
        if (request.method === 'initialize') {
          if (!object(request.params) || typeof request.params.protocolVersion !== 'string') throw new ParamsError('initialize needs protocolVersion');
          result = {
            protocolVersion: PROTOCOLS.includes(request.params.protocolVersion) ? request.params.protocolVersion : PROTOCOLS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'crewboss', version: VERSION },
            instructions: 'Crewboss runs coding agents, teams, members, recurring and one-off tasks, and memory. Agent runs are asynchronous: start one, then poll events and run_show.',
          };
        } else if (request.method === 'ping') result = {};
        else if (request.method === 'tools/list') result = { tools: operationTools() };
        else if (request.method === 'tools/call') {
          if (!object(request.params) || typeof request.params.name !== 'string') throw new ParamsError('tools/call needs a tool name');
          const toolName = request.params.name;
          const rawArgs = request.params.arguments === undefined ? {} : request.params.arguments;
          refresh();
          const now = new Date(clock());
          const opCtx = {
            config: current, cwd: current.root, store: withMemoryStore(db, current, { env }),
            syncExtensions, syncSpawn, syncKill, spawn, kill, isAlive, stopGraceMs, sleep, getRunner, git, fetch, lock,
            which, platform, unitDir, agentsDir, binPath, checkWritable,
            env, stderr, actor, now, nowIso: now.toISOString(), clock: () => now,
          };
          const operation = OPERATION_BY_MCP.get(toolName);
          if (!operation) throw new ParamsError(`unknown tool: ${toolName}`);
          try { result = toolResult(await executeOperation(operation.mcp, rawArgs, opCtx)); }
          catch (err) {
            if (err instanceof ParamsError) throw err;
            result = toolError(err);
          }
        } else { error(request.id, -32601, 'Method not found'); continue; }
        send({ jsonrpc: '2.0', id: request.id, result });
      } catch (err) {
        if (err instanceof ParamsError) error(request.id, -32602, err.message);
        else { stderr.write(`crewboss mcp: ${err.stack ?? err.message}\n`); error(request.id, -32603, 'Internal error'); }
      }
    }
  } finally { if (!store) db.close(); }
}

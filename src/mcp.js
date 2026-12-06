/** Newline-delimited JSON-RPC MCP server. stdout is reserved for protocol messages. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

import { loadConfig } from './config.js';
import { OPERATION_BY_MCP, ParamsError, TOOLS, validateInput } from './operations.js';
import { syncConfigTasks } from './recurring.js';
import { openStore } from './store.js';
import { makeTracker } from './trackers/index.js';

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

/** Serve until stdin ends. All collaborators are injectable for stream and process tests. */
export async function startMcpServer(config, {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env,
  spawn = nodeSpawn, store = undefined, tracker = undefined,
} = {}) {
  const db = store ?? openStore(config.root);
  let current = config;
  let configStamp = stamp(config.path);
  let activeTracker = tracker ?? null;
  syncConfigTasks(db, current);
  const refresh = () => {
    const nextStamp = stamp(config.path);
    if (nextStamp === configStamp) return;
    configStamp = nextStamp;
    try {
      const next = loadConfig(config.path);
      if (next.root !== current.root) throw new Error(`root changed from ${current.root} to ${next.root}; restart crewboss mcp to use it`);
      current = next;
      syncConfigTasks(db, current);
      if (!tracker) activeTracker = null;
    } catch (err) { stderr.write(`crewboss mcp: keeping the previous configuration: ${err.message}\n`); }
  };
  const resolveTracker = () => {
    activeTracker ??= makeTracker(current.tracker, current.root, { store: db });
    return activeTracker;
  };
  const taskTracker = () => {
    const active = resolveTracker();
    for (const method of ['listTasks', 'getTask', 'updateTask', 'commentTask']) {
      if (typeof active[method] !== 'function') throw new Error(`the ${current.tracker.type} tracker does not support task commands`);
    }
    return active;
  };
  const listProjects = async () => {
    const active = resolveTracker();
    return typeof active.listProjects === 'function' ? active.listProjects() : [];
  };
  const send = (message) => stdout.write(`${JSON.stringify(message)}\n`);
  const error = (idValue, code, message) => send({ jsonrpc: '2.0', id: idValue, error: { code, message } });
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
        else if (request.method === 'tools/list') result = { tools: TOOLS };
        else if (request.method === 'tools/call') {
          if (!object(request.params) || typeof request.params.name !== 'string') throw new ParamsError('tools/call needs a tool name');
          const operation = OPERATION_BY_MCP.get(request.params.name);
          if (!operation) throw new ParamsError(`unknown tool: ${request.params.name}`);
          const args = validateInput(
            request.params.arguments === undefined ? {} : request.params.arguments,
            operation.inputSchema, operation.mcp, operation.validate,
          );
          refresh();
          try {
            result = toolResult(await operation.handler(
              { config: current, store: db, taskTracker, listProjects, spawn, env, stderr }, args,
            ));
          } catch (err) { result = toolError(err); }
        } else { error(request.id, -32601, 'Method not found'); continue; }
        send({ jsonrpc: '2.0', id: request.id, result });
      } catch (err) {
        if (err instanceof ParamsError) error(request.id, -32602, err.message);
        else { stderr.write(`crewboss mcp: ${err.stack ?? err.message}\n`); error(request.id, -32603, 'Internal error'); }
      }
    }
  } finally { if (!store) db.close(); }
}

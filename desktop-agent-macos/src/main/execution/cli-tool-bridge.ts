import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { nativeTools } from '../../shared/native-tools';
import type { TaskGrant } from '../../shared/contracts';
import type { ToolGateway } from './tool-gateway';
import {
  STAGE_PROPOSAL_TOOL,
  type StageProposal,
  type StageProposalDecision
} from '../../shared/reentrant-stage';

/**
 * Qoder 私有 MCP 代理源码。
 *
 * CLI 只看到这一组工具；MCP 的每次 tools/call 都回主进程的 ToolGateway，
 * 由应用校验、审批并交给 Runtime。代理本身没有磁盘权限，也不执行工具。
 */
const PROXY_SOURCE = String.raw`
import http from 'node:http';
import readline from 'node:readline';

const endpoint = new URL(process.env.TF_TOOL_ENDPOINT || '');
const token = process.env.TF_TOOL_TOKEN || '';

function request(method, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      hostname: endpoint.hostname,
      port: endpoint.port,
      path: method,
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {})
      }
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(text)); }
        catch (error) { reject(new Error('网关返回非 JSON：' + text.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const id = message.id;
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: message.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'thinkfusion-tool-gateway', version: '1.0.0' }
      }
    });
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/list') {
    try {
      const tools = await request('/tools');
      send({ jsonrpc: '2.0', id, result: { tools } });
    } catch (error) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error?.message || error) } });
    }
    return;
  }
  if (message.method === 'tools/call') {
    try {
      const result = await request('/tool', {
        name: message.params?.name,
        arguments: message.params?.arguments || {},
        requestId: 'mcp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
      });
      const isError = result?.ok === false;
      const text = isError
        ? JSON.stringify({ error: result?.error || '工具执行失败', errorCode: result?.errorCode })
        : JSON.stringify(result?.result ?? null);
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError } });
    } catch (error) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ error: String(error?.message || error) }) }], isError: true } });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported method: ' + message.method } });
  }
});
`;

/** CLI 应用桥接暴露给 CLI 的工具清单；源端执行不经过这里。 */
export function cliBridgeTools(allowedTools: readonly string[], withStageSwitch: boolean) {
  const tools = nativeTools(allowedTools);
  return withStageSwitch ? [...tools, STAGE_PROPOSAL_TOOL] : tools;
}

export interface CliToolBridge {
  mcpConfig: string;
  close: () => Promise<void>;
}

export async function startCliToolBridge(input: {
  grant: TaskGrant;
  gateway: ToolGateway;
  allowedTools: readonly string[];
  /** 应用桥接可把阶段建议转给协调器；源端独立执行不经过这里。 */
  onStageProposal?: (proposal: StageProposal) => StageProposalDecision;
}): Promise<CliToolBridge> {
  const token = randomUUID();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tf-cli-tool-'));
  const proxyFile = path.join(dir, 'proxy.mjs');
  await fs.writeFile(proxyFile, PROXY_SOURCE, { mode: 0o600 });

  const server = http.createServer((req, res) => {
    void (async () => {
      const authorized = req.headers.authorization === `Bearer ${token}`;
      if (!authorized) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      if (req.method === 'GET' && req.url === '/tools') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(cliBridgeTools(input.allowedTools, Boolean(input.onStageProposal))));
        return;
      }
      if (req.method === 'POST' && req.url === '/tool') {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body) as { name?: unknown; arguments?: unknown; requestId?: unknown };
        if (String(parsed.name ?? '') === 'stage_propose' || String(parsed.name ?? '') === 'stage.propose') {
          if (!input.onStageProposal) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: '当前来源没有可用的阶段协调器', errorCode: 'STAGE_SWITCH_UNAVAILABLE' }));
            return;
          }
          const args = parsed.arguments && typeof parsed.arguments === 'object'
            ? parsed.arguments as Record<string, unknown>
            : {};
          const decision = input.onStageProposal({
            stage: String(args.stage ?? '') as StageProposal['stage'],
            reason: String(args.reason ?? ''),
            evidenceRefs: Array.isArray(args.evidenceRefs)
              ? args.evidenceRefs.filter((item): item is string => typeof item === 'string')
              : []
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: decision }));
          return;
        }
        const result = await input.gateway.call({
          nativeName: String(parsed.name ?? ''),
          args: parsed.arguments ?? {},
          ...(typeof parsed.requestId === 'string' ? { sourceCallId: parsed.requestId } : {})
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: result.status === 'completed',
          status: result.status,
          ...(result.result !== undefined ? { result: result.result } : {}),
          ...(result.error ? { error: result.error } : {}),
          ...(result.errorCode ? { errorCode: result.errorCode } : {})
        }));
        return;
      }
      res.writeHead(404).end('not found');
    })().catch(error => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('CLI 工具桥没有拿到本地端口');
  }
  const endpoint = `http://127.0.0.1:${String(address.port)}`;
  const mcpConfig = JSON.stringify({
    mcpServers: {
      thinkfusion: {
        command: process.execPath,
        args: [proxyFile],
        env: {
          TF_TOOL_ENDPOINT: endpoint,
          TF_TOOL_TOKEN: token,
          ELECTRON_RUN_AS_NODE: '1'
        }
      }
    }
  });
  return {
    mcpConfig,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

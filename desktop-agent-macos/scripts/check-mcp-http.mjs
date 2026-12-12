/**
 * 对内 MCP Streamable HTTP：配置、握手、session id、鉴权失败与工具调用。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { McpClientManager } from '../out-test/main/mcp/client-manager.js';

function startServer() {
  let session = '';
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/unauthorized') {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('bad token');
        return;
      }
      let message = {};
      try { message = JSON.parse(body || '{}'); } catch { /* 非 JSON */ }
      seen.push({
        method: message.method,
        id: message.id,
        session: req.headers['mcp-session-id'] ?? '',
        authorization: req.headers.authorization ?? ''
      });
      if (message.method === 'initialize') {
        session = 'session-test-1';
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': session
        });
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'http-fixture', version: '1.0.0' }
          }
        }));
        return;
      }
      if (message.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (message.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: message.id,
          result: {
            tools: [{
              name: 'search_items',
              description: '只读检索',
              inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
            }]
          }
        }));
        return;
      }
      if (message.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0', id: message.id,
          result: { content: [{ type: 'text', text: JSON.stringify(message.params?.arguments ?? {}) }] }
        })}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: address.port, seen });
    });
  });
}

test('Streamable HTTP：握手、session、鉴权头与 SSE 响应', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mcp-http-'));
  const { server, port, seen } = await startServer();
  const manager = new McpClientManager({ rootDir: path.join(root, 'mcp') });
  try {
    const saved = manager.saveServer({
      id: 'idea-http',
      name: 'IDEA HTTP',
      transport: 'streamable-http',
      url: `http://127.0.0.1:${port}/stream`,
      headers: { Authorization: 'Bearer test-token' }
    });
    assert.equal(saved.transport, 'streamable-http');
    assert.deepEqual(saved.headerKeys, ['Authorization']);

    const connected = await manager.connect('idea-http');
    assert.equal(connected.status, 'ready');
    assert.equal(connected.serverInfo.name, 'http-fixture');
    assert.equal(connected.tools[0].name, 'search_items');
    assert.equal(seen.find(item => item.method === 'tools/list').session, 'session-test-1');
    assert.equal(seen.find(item => item.method === 'tools/list').authorization, 'Bearer test-token');

    const result = await manager.callTool('idea-http', 'search_items', { q: 'abc' }, { mode: 'read' });
    assert.equal(result.ok, true);
    assert.match(JSON.stringify(result.result), /abc/);
    assert.equal(seen.find(item => item.method === 'tools/call').session, 'session-test-1');

    const imported = manager.importConfig({
      mcpServers: {
        'idea-http-import': {
          type: 'streamable-http',
          url: `http://127.0.0.1:${port}/stream`,
          headers: { 'X-Token': 'imported' }
        }
      }
    });
    assert.equal(imported[0].transport, 'streamable-http');
    assert.deepEqual(imported[0].headerKeys, ['X-Token']);

    manager.saveServer({
      id: 'bad-http',
      name: 'Bad HTTP',
      transport: 'streamable-http',
      url: `http://127.0.0.1:${port}/unauthorized`
    });
    await assert.rejects(manager.connect('bad-http'), /HTTP 401/);

    assert.throws(() => manager.saveServer({
      id: 'remote-http',
      transport: 'streamable-http',
      url: 'http://example.com/mcp'
    }), /必须使用 https/);
  } finally {
    manager.disconnectAll();
    await new Promise(resolve => server.close(resolve));
  }
});

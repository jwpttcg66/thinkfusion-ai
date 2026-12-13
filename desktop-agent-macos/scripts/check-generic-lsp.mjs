/**
 * 通用 LSP Provider：专用 Provider 匹配不到时按扩展名兜底。
 *
 * 验证：
 * 1. 专用 Provider 优先，其他扩展名由 GenericLspProvider 接管；
 * 2. 默认表/用户配置/`*` 通配项都能启动真实 stdio LSP；
 * 3. didOpen 的 languageId、查询来源与结果正确；
 * 4. 未配置或命令缺失时明确 LSP_UNAVAILABLE，不返回假结果。
 *
 * 不依赖本机安装 gopls / rust-analyzer / clangd 等。
 *
 * Run with: npm run test:lsp-generic
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GenericLspProvider } from '../out-test/main/lsp/generic.js';
import { LspProviderRegistry } from '../out-test/main/lsp/providers.js';

const root = mkdtempSync(join(tmpdir(), 'tf-generic-lsp-'));
after(() => rmSync(root, { recursive: true, force: true }));

const SOURCE = join(root, 'fake-generic-lsp.mjs');
const GO_A = join(root, 'a.go');
const GO_B = join(root, 'b.go');
const OPENS = join(root, 'opens.jsonl');

writeFileSync(GO_A, 'package demo\n\nfunc Greet(name string) string { return name }\n');
writeFileSync(GO_B, 'package demo\n\nfunc run() { Greet("x") }\n');
writeFileSync(SOURCE, fakeServerSource());

function fakeServerSource() {
  return [
    "import { appendFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    '',
    'const root = process.env.FAKE_ROOT;',
    "const a = pathToFileURL(path.join(root, 'a.go')).href;",
    "const b = pathToFileURL(path.join(root, 'b.go')).href;",
    "const opens = path.join(root, 'opens.jsonl');",
    '',
    'let buffer = Buffer.alloc(0);',
    'function send(message) {',
    '  const body = Buffer.from(JSON.stringify(message), "utf8");',
    '  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\\r\\n\\r\\n`), body]));',
    '}',
    '',
    'function handle(message) {',
    '  if (message.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {',
    '      positionEncoding: "utf-16",',
    '      textDocumentSync: { openClose: true, change: 2 },',
    '      definitionProvider: true,',
    '      documentSymbolProvider: true',
    '    } } });',
    '    return;',
    '  }',
    '  if (message.method === "initialized") return;',
    '  if (message.method === "textDocument/didOpen") {',
    '    const textDocument = message.params.textDocument;',
    '    appendFileSync(opens, JSON.stringify({ uri: textDocument.uri, languageId: textDocument.languageId, text: textDocument.text }) + "\\n");',
    '    setTimeout(() => send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: textDocument.uri, diagnostics: [] } }), 5);',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/didClose") return;',
    '  if (message.method === "textDocument/definition") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: [{ uri: a, range: { start: { line: 2, character: 5 }, end: { line: 2, character: 10 } } }] });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/documentSymbol") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: [{',
    '      name: "Greet",',
    '      kind: 12,',
    '      range: { start: { line: 2, character: 0 }, end: { line: 2, character: 50 } },',
    '      selectionRange: { start: { line: 2, character: 5 }, end: { line: 2, character: 10 } }',
    '    }] });',
    '    return;',
    '  }',
    '  if (message.method === "shutdown") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: null });',
    '    return;',
    '  }',
    '  if (message.method === "exit") { process.exit(0); return; }',
    '  if (message.id !== undefined && message.method === undefined) return;',
    '  if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported" } });',
    '}',
    '',
    'process.stdin.on("data", chunk => {',
    '  buffer = Buffer.concat([buffer, chunk]);',
    '  for (;;) {',
    '    const separator = buffer.indexOf("\\r\\n\\r\\n");',
    '    if (separator < 0) return;',
    '    const header = buffer.subarray(0, separator).toString("ascii");',
    '    const match = /Content-Length:\\s*(\\d+)/i.exec(header);',
    '    if (!match) process.exit(2);',
    '    const length = Number(match[1]);',
    '    const start = separator + 4;',
    '    if (buffer.length < start + length) return;',
    '    const body = buffer.subarray(start, start + length).toString("utf8");',
    '    buffer = buffer.subarray(start + length);',
    '    handle(JSON.parse(body));',
    '  }',
    '});'
  ].join('\n');
}

function makeWrapper(name) {
  const directory = join(root, 'bin');
  mkdirSync(directory, { recursive: true });
  const wrapper = join(directory, name);
  const argsFile = join(root, `${name}.args`);
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s' "$*" > "${argsFile}"\nexec "${process.execPath}" "${SOURCE}"\n`
  );
  chmodSync(wrapper, 0o755);
  return { wrapper, argsFile };
}

function cleanEnv() {
  return {
    ...process.env,
    PATH: join(root, 'empty-path'),
    FAKE_ROOT: root
  };
}

function specificProvider() {
  return {
    id: 'specific',
    label: '专用 Provider',
    extensions: ['.py'],
    probe: () => ({ available: true }),
    client: () => null
  };
}

test('注册层：专用 Provider 优先，其余扩展名落到通用 Provider', () => {
  const provider = new GenericLspProvider({
    env: cleanEnv(),
    defaultServers: {},
    configPath: join(root, 'missing-lsp-servers.json')
  });
  const registry = new LspProviderRegistry([specificProvider()], provider);
  try {
    assert.equal(registry.providerFor(join(root, 'x.py'))?.id, 'specific');
    assert.equal(registry.providerFor(join(root, 'x.go'))?.id, 'generic');
    assert.equal(registry.providerFor(join(root, 'x.unknown')), provider);
    assert.equal(registry.providerFor(join(root, 'x.unknown'))?.id, 'generic');
    assert.match(registry.unavailableReason(join(root, 'x.unknown'), root), /LSP_UNAVAILABLE/);
    assert.match(registry.unavailableReason(join(root, 'x.unknown'), root), /通用 LSP 没有为 \.unknown 配置语言服务/);
  } finally {
    registry.dispose();
  }
});

test('默认表：gopls 类命令启动真实 stdio LSP，来源和 languageId 正确', async t => {
  const wrapper = makeWrapper('gopls');
  const provider = new GenericLspProvider({
    env: cleanEnv(),
    defaultServers: { '.go': { command: wrapper.wrapper, languageId: 'go' } }
  });
  const registry = new LspProviderRegistry([], provider);
  t.after(() => registry.dispose());

  const probe = provider.probe(root);
  assert.equal(probe.available, true, probe.detail ?? '');
  assert.match(probe.detail ?? '', /通用 LSP/);

  const client = registry.get(root, GO_B);
  assert.ok(client);
  assert.equal(client.source, 'gopls');
  const definition = await client.definition({ file: GO_B, line: 3, character: 14 });
  assert.equal(definition[0].path, 'a.go');
  assert.equal(definition[0].line, 3);
  assert.equal(definition[0].character, 6);

  const symbols = await client.symbols(GO_A);
  assert.equal(symbols[0].name, 'Greet');
  assert.equal(symbols[0].line, 3);
  assert.equal(readFileSync(wrapper.argsFile, 'utf8'), '');

  const opened = readFileSync(OPENS, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const openedGo = opened.find(item => item.uri.endsWith('/a.go'));
  assert.ok(openedGo, 'a.go 必须被 didOpen');
  assert.equal(openedGo.languageId, 'go');
  assert.equal(openedGo.text, readFileSync(GO_A, 'utf8'));
});

test('用户配置：追加扩展名、覆盖参数，并支持 * 通配项', async t => {
  const wrapper = makeWrapper('universal-lsp');
  const config = join(root, 'lsp-servers.json');
  writeFileSync(config, JSON.stringify({
    servers: {
      '.xyz': { command: wrapper.wrapper, args: ['--config'], languageId: 'xyz' },
      '*': { command: wrapper.wrapper, args: ['--fallback'], languageId: 'plain' }
    }
  }, null, 2));

  const provider = new GenericLspProvider({
    env: cleanEnv(),
    configPath: config,
    defaultServers: {}
  });
  const registry = new LspProviderRegistry([], provider);
  t.after(() => registry.dispose());

  const xyz = join(root, 'sample.xyz');
  writeFileSync(xyz, 'hello\n');
  const client = registry.get(root, xyz);
  assert.ok(client);
  const symbols = await client.symbols(xyz);
  assert.equal(symbols[0].name, 'Greet');
  assert.equal(readFileSync(wrapper.argsFile, 'utf8'), '--config');

  const unknown = join(root, 'sample.any');
  writeFileSync(unknown, 'hello\n');
  const fallback = registry.get(root, unknown);
  assert.ok(fallback);
  await fallback.symbols(unknown);
  assert.equal(readFileSync(wrapper.argsFile, 'utf8'), '--fallback');

  const opened = readFileSync(OPENS, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(opened.some(item => item.uri.endsWith('sample.xyz') && item.languageId === 'xyz'));
  assert.ok(opened.some(item => item.uri.endsWith('sample.any') && item.languageId === 'plain'));
});

test('缺失命令：通用 Provider 被选中，但明确报 LSP_UNAVAILABLE', () => {
  const provider = new GenericLspProvider({
    env: cleanEnv(),
    defaultServers: {
      '.go': { command: 'definitely-not-a-real-gopls-command', languageId: 'go' }
    }
  });
  const registry = new LspProviderRegistry([], provider);
  try {
    assert.equal(registry.providerFor(GO_A)?.id, 'generic');
    assert.equal(registry.get(root, GO_A), null);
    assert.match(registry.unavailableReason(GO_A, root), /LSP_UNAVAILABLE/);
    assert.match(
      registry.unavailableReason(GO_A, root),
      /通用 LSP 为 \.go 配置了 definitely-not-a-real-gopls-command/
    );
  } finally {
    registry.dispose();
  }
});

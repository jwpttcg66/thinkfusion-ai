/**
 * Python Provider：用通用 stdio LSP 客户端接 Pyright / pylsp。
 *
 * 用临时假 LSP 子进程验证：
 * 1. `.py` / `.pyi` 由 PythonProvider 接管；
 * 2. pyright-langserver 带 `--stdio`，pylsp 使用默认 stdio；
 * 3. definition / references / hover / documentSymbol / diagnostics 的坐标与来源；
 * 4. 同一 root 复用客户端，didOpen 的 languageId 是 python；
 * 5. 找不到服务时明确 LSP_UNAVAILABLE，不返回假结果；
 * 6. 诊断超时明确 LSP_TIMEOUT。
 *
 * 不依赖本机安装 pyright / pylsp。
 *
 * Run with: npm run test:lsp-python
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PythonProvider, resolvePythonLspLaunch } from '../out-test/main/lsp/python.js';
import { LspProviderRegistry } from '../out-test/main/lsp/providers.js';
import { buildCodeContext } from '../out-test/main/lsp/context.js';
import { buildImpact } from '../out-test/main/lsp/impact.js';

const root = mkdtempSync(join(tmpdir(), 'tf-python-lsp-'));
after(() => rmSync(root, { recursive: true, force: true }));

const SOURCE = join(root, 'fake-python-lsp.mjs');
const A = join(root, 'a.py');
const STUB = join(root, 'a.pyi');
const B = join(root, 'b.py');
const BROKEN = join(root, 'broken.py');
const OPENS = join(root, 'opens.jsonl');

writeFileSync(A, [
  'def greet(name: str) -> str:',
  '    return f"hi {name}"'
].join('\n'));
writeFileSync(STUB, 'def greet(name: str) -> str: ...\n');
writeFileSync(B, [
  'from a import greet',
  '',
  'text = greet("world")'
].join('\n'));
writeFileSync(BROKEN, [
  'def run():',
  '    return missing('
].join('\n'));
writeFileSync(SOURCE, fakeServerSource());

function fakeServerSource() {
  return [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    '',
    'const root = process.env.FAKE_ROOT;',
    "const mode = process.env.FAKE_MODE ?? 'push';",
    "const a = pathToFileURL(path.join(root, 'a.py')).href;",
    "const b = pathToFileURL(path.join(root, 'b.py')).href;",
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
    '    send({ jsonrpc: "2.0", id: 900, method: "workspace/configuration", params: { items: [{ section: "python" }] } });',
    '    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {',
    '      positionEncoding: "utf-16",',
    '      textDocumentSync: { openClose: true, change: 2 },',
    '      definitionProvider: true,',
    '      referencesProvider: true,',
    '      hoverProvider: true,',
    '      documentSymbolProvider: true,',
    '      ...(mode === "pull" ? { diagnosticProvider: {} } : {})',
    '    } } });',
    '    return;',
    '  }',
    '  if (message.id === 900) return;',
    '  if (message.method === "initialized") return;',
    '  if (message.method === "textDocument/didOpen") {',
    '    const textDocument = message.params.textDocument;',
    '    appendFileSync(opens, JSON.stringify({ uri: textDocument.uri, languageId: textDocument.languageId, version: textDocument.version, text: textDocument.text }) + "\\n");',
    '    if (mode === "push") {',
    '      setTimeout(() => {',
    '        const broken = textDocument.uri.endsWith("broken.py");',
    '        send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: {',
    '          uri: textDocument.uri,',
    '          diagnostics: broken ? [{',
    '            range: { start: { line: 1, character: 11 }, end: { line: 1, character: 18 } },',
    '            severity: 1,',
    '            message: "\\"missing\\" is not defined",',
    '            code: "reportUndefinedVariable",',
    '            source: "Pyright"',
    '          }] : []',
    '        } });',
    '      }, 10);',
    '    }',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/didClose") return;',
    '  if (message.method === "textDocument/definition") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: [{',
    '      targetUri: a,',
    '      targetRange: { start: { line: 0, character: 0 }, end: { line: 1, character: 23 } },',
    '      targetSelectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }',
    '    }] });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/references") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: [',
    '      { uri: a, range: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } } },',
    '      { uri: b, range: { start: { line: 2, character: 7 }, end: { line: 2, character: 12 } } }',
    '    ] });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/hover") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { contents: { kind: "markdown", value: "```python\\ndef greet(name: str) -> str\\n```\\n\\nSay hi." } } });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/documentSymbol") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: [{',
    '      name: "greet",',
    '      kind: 12,',
    '      range: { start: { line: 0, character: 0 }, end: { line: 1, character: 23 } },',
    '      selectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }',
    '    }] });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/diagnostic") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { kind: "full", items: [{',
    '      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },',
    '      severity: 2,',
    '      message: "pull warning",',
    '      code: "P001"',
    '    }] } });',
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
    '    if (!match) { process.exit(2); }',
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

function makeWrapper(name, directory = root) {
  mkdirSync(directory, { recursive: true });
  const wrapper = join(directory, name);
  const argsFile = join(root, `${name}.args`);
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s' "$*" > "${argsFile}"\nexec "${process.execPath}" "${SOURCE}"\n`
  );
  chmodSync(wrapper, 0o755);
  return { wrapper, argsFile, directory };
}

function cleanEnv(overrides = {}) {
  return {
    ...process.env,
    PATH: join(root, 'empty-path'),
    THINKFUSION_PYTHON_LSP: '',
    THINKFUSION_PYRIGHT_LSP: '',
    FAKE_ROOT: root,
    FAKE_MODE: 'push',
    ...overrides
  };
}

function pythonProvider(env, options = {}) {
  return new PythonProvider({
    env,
    searchDefaultLocations: false,
    allowModuleFallback: false,
    diagnosticsTimeoutMs: 3_000,
    ...options
  });
}

test('PythonProvider：.py/.pyi 选中、按 root 复用、pyright 结果与 --stdio', async t => {
  const pyright = makeWrapper('pyright-langserver');
  const provider = pythonProvider(cleanEnv({ THINKFUSION_PYTHON_LSP: pyright.wrapper }));
  const registry = new LspProviderRegistry([provider]);
  t.after(() => registry.dispose());

  assert.equal(registry.providerFor(A)?.id, 'python');
  assert.equal(registry.providerFor(STUB)?.id, 'python');
  assert.equal(registry.providerFor(join(root, 'main.go')), null);

  const probe = provider.probe(root);
  assert.equal(probe.available, true, probe.detail ?? '');
  assert.match(probe.detail ?? '', /pyright-langserver/);

  const first = registry.get(root, A);
  const second = registry.get(root, A);
  assert.ok(first);
  assert.equal(first, second, '同一个 root 必须复用同一个客户端');

  const definition = await first.definition({ file: B, line: 3, character: 8 });
  assert.equal(definition[0].path, 'a.py');
  assert.equal(definition[0].line, 1);
  assert.equal(definition[0].character, 5);
  assert.match(definition[0].preview ?? '', /def greet/);

  const references = await first.references({ file: A, line: 1, character: 5 });
  assert.deepEqual(references.map(item => item.path).sort(), ['a.py', 'b.py']);

  const hover = await first.hover({ file: A, line: 1, character: 5 });
  assert.ok(hover);
  assert.equal(hover.display, 'def greet(name: str) -> str');
  assert.match(hover.documentation, /Say hi/);

  const symbols = await first.symbols(A);
  assert.deepEqual(symbols.map(item => item.name), ['greet']);
  assert.equal(symbols[0].kind, 'function');
  assert.equal(symbols[0].line, 1);

  const issues = await first.diagnostics(BROKEN);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].path, 'broken.py');
  assert.equal(issues[0].line, 2);
  assert.equal(issues[0].column, 12);
  assert.equal(issues[0].severity, 'error');
  assert.equal(issues[0].source, 'pyright-langserver');
  assert.equal(issues[0].code, 'reportUndefinedVariable');

  const opened = readFileSync(OPENS, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const openedA = opened.find(item => item.uri.endsWith('/a.py'));
  assert.ok(openedA, 'a.py 必须被 didOpen');
  assert.equal(openedA.languageId, 'python');
  assert.equal(openedA.text, readFileSync(A, 'utf8'));
  assert.equal(readFileSync(pyright.argsFile, 'utf8'), '--stdio');
});

test('pylsp：显式安装目录可发现，默认 stdio 不追加 --stdio', async t => {
  const install = join(root, 'pylsp-install');
  const wrapper = makeWrapper('pylsp', join(install, 'bin'));
  const provider = pythonProvider(cleanEnv({ THINKFUSION_PYTHON_LSP: install }));
  const registry = new LspProviderRegistry([provider]);
  t.after(() => registry.dispose());

  const probe = provider.probe(root);
  assert.equal(probe.available, true, probe.detail ?? '');
  assert.match(probe.detail ?? '', /pylsp/);

  const client = registry.get(root, A);
  assert.ok(client);
  assert.equal(client.source, 'pylsp');
  const symbols = await client.symbols(A);
  assert.equal(symbols[0].name, 'greet');
  assert.equal(readFileSync(wrapper.argsFile, 'utf8'), '');
});

test('工程内 node_modules/.bin 可自动发现 pyright-langserver', () => {
  const projectRoot = join(root, 'project-local');
  const wrapper = makeWrapper(
    'pyright-langserver',
    join(projectRoot, 'node_modules', '.bin')
  );
  const launch = resolvePythonLspLaunch(
    projectRoot,
    cleanEnv({ FAKE_ROOT: projectRoot }),
    [],
    { searchDefaultLocations: false, allowModuleFallback: false }
  );
  assert.ok(launch);
  assert.equal(launch.source, 'pyright-langserver');
  assert.equal(launch.command, wrapper.wrapper);
  assert.deepEqual(launch.args, ['--stdio']);
});

test('缺少服务：PythonProvider 被选中但明确 LSP_UNAVAILABLE', () => {
  const provider = pythonProvider(cleanEnv());
  const registry = new LspProviderRegistry([provider]);
  try {
    assert.equal(registry.providerFor(A)?.id, 'python');
    assert.equal(registry.get(root, A), null);
    assert.equal(provider.probe(root).available, false);
    assert.match(registry.unavailableReason(A, root), /LSP_UNAVAILABLE/);
    assert.match(registry.unavailableReason(A, root), /没有找到 Python 语言服务/);
  } finally {
    registry.dispose();
  }
});

test('诊断超时：服务没有发布时明确 LSP_TIMEOUT', async t => {
  const pyright = makeWrapper('pyright-langserver');
  const provider = pythonProvider(
    cleanEnv({ THINKFUSION_PYTHON_LSP: pyright.wrapper, FAKE_MODE: 'silent' }),
    { diagnosticsTimeoutMs: 300 }
  );
  const registry = new LspProviderRegistry([provider]);
  t.after(() => registry.dispose());
  const client = registry.get(root, A);
  assert.ok(client);
  await assert.rejects(client.diagnostics(A), /LSP_TIMEOUT/);
});

test('pull 诊断：服务声明 diagnosticProvider 时走 textDocument/diagnostic', async t => {
  const pyright = makeWrapper('pyright-langserver');
  const provider = pythonProvider(
    cleanEnv({ THINKFUSION_PYTHON_LSP: pyright.wrapper, FAKE_MODE: 'pull' })
  );
  const registry = new LspProviderRegistry([provider]);
  t.after(() => registry.dispose());
  const client = registry.get(root, A);
  assert.ok(client);
  const issues = await client.diagnostics(A);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, 'warning');
  assert.equal(issues[0].code, 'P001');
});

test('ContextBuilder 与影响分析：Python 来源跟着客户端，不冒充 TypeScript AST', async t => {
  const pyright = makeWrapper('pyright-langserver');
  const provider = pythonProvider(cleanEnv({ THINKFUSION_PYTHON_LSP: pyright.wrapper }));
  const registry = new LspProviderRegistry([provider]);
  t.after(() => registry.dispose());
  const client = registry.get(root, A);
  assert.ok(client);

  const pack = await buildCodeContext(client, root, A, { line: 1, character: 5 }, 50);
  assert.equal(pack.source, 'pyright-langserver');
  assert.ok(pack.symbols.some(item => item.name === 'greet'));
  assert.ok(pack.references.some(item => item.path === 'b.py'));

  const impact = await buildImpact(
    client,
    root,
    A,
    { line: 1, character: 5 },
    join(root, '.python-impact')
  );
  assert.equal(impact.source, 'pyright-langserver+lsp');
  assert.ok(impact.relations.some(item => item.path === 'b.py' && item.kind === 'reference'));
  assert.ok(
    impact.relations.every(item => item.confidence === 'POSSIBLE'),
    '没有 Python AST 时不能标 EXACT'
  );
});

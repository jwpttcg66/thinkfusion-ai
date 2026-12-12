/**
 * 通用 stdio LSP 客户端 + Java Provider。
 *
 * 用一个真实的子进程（本文件临时写出的假 LSP 服务器）验证：
 * 1. Content-Length 分帧能拆包、能一次读多条；
 * 2. initialize 握手会回答 workspace/configuration；
 * 3. definition / references / hover / documentSymbol 的 0-based → 1-based 转换；
 * 4. didOpen 真的把整份文件文本发给了服务；
 * 5. push 诊断与 pull 诊断都能归一成路径/行号/严重级；没有发布时明确超时；
 * 6. JavaProvider 找到 JDT LS 启动器、按 .java 选中、并按 root 复用客户端。
 *
 * 不依赖本机安装 JDT LS：用一个 shell 包装脚本冒充 jdtls，把同一个假服务器
 * 拉起来；Java 运行时也用临时脚本冒充，只验证解析与启动参数。
 *
 * Run with: npm run test:lsp-java
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { MessageDecoder, encodeMessage } from '../out-test/main/lsp/framing.js';
import { StdioLspClient } from '../out-test/main/lsp/stdio.js';
import { JavaProvider, resolveJdtlsLaunch } from '../out-test/main/lsp/java.js';
import { LspProviderRegistry } from '../out-test/main/lsp/providers.js';
import { buildCodeContext } from '../out-test/main/lsp/context.js';
import { buildImpact } from '../out-test/main/lsp/impact.js';

const root = mkdtempSync(join(tmpdir(), 'tf-java-lsp-'));
after(() => rmSync(root, { recursive: true, force: true }));

const SOURCE = join(root, 'fake-lsp.mjs');
const A = join(root, 'A.java');
const B = join(root, 'B.java');
const BROKEN = join(root, 'Broken.java');
const OPENS = join(root, 'opens.jsonl');
const CONFIG_SEEN = join(root, 'config-seen.json');
const REFS_SEEN = join(root, 'refs-seen.json');

mkdirSync(join(root, 'src'), { recursive: true });
writeFileSync(A, [
  'package demo;',
  '',
  'public class A {',
  '    public String greet(String name) {',
  '        return "hi " + name;',
  '    }',
  '}'
].join('\n'));
writeFileSync(B, [
  'package demo;',
  '',
  'public class B {',
  '    void run() {',
  '        String text = new A().greet("world");',
  '    }',
  '}'
].join('\n'));
writeFileSync(BROKEN, [
  'package demo;',
  '',
  'public class Broken {',
  '    void run() {',
  '        missing();',
  '    }',
  '}'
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
    "const a = pathToFileURL(path.join(root, 'A.java')).href;",
    "const b = pathToFileURL(path.join(root, 'B.java')).href;",
    "const opens = path.join(root, 'opens.jsonl');",
    "const configSeen = path.join(root, 'config-seen.json');",
    "const refsSeen = path.join(root, 'refs-seen.json');",
    '',
    'let buffer = Buffer.alloc(0);',
    'function send(message) {',
    '  const body = Buffer.from(JSON.stringify(message), "utf8");',
    '  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\\r\\n\\r\\n`), body]));',
    '}',
    '',
    'function handle(message) {',
    '  if (message.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: 900, method: "workspace/configuration", params: { items: [{ section: "java" }] } });',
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
    '  if (message.id === 900) {',
    '    writeFileSync(configSeen, JSON.stringify(message.result));',
    '    return;',
    '  }',
    '  if (message.method === "initialized") return;',
    '  if (message.method === "textDocument/didOpen") {',
    '    const textDocument = message.params.textDocument;',
    '    appendFileSync(opens, JSON.stringify({ uri: textDocument.uri, languageId: textDocument.languageId, version: textDocument.version, text: textDocument.text }) + "\\n");',
    '    if (mode === "push") {',
    '      setTimeout(() => {',
    '        const broken = textDocument.uri.endsWith("Broken.java");',
    '        send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: {',
    '          uri: textDocument.uri,',
    '          diagnostics: broken ? [{',
    '            range: { start: { line: 4, character: 8 }, end: { line: 4, character: 17 } },',
    '            severity: 1,',
    '            message: "The method missing() is undefined",',
    '            code: "Java123",',
    '            source: "Java"',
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
    '      targetRange: { start: { line: 2, character: 0 }, end: { line: 6, character: 1 } },',
    '      targetSelectionRange: { start: { line: 2, character: 13 }, end: { line: 2, character: 14 } }',
    '    }] });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/references") {',
    '    writeFileSync(refsSeen, JSON.stringify(message.params));',
    '    send({ jsonrpc: "2.0", id: message.id, result: [',
    '      { uri: a, range: { start: { line: 2, character: 13 }, end: { line: 2, character: 14 } } },',
    '      { uri: b, range: { start: { line: 4, character: 26 }, end: { line: 4, character: 31 } } }',
    '    ] });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/hover") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { contents: { kind: "markdown", value: "```java\\npublic class A\\n```\\n\\nA class doc" } } });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/documentSymbol") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: [{',
    '      name: "A",',
    '      kind: 5,',
    '      range: { start: { line: 2, character: 0 }, end: { line: 6, character: 1 } },',
    '      selectionRange: { start: { line: 2, character: 13 }, end: { line: 2, character: 14 } },',
    '      children: [{',
    '        name: "greet",',
    '        kind: 6,',
    '        range: { start: { line: 3, character: 4 }, end: { line: 5, character: 5 } },',
    '        selectionRange: { start: { line: 3, character: 18 }, end: { line: 3, character: 23 } }',
    '      }]',
    '    }] });',
    '    return;',
    '  }',
    '  if (message.method === "textDocument/diagnostic") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { kind: "full", items: [{',
    '      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },',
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

function newClient(mode, source = 'fakelsp', diagnosticsTimeoutMs = 3000) {
  return new StdioLspClient({
    root,
    command: process.execPath,
    args: [SOURCE],
    source,
    env: { ...process.env, FAKE_ROOT: root, FAKE_MODE: mode },
    diagnosticsTimeoutMs
  });
}

test('分帧：半包、粘包、大小写 Content-Length 都能解', () => {
  const decoder = new MessageDecoder(4096);
  const frame = encodeMessage({ jsonrpc: '2.0', id: 1, method: 'x' });
  assert.deepEqual(decoder.push(frame.subarray(0, 7)), []);
  const rest = decoder.push(frame.subarray(7));
  assert.equal(rest.length, 1);
  assert.deepEqual(rest[0], { jsonrpc: '2.0', id: 1, method: 'x' });

  const two = Buffer.concat([encodeMessage({ id: 2 }), encodeMessage({ id: 3 })]);
  assert.deepEqual(new MessageDecoder(4096).push(two), [{ id: 2 }, { id: 3 }]);

  const lower = Buffer.from(`content-length: 8\r\n\r\n{"id":4}`, 'ascii');
  assert.deepEqual(new MessageDecoder(4096).push(lower), [{ id: 4 }]);
});

test('通用客户端：握手回答配置，四类查询坐标转成 1-based', async t => {
  const client = newClient('push');
  t.after(() => client.dispose());

  const definition = await client.definition({ file: B, line: 5, character: 27 });
  assert.equal(definition.length, 1);
  assert.equal(definition[0].path, 'A.java');
  assert.equal(definition[0].line, 3);
  assert.equal(definition[0].character, 14);
  assert.match(definition[0].preview ?? '', /public class A/);

  const references = await client.references({ file: A, line: 3, character: 14 });
  assert.deepEqual(references.map(item => item.path).sort(), ['A.java', 'B.java']);
  const refsParams = JSON.parse(readFileSync(REFS_SEEN, 'utf8'));
  assert.equal(refsParams.context.includeDeclaration, true);

  const hover = await client.hover({ file: A, line: 3, character: 14 });
  assert.ok(hover);
  assert.equal(hover.display, 'public class A');
  assert.match(hover.documentation, /A class doc/);

  const symbols = await client.symbols(A);
  assert.deepEqual(symbols.map(item => item.name), ['A', 'greet']);
  assert.equal(symbols[0].kind, 'class');
  assert.equal(symbols[1].kind, 'method');
  assert.equal(symbols[1].line, 4);

  const config = JSON.parse(readFileSync(CONFIG_SEEN, 'utf8'));
  assert.ok(Array.isArray(config), 'workspace/configuration 必须逐项回答');
  assert.equal(config.length, 1);

  const opens = readFileSync(OPENS, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const opened = opens.find(item => item.uri.endsWith('A.java'));
  assert.ok(opened, 'A.java 必须被 didOpen');
  assert.equal(opened.languageId, 'java');
  assert.equal(opened.text, readFileSync(A, 'utf8'));
});

test('push 诊断：发布后返回归一结果；没有错误时返回空数组', async t => {
  const client = newClient('push');
  t.after(() => client.dispose());

  const broken = await client.diagnostics(BROKEN);
  assert.equal(broken.length, 1);
  assert.equal(broken[0].path, 'Broken.java');
  assert.equal(broken[0].line, 5);
  assert.equal(broken[0].column, 9);
  assert.equal(broken[0].severity, 'error');
  assert.equal(broken[0].source, 'fakelsp');
  assert.equal(broken[0].code, 'Java123');
  assert.match(broken[0].message, /missing/);

  const clean = await client.diagnostics(A);
  assert.deepEqual(clean, []);
});

test('pull 诊断：服务声明 diagnosticProvider 时走 textDocument/diagnostic', async t => {
  const client = newClient('pull');
  t.after(() => client.dispose());

  const issues = await client.diagnostics(A);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].line, 2);
  assert.equal(issues[0].column, 3);
  assert.equal(issues[0].severity, 'warning');
  assert.equal(issues[0].code, 'P001');
});

test('诊断超时：服务没发布时明确报 LSP_TIMEOUT，不拿空数组冒充“没有错误”', async t => {
  const client = newClient('silent', 'fakelsp', 300);
  t.after(() => client.dispose());
  await assert.rejects(client.diagnostics(A), /LSP_TIMEOUT/);
});

test('ContextBuilder 与影响分析：来源跟着客户端走，Java 不冒充 TypeScript AST', async t => {
  const client = newClient('push');
  t.after(() => client.dispose());

  const pack = await buildCodeContext(client, root, A, { line: 3, character: 14 }, 50);
  assert.equal(pack.source, 'fakelsp');
  assert.ok(pack.symbols.some(item => item.name === 'greet'));
  assert.ok(pack.references.some(item => item.path === 'B.java'));
  assert.equal(pack.hover?.display, 'public class A');

  const impact = await buildImpact(client, root, A, { line: 3, character: 14 }, join(root, '.impact'));
  assert.equal(impact.source, 'fakelsp+lsp');
  assert.ok(impact.relations.some(item => item.path === 'B.java' && item.kind === 'reference'));
  assert.ok(impact.relations.every(item => item.confidence === 'POSSIBLE'), '没有 AST 时不能标 EXACT');

  const second = await buildImpact(client, root, A, { line: 3, character: 14 }, join(root, '.impact'));
  assert.equal(second.cached, true);
});

function makeFakeJava() {
  const home = join(root, 'fake-java');
  mkdirSync(join(home, 'bin'), { recursive: true });
  const java = join(home, 'bin', 'java');
  writeFileSync(java, '#!/bin/sh\necho \'openjdk version "21.0.11" 2026-04-21 LTS\' >&2\nexit 0\n');
  chmodSync(java, 0o755);
  return { home, java };
}

function makeWrapper() {
  const wrapper = join(root, 'jdtls-wrapper');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${SOURCE}"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

test('JavaProvider：找到启动器、按 .java 选中、按 root 复用并返回 jdtls 结果', async t => {
  const fakeJava = makeFakeJava();
  const wrapper = makeWrapper();
  const env = {
    ...process.env,
    JAVA_HOME: fakeJava.home,
    THINKFUSION_JDTLS: wrapper,
    JDTLS_HOME: '',
    FAKE_ROOT: root,
    FAKE_MODE: 'push'
  };
  const provider = new JavaProvider({ dataDir: join(root, 'jdt-data'), env, diagnosticsTimeoutMs: 3000 });
  const registry = new LspProviderRegistry([provider]);
  t.after(() => registry.dispose());

  assert.equal(registry.providerFor(A)?.id, 'java');
  assert.equal(registry.providerFor(join(root, 'x.py')), null);
  assert.match(registry.unavailableReason(join(root, 'x.py')), /LSP_UNAVAILABLE/);

  const probe = provider.probe(root);
  assert.equal(probe.available, true, probe.detail ?? '');
  assert.match(probe.detail ?? '', /JDT LS/);
  assert.match(probe.detail ?? '', /openjdk/);

  const first = registry.get(root, A);
  const second = registry.get(root, A);
  assert.ok(first);
  assert.equal(first, second, '同一个 root 必须复用同一个客户端');

  const definition = await first.definition({ file: B, line: 5, character: 27 });
  assert.equal(definition[0].path, 'A.java');
  const issues = await first.diagnostics(BROKEN);
  assert.equal(issues[0].source, 'jdtls');
});

test('JavaProvider：安装目录布局能拼出 java -jar … -configuration … -data …', () => {
  const fakeJava = makeFakeJava();
  const install = join(root, 'jdt-install');
  mkdirSync(join(install, 'plugins'), { recursive: true });
  mkdirSync(join(install, 'config_mac'), { recursive: true });
  const launcher = join(install, 'plugins', 'org.eclipse.equinox.launcher_1.6.0.v20240101.jar');
  writeFileSync(launcher, '');
  const data = join(root, 'jdt-data-layout');

  const launch = resolveJdtlsLaunch(
    data,
    { ...process.env, JAVA_HOME: fakeJava.home, THINKFUSION_JDTLS: '', JDTLS_HOME: '' },
    [install]
  );
  assert.ok(launch, '完整布局必须被识别');
  assert.equal(launch.command, fakeJava.java);
  assert.ok(launch.args.includes('-jar'));
  assert.ok(launch.args.includes(launcher));
  assert.ok(launch.args.includes('-configuration'));
  assert.ok(launch.args.includes(join(install, 'config_mac')));
  assert.ok(launch.args.includes('-data'));
  assert.ok(launch.args.includes(data));
  assert.match(launch.detail, /JDT LS/);

  const byJar = resolveJdtlsLaunch(
    data,
    { ...process.env, JAVA_HOME: fakeJava.home, THINKFUSION_JDTLS: '', JDTLS_HOME: '' },
    [launcher]
  );
  assert.ok(byJar, '直接给 launcher jar 也应该能反推出安装目录');
  assert.ok(byJar.args.includes(join(install, 'config_mac')));
});

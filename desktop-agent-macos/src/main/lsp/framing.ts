/**
 * LSP base protocol：`Content-Length` 分帧的 JSON-RPC。
 *
 * 只实现标准要求的那一列头（`Content-Length`），大小写不敏感；其余头忽略。
 * 头部与单条消息都有上限：一个坏掉的服务器不能靠不发分隔符把主进程内存吃光。
 * 编码与解码都是纯函数/纯状态，便于单测直接喂字节。
 */

const HEADER_SEPARATOR = Buffer.from('\r\n\r\n', 'ascii');
const MAX_HEADER_BYTES = 1 << 16;

export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from(`Content-Length: ${String(body.length)}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

export class MessageDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxMessageBytes: number) {}

  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    for (;;) {
      const step = this.next();
      if (!step.ready) break;
      messages.push(step.message);
    }
    return messages;
  }

  private next(): { ready: false } | { ready: true; message: unknown } {
    const separator = this.buffer.indexOf(HEADER_SEPARATOR);
    if (separator < 0) {
      if (this.buffer.length > MAX_HEADER_BYTES) {
        throw protocolError(`LSP header exceeded ${String(MAX_HEADER_BYTES)} bytes without a terminator`);
      }
      return { ready: false };
    }
    if (separator > MAX_HEADER_BYTES) {
      throw protocolError(`LSP header exceeded ${String(MAX_HEADER_BYTES)} bytes`);
    }
    const headerText = this.buffer.toString('ascii', 0, separator);
    const contentLength = parseContentLength(headerText);
    if (contentLength > this.maxMessageBytes) {
      throw protocolError(
        `LSP message length ${String(contentLength)} exceeds the ${String(this.maxMessageBytes)}-byte limit`
      );
    }
    const bodyStart = separator + HEADER_SEPARATOR.length;
    const bodyEnd = bodyStart + contentLength;
    if (this.buffer.length < bodyEnd) return { ready: false };
    const body = this.buffer.toString('utf8', bodyStart, bodyEnd);
    this.buffer = this.buffer.subarray(bodyEnd);
    try {
      return { ready: true, message: JSON.parse(body) as unknown };
    } catch (error) {
      throw protocolError(
        `LSP message body was not valid JSON: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

function parseContentLength(headerText: string): number {
  for (const line of headerText.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== 'content-length') continue;
    const value = Number(line.slice(colon + 1).trim());
    if (!Number.isInteger(value) || value < 0) {
      throw protocolError(`invalid Content-Length header: ${JSON.stringify(line)}`);
    }
    return value;
  }
  throw protocolError(`LSP header block missing Content-Length: ${JSON.stringify(headerText)}`);
}

function protocolError(message: string): Error {
  return new Error(`LSP_PROTOCOL_ERROR：${message}`);
}

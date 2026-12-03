import { READ_ONLY_TOOLS, TOOL_NAMES, type PermissionPreset } from './contracts';

/**
 * 通用文本与 JSON 处理。
 *
 * 这里不再包含任何「模型输出执行协议」的模板或解析器。执行只认 Provider
 * 返回的原生工具调用；本文件只保留回答回显处理、通用 JSON 提取和工具名单
 * 这类与执行控制无关的纯函数。
 */

/**
 * Find the end of the JSON object starting at `start`, ignoring braces that
 * appear inside string literals.
 * @returns index of the matching `}`, or -1 when the object never closes.
 */
function matchBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }

    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return -1;
}

/**
 * Collect every balanced `{...}` span, outermost only.
 *
 * This is what makes generic JSON extraction work against a rendered chat page:
 * the answer arrives as *displayed* markdown, so the ``` fences are gone and
 * only the JSON body survives.
 */
function balancedObjects(text: string): string[] {
  const found: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const start = text.indexOf('{', cursor);
    if (start === -1) break;
    const end = matchBrace(text, start);
    if (end === -1) {
      cursor = start + 1;
      continue;
    }
    found.push(text.slice(start, end + 1));
    cursor = end + 1;
  }

  return found;
}

/**
 * Repair the two JSON mistakes models actually make.
 *
 * Raw newlines and tabs inside a string are illegal JSON but common when the
 * model writes a multi-line summary; trailing commas are the other one. Both
 * are unambiguous repairs — they cannot change the meaning of valid JSON.
 */
export function repairJson(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];

    if (inString) {
      if (escaped) {
        escaped = false;
        out += char;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        out += char;
        continue;
      }
      if (char === '"') {
        inString = false;
        out += char;
        continue;
      }
      if (char === '\n') {
        out += '\\n';
        continue;
      }
      if (char === '\r') {
        out += '\\r';
        continue;
      }
      if (char === '\t') {
        out += '\\t';
        continue;
      }
      out += char;
      continue;
    }

    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }

    // Trailing comma: drop it when the next meaningful character closes a
    // container. Look ahead past whitespace only.
    if (char === ',') {
      let ahead = index + 1;
      while (ahead < raw.length && /\s/.test(raw[ahead])) ahead += 1;
      const next = raw[ahead];
      if (next === '}' || next === ']') continue;
    }

    out += char;
  }

  return out;
}

/** Pull every JSON-looking block out of an answer, in document order. */
export function extractJsonBlocks(text: string): string[] {
  const blocks: string[] = [];
  const push = (candidate: string) => {
    const body = candidate.trim();
    if (body && !blocks.includes(body)) blocks.push(body);
  };

  // 1. Fenced code blocks (```json ... ``` or ``` ... ```)
  const fence = /```(?:json|JSON)?\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text)) !== null) push(match[1]);

  // 2. Bare objects — the normal case for a rendered page, where the fences are
  //    presentation and never reach innerText.
  for (const candidate of balancedObjects(text)) push(candidate);

  return blocks;
}

/**
 * Remove the prompt we sent from a captured page text.
 *
 * The echo is one *contiguous* region — the user bubble — so it is cut as a
 * region, located by comparing whitespace-normalised text. Line-by-line
 * stripping is wrong: a real answer and the prompt can share short lines.
 */
export function stripEcho(text: string, echo?: string): string {
  if (!echo || echo.length === 0) return text;
  if (echo.replace(/\s+/g, '').length < 40) return text;

  const whole = findIgnoringWhitespace(text, echo);
  if (whole) return `${text.slice(0, whole.start)}${text.slice(whole.end)}`;

  // Fallback: the page may have altered the middle of the echo (line numbers, a
  // collapsed block). Match a window at each end and cut everything between.
  const head = findIgnoringWhitespace(text, echo.slice(0, 80));
  if (!head) return text;
  const tail = findIgnoringWhitespace(text.slice(head.end), echo.slice(-80));
  if (!tail) return text;

  return `${text.slice(0, head.start)}${text.slice(head.end + tail.end)}`;
}

/**
 * Locate `needle` in `text` while ignoring every whitespace character.
 *
 * Whitespace is *dropped*, not collapsed to a space. A chat page reflows what it
 * is given: a prompt that reads "几点要求：\n1. …" comes back as "几点要求：1. …",
 * because the list item is its own block and `innerText` puts no separator
 * between the two.
 */
export function findIgnoringWhitespace(text: string, needle: string): { start: number; end: number } | null {
  const squeezedNeedle = needle.replace(/\s+/g, '');
  if (squeezedNeedle.length === 0) return null;

  const chars: string[] = [];
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (/\s/.test(char)) continue;
    chars.push(char);
    offsets.push(index);
  }

  const at = chars.join('').indexOf(squeezedNeedle);
  if (at === -1) return null;
  return { start: offsets[at], end: offsets[at + squeezedNeedle.length - 1] + 1 };
}

/**
 * True when the text still contains the prompt we sent.
 *
 * Used as a guard, not a repair: a candidate that is mostly our own words is not
 * an answer.
 */
export function containsEcho(text: string, echo?: string): boolean {
  if (!echo) return false;
  const head = echo.slice(0, 80);
  if (head.replace(/\s+/g, '').length < 40) return false;
  return findIgnoringWhitespace(text, head) !== null;
}

export function allowedToolsForPreset(preset: PermissionPreset): readonly string[] {
  if (preset === 'read-only') return READ_ONLY_TOOLS;
  // workspace-write 的语义是「能改工作区」，不是「能在工作区里起一个自带
  // 工具循环的 Agent」。后者只能在 danger-full-access 下出现；否则新增
  // agent.exec 会把一个既有预设悄悄扩大成「任意命令」。
  if (preset === 'workspace-write') return TOOL_NAMES.filter(id => id !== 'agent.exec');
  return TOOL_NAMES;
}

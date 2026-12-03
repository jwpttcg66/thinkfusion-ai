import {
  PROTOCOL,
  PlanSchema,
  ContextRequestSchema,
  ClarificationSchema,
  TaskCompleteSchema,
  TOOL_NAMES,
  READ_ONLY_TOOLS,
  type AgentPlan,
  type ExecutionReport,
  type PermissionPreset
} from './contracts';

/**
 * Protocol parsing and prompt construction.
 *
 * Deliberately free of Electron and Node APIs so the exact same logic can be
 * unit tested without launching the app.
 */

export type ParseResult =
  | { kind: 'none' }
  | { kind: 'truncated'; error: string }
  | { kind: 'invalid'; error: string }
  | { kind: 'conflict'; blocks: number }
  | { kind: 'plan'; plan: AgentPlan; planNotes?: string[] }
  | { kind: 'clarification'; questions: string[] }
  | { kind: 'complete'; summary: string };

interface Candidate {
  raw: string;
  value: unknown;
}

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
 * This is what makes the channel work against a rendered chat page: the answer
 * arrives as *displayed* markdown, so the ``` fences are gone and only the JSON
 * body survives. Relying on fences alone made every real answer parse as "no
 * protocol block".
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
 * are unambiguous repairs — they cannot change the meaning of valid JSON — so
 * fixing them is safer than rejecting a plan the model clearly produced.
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

  // 2. Legacy explicit wrapper
  const wrapper = /<AGENT_PLAN>\s*([\s\S]*?)\s*<\/AGENT_PLAN>/g;
  while ((match = wrapper.exec(text)) !== null) push(match[1]);

  // 3. Bare objects — the normal case for a rendered page, where the fences are
  //    presentation and never reach innerText.
  for (const candidate of balancedObjects(text)) push(candidate);

  return blocks;
}

/**
 * 回答里已经开始写 desktop-agent/v1 计划，但 JSON 没有闭合。
 *
 * 真机 2026-12-03：Qoder CLI 自己的会话日志里 thinking 是完整的，最终
 * assistant text 却只有 369 字符，停在一句描述中间，`stop_reason` 仍是
 * `end_turn`。这种回答没有可解析的协议块，但把它报成「没有找到协议块」
 * 是错诊断——模型明明找到了协议，只是没写完。
 */
function truncatedProtocolError(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const protocolAt = trimmed.indexOf(PROTOCOL);
  if (protocolAt === -1) return null;
  const objectAt = trimmed.lastIndexOf('{', protocolAt);
  if (objectAt === -1) return null;
  if (matchBrace(trimmed, objectAt) !== -1) return null;
  const head = trimmed.slice(objectAt, protocolAt);
  if (!/"protocol"\s*:\s*"?/.test(head)) return null;
  return `计划输出被截断：desktop-agent/v1 计划块只写到 ${String(trimmed.length)} 字符就结束，JSON 没有闭合。`;
}

/** 认识的协议 type；缺 `protocol` 字段时靠它认人。 */
const PROTOCOL_TYPES = new Set(['plan', 'execution_report', 'clarification_required', 'task_complete']);

/**
 * 这是不是一个协议消息。
 *
 * 除了认 `protocol: desktop-agent/v1`，也要认**少写这一行**的：
 * 2026-11-22 真机，一个已经验证通过的任务在收尾轮只回了
 * `{"type":"task_complete","taskId":…,"roundId":…}`，没有 protocol 字段，
 * 于是整轮被判成「回答中没有找到协议块」，重试三次后任务 failed——执行明明
 * 成功了，却因为少一个字段交不出结论。
 *
 * 放宽到「type 认识」或「带着 steps 的计划形状」，剩下的仍由各自的 schema
 * 与 taskId / roundId 校验兜住：随手写一段带 steps 的 JSON 过不了校验。
 */
function isProtocolMessage(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.protocol === PROTOCOL) return true;
  // 明确写了别的协议版本：那不是我们的消息，别猜。
  if (typeof record.protocol === 'string' && record.protocol.trim()) return false;
  if (typeof record.type === 'string' && PROTOCOL_TYPES.has(record.type)) return true;
  return Array.isArray(record.steps);
}

/**
 * Interpret one answer.
 *
 * Returns `none` when the answer carries no protocol block at all, and
 * `invalid` when it carries something that claims to be a protocol message but
 * fails validation. Callers must treat both as "do not execute".
 */
/**
 * Remove the prompt we sent from a captured page text.
 *
 * The prompt is full of example protocol blocks — a clarification sample and a
 * completion sample, both carrying the real taskId and roundId. If the capture
 * includes the echoed user bubble, those samples parse as genuine messages and
 * the loop acts on a plan nobody approved (or ends the task on a completion
 * sample).
 *
 * The echo is one *contiguous* region — the user bubble — so it is cut as a
 * region, located by comparing whitespace-normalised text. Stripping line by
 * line was tried first and is wrong: the prompt's own JSON template contains
 * lines such as `"protocol": "desktop-agent/v1",` and `"type": "plan",` that a
 * real answer also contains, so line matching deleted the answer's own fields
 * and turned a valid plan into unparseable text.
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
 * between the two. Collapsing to a single space inserts a character the page
 * never had, and the match fails — which is how the echo check silently stopped
 * working and a prompt was accepted as the answer.
 *
 * Returns offsets into the original string, so the caller cuts the original
 * rather than a normalised copy.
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
 * an answer, and accepting it would parse the prompt's own example blocks.
 */
export function containsEcho(text: string, echo?: string): boolean {
  if (!echo) return false;
  const head = echo.slice(0, 80);
  if (head.replace(/\s+/g, '').length < 40) return false;
  return findIgnoringWhitespace(text, head) !== null;
}

/**
 * 把 `completion` 的几种等价写法收敛成 `{ condition: string }`。
 *
 * 为什么值得容忍：网页里的模型经常把「完成条件」写成一句话、一个数组，
 * 或者一个 `{ criteria: [...] }` 的对象——语义完全一样，都是「怎样算做完」。
 * 严格拒绝的代价不是「让它重写一次」，而是**整条任务直接失败**：实测三次
 * 里有一次就连续写错三遍（`completion: []` → `{criteria: []}` → 再错），
 * 用户看到的是「任务失败」，而不是「搜索和跑代码不能用」。
 *
 * 只做这一处收敛，其它字段一律照旧严格：`steps` 的工具名与参数直接决定
 * 真机要跑什么，容错在那里就是把「模型写错了」变成「机器做错事」。
 */
function normalizePlanShape(value: Record<string, unknown>): Record<string, unknown> {
  // 有的模型把计划包在 { schema, plan: { steps } } 里；先摊平。
  const wrapped = value.plan;
  if (value.type === undefined && wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped) && !value.steps) {
    value = { ...(wrapped as Record<string, unknown>), protocol: value.schema ?? value.protocol, type: 'plan', taskId: value.taskId, roundId: value.roundId };
  }
  // 白名单：只保留协议字段，模型爱加多少说明字段都不影响解析。
  const looksLikePlan = Array.isArray(value.steps);
  const protocol = value.protocol ?? PROTOCOL;
  const type = looksLikePlan && (value.type === undefined || value.type === PROTOCOL || value.type === 'plan')
    ? 'plan'
    : value.type;
  const next: Record<string, unknown> = {
    protocol,
    type,
    taskId: value.taskId,
    roundId: value.roundId,
    ...(typeof value.planId === 'string' ? { planId: value.planId } : {}),
    title: value.title,
    description: value.description,
    ...(value.kind ? { kind: value.kind } : {}),
    ...(value.design ? { design: value.design } : {}),
    steps: value.steps,
    ...(value.completion ? { completion: value.completion } : {}),
    ...(Array.isArray(value.contextRequests) ? { contextRequests: value.contextRequests } : {}),
    ...(Array.isArray(value.concerns) ? { concerns: value.concerns } : {})
  };
  // 模型常见别名：stepId / summary；计划字段缺失时用摘要兜底。
  delete next.summary;
  delete next.status;
  delete next.reason;
  delete next.knownResults;
  delete next.nextAction;
  if (Array.isArray(next.steps)) {
    next.steps = next.steps.map((step, index) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
      const item = { ...(step as Record<string, unknown>) };
      // id 只是个标识符：模型把「step-1」写成 1（run6c 真机 steps.0.id Expected string）
      // 不改变任何一步会执行什么，数字转字符串是纯机械修正；缺 id 才补默认值。
      if (typeof item.id === 'number' || typeof item.id === 'bigint') item.id = String(item.id);
      if (!item.id) item.id = item.stepId ?? `step-${String(index + 1)}`;
      delete item.stepId;
      // dependsOn 的协议形状是数组；模型写单个 id 时归一成一项，语义不变。
      if (typeof item.dependsOn === 'string' && item.dependsOn.trim()) {
        item.dependsOn = [item.dependsOn.trim()];
      }
      // 工具名别名不在这里改：交给下面的机械修正，改了什么要能写进 planNotes 给审批的人看。
      if (item.tool === 'git.status') {
        item.tool = 'shell.run';
        item.args = { command: 'git status --short' };
      }
      if (item.tool === 'project.dependencies') {
        item.tool = 'fs.readFile';
        item.args = { path: 'package.json' };
      }
      if (typeof item.args === 'object' && item.args && 'path' in (item.args as Record<string, unknown>)) {
        const args = item.args as Record<string, unknown>;
        const raw = args.path;
        if (typeof raw === 'string' && raw.startsWith('/')) {
          const marker = '/localLab/';
          const at = raw.indexOf(marker);
          if (at >= 0) args.path = raw.slice(at + marker.length).split('/').slice(2).join('/') || '.';
        }
      }
      // 编辑器习惯命名与协议名是同一语义：oldText/newText = oldString/newString，
      // expectSha256 = expectedHash。只改名，不补值、不猜值；缺的仍由 schema 拒绝。
      if (item.tool === 'fs.edit' && typeof item.args === 'object' && item.args) {
        const args = item.args as Record<string, unknown>;
        if (args.oldString === undefined && typeof args.oldText === 'string') {
          args.oldString = args.oldText;
        }
        if (args.newString === undefined && typeof args.newText === 'string') {
          args.newString = args.newText;
        }
        if (args.expectedHash === undefined && typeof args.expectSha256 === 'string') {
          args.expectedHash = args.expectSha256;
        }
        delete args.oldText;
        delete args.newText;
        delete args.expectSha256;
      }
      // 下面这两组都是模型爱回吐、但执行器没有对应概念、删掉不改变任何一步会执行什么的键。
      // 不删的代价在真机上量得出来：run1–run4 的 14 份被拒草稿里，步骤键出现频次
      // purpose ×48、expect ×14、dependsOn ×12、check ×8、checkType ×7、title ×6、expected ×6、
      // checkCategory ×5、note ×5、satisfiesCriteria ×4、dynamic ×2——complex 场那份
      // fs.writeFile ×2 + proc.exec ×4 的草稿就死在 title/expected 上，写盘轮因此一次
      // 都没进过被接受的计划。这串里 note / expect / dependsOn（还有 checksCategory、
      // description、acceptance、acceptanceCriteria）schema 本来就认（contracts.ts 的
      // stepNotes，M3-4d 与 P0-D 二轮补的），照 .strict() 原样放行、评审材料能看到，
      // 这里不碰；run6 normal 抓到第八个 category ×4（8 步草稿整份作废，写盘轮
      // 再一次没被接受），run6c 又抓到三个零语义键：why（纯注释）、expectedExitCode
      // （shell.run 执行器不校验退出码，删=无变化）、createDirs（fs 写工具本就自动
      // 建父目录，删=无变化）。删=语义不变的才进这份清单；allowMissing / fallback /
      // condition / optional / skipIfMissing 这类「有条件执行」是执行意图，删掉等于
      // 把模型的话改成必然执行，照旧整份拒绝并念出键名。
      delete item.purpose;
      delete item.reason;
      delete item.writes;
      delete item.notes;
      delete item.expectation;
      delete item.expected;
      delete item.title;
      delete item.check;
      delete item.checkType;
      delete item.checkCategory;
      delete item.satisfiesCriteria;
      delete item.dynamic;
      delete item.category;
      delete item.why;
      delete item.expectedExitCode;
      delete item.createDirs;
      // 修复计划里的纯标注字段：它们只描述问题严重度/是否阻塞，执行器不读。
      // 2026-12-02 真机：一份本来能执行的修复计划因为这两个键整份作废，又多问了
      // 模型一轮。它们不改变任何一步会做什么，删掉后把值并入 note 备查。
      for (const key of ['blocking', 'severity'] as const) {
        const value = item[key];
        if (value !== undefined) {
          const text = typeof value === 'string' ? value : JSON.stringify(value);
          const note = typeof item.note === 'string' ? item.note : '';
          item.note = `${note ? `${note}；` : ''}${key}: ${text}`.slice(0, 500);
          delete item[key];
        }
      }
      // Qoder 真机计划会回吐这些说明性键；执行器不读它们，删掉不改变任何一步。
      // fallback / optional / condition 等执行意图键仍不在此列，照旧整份拒绝。
      delete item.intent;
      delete item.unverified;
      delete item.successCriteria;
      delete item.passCriteria;
      delete item.successWhen;
      delete item.path;
      delete item.verification;
      // 真机第二轮里模型还会回吐两个不属于它的键：`step: 1` 是人写的序号（id 上面已经补过），
      // `status: "planned"` 是运行态字段被模型照抄回来。删掉，不让它把整份计划顶掉；
      // 但执行意图键不在此列——`optional` / `skipIfMissing`（这步可以不做）、`condition`
      // （满足什么条件才做）删掉等于把模型的真实意图改成必然执行，仍按未知键拒绝并说清
      // 该怎么做；`dependsOn` 不在此列，schema 认它，只是执行器不强制依赖（M3-4d）。
      delete item.step;
      delete item.status;
      return item;
    });

    // expectedHash 的机械修正：模型常把读取步骤 id 的前缀写错（`step:2` 指向
    // id 为 `step-2` 的步骤），或者干脆漏写。只要同一路径确实有更早的
    // fs.readFile / fs.stat，就能按模型已经表达出的意图补成合法引用；找不到
    // 同路径读取时仍然整份拒绝，不猜哈希、不跳过读取。
    const normalizedPath = (value: unknown): string | null =>
      typeof value === 'string'
        ? value.replace(/^\.\//, '').replace(/\/+/g, '/')
        : null;
    const earlierReads = new Map<string, string[]>();
    next.steps = (next.steps as unknown[]).map(step => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
      const item = step as Record<string, unknown>;
      const tool = typeof item.tool === 'string' ? item.tool : '';
      const args = item.args && typeof item.args === 'object' && !Array.isArray(item.args)
        ? item.args as Record<string, unknown>
        : null;
      const path = normalizedPath(args?.path);
      const id = typeof item.id === 'string' ? item.id : null;
      if (!args || !path || !id) return item;
      if (tool === 'fs.readFile' || tool === 'fs.stat') {
        const list = earlierReads.get(path) ?? [];
        list.push(id);
        earlierReads.set(path, list);
        return item;
      }
      const needsHash = tool === 'fs.edit'
        || tool === 'fs.applyPatch'
        || (tool === 'fs.writeFile' && args.overwrite === true);
      if (!needsHash) return item;
      const candidates = earlierReads.get(path) ?? [];
      if (candidates.length === 0) return item;
      const current = typeof args.expectedHash === 'string' ? args.expectedHash : null;
      // 已经是合法哈希或正确引用就不动。
      if (current && /^[a-f0-9]{64}$/i.test(current)) return item;
      const reference = current?.startsWith('step:') ? current.slice('step:'.length) : null;
      if (reference && candidates.includes(reference)) return item;
      let chosen: string | undefined;
      if (reference) {
        const matches = candidates.filter(candidate =>
          candidate === reference
          || candidate === `step-${reference}`
          || candidate.endsWith(`-${reference}`)
        );
        // 同路径只有一个读取步骤时，写错前缀也只会指向它；有多个候选且
        // 无法唯一命中时不猜，照旧拒绝。
        chosen = matches.length === 1
          ? matches[0]
          : candidates.length === 1 ? candidates[0] : undefined;
      } else {
        chosen = candidates[candidates.length - 1];
      }
      if (!chosen) return item;
      args.expectedHash = `step:${chosen}`;
      const note = typeof item.note === 'string' ? item.note : '';
      item.note = `${note ? `${note}；` : ''}expectedHash 自动引用步骤 ${chosen} 的读取结果`.slice(0, 500);
      return item;
    });
  }
  if (typeof next.title !== 'string' || !next.title.trim()) {
    const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
    next.title = (summary || '执行计划').slice(0, 120);
  }
  if (typeof next.description !== 'string') {
    next.description = typeof value.summary === 'string' ? value.summary.slice(0, 2000) : '';
  }
  if (!next.completion) {
    next.completion = { condition: '完成用户目标并通过真实验证' };
  }
  value = next;
  const completion = value.completion;
  const asCondition = (raw: unknown): string | null => {
    if (typeof raw === 'string') return raw.trim() || null;
    if (Array.isArray(raw)) {
      const parts = raw.map(item => String(item ?? '').trim()).filter(Boolean);
      return parts.length > 0 ? parts.join('；') : null;
    }
    return null;
  };

  const direct = asCondition(completion);
  if (direct) return { ...value, completion: { condition: direct } };

  if (completion && typeof completion === 'object' && !Array.isArray(completion)) {
    const record = completion as Record<string, unknown>;
    if (typeof record.condition === 'string' && record.condition.trim()) {
      // completion 协议只有 condition。模型常把 verification/criteria 等
      // 说明塞在同一个对象里；它们不改变完成条件本身，收敛掉，避免整份
      // 有效计划因为解释性字段被 strict schema 拒绝。
      return { ...value, completion: { condition: record.condition } };
    }
    for (const key of ['criteria', 'conditions', 'when', 'done']) {
      const alt = asCondition(record[key]);
      if (alt) return { ...value, completion: { condition: alt } };
    }
  }
  return value;
}

/**
 * 计划里「机械层面写歪了」的两类错误按 schema 自己的定义修回来，改了什么写进 `planNotes`。
 *
 * 真机两类都撞到过：
 * - 数值越界：一个「只读列出文件名和行数」的简单任务，模型把扫描参数写超（`maxDepth: 10` 对
 *   fs.list 上限 6、`maxEntries: 1000` 对上限 500），三轮 `plan.invalid` 报的都是同一类越界，
 *   430 秒后停在 `blocked`（`acceptance/v4-p0-flow-20261128/before-clamp-d9d22efd.events.json`）。
 * - 工具名别名：普通（改一个文件）场景 5 次 `plan.invalid` 有 3 次整份只报「计划里出现了不受支持的
 *   工具名」——一步一句、既不给名字也不给替代，模型下一轮照写。按「模型自己写出的那段草稿」计数
 *   （整份 events 文件的转义子串计数会把 `round.delta` 的整段快照和 `log` 里的计划正文重复算入，
 *   口径见 `acceptance/v4-p0-flow-20261128/EVIDENCE.md` §7.1）：normal 草稿 `shell.exec` 8、
 *   `proc.exec` 3、`fs.listDir` 1；simple 草稿 `fs.read` 9、`shell.exec` 4；真名 `fs.writeFile`
 *   在 normal 草稿里也写了 3 次——写盘意图发出来了，但从未进被接受的计划（见本文件
 *   `parsePlanWithMechanicalFixes` 上方那段「修正失败时报修正前的错」与 `normalizePlanShape`
 *   的回声键清单：run4 的草稿死于协议外键，别名表接得住名字、接不住整份作废）。
 *   1437 秒、四轮之后夹具里的 bug 一个字没改
 *   （`acceptance/v4-p0-flow-20261128/run2-simple-normal/normal.events.json`、
 *   `run2-simple-normal/simple.events.json`）。
 *
 * 边界：只修 zod 报在 `steps.*.tool` 上的判别值不匹配（且别名指向的真名确实在 TOOL_NAMES 里）与
 * `steps.*.args.*` 上的 `too_big` / `too_small`，并且**一份计划里剩下的问题必须全是这两类**。
 * `contextRequests` 的修正单独在 parse 之前做（见 `fixContextRequestsShape`）：这个字段只决定
 * 「系统替模型去读哪些证据」，截断、丢弃、剥未知键都不动 steps、不发新能力，且逐条写进 planNotes。
 * 其余（未知工具、未知键、缺必填、字符串越界——截断查询词等于换要搜的东西）照旧整份拒绝，否则这里就成了
 * 悄悄放宽计划校验、甚至悄悄提权的后门。工具最终能不能跑仍由 `agent/policy.ts` 按权限档判——
 * 这里只把名字改对，不发任何新能力。名字清单与数值上限的唯一定义处都是 contracts.ts。
 * `normalizePlanShape` 里那几条「连 args 一起重写」的桥接（`git.status` → `shell.run`、
 * `project.dependencies` → 读 package.json、绝对路径裁成相对路径）是换实现不是修格式，仍留在那儿，
 * 不由本函数背书。
 */
type PlanIssue = {
  path: (string | number)[];
  code: string;
  maximum?: unknown;
  minimum?: unknown;
  received?: unknown;
};
type ArgClamp = { stepIndex: number; stepId: string; key: string; from: number; to: number };
type ToolRename = { stepIndex: number; stepId: string; from: string; to: string };

/**
 * 只收「同一个意思的另一种写法」：新增条目要能指出真机上模型确实这么写过，不拿猜测换能力。
 * 前四条在 run2 的 `round.answer` 草稿里逐条指认得到（normal：shell.exec ×8、proc.exec ×3、
 * fs.listDir ×1；simple：fs.read ×9）；后四条是从 `normalizePlanShape` 里搬进来的——
 * 那里改完不留痕，审批的人看见的是一条模型没写过的工具名。
 */
const TOOL_ALIASES: Record<string, string> = {
  'shell.exec': 'shell.run',
  'proc.exec': 'shell.run',
  'fs.listDir': 'fs.list',
  'fs.read': 'fs.readFile',
  'fs.readText': 'fs.readFile',
  'fs.write': 'fs.writeFile',
  'fs.writeText': 'fs.writeFile',
  'project.read': 'fs.readFile'
};

function collectMechanicalFixes(
  issues: readonly PlanIssue[],
  steps: readonly unknown[]
): { clamps: ArgClamp[]; renames: ToolRename[] } | null {
  const clamps: ArgClamp[] = [];
  const renames: ToolRename[] = [];
  for (const issue of issues) {
    const path = issue.path;
    const stepIndex = path[1];
    if (typeof stepIndex !== 'number' || path[0] !== 'steps' || !steps[stepIndex]) return null;
    const step = steps[stepIndex] as { id?: unknown; args?: Record<string, unknown> };
    const stepId = typeof step.id === 'string' ? step.id : `#${String(stepIndex + 1)}`;
    // 工具字段走的是 discriminatedUnion：名字不在清单里报的是 invalid_union_discriminator，
    // 且**不带 received**（zod 只念期望值）。写错的名字只能回到计划里按下标自己取。
    if (
      path.length === 3
      && path[2] === 'tool'
      && (issue.code === 'invalid_enum_value' || issue.code === 'invalid_union_discriminator')
    ) {
      const written = steps[stepIndex] as { tool?: unknown };
      const from = typeof issue.received === 'string'
        ? issue.received
        : typeof written.tool === 'string' ? written.tool : '';
      const to = TOOL_ALIASES[from];
      if (!to || !(TOOL_NAMES as readonly string[]).includes(to)) return null;
      renames.push({ stepIndex, stepId, from, to });
      continue;
    }
    if (path.length === 4 && path[2] === 'args' && (issue.code === 'too_big' || issue.code === 'too_small')) {
      const key = String(path[3]);
      const raw = step.args?.[key];
      // 只夹数值：字符串的 too_big 代表「内容被改短了」，那是换语义不是越界。
      if (typeof raw !== 'number') return null;
      const bound = issue.code === 'too_big' ? issue.maximum : issue.minimum;
      if (typeof bound !== 'number') return null;
      clamps.push({ stepIndex, stepId, key, from: raw, to: bound });
      continue;
    }
    return null;
  }
  return clamps.length + renames.length > 0 ? { clamps, renames } : null;
}

/**
 * `contextRequests` 写歪的机械修正，在 PlanSchema 校验之前做。
 *
 * 真机（2026-11-29 设计任务 280eb6d3）连续三轮 plan.invalid 同类死法：>6 条、
 * kind 写成工具名（'fs.tree'）、缺必填 reason、混入步骤才有的 tool/args——每轮
 * 规划 ~9 分钟，整份判废就是纯白烧。这个字段只影响「系统替模型去读哪些证据」，
 * 所以截断超量、丢弃条目级不合法的、剥掉未知键都不改任何会执行的步骤，修了什么
 * 全部写进 planNotes 给审批的人看。判定口径就是 contracts.ts 的 ContextRequestSchema
 * 本身，不在这里复写枚举与必填清单。
 */
function fixContextRequestsShape(normalized: Record<string, unknown>): string[] {
  const raw = normalized.contextRequests;
  if (!Array.isArray(raw)) return [];
  const notes: string[] = [];
  const kept: unknown[] = [];
  const dropped: string[] = [];
  raw.slice(0, 6).forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      dropped.push(`第 ${index + 1} 条不是对象`);
      return;
    }
    const entry = { ...(item as Record<string, unknown>) };
    if (ContextRequestSchema.safeParse(entry).success) {
      kept.push(entry);
      return;
    }
    // 先剥未知键再试一次：strict() 的多余字段剥掉是纯机械动作。
    const stripped = { ...entry };
    for (const key of Object.keys(stripped)) {
      if (!(key in ContextRequestSchema.shape)) delete stripped[key];
    }
    const second = ContextRequestSchema.safeParse(stripped);
    if (second.success) {
      const extra = Object.keys(entry).filter(key => !(key in ContextRequestSchema.shape));
      notes.push(`contextRequests 第 ${index + 1} 条的多余字段（${extra.join('、')}）已剥离`);
      kept.push(stripped);
      return;
    }
    const why = second.error.issues
      .map(issue => `${issue.path.join('.') || '条目'}：${issue.message}`)
      .slice(0, 3)
      .join('、');
    dropped.push(`第 ${index + 1} 条（${why}）`);
  });
  if (raw.length > 6) notes.push(`contextRequests 写了 ${raw.length} 条超出上限 6，超出部分已截断`);
  if (dropped.length) notes.push(`contextRequests 无法机械修正的 ${dropped.length} 条已丢弃：${dropped.join('；')}`);
  normalized.contextRequests = kept;
  return notes;
}

function parsePlanWithMechanicalFixes(normalized: Record<string, unknown>): { plan: AgentPlan; planNotes: string[] } {
  const contextNotes = fixContextRequestsShape(normalized);
  const first = PlanSchema.safeParse(normalized);
  if (first.success) return { plan: first.data, planNotes: contextNotes };
  const steps = Array.isArray(normalized.steps) ? normalized.steps : [];
  // zod 的 issue 是纯对象，这里只读 path/code/maximum/minimum/received 五个字段。
  const fixes = collectMechanicalFixes(first.error.issues as unknown as PlanIssue[], steps);
  if (!fixes) throw first.error;
  const patched = JSON.parse(JSON.stringify(normalized)) as { steps: { tool?: unknown; args?: Record<string, unknown> }[] };
  for (const rename of fixes.renames) patched.steps[rename.stepIndex].tool = rename.to;
  for (const clamp of fixes.clamps) patched.steps[clamp.stepIndex].args![clamp.key] = clamp.to;
  const second = PlanSchema.safeParse(patched);
  // 修完还是过不了：说明越界/别名不是唯一原因，照旧整份拒绝，不拿机械修正当挡箭牌。
  // 但报的必须是「还剩什么」，不能把修正前的错原样抛回——真机（run4 simple 第 604e0f8e 轮，
  // 10 步坏名全在别名表里）收到的是只列那 9 个名字的文案，真正的拦点（未知键）一个字没有：
  // 坏名让整个步骤在判别器处失败，第一遍 parse 根本走不到该步骤的未知键检查。模型照着
  // 那份文案去改名字，下一轮撞上同一个没露过面的键，修复轮就这么白烧。已改掉的名字仍要提，
  // 模型才能对上「是哪一步」。contextRequests 已修正的条目同样要提。
  if (!second.success) {
    const receipt = [
      ...contextNotes,
      ...fixes.renames.map(item => `步骤 ${item.stepId} 的工具名 ${item.from} 已按同义工具改为 ${item.to}`),
      ...fixes.clamps.map(item => `步骤 ${item.stepId} 的 args.${item.key} 越界（${String(item.from)}）已夹到 ${String(item.to)}`)
    ].join('、');
    throw new Error(`计划经机械修正（${receipt}）后仍未通过校验，剩下不能自动改的问题：${describePlanIssues(second.error, steps)}`);
  }
  return {
    plan: second.data,
    planNotes: [
      ...contextNotes,
      ...fixes.renames.map(item =>
        `步骤 ${item.stepId} 的工具名 ${item.from} 不受支持，已按同义工具改为 ${item.to}`),
      ...fixes.clamps.map(item =>
        `步骤 ${item.stepId} 的 args.${item.key} 越界（模型写 ${String(item.from)}），已按工具上限改为 ${String(item.to)}`)
    ]
  };
}

export function parseAnswer(
  text: string,
  expected: { taskId: string; roundId: string },
  options: { ignoreEcho?: string } = {}
): ParseResult {
  const answer = stripEcho(text, options.ignoreEcho);
  const blocks = extractJsonBlocks(answer);
  const candidates: Candidate[] = [];
  let parseFailure: string | null = null;
  let truncatedFailure: string | null = null;

  for (const raw of blocks) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      try {
        value = JSON.parse(repairJson(raw));
      } catch (error) {
        if (raw.includes(PROTOCOL)) {
          truncatedFailure ??= truncatedProtocolError(raw);
        }
        // Only a block that mentions the protocol is worth reporting: prose
        // containing braces would otherwise turn into a bogus parse error.
        if (raw.includes(PROTOCOL) && parseFailure === null) {
          parseFailure = error instanceof Error ? error.message : String(error);
        }
        continue;
      }
    }
    if (isProtocolMessage(value)) candidates.push({ raw, value });
  }

  if (candidates.length === 0) {
    truncatedFailure ??= truncatedProtocolError(answer);
    if (truncatedFailure !== null) return { kind: 'truncated', error: truncatedFailure };
    return parseFailure === null ? { kind: 'none' } : { kind: 'invalid', error: `协议块无法解析：${parseFailure}` };
  }

  // Multiple distinct protocol messages means the model contradicted itself.
  const unique = new Set(candidates.map(item => JSON.stringify(item.value)));
  if (unique.size > 1) return { kind: 'conflict', blocks: unique.size };

  const value = candidates[0].value as Record<string, unknown>;
  // 计划有时只给了 steps、没给 type（重试时尤其常见）：按形状当成 plan，
  // 不再回报「未知的协议 type：undefined」让模型白改一轮。
  const type = typeof value.type === 'string'
    ? value.type
    : Array.isArray(value.steps)
      ? 'plan'
      : undefined;

  let planSteps: readonly unknown[] = [];
  try {
    if (type === 'plan') {
      const normalized = normalizePlanShape(value);
      planSteps = Array.isArray(normalized.steps) ? normalized.steps : [];
      const { plan, planNotes } = parsePlanWithMechanicalFixes(normalized);
      if (plan.taskId !== expected.taskId) {
        return { kind: 'invalid', error: `计划 taskId 不匹配（期望 ${expected.taskId}，实际 ${plan.taskId}）` };
      }
      if (plan.roundId !== expected.roundId) {
        return { kind: 'invalid', error: `计划 roundId 不匹配（期望 ${expected.roundId}，实际 ${plan.roundId}）` };
      }
      return { kind: 'plan', plan, ...(planNotes.length > 0 ? { planNotes } : {}) };
    }

    if (type === 'clarification_required') {
      const message = ClarificationSchema.parse(value);
      if (message.taskId !== expected.taskId || message.roundId !== expected.roundId) {
        return { kind: 'invalid', error: '澄清请求的 taskId / roundId 不匹配' };
      }
      return { kind: 'clarification', questions: message.questions };
    }

    if (type === 'task_complete') {
      // 模型常在完成消息里附带 reason / verification / issueResolution。
      // 这些是证据，不是协议字段；保留 summary（或 reason）后收敛，避免
      // 一个已经完成的真实任务被严格 schema 判成非法计划。
      const normalized = {
        protocol: PROTOCOL,
        type: 'task_complete' as const,
        taskId: value.taskId,
        roundId: value.roundId,
        summary:
          typeof value.summary === 'string' && value.summary.trim()
            ? value.summary
            : typeof value.reason === 'string' && value.reason.trim()
              ? value.reason
              : '任务完成'
      };
      const message = TaskCompleteSchema.parse(normalized);
      if (message.taskId !== expected.taskId || message.roundId !== expected.roundId) {
        return { kind: 'invalid', error: '完成消息的 taskId / roundId 不匹配' };
      }
      return { kind: 'complete', summary: message.summary };
    }

    return { kind: 'invalid', error: `未知的协议 type：${String(type)}` };
  } catch (error) {
    return { kind: 'invalid', error: describePlanIssues(error, planSteps) };
  }
}

/**
 * 把 zod 的校验错误翻成能照着做的话。
 *
 * 真机第一次改已有文件时，模型在同一份计划里给 `expectedHash` 填了占位符，用户
 * 看到的是 `[{"validation":"regex","code":"invalid_string","path":["steps",1,"args","expectedHash"]}]`。
 * 那条消息说不清「该怎么做」，而这里恰好有一个明确的下一步：先读，再写。
 */
export function describePlanIssues(
  error: unknown,
  steps?: readonly unknown[]
): string {
  const issues = (error as {
    issues?: Array<{
      path?: Array<string | number>;
      code?: string;
      keys?: string[];
      message?: string;
      received?: unknown;
    }>;
  })?.issues;
  if (!Array.isArray(issues)) return error instanceof Error ? error.message : String(error);
  // 同一个键经常在多个步骤上各犯一次（run6：category ×4），逐字重复的片段只留第一份——
  // 重复不添信息，反而把真正不同的拦点淹没。
  const seen = new Set<string>();
  return issues
    .map(issue => {
      const path = (issue.path ?? []).join('.');
      if (path.endsWith('expectedHash')) {
        return '修改已有文件必须带 64 位十六进制的 sha256，或引用本计划里更早、同一路径的读取步骤：expectedHash: "step:<读取步骤 id>"。两种都不能填占位值或猜';
      }
      if (path.endsWith('overwrite')) return 'overwrite 只能是 true 或 false';
      // 未知键原来直接吐 zod 的英文原文「Unrecognized key(s) in object: 'optional'」，模型看得懂
      // 字段名却不知道该把它想说的话放到哪儿，下一轮换个键再试一次。
      if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys) && issue.keys.length > 0) {
        return `步骤里多出的字段（${issue.keys.join('、')}）不在计划协议里：要补充说明就写进 note；`
          + 'optional / skipIfMissing 这类「这一步可以不做」执行器没有对应概念，删掉它';
      }
      // 真机上这条只报「计划里出现了不受支持的工具名」，一步一句、不给名字，模型无从改起。
      // 把写错的那个念出来，并给出该用的真名所在的范围。判别值错误里 zod 不给 received，
      // 所以按 steps 下标回到计划里取。
      if (path.endsWith('tool')) {
        const stepIndex = (issue.path ?? [])[1];
        const written = (typeof stepIndex === 'number'
          ? (steps?.[stepIndex] as { tool?: unknown } | undefined)?.tool
          : undefined);
        const bad = typeof issue.received === 'string'
          ? `「${issue.received}」`
          : typeof written === 'string' ? `「${written}」` : '（读不到具体名字）';
        return `步骤的工具名${bad}不受支持，必须原样使用这些名字：fs.* / git.* / code.* / json.query / csv.summary / sqlite.query / archive.* / text.* / image.resize / project.* / env.read / port.list / app.list / window.list / dns.lookup / time.now / process.tree / fs.du / test.run / shell.run / ask.user`;
      }
      if (path === 'steps') return '计划的步骤格式不对（每步要有 id / tool / args）';
      return `${path || '计划'}：${issue.message ?? '格式不正确'}`;
    })
    .filter(fragment => (seen.has(fragment) ? false : (seen.add(fragment), true)))
    .join('；');
}

// ---------------------------------------------------------------------------
// Prompt templates
// ---------------------------------------------------------------------------

/**
 * 只读档硬约束，单源供首轮/报告轮/修复轮共用。
 *
 * 规则 2 是为可写档写的（「别因为可能被拒绝就降级」），照搬到只读档会让模型规划写入步骤，
 * 审批门再拒绝、白白烧一轮。只在 `read-only` 注入，不改用户原话、不改其它档位行为。
 */
export function readOnlyConstraint(preset: PermissionPreset | undefined): string {
  if (preset !== 'read-only') return '';
  return `\n只读档（read-only）硬性约束：本次只允许只读工具。禁止在计划里写入任何修改、创建、删除、移动文件或执行命令的步骤；规则 2 在这里不适用，不要因为「可能被拒绝就降级」而硬塞写入步骤——只读就是本次的终态。需要写入才能完成的任务，返回 clarification_required 说明需要提升权限，不要规划越权步骤。\n`;
}

const PLAN_SHAPE = `{
  "protocol": "${PROTOCOL}",
  "type": "plan",
  "taskId": "<原样回填>",
  "roundId": "<原样回填>",
  "title": "计划标题",
  "description": "计划说明",
  "kind": "design | implementation",
  "design": { "document": "设计文档正文（仅 design）", "viewpoints": ["观点（仅 design）"] },
  "steps": [
    { "id": "step-1", "tool": "fs.list", "description": "说明", "args": { "path": "." } }
  ],
  "decomposition": [
    { "id": "task-1", "title": "可独立验收的子任务", "acceptanceCriteria": ["验收条件"], "stepIds": ["step-1"] }
  ],
  "completion": { "condition": "可验证的完成条件" },
  "contextRequests": [
    { "kind": "FILE_READ | DIRECTORY_DISCOVERY | SYMBOL_LOOKUP | CALL_RELATION | TEST_DISCOVERY | DIFF_READ",
      "reason": "可选：为什么需要这份上下文",
      "paths": ["可选：相对路径"], "directory": "可选：目录", "symbol": "可选：符号名", "baseRef": "可选：diff 基线" }
  ],
  "concerns": [
    { "topic": "可选：你认为需要评审的议题", "reason": "可选：原因", "goal": "可选：辩清后要落到的裁定" }
  ]
}`;

const TOOL_SPEC = `可用工具（只能使用这些，args 必须严格匹配）：
- fs.list:      { "path": string }                                   列出目录
- fs.readFile:  { "path": string, "offset"?: number, "limit"?: number }
                 按行读文本文件：offset 从 1 开始，limit 默认/上限 2000 行。
                 结果带 totalLines / startLine / endLine / truncated / numbered；
                 content 是不带行号原文，改文件时用它做 oldString。
- fs.mkdir:     { "path": string }                                   创建目录
- fs.writeFile: { "path": string, "content": string, "overwrite"?: boolean, "expectedHash"?: string }
                 默认只创建新文件；要改已有文件必须 overwrite=true 并附上
                 先前 fs.readFile 结果里的 sha256，不匹配会被拒绝。
                 expectedHash 可写 64 位 sha256，也可写 "step:<读取步骤 id>"，引用
                 本计划里更早、同一路径的 fs.readFile / fs.stat。Runtime 会在前一步
                 完成后解析真实 sha256；不要填占位值或猜一个哈希。
- fs.tree:      { "path": string, "maxDepth"?: number, "maxEntries"?: number }
                 递归列出工程目录（忽略 node_modules / .git / 构建产物）。
- fs.search:    { "query": string, "path"?: string, "maxResults"?: number }
                 按内容搜索文本，返回 路径:行号 与命中的那一行。
- fs.find:      { "pattern": string, "path"?: string, "maxResults"?: number }
                 按文件名/相对路径通配找文件：* 匹配一段、** 匹配多级、? 匹配一个字符，
                 例如 "*.md"、"src/**/*.ts"。只返回路径，不读内容。
- fs.stat:      { "path": string }
                 文件元数据：类型、字节、权限、修改时间；小文本文件还带 sha256 与 lines（总行数）。
- fs.edit:      { "path": string, "oldString": string, "newString": string, "replaceAll"?: boolean, "expectedHash": string }
                 按字面量替换已有文件。oldString 必须逐字一致，默认只允许出现一次；
                 出现多次就补上下文或显式 replaceAll。必须带 fs.readFile/fs.stat
                 结果里的 sha256；缺失或与磁盘不一致会被拒绝（OBSERVATION_REQUIRED）。
                 同一份计划里可以先 fs.readFile，再在后续步骤写
                 "expectedHash": "step:<读取步骤 id>"，不必额外拆一轮。
- fs.remove:    { "path": string, "recursive"?: boolean, "permanent"?: boolean }
                 默认移入废纸篓；目录必须 recursive。permanent 只有完全权限才生效。
- fs.move:      { "from": string, "to": string }      移动/改名；目标已存在会被拒绝。
- fs.copy:      { "from": string, "to": string }      复制文件或目录；目标已存在会被拒绝。
- fs.readImage: { "path": string }
                 读 PNG/JPEG/GIF/WebP，返回 mime、字节、宽高、sha256 与 base64。
- fs.revert:    { }
                 只读之外的动作：把本轮改过的文件恢复到第一次修改前（新建的删除）。
- fs.applyPatch: { "path": string, "patch": string, "expectedHash": string }
                 按单文件 unified diff 一次改多处。patch 必须含 @@ hunk 头；
                 上下文与原文件对不上就整份拒绝，不会写入一半。必须带读到的
                 sha256，或引用本计划里更早、同一路径读取步骤的 "step:<id>"；
                 缺失或与磁盘不一致会被拒绝（OBSERVATION_REQUIRED）。
- git.worktree: { "action": "list" | "add" | "remove", "path"?: string, "branch"?: string,
                 "create"?: boolean, "force"?: boolean }
                 列出/新增/移除 git 工作树。add 要 path 与 branch；create=true 时用 -b
                 新建分支。remove 要 path；有未提交改动会报 WORKTREE_DIRTY，确认不要了
                 才 force=true。参数逐个构造，不接受 shell 语法与以 - 开头的分支名。
- project.dependencies: { "path"?: string, "maxEntries"?: number }
                 只读。读 package.json，返回包管理器、锁文件、脚本名、各类依赖数量与前若干项。
- project.outline: { "path"?: string, "maxFiles"?: number, "maxSymbols"?: number }
                 只读。扫描 .ts/.tsx/.js/.mjs/.py（跳过 node_modules 等），
                 列出导出符号及行号；超过上限会在 truncated 里说明。
- code.definition: { "path": string, "line": number, "character": number }
                 只读。1-based 行列，跳到符号定义；TypeScript 走 tsserver。
                 没有语言服务时明确报 LSP_UNAVAILABLE，不拿正则结果冒充。
- code.references: { "path": string, "line": number, "character": number }
                 只读。列出引用位置（含声明处）；文本匹配不等于调用。
- code.symbols:  { "path": string, "max"?: number }
                 只读。按文件列出符号与行号（navtree）。
- code.hover:    { "path": string, "line": number, "character": number }
                 只读。取光标处的类型签名与文档。
- code.context:  { "path": string, "line"?: number, "character"?: number, "max"?: number }
                 只读。一次给出该文件的符号、定义、引用、类型签名与候选测试，
                 每条标 source；引用不等于调用，测试只是候选。
- code.impact:   { "path": string, "line": number, "character": number }
                 只读。影响面：定义、引用、调用（AST 确认）与候选测试；
                 每条标 EXACT / POSSIBLE，结果按文件 mtime 缓存。
- code.search: { "query": string, "mode"?: "CODE"|"MEMORY"|"HYBRID", "limit"?: number, "context"?: boolean }
                 只读。用本地代码索引（AST + SQLite FTS5）和工程记忆检索；
                 返回每条结果的路径、行号、来源与置信度；没有 READY 索引时先建。
                 候选记忆不会被说成已确认事实。
- code.team.run: { "task": string, "files"?: string[], "members"?: string[], "maxParallel"?: number }
                 让多个 Agent 并行出方案（探索/编码/验证/评审）；Code 角色只回
                 unified diff，不改工作区。冲突文件会列出来。
- code.ast:      { "path": string, "max"?: number }
                 只读。TypeScript 语法树摘要：imports / 声明 / 调用点；
                 没有 typescript 包时明确 AST_UNAVAILABLE。
- git.status:    { "path"?: string, "maxEntries"?: number }
                 只读。当前分支、与上游的领先/落后提交数、逐文件改动（index/worktree 状态字母）。
- git.diff:      { "path"?: string, "staged"?: boolean, "commit"?: string, "maxBytes"?: number }
                 只读。看工作区/暂存区/某次提交的差异；超过上限时 truncated=true。
- git.log:       { "path"?: string, "limit"?: number }
                 只读。最近若干条提交：hash、作者、ISO 时间、标题。
- git.show:      { "commit": string, "stat"?: boolean, "maxBytes"?: number }
                 只读。看某次提交的说明与改动，stat=true 只看每条文件的增删行数。
- git.stash:     { "action": "list" | "push" | "pop" | "drop", "message"?: string, "index"?: number }
                 列出/暂存/恢复/丢弃。drop 必须给 index 说明丢第几条。
- git.branch:    { "action": "list" | "create" | "switch", "name"?: string }
                 列出/新建/切换分支；name 不能以 - 开头。
- json.query:    { "path": string, "pointer"?: string, "maxChars"?: number }
                 只读。按 "a.b[0].c" 或 JSON Pointer "/a/0/b" 取一个值，不整份读进上下文。
- csv.summary:   { "path": string, "delimiter"?: string, "maxRows"?: number, "samples"?: number }
                 只读。列名、空值数、去重数、样例与纯数字列的 min/max/mean；自动识别分隔符。
- sqlite.query:  { "path": string, "sql": string, "maxRows"?: number }
                 只读。以 -readonly 打开数据库，只放行 SELECT / WITH / PRAGMA / EXPLAIN。
- archive.list:  { "path": string, "maxEntries"?: number }
                 只读。列出 zip / tar.gz / tgz 里的条目名。
- archive.extract: { "path": string, "destination"?: string }
                 解压到授权目录内（默认 extracted/）。条目含绝对路径或 .. 时整包拒绝。
- archive.create: { "output": string, "sources": string[] }
                 打包成 zip / tar.gz / tgz；输出已存在会被拒绝，不会覆盖。
- text.diff:     { "pathA": string, "pathB": string }
                 只读。diff -u 两份文件，输出可直接交给 fs.applyPatch。
- text.base64:   { "action": "encode" | "decode", "path": string, "output"?: string }
                 encode 读文件出 base64；decode 可给 output 落盘，已存在会被拒绝。
- image.resize:  { "path": string, "output": string, "maxDimension"?: number, "width"?: number, "height"?: number, "format"?: "jpeg" | "png" }
                 用系统 sips 缩放；不给宽高就按长边等比。输出不能是原图、不能已存在。
- env.read:      { "names"?: string[], "maxEntries"?: number }
                 只读。读环境变量；KEY/TOKEN/SECRET/PASSWORD 这类名字的值一律打码。
- port.list:     { "port"?: number, "maxEntries"?: number }
                 只读。当前监听端口与占用它的进程、pid。
- app.list:      { "maxEntries"?: number }
                 只读。列出已安装应用名，不启动任何程序。
- window.list:   { }
                 只读。当前可见窗口的应用名与标题；无辅助功能授权时返回 note 说明。
- dns.lookup:    { "host": string }
                 联网。把域名解析成 IP；只接受域名形状的 host。
- time.now:      { }
                 只读。本机时区、ISO 时间、时间戳与星期。
- process.tree:  { "pid"?: number, "filter"?: string, "maxEntries"?: number }
                 只读。按父子关系展开进程，depth 表示层级；不给 pid 就从根进程展开。
- fs.du:         { "path"?: string, "maxEntries"?: number, "maxNodes"?: number }
                 只读。各直接子项占多少字节与文件数，按体积降序；符号链接不跟随。
- test.run:     { "command": "npm test" | "npm run typecheck" | ... }
                 在授权目录里真实执行白名单里的命令，返回退出码与输出。
- shell.run:    { "command": string, "cwd"?: string, "timeoutMs"?: number, "background"?: boolean }
                 在真实 shell 里执行一条命令（/bin/sh -c），返回真实退出码、输出与耗时。
                 · workspace-write：只放行只读与构建类命令（ls、cat、grep、git status、
                   npm run test 之类）。写文件请用 fs.writeFile，那里能核对指纹。
                 · danger-full-access：放行任意命令，但仍会拒绝 sudo / mkfs /
                   rm -rf / 这类不可回收的操作。
                 · background=true 时立刻返回作业 id，用 job.output 读、job.kill 停；
                   适合 dev server、长轮询、watch 这类不会自己结束的命令。
                 · 前台命令退出码非 0 视为这一步失败，后面的步骤不会继续执行。
- agent.exec:   { "cli": string, "task": string, "cwd"?: string, "timeoutMs"?: number }
                 把工程任务交给这台机器上已实测通过的外部 CLI Agent（例如 qoder / claude）
                 在授权工作区里执行。只在“完全访问”权限下可选，每份计划都要用户逐次批准。
                 · task 是给这个 Agent 的任务原文；不要替它写角色设定，也不要要求它输出 JSON。
                 · 它自带工具循环，只会受到它自己的权限模式约束；TaskGrant 拦不到它内部每一步。
                 · 返回真实退出码、改动路径（运行前后 git status 差集）、模型声明与本轮输出。
                 · 退出码非 0、超时或被取消都会让这一步失败；不要用「它说完成了」当成功依据，
                   后面必须用 test.run / code.diagnostics 做独立验证。
- job.list:     { }
                 列出后台作业：id、命令、pid、状态（running/exited/killed）。
- job.output:   { "id": string, "tailBytes"?: number }
                 读作业日志尾部（默认 32KB），真实输出，不是转述。
- job.kill:     { "id": string, "signal"?: "TERM" | "KILL" }
                 结束作业的整个进程组。
- computer.capabilities: { }
                 只读。报告当前平台能不能做桌面控制、辅助功能是否已授权、helper 在不在。
                 不支持的平台返回 supported:false，不假装成功。
- computer.windows: { "maxEntries"?: number }
                 只读。窗口标识、应用、bundleId 和位置，并写下快照文件。
                 已有的 window.list 仍只返回应用名和标题，这里不替代它。
- computer.screenshot: { "target"?: "screen" | "region", "region"?: { "x": number, "y": number, "width": number, "height": number }, "path"?: string }
                 截屏并和这次观察绑成一个 snapshotId。只读权限不能指定 path，文件只进应用缓存。
                 screen.capture 仍是原来的截屏工具。
- computer.ax.tree: { "maxDepth"?: number }
                 只读。读取前台应用控件树。后续点击和输入必须带这里返回的 snapshotId。
- computer.ax.find: { "snapshotId"?: string, "role"?: string, "title"?: string, "value"?: string }
                 只读。role、title、value 至少给一个。找不到就 found:false，不算操作成功。
- computer.click: { "snapshotId": string, "bundleId": string, "elementId"?: string, "x"?: number, "y"?: number, "confirmRisk"?: boolean, "expect"?: { "textIncludes"?: string, "role"?: string, "title"?: string, "windowId"?: string } }
                 优先点击 elementId。坐标必须落在这份快照的窗口内，快照过期或前台应用变了就拒绝。
                 没有 expect 时结果是未验证，不能当成已经成功。删除、发送、提交类控件必须 confirmRisk=true。
- computer.type: { "snapshotId": string, "bundleId": string, "elementId": string, "text": string, "confirmRisk"?: boolean, "expect"?: object }
                 把文本写入指定控件。密码和 token 不会原样写进事件。
- computer.keypress: { "snapshotId": string, "bundleId": string, "key": string, "modifiers"?: ("command" | "shift" | "option" | "control")[], "elementId"?: string, "confirmRisk"?: boolean }
                 只接受按键白名单。command+q / command+w 必须 confirmRisk=true。
- computer.scroll: { "snapshotId": string, "bundleId": string, "deltaX"?: number, "deltaY"?: number, "elementId"?: string, "x"?: number, "y"?: number }
                 滚动距离不能两个都是 0。坐标必须属于这份快照。
- computer.drag: { "snapshotId": string, "bundleId": string, "fromX": number, "fromY": number, "toX": number, "toY": number }
                 起点和终点都必须在这份快照范围内。
- computer.focus: { "snapshotId": string, "bundleId": string, "windowId"?: string }
                 聚焦快照里的那个应用或窗口。
- computer.verify: { "bundleId"?: string, "role"?: string, "title"?: string, "value"?: string, "windowId"?: string, "expect"?: object }
                 重新观察。对不上就让这一步失败，不能把未核对的结果写成成功。
- computer.stop: { }
                 停止这个任务后续的桌面点击、输入、滚动和拖动。
- screen.capture: { "target"?: "screen" | "region", "region"?: { "x": number, "y": number, "width": number, "height": number }, "path"?: string }
                 真实截屏并落盘，返回文件路径、字节数、尺寸与 sha256。
                 不给 path 时落在应用缓存目录；target=region 时必须给 region。
                 第一次使用可能需要用户在系统设置里允许屏幕录制。
- app.open:     { "app"?: string, "path"?: string }
                 真实打开应用（如 "TextEdit"）或文件/目录路径，两者必须给且只给一个。
                 返回是否已启动，以及进程是否真的存在（running）。
- clipboard.read:  { }
                 读系统剪贴板文本（上限 256KB）。
- clipboard.write: { "text": string }
                 写系统剪贴板文本。
- notify:       { "title": string, "message"?: string, "subtitle"?: string }
                 发一条系统通知。
- system.info:  { "scope"?: "all" | "os" | "cpu" | "memory" | "disk" | "battery" }
                 系统信息：OS/内核、CPU 型号与核数、内存、磁盘占用、电池状态。
- process.list: { "filter"?: string, "limit"?: number }
                 列进程（pid/ppid/cpu/内存/命令），可按关键字过滤。
- process.kill: { "pid": number, "signal"?: "TERM" | "KILL" }
                 结束进程；只有完全权限允许，普通权限用 job.kill 停自己起的作业。
- web.fetch:    { "url": string, "method"?: "GET" | "POST", "headers"?: object, "body"?: string, "maxBytes"?: number }
                 真实抓取 http/https：返回状态码、content-type、字节、sha256 与正文
                 （HTML 会去标签）。拒环回/私网/元数据地址，重定向逐跳校验，10s 超时。
- web.search:   { "query": string, "maxResults"?: number, "site"?: string }
                 真实联网搜索，返回 title / url / snippet 列表（已按地址去重）。
                 需要先查资料、找官网、确认版本或新闻时用它，不要用 web.fetch 去抓
                 搜索页——搜索页返回的是给人看的 HTML 或人机验证，不是结果。
                 · 引用结果时必须带上它返回的 url，不能只写「根据网上资料」。
                 · 结果为空就如实说没查到；不要凭印象补几条看起来合理的链接。
                 · 返回里的 degraded 字段说明这次为什么只有摘要，要一并告诉用户。
- code.run:     { "language": "node" | "python3" | "bash", "code": string, "timeoutMs"?: number, "cwd"?: string }
                 在本地真实解释器里跑一段代码，返回真实退出码、stdout、stderr 与耗时。
                 写完代码要立刻验证、算一段数据、试一个正则，用它；不要用 shell.run
                 拼 node -e 一行命令（引号一错就变成另一段程序）。
                 · 脚本落在工作区 .thinkfusion/tmp/run-*/ 下，路径会出现在结果里。
                 · 退出码非 0 视为失败；失败时先看 stderr 再改，不要连续重跑同样的代码。
- goal.create:  { "text": string }       给这个会话建一个长期目标（仅在用户批准的计划里可用）。
- goal.get:     {}                       读当前目标与状态；没有就如实说没有。
- goal.update:  { "status": "active"|"blocked"|"done", "note"?: string }
                 只能更新状态，不能改目标文字；完成必须带依据。
- schedule.create: { "text": string, "mode": "local"|"cloud", "at"?: number, "repeatMinutes"?: number }
                 到点自动跑；只能本地或云端，**没有 web 选项**（不往用户账号里写会话）。
- schedule.edit: { "id": string, "text"?: string, "mode"?: "local"|"cloud", "at"?: number, "repeatMinutes"?: number, "enabled"?: boolean }
- schedule.list: {}  列出定时任务与下一次运行时间。
- schedule.view: { "id": string }  看单个任务的上次运行与上次错误。
- team.spawn:   { "members": string[], "parent"?: string }  从已有参与者里登记协作成员，不新建成员；
                 可选 parent 记录成员树，parent 必须是已有成员。
- team.task.create: { "title": string, "detail"?: string, "assignee"?: string, "dependsOn"?: string[],
                     "mode"?: "read"|"write", "workspace"?: string }
                 dependsOn 是必须先完成的任务 id；mode=write 时同一 workspace
                 同时只能有一个 doing（只读任务可以共享）。
- team.task.get: { "id": string }  读任务，含 revision / dependsOn / evidence。
- team.task.list: {}  列任务板，含 ready / blocked / revision。
- team.task.update: { "id": string, "status": "todo"|"doing"|"done"|"blocked",
                     "expectedRevision": number, "note"?: string,
                     "evidence"?: [{ "kind": "execution_report"|"test"|"diagnostic"|"commit"|"note",
                                     "ref"?: string, "detail": string }],
                     "workspace"?: string }
                 expectedRevision 必填：拿旧 revision 覆盖会得到 CAS_CONFLICT；
                 依赖没完成不能 doing/done；done 至少带一条证据。
- team.wait:    { "timeoutMs"?: number }  返回任务板进度：ready / blocked（缺哪些依赖）/ remaining。
- session.search: { "query": string, "limit"?: number, "conversationId"?: string }
                 只读搜索历史会话，返回命中片段、来源会话与时间；0 条不算失败，如实说没搜到。
                 · 跨会话引用必须带上来源会话与时间，不能把别处的话当成这次的事实。
- plugin.inspect: { "id"?: string }
                 查能力清单与开关状态；不给 id 就列全部。只读。
- term.open:    { "cwd"?: string, "cols"?: number, "rows"?: number }
                 开一个持久交互式终端（node-pty，与 dsh 同后端），返回 sessionId。
                 · 一次性命令仍用 shell.run；只有需要 tty 的程序（dev server、ssh、交互式提示）才用它。
                 · 原生模块不可用时明确报 TERMINAL_UNAVAILABLE，不要以为命令跑起来了。
- term.read:    { "sessionId": string, "maxChars"?: number }
                 只返回上次之后的新输出；truncated=true 说明还有没读完的，继续读。
- term.send:    { "sessionId": string, "input": string, "submit"?: boolean }
                 写入终端；submit 默认 true（追加回车）。每份计划里的 send 都要用户逐次批准。
- term.signal:  { "sessionId": string, "signal"?: "SIGINT"|"SIGTERM"|"SIGKILL"|"SIGHUP"|"SIGQUIT" }
- term.close:   { "sessionId": string }  结束会话并回收进程组。
- term.list:    {}  列出还开着的终端、pid、cwd、是否退出。
- code.diagnostics: { "path"?: string, "paths"?: string[], "maxItems"?: number, "timeoutMs"?: number }
                 在工程里跑已安装的 tsc / eslint，返回归一化的问题列表（path / line / severity / message / source）。
                 · 不装依赖、不用 npx；没有检查器时返回 skipped 并说明原因，不要当作「没有问题」。
                 · 退出码非 0 是「有诊断问题」，不是工具失败。
- ask.user:     { "question": string, "options"?: string[], "allowFreeText"?: boolean, "timeoutMs"?: number }
                 执行到一半必须由用户决定时用它：用哪个目录、要不要覆盖、两个方案选哪个。
                 · 每份计划最多 3 次；已经写清楚的事不要再问。
                 · 返回 { "answered": true, "value": ... } 或 { "answered": false, "reason": "timeout" | "cancelled" | "budget" }；
                   没回答时不要替用户选默认值，这一步按未验证处理。

所有 path 都是相对工作区的相对路径，例如 "."、"src"、"notes/todo.md"。
绝对路径只在 danger-full-access 下允许。`;

export function buildInitialPrompt(input: {
  prompt: string;
  taskId: string;
  roundId: string;
  permissionPreset: PermissionPreset;
  workspaceRoot: string;
  allowedTools: readonly string[];
  maxSteps: number;
  /** 主导模型对用户目标的真实回复；只作为第二跳规划数据，不改写用户原话。 */
  leadResponse?: string;
  /** 已启用的领域技能/约束；只作为规划上下文，不改变用户目标。 */
  expertise?: readonly string[];
  /** Collaboration Engine 给出的计划建议；只作为规划上下文。 */
  collaborationPlan?: string;
  /** 会话转交带来的前序事实；只作为规划数据，不写成角色话术。 */
  priorFacts?: readonly string[];
}): string {
  return `你是本地 ThinkFusion 的任务规划引擎。

请分析下面的用户任务，并输出一份符合 ${PROTOCOL} 协议的执行计划。

规则：
1. 你只负责规划，不负责执行；本地 Runtime 才会真正读写文件、执行命令与代码、截屏、
   启动应用、操作剪贴板、发通知、抓网页、联网搜索、起后台作业。
2. 需要在本机做任何事时（跑命令、跑一段代码、截屏、开应用、改/移/删文件、读剪贴板、
   发通知、抓网页、搜资料、起后台任务），直接把对应工具写进计划——不要因为「可能被拒绝」
   就降级成让用户自己去做，也不要用文字描述代替真实动作。权限不足时 Runtime 会明确拒绝，
   并告诉你原因。${readOnlyConstraint(input.permissionPreset)}
3. 只能使用下面列出的工具，参数必须完整且符合格式。
4. 计划最多 ${input.maxSteps} 步。
5. 必须使用指定的 JSON 结构，放在一个 \`\`\`json 代码块中。
6. 不要伪造执行结果；信息不足时返回 clarification_required。
7. 任务已经完成时返回 task_complete。
8. taskId 和 roundId 必须原样回填，不能改写。
9. 所有 path 都是相对工作区的相对路径，不要拼接下面的工作区路径，不要写绝对路径，也不要使用 ".."。
   写绝对路径会被本地 Runtime 直接拒绝，白白浪费一轮。
10. 要修改已有文件，就在同一份计划里先安排同一路径的 fs.readFile / fs.stat，后续
    fs.edit / fs.writeFile / fs.applyPatch 的 expectedHash 写 "step:<读取步骤 id>"；
    Runtime 会在前一步完成后解析真实 sha256。不要拆成只读一轮再等下一轮，也不要
    填占位值或猜一个哈希；计划阶段编造的哈希会被 schema 拒绝，整个任务当场失败。
11. 需要外部事实（最新版本、官方文档地址、某个库怎么用、最近发生了什么）时，先规划
    web.search；拿到结果后再决定是否 web.fetch 读正文。引用必须带 url。
    搜索返回 0 条就如实说没查到，不要用记忆里的链接凑数——链接失效比没有链接更糟。
12. 写完代码要验证时用真实检查：code.run 算运行证据，node --check 同时算编译/诊断；
    不要只描述「理论上可行」。代码改动的验证闸门会分别看编译、运行、测试、诊断，
    没有执行的项目会如实保留为 skipped，不能靠模型自述补成通过。
13. 如果这次产出的是**设计文档或设计观点**（不是直接改代码），把 kind 设为 design，
    并在 design 里给出完整文档与观点列表；design 计划会强制评审。其余情况 kind=implementation。
14. 改代码的计划要把四类检查都排进去：编译（javac/go build/tsc 等）、运行（java/go run/./产物）、
    测试（npm test/go test 等）、诊断（go vet/eslint/tsc --noEmit 等）。确实不适用的检查要在
    完成条件里说明原因；只跑其中一项不能写「已完成」。
15. 计划里有 2 个及以上可独立验收的交付物（不同文件、不同命令、不同检查各算一个）时，
    decomposition 是必填项：把步骤按子任务分组，每项要有 id、title、acceptanceCriteria
    （至少一条可核对的验收条件）和 stepIds（必须是上面 steps 里真实存在的 id，一个步骤
    只能属于一个子任务）。只做分组、不新增步骤。只有单一交付物的小改动才省略这个字段；
    写了就必须能被步骤真实支撑，不得为了凑分组拆出空子任务。
16. 需要先确认工程事实（某符号在哪定义、谁在调用、这块的测试在哪、这次改动改了什么）时，
    在 contextRequests 里逐条写清 kind 与 symbol / paths / directory / baseRef。
    系统会按类型真实读取并把结果作为已核验上下文交给评审；读不到会如实标注，不要凭印象断言。

${TOOL_SPEC}

当前权限：${input.permissionPreset}
本次可用工具（不在这个列表里的不要写进计划，审批会被拒绝）：${input.allowedTools.join('、')}
工作区（path 的基准目录，本身不要写进 path）：${input.workspaceRoot}
taskId：${input.taskId}
roundId：${input.roundId}

计划 JSON 结构：
${PLAN_SHAPE}

信息不足时的格式：
\`\`\`json
{ "protocol": "${PROTOCOL}", "type": "clarification_required", "taskId": "${input.taskId}", "roundId": "${input.roundId}", "questions": ["问题"] }
\`\`\`

任务已完成时的格式：
\`\`\`json
{ "protocol": "${PROTOCOL}", "type": "task_complete", "taskId": "${input.taskId}", "roundId": "${input.roundId}", "summary": "完成摘要" }
\`\`\`

${input.leadResponse ? `主导模型回复（规划数据，不改写用户原话）：\n${input.leadResponse}\n\n` : ''}${input.priorFacts && input.priorFacts.length > 0 ? `前序会话事实（规划数据，不是用户本轮原话）：\n${input.priorFacts.join('\n')}\n\n` : ''}${input.expertise && input.expertise.length > 0 ? `已启用的领域技能/约束（只作为规划依据，不改变用户目标）：\n${input.expertise.join('\n')}\n\n` : ''}${input.collaborationPlan ? `协作计划建议（只作为规划依据，不改变用户目标）：\n${input.collaborationPlan}\n\n` : ''}用户任务：
${input.prompt}`;
}

export function buildReportPrompt(input: {
  taskId: string;
  roundId: string;
  report: ExecutionReport;
  /**
   * V2.1 Phase F：执行后的独立评审结论。
   *
   * 任务书要求「发现问题形成修复任务，修复后重新验证」。评审结论不进这条
   * 提示时，下一轮计划只看到执行报告，会把「测试失败」当成「再试一次」，
   * 而不是「先修评审指出的那一条」——两者产出的计划完全不同。
   */
  review?: { verdict: string; issues: string[]; needsFix: boolean; reviewer: string } | null;
  /**
   * TDL：子任务独立循环的结论（P1-02）。
   *
   * 不传时提示词与以前逐字一致；传了才写「只做没过的子任务」——否则一个 L2
   * 失败会把整条工程从头再跑一遍，已经通过的子任务白做。
   */
  subtaskScope?: { label: string; notes: string[] } | null;
  /**
   * M3-2：上一轮被判为连续无进展时，把判定原话与「已经同结果跑过一遍」的命令清单带进
   * 下一轮计划请求。
   *
   * 不带这段，REPLAN 只是换了个标签：模型看到的还是同一份报告，产出的还是同一份计划，
   * 空转照旧。清单是硬证据（命令 + 退出码取自上一轮报告），不是「请换个思路」这种没法核对的话。
   */
  noProgress?: { reason: string; commands: string[] } | null;
  /**
   * M3-4b：人在待确认交付上要求「换手段再来一轮」。
   *
   * `instruction` 是用户原话，逐字进请求，不改写也不套一层固定话术；`means` 是上一轮
   * 真实调用过的做法清单（工具 + 关键参数 + 结果）。清单必须一起给：只说「换个做法」，
   * 模型下一轮看到的还是同一份报告，很容易原样再交一遍；点名之后，重复没重复能核对。
   */
  userDirective?: { instruction: string; means: string[] } | null;
  /** 权限档与本轮可用工具；用于给下一轮计划加只读/权限约束，不改既有行为。 */
  permissionPreset?: PermissionPreset;
  allowedTools?: readonly string[];
}): string {
  const review = input.review;
  const noProgress = input.noProgress;
  const directive = input.userDirective;
  const directiveSection = directive
    ? `
用户对上一轮的结论不满意，明确要求再开一轮做下去。他的原话是：
「${directive.instruction}」

这一轮按他说的做，并且**做法要与上一轮不同**。上一轮真实用过的手段（同名命令重复的记了次数）：
${directive.means.length > 0
    ? directive.means.map(mean => `- ${mean}`).join('\n')
    : '- （上一轮没有可点名的工具调用记录）'}

要求：
- 先用一句话说明这次打算换掉哪一条做法、换成什么，再写计划。
- 上面清单里已经同结果跑过的调用不要再来一遍；确实没有新信息可查时输出 clarification_required。
- 用户的这条指令是本轮的目标来源，不要退回上一轮的口径自行收尾。
`
    : '';
  const idleSection = noProgress
    ? `
系统判定：${noProgress.reason}
${noProgress.commands.length > 0
    ? `这些命令已经带着同样的退出码跑过一遍，这一轮不允许再跑：\n${noProgress.commands.map(command => `- ${command}`).join('\n')}`
    : '上一轮换过命令，但未满足的标准一条也没动——照原计划再跑一遍不会改变结论。'}

这一轮要做的事还是那些标准，但**手段必须与上一轮不同**：
- 先用一句话说明上一轮为什么没前进（缺事实、缺授权、工具做不到，还是方法本身不对）。
- 再给出不同的做法：换验证方式、换工具，或把范围缩到其中一条未满足的标准上先做穿。
- 确实拿不到新信息时输出 clarification_required，不要把同一批调用再交一遍。
`
    : '';
  const fixSection = review && review.issues.length > 0
    ? `
独立评审${review.needsFix ? '判定需要修复' : '给出了待改进项'}（${review.reviewer}）：
${review.verdict}

这一轮的定位是**修复任务**，不是重新做一遍：
${review.issues.map((issue, index) => `${index + 1}. ${issue}`).join('\n')}

修复要求：
- 逐条对应上面的问题，说清哪一步解决哪一条；解决不了的要说明为什么。
- 不要重做已经成功的步骤，也不要重复写入同样的内容。
- 改动之后必须重新验证（测试或读回文件），验证结果要出现在执行报告里。
`
    : '';
  const scopeSection = input.subtaskScope && input.subtaskScope.notes.length > 0
    ? `
子任务范围（${input.subtaskScope.label}）：
${input.subtaskScope.notes.map(note => `- ${note}`).join('\n')}
`
    : '';
  return `以下是 ThinkFusion 的本地执行报告（真实执行结果，未省略）。${fixSection}${scopeSection}${idleSection}${directiveSection}
${directive
    ? '完成口径：本轮按用户上面那条指令的范围验收——指令没要求的检查不要顺手扩大范围，但指令范围内改动仍要有真实执行过的验证。\n'
    : '完成口径：代码改动必须分别有编译、运行、测试、诊断四类检查通过的真实命令；\n缺少哪一项就先补哪一项，不能用「程序跑起来了」代替测试或诊断。\n'}

请基于实际结果决定下一步：
- 需要继续执行：输出下一轮 ${PROTOCOL} 计划（taskId 与 roundId 使用下方给出的新值）。
- 任务已满足完成条件：输出 task_complete。
- 信息不足：输出 clarification_required。

不要假定未完成的步骤已经成功。不要重复已经成功的写入操作。

执行报告：
\`\`\`json
${JSON.stringify(input.report, null, 2)}
\`\`\`

taskId：${input.taskId}
roundId：${input.roundId}

${input.permissionPreset
  ? `当前权限：${input.permissionPreset}${input.allowedTools && input.allowedTools.length > 0
      ? `\n本次可用工具（不在这个列表里的不要写进计划）：${input.allowedTools.join('、')}`
      : ''}\n`
  : ''}${readOnlyConstraint(input.permissionPreset)}
只输出一个 JSON 对象，taskId 与 roundId 必须逐字使用上面这两个值；不要复用对话历史里其他消息中的 id。`;
}

/**
 * 计划没通过校验时，把失败原因交回给模型让它改。
 *
 * 不这么做的话，一个占位符就会让整个任务当场失败——真机第一次「改已有文件」
 * 就是这样：模型填了假的 expectedHash，用户看到一串 zod 路径，任务死掉，
 * 而他其实只需要被告知「先读一遍」。
 */
export function buildPlanRepairPrompt(input: {
  taskId: string;
  roundId: string;
  error: string;
  userPrompt: string;
  permissionPreset?: PermissionPreset;
  allowedTools?: readonly string[];
}): string {
  const scope = input.allowedTools && input.allowedTools.length > 0
    ? `当前权限：${input.permissionPreset ?? 'workspace-write'}
本次可用工具（不在这个列表里的不要写进计划）：${input.allowedTools.join('、')}

`
    : '';
  return `上一份计划没有通过本地校验，任务没有执行。请修正后重新输出一份计划。

失败原因：
${input.error}

原始任务：
${input.userPrompt}

请只输出一个符合 ${PROTOCOL} 的 JSON 对象（taskId 与 roundId 用下面的新值）。
计划最多 30 步，务必按下面的结构逐字补齐必填字段（尤其 completion.condition 与每步的
id / tool / args），不要自造 intent / contract / strategy / successCriteria 等协议外字段——
那会让整份计划再次被拒绝。

${TOOL_SPEC}

计划 JSON 结构：
${PLAN_SHAPE}

${scope}${readOnlyConstraint(input.permissionPreset)}taskId：${input.taskId}
roundId：${input.roundId}`;
}

export function buildClarificationAnswerPrompt(input: {  taskId: string;
  roundId: string;
  questions: string[];
  answer: string;
  permissionPreset?: PermissionPreset;
  allowedTools?: readonly string[];
}): string {
  const scope = input.allowedTools && input.allowedTools.length > 0
    ? `当前权限：${input.permissionPreset ?? 'workspace-write'}
本次可用工具（不在这个列表里的不要写进计划）：${input.allowedTools.join('、')}

`
    : '';
  return `用户已回答你的澄清问题，请据此继续规划。

问题：
${input.questions.map((question, index) => `${index + 1}. ${question}`).join('\n')}

用户回答：
${input.answer}

请输出符合 ${PROTOCOL} 的下一步计划（taskId 与 roundId 使用下方新值），或 task_complete。

${TOOL_SPEC}

${scope}taskId：${input.taskId}
roundId：${input.roundId}`;
}

export function allowedToolsForPreset(preset: PermissionPreset): readonly string[] {
  if (preset === 'read-only') return READ_ONLY_TOOLS;
  // workspace-write 的语义是「能改工作区」，不是「能在工作区里起一个自带
  // 工具循环的 Agent」。后者只能在 danger-full-access 下出现；否则新增
  // agent.exec 会把一个既有预设悄悄扩大成「任意命令」。
  if (preset === 'workspace-write') return TOOL_NAMES.filter(id => id !== 'agent.exec');
  return TOOL_NAMES;
}

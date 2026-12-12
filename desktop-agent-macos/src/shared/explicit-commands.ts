/**
 * 目标标准里明确点名的命令。
 *
 * 「计划已完成」只能证明执行器认为这一轮做完了，不能证明标准点名的某个命令
 * 真的跑过。这里只做纯文本解析与命令归一，不判断证据类型；调用方据此要求
 * 对应命令的真实执行记录和退出码。
 */

export interface ExplicitCommandRequirement {
  id: string;
  label: string;
  /** 归一后的完整命令必须匹配它；带捕获组时表示参数身份。 */
  pattern: RegExp;
  /** 命令后面接了 `; echo` 等合法检查尾巴时，至少要从开头认出这条命令。 */
  prefix: RegExp;
  /** 只要能看出命令被提到即可；用于识别管道/串联导致退出码不可信的尝试。 */
  mention: RegExp;
  minRuns: number;
  /** 重复命令是否要求参数各不相同（例如 checkpoint 01..80）。 */
  distinctGroup: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function negatedBefore(text: string, index: number): boolean {
  const prefix = text.slice(Math.max(0, index - 24), index);
  const hit = /(?:不要|不用|无需|不需要|禁止|不得|别|勿|without|do\s+not|don't)\s*([^，。；\n]{0,24})$/i
    .exec(prefix);
  if (!hit) return false;
  const gap = hit[1].trim();
  // 「不要忘记运行」「不得跳过执行」仍然是正向要求；只有真正表达禁止的
  // 动词才取消这条显式命令。
  if (/(?:忘记|忘了|遗漏|漏掉|跳过|forget|skip)/i.test(gap)) return false;
  return gap === ''
    || /^(?:再\s*)?(?:运行|执行|跑|调用|使用|用|修改|编辑|删除|删掉|改动|替换|覆盖|重命名|run|execute|invoke|use|edit|delete|modify|change|rename|overwrite)/i
      .test(gap);
}

function inferredRuns(text: string): number {
  const values = [
    ...text.matchAll(/(\d{1,4})\s*组/g),
    ...text.matchAll(/(\d{1,4})\s*个?\s*检查点/g)
  ]
    .map(match => Number(match[1]))
    .filter(value => Number.isInteger(value) && value > 0 && value <= 1000);
  return values.length > 0 ? Math.max(...values) : 1;
}

/**
 * 去掉不影响退出码的外壳，只保留能直接对应标准的一条命令。
 *
 * 管道、分号、`||`、命令替换和后台符都可能让外壳退出码不再属于标准点名的
 * 命令；这类尝试会被归一成 null，调用方只能记为「无法确认」，不能算通过。
 */
export function normalizeExplicitCommand(command: string): string | null {
  let value = command.trim().replace(/^\$\s*/, '');
  if (!value) return null;
  // `cd workspace && npm test` 的后半段决定外壳退出码，可以安全保留。
  for (let index = 0; index < 4; index += 1) {
    const prefix = /^cd\s+(?:"[^"]*"|'[^']*'|[^;&|]+)\s*&&\s*/i.exec(value);
    if (!prefix) break;
    value = value.slice(prefix[0].length).trim();
  }
  // 只去掉命令自身的重定向；`2>&1 | tee` 仍有管道，下面会被拒绝。
  for (let index = 0; index < 4; index += 1) {
    const suffix = /(?:\s+\d?>>?\s*(?:"[^"]*"|'[^']*'|\S+)|\s+\d?>&\d+|\s+&>\s*\S+)\s*$/;
    if (!suffix.test(value)) break;
    value = value.replace(suffix, '').trim();
  }
  if (/[;|`\n]|\$\(|&&|\|\|/.test(value)) return null;
  if (/[<>]/.test(value.replace(/"[^"]*"|'[^']*'/g, ''))) return null;
  return value.replace(/\s+/g, ' ').trim() || null;
}

/** 从标准文本提取需要真实执行并成功的显式命令。 */
export function explicitCommandRequirements(text: string): ExplicitCommandRequirement[] {
  const requirements: ExplicitCommandRequirement[] = [];
  const seen = new Set<string>();
  const add = (
    index: number,
    id: string,
    label: string,
    pattern: RegExp,
    prefix: RegExp,
    mention: RegExp,
    distinctGroup = false
  ): void => {
    if (seen.has(id) || negatedBefore(text, index)) return;
    seen.add(id);
    requirements.push({
      id,
      label,
      pattern,
      prefix,
      mention,
      minRuns: distinctGroup ? inferredRuns(text) : 1,
      distinctGroup
    });
  };

  for (const match of text.matchAll(/\bnpm\s+run\s+([A-Za-z0-9][\w:.-]*)/gi)) {
    const script = match[1];
    add(
      match.index ?? 0,
      `npm-run:${script.toLowerCase()}`,
      `npm run ${script}`,
      new RegExp(`^npm\\s+run\\s+${escapeRegExp(script)}$`, 'i'),
      new RegExp(`^npm\\s+run\\s+${escapeRegExp(script)}(?=\\s*(?:;|&&|\\||>|$))`, 'i'),
      new RegExp(`\\bnpm\\s+run\\s+${escapeRegExp(script)}\\b`, 'i')
    );
  }
  for (const match of text.matchAll(/\bnpm\s+(test|start)\b/gi)) {
    const script = match[1].toLowerCase();
    add(
      match.index ?? 0,
      `npm-${script}`,
      `npm ${script}`,
      new RegExp(`^npm\\s+(?:run\\s+)?${escapeRegExp(script)}$`, 'i'),
      new RegExp(`^npm\\s+(?:run\\s+)?${escapeRegExp(script)}(?=\\s*(?:;|&&|\\||>|$))`, 'i'),
      new RegExp(`\\bnpm\\s+(?:run\\s+)?${escapeRegExp(script)}\\b`, 'i')
    );
  }
  for (const match of text.matchAll(/\bnode\s+(?:\.\/)?scripts\/record-checkpoint\.mjs(?:\s+(?:NN|\d{1,3}))?/gi)) {
    add(
      match.index ?? 0,
      'record-checkpoint',
      'node scripts/record-checkpoint.mjs NN',
      /^node\s+(?:\.\/)?scripts\/record-checkpoint\.mjs\s+(\d{1,3})$/i,
      /^node\s+(?:\.\/)?scripts\/record-checkpoint\.mjs\s+(\d{1,3})(?=\s*(?:;|&&|\||$))/i,
      /\bnode\s+(?:\.\/)?scripts\/record-checkpoint\.mjs\b/i,
      true
    );
  }
  for (const match of text.matchAll(/\bnode\s+--test\b/gi)) {
    add(
      match.index ?? 0,
      'node-test',
      'node --test',
      /^node\s+--test\b/i,
      /^node\s+--test\b/i,
      /\bnode\s+--test\b/i
    );
  }
  const simple: Array<[RegExp, string, RegExp]> = [
    [/\bpytest(?=\s|$)/gi, 'pytest', /^pytest\b/i],
    [/\bgo\s+test\b/gi, 'go test', /^go\s+test\b/i],
    [/\bcargo\s+(?:test|build|check)\b/gi, 'cargo test/build', /^cargo\s+(?:test|build|check)\b/i],
    [/\btsc(?:\s+--noEmit)?\b/gi, 'tsc', /^tsc\b/i],
    [/\bmvn\s+(?:test|verify|package|install)\b/gi, 'mvn', /^mvn\s+(?:test|verify|package|install)\b/i],
    [/\bgradlew?\s+\w+/gi, 'gradle', /^gradlew?\s+\w+/i],
    [/\b(?:yarn|pnpm)\s+test\b/gi, 'package-manager test', /^(?:yarn|pnpm)\s+test\b/i],
    [/\bmake\s+test\b/gi, 'make test', /^make\s+test\b/i],
    [/\bdotnet\s+test\b/gi, 'dotnet test', /^dotnet\s+test\b/i],
    [/\b(?:vitest|rspec|phpunit|ctest)\b/gi, 'test command', /^(?:vitest|rspec|phpunit|ctest)\b/i]
  ];
  for (const [scan, label, pattern] of simple) {
    for (const match of text.matchAll(scan)) {
      add(match.index ?? 0, `command:${label}`, label, pattern, pattern, pattern);
    }
  }
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const command = match[1].trim();
    if (!/^(?:npm|pnpm|yarn|node|npx|python3?|pytest|go|cargo|tsc|mvn|gradlew?|bash|sh)\b/i.test(command)) {
      continue;
    }
    add(
      match.index ?? 0,
      `exact:${command.toLowerCase()}`,
      command,
      new RegExp(`^${escapeRegExp(command)}$`, 'i'),
      new RegExp(`^${escapeRegExp(command)}(?=\\s*(?:;|&&|\\||>|$))`, 'i'),
      new RegExp(escapeRegExp(command), 'i')
    );
  }
  return requirements;
}

export interface ExplicitCommandMatch {
  group?: string;
  mode: 'exact' | 'prefix';
  /** 原命令中这条命令结束的位置，供调用方判断尾巴是否可信。 */
  end: number;
}

/** 归一后的命令是否满足某条标准命名；重复命令同时返回参数身份。 */
export function matchExplicitCommand(
  command: string,
  requirement: ExplicitCommandRequirement
): ExplicitCommandMatch | null {
  const normalized = normalizeExplicitCommand(command);
  if (normalized) {
    const exact = requirement.pattern.exec(normalized);
    if (exact) {
      return {
        ...(requirement.distinctGroup ? { group: exact[1] ?? normalized } : {}),
        mode: 'exact',
        end: command.length
      };
    }
  }
  let leading = command.trim().replace(/^\$\s*/, '');
  for (let index = 0; index < 4; index += 1) {
    const prefix = /^cd\s+(?:"[^"]*"|'[^']*'|[^;&|]+)\s*&&\s*/i.exec(leading);
    if (!prefix) break;
    leading = leading.slice(prefix[0].length).trim();
  }
  const prefixed = requirement.prefix.exec(leading);
  if (!prefixed) return null;
  return {
    ...(requirement.distinctGroup ? { group: prefixed[1] } : {}),
    mode: 'prefix',
    end: command.length - leading.length + prefixed[0].length
  };
}

/** 原始命令里是否提到了这条标准命令（即使退出码被管道遮蔽）。 */
export function mentionsExplicitCommand(
  command: string,
  requirement: ExplicitCommandRequirement
): boolean {
  const withoutQuoted = command
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  if (!requirement.mention.test(withoutQuoted)) return false;
  const segments = withoutQuoted.split(/[;\n]|&&|\|\||\|/).map(item => item.trim()).filter(Boolean);
  return segments.some(segment =>
    requirement.mention.test(segment)
    && !/^(?:echo|printf|grep|rg|cat|head|tail|sed|awk|logger)\b/i.test(segment)
  );
}

function stripQuotedShellText(command: string): string {
  return command
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

const READ_ONLY_REVIEW_COMMAND =
  /^(?:echo|printf|grep|rg|cat|head|tail|ls|wc|file|stat|pwd|true|:)\b|^rtk\s+(?:ls|cat|grep|rg|head|tail|wc|stat|file)\b/i;

/**
 * 原有命令的退出码只有在紧邻的 `echo $?` / `printf` 中才可信。
 *
 * `npm test; true; echo "$?"` 回显的是 `true` 的 0，不是 npm test 的结果；
 * 中间任何别的命令都会让这段尾巴不可信。
 */
export function immediateExitEchoTail(command: string, commandEnd: number): boolean {
  let tail = command.slice(commandEnd);
  const redirect = /^\s*(?:\d?>>?(?!&)\s*(?:"[^"]*"|'[^']*'|\S+)|\d?>&\d+|&>\s*\S+)/;
  for (let index = 0; index < 4; index += 1) {
    const hit = redirect.exec(tail);
    if (!hit) break;
    tail = tail.slice(hit[0].length);
  }
  if (/`|\$\(/.test(tail)) return false;
  const segments = tail
    .split(/(?:;|\n|&&|\|\|)/)
    .map(segment => segment.trim())
    .filter(Boolean);
  const assigned = new Set<string>();
  let assignmentCount = 0;
  let index = 0;
  for (; index < segments.length; index += 1) {
    const assignment = /^([A-Za-z_]\w*)=\$\?$/.exec(segments[index]);
    if (!assignment) break;
    assigned.add(assignment[1]);
    assignmentCount += 1;
  }
  if (assignmentCount > 1) return false;
  const echo = segments[index];
  if (!echo || !/^(?:echo|printf)\b/i.test(echo)) return false;
  // 退出码回显本身必须留在可见 stdout；把它先重定向进文件、再回显
  // `$?` 只会读到第二段命令的 0。
  if (/[|&<>]/.test(stripQuotedShellText(echo))) return false;
  const directMarker = /\$(?:\?|\{\?\}|\{?PIPESTATUS(?:\[[^\]]+\])?\}?|\{?pipestatus(?:\[[^\]]+\])?\}?)/.test(echo);
  const variableMarker = [...assigned].some(name =>
    new RegExp(`\\$\\{?${escapeRegExp(name)}\\b`).test(echo)
  );
  if (!directMarker && !variableMarker) return false;
  return segments.slice(index + 1).every(segment => {
    const shape = stripQuotedShellText(segment);
    return !/[|&<>`]|\$\(/.test(shape)
      && READ_ONLY_REVIEW_COMMAND.test(shape)
      && !/^(?:echo|printf)\b/i.test(shape);
  });
}

/**
 * checkpoint 后只允许查看结果，不允许再用重定向或第二条写命令覆盖
 * 脚本刚写下的 JSON，再回显一份与其匹配的假字段。
 */
export function checkpointReviewTailIsReadOnly(command: string, commandEnd: number): boolean {
  const tail = command.slice(commandEnd);
  if (!tail.trim()) return true;
  if (/`|\$\(/.test(tail)) return false;
  const shape = stripQuotedShellText(tail);
  if (/[|&<>`]|\$\(/.test(shape)) return false;
  return shape
    .split(/[;\n]/)
    .map(segment => segment.trim())
    .filter(Boolean)
    .every(segment => {
      if (/CHECKPOINT_/i.test(segment) || /[$\\]/.test(segment)) return false;
      if (/^echo\b/i.test(segment)) return true;
      return /^(?:ls|wc|file|stat|pwd|true|:)\b|^rtk\s+ls\b/i.test(segment)
        && !/\$\(|`/.test(segment);
    });
}

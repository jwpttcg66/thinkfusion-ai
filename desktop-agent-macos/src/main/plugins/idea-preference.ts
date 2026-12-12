/**
 * Java 语义分析优先链路。
 *
 * 只决定「Java 语义查询优先用哪套工具」，不放宽任务授权。IDEA 插件启用即生效
 * （2026-12-11 用户要求：插件打开就自动优先，不需要再勾选偏好开关）：
 * - 当前工程看起来是 Java 工程且问题在做符号/定义/引用/调用分析时，在 system
 *   数据里点名已授权的 IDEA MCP 工具；
 * - 用户明确要求其它分析工具（JDT LS、本地搜索等）时，显式指定优先；
 * - IDEA 未配置或连接被停用时，明确写出原因，不让模型假装用了 IDEA。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { AgentTask } from '../../shared/contracts';
import type { McpServerConfig } from '../../shared/mcp';
import type { PluginStore } from './store';

const FEATURE_ID = 'java-semantic-analysis';
const IDEA_SERVER = 'jetbrains';
const SEMANTIC_TOOLS = [
  'search_symbol',
  'analyze_calls',
  'get_symbol_info',
  'get_project_modules',
  'get_file_problems',
  'lint_files',
  'search_text'
];

const javaTaskPattern = /(java|符号|定义|引用|调用链|调用关系|类|方法|模块|接口|实现|工程结构)/i;
const positiveIdeaPattern = /(使用|用|走|通过|调用|优先).{0,12}(idea|intellij|mcp)/gi;
const positiveOtherPattern = /(使用|用|走|通过|调用|优先).{0,12}(jdt|jdtls|lsp|语言服务|本地代码|代码搜索|内置工具)/gi;
const negatedIdeaPattern = /(不要|不用|别|禁止|不使用)\s*(使用|用|走|调用)?\s*(idea|intellij|mcp)/i;
const negatedOtherPattern = /(不要|不用|别|禁止|不使用)\s*(使用|用|走|调用)?\s*(jdt|jdtls|lsp|语言服务|本地代码|代码搜索)/i;

function lastMatchIndex(pattern: RegExp, text: string): number {
  pattern.lastIndex = 0;
  let index = -1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) index = match.index;
  return index;
}

/** 显式工具选择按最后一次正向提及判断；否定句不算「使用」。 */
function explicitToolChoice(prompt: string): { idea: boolean; other: boolean } {
  const ideaAt = negatedIdeaPattern.test(prompt) ? -1 : lastMatchIndex(positiveIdeaPattern, prompt);
  const otherAt = negatedOtherPattern.test(prompt) ? -1 : lastMatchIndex(positiveOtherPattern, prompt);
  return {
    idea: ideaAt >= 0 && ideaAt >= otherAt,
    other: otherAt >= 0 && otherAt > ideaAt
  };
}

const javaCache = new Map<string, { at: number; hasJava: boolean }>();

function hasJavaSources(root: string | undefined): boolean {
  if (!root) return false;
  const real = path.resolve(root);
  const cached = javaCache.get(real);
  if (cached && Date.now() - cached.at < 30_000) return cached.hasJava;
  let found = false;
  const visit = (dir: string, depth: number) => {
    if (found || depth < 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found) return;
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'build' || entry.name === 'target' || entry.name === '.gradle') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs, depth - 1);
      else if (entry.isFile() && entry.name.endsWith('.java')) found = true;
    }
  };
  visit(real, 8);
  javaCache.set(real, { at: Date.now(), hasJava: found });
  return found;
}

export interface IdeaAnalysisHintInput {
  task: Pick<AgentTask, 'taskId' | 'userPrompt' | 'workspaceRoot' | 'selectedSkills'>;
  plugins: PluginStore;
  getServer: (id: string) => McpServerConfig | null;
}

export interface IdeaAnalysisHint {
  /** 真正检测到 Java 语义任务。 */
  detected: boolean;
  /** 本轮是否注入了 IDEA 优先提示。 */
  applied: boolean;
  system: string[];
  /** 没有注入的原因；用于真实事件，不补造。 */
  reason?: string;
  serverId?: string;
  tools: string[];
}

export function buildIdeaAnalysisHint(input: IdeaAnalysisHintInput): IdeaAnalysisHint {
  const prompt = input.task.userPrompt ?? '';
  const detected = javaTaskPattern.test(prompt) && hasJavaSources(input.task.workspaceRoot);
  if (!detected) return { detected: false, applied: false, system: [], tools: [] };

  // 插件启用即优先；偏好开关不再参与判定（插件停用就是不使用）。
  const preferred = input.plugins.list().find(plugin =>
    plugin.enabled &&
    (plugin.current.manifest.features ?? []).some(feature => feature.id === FEATURE_ID)
  );
  const explicit = explicitToolChoice(prompt);
  const explicitIdea = explicit.idea;
  const explicitOther = explicit.other;
  const selectedOtherPlugin = (input.task.selectedSkills ?? []).some(skill =>
    Boolean(skill.pluginId && skill.pluginId !== preferred?.id)
  );

  if (explicitOther && !explicitIdea) {
    return {
      detected: true,
      applied: false,
      system: [],
      reason: '用户显式指定了其它分析工具；本轮不使用 IDEA 优先链路',
      tools: []
    };
  }
  if (!explicitIdea && (!preferred || selectedOtherPlugin)) {
    return {
      detected: true,
      applied: false,
      system: [],
      reason: selectedOtherPlugin
        ? '本轮显式选择了其它插件的技能；按显式选择执行'
        : '没有启用的 IDEA 分析插件（插件停用即不使用 IDEA 优先链路）',
      tools: []
    };
  }

  const plugin = preferred ?? input.plugins.list().find(item =>
    item.current.manifest.features?.some(feature => feature.id === FEATURE_ID)
  );
  const declared = plugin?.current.manifest.permissions.mcpTools ?? [];
  const connection = plugin?.current.manifest.connections?.find(item => item.required && item.id === IDEA_SERVER);
  const server = input.getServer(IDEA_SERVER);
  const tools = SEMANTIC_TOOLS.filter(tool => declared.includes(tool));
  const system: string[] = [];

  if (!server || !server.enabled) {
    system.push(
      `【Java 语义分析优先链路】本轮问题需要 Java 符号/引用/调用分析，但 IDEA MCP（serverId=${IDEA_SERVER}）${
        server ? '已被停用' : '尚未在「MCP 客户端」配置'
      }；本轮不要声称使用 IDEA，改用现有本地工具，并向用户说明原因。`
    );
    return {
      detected: true,
      applied: false,
      system,
      reason: `IDEA MCP 未配置或已停用（serverId=${IDEA_SERVER}）`,
      serverId: IDEA_SERVER,
      tools
    };
  }
  if (!connection && !explicitIdea) {
    return {
      detected: true,
      applied: false,
      system: [],
      reason: '当前 IDEA 分析插件没有声明必需的 jetbrains 连接',
      tools
    };
  }
  if (tools.length === 0) {
    return {
      detected: true,
      applied: false,
      system: [],
      reason: 'IDEA 分析插件没有声明可用的 Java 语义只读工具',
      serverId: IDEA_SERVER,
      tools
    };
  }

  system.push(
    `【Java 语义分析优先链路】本轮是 Java 语义查询，优先使用已授权的 IDEA MCP 工具：` +
      `mcp.read(serverId="${IDEA_SERVER}", tool=…)；可用工具：${tools.join(', ')}。` +
      `用户显式指定的分析工具优先；IDEA 返回失败时如实报告，不伪装成成功。`
  );
  return {
    detected: true,
    applied: true,
    system,
    serverId: IDEA_SERVER,
    tools
  };
}

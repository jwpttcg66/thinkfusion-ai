# 声明式插件安装 / 升级 / 回退真机验收（2026-12-09）

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-declarative-plugin`
- 分支：`task/declarative-plugin`
- 启动：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- IDEA：2026.3，MCP stdio，serverId `jetbrains`
- 插件样本：`idea-java-analysis`（Java 分析技能 + IDEA 连接声明）

## 一、安装

插件 v1.0.0 目录含：

```text
thinkfusion-plugin.json
skills/java-analysis/SKILL.md
```

清单声明：

```json
{
  "id": "idea-java-analysis",
  "version": "1.0.0",
  "compatibility": { "thinkfusion": ">=0.3.0 <0.4.0" },
  "skills": [{ "path": "skills/java-analysis" }],
  "connections": [{ "id": "jetbrains", "name": "IntelliJ IDEA MCP", "required": true }],
  "permissions": {
    "mcpTools": ["search_symbol", "analyze_calls", "get_symbol_info"],
    "filesystem": "read-only"
  }
}
```

安装结果：

```text
id: idea-java-analysis
version: 1.0.0
enabled: true
connection jetbrains: configured=true
missingConnections: []
skill: plugin-java-analysis 1.0.0 enabled
```

截图：`plugin-installed.png`

## 二、安装后真实 Java 分析

外部 MCP 提交任务 `08c2c0a2-9982-4a58-b063-e3f738942f9c`，工作区 LoginCenter，
`read-only`，选用插件技能 `skill-plugin-java-analysis-8a8e30a5`。

任务快照：

```json
{
  "name": "plugin-java-analysis",
  "version": "1.0.0",
  "pluginId": "idea-java-analysis",
  "pluginVersion": "1.0.0",
  "fingerprint": "ba9a99f3a303…"
}
```

执行报告出现 14 次 `mcp.read`，任务 `completed`。事件：

```text
本轮加载技能：plugin-java-analysis v1.0.0（… / directory /
插件 idea-java-analysis@1.0.0 / 指纹 ba9a99f3a303）
```

## 三、升级

使用 `.tar.gz` 升级包升级到 1.1.0：

```text
version: 1.1.0
sourceKind: package
enabled: true
skill id: skill-plugin-java-analysis-8a8e30a5（保持不变）
skill version: 1.1.0
versions: 1.1.0 / 1.0.0
needsPermissionReview: false（权限未增加）
```

同类任务 `5414017e-03df-46cb-a444-fd8446311817` 使用同一 skill id，任务快照为
`pluginVersion 1.1.0`，事件记录
`插件 idea-java-analysis@1.1.0 / 指纹 f12d05a36105`，任务 `completed`。

旧任务 `08c2c0a2-…` 仍显示 `pluginVersion 1.0.0 / 指纹 ba9a99f3a303`。

## 四、回退

回退插件到 1.0.0：

```text
current: 1.0.0
enabled: true
skill version: 1.0.0
versions: 1.1.0 / 1.0.0
```

同类任务 `5f5a5b65-48d0-4d1a-81af-2c1cc6e69d35` 完成，事件记录
`插件 idea-java-analysis@1.0.0 / 指纹 ba9a99f3a303`。

升级后的任务 `5414017e-…` 仍显示 `pluginVersion 1.1.0`；回退没有改写历史任务。

## 五、权限增加复核

安装 1.2.0（新增 `apply_patch` 工具权限）：

```text
version: 1.2.0
enabled: false
needsPermissionReview: true
reviewReason: 升级新增权限：apply_patch；确认后才能启用
skill enabled: false
```

未确认时启用被拒绝：

```text
Error: 升级新增权限：apply_patch；确认后才能启用
```

确认后启用成功，插件技能恢复启用。

停用插件：插件技能立即变为不可选（`listSkills({enabledOnly:true})` 不含该 id）。
卸载插件：活动列表为 0、墓碑列表为 1；旧任务 `08c2c0a2-…` 仍显示
`pluginVersion 1.0.0` 与冻结指纹。

## 六、自动回归

```text
npm run test:extensions-mcp → 13/13
  check-plugin-lifecycle：
  安装/启停、升级保持技能稳定 id、回退、旧任务冻结版本、
  权限新增必须确认、连接缺失可见、兼容范围拒绝、卸载墓碑
npm run typecheck / npm run build → 通过
```

## 未覆盖

- 远程插件源、依赖解析、插件签名未实现。
- 插件连接凭据仍由 MCP 客户端单独管理；插件清单不含凭据。

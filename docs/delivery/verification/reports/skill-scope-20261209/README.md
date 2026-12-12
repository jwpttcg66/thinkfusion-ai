# 外部技能作用域与版本化导入真机验收（2026-12-09）

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-skill-scope`
- 分支：`task/skill-scope`
- 启动：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- 模型：云端单模型 `opencode-go:deepseek-v4.1-flash`

## 一、导入来源

在真实窗口设置页导入四类来源：

| 来源 | 结果 |
| --- | --- |
| `skill-scope-pack.tar.gz` | `packed-review` 3.0.0，用户级，package |
| 本地 git 仓库 `ref=v1` | `repo-java-review` 1.0.0，用户级，repository，记录 ref 与完整 commit |
| 工程 A 目录 | `java-review` 1.0.0，项目级，projectRoot=A |
| 工程 B 目录 | `java-review` 2.0.0，项目级，projectRoot=B |

真实返回：

```text
packed-review 3.0.0 user package
repo-java-review 1.0.0 user repository ref=v1 commit=decd4ca33282
java-review 1.0.0 project /Users/yalla/data/localLab/skill-scope-a
java-review 2.0.0 project /Users/yalla/data/localLab/skill-scope-b
```

设置页截图：`imported-skills-scope.png`

## 二、任务输入框选用技能

工程 A 工作区下，任务输入框技能面板只列：

```text
java-review · v1.0.0（项目）
repo-java-review · v1.0.0（用户）
packed-review · v3.0.0（用户）
```

工程 B 的同名 `java-review v2.0.0` 不出现在 A 的选择器里。截图：
`task-skill-picker-a.png`

真实 UI 提交任务 `87705b16-ca6a-480b-a00b-d3a0505d13e6`，选中
`java-review v1.0.0` 后发送实施请求。任务快照冻结：

```json
{
  "name": "java-review",
  "version": "1.0.0",
  "scope": "project",
  "sourceKind": "directory",
  "sourcePath": "/Users/yalla/data/localLab/skill-scope-a",
  "projectRoot": "/Users/yalla/data/localLab/skill-scope-a",
  "fingerprint": "7d84a61656f8…"
}
```

事件流记录：

```text
本轮加载技能：java-review v1.0.0（skill-java-review-5dc5e453，
项目级 /Users/yalla/data/localLab/skill-scope-a / directory / 指纹 7d84a61656f8）
```

任务 `completed`。

## 三、两个项目同名技能各用各的版本

工程 B 外部提交任务 `b70b3ac4-5ecb-416b-acb5-e4eeff730b9f`，选用
`skill-java-review-6f19fdf1`。任务快照与事件：

```text
skills: java-review 2.0.0 / project / /Users/yalla/data/localLab/skill-scope-b
本轮加载技能：java-review v2.0.0（skill-java-review-6f19fdf1，
项目级 /Users/yalla/data/localLab/skill-scope-b / directory / 指纹 b8a21357d99e）
```

任务 `completed`。两个工程同名技能没有互相覆盖或串用。

## 四、仓库版本升级后旧任务恢复仍读旧版

1. 仓库技能以 `ref=v1` 导入（1.0.0）。
2. 外部提交任务 `8ed49d5f-d8af-4412-850d-887852caae89`，选用该技能，
   完成第一个写盘步骤后暂停，任务快照冻结 `repo-java-review 1.0.0`。
3. 设置页重新从同一仓库 `ref=v2` 导入：当前版本变 2.0.0，`versions` 保留
   `2.0.0 / 1.0.0`，ref/commit 更新为 `v2 / b979673ad55e`。
4. 恢复原任务：
   - `RESUME planning`，最终 `completed`
   - 最终任务 `selectedSkills` 仍是 `repo-java-review 1.0.0 / 指纹 4b62c57e7493`
   - 两轮事件都记录：
     `本轮加载技能：repo-java-review v1.0.0（… / repository / ref v1 / commit decd4ca33282 / 指纹 4b62c57e7493）`
   - `version-a.txt` 与 `version-b.txt` 都在恢复后完成，第一个文件未重复改写

> 首次恢复尝试曾与另一个并发实例共用默认数据目录，任务记录被串写；已停止全部实例、
> 确认 socket 由本任务进程独占后重跑，以上为本任务实例的复跑结果。

## 五、自动回归

```text
npm run test:extensions-mcp → 10/10
  check-skill-import 5/5：
  项目级作用域、跨工程拒绝、仓库 ref/commit、包导入、预览、旧版本冻结
npm run test:runner：85/86；唯一失败是 main 上同样存在的
  `/var` 与 `/private/var` projectId 期望不一致，与本任务改动无关。
npm run typecheck / npm run build → 通过
```

## 未覆盖

- 远程仓库 URL 下载、技能包签名、依赖解析未实现。
- 技能按匹配策略自动推荐未实现；当前由任务输入框显式选择。
- 真实窗口验证期间另一个并发实例曾使用默认数据目录；已停止并由本任务实例独占。

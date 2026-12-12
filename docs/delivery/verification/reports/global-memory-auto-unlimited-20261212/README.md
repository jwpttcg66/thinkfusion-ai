# 全局记忆自动纳入与移除固定配额 · 验收记录

- 日期：2026-12-12
- 分支：`task/memory-auto-unlimited`
- 基线：`main@92c5b1c`
- 运行方式：默认数据目录、真实应用窗口、当前已配置模型源

## 本轮修改

1. 删除产品层固定限制：`maxRecords`、`budgetChars`、单条 80 字渲染截断、
   正文 600 字截断、任务报告最多 3 条、每消息最多 1 条。
2. 删除人工评审语义：不再暴露写入模式、自动写入开关或待审操作；明确的长期信息
   自动判定后直接落库，保留自动判定审计。
3. 规则抽取支持一条消息多条原子记忆；无项目上下文的明确“记住/个人默认偏好”
   进入 GLOBAL；普通闲聊、一次性任务、工具数据、助手文本和敏感信息仍不写入。
4. 召回与注入不再有默认 5 条/最多 20 条；候选池、管理列表和导出不再使用
   2000/1000/500 条产品上限。注入仍按相关性阈值过滤，并按当前模型上下文窗口的
   剩余物理空间整条裁剪，不截断单条正文。
5. 存储仍为独立 `userData/memory.sqlite`。`AGENTS.md` 等 Markdown 只作为工程
   指令文件，不作为受治理长期记忆库。
6. 真机中发现并修复两处作用域断点：
   - 打开项目时，“默认用中文回复”这类个人默认偏好曾被误写成 PROJECT；现已改为
     GLOBAL，只有明确指向项目的内容才写 PROJECT。
   - 普通问答曾不携带 PROJECT 作用域，导致已自动入库的项目记忆下一轮不可见；
     现所有带项目身份的本地/云端入口都同时检索 GLOBAL、PROJECT、WORKSPACE。

## 自动化验证

- `npm run typecheck`：通过
- `npm run build`：通过
- 记忆专项：143/143 通过
  - `check-auto-memory`
  - `check-memory-extract`
  - `check-memory-recall`
  - `check-memory-inject`
  - `check-memory-governance`
  - `check-memory-e2e`
  - `check-memory-store`
  - `check-memory-usage`
  - `check-memory-codeindex-route`
  - `check-memory-debate-scope`
- `npm run verify`：706/706 通过

新增守门点：

- 25 条相关记忆无 `limit` 时全部返回；只有评测/显式分页才使用 `limit=5`。
- 8 条相关记忆全部注入，长正文末尾标记仍可见。
- 1005 条记录可完整列出和导出，不再撞 1000/500 上限。
- 无项目上下文、或项目打开时的个人默认偏好都进入 GLOBAL，并可从新项目召回；
  明确指向项目的内容仍进入 PROJECT。
- 所有对话入口都携带当前项目作用域，普通问答不再禁用项目记忆。
- 设置页不再出现固定条数、字符预算、写入模式或自动写入开关。

## 真机验证

状态：通过（2026-12-12 12:52，Asia/Shanghai）。

1. 设置 · 全局记忆显示“自动纳入 · 无需逐条评审”，没有固定条数/字数/写入模式或
   人工审批入口；数据库为
   `/Users/yalla/Library/Application Support/thinkfusion-ai/memory.sqlite`。
   截图：[01-memory-overview.jpg](01-memory-overview.jpg)。
2. 在 Downloads 新会话发送“记住：默认用中文回复”。记录自动落库并直接为
   `active`，范围 `GLOBAL`，标签 `explicit-remember / auto-written`，
   来源标记 `scope:personal-default-global`，没有审批步骤。
   截图：[03-global-record.jpg](03-global-record.jpg)。
3. 同项目下一轮发送“默认用中文回复”。`memory_usage` 为
   `provider-confirmed`，注入 3 条相关记忆，字符数 170。
4. 切换到 SkillScopeA（`p_c28045d8ce8209dcf373b8a7`）新建会话并发送同一问题。
   `memory_usage` 仍为 `provider-confirmed`，但只注入 GLOBAL 记录
   `mem_1797051129101_4569e510`，字符数 104；Downloads 的 PROJECT 记录没有跨项目
   注入。
5. 修复前的第一次真机运行曾产生 2 条误归 PROJECT 的测试记录；核对完成后已删除，
   默认库最终只保留 1 条 GLOBAL 偏好。升级不会静默改写其他已落库的旧作用域。

## 结论

长期记忆事实源、自动纳入、召回和注入均走 SQLite；Markdown/AGENTS 不替代记忆库。
固定条数、字符预算、正文截断和人工审批已删除。保留的只有相关性阈值、敏感信息
拒绝、Web/CLI 不伪造 system、作用域隔离和模型上下文窗口的物理裁剪。


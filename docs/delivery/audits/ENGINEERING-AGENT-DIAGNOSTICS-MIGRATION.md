# 工具迁移第二类 · 诊断

基线：`main@462467c`。分支：`task/tool-migration-diagnostics`。

## 原来错在哪

`code.diagnostics` 只返回合并后的问题列表与计数：哪个检查器真的启动过、
用什么程序与参数、各自退出码和超时状态都看不到；执行事实里也没有证据类别，
诊断结果与一条普通工具调用无法区分。

## 已实现

- `src/agent/tools/diagnostics.ts`：`DiagnosticsResult` 新增 `evidenceKind`、
  起止时间与 `runs`。每个真的执行了的 `tsc` / `eslint` 记录程序、argv、
  退出码、是否超时和解析出的问题数；没有检查器时 `runs` 为空，不补默认运行。
- `src/shared/execution-fact.ts`：`ExecutionFact` 新增可选 `runs`，逐项保留
  内部进程的程序、参数、退出码与超时；未知或畸形项被丢弃而不是猜测。

## 回归

| 入口 | 结果 |
| --- | --- |
| `npm run typecheck`、`npm run build:agent` | 通过 |
| `npm run test:diagnostics-facts` | 3/3：真实假检查器进程、无检查器、eslint JSON |
| `npm run test:execution-fact` | 10/10 |
| `npm run test:regexp-ledger` | 3918 项，待替换 56（基线 56） |

## 仍未覆盖

- 真机窗口与审批/取消事件未验证。
- 顶层退出码不合成：多个检查器各有退出码，聚合值会掩盖「有问题但工具正常」；
  验收仍读 `counts` 与 `runs`。因此诊断事实在 `factVerifiability` 里是
  `executed` 且退出码未知，消费者应读 `runs`，不能当失败或成功。
- 程序运行与显式命令两类未迁移。

## 回退

新增字段都是可选附加字段；旧消费者忽略它们。回退只需撤销 `runs` 读取，
原始问题列表与计数不变。

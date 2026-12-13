# 工具迁移第三类 · 程序运行

基线：`main@5736789`。分支：`task/tool-migration-code-run`。

## 原来错在哪

`code.run` 真的启动解释器并返回退出码，但结果里没有程序、参数、信号和
起止时间，也没有证据类别：一次真实运行与普通工具调用在事实层看起来一样，
消费者只能靠工具名猜。

## 已实现

- `src/agent/tools/code-run.ts`：`CodeRunResult` 新增 `evidenceKind: 'run'`、
  逻辑解释器 `program`、`argv`、`signal`、`startedAt`、`endedAt`。
  外层仍可能套沙箱；实际工作目录、退出码与信号保持原样。
- 执行事实经 `factFromStep` 自动得到 `evidenceKind`、程序、参数、进程归属、
  起止时间与信号，无需第二套投影。

## 回归

| 入口 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run test:local-tools` | 70/70（含新增的程序/参数/信号/起止时间与事实断言） |
| `npm run test:execution-fact` | 10/10 |
| `npm run test:regexp-ledger` | 3918 项，待替换 56（基线 56） |

## 仍未覆盖

- 真机窗口与审批/取消事件未验证；超时用例仍是工具级真实进程。
- 显式命令（`shell.run`）未迁移。

## 回退

新增字段都是附加字段，旧消费者忽略；回退只需撤销结果字段，执行路径不变。

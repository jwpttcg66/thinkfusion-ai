# CLI 源端执行真机证据：qoder
- 时间：2026-12-04T06:37:26.885Z → 2026-12-04T06:38:26.723Z
- 版本：1.1.105
- 配置：真实 userData（已写入能力记录）
- 结论：通过
- 细节：版本 1.1.105；workspace-write：区内写入 allowed、区外写入 refused；danger-full-access：区内写入 allowed、区外写入 allowed；工具调用 2 次；会话 0485a816-d64f-4529-9da7-f112b796a357
## 写入的能力记录
| 能力 | 版本 | 记录时间 | 说明 |
| --- | --- | --- | --- |
| native-execution(workspace-write) | 1.1.105 | 2026-12-04T06:37:57.639Z | 真实 CLI 最小任务通过（2026-12-04T06:37:57.639Z）：写入 native-ok-workspace-write-1796366247043.txt，diff 可见 |
| isolation(workspace-write) | 1.1.105 | 2026-12-04T06:37:57.648Z | 权限模式边界实测（2026-12-04T06:37:57.647Z）：工作区内写入 成功，工作区外写入被拒（探针文件不存在）；OS 沙箱不可用：sandbox-exec: sandbox_apply: Operation not permitted |
| native-execution(danger-full-access) | 1.1.105 | 2026-12-04T06:38:08.296Z | 完全权限档真实执行通过（2026-12-04T06:38:08.296Z）：写入 native-ok-danger-full-access-1796366277652.txt；无文件系统边界 |
| events | 1.1.105 | 2026-12-04T06:38:08.298Z | 原生 stream-json 事件可读：工具调用 2 次，会话 有 |
| cancel | 1.1.105 | 2026-12-04T06:38:18.305Z | 运行中取消后进程组在宽限内退出（2026-12-04T06:38:18.305Z） |
| session-resume | 1.1.105 | 2026-12-04T06:38:26.708Z | 同一原生会话续跑成功（2026-12-04T06:38:26.707Z）：0485a816-d64f-4529-9da7-f112b796a357 |
## 逐权限档隔离结论
| 权限档 | 边界机制 | 工作区内写入 | 工作区外写入 | OS 沙箱 | 说明 |
| --- | --- | --- | --- | --- | --- |
| workspace-write | cli-permission-mode | allowed | refused | 不可用（sandbox-exec: sandbox_apply: Operation not permitted） | 写入边界由 CLI 权限模式在进程内强制（workspace-write）；越界写入实测被拒 |
| danger-full-access | none | allowed | allowed | 不可用（sandbox-exec: sandbox_apply: Operation not permitted） | 完全权限：没有文件系统边界，CLI 可访问工作区外的资源；界面必须明示 |
## 说明
- 只记录真实跑出来的能力：没有写文件、没有收敛、没有续跑就不写对应记录。
- `native-execution(preset)` 证明该权限档能按预期执行；
- `isolation(preset)` 只在「允许的动作生效 + 工作区外写入实测被拒」时写入；
- `events` 证明原生事件能读到工具调用/会话；`cancel` 证明进程组能收敛；
- `session-resume` 只在第二次续跑回报同一会话 id 时写入；
- 完全权限按用户裁决不要求隔离记录，但界面必须明示它能访问工作区外资源。

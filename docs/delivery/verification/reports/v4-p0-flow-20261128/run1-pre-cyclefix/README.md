# 首轮采样（PARTIAL 出口与重判定闸门整改前的基线）

这一目录是 P0-D 第一次四类任务真机对比的原始读数，采在 `22c892f`（P0-A）+ `7b84a02`（P0-B/P0-C）+
工作区里尚未提交的「计划数值越界夹回上限」之上；本轮两项修复（PARTIAL 出口、重判定闸门）之前。
目录名里的 cyclefix 指的就是这两项，越界夹回在这一遍已经生效。
保留原因：它是「便宜是怎么省出来的」的唯一现场证据，第二遍重跑会覆盖同名文件，所以整份搬进来。

- `compare.json` / `<场景>.json`：四个场景各自的调用面推导计数（口径见 `countingNote`）与人工介入清单。
- `<场景>.events.json`：原始事件流，任何计数都能回查。
- 四个场景的共同形状：`planRounds=1`、`steps` 全为只读、`verification.changedFiles=0`、四项检查全 `skipped`、
  `cycle.nextActions=["stop_and_wait"]`、`goal.fit=PARTIAL`（1 条 MUST 为 `UNVERIFIED`），最后靠探针调用
  `recheckVerification` 才落到 `completed`，收尾文案写着「执行完成，验证通过」。
- 磁盘核对：跑完后夹具 `src/wordcount.js` 仍是原始 130 字节（缺陷未修）、`complex`/`risky` 的夹具文件
  大小与 mtime 与建夹具时一致——即没有任何一次真实改动。

因此首轮数据只能证明「调用面变小了」，不能证明「流程把事情做完了」。由此立出本轮两项修复：
`decideCycleAction` 的 PARTIAL 不再硬停等人（写任务首轮必然 PARTIAL），`recheckVerification` 不再越过
目标契约宣布验证通过。整改后读数见上级目录的 `compare.json` 与 [../../STATUS.md](../../../../STATUS.md) 的 P0 段。

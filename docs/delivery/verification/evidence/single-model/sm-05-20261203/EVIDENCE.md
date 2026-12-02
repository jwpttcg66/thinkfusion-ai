# SM-05 真机验收：Runtime 步骤流水与恢复

- 启动方式：默认数据目录 / ThinkFusion Dev / CDP 9333 / 固定 cli:qoder
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- 工作区：`/Users/yalla/Downloads/sm05-live-20261203`（探针任务与文件保留，便于复核）
- 任务数：7 → 7

## 场景与结果

- default-store-readable：通过 — /Users/yalla/Library/Application Support/thinkfusion-ai/agent-store.json
- execution-defaults-qoder：通过 — {"executionMode":"cloud","fallbackEnabled":false,"privacyMode":"allow-cloud","collaborationProfile":"single-model","leadAgentId":"cli:qoder","selectedWebChannels":[],"selectedCloudModels":[],"selectedCliAgents":["cli:qoder"],"debateMode":"on"}
- renderer-ready：通过 — CDP 已连接
- a-source-is-qoder：通过 — ["cli:qoder"]
- a-paused-before-step2-dispatch：通过 — 需要确认：第 2/3 步 · 写文件
- a-checkpoint-event：通过 — {"reason":"pause","needsReconciliation":0,"checkpointId":"cp_94d955fb-47d2-4035-8770-4e0e31987393"}
- a-journal-step1-completed：通过 — {"status":"COMPLETED","stepId":"step-1","roundId":"435254ff-caa9-4e7e-81ca-6599115d4329","planId":"cf7c28cb-ecde-4853-8da5-48b4af60f1f5","callId":"step-1","tool":"fs.writeFile","permissionPreset":"workspace-write","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/pause-resume","grantVersion":1,"approvalMode":"mutating","verified":true,"hasArgs":true}
- a-journal-identity：通过 — {"step1":{"status":"COMPLETED","stepId":"step-1","roundId":"435254ff-caa9-4e7e-81ca-6599115d4329","planId":"cf7c28cb-ecde-4853-8da5-48b4af60f1f5","callId":"step-1","tool":"fs.writeFile","permissionPreset":"workspace-write","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/pause-resume","grantVersion":1,"approvalMode":"mutating","verified":true,"hasArgs":true},"step2":{"status":"FAILED","stepId":"step-2","roundId":"435254ff-caa9-4e7e-81ca-6599115d4329","planId":"cf7c28cb-ecde-4853-8da5-48b4af60f1f5","callId":"step-2","tool":"fs.writeFile","permissionPreset":"workspace-write","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/pause-resume","grantVersion":1,"approvalMode":"mutating","verified":false,"hasArgs":true}}
- a-journal-grant：通过 — {"status":"COMPLETED","stepId":"step-1","roundId":"435254ff-caa9-4e7e-81ca-6599115d4329","planId":"cf7c28cb-ecde-4853-8da5-48b4af60f1f5","callId":"step-1","tool":"fs.writeFile","permissionPreset":"workspace-write","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/pause-resume","grantVersion":1,"approvalMode":"mutating","verified":true,"hasArgs":true}
- aCheckpointRetrySafe：通过 — [applied] step-1 fs.writeFile：文件内容 hash 与记录一致 | [missing] step-2 fs.writeFile：派发意图已落库，但目标路径不存在；未发现写入，可安全重试
- a-resume-continued：通过 — {"mode":"continue","planId":"cf7c28cb-ecde-4853-8da5-48b4af60f1f5","roundId":"435254ff-caa9-4e7e-81ca-6599115d4329","reusedStepIds":["step-1"],"pendingStepIds":["step-2","step-3"],"journal":{"completedStepIds":["step-1"],"retrySafeStepIds":["step-2"],"intentStepIds":["step-2"]},"reasons":[]}
- a-step1-reused：通过 — ["step-1"]
- a-journal-evidence-in-resume：通过 — {"completedStepIds":["step-1"],"retrySafeStepIds":["step-2"],"intentStepIds":["step-2"]}
- a-step-reused-event：通过 — {"roundId":"435254ff-caa9-4e7e-81ca-6599115d4329","executedAt":1796235134458}
- a-step1-not-restarted：通过 — step-1 step.started 次数=1
- a-report-completed：通过 — {"status":"completed","planId":"cf7c28cb-ecde-4853-8da5-48b4af60f1f5","results":[{"stepId":"step-1","status":"completed","reusedFrom":{"checkpointId":"cp_94d955fb-47d2-4035-8770-4e0e31987393","executedAt":1796235134458}},{"stepId":"step-2","status":"completed","reusedFrom":null},{"stepId":"step-3","status":"completed","reusedFrom":null}]}
- b-report-persisted-with-interrupt：通过 — {"status":"failed","interrupted":true,"signal":"SIGTERM","results":[{"stepId":"long-shell","status":"failed"}]}
- b-interrupt-evidence：通过 — {"interrupted":true,"signal":"SIGTERM"}
- b-marker-never-written：通过 — /Users/yalla/Downloads/sm05-live-20261203/cancel/late-marker.txt
- b-next-step-never-ran：通过 — /Users/yalla/Downloads/sm05-live-20261203/cancel/after-cancel.txt
- b-status-stays-cancelled：通过 — cancelled
- b-marker-absent-after-full-sleep：通过 — /Users/yalla/Downloads/sm05-live-20261203/cancel/late-marker.txt
- b-no-auto-resume：通过 — 无
- b-journal-identity：通过 — {"status":"FAILED","stepId":"long-shell","roundId":"c727be8a-b1d9-4f04-9423-dfb897827635","planId":"5a221a52-4888-48ae-bbfd-cd36ea4e3e42","callId":"long-shell","tool":"shell.run","permissionPreset":"danger-full-access","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/cancel","grantVersion":1,"approvalMode":"off","verified":true,"hasArgs":true}
- c1-forced-exit-at-kill：通过 — /Users/yalla/Downloads/sm05-live-20261203/interrupted/late-marker.txt
- c1-renderer-after-restart：通过 — CDP 已重新连接
- c1-journal-running-intent：通过 — {"status":"RUNNING","stepId":"long-shell","roundId":"fab93805-f409-4d7c-9ae4-2ed99f116521","planId":"f77f20db-0599-45b5-96e6-550b41646d8c","callId":"long-shell","tool":"shell.run","permissionPreset":"danger-full-access","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/interrupted","grantVersion":1,"approvalMode":"off","verified":null,"hasArgs":true}
- c1-journal-identity：通过 — {"status":"RUNNING","stepId":"long-shell","roundId":"fab93805-f409-4d7c-9ae4-2ed99f116521","planId":"f77f20db-0599-45b5-96e6-550b41646d8c","callId":"long-shell","tool":"shell.run","permissionPreset":"danger-full-access","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/interrupted","grantVersion":1,"approvalMode":"off","verified":null,"hasArgs":true}
- c1-task-stays-interrupted：通过 — interrupted
- c1-no-auto-resume：通过 — 无
- c1-resume-does-not-continue：通过 — 没有可核对的检查点指针，无法确定上次跑到哪一步
- c2-pause-checkpoint：通过 — cp_ef1af765-6be4-41ff-b871-6a75675452ee
- c2-renderer-after-restart：通过 — CDP 已重新连接
- c2-still-paused-after-restart：通过 — paused
- c2-journal-survived-restart：通过 — {"step1":{"status":"COMPLETED","stepId":"step-1","roundId":"5d1c19b4-fbe4-452c-82bf-683550b54323","planId":"5b5b3db0-5def-4f3f-af6a-473122dfb20a","callId":"step-1","tool":"fs.writeFile","permissionPreset":"workspace-write","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/paused-restart","grantVersion":1,"approvalMode":"mutating","verified":true,"hasArgs":true},"step2":{"status":"FAILED","stepId":"step-2","roundId":"5d1c19b4-fbe4-452c-82bf-683550b54323","planId":"5b5b3db0-5def-4f3f-af6a-473122dfb20a","callId":"step-2","tool":"fs.writeFile","permissionPreset":"workspace-write","rootDir":"/Users/yalla/Downloads/sm05-live-20261203/paused-restart","grantVersion":1,"approvalMode":"mutating","verified":false,"hasArgs":true}}
- c2-resume-continued：通过 — {"mode":"continue","planId":"5b5b3db0-5def-4f3f-af6a-473122dfb20a","roundId":"5d1c19b4-fbe4-452c-82bf-683550b54323","reusedStepIds":["step-1"],"pendingStepIds":["step-2"],"journal":{"completedStepIds":["step-1"],"retrySafeStepIds":["step-2"],"intentStepIds":["step-2"]},"reasons":[]}
- c2-step1-reused：通过 — ["step-1"]
- c2-journal-retry-safe：通过 — {"completedStepIds":["step-1"],"retrySafeStepIds":["step-2"],"intentStepIds":["step-2"]}
- c2-report-completed：通过 — {"status":"completed","results":[{"stepId":"step-1","status":"completed","reusedFrom":{"checkpointId":"cp_ef1af765-6be4-41ff-b871-6a75675452ee","executedAt":1796235163324}},{"stepId":"step-2","status":"completed","reusedFrom":null}]}
- probe-tasks-cleaned：通过 — leftovers=[]
- no-web-fallback：通过 — dev.log 未出现网页兜底

## 状态序列

```json
{
  "A": [
    "created",
    "planning",
    "plan_ready",
    "awaiting_approval",
    "executing",
    "pause_requested",
    "pausing",
    "paused",
    "executing"
  ],
  "B": [
    "created",
    "planning",
    "plan_ready",
    "executing",
    "cancel_requested",
    "cancelling",
    "cancelled"
  ]
}
```

## Runtime journal

```json
{
  "A": {
    "step1": {
      "status": "COMPLETED",
      "stepId": "step-1",
      "roundId": "435254ff-caa9-4e7e-81ca-6599115d4329",
      "planId": "cf7c28cb-ecde-4853-8da5-48b4af60f1f5",
      "callId": "step-1",
      "tool": "fs.writeFile",
      "permissionPreset": "workspace-write",
      "rootDir": "/Users/yalla/Downloads/sm05-live-20261203/pause-resume",
      "grantVersion": 1,
      "approvalMode": "mutating",
      "verified": true,
      "hasArgs": true
    },
    "step2": {
      "status": "FAILED",
      "stepId": "step-2",
      "roundId": "435254ff-caa9-4e7e-81ca-6599115d4329",
      "planId": "cf7c28cb-ecde-4853-8da5-48b4af60f1f5",
      "callId": "step-2",
      "tool": "fs.writeFile",
      "permissionPreset": "workspace-write",
      "rootDir": "/Users/yalla/Downloads/sm05-live-20261203/pause-resume",
      "grantVersion": 1,
      "approvalMode": "mutating",
      "verified": false,
      "hasArgs": true
    }
  },
  "B": {
    "status": "FAILED",
    "stepId": "long-shell",
    "roundId": "c727be8a-b1d9-4f04-9423-dfb897827635",
    "planId": "5a221a52-4888-48ae-bbfd-cd36ea4e3e42",
    "callId": "long-shell",
    "tool": "shell.run",
    "permissionPreset": "danger-full-access",
    "rootDir": "/Users/yalla/Downloads/sm05-live-20261203/cancel",
    "grantVersion": 1,
    "approvalMode": "off",
    "verified": true,
    "hasArgs": true
  },
  "C1": {
    "status": "RUNNING",
    "stepId": "long-shell",
    "roundId": "fab93805-f409-4d7c-9ae4-2ed99f116521",
    "planId": "f77f20db-0599-45b5-96e6-550b41646d8c",
    "callId": "long-shell",
    "tool": "shell.run",
    "permissionPreset": "danger-full-access",
    "rootDir": "/Users/yalla/Downloads/sm05-live-20261203/interrupted",
    "grantVersion": 1,
    "approvalMode": "off",
    "verified": null,
    "hasArgs": true
  },
  "C2": {
    "step1": {
      "status": "COMPLETED",
      "stepId": "step-1",
      "roundId": "5d1c19b4-fbe4-452c-82bf-683550b54323",
      "planId": "5b5b3db0-5def-4f3f-af6a-473122dfb20a",
      "callId": "step-1",
      "tool": "fs.writeFile",
      "permissionPreset": "workspace-write",
      "rootDir": "/Users/yalla/Downloads/sm05-live-20261203/paused-restart",
      "grantVersion": 1,
      "approvalMode": "mutating",
      "verified": true,
      "hasArgs": true
    },
    "step2": {
      "status": "FAILED",
      "stepId": "step-2",
      "roundId": "5d1c19b4-fbe4-452c-82bf-683550b54323",
      "planId": "5b5b3db0-5def-4f3f-af6a-473122dfb20a",
      "callId": "step-2",
      "tool": "fs.writeFile",
      "permissionPreset": "workspace-write",
      "rootDir": "/Users/yalla/Downloads/sm05-live-20261203/paused-restart",
      "grantVersion": 1,
      "approvalMode": "mutating",
      "verified": false,
      "hasArgs": true
    }
  }
}
```

## 恢复事件

```json
{
  "A": {
    "mode": "continue",
    "planId": "cf7c28cb-ecde-4853-8da5-48b4af60f1f5",
    "roundId": "435254ff-caa9-4e7e-81ca-6599115d4329",
    "reusedStepIds": [
      "step-1"
    ],
    "pendingStepIds": [
      "step-2",
      "step-3"
    ],
    "journal": {
      "completedStepIds": [
        "step-1"
      ],
      "retrySafeStepIds": [
        "step-2"
      ],
      "intentStepIds": [
        "step-2"
      ]
    },
    "reasons": []
  },
  "C1": {
    "mode": "replan",
    "reason": "没有可核对的检查点指针，无法确定上次跑到哪一步",
    "continued": false
  },
  "C2": {
    "mode": "continue",
    "planId": "5b5b3db0-5def-4f3f-af6a-473122dfb20a",
    "roundId": "5d1c19b4-fbe4-452c-82bf-683550b54323",
    "reusedStepIds": [
      "step-1"
    ],
    "pendingStepIds": [
      "step-2"
    ],
    "journal": {
      "completedStepIds": [
        "step-1"
      ],
      "retrySafeStepIds": [
        "step-2"
      ],
      "intentStepIds": [
        "step-2"
      ]
    },
    "reasons": []
  }
}
```

## 执行报告

```json
{
  "A": {
    "status": "completed",
    "planId": "cf7c28cb-ecde-4853-8da5-48b4af60f1f5",
    "results": [
      {
        "stepId": "step-1",
        "status": "completed",
        "reusedFrom": {
          "checkpointId": "cp_94d955fb-47d2-4035-8770-4e0e31987393",
          "executedAt": 1796235134458
        }
      },
      {
        "stepId": "step-2",
        "status": "completed",
        "reusedFrom": null
      },
      {
        "stepId": "step-3",
        "status": "completed",
        "reusedFrom": null
      }
    ]
  },
  "B": {
    "status": "failed",
    "interrupted": true,
    "signal": "SIGTERM",
    "results": [
      {
        "stepId": "long-shell",
        "status": "failed"
      }
    ]
  },
  "C2": {
    "status": "completed",
    "results": [
      {
        "stepId": "step-1",
        "status": "completed",
        "reusedFrom": {
          "checkpointId": "cp_ef1af765-6be4-41ff-b871-6a75675452ee",
          "executedAt": 1796235163324
        }
      },
      {
        "stepId": "step-2",
        "status": "completed",
        "reusedFrom": null
      }
    ]
  }
}
```

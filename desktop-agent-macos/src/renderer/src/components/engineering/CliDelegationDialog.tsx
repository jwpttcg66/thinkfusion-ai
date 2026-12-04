import React from 'react';
import type { AgentTask } from '../../../../shared/contracts';
import type { CliAgentView } from '../../../../shared/cli-agents';
import type { CliDelegationView } from '../../../../shared/cli-delegation';

/**
 * 「派 CLI 子任务」（CLI-04 的产品入口）。
 *
 * 只收集三件事：说明、源、权限档。子任务用独立 taskId/会话走同一个执行器；
 * 权限不能超过父任务；父任务取消会传播到子进程。结果由父任务按真实证据验收，
 * 这里只负责把「谁在跑、跑完怎么样」显示清楚。
 */

type Preset = 'read-only' | 'workspace-write' | 'danger-full-access';

const RANK: Record<Preset, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2
};

const PRESET_LABEL: Record<Preset, string> = {
  'read-only': '只读（写入应被拒绝）',
  'workspace-write': '工作区写入（越界写入应被拒绝）',
  'danger-full-access': '完全权限（可访问工作区外资源）'
};

export function CliDelegationLauncher(props: { task: AgentTask }) {
  const [open, setOpen] = React.useState(false);
  const [agents, setAgents] = React.useState<CliAgentView[]>([]);
  const [cliId, setCliId] = React.useState('');
  const [preset, setPreset] = React.useState<Preset>(props.task.permissionPreset);
  const [instruction, setInstruction] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<CliDelegationView | null>(null);

  React.useEffect(() => {
    if (!open) return;
    let alive = true;
    void window.agentAPI
      .getCliAgents()
      .then(list => {
        if (!alive) return;
        const usable = list.filter(item => item.enabled && item.nativeExecutionStatus === 'verified');
        setAgents(usable);
        setCliId(current => current || usable[0]?.id || '');
      })
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    setResult(null);
    setError(null);
    setInstruction('');
  };

  const submit = async () => {
    if (!cliId || !instruction.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const view = await window.agentAPI.delegateCliSubtask({
        taskId: props.task.taskId,
        instruction: instruction.trim(),
        cliId,
        permissionPreset: preset
      });
      setResult(view);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const parentRank = RANK[props.task.permissionPreset];

  return (
    <>
      <button
        className="btn ghost"
        type="button"
        onClick={() => setOpen(true)}
        title="让一个 CLI 在独立会话里做一件具体的事；结果回到本任务并按真实证据验收"
      >
        派 CLI 子任务
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="派 CLI 子任务"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,.45)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 60
          }}
        >
          <div
            className="card"
            style={{ width: 560, maxWidth: '92vw', padding: 16, display: 'grid', gap: 10 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <strong>派 CLI 子任务</strong>
              <button className="btn ghost" type="button" onClick={close}>
                关闭
              </button>
            </div>
            <div className="muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
              子任务用独立会话与 taskId 执行，权限不能超过父任务（{props.task.permissionPreset}）；
              父任务取消会传播到子进程。改动由本任务的工作区快照核对，验收结论不采信子任务自报。
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span className="muted">CLI 来源</span>
              <select value={cliId} onChange={event => setCliId(event.target.value)}>
                {agents.length === 0 && <option value="">没有已开放源端执行的 CLI</option>}
                {agents.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                    {item.version ? ` · ${item.version}` : ''}
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span className="muted">权限档</span>
              <select value={preset} onChange={event => setPreset(event.target.value as Preset)}>
                {(Object.keys(PRESET_LABEL) as Preset[]).map(item => (
                  <option key={item} value={item} disabled={RANK[item] > parentRank}>
                    {PRESET_LABEL[item]}
                    {RANK[item] > parentRank ? '（超过父任务上限）' : ''}
                  </option>
                ))}
              </select>
              {preset === 'danger-full-access' && (
                <span style={{ color: 'var(--warn, #d97706)', fontSize: 12 }}>
                  完全权限没有文件系统边界：这个 CLI 可以读写工作区外的文件、访问任意外部资源。
                </span>
              )}
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span className="muted">子任务说明</span>
              <textarea
                rows={5}
                value={instruction}
                placeholder="例：把 src/parser.ts 里的日期解析改成支持 ISO 8601，并运行 npm test 确认通过。"
                onChange={event => setInstruction(event.target.value)}
              />
            </label>

            {error && <div style={{ color: 'var(--danger, #dc2626)', fontSize: 12 }}>{error}</div>}
            {result && (
              <div className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
                子任务 {result.delegationId}：{result.status} · 退出码 {String(result.exitCode)} ·{' '}
                {result.toolCalls} 次工具调用
                <br />
                改动 {result.changedPaths.length} 个文件；验收
                {result.verified ? '通过' : '未通过'}：{result.summary}
                <br />
                工作目录：{result.workspaceDir}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                className="btn"
                type="button"
                disabled={busy || !cliId || !instruction.trim()}
                onClick={() => void submit()}
              >
                {busy ? '执行中…' : '开始执行'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

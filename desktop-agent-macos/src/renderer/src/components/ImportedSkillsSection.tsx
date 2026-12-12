import React, { useEffect, useState } from 'react';
import type { SkillPreview, SkillRecord } from '../../../shared/skills';

const SOURCE_KIND_LABEL: Record<string, string> = {
  file: '单文件',
  directory: '目录',
  package: '技能包',
  repository: '仓库版本'
};

/**
 * 外部技能管理。
 *
 * 这里只展示导入后真实记录的事实：作用域、来源、版本、文件、引用检查。
 * 导入只处理文件，不执行技能里的脚本；任务执行时仍走任务授权。
 */
export function ImportedSkillsSection(props: {
  /** 搜索框过滤：id / 名称 / 描述。 */
  search?: string;
  /** 「浏览目录」选中的路径，填进导入输入框。 */
  suggestedPath?: string;
  /** 「添加」是否展开导入入口。 */
  showAdd?: boolean;
  /** 只渲染导入表单与预览，列表由调用方统一画。 */
  formOnly?: boolean;
} = {}) {
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [sourcePath, setSourcePath] = useState('');
  const [scope, setScope] = useState<'user' | 'project'>('user');
  const [projectRoot, setProjectRoot] = useState('');
  const [currentWorkspace, setCurrentWorkspace] = useState('');
  const [sourceKind, setSourceKind] = useState<'auto' | 'file' | 'directory' | 'package' | 'repository'>('auto');
  const [ref, setRef] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<SkillPreview | null>(null);

  const reload = async () => {
    try {
      setSkills(await window.agentAPI.listSkills());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (props.suggestedPath) setSourcePath(props.suggestedPath);
  }, [props.suggestedPath]);

  useEffect(() => {
    void reload();
    void window.agentAPI.getWorkspace().then(state => {
      setCurrentWorkspace(state.workspaceRoot ?? '');
      setProjectRoot(prev => prev || state.workspaceRoot || '');
    }).catch(() => undefined);
  }, []);

  const importSkill = async () => {
    const value = sourcePath.trim();
    if (!value) {
      setError('先填写 SKILL.md、技能目录、技能包或仓库路径');
      return;
    }
    if (scope === 'project' && !projectRoot.trim()) {
      setError('项目级技能必须填写工程根目录');
      return;
    }
    setBusy('import');
    setError('');
    setNote('');
    try {
      const result = await window.agentAPI.importSkill(value, {
        scope,
        ...(scope === 'project' ? { projectRoot: projectRoot.trim() } : {}),
        sourceKind,
        ...(ref.trim() ? { ref: ref.trim() } : {})
      });
      const record = result.record;
      setSourcePath('');
      setRef('');
      if (!record.current.references.ok) {
        // 复制后引用不完整＝无法使用：不保留这份导入，直接撤掉并说明原因。
        const issues = record.current.references.issues.map(issue => `${issue.raw}：${issue.reason}`).join('；');
        await window.agentAPI.uninstallSkill(record.id).catch(() => undefined);
        setNote('');
        setError(`未导入「${record.name}」：复制后无法使用（${issues}）。`);
      } else {
        setNote(
          `${result.upgraded ? '已升级' : '已复制导入'}「${record.name}」${record.current.version}` +
            `（${SOURCE_KIND_LABEL[record.sourceKind] ?? record.sourceKind}，${record.scope === 'project' ? '项目级' : '用户级'}）` +
            `；${record.current.files.length} 个文件，引用完整。`
        );
      }
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const run = async (id: string, action: () => Promise<unknown>, message: string) => {
    setBusy(id);
    setError('');
    setNote('');
    try {
      await action();
      setNote(message);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const openPreview = async (skill: SkillRecord) => {
    setBusy(skill.id);
    setError('');
    try {
      setPreview(await window.agentAPI.previewSkill(skill.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const text = (props.search ?? '').trim().toLowerCase();
  const visibleSkills = text
    ? skills.filter(skill => [skill.id, skill.name, skill.description].some(value => value.toLowerCase().includes(text)))
    : skills;
  return (
    <div className="capability-group">
      <h4 className="capability-group-title">
        导入的技能
        <span>{loading ? '读取中' : `${skills.filter(item => item.enabled).length}/${skills.length} 已启用`}</span>
      </h4>
      <p className="settings-hint">
        支持 SKILL.md、技能目录、.tar.gz / .tgz / .zip 技能包，以及本地 git 仓库的指定 ref/commit。
        导入会把文件复制到应用目录（不引用原路径），不执行脚本；同名不同来源或不同工程得到不同 id，升级保留旧版本供历史任务核对。
      </p>

      {props.showAdd !== false && (
      <div className="settings-field">
        <span className="settings-field-label">导入来源</span>
        <div className="settings-account">
          <input
            className="settings-name-input"
            value={sourcePath}
            spellCheck={false}
            placeholder="/path/to/skill 目录、SKILL.md、skill.tar.gz 或 git 仓库"
            aria-label="技能导入路径"
            onChange={event => setSourcePath(event.target.value)}
          />
          <select
            className="settings-name-input"
            value={sourceKind}
            aria-label="技能来源类型"
            onChange={event => setSourceKind(event.target.value as typeof sourceKind)}
          >
            <option value="auto">自动判断</option>
            <option value="file">单文件</option>
            <option value="directory">目录</option>
            <option value="package">技能包</option>
            <option value="repository">仓库版本</option>
          </select>
        </div>
        <div className="settings-account">
          <select
            className="settings-name-input"
            value={scope}
            aria-label="技能作用域"
            onChange={event => {
              const next = event.target.value as 'user' | 'project';
              setScope(next);
              if (next === 'project' && !projectRoot) setProjectRoot(currentWorkspace);
            }}
          >
            <option value="user">用户级（所有工程可用）</option>
            <option value="project">项目级（只在指定工程可用）</option>
          </select>
          <button className="btn" type="button" disabled={busy === 'import'} onClick={() => void importSkill()}>
            {busy === 'import' ? '复制中…' : '复制导入'}
          </button>
        </div>
        {scope === 'project' && (
          <input
            className="settings-name-input"
            value={projectRoot}
            spellCheck={false}
            placeholder="工程根目录，例如 /Users/me/work/project"
            aria-label="项目级技能所属工程根目录"
            onChange={event => setProjectRoot(event.target.value)}
          />
        )}
        {(sourceKind === 'repository' || ref.trim()) && (
          <input
            className="settings-name-input"
            value={ref}
            spellCheck={false}
            placeholder="仓库版本：tag / branch / commit（留空用 HEAD）"
            aria-label="仓库导入版本"
            onChange={event => setRef(event.target.value)}
          />
        )}
        {note && <p className="settings-hint">{note}</p>}
        {error && <p className="settings-error">{error}</p>}
      </div>
      )}

      {preview && (
        <div className="settings-field">
          <span className="settings-field-label">
            预览：{preview.record.name} v{preview.record.current.version}
          </span>
          <p className="settings-muted">
            来源：{preview.record.sourcePath}
            {preview.record.sourceRef ? ` · ref ${preview.record.sourceRef}` : ''}
            {preview.record.sourceCommit ? ` · commit ${preview.record.sourceCommit.slice(0, 12)}` : ''}
            {preview.record.projectRoot ? ` · 工程 ${preview.record.projectRoot}` : ''}
          </p>
          <pre className="settings-muted">{preview.body}{preview.truncated ? '\n…（已截断）' : ''}</pre>
          <button className="btn ghost" type="button" onClick={() => setPreview(null)}>关闭预览</button>
        </div>
      )}

      {!props.formOnly && (visibleSkills.length === 0 ? (
        <p className="settings-muted">{skills.length === 0 ? '还没有导入技能。' : '没有匹配的技能。'}</p>
      ) : (
        <div className="settings-list">
          {visibleSkills.map(skill => (
            <div className={`capability-row${skill.enabled ? '' : ' off'}`} key={skill.id}>
              <button
                type="button"
                className="settings-switch"
                role="switch"
                aria-checked={skill.enabled}
                aria-label={`${skill.name}：${skill.enabled ? '已启用' : '已停用'}`}
                disabled={busy === skill.id}
                onClick={() => void run(
                  skill.id,
                  () => window.agentAPI.setSkillEnabled(skill.id, !skill.enabled),
                  skill.enabled ? '已停用；新任务不再加载这个技能。' : '已启用；新任务可以选用。'
                )}
              />
              <div className="capability-body">
                <div className="capability-head">
                  <b>{skill.name}</b>
                  <code>{skill.id}</code>
                  <span className="capability-permission">
                    {skill.scope === 'project' ? '项目级' : '用户级'} · {SOURCE_KIND_LABEL[skill.sourceKind] ?? skill.sourceKind} · {skill.current.version}
                  </span>
                </div>
                <p>{skill.description || '（没有描述）'}</p>
                <p className="settings-muted">
                  来源：{skill.sourcePath}
                  {skill.sourceRef ? ` · ref ${skill.sourceRef}` : ''}
                  {skill.sourceCommit ? ` · commit ${skill.sourceCommit.slice(0, 12)}` : ''}
                </p>
                {skill.projectRoot && <p className="settings-muted">所属工程：{skill.projectRoot}</p>}
                <p className="settings-muted">
                  版本：{skill.versions.map(item => item.version).join(' / ')} · 指纹 {skill.current.fingerprint.slice(0, 12)}
                </p>
                <p className={skill.current.references.ok ? 'settings-muted' : 'settings-error'}>
                  引用：{skill.current.references.ok
                    ? `${skill.current.files.length} 个文件，全部在技能目录内`
                    : skill.current.references.issues.map(issue => `${issue.raw}：${issue.reason}`).join('；')}
                </p>
                <details>
                  <summary className="settings-muted">查看文件与版本</summary>
                  <p className="settings-muted">当前副本：{skill.current.dir}</p>
                  <ul className="settings-muted">
                    {skill.current.files.map(file => (
                      <li key={file.path}>{file.path}（{file.bytes} 字节）</li>
                    ))}
                  </ul>
                </details>
                <div className="settings-account">
                  <button
                    className="btn secondary"
                    type="button"
                    disabled={busy === skill.id}
                    onClick={() => void openPreview(skill)}
                  >
                    预览正文
                  </button>
                  <button
                    className="btn ghost"
                    type="button"
                    disabled={busy === skill.id}
                    onClick={() => void run(skill.id, () => window.agentAPI.uninstallSkill(skill.id), '已卸载；历史任务仍保留版本记录，但副本不可用。')}
                  >
                    卸载
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

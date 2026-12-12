import React, { useEffect, useState } from 'react';
import { EXPERTISE_KIND_LABELS, type ExpertiseView } from '../../../shared/expertise';
import type { SkillRecord } from '../../../shared/skills';
import { ExternalPluginsSection } from './ExternalPluginsSection';
import { ImportedSkillsSection } from './ImportedSkillsSection';
import { McpSettingsSection } from './McpSettingsSection';
import { MemoryEnhancerSettings } from './MemoryEnhancerSettings';

export type PluginsTab = 'apps' | 'enhancers' | 'mcp' | 'skills';

const TABS: Array<{ id: PluginsTab; label: string }> = [
  { id: 'apps', label: '应用' },
  { id: 'enhancers', label: '增强插件' },
  { id: 'mcp', label: 'MCP' },
  { id: 'skills', label: '技能' }
];

const SEARCH_PLACEHOLDER: Record<PluginsTab, string> = {
  apps: '搜索应用',
  enhancers: '搜索增强插件',
  mcp: '搜索 MCP 服务器',
  skills: '搜索技能'
};

/**
 * 「插件」页：应用 / MCP / 技能 三个页签。
 *
 * 只做布局与过滤，数据仍由各段自己从主进程读：
 * - 应用：内置能力插件、声明式插件；
 * - MCP：MCP 服务器；
 * - 技能：专家与技能、导入的技能。
 * 计数取真实清单长度，不写死。
 */
export function PluginsPage(props: {
  initialTab?: PluginsTab;
  expertise: ExpertiseView[];
  expertiseBusy: string;
  expertiseNote: string;
  onToggleExpertise: (id: string, enabled: boolean) => void;
}) {
  const [tab, setTab] = useState<PluginsTab>(props.initialTab ?? 'apps');
  const [search, setSearch] = useState<Record<PluginsTab, string>>({
    apps: '',
    enhancers: '',
    mcp: '',
    skills: ''
  });
  const [addOpen, setAddOpen] = useState(false);
  const [browsedPath, setBrowsedPath] = useState('');
  const [counts, setCounts] = useState<Record<PluginsTab, number | null>>({
    apps: null,
    enhancers: null,
    mcp: null,
    skills: null
  });
  const [error, setError] = useState('');
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [skillBusy, setSkillBusy] = useState('');
  const [skillNote, setSkillNote] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [plugins, servers, skillList, enhancers] = await Promise.all([
          window.agentAPI.listPlugins(),
          window.agentAPI.listMcpServers(),
          window.agentAPI.listSkills(),
          window.agentAPI.memory.listEnhancers()
        ]);
        if (cancelled) return;
        setSkills(skillList);
        setCounts({
          apps: plugins.length,
          enhancers: enhancers.length,
          mcp: servers.length,
          skills: props.expertise.length + skillList.length
        });
        setError('');
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [tab, props.expertise.length, addOpen]);

  const browse = async () => {
    try {
      const dir = await window.agentAPI.chooseDirectory();
      if (dir) setBrowsedPath(dir);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runSkill = async (id: string, action: () => Promise<unknown>, message: string) => {
    setSkillBusy(id);
    setSkillNote('');
    setError('');
    try {
      await action();
      setSkillNote(message);
      setSkills(await window.agentAPI.listSkills());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSkillBusy('');
    }
  };

  const query = search[tab];

  const visibleSkills = skills.filter(skill =>
    matches(query, skill.id, skill.name, skill.description));

  return (
    <section className="settings-section plugin-page">
      <header className="plugin-page-head">
        <div>
          <h3>插件</h3>
          <p className="settings-lead plugin-subtitle">管理插件、技能和 MCP</p>
        </div>
        <div className="settings-account">
          {tab !== 'mcp' && (
            <button className="btn ghost" type="button" onClick={() => void browse()}>
              浏览目录
            </button>
          )}
          <button
            className="btn"
            type="button"
            aria-expanded={addOpen}
            onClick={() => setAddOpen(value => !value)}
          >
            添加
          </button>
        </div>
      </header>

      <div className="plugin-toolbar">
        <div className="plugin-tabs" role="tablist" aria-label="插件分类">
          {TABS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`plugin-tab${tab === item.id ? ' active' : ''}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
              <span className="plugin-tab-count">{counts[item.id] ?? '…'}</span>
            </button>
          ))}
        </div>
        <label className="plugin-search">
          <span aria-hidden>⌕</span>
          <input
            value={query}
            spellCheck={false}
            placeholder={SEARCH_PLACEHOLDER[tab]}
            aria-label={SEARCH_PLACEHOLDER[tab]}
            onChange={event => setSearch(prev => ({ ...prev, [tab]: event.target.value }))}
          />
        </label>
      </div>

      {error && <p className="settings-error">{error}</p>}

      {tab === 'apps' && (
        <div role="tabpanel" aria-label="应用">
          <ExternalPluginsSection search={query} suggestedPath={browsedPath} showAdd={addOpen} />
        </div>
      )}

      {tab === 'enhancers' && (
        <div role="tabpanel" aria-label="增强插件">
          <MemoryEnhancerSettings search={query} onOpenApps={() => setTab('apps')} />
        </div>
      )}

      {tab === 'mcp' && (
        <div role="tabpanel" aria-label="MCP">
          <McpSettingsSection search={query} showAdd={addOpen} />
        </div>
      )}

      {tab === 'skills' && (
        <div role="tabpanel" aria-label="技能">
          <div className="plugin-group">
            <h4 className="plugin-group-title">专家与技能</h4>
            {props.expertiseNote && <p className="settings-error">{props.expertiseNote}</p>}
            <div className="settings-list">
              {props.expertise
                .filter(item => matches(query, item.title, item.id, item.description))
                .map(item => (
                  <div className={`capability-row plugin-row${item.enabled ? '' : ' off'}`} key={item.id}>
                    <span className="plugin-row-icon" aria-hidden>❖</span>
                    <div className="capability-body">
                      <div className="capability-head">
                        <b>{item.title}</b>
                        <span className="plugin-row-scope">{item.source === 'user' ? '用户替换' : '个人'}</span>
                      </div>
                      <p className="plugin-row-desc">{item.description}</p>
                      <p className="plugin-row-meta">
                        {EXPERTISE_KIND_LABELS[item.kind]} · {item.version} · 正文 {item.chars} 字
                      </p>
                      {item.error && <p className="settings-error">{item.error}</p>}
                    </div>
                    <button
                      type="button"
                      className="settings-switch"
                      role="switch"
                      aria-checked={item.enabled}
                      aria-label={`${item.title}：${item.enabled ? '已启用' : '已停用'}`}
                      disabled={props.expertiseBusy === item.id}
                      onClick={() => props.onToggleExpertise(item.id, !item.enabled)}
                    />
                  </div>
                ))}
            </div>
            {props.expertise.filter(item => matches(query, item.title, item.id, item.description)).length === 0
              && visibleSkills.length === 0 && (
              <p className="settings-muted">没有匹配的技能。</p>
            )}
            {visibleSkills.map(skill => (
              <div className={`capability-row plugin-row${skill.enabled ? '' : ' off'}`} key={skill.id}>
                <span className="plugin-row-icon" aria-hidden>▦</span>
                <div className="capability-body">
                  <div className="capability-head">
                    <b>{skill.name}</b>
                    <span className="plugin-row-scope">
                      复制 · {skill.scope === 'project' ? '项目级' : '个人'} · {skill.current.version}
                    </span>
                  </div>
                  <p className="plugin-row-desc">{skill.description || '（没有描述）'}</p>
                  <details>
                    <summary className="settings-muted">详情</summary>
                    <p className="settings-muted">副本位置：{skill.current.dir}</p>
                    <p className="settings-muted">来源：{skill.sourcePath}</p>
                    {skill.projectRoot && <p className="settings-muted">所属工程：{skill.projectRoot}</p>}
                    <p className={skill.current.references.ok ? 'settings-muted' : 'settings-error'}>
                      引用：{skill.current.references.ok
                        ? `${skill.current.files.length} 个文件，全部在技能目录内`
                        : skill.current.references.issues.map(issue => `${issue.raw}：${issue.reason}`).join('；')}
                    </p>
                    <p className="settings-muted">版本：{skill.versions.map(item => item.version).join(' / ')}</p>
                    <button
                      className="btn ghost"
                      type="button"
                      disabled={skillBusy === skill.id}
                      onClick={() => void runSkill(skill.id, () => window.agentAPI.uninstallSkill(skill.id), '已卸载；历史任务记录保留。')}
                    >
                      卸载
                    </button>
                  </details>
                </div>
                <button
                  type="button"
                  className="settings-switch"
                  role="switch"
                  aria-checked={skill.enabled}
                  aria-label={`${skill.name}：${skill.enabled ? '已启用' : '已停用'}`}
                  disabled={skillBusy === skill.id}
                  onClick={() => void runSkill(
                    skill.id,
                    () => window.agentAPI.setSkillEnabled(skill.id, !skill.enabled),
                    skill.enabled ? '已停用；新任务不再加载这个技能。' : '已启用；新任务可以选用。'
                  )}
                />
              </div>
            ))}
            {skillNote && <p className="settings-hint">{skillNote}</p>}
          </div>
          <ImportedSkillsSection formOnly search={query} suggestedPath={browsedPath} showAdd={addOpen} />
        </div>
      )}
    </section>
  );
}

function matches(query: string, ...values: Array<string | undefined>): boolean {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  return values.some(value => (value ?? '').toLowerCase().includes(text));
}

import { useEffect, useMemo, useState } from 'react'
import type { Site, SiteType } from '@shared/types'
import { SITE_TYPE_LABEL, SITE_TYPE_TAG } from '@shared/siteLabels'
import { Switch } from '@/components/Switch'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'

const TYPE_ORDER: SiteType[] = ['netdisk_spider', 'js_spider', 't4', 3, 4, 'xml_cms', 1, 0, 2]

/** 会话内保留筛选条件 */
const savedSitesUi = {
  kw: '',
  typeFilter: 'all' as 'all' | SiteType,
  sourceFilter: 'all',
  onlyEnabled: false,
  hideTestFailuresAndEmpty: false
}

export function SiteManager(): JSX.Element {
  const sites = useApp((s) => s.sites)
  const setSiteEnabled = useApp((s) => s.setSiteEnabled)
  const setSitesEnabled = useApp((s) => s.setSitesEnabled)
  const refreshSites = useApp((s) => s.refreshSites)
  const notify = useApp((s) => s.notify)

  const [kw, setKw] = useState(() => savedSitesUi.kw)
  const [typeFilter, setTypeFilter] = useState<'all' | SiteType>(() => savedSitesUi.typeFilter)
  const [sourceFilter, setSourceFilter] = useState<string>(() => savedSitesUi.sourceFilter)
  const [onlyEnabled, setOnlyEnabled] = useState(() => savedSitesUi.onlyEnabled)
  const [hideTestFailuresAndEmpty, setHideTestFailuresAndEmpty] = useState(
    () => savedSitesUi.hideTestFailuresAndEmpty
  )
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [health, setHealth] = useState<Record<string, { ok: boolean; text: string }>>({})

  useEffect(() => {
    savedSitesUi.kw = kw
    savedSitesUi.typeFilter = typeFilter
    savedSitesUi.sourceFilter = sourceFilter
    savedSitesUi.onlyEnabled = onlyEnabled
    savedSitesUi.hideTestFailuresAndEmpty = hideTestFailuresAndEmpty
  }, [kw, typeFilter, sourceFilter, onlyEnabled, hideTestFailuresAndEmpty])

  const sourceNames = useMemo(
    () => Array.from(new Set(sites.map((s) => s.sourceName))).sort(),
    [sites]
  )

  const typeCounts = useMemo(() => {
    const map = new Map<SiteType, number>()
    for (const s of sites) map.set(s.type, (map.get(s.type) ?? 0) + 1)
    return map
  }, [sites])

  const filtered = useMemo(() => {
    const k = kw.trim().toLowerCase()
    return sites.filter((s) => {
      if (typeFilter !== 'all' && s.type !== typeFilter) return false
      if (sourceFilter !== 'all' && s.sourceName !== sourceFilter) return false
      if (onlyEnabled && !s.enabled) return false
      if (hideTestFailuresAndEmpty) {
        const lastTest = health[s.key]
        const passed = lastTest ? lastTest.ok : s.health === undefined || s.health >= 0
        const hasZeroItems = lastTest
          ? /\b0\s*条片单/.test(lastTest.text)
          : Boolean(s.healthEmpty)
        if (!passed || hasZeroItems) return false
      }
      if (!k) return true
      return (
        s.name.toLowerCase().includes(k) ||
        s.key.toLowerCase().includes(k) ||
        s.api.toLowerCase().includes(k)
      )
    })
  }, [sites, kw, typeFilter, sourceFilter, onlyEnabled, hideTestFailuresAndEmpty, health])

  async function test(site: Site): Promise<boolean> {
    setTesting((t) => ({ ...t, [site.key]: true }))
    try {
      const result = await window.api.sites.test(site.key)
      setHealth((h) => ({
        ...h,
        [site.key]: { ok: result.ok, text: result.ok ? `${result.ms}ms · ${result.message}` : result.message }
      }))
      if (!result.ok) notify(`${site.name}：${result.message}`, 'warn')
      return !result.ok || /\b0\s*条片单/.test(result.message)
    } catch (err) {
      const message = (err as Error).message || '测试失败'
      setHealth((h) => ({ ...h, [site.key]: { ok: false, text: message } }))
      notify(`${site.name}：${message}`, 'warn')
      return true
    } finally {
      setTesting((t) => {
        const next = { ...t }
        delete next[site.key]
        return next
      })
    }
  }

  async function testOneAndDisableInvalid(site: Site): Promise<void> {
    if (await test(site)) await setSiteEnabled(site.key, false)
  }

  async function testAllVisible(): Promise<void> {
    const targets = filtered.filter((s) => !s.unsupported && s.enabled)
    const failedKeys: string[] = []
    for (const site of targets) {
      if (await test(site)) failedKeys.push(site.key)
    }
    if (failedKeys.length) await setSitesEnabled(failedKeys, false)
    notify(`已测试 ${targets.length} 个站点，自动停用 ${failedKeys.length} 个失败或 0 条片单站点`, 'success')
  }

  const enabledKeys = filtered.filter((s) => s.enabled).map((s) => s.key)

  if (!sites.length) {
    return (
      <section className="setting-group site-manager-section" id="site-manager">
        <div className="section-head">
          <div className="section-title">线路 / 站点管理</div>
          <div className="section-more">配置源中解析出的全部站点</div>
        </div>
        <div className="panel">
          <EmptyState
            icon={<Icon name="layers" size={26} />}
            title="还没有任何影视源"
            desc="影视源来自你导入的配置。请先在上方添加订阅地址或本地配置文件。"
          />
        </div>
      </section>
    )
  }

  return (
    <section className="setting-group site-manager-section" id="site-manager">
      <div className="section-head">
        <div className="section-title">线路 / 站点管理</div>
        <div className="section-more site-manager-stats">
          <span>
            共 {sites.length} 个站点 · 已启用 {sites.filter((s) => s.enabled).length} 个 · 当前显示{' '}
            {filtered.length} 个
          </span>
          <button type="button" className="btn btn-sm" onClick={() => void refreshSites()}>
            <Icon name="refresh" size={13} /> 刷新列表
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void testAllVisible()}>
            <Icon name="check" size={13} /> 测试当前列表
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void setSitesEnabled(enabledKeys, false)}
            disabled={!enabledKeys.length}
          >
            全部禁用
          </button>
        </div>
      </div>

      <div className="filter-bar">
        <div className="search-box" style={{ width: 260 }}>
          <span className="search-icon">
            <Icon name="search" size={15} />
          </span>
          <input value={kw} placeholder="搜索站点名称 / key / 接口" onChange={(e) => setKw(e.target.value)} />
        </div>

        <div className="chips">
          <button
            type="button"
            className={`chip${typeFilter === 'all' ? ' active' : ''}`}
            onClick={() => setTypeFilter('all')}
          >
            全部类型 <span className="chip-count">{sites.length}</span>
          </button>
          {TYPE_ORDER.filter((t) => typeCounts.has(t)).map((t) => (
            <button
              key={t}
              type="button"
              className={`chip${typeFilter === t ? ' active' : ''}`}
              onClick={() => setTypeFilter(t)}
            >
              {SITE_TYPE_LABEL[t]} <span className="chip-count">{typeCounts.get(t)}</span>
            </button>
          ))}
        </div>

        <div className="grow" />

        {sourceNames.length > 1 ? (
          <select
            className="input"
            style={{ width: 170 }}
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
          >
            <option value="all">全部配置源</option>
            {sourceNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        ) : null}

        <button
          type="button"
          className={`chip${hideTestFailuresAndEmpty ? ' active' : ''}`}
          aria-pressed={hideTestFailuresAndEmpty}
          title="隐藏最近一次测试失败，或测试结果显示 0 条片单的站点"
          onClick={() => setHideTestFailuresAndEmpty((v) => !v)}
        >
          隐藏测试失败与 0 条片单
        </button>

        <button
          type="button"
          className={`chip${onlyEnabled ? ' active' : ''}`}
          aria-pressed={onlyEnabled}
          onClick={() => setOnlyEnabled((v) => !v)}
        >
          只看已启用
        </button>
      </div>

      <div className="panel">
        <div className="list">
          {filtered.map((site) => {
            const h = health[site.key]
            return (
              <div className={`list-row${site.enabled ? '' : ' is-muted'}`} key={site.key}>
                <Switch
                  checked={site.enabled}
                  disabled={Boolean(site.unsupported)}
                  onChange={(v) => void setSiteEnabled(site.key, v)}
                  title={site.unsupported ?? '启用 / 停用该站点'}
                />

                <div className="list-row-main">
                  <div className="list-row-title site-name">
                    <span className="truncate">{site.name}</span>
                    <span className={`tag ${SITE_TYPE_TAG[site.type]}`}>{SITE_TYPE_LABEL[site.type]}</span>
                    {site.searchable ? <span className="tag tag-outline">可搜索</span> : null}
                    {!site.searchable && !site.unsupported ? (
                      <span className="tag tag-outline">仅浏览</span>
                    ) : null}
                  </div>
                  <div className="list-row-sub truncate" title={`${site.key} · ${site.activeSite || site.sites?.[0] || site.api}`}>
                    {site.unsupported ? (
                      <span style={{ color: 'var(--warn)' }}>{site.unsupported}</span>
                    ) : site.sites?.length ? (
                      <span className="mono">
                        {site.activeSite || site.sites[0]}
                        {site.sites.length > 1 ? `（+${site.sites.length - 1} 备用域名）` : ''}
                      </span>
                    ) : (
                      <span className="mono">{site.api || '未配置接口'}</span>
                    )}
                  </div>
                </div>

                {h ? (
                  <span className="health" title={h.text}>
                    <span className={`dot ${h.ok ? 'ok' : 'bad'}`} />
                    {h.text.length > 26 ? `${h.text.slice(0, 26)}…` : h.text}
                  </span>
                ) : typeof site.health === 'number' ? (
                  <span className="health">
                    <span className={`dot ${site.health >= 0 ? 'ok' : 'bad'}`} />
                    {site.health >= 0 ? `${site.health}ms` : '失败'}
                  </span>
                ) : (
                  <span className="health">未测试</span>
                )}

                <div className="list-row-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(testing[site.key]) || Boolean(site.unsupported)}
                    onClick={() => void testOneAndDisableInvalid(site)}
                  >
                    {testing[site.key] ? <span className="spin" /> : null} 测试
                  </button>
                </div>
              </div>
            )
          })}

          {!filtered.length ? (
            <EmptyState icon={<Icon name="search" size={26} />} title="没有匹配的站点" desc="换个关键词或清空筛选条件试试。" />
          ) : null}
        </div>
      </div>
    </section>
  )
}

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { LiveFavorite, LiveResult, LiveSubscription } from '@shared/types'
import { Icon } from '@/components/icons'
import { Switch } from '@/components/Switch'
import { useApp } from '@/store/useApp'

interface SourceRow {
  id: string
  name: string
  note?: string
  kind: 'config' | 'subscription' | 'favorite'
  url: string
  channels: number
  error?: string
  enabled: boolean
  ownerName?: string
  subscription?: LiveSubscription
  favorite?: LiveFavorite
}

/**
 * 直播源管理（从直播页移到「设置 → 配置源」）：
 * 汇总配置源自带直播源、动态订阅与收藏直播源，支持搜索、启用/停用、刷新、收藏、
 * 改名/备注/刷新间隔、删除、恢复已删除源与添加动态订阅。
 */
export function LiveSourceManager(): JSX.Element {
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)

  const [live, setLive] = useState<LiveResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [subscriptions, setSubscriptions] = useState<LiveSubscription[]>([])
  const [favorites, setFavorites] = useState<LiveFavorite[]>([])
  const [showSearch, setShowSearch] = useState(false)
  const [sourceKw, setSourceKw] = useState('')
  const [refreshingId, setRefreshingId] = useState('')
  const [refreshAllBusy, setRefreshAllBusy] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [noteDraft, setNoteDraft] = useState('')
  const [intervalDraft, setIntervalDraft] = useState('60')
  const [savingEdit, setSavingEdit] = useState(false)
  const [subNameDraft, setSubNameDraft] = useState('')
  const [subUrlDraft, setSubUrlDraft] = useState('')
  const [subIntervalDraft, setSubIntervalDraft] = useState('60')
  const [addingSub, setAddingSub] = useState(false)

  const reload = useCallback(
    async (force = false): Promise<void> => {
      setLoading(true)
      try {
        const [res, subs, favs] = await Promise.all([
          window.api.live.load(force),
          window.api.live.subs.list(),
          window.api.live.favs.list()
        ])
        setLive(res)
        setSubscriptions(subs)
        setFavorites(favs)
      } catch (err) {
        notify(`读取直播源失败：${(err as Error).message}`, 'danger')
      } finally {
        setLoading(false)
      }
    },
    [notify]
  )

  useEffect(() => {
    void reload(false)
    const off1 = window.api.live.subs.onChanged(() => void reload(false))
    const off2 = window.api.live.favs.onChanged(() => void reload(false))
    return () => {
      off1()
      off2()
    }
  }, [reload])

  const rows = useMemo<SourceRow[]>(() => {
    const meta = settings?.liveSourceMeta ?? {}
    const configRows: SourceRow[] = (live?.sources ?? [])
      .filter((s) => s.kind !== 'subscription' && s.kind !== 'favorite')
      .map((s) => {
        const id = s.id || `config:${s.url}`
        return {
          id,
          name: meta[id]?.name || s.name,
          note: meta[id]?.note,
          kind: 'config',
          url: s.url,
          channels: s.channels,
          error: s.error,
          enabled: !s.disabled,
          ownerName: s.configSourceName
        }
      })
    const subRows: SourceRow[] = subscriptions.map((sub) => {
      const stat = (live?.sources ?? []).find((s) => s.subscriptionId === sub.id || s.url === sub.url)
      const id = `subscription:${sub.id}`
      return {
        id,
        name: meta[id]?.name || sub.name,
        note: meta[id]?.note,
        kind: 'subscription',
        url: sub.url,
        channels: stat?.channels ?? sub.channelCount ?? 0,
        error: stat?.error ?? sub.error,
        enabled: sub.enabled,
        subscription: sub
      }
    })
    const favoriteRows: SourceRow[] = favorites.map((fav) => ({
      id: `favorite:${fav.id}`,
      name: fav.name,
      note: fav.note,
      kind: 'favorite',
      url: fav.url,
      channels: fav.channels.length,
      enabled: true,
      favorite: fav
    }))
    return [...favoriteRows, ...configRows, ...subRows]
  }, [live, subscriptions, favorites, settings?.liveSourceMeta])

  const filteredRows = useMemo(() => {
    const word = sourceKw.trim().toLowerCase()
    if (!word) return rows
    return rows.filter(
      (r) =>
        r.name.toLowerCase().includes(word) ||
        (r.note ?? '').toLowerCase().includes(word) ||
        (r.ownerName ?? '').toLowerCase().includes(word) ||
        r.url.toLowerCase().includes(word)
    )
  }, [rows, sourceKw])

  const enabledCount = rows.filter((r) => r.enabled).length

  const toggleRow = async (row: SourceRow, next: boolean): Promise<void> => {
    try {
      if (row.kind === 'config') {
        const current = useApp.getState().settings?.liveDisabledSourceUrls ?? []
        const nextList = next ? current.filter((u) => u !== row.url) : [...new Set([...current, row.url])]
        await updateSettings({ liveDisabledSourceUrls: nextList })
      } else if (row.subscription) {
        await window.api.live.subs.update(row.subscription.id, { enabled: next })
      }
      await reload(true)
      notify(next ? `已启用直播源「${row.name}」` : `已停用直播源「${row.name}」`, 'success')
    } catch (err) {
      notify(`切换直播源失败：${(err as Error).message}`, 'danger')
    }
  }

  const refreshRow = async (row: SourceRow): Promise<void> => {
    setRefreshingId(row.id)
    try {
      if (row.kind === 'subscription' && row.subscription) {
        const sub = await window.api.live.subs.refresh(row.subscription.id)
        if (sub?.error) notify(`刷新「${row.name}」失败：${sub.error}`, 'warn')
        else notify(`「${row.name}」已刷新`, 'success')
      } else if (row.kind === 'favorite' && row.favorite) {
        await window.api.live.favs.refresh(row.favorite.id)
        notify(`已刷新收藏「${row.name}」`, 'success')
      } else {
        await window.api.live.load(true)
        notify(`已刷新直播源「${row.name}」`, 'success')
      }
      await reload(true)
    } catch (err) {
      notify(`刷新直播源失败：${(err as Error).message}`, 'danger')
    } finally {
      setRefreshingId('')
    }
  }

  const deleteRow = async (row: SourceRow): Promise<void> => {
    try {
      if (row.kind === 'config') {
        const current = useApp.getState().settings?.liveRemovedSourceUrls ?? []
        await updateSettings({ liveRemovedSourceUrls: [...new Set([...current, row.url])] })
      } else if (row.kind === 'subscription' && row.subscription) {
        await window.api.live.subs.remove(row.subscription.id)
      } else if (row.favorite) {
        await window.api.live.favs.remove(row.favorite.id)
      }
      await reload(true)
      notify(`已删除直播源「${row.name}」`, 'success')
    } catch (err) {
      notify(`删除直播源失败：${(err as Error).message}`, 'danger')
    }
  }

  const favoriteRow = async (row: SourceRow): Promise<void> => {
    const snap = (live?.sourceSnapshots ?? []).find((s) => s.id === row.id)
    const channels = snap?.channels ?? []
    if (!channels.length) {
      notify('这个直播源还没有可用的频道，暂时无法收藏', 'warn')
      return
    }
    try {
      await window.api.live.favs.add({
        name: row.name,
        ...(row.note ? { note: row.note } : {}),
        url: row.url,
        originKind: row.kind === 'subscription' ? 'subscription' : 'config',
        channels: channels.map((c) => ({
          name: c.name,
          url: c.url,
          group: c.group,
          ...(c.logo ? { logo: c.logo } : {})
        }))
      })
      await reload(true)
      notify(`已收藏「${row.name}」（${channels.length} 条线路）`, 'success')
    } catch (err) {
      notify(`收藏直播源失败：${(err as Error).message}`, 'danger')
    }
  }

  const startEdit = (row: SourceRow): void => {
    setEditingId(row.id)
    setNameDraft(row.name)
    setNoteDraft(row.note ?? '')
    setIntervalDraft(String(row.subscription?.refreshMinutes ?? 60))
  }

  const saveEdit = async (row: SourceRow): Promise<void> => {
    setSavingEdit(true)
    try {
      const name = nameDraft.trim()
      const note = noteDraft.trim()
      if (row.kind === 'favorite' && row.favorite) {
        await window.api.live.favs.update(row.favorite.id, { name: name || row.name, note })
      } else {
        const meta = { ...(useApp.getState().settings?.liveSourceMeta ?? {}) }
        meta[row.id] = { ...(name ? { name } : {}), ...(note ? { note } : {}) }
        await updateSettings({ liveSourceMeta: meta })
        if (row.kind === 'subscription' && row.subscription) {
          const patch: Partial<Pick<LiveSubscription, 'name' | 'refreshMinutes'>> = {
            refreshMinutes: Number(intervalDraft) || row.subscription.refreshMinutes
          }
          if (name) patch.name = name
          await window.api.live.subs.update(row.subscription.id, patch)
        }
      }
      setEditingId(null)
      await reload(true)
      notify(`已保存「${name || row.name}」的名称与备注`, 'success')
    } catch (err) {
      notify(`保存直播源信息失败：${(err as Error).message}`, 'danger')
    } finally {
      setSavingEdit(false)
    }
  }

  const restoreRemoved = async (): Promise<void> => {
    try {
      await updateSettings({ liveRemovedSourceUrls: [] })
      await reload(true)
      notify('已恢复此前删除的直播源，失效的源会再次自动清理', 'success')
    } catch (err) {
      notify(`恢复直播源失败：${(err as Error).message}`, 'danger')
    }
  }

  const refreshAllSubs = async (): Promise<void> => {
    setRefreshAllBusy(true)
    try {
      const list = await window.api.live.subs.refreshAll()
      const failed = list.filter((s) => s.error).length
      await reload(true)
      notify(
        failed ? `刷新完成：${list.length - failed} 个成功，${failed} 个失败` : `已刷新 ${list.length} 个动态订阅`,
        failed ? 'warn' : 'success'
      )
    } catch (err) {
      notify(`刷新动态订阅失败：${(err as Error).message}`, 'danger')
    } finally {
      setRefreshAllBusy(false)
    }
  }

  const addSubscription = async (): Promise<void> => {
    const url = subUrlDraft.trim()
    if (!/^https?:\/\//i.test(url)) {
      notify('请输入以 http:// 或 https:// 开头的动态 m3u / txt 地址', 'warn')
      return
    }
    const refreshMinutes = Number(subIntervalDraft)
    if (!Number.isInteger(refreshMinutes) || refreshMinutes < 1 || refreshMinutes > 1440) {
      notify('自动刷新间隔需为 1 到 1440 分钟', 'warn')
      return
    }
    setAddingSub(true)
    try {
      const sub = await window.api.live.subs.add({
        name: subNameDraft.trim() || undefined,
        url,
        refreshMinutes
      })
      setSubNameDraft('')
      setSubUrlDraft('')
      await reload(true)
      notify(
        sub.error ? `已添加「${sub.name}」，但暂时无法刷新：${sub.error}` : `已添加「${sub.name}」，解析到 ${sub.channelCount ?? 0} 个频道`,
        sub.error ? 'warn' : 'success'
      )
    } catch (err) {
      notify(`添加动态订阅失败：${(err as Error).message}`, 'danger')
    } finally {
      setAddingSub(false)
    }
  }

  const removedCount = settings?.liveRemovedSourceUrls?.length ?? 0

  return (
    <section className="setting-group live-manager-in-settings">
      <div className="section-head">
        <div className="section-title">直播源管理</div>
        <div className="section-more">
          已启用 {enabledCount} / {rows.length} 个源 · 已收藏 {favorites.length} 个
        </div>
      </div>
      <div className="panel" style={{ padding: 14 }}>
        <div className="live-source-tools" style={{ marginBottom: 10 }}>
          <button
            type="button"
            className={`btn btn-ghost btn-sm${showSearch ? ' is-on' : ''}`}
            onClick={() => setShowSearch((v) => !v)}
          >
            <Icon name="search" size={13} /> 搜索
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={refreshAllBusy || loading}
            onClick={() => void reload(true)}
          >
            {loading ? <span className="spin" /> : <Icon name="refresh" size={13} />} 重新拉取
          </button>
        </div>

        {showSearch ? (
          <div className="live-source-search" style={{ marginBottom: 10 }}>
            <div className="search-box">
              <span className="search-icon">
                <Icon name="search" size={14} />
              </span>
              <input
                placeholder="搜索直播源名称 / 备注 / 归属 / 地址"
                value={sourceKw}
                onChange={(e) => setSourceKw(e.target.value)}
              />
            </div>
          </div>
        ) : null}

        <div className="live-source-list">
          {filteredRows.map((row) => {
            const editing = editingId === row.id
            const busy = refreshingId === row.id
            return (
              <div
                className={`live-source-row${row.enabled ? '' : ' is-disabled'}${editing ? ' is-editing' : ''}`}
                key={row.id}
              >
                {editing ? (
                  <div className="live-source-editor" style={{ flex: 1 }}>
                    <div className="live-source-editor-fields">
                      <label className="live-source-editor-field">
                        <span>名称</span>
                        <input className="input" value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} />
                      </label>
                      <label className="live-source-editor-field">
                        <span>备注</span>
                        <input className="input" value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} />
                      </label>
                      {row.kind === 'subscription' ? (
                        <label className="live-subscription-interval">
                          <span>每</span>
                          <select
                            className="input"
                            value={intervalDraft}
                            onChange={(e) => setIntervalDraft(e.target.value)}
                          >
                            {[1, 5, 15, 30, 60, 120, 360, 720, 1440].map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                          <span>分钟刷新</span>
                        </label>
                      ) : null}
                    </div>
                    <div className="live-source-editor-actions">
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditingId(null)} disabled={savingEdit}>
                        取消
                      </button>
                      <button type="button" className="btn btn-primary btn-sm" disabled={savingEdit} onClick={() => void saveEdit(row)}>
                        {savingEdit ? <span className="spin" /> : <Icon name="check" size={13} />} 保存
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {row.kind !== 'favorite' ? (
                      <Switch
                        checked={row.enabled}
                        onChange={(next) => void toggleRow(row, next)}
                        title={row.enabled ? '停用此直播源' : '启用此直播源'}
                      />
                    ) : null}
                    <span className="live-source-main">
                      <span className="live-source-name truncate" title={row.name}>
                        {row.kind === 'favorite' ? <Icon name="star" size={12} /> : null}
                        {row.name}
                      </span>
                      <span className="live-source-meta">
                        <span className="tag tag-outline">
                          {row.kind === 'favorite'
                            ? '已收藏'
                            : row.kind === 'config'
                              ? `配置源${row.ownerName ? ` · ${row.ownerName}` : ''}`
                              : '动态订阅'}
                        </span>
                        {row.note ? (
                          <span className="live-source-note truncate" title={row.note}>
                            {row.note}
                          </span>
                        ) : null}
                        <span className={`text-3 fs-12${row.error ? ' text-danger' : ''}`} title={row.error || undefined}>
                          {row.error ? `失败：${row.error}` : `${row.channels} 个频道`}
                        </span>
                        {row.subscription ? (
                          <span className="text-3 fs-12">
                            每 {row.subscription.refreshMinutes} 分钟
                            {row.subscription.lastAt ? ` · ${new Date(row.subscription.lastAt).toLocaleString()}` : ' · 尚未成功刷新'}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    <div className="live-source-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => void refreshRow(row)}
                        title="刷新此直播源"
                      >
                        {busy ? <span className="spin" /> : <Icon name="refresh" size={13} />}
                      </button>
                      {row.kind !== 'favorite' ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => void favoriteRow(row)}
                          title="收藏此直播源（频道快照独立保存）"
                        >
                          <Icon name="star" size={13} />
                        </button>
                      ) : null}
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => startEdit(row)} title="编辑名称与备注">
                        <Icon name="pencil" size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void deleteRow(row)}
                        title="删除此直播源"
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  </>
                )}
              </div>
            )
          })}
          {!rows.length && !loading ? (
            <div className="field-hint">还没有直播源。可在上方导入包含直播的配置源，或在下方添加动态订阅。</div>
          ) : null}
          {rows.length > 0 && !filteredRows.length ? <div className="field-hint">没有匹配的直播源。</div> : null}
        </div>

        {removedCount ? (
          <div className="live-source-footer" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void restoreRemoved()}
              title="重新拉取此前删除或失败自动清理的配置源直播源"
            >
              <Icon name="refresh" size={13} /> 恢复已删除的直播源（{removedCount}）
            </button>
          </div>
        ) : null}

        <div className="live-subscription-block" style={{ marginTop: 14 }}>
          <div className="live-subscription-head">
            <div>
              <div className="live-subscription-title">添加动态直播源订阅</div>
              <div className="text-3 fs-12">
                填写你自己的 m3u / txt 地址，可定时自动刷新；本软件不提供或内置任何直播源。
              </div>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={refreshAllBusy || !subscriptions.some((s) => s.enabled)}
              onClick={() => void refreshAllSubs()}
            >
              {refreshAllBusy ? <span className="spin" /> : <Icon name="refresh" size={13} />} 全部刷新
            </button>
          </div>
          <div className="live-subscription-form">
            <input
              className="input live-subscription-name"
              placeholder="名称（可选）"
              value={subNameDraft}
              onChange={(e) => setSubNameDraft(e.target.value)}
            />
            <input
              className="input grow"
              type="url"
              placeholder="粘贴你自己的 m3u / txt 订阅地址（http:// 或 https://）"
              value={subUrlDraft}
              onChange={(e) => setSubUrlDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addSubscription()
              }}
            />
            <label className="live-subscription-interval">
              <span>每</span>
              <input
                className="input"
                type="number"
                min={1}
                max={1440}
                step={1}
                value={subIntervalDraft}
                onChange={(e) => setSubIntervalDraft(e.target.value)}
              />
              <span>分钟</span>
            </label>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={addingSub || !subUrlDraft.trim()}
              onClick={() => void addSubscription()}
            >
              {addingSub ? <span className="spin" /> : <Icon name="plus" size={13} />} 添加订阅
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}

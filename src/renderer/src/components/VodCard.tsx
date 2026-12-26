import { Link } from 'react-router-dom'
import type { Vod } from '@shared/types'
import { Poster } from '@/components/Poster'
import { shortSiteName, siteColor } from '@/utils/siteStyle'

/**
 * 一张影片卡（爆米花风格）。
 * - overlay：首页 / 分类页，片名压在底部渐变上，左上角片源角标、左下角评分；
 * - search：搜索结果页，片源角标 + 海报左下角备注，片名在海报下方。
 */
export function VodCard({
  vod,
  variant = 'overlay',
  layout = 'poster'
}: {
  vod: Vod & { alternatives?: Vod[]; allSiteKeys?: string[] }
  variant?: 'overlay' | 'search'
  layout?: 'poster' | 'list'
}): JSX.Element {
  const target = { pathname: `/detail/${encodeURIComponent(vod.siteKey)}/${encodeURIComponent(vod.vod_id)}` }
  const altCount = vod.allSiteKeys?.length ?? 1
  const score = vod.vod_score && Number(vod.vod_score) > 0 ? Number(vod.vod_score).toFixed(1) : ''
  const sub = vod.vod_remarks || [vod.vod_year, vod.type_name].filter(Boolean).join(' · ')
  const badge = shortSiteName(vod.siteName)
  const listLayout = variant === 'overlay' && layout === 'list'

  return (
    <Link className={`vod-card ysc-card ysc-card-${variant}${listLayout ? ' ysc-card-list' : ''}`} to={target} title={vod.vod_name}>
      <div className={`ysc-card-poster${listLayout ? ' ysc-card-list-poster' : ''}`}>
        <Poster src={vod.vod_pic} name={vod.vod_name} />
        <span className="ysc-badge" style={{ backgroundColor: siteColor(vod.siteKey) }}>
          {badge}
        </span>
        {altCount > 1 ? <span className="ysc-alt">{altCount} 个源</span> : null}
        {variant === 'overlay' && !listLayout ? (
          <>
            <div className="ysc-card-shade" />
            {score ? <span className="ysc-score">{score}</span> : null}
            <div className="ysc-card-caption">
              <div className="ysc-card-name">{vod.vod_name}</div>
              {sub ? <div className="ysc-card-sub">{sub}</div> : null}
            </div>
          </>
        ) : variant === 'search' ? (
          <>
            <div className="ysc-card-shade-bottom" />
            {sub ? <span className="ysc-card-note">{sub}</span> : null}
          </>
        ) : null}
      </div>
      {listLayout ? (
        <div className="ysc-card-list-info">
          <div className="ysc-card-list-title">{vod.vod_name}</div>
          {sub ? <div className="ysc-card-list-sub">{sub}</div> : null}
          {score ? <div className="ysc-card-list-score">评分 {score}</div> : null}
        </div>
      ) : null}
      {variant === 'search' ? (
        <div className="ysc-card-below">
          <div className="ysc-card-name">{vod.vod_name}</div>
          {score ? <div className="ysc-card-sub">评分 {score}</div> : null}
        </div>
      ) : null}
    </Link>
  )
}

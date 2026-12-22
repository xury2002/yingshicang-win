import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAdFilteringPlaylistLoader,
  filterHlsPlaylist,
  toFilteredHlsTime,
  toOriginalHlsTime
} from '../src/renderer/src/utils/hlsAds.ts'

const BASE = 'https://video.example/episode/index.m3u8'
const DISC = '#EXT-X-DISCONTINUITY'
const GAP = '#EXT-X-GAP'
const KEY = '#EXT-X-KEY:METHOD=AES-128,URI="key"'
const MAP = '#EXT-X-MAP:URI="init.mp4"'
const makePlaylist = (...lines) => ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:21', ...lines, '#EXT-X-ENDLIST', ''].join('\n')

test('retains the original timeline and scoped tags for an encrypted or mapped playlist', async () => {
  const input = makePlaylist(
    '#EXTINF:4,', 'main1.ts', DISC, KEY, '#EXTINF:15,', '/adjump/ad1.ts',
    '#EXTINF:4,', GAP, '/ads/ad2.ts', DISC, MAP, '#EXTINF:4,', 'main2.ts'
  ).replaceAll('\n', '\r\n')
  const result = await filterHlsPlaylist(input, BASE, true)
  assert.deepEqual(result.cuts, [])
  assert.equal(result.adCount, 1)
  assert.equal(result.playlist, input.replace('/adjump/ad1.ts', GAP + '\r\n/adjump/ad1.ts'))
  assert.deepEqual(await filterHlsPlaylist(result.playlist, BASE, true), { ...result, adCount: 0 })
})

test('removes an ad duration and URL through the existing local HLS proxy', async () => {
  const proxy = 'http://127.0.0.1:10001/hls/' + 'a'.repeat(40)
  const ad = proxy + '/item?u=' + encodeURIComponent('https://video.example/ads/a.ts')
  const input = makePlaylist('#EXTINF:5,', 'main1.ts', DISC, '#EXTINF:16,', ad, DISC, '#EXTINF:5,', 'main2.ts')
  const result = await filterHlsPlaylist(input, proxy + '/index.m3u8', true)
  assert.equal(result.playlist, makePlaylist('#EXTINF:5,', 'main1.ts', DISC, '#EXTINF:5,', 'main2.ts'))
  assert.deepEqual(result.cuts, [{ start: 5, end: 21 }])
  assert.equal(result.adCount, 1)
})

test('removes lead and mid-roll ads and converts time across both boundaries', async () => {
  const input = makePlaylist(
    DISC, '#EXTINF:2,', '/ads/lead.ts',
    DISC, '#EXTINF:10,', 'main1.ts',
    DISC, '#EXTINF:4,', '/ads/mid.ts',
    DISC, '#EXTINF:20,', 'main2.ts'
  )
  const result = await filterHlsPlaylist(input, BASE, true)
  assert.equal(result.playlist, makePlaylist('#EXTINF:10,', 'main1.ts', DISC, '#EXTINF:20,', 'main2.ts'))
  assert.deepEqual(result.cuts, [{ start: 0, end: 2 }, { start: 12, end: 16 }])
  assert.equal(result.adCount, 2)
  assert.equal(toFilteredHlsTime(15, result.cuts), 10)
  assert.equal(toFilteredHlsTime(20, result.cuts), 14)
  assert.equal(toOriginalHlsTime(0, result.cuts), 2)
  assert.equal(toOriginalHlsTime(10, result.cuts), 16)
  assert.equal(toOriginalHlsTime(14, result.cuts), 20)
})

test('keeps a common time axis when the master playlist has multiple variants or alternate tracks', async () => {
  class TestLoader {
    load(context, _config, { onSuccess }) {
      onSuccess({ data: context.playlist, url: BASE }, {}, context)
    }
  }
  const variant = '#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvariant.m3u8'
  const media = makePlaylist('#EXTINF:5,', 'main1.ts', DISC, '#EXTINF:16,', '/ads/a.ts', DISC, '#EXTINF:5,', 'main2.ts')
  for (const master of [
    '#EXTM3U\n' + variant + '\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nlow.m3u8\n',
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="voice",URI="audio.m3u8"\n' + variant + '\n'
  ]) {
    const results = []
    const Loader = createAdFilteringPlaylistLoader(TestLoader, true, (cuts, adCount) => results.push({ cuts, adCount }))
    const load = (type, playlist) => new Promise((resolve) => {
      new Loader().load({ type, playlist, url: BASE }, {}, { onSuccess: ({ data }) => resolve(data) })
    })
    assert.equal(await load('manifest', master), master)
    assert.equal(await load('level', media), media.replace('/ads/a.ts', GAP + '\n/ads/a.ts'))
    assert.deepEqual(results, [{ cuts: [], adCount: 0 }, { cuts: [], adCount: 1 }])
  }
})

test('preserves short normal groups, mixed groups, and playlists without a VOD end', async () => {
  for (const input of [
    makePlaylist('#EXTINF:150,', 'main1.ts', DISC, '#EXTINF:5,', 'scene.ts', DISC, '#EXTINF:150,', 'main2.ts'),
    makePlaylist('#EXTINF:5,', 'main1.ts', DISC, '#EXTINF:5,', '/ads/a.ts', '#EXTINF:5,', 'scene.ts', DISC, '#EXTINF:5,', 'main2.ts'),
    makePlaylist('#EXTINF:5,', '/ads/main1.ts', DISC, '#EXTINF:5,', '/ads/main2.ts'),
    makePlaylist('#EXTINF:5,', '/ads/a.ts', DISC, '#EXTINF:5,', 'main.ts').replace('#EXT-X-ENDLIST\n', ''),
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvariant.m3u8\n'
  ]) {
    assert.deepEqual(await filterHlsPlaylist(input, BASE, true), { playlist: input, cuts: [], adCount: 0 })
  }
})

test('the FFZY duration pattern still requires a matching content fingerprint', async (t) => {
  const input = makePlaylist(
    '#EXTINF:150,', 'main1.ts', DISC,
    ...[4.866667, 3.333333, 5.6, 2.866667, 2.966667].flatMap((duration, i) => [
      '#EXTINF:' + duration + ',', 'unknown' + i + '.ts'
    ]),
    DISC, '#EXTINF:150,', 'main2.ts'
  )
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(65536)))
  const ffzyUrl = 'https://vip.ffzy-play6.com/vod/index.m3u8'
  assert.deepEqual(await filterHlsPlaylist(input, ffzyUrl, true), { playlist: input, cuts: [], adCount: 0 })
  assert.equal(fetchMock.mock.callCount(), 1)
  const [url, { headers }] = fetchMock.mock.calls[0].arguments
  assert.equal(url.pathname, '/vod/unknown0.ts')
  assert.equal(headers.Range, 'bytes=0-65535')
})

test('removes mid-roll truncated ad group inside a fixed-duration playlist with fake discontinuities', async () => {
  const segs = (count, prefix) =>
    Array.from({ length: count }, (_, i) => ['#EXTINF:2.000000,', `${prefix}${i}.ts`]).flat()
  const input = makePlaylist(
    ...segs(10, 'm1_'),
    DISC,
    ...segs(8, 'm2_'),
    DISC,
    DISC,
    ...segs(14, 'ad_'),
    '#EXTINF:1.280000,', 'ad_end.ts',
    DISC,
    ...segs(10, 'm3_'),
    '#EXTINF:1.640000,', 'm3_end.ts'
  )
  const result = await filterHlsPlaylist(input, BASE, true)
  assert.equal(result.adCount, 1)
  assert.deepEqual(result.cuts, [{ start: 36, end: 65.28 }])
  assert.equal(result.playlist.includes('ad_0.ts'), false)
  assert.equal(result.playlist.includes('ad_end.ts'), false)
  assert.equal(result.playlist.includes('m2_0.ts'), true)
  assert.equal(result.playlist.includes('m3_end.ts'), true)
})

test('removes lead and mid-roll foreign-directory ad groups even with KEY METHOD=NONE', async () => {
  const segs = (count, dir, dur = 3) =>
    Array.from({ length: count }, (_, i) => [`#EXTINF:${dur},`, `${dir}seg_${i}.ts`]).flat()
  const input = makePlaylist(
    '#EXT-X-KEY:METHOD=NONE',
    ...segs(4, '/20261009/AD_ID/hls/'),
    DISC,
    '#EXT-X-KEY:METHOD=NONE',
    ...segs(25, '/20261207/MAIN_ID/hls/', 5),
    DISC,
    '#EXT-X-KEY:METHOD=NONE',
    ...segs(4, '/20261009/AD_ID/hls/'),
    DISC,
    '#EXT-X-KEY:METHOD=NONE',
    ...segs(25, '/20261207/MAIN_ID/hls/', 5)
  )
  const result = await filterHlsPlaylist(input, 'https://example.com/20261207/MAIN_ID/hls/index.m3u8', true)
  assert.equal(result.adCount, 2)
  assert.deepEqual(result.cuts, [
    { start: 0, end: 12 },
    { start: 137, end: 149 }
  ])
  assert.equal(result.playlist.includes('/AD_ID/'), false)
  assert.equal(result.playlist.includes('/MAIN_ID/'), true)
})

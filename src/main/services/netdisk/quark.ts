import { createQuarkLikeProvider } from './quarkLike'

export const quarkProvider = createQuarkLikeProvider({
  id: 'quark',
  name: '夸克网盘',
  sharePattern: /https?:\/\/pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/i,
  driveBase: 'https://drive-pc.quark.cn/1/clouddrive',
  accountInfoUrl: 'https://pan.quark.cn/account/info',
  referer: 'https://pan.quark.cn/',
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.0.1 Chrome/100.0.4896.160 Electron/18.3.5.12-a038f7b798 Safari/537.36 Channel/pckk_other_ch',
  prParam: 'ucpro',
  casBase: 'https://uop.quark.cn',
  casMethod: 'GET',
  casReferer: 'https://pan.quark.cn/',
  casUserAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accountInfoExtraQs: '&fr=pc&platform=pc',
  qrClientId: '532',
  qrUrlBuilder: (token) =>
    `https://su.quark.cn/4_eMHBJ?token=${encodeURIComponent(token)}` +
    `&client_id=532&ssb=weblogin&uc_param_str=&uc_biz_str=S%3Acustom%7COPT%3ASAREA%400%7COPT%3AIMMERSIVE%401%7COPT%3ABACK_BTN_STYLE%400`
})

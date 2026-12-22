import { createQuarkLikeProvider } from './quarkLike'

export const ucProvider = createQuarkLikeProvider({
  id: 'uc',
  name: 'UC 网盘',
  sharePattern: /https?:\/\/drive\.uc\.cn\/s\/([a-zA-Z0-9]+)/i,
  driveBase: 'https://pc-api.uc.cn/1/clouddrive',
  accountInfoUrl: 'https://drive.uc.cn/account/info',
  referer: 'https://drive.uc.cn/',
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) uc-cloud-drive/1.8.7 Chrome/100.0.4896.160 Electron/18.3.5.16-b62cf9c50d Safari/537.36 Channel/ucpan_other_ch',
  prParam: 'UCBrowser',
  casBase: 'https://api.open.uc.cn',
  casMethod: 'POST',
  casReferer: 'https://broccoli.uc.cn/',
  accountInfoExtraQs: '',
  qrClientId: '381',
  qrUrlBuilder: (token) =>
    `https://su.uc.cn/1_n0ZCv?uc_param_str=dsdnfrpfbivesscpgimibtbmnijblauputogpintnwktprchmt&token=${encodeURIComponent(
      token
    )}&client_id=381&uc_biz_str=S%3Acustom%7CC%3Atitlebar_fix`
})

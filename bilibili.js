/**
 * Bilibili API 解析模块（WBI 签名 + 取流）
 */

const https = require('https');
const crypto = require('crypto');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

let wbiCache = { imgKey: '', subKey: '', ts: 0 };

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join('').slice(0, 32);
}

function encWbi(params, imgKey, subKey) {
  const mixinKey = getMixinKey(imgKey + subKey);
  const wts = Math.round(Date.now() / 1000);
  const chrFilter = /[!'()*]/g;
  const merged = { ...params, wts };

  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const value = String(merged[key]).replace(chrFilter, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');

  const wbiSign = md5(query + mixinKey);
  return `${query}&w_rid=${wbiSign}`;
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': UA,
          Referer: 'https://www.bilibili.com',
          ...headers,
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return httpGet(res.headers.location, headers).then(resolve).catch(reject);
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch (err) {
            reject(new Error('JSON 解析失败'));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy(new Error('请求超时'));
    });
  });
}

async function getWbiKeys() {
  const now = Date.now();
  if (wbiCache.imgKey && now - wbiCache.ts < 12 * 3600 * 1000) {
    return { imgKey: wbiCache.imgKey, subKey: wbiCache.subKey };
  }

  const data = await httpGet('https://api.bilibili.com/x/web-interface/nav');
  if (!data.data?.wbi_img?.img_url) {
    throw new Error(data.message || '获取 WBI 密钥失败');
  }

  const { img_url, sub_url } = data.data.wbi_img;
  const imgKey = img_url.split('/').pop().split('.')[0];
  const subKey = sub_url.split('/').pop().split('.')[0];
  wbiCache = { imgKey, subKey, ts: now };
  return { imgKey, subKey };
}

function extractBvid(url) {
  const match = url.match(/BV[\w]+/i);
  if (!match) throw new Error('无法识别 BV 号');
  return match[0];
}

function formatDuration(seconds) {
  if (!seconds) return '';
  const s = Math.floor(Number(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${sec}`;
}

function sanitizeFilename(name) {
  return (name || 'video')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

async function getVideoView(bvid) {
  const data = await httpGet(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
  if (data.code !== 0) throw new Error(data.message || '获取视频信息失败');
  return data.data;
}

async function getPlayInfo(bvid, cid) {
  const { imgKey, subKey } = await getWbiKeys();
  const params = {
    bvid,
    cid: String(cid),
    fnval: '4048',
    fnver: '0',
    fourk: '1',
    qn: '127',
  };
  const query = encWbi(params, imgKey, subKey);
  const data = await httpGet(`https://api.bilibili.com/x/player/playurl?${query}`);
  if (data.code !== 0) throw new Error(data.message || '获取播放地址失败');
  return data.data;
}

function pickStreams(playData) {
  const dash = playData?.dash;
  if (dash) {
    const video = [...(dash.video || [])].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
    const audio = [...(dash.audio || [])].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
    const videoUrl = video?.baseUrl || video?.base_url;
    const audioUrl = audio?.baseUrl || audio?.base_url;
    if (videoUrl) {
      return { type: 'dash', videoUrl, audioUrl: audioUrl || null, quality: video.id };
    }
  }

  const durl = playData?.durl;
  if (durl?.length) {
    return {
      type: 'durl',
      videoUrl: durl[0].url,
      audioUrl: null,
      quality: playData.quality,
    };
  }

  throw new Error('未找到可下载的视频流');
}

async function resolveVideoInfo(url) {
  const bvid = extractBvid(url);
  const view = await getVideoView(bvid);
  const pages = view.pages?.length ? view.pages : [{ cid: view.cid, part: view.title, duration: view.duration, page: 1 }];

  const videos = pages.map((page) => ({
    id: `${bvid}_p${page.page}`,
    bvid,
    cid: page.cid,
    page: page.page,
    title: pages.length > 1 ? `${view.title} - P${page.page} ${page.part}` : view.title,
    url: pages.length > 1 ? `https://www.bilibili.com/video/${bvid}?p=${page.page}` : `https://www.bilibili.com/video/${bvid}`,
    thumbnail: view.pic?.replace('http://', 'https://'),
    duration: page.duration,
    durationText: formatDuration(page.duration),
    uploader: view.owner?.name || '',
    source: 'bilibili',
    isBilibili: true,
    isHls: false,
  }));

  return {
    platform: 'bilibili',
    isPlaylist: videos.length > 1,
    playlistTitle: view.title,
    videos,
  };
}

async function getDownloadStreams(bvid, cid) {
  const playData = await getPlayInfo(bvid, cid);
  return pickStreams(playData);
}

function downloadToFile(fileUrl, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    const file = require('fs').createWriteStream(destPath);
    https
      .get(
        fileUrl,
        {
          headers: {
            'User-Agent': UA,
            Referer: 'https://www.bilibili.com',
          },
        },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            file.close();
            require('fs').unlink(destPath, () => {});
            return downloadToFile(res.headers.location, destPath, onProgress).then(resolve).catch(reject);
          }
          if (res.statusCode !== 200) {
            file.close();
            require('fs').unlink(destPath, () => {});
            return reject(new Error(`下载失败 HTTP ${res.statusCode}`));
          }

          const total = parseInt(res.headers['content-length'] || '0', 10);
          let received = 0;

          res.on('data', (chunk) => {
            received += chunk.length;
            if (total > 0 && onProgress) {
              onProgress(Math.min(99, (received / total) * 100), `已下载 ${Math.round(received / 1024 / 1024 * 10) / 10} MB`);
            }
          });

          res.pipe(file);
          file.on('finish', () => {
            file.close();
            resolve(destPath);
          });
        }
      )
      .on('error', reject);
  });
}

module.exports = {
  isBilibiliUrl: (url) => /(?:bilibili\.com|b23\.tv)/i.test(url),
  extractBvid,
  resolveVideoInfo,
  getDownloadStreams,
  downloadToFile,
  sanitizeFilename,
  formatDuration,
};

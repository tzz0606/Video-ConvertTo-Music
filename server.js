/**
 * 视频抓取下载本地服务
 * B站: 原生 API + WBI 签名
 * 其他: yt-dlp（可选）
 * 运行: node server.js
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { URL } = require('url');
const bilibili = require('./bilibili');

const APP_DIR = __dirname;
const DOWNLOAD_DIR = path.join(APP_DIR, 'downloads');
const PORT = 8765;
const YTDLP_BIN = path.join(APP_DIR, 'yt-dlp.exe');

if (!fs.existsSync(DOWNLOAD_DIR)) fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

const tasks = new Map();

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

function sendFile(res, filepath, filename) {
  const stat = fs.statSync(filepath);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Content-Length': stat.size,
    'Access-Control-Allow-Origin': '*',
  });
  fs.createReadStream(filepath).pipe(res);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}'));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = url.startsWith('https') ? https.get : http.get;
    get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlinkSync(dest);
        return downloadFile(res.headers.location, dest).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        file.close();
        fs.unlinkSync(dest);
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(); });
    }).on('error', reject);
  });
}

async function ensureYtDlp() {
  if (fs.existsSync(YTDLP_BIN)) return YTDLP_BIN;
  console.log('下载 yt-dlp.exe（用于非 B 站链接）...');
  await downloadFile('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', YTDLP_BIN);
  return YTDLP_BIN;
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP_BIN, args, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

function hasFfmpeg() {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-version'], (err) => resolve(!err));
  });
}

function mergeWithFfmpeg(videoPath, audioPath, outputPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-i', videoPath, '-i', audioPath,
      '-c', 'copy', outputPath,
    ], { stdio: 'ignore' });

    proc.on('close', (code) => {
      if (code === 0) resolve(outputPath);
      else reject(new Error('ffmpeg 合并失败，请安装 ffmpeg'));
    });
    proc.on('error', () => reject(new Error('未找到 ffmpeg，无法合并音视频')));
  });
}

async function downloadBilibili(taskId, url) {
  const task = tasks.get(taskId);
  task.message = '解析 B 站视频...';

  const bvid = bilibili.extractBvid(url);
  let cid;
  const pageMatch = url.match(/[?&]p=(\d+)/);
  const view = await bilibili.resolveVideoInfo(url);

  if (pageMatch) {
    const pageNum = parseInt(pageMatch[1], 10);
    const page = view.videos.find((v) => v.page === pageNum) || view.videos[pageNum - 1];
    cid = page?.cid;
  } else if (view.videos.length === 1) {
    cid = view.videos[0].cid;
  } else {
    cid = view.videos[0].cid;
  }

  if (!cid) throw new Error('无法获取分 P 信息');

  task.message = '获取视频流地址...';
  const streams = await bilibili.getDownloadStreams(bvid, cid);
  const title = view.videos.find((v) => v.cid === cid)?.title || view.playlistTitle || bvid;
  const safeName = bilibili.sanitizeFilename(title);
  const basePath = path.join(DOWNLOAD_DIR, `${taskId}_${safeName}`);

  const onProgress = (pct, msg) => {
    task.progress = Math.round(pct);
    task.message = msg;
  };

  if (streams.type === 'dash' && streams.audioUrl) {
    const videoTmp = `${basePath}.video.m4s`;
    const audioTmp = `${basePath}.audio.m4s`;
    const output = `${basePath}.mp4`;

    task.message = '下载视频轨...';
    await bilibili.downloadToFile(streams.videoUrl, videoTmp, (pct, msg) => {
      onProgress(pct * 0.7, msg);
    });

    task.message = '下载音频轨...';
    await bilibili.downloadToFile(streams.audioUrl, audioTmp, (pct, msg) => {
      onProgress(70 + pct * 0.2, msg);
    });

    task.message = '合并音视频...';
    onProgress(92, '合并音视频...');

    const ffmpegOk = await hasFfmpeg();
    if (ffmpegOk) {
      await mergeWithFfmpeg(videoTmp, audioTmp, output);
      fs.unlinkSync(videoTmp);
      fs.unlinkSync(audioTmp);
    } else {
      fs.renameSync(videoTmp, output);
      fs.unlinkSync(audioTmp);
      task.message = '已保存视频（无 ffmpeg，未合并音频轨）';
    }

    task.status = 'done';
    task.progress = 100;
    task.filename = path.basename(output);
    task.filepath = output;
    task.filesize = fs.statSync(output).size;
    return;
  }

  const ext = streams.type === 'durl' ? '.flv' : '.mp4';
  const output = `${basePath}${ext}`;
  task.message = '下载视频...';
  await bilibili.downloadToFile(streams.videoUrl, output, onProgress);

  task.status = 'done';
  task.progress = 100;
  task.message = '下载完成';
  task.filename = path.basename(output);
  task.filepath = output;
  task.filesize = fs.statSync(output).size;
}

function runYtDlpDownload(taskId, url) {
  const task = tasks.get(taskId);
  const outTemplate = path.join(DOWNLOAD_DIR, `${taskId}_%(title).200B.%(ext)s`);

  ensureYtDlp().then(() => {
    const proc = spawn(YTDLP_BIN, [
      url,
      '-f', 'bv*+ba/b',
      '--merge-output-format', 'mp4',
      '--referer', 'https://www.bilibili.com',
      '-o', outTemplate,
      '--newline',
      '--no-warnings',
    ]);

    proc.stdout.on('data', (chunk) => {
      const match = chunk.toString().match(/(\d+(?:\.\d+)?)%/);
      if (match) {
        task.progress = parseFloat(match[1]);
        task.message = `下载中 ${match[1]}%`;
      }
    });

    proc.stderr.on('data', (chunk) => {
      const match = chunk.toString().match(/(\d+(?:\.\d+)?)%/);
      if (match) {
        task.progress = parseFloat(match[1]);
        task.message = `下载中 ${match[1]}%`;
      }
    });

    proc.on('close', (code) => {
      if (task.status === 'error') return;
      if (code !== 0) {
        task.status = 'error';
        task.error = `yt-dlp 退出码 ${code}`;
        return;
      }
      const files = fs.readdirSync(DOWNLOAD_DIR).filter((f) => f.startsWith(`${taskId}_`));
      if (!files.length) {
        task.status = 'error';
        task.error = '未找到下载文件';
        return;
      }
      const filename = files[0];
      const filepath = path.join(DOWNLOAD_DIR, filename);
      task.status = 'done';
      task.progress = 100;
      task.message = '下载完成';
      task.filename = filename;
      task.filepath = filepath;
      task.filesize = fs.statSync(filepath).size;
    });
  }).catch((err) => {
    task.status = 'error';
    task.error = err.message;
  });
}

function runDownload(taskId, url) {
  const task = tasks.get(taskId);

  if (bilibili.isBilibiliUrl(url)) {
    downloadBilibili(taskId, url).catch((err) => {
      task.status = 'error';
      task.error = err.message;
      task.message = '下载失败';
    });
  } else {
    runYtDlpDownload(taskId, url);
  }
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = parsed.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    return res.end();
  }

  if (pathname === '/' && req.method === 'GET') {
    const html = fs.readFileSync(path.join(APP_DIR, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, downloads: DOWNLOAD_DIR, bilibili: true });
  }

  if (pathname === '/api/info' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const url = (body.url || '').trim();
      if (!url) return sendJson(res, 400, { error: '缺少 url 参数' });

      if (bilibili.isBilibiliUrl(url)) {
        const info = await bilibili.resolveVideoInfo(url);
        return sendJson(res, 200, info);
      }

      await ensureYtDlp();
      const output = await runYtDlp([url, '--dump-single-json', '--no-warnings']);
      const data = JSON.parse(output);
      const entries = data._type === 'playlist' && data.entries ? data.entries.filter(Boolean) : [data];
      const videos = entries.map((e) => ({
        id: e.id,
        title: e.title || '未知标题',
        url: e.webpage_url || url,
        thumbnail: e.thumbnail,
        durationText: bilibili.formatDuration(e.duration),
        uploader: e.uploader || '',
        source: 'yt-dlp',
        isBilibili: false,
      }));

      return sendJson(res, 200, {
        platform: 'generic',
        isPlaylist: videos.length > 1,
        playlistTitle: data.title,
        videos,
      });
    } catch (err) {
      return sendJson(res, 500, { error: `解析失败: ${err.message}` });
    }
  }

  if (pathname === '/api/download' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const url = (body.url || '').trim();
      if (!url) return sendJson(res, 400, { error: '缺少 url 参数' });

      const taskId = Math.random().toString(36).slice(2, 14);
      tasks.set(taskId, {
        status: 'downloading',
        progress: 0,
        message: '准备下载...',
        url,
        filename: null,
        filepath: null,
        filesize: 0,
        error: null,
      });

      runDownload(taskId, url);
      return sendJson(res, 200, { taskId });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  const statusMatch = pathname.match(/^\/api\/download\/([^/]+)\/status$/);
  if (statusMatch && req.method === 'GET') {
    const task = tasks.get(statusMatch[1]);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    return sendJson(res, 200, task);
  }

  const fileMatch = pathname.match(/^\/api\/download\/([^/]+)\/file$/);
  if (fileMatch && req.method === 'GET') {
    const task = tasks.get(fileMatch[1]);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    if (task.status !== 'done') return sendJson(res, 400, { error: '文件尚未就绪' });
    if (!fs.existsSync(task.filepath)) return sendJson(res, 404, { error: '文件不存在' });
    return sendFile(res, task.filepath, task.filename);
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('='.repeat(50));
  console.log('  视频抓取下载器 - 本地服务');
  console.log('  支持 B 站原生解析 (WBI 签名)');
  console.log(`  浏览器打开: http://127.0.0.1:${PORT}`);
  console.log(`  下载目录: ${DOWNLOAD_DIR}`);
  console.log('='.repeat(50));
});

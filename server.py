"""
B站 / 通用视频下载本地服务
依赖: pip install -r requirements.txt
运行: python server.py
"""

import re
import threading
import uuid
from pathlib import Path

from flask import Flask, jsonify, request, send_file, send_from_directory
from flask_cors import CORS
import yt_dlp

APP_DIR = Path(__file__).parent
DOWNLOAD_DIR = APP_DIR / "downloads"
DOWNLOAD_DIR.mkdir(exist_ok=True)

app = Flask(__name__, static_folder=str(APP_DIR))
CORS(app)

BILIBILI_RE = re.compile(
    r"(?:https?://)?(?:www\.)?(?:bilibili\.com|b23\.tv|m\.bilibili\.com)",
    re.I,
)

tasks: dict[str, dict] = {}


def is_bilibili_url(url: str) -> bool:
    return bool(BILIBILI_RE.search(url))


def make_progress_hook(task_id: str):
    def hook(d):
        task = tasks.get(task_id)
        if not task:
            return
        if d["status"] == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            downloaded = d.get("downloaded_bytes") or 0
            if total > 0:
                task["progress"] = round(downloaded / total * 100, 1)
            task["message"] = d.get("_percent_str", "").strip() or "下载中..."
        elif d["status"] == "finished":
            task["progress"] = 99
            task["message"] = "正在合并音视频..."
        elif d["status"] == "error":
            task["status"] = "error"
            task["error"] = str(d.get("error", "下载失败"))

    return hook


def flatten_entries(info: dict) -> list[dict]:
    if info.get("_type") == "playlist" and info.get("entries"):
        items = []
        for entry in info["entries"]:
            if entry:
                items.append(entry)
        return items
    return [info]


def serialize_video(info: dict, page_url: str) -> dict:
    duration = info.get("duration")
    return {
        "id": info.get("id"),
        "title": info.get("title") or "未知标题",
        "url": info.get("webpage_url") or page_url,
        "thumbnail": info.get("thumbnail"),
        "duration": duration,
        "durationText": format_duration(duration),
        "uploader": info.get("uploader") or info.get("channel") or "",
        "source": "bilibili" if is_bilibili_url(page_url) else "yt-dlp",
    }


def format_duration(seconds) -> str:
    if not seconds:
        return ""
    seconds = int(seconds)
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def run_download(task_id: str, url: str):
    task = tasks[task_id]
    output_template = str(DOWNLOAD_DIR / f"{task_id}_%(title).200B.%(ext)s")

    ydl_opts = {
        "outtmpl": output_template,
        "quiet": True,
        "no_warnings": True,
        "merge_output_format": "mp4",
        "format": "bv*+ba/b",
        "progress_hooks": [make_progress_hook(task_id)],
        "noplaylist": False,
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            filepath = Path(ydl.prepare_filename(info))

        if not filepath.exists():
            candidates = list(DOWNLOAD_DIR.glob(f"{task_id}_*"))
            filepath = candidates[0] if candidates else filepath

        task["status"] = "done"
        task["progress"] = 100
        task["message"] = "下载完成"
        task["filename"] = filepath.name
        task["filepath"] = str(filepath)
        task["filesize"] = filepath.stat().st_size if filepath.exists() else 0
    except Exception as exc:
        task["status"] = "error"
        task["error"] = str(exc)
        task["message"] = "下载失败"


@app.route("/")
def index():
    return send_from_directory(APP_DIR, "index.html")


@app.route("/api/health")
def health():
    return jsonify({"ok": True, "downloads": str(DOWNLOAD_DIR)})


@app.route("/api/info", methods=["POST"])
def video_info():
    data = request.get_json(silent=True) or {}
    url = (data.get("url") or "").strip()
    if not url:
        return jsonify({"error": "缺少 url 参数"}), 400

    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": False,
        "noplaylist": False,
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:
        return jsonify({"error": f"解析失败: {exc}"}), 500

    entries = flatten_entries(info)
    videos = [serialize_video(entry, url) for entry in entries]
    is_bilibili = is_bilibili_url(url)

    return jsonify(
        {
            "platform": "bilibili" if is_bilibili else "generic",
            "isPlaylist": len(videos) > 1,
            "playlistTitle": info.get("title") if info.get("_type") == "playlist" else None,
            "videos": videos,
        }
    )


@app.route("/api/download", methods=["POST"])
def start_download():
    data = request.get_json(silent=True) or {}
    url = (data.get("url") or "").strip()
    if not url:
        return jsonify({"error": "缺少 url 参数"}), 400

    task_id = uuid.uuid4().hex[:12]
    tasks[task_id] = {
        "status": "downloading",
        "progress": 0,
        "message": "准备下载...",
        "url": url,
        "filename": None,
        "filepath": None,
        "filesize": 0,
        "error": None,
    }

    thread = threading.Thread(target=run_download, args=(task_id, url), daemon=True)
    thread.start()

    return jsonify({"taskId": task_id})


@app.route("/api/download/<task_id>/status")
def download_status(task_id: str):
    task = tasks.get(task_id)
    if not task:
        return jsonify({"error": "任务不存在"}), 404
    return jsonify(task)


@app.route("/api/download/<task_id>/file")
def download_file(task_id: str):
    task = tasks.get(task_id)
    if not task:
        return jsonify({"error": "任务不存在"}), 404
    if task.get("status") != "done":
        return jsonify({"error": "文件尚未就绪"}), 400

    filepath = Path(task["filepath"])
    if not filepath.exists():
        return jsonify({"error": "文件不存在"}), 404

    return send_file(
        filepath,
        as_attachment=True,
        download_name=task["filename"],
    )


if __name__ == "__main__":
    print("=" * 50)
    print("  视频抓取下载器 - 本地服务")
    print("  打开浏览器访问: http://127.0.0.1:8765")
    print("  下载目录:", DOWNLOAD_DIR)
    print("=" * 50)
    app.run(host="127.0.0.1", port=8765, debug=False, threaded=True)

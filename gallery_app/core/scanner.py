"""扫描与增量索引。

扫描只读不写：读文件头拿尺寸、读侧写文件拿提示词，不改动来源目录里的任何东西。
同一个文件的 mtime_ns 与大小都没变时直接跳过解析，630 张图的首扫在几秒内完成。
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Callable

from . import db
from . import nsfw as nsfw_mod
from . import sources, thumbs

ProgressFn = Callable[[dict[str, Any]], None]


def scan_source(
    conn,
    source: dict[str, Any],
    *,
    thumb_max_size: int = 320,
    progress: ProgressFn | None = None,
) -> dict[str, Any]:
    """扫描单个数据源，返回统计结果。"""
    source_id = int(source["id"])
    root = Path(source["root"])
    adapter = sources.get_adapter(str(source["adapter"]))
    known = db.existing_index(conn, source_id)

    result: dict[str, Any] = {
        "source": source["name"],
        "root": str(root),
        "seen": 0,
        "added": 0,
        "updated": 0,
        "skipped": 0,
        "errors": 0,
        "elapsed": 0.0,
    }
    started = time.time()

    if not root.is_dir():
        result["error"] = "目录不存在"
        result["elapsed"] = round(time.time() - started, 2)
        return result

    for path in adapter.iter_images(root):
        result["seen"] += 1
        try:
            st = path.stat()
        except OSError:
            result["errors"] += 1
            continue

        rel_path = path.relative_to(root).as_posix()
        prev = known.get(rel_path)
        if prev and prev[0] == int(st.st_mtime_ns) and prev[1] == int(st.st_size):
            result["skipped"] += 1
            continue

        try:
            record = adapter.parse(path, root)
        except Exception:  # noqa: BLE001 - 单个坏文件不该中断整次扫描
            result["errors"] += 1
            continue

        width, height = thumbs.probe_size(path)
        prompt = str(record.get("prompt") or "")
        nsfw_flag = 1 if nsfw_mod.judge(prompt) else 0
        nsfw_src = "rule" if nsfw_flag else "none"

        row = {
            "source_id": source_id,
            "rel_path": rel_path,
            "mtime_ns": int(record["mtime_ns"]),
            "size": int(record["size"]),
            "width": width,
            "height": height,
            "ext": path.suffix.lower().lstrip("."),
            "prompt": prompt,
            "model": record.get("model"),
            "steps": record.get("steps"),
            "scale": record.get("scale"),
            "seed": record.get("seed"),
            "sampler": record.get("sampler"),
            "transport": record.get("transport"),
            "extra_json": json.dumps(
                record.get("extra") or {}, ensure_ascii=False, default=str
            ),
            "nsfw": nsfw_flag,
            "nsfw_src": nsfw_src,
            "created_at": record.get("created_at") or time.time(),
        }
        try:
            db.upsert_image(conn, row)
        except Exception:  # noqa: BLE001
            result["errors"] += 1
            continue

        if prev:
            result["updated"] += 1
        else:
            result["added"] += 1

        if progress and result["seen"] % 50 == 0:
            progress(result)

    db.mark_source_scanned(conn, source_id)
    # 对账：磁盘上已消失的文件不该继续占着索引（否则列表出坏卡、stats 虚高）。
    try:
        result["pruned"] = db.prune_missing(conn, source_id, Path(source["root"]))
    except OSError:
        result["pruned"] = 0
    result["elapsed"] = round(time.time() - started, 2)
    return result


def collect_thumb_keys(
    conn, source_id: int, *, thumb_max_size: int = 320, limit: int | None = None
) -> list[tuple[int, str]]:
    """返回 [(image_id, thumb_key)]，供预热缓存用。"""
    sql = (
        "SELECT id, rel_path, mtime_ns, size FROM images "
        "WHERE source_id = ? AND deleted_at IS NULL"
    )
    params: list[Any] = [source_id]
    if limit:
        sql += " LIMIT ?"
        params.append(int(limit))
    rows = conn.execute(sql, params).fetchall()
    return [
        (int(r["id"]), thumbs.thumb_key(r["rel_path"], r["mtime_ns"], r["size"], thumb_max_size))
        for r in rows
    ]

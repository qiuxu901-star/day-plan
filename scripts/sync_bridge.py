#!/usr/bin/env python3
"""双向同步桥接器 —— 必须在用户 Mac 的 WorkBuddy 会话内运行。

为什么在 Mac：WorkBuddy 平台数据 API 靠桌面宿主 IPC 认证，服务器无法直连。
方向：
  下行 platform -> server : 拉平台全量快照 POST /api/sync/push（跳过 pending）
  回写 server -> platform : 读 /api/sync/pending，逐条写回平台，再 POST /api/sync/ack
裁决：平台为主真源；本地 pending 优先（防覆盖本地新写）；双改冲突记 sync_conflicts。

用法：
  python3 sync_bridge.py --mode full      # 全量下行 + 回写
  python3 sync_bridge.py --mode down      # 仅下行
  python3 sync_bridge.py --mode up        # 仅回写
  python3 sync_bridge.py --dry-run        # 只报告不落库
"""
import json
import os
import re
import sys
import argparse
import datetime
import pathlib
import subprocess
import urllib.request
import urllib.error

ROOT = pathlib.Path(__file__).resolve().parent
EXPORT = ROOT / "export"
CONFIG = pathlib.Path.home() / ".workbuddy" / "workboard" / "config.json"

_REQUIRED_SKILL_SCRIPTS = ("query_database_record.py", "batch_add_database_records.py")
_DEFAULT_SKILL_CANDIDATES = (
    pathlib.Path(
        "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/"
        "resources/plugins/workbuddy-builtin/skills/workbuddy-html/scripts/database"
    ),
    pathlib.Path(
        "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/"
        "resources/plugins/workbuddy-builtin/skills/library/database"
    ),
)


def _is_valid_skill_dir(d):
    p = pathlib.Path(d)
    return p.is_dir() and all((p / name).is_file() for name in _REQUIRED_SKILL_SCRIPTS)


def resolve_skill_dir(env_dir=None, candidates=None, search_roots=None):
    """自动探测 WorkBuddy 内置 database 脚本目录，避免客户端升级改目录名后同步静默断连。"""
    override = env_dir if env_dir is not None else os.environ.get("WB_SKILL_DIR", "").strip()
    if override and _is_valid_skill_dir(override):
        return pathlib.Path(override)

    cand_list = candidates if candidates is not None else _DEFAULT_SKILL_CANDIDATES
    for c in cand_list:
        if _is_valid_skill_dir(c):
            return pathlib.Path(c)

    roots = search_roots if search_roots is not None else (
        pathlib.Path("/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/resources/plugins"),
        pathlib.Path.home() / ".workbuddy" / "plugins" / "cache" / "workbuddy-builtin",
    )
    found = []
    for root in roots:
        root_p = pathlib.Path(root)
        if not root_p.is_dir():
            continue
        try:
            for hit in root_p.rglob("query_database_record.py"):
                parent = hit.parent
                if _is_valid_skill_dir(parent):
                    found.append((hit.stat().st_mtime, parent))
        except OSError:
            continue
    if found:
        found.sort(key=lambda x: x[0], reverse=True)
        return found[0][1]

    return _DEFAULT_SKILL_CANDIDATES[0]


def resolve_python_bin():
    """选择 Python >= 3.8 的解释器执行 WorkBuddy 新版脚本（新版脚本含 := 海象运算符，3.7 会报 SyntaxError）。"""
    if sys.version_info >= (3, 8) and sys.executable:
        return sys.executable
    for cand in (
        "/usr/bin/python3",
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
    ):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return sys.executable or "python3"


PYTHON_BIN = resolve_python_bin()
SKILL_DIR = resolve_skill_dir()


def get_skill_dir():
    """返回当前可用的脚本目录；若缓存目录已失效（如刚升级）则重新探测。"""
    global SKILL_DIR
    if not _is_valid_skill_dir(SKILL_DIR):
        SKILL_DIR = resolve_skill_dir()
    return SKILL_DIR

TABLES = {
    "task": "bxluDICB3pU5oFPbnX4IAl",
    "review": "AQ579PfPM4ahM3cAPQZVja",
    "milestone": "UQdz6a0OwZjymOgVNqXgRE",
    "time": "76VzPEVzq4WsgsVTVLoOZ7",
    "week": "m3kxJh6pHA7YRnIJoL9EjR",
    "log": "Hs1rMXbiT6UUstrSFLoz6T",
    "inbox": "0j8YUMJbgCi635FVgC6LjL",
    "subtask": "SP2n6UsLiB4GqA7GWUZeKW",
}
META_KEYS = {"record_id", "_id", "_created_at", "_updated_at", "_origin", "_sync_status", "_content_hash"}


def load_config(config_path=None):
    p = pathlib.Path(config_path) if config_path else CONFIG
    if not p.exists():
        raise SystemExit(f"缺少配置 {p}，需含 base_url 以及 password 或 api_key")
    cfg = json.loads(p.read_text(encoding="utf-8"))
    if not cfg.get("base_url") or not (cfg.get("password") or cfg.get("api_key")):
        raise SystemExit("config.json 必须含 base_url 以及 password（或 api_key）")
    return cfg


def _parse_cn_num(s):
    s = str(s or "").strip()
    if not s:
        return None
    if re.match(r"^\d+(?:\.\d+)?$", s):
        return float(s)
    if s == "半":
        return 0.5
    mp = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
          "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
    if "十" in s:
        parts = s.split("十")
        if len(parts) == 2:
            tens = 1 if parts[0] == "" else mp.get(parts[0])
            ones = 0 if parts[1] == "" else mp.get(parts[1])
            if tens is not None and ones is not None:
                return float(tens * 10 + ones)
    if s in mp:
        return float(mp[s])
    return None


def parse_duration_minutes(val):
    """将数值或中文时长（如 1小时30分 / 2.5小时 / 半小时 / 一个半小时 / 三十分钟）转为分钟数；无法解析返回 None。"""
    if val is None:
        return None
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return int(round(val))
    s = str(val).strip()
    if not s:
        return None
    if re.match(r"^\d+(?:\.\d+)?$", s):
        return int(round(float(s)))
    m = re.search(r"([一二两三四\d]+)\s*刻钟?", s)
    if m:
        k = _parse_cn_num(m.group(1))
        if k is not None:
            return int(round(k * 15))
    tok = r"(?:\d+(?:\.\d+)?|[一二两三四五六七八九十]+|半)"
    m = re.search(rf"({tok})\s*个?半\s*(?:小?时|h)", s, re.I)
    if m:
        h = _parse_cn_num(m.group(1))
        if h is not None:
            return int(round((h + 0.5) * 60))
    m = re.search(rf"({tok})\s*(?:个?小时|时|h)\s*半", s, re.I)
    if m:
        h = _parse_cn_num(m.group(1))
        if h is not None:
            return int(round((h + 0.5) * 60))
    m = re.search(rf"({tok})\s*(?:个?小时|时|h)\s*(?:零|又)?\s*({tok})\s*(?:分钟?|mins?|m)?", s, re.I)
    if m:
        h, mi = _parse_cn_num(m.group(1)), _parse_cn_num(m.group(2))
        if h is not None and mi is not None:
            return int(round(h * 60 + mi))
    m = re.search(rf"({tok})\s*(?:个?小时|时|hrs?|h)", s, re.I)
    if m:
        h = _parse_cn_num(m.group(1))
        if h is not None:
            return int(round(h * 60))
    m = re.search(rf"({tok})\s*(?:分钟?|mins?|m)", s, re.I)
    if m:
        mi = _parse_cn_num(m.group(1))
        if mi is not None:
            return int(round(mi))
    return None


def _parse_json_from_stdout(stdout):
    """从脚本输出中尽力提取结构化 JSON（兼容前面带日志行的输出）。"""
    raw = (stdout or "").strip()
    if not raw:
        return None
    dec = json.JSONDecoder()
    for idx, ch in enumerate(raw):
        if ch in "{[":
            try:
                obj, _ = dec.raw_decode(raw[idx:])
                return obj
            except Exception:
                continue
    return None


def _check_platform_response(stdout, stderr, returncode):
    """结构化检查平台脚本执行结果，避免把记录标题里的 'error' 误判为失败。"""
    if returncode != 0:
        raise RuntimeError(f"returncode={returncode}: {(stdout or '')[:200]} {(stderr or '')[:150]}")
    obj = _parse_json_from_stdout(stdout)
    if isinstance(obj, dict):
        if obj.get("ok") is False or obj.get("success") is False:
            raise RuntimeError(str(obj.get("error") or obj.get("message") or obj)[:260])
        if str(obj.get("status", "")).lower() in ("error", "failed"):
            raise RuntimeError(str(obj.get("error") or obj.get("message") or obj)[:260])
        if obj.get("error") or obj.get("errors"):
            err = obj.get("error") or obj.get("errors")
            raise RuntimeError(str(err)[:260])
        if isinstance(obj.get("failed"), list) and obj["failed"]:
            raise RuntimeError(str(obj["failed"])[:260])
        return obj
    if isinstance(obj, list):
        return obj
    # 非 JSON 文本输出：仅检查明确的错误前缀或 stderr
    low = (stdout or "").strip().lower()
    if low.startswith(("error:", "traceback", "exception:")) or "record not found" in low:
        raise RuntimeError((stdout or "")[:260])
    return None


def extract_platform_record_id(stdout, parsed=None):
    """从平台 add 脚本响应中提取新分配的真实 record_id。"""
    obj = parsed if parsed is not None else _parse_json_from_stdout(stdout)

    def _pick(d):
        if isinstance(d, str) and len(d) >= 6:
            return d
        if isinstance(d, dict):
            for k in ("record_id", "recordId", "_id", "id"):
                v = d.get(k)
                if isinstance(v, str) and v.strip():
                    return v.strip()
        return None

    if isinstance(obj, dict):
        rid = _pick(obj)
        if rid:
            return rid
        for list_key in ("records", "results", "items", "record_ids", "ids", "created"):
            arr = obj.get(list_key)
            if isinstance(arr, list) and arr:
                rid = _pick(arr[0])
                if rid:
                    return rid
        inner = obj.get("data")
        if isinstance(inner, dict):
            rid = _pick(inner)
            if rid:
                return rid
            for list_key in ("records", "results", "items", "record_ids", "ids"):
                arr = inner.get(list_key)
                if isinstance(arr, list) and arr:
                    rid = _pick(arr[0])
                    if rid:
                        return rid
        elif isinstance(inner, list) and inner:
            rid = _pick(inner[0])
            if rid:
                return rid
    elif isinstance(obj, list) and obj:
        rid = _pick(obj[0])
        if rid:
            return rid

    m = re.search(r'(?:record_id|recordId)["\']?\s*[:=]\s*["\']?([A-Za-z0-9_-]{8,64})', stdout or "")
    return m.group(1) if m else None


def refresh_token(cfg):
    """每次运行先登录换 token，避免 JWT 7 天过期导致同步静默停摆。"""
    password = cfg.get("password") or cfg.get("api_key")
    url = cfg["base_url"].rstrip("/") + "/api/auth/login"
    data = json.dumps({"password": password}).encode()
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        cfg["_token"] = json.loads(r.read().decode())["token"]
    return cfg["_token"]


def api(cfg, path, method="GET", body=None):
    url = cfg["base_url"].rstrip("/") + path
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg.get("_token", cfg.get("api_key", "")),
    })
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        detail = e.read().decode()[:300]
        raise RuntimeError(f"HTTP {e.code} {path}: {detail}")


def platform_query(dbid, page_size=200):
    """调平台脚本拉全量（宿主 IPC 认证）。"""
    rows, cursor = [], ""
    sdir = get_skill_dir()
    while True:
        args = [PYTHON_BIN, str(sdir / "query_database_record.py"),
                "--database-id", dbid, "--page-size", str(page_size)]
        if cursor:
            args += ["--start-cursor", cursor]
        p = subprocess.run(args, capture_output=True, text=True, timeout=180)
        raw = p.stdout.strip()
        i = raw.find("{")
        if i < 0:
            raise RuntimeError(f"平台查询失败 {dbid}: {raw[:200] or p.stderr[:200]}")
        data = json.loads(raw[i:])
        rows.extend(data.get("results", []))
        if not data.get("has_more"):
            break
        nxt = data.get("next_cursor")
        if not nxt or nxt == cursor:
            break
        cursor = nxt
    return rows


_SCHEMA_CACHE = {}


def field_types(dbid):
    """拉取字段类型映射：select/date 必须用对应 oneof，否则平台静默存空。"""
    if dbid in _SCHEMA_CACHE:
        return _SCHEMA_CACHE[dbid]
    sdir = get_skill_dir()
    p = subprocess.run(
        [PYTHON_BIN, str(sdir / "get_database_schema.py"),
         "--database-id", dbid], capture_output=True, text=True, timeout=120)
    raw = p.stdout.strip()
    i = raw.find("{")
    if i < 0:
        raise RuntimeError(f"取 schema 失败 {dbid}: {raw[:200]}")
    schema = json.loads(raw[i:])
    types = {f["name"]: f.get("type", "text")
             for f in schema.get("properties", [])}
    _SCHEMA_CACHE[dbid] = types
    return types


def wrap_oneof(payload, types):
    """按字段类型包装 PropertyValue；select/date/number 不可统一用 text。"""
    out = {}
    for k, v in payload.items():
        if k == "record_id" or v is None:
            continue
        t = types.get(k, "text")
        if t == "select":
            out[k] = {"select": str(v)}
        elif t == "date":
            out[k] = {"date": str(v)}
        elif t == "number":
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                out[k] = {"number": v}
            else:
                s = str(v).strip()
                if not s:
                    continue
                try:
                    out[k] = {"number": float(s)}
                except ValueError:
                    mins = parse_duration_minutes(s)
                    if mins is not None:
                        out[k] = {"number": mins}
                    # 无法转为数字的脏文本跳过，避免 float('') 崩溃卡队
        else:
            out[k] = {"text": str(v)}
    return out


def platform_write(dbid, op, rid, payload):
    """回写平台：add / update / delete。字段值按类型做 oneof 包装；add 返回平台真实 record_id。"""
    sdir = get_skill_dir()
    script = {"add": "batch_add_database_records.py",
              "update": "batch_update_database_records.py",
              "delete": "batch_delete_database_records.py"}[op]
    if op == "add":
        recs = [wrap_oneof(payload, field_types(dbid))]
        args = [PYTHON_BIN, str(sdir / script),
                "--database-id", dbid, "--records", json.dumps(recs, ensure_ascii=False)]
    elif op == "update":
        recs = [{"record_id": rid,
                 "properties": wrap_oneof(payload, field_types(dbid))}]
        args = [PYTHON_BIN, str(sdir / script),
                "--database-id", dbid, "--records", json.dumps(recs, ensure_ascii=False)]
    else:
        # 删除脚本要的是 --record-ids（ID 列表），不是 --records 对象数组
        args = [PYTHON_BIN, str(sdir / script),
                "--database-id", dbid, "--record-ids", json.dumps([rid], ensure_ascii=False)]
    p = subprocess.run(args, capture_output=True, text=True, timeout=180)
    try:
        parsed = _check_platform_response(p.stdout, p.stderr, p.returncode)
    except Exception as e:
        raise RuntimeError(f"平台回写失败 {op} {rid}: {e}")
    if op == "add":
        return extract_platform_record_id(p.stdout, parsed=parsed)
    return True


def fetch_all_live(cfg, table):
    """分页拉取服务端指定业务表全量记录，避免 500 条截断。"""
    items = []
    page = 1
    while True:
        r = api(cfg, f"/api/v1/{table}?page={page}&size=500")
        if isinstance(r, dict):
            batch = r.get("items", [])
            items.extend(batch)
            if not r.get("has_more") or not batch:
                break
            page = r.get("next_page") or (page + 1)
        elif isinstance(r, list):
            items.extend(r)
            break
        else:
            break
    return items


def down_sync(cfg, dry=False):
    """平台 -> 新库。拉平台全量快照推送（含下行删除对账；pending/failed 记录由服务端保护跳过）。"""
    result = {"pushed": {}, "errors": []}
    for table, dbid in TABLES.items():
        if table == "subtask":
            continue  # 平台表已失效
        try:
            rows = platform_query(dbid)
            if dry:
                result["pushed"][table] = len(rows)
                continue
            resp = api(cfg, "/api/sync/push", "POST",
                       {"table": table, "records": rows, "full_snapshot": True})
            result["pushed"][table] = resp
        except Exception as e:
            result["errors"].append(f"{table}: {e}")
    return result


def up_sync(cfg, dry=False):
    """新库 -> 平台。读 pending 逐条回写，add 成功后先 remap 再 ack；失败写回 /api/sync/fail。"""
    pending = api(cfg, "/api/sync/pending")
    result = {"total": len(pending), "written": 0, "acked": [], "remapped": [], "skipped": [], "errors": []}
    # 按需分页拉取全部有效表当前值（覆盖 milestone/log 等全部表，不再截断 500 条）
    live_cache = {}
    needed_tables = {it.get("table_name") for it in pending if it.get("op") in ("add", "update") and it.get("table_name") != "subtask"}
    for tb in needed_tables:
        if tb in TABLES:
            try:
                live_cache[tb] = fetch_all_live(cfg, tb)
            except Exception:
                pass

    id_remap_map = {}  # (table, old_id) -> new_id，保证同批后续 update/delete 使用新 ID
    for item in pending:
        table, op, rid = item["table_name"], item["op"], item["record_id"]
        if table == "subtask":
            # 平台 subtask 表已失效，跳过避免无意义报错
            result["skipped"].append(item["id"])
            continue
        rid = id_remap_map.get((table, rid), rid)
        dbid = TABLES.get(table)
        if not dbid:
            result["errors"].append(f"未知表 {table} id={item['id']}")
            continue
        try:
            payload = json.loads(item.get("payload") or "{}")
            # 回写时以本地库当前值为准，并保留用户显式清空（""）的字段
            if op in ("add", "update") and table in live_cache:
                cur = next((r for r in live_cache[table] if r.get("record_id") == rid), None)
                if cur:
                    if op == "add":
                        for k, v in cur.items():
                            if k in META_KEYS or v is None:
                                continue
                            payload[k] = v
                    else:
                        # update：对队列中声明修改的字段用库内最新值覆盖（允许 "" 同步清空）
                        for k in list(payload.keys()):
                            if k in META_KEYS:
                                continue
                            if k in cur:
                                payload[k] = "" if cur[k] is None else cur[k]
                        # 同时补齐库内其余非空业务字段（防旧快照缺关键列）
                        for k, v in cur.items():
                            if k in META_KEYS or k in payload:
                                continue
                            if v not in (None, ""):
                                payload[k] = v
            # 时长规范化：完整支持中文时长；无有效数值则删除该键，绝不传 "" 引发 float('') 崩溃
            if table == "time" and "时长" in payload:
                mins = parse_duration_minutes(payload.get("时长"))
                if mins is not None:
                    payload["时长"] = mins
                else:
                    payload.pop("时长", None)

            if not dry:
                write_res = platform_write(dbid, op, rid, payload)
                if op == "add" and isinstance(write_res, str) and write_res and write_res != rid:
                    api(cfg, "/api/sync/remap", "POST", {
                        "table": table, "old_id": rid, "new_id": write_res
                    })
                    id_remap_map[(table, rid)] = write_res
                    if table in live_cache:
                        for r in live_cache[table]:
                            if r.get("record_id") == rid:
                                r["record_id"] = write_res
                    result["remapped"].append({"table": table, "old_id": rid, "new_id": write_res})
                api(cfg, "/api/sync/ack", "POST", {"ids": [item["id"]]})
                result["acked"].append(item["id"])
            result["written"] += 1
        except Exception as e:
            msg = str(e)
            # 平台记录已不存在（之前删过但没ack）：更新/删除它无意义，视为完成并ack，避免永久卡队
            if op in ("update", "delete") and "record not found" in msg.lower():
                if not dry:
                    api(cfg, "/api/sync/ack", "POST", {"ids": [item["id"]]})
                    result["acked"].append(item["id"])
                continue
            if not dry:
                try:
                    api(cfg, "/api/sync/fail", "POST", {"id": item["id"], "error": msg[:500]})
                except Exception:
                    pass
            result["errors"].append(f"{table}/{op}/{rid}: {e}")
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["full", "down", "up"], default="full")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--retry-failed", action="store_true",
                    help="上行同步前先把 status=failed 的队列项重置为 pending 以便重试")
    args = ap.parse_args()

    cfg = load_config()
    try:
        refresh_token(cfg)
    except Exception as e:
        raise SystemExit(f"登录自托管 API 失败（检查 config.json 的 password）: {e}")
    out = {"at": datetime.datetime.now().isoformat(timespec="seconds"),
           "mode": args.mode, "dry": args.dry_run, "skill_dir": str(get_skill_dir())}
    if args.retry_failed and not args.dry_run:
        out["retry_failed"] = api(cfg, "/api/sync/retry-failed", "POST", {})
    if args.mode in ("full", "down"):
        out["down"] = down_sync(cfg, args.dry_run)
    if args.mode in ("full", "up"):
        out["up"] = up_sync(cfg, args.dry_run)

    logdir = ROOT / "sync_logs"
    if not logdir.exists():
        logdir.mkdir()
    logfile = logdir / (datetime.date.today().isoformat() + ".jsonl")
    with logfile.open("a", encoding="utf-8") as f:
        f.write(json.dumps(out, ensure_ascii=False) + "\n")
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

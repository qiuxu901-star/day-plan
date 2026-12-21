#!/usr/bin/env python3
"""sync_bridge.py 与 build_db.py 隔离单元测试（不触碰线上或外部目录）。"""
import importlib.util
import json
import pathlib
import sqlite3
import tempfile
import unittest
from unittest import mock

REPO = pathlib.Path(__file__).resolve().parent.parent


def load_module(name, file_path):
    spec = importlib.util.spec_from_file_location(name, str(file_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sb = load_module("sync_bridge", REPO / "scripts" / "sync_bridge.py")
bdb = load_module("build_db", REPO / "scripts" / "build_db.py")


class TestSyncBridge(unittest.TestCase):
    def test_load_config_compatible_with_example(self):
        """BUG-P1-07: deploy/sync-config.example.json 仅有 password 时可正常加载。"""
        example = REPO / "deploy" / "sync-config.example.json"
        cfg = sb.load_config(example)
        self.assertEqual(cfg["base_url"], "https://2566.online/workboard")
        self.assertIn("password", cfg)

        with tempfile.TemporaryDirectory() as td:
            p_key = pathlib.Path(td) / "k.json"
            p_key.write_text(json.dumps({"base_url": "https://x", "api_key": "k1"}), encoding="utf-8")
            self.assertEqual(sb.load_config(p_key)["api_key"], "k1")

            p_bad = pathlib.Path(td) / "bad.json"
            p_bad.write_text(json.dumps({"base_url": "https://x"}), encoding="utf-8")
            with self.assertRaises(SystemExit):
                sb.load_config(p_bad)

    def test_parse_duration_minutes(self):
        """BUG-P1-07: 中文复合/小数/口语时长解析正确，无法解析返回 None。"""
        self.assertEqual(sb.parse_duration_minutes("1小时30分"), 90)
        self.assertEqual(sb.parse_duration_minutes("2.5小时"), 150)
        self.assertEqual(sb.parse_duration_minutes("半小时"), 30)
        self.assertEqual(sb.parse_duration_minutes("一个半小时"), 90)
        self.assertEqual(sb.parse_duration_minutes("三十分钟"), 30)
        self.assertEqual(sb.parse_duration_minutes("大约半小时"), 30)
        self.assertEqual(sb.parse_duration_minutes(45), 45)
        self.assertIsNone(sb.parse_duration_minutes("无数字文本"))
        self.assertIsNone(sb.parse_duration_minutes(""))

    def test_wrap_oneof_skips_invalid_number_and_preserves_empty_text(self):
        """BUG-P1-07: number 字段遇到空/无效字符串不抛 ValueError；text 字段保留清空 ''。"""
        types = {"时长": "number", "备注": "text", "到期日": "date"}
        out = sb.wrap_oneof({"时长": "", "备注": "", "到期日": ""}, types)
        self.assertNotIn("时长", out)
        self.assertEqual(out["备注"], {"text": ""})
        self.assertEqual(out["到期日"], {"date": ""})

        out2 = sb.wrap_oneof({"时长": "半小时"}, types)
        self.assertEqual(out2["时长"], {"number": 30})

    def test_structured_error_detection_allows_error_word_in_title(self):
        """BUG-P1-07: 标题含 'error' 且平台回显成功 JSON 时绝不误判为失败。"""
        ok_stdout = json.dumps({
            "success": True,
            "records": [{"record_id": "plat_abc123456", "properties": {"任务名称": "修复 error 提示"}}]
        }, ensure_ascii=False)
        parsed = sb._check_platform_response(ok_stdout, "", 0)
        self.assertEqual(sb.extract_platform_record_id(ok_stdout, parsed=parsed), "plat_abc123456")

        fail_stdout = json.dumps({"success": False, "error": "permission denied"})
        with self.assertRaises(RuntimeError):
            sb._check_platform_response(fail_stdout, "", 0)

    def test_up_sync_remap_pagination_clear_field_and_fail_report(self):
        """BUG-P0-03 & BUG-P1-07: add 回填 remap + 分页拉全 + 清空字段 + 失败报 /api/sync/fail + 跳过 subtask。"""
        api_calls = []

        def fake_api(cfg, path, method="GET", body=None):
            api_calls.append((method, path, body))
            if path == "/api/sync/pending":
                return [
                    {"id": 1, "table_name": "task", "record_id": "local_t1", "op": "add",
                     "payload": json.dumps({"任务名称": "修复 error 提示"}, ensure_ascii=False)},
                    {"id": 2, "table_name": "task", "record_id": "local_t1", "op": "update",
                     "payload": json.dumps({"备注": ""}, ensure_ascii=False)},
                    {"id": 3, "table_name": "time", "record_id": "local_tm1", "op": "add",
                     "payload": json.dumps({"事项": "评审", "时长": "一个半小时"}, ensure_ascii=False)},
                    {"id": 4, "table_name": "milestone", "record_id": "local_m1", "op": "update",
                     "payload": json.dumps({"阶段名称": "阶段一"}, ensure_ascii=False)},
                    {"id": 5, "table_name": "subtask", "record_id": "local_sub1", "op": "add",
                     "payload": json.dumps({"子项名称": "子项"}, ensure_ascii=False)},
                ]
            if path.startswith("/api/v1/task?page=1"):
                return {"items": [{"record_id": "local_t1", "任务名称": "修复 error 提示", "备注": ""}], "has_more": True, "next_page": 2}
            if path.startswith("/api/v1/task?page=2"):
                return {"items": [{"record_id": "other_t2", "任务名称": "第2页任务"}], "has_more": False}
            if path.startswith("/api/v1/time?"):
                return {"items": [{"record_id": "local_tm1", "事项": "评审", "时长": "半小时"}], "has_more": False}
            if path.startswith("/api/v1/milestone?"):
                return {"items": [{"record_id": "local_m1", "阶段名称": "阶段一"}], "has_more": False}
            return {"ok": True}

        write_calls = []

        def fake_platform_write(dbid, op, rid, payload):
            write_calls.append((dbid, op, rid, dict(payload)))
            if op == "add" and rid == "local_t1":
                return "plat_t1_real"
            if op == "add" and rid == "local_tm1":
                return "plat_tm1_real"
            if rid == "local_m1":
                raise RuntimeError("simulated platform timeout")
            return True

        with mock.patch.object(sb, "api", side_effect=fake_api), \
             mock.patch.object(sb, "platform_write", side_effect=fake_platform_write):
            res = sb.up_sync({"base_url": "http://mock"})

        # 1) 验证分页拉全 task 第 2 页
        self.assertTrue(any(p.startswith("/api/v1/task?page=2") for _, p, _ in api_calls))
        # 2) 验证 task add 触发了 /api/sync/remap (local_t1 -> plat_t1_real)
        self.assertTrue(any(
            p == "/api/sync/remap" and b == {"table": "task", "old_id": "local_t1", "new_id": "plat_t1_real"}
            for _, p, b in api_calls
        ))
        # 3) 验证同批第 2 条 update 使用了 remap 后的 plat_t1_real，且保留清空字段 备注=""
        upd_call = [c for c in write_calls if c[1] == "update" and c[2] == "plat_t1_real"]
        self.assertEqual(len(upd_call), 1)
        self.assertEqual(upd_call[0][3].get("备注"), "")
        # 4) 验证 time 时长按 live_cache 的「半小时」归一为 30
        tm_call = [c for c in write_calls if c[2] == "local_tm1"]
        self.assertEqual(tm_call[0][3].get("时长"), 30)
        # 5) 验证 milestone 写入失败上报 /api/sync/fail
        self.assertTrue(any(
            p == "/api/sync/fail" and b["id"] == 4 and "simulated platform timeout" in b["error"]
            for _, p, b in api_calls
        ))
        # 6) 验证 subtask 被安全跳过
        self.assertEqual(res["skipped"], [5])
        self.assertEqual(res["acked"], [1, 2, 3])

    def test_resolve_skill_dir_fallback_and_down_sync_full_snapshot(self):
        """动态探测 WorkBuddy 升级后的脚本目录 + down_sync 传 full_snapshot=True。"""
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            new_db_dir = root / "workbuddy-html" / "scripts" / "database"
            new_db_dir.mkdir(parents=True)
            (new_db_dir / "query_database_record.py").write_text("# ok", encoding="utf-8")
            (new_db_dir / "batch_add_database_records.py").write_text("# ok", encoding="utf-8")
            missing = root / "library" / "database"
            resolved = sb.resolve_skill_dir(env_dir="", candidates=[missing], search_roots=[root])
            self.assertEqual(resolved, new_db_dir)

        push_bodies = []

        def fake_api(cfg, path, method="GET", body=None):
            if path == "/api/sync/push":
                push_bodies.append(body)
            return {"pushed": 1, "skipped_pending": 0, "pruned": 0}

        with mock.patch.object(sb, "platform_query", return_value=[{"record_id": "p1"}]), \
             mock.patch.object(sb, "api", side_effect=fake_api):
            sb.down_sync({"base_url": "http://mock"})

        self.assertEqual(len(push_bodies), 7)  # 8 表跳过 subtask
        self.assertTrue(all(b.get("full_snapshot") is True for b in push_bodies))


class TestBuildDbSubtask(unittest.TestCase):
    def test_build_db_creates_full_subtask_schema_when_platform_failed(self):
        """BUG-P0-02: build_db.py 遇到失效 subtask 表时建完整业务列与 field_meta。"""
        with tempfile.TemporaryDirectory() as td:
            conn = sqlite3.connect(pathlib.Path(td) / "test.db")
            bdb.create_meta_tables(conn)
            bdb.create_business_table(conn, "subtask", bdb.DEFAULT_SUBTASK_SCHEMA, [])
            bdb.store_field_meta(conn, "subtask", bdb.DEFAULT_SUBTASK_SCHEMA)
            col_names = [r[1] for r in conn.execute('PRAGMA table_info("subtask")').fetchall()]
            for col in ("子项名称", "状态", "优先级", "计划日", "到期日", "负责人", "排序", "备注", "父任务ID", "父任务名称", "_created_at", "_updated_at"):
                self.assertIn(col, col_names)
            meta_cnt = conn.execute("SELECT count(*) FROM field_meta WHERE table_name='subtask'").fetchone()[0]
            self.assertEqual(meta_cnt, 10)
            conn.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)

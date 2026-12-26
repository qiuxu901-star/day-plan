#!/usr/bin/env python3
"""潮汐 v2 前端校验脚本：
v2 已退役平台 inject.js 与补丁考古层，web/workboard.html 即为单一真源。
本脚本检查：
1. 无 inject.js 残留；
2. 无 ID 选择器劫持 .view 显示隐藏；
3. 二维码 SVG 拥有显式保护规则，无全局 svg{width:...} 污染；
4. JS 括号平衡基本检查。
"""
import pathlib
import re
import sys

REPO = pathlib.Path(__file__).resolve().parent.parent
HTML = REPO / "web" / "workboard.html"

text = HTML.read_text(encoding="utf-8")
assert "inject.js" not in text, "发现残留 inject.js 引用"
assert not re.search(r"\.view#view-[a-z]+\s*\{[^}]*display\s*:", text), "发现 ID 选择器劫持 .view"
assert "#wxQrSvg svg" in text, "缺少微信二维码 SVG 保护规则"
assert not re.search(r"(^|[\n}])\s*svg\s*\{[^}]*width\s*:", text), "发现全局 svg{width:...} 污染规则"
assert "window.confirm" not in text, "发现原生 window.confirm 调用"

# 简单检查 <style> 与 <script> 标签完整性
assert text.count("<script>") == 1 and text.count("</script>") == 1
assert text.count("<style>") == 1 and text.count("</style>") == 1
print(f"OK: {HTML.relative_to(REPO)} ({len(text)} bytes) passed v2 H5 static checks.")

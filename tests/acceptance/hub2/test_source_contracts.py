# -*- coding: utf-8 -*-
"""源码级契约：§2.4「禁止 safe_dump（可 grep 断言）」、BRIEF 需求 4 的硬编码收敛。

这些是 INTERFACE / BRIEF 明确点名"可 grep 断言"的项，不算读实现 —— 只做存在性检查。
"""
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
SKIP_DIRS = {".git", "node_modules", "__pycache__", "tests", ".devflow",
             "downloads", "dist", "build", "channels", "configs"}


def _iter_sources(*globs):
    for pat in globs:
        for p in REPO_ROOT.rglob(pat):
            if any(part in SKIP_DIRS for part in p.relative_to(REPO_ROOT).parts):
                continue
            if p.is_file():
                yield p


def _read(p):
    return p.read_text(encoding="utf-8", errors="ignore")


def test_门户代码里不出现safe_dump():
    """§2.4：禁止 `yaml.safe_dump` 出现在任何写路径 —— 一 dump 锚点和注释就没了。"""
    hits = [f"{p.relative_to(REPO_ROOT)}" for p in (REPO_ROOT / "moments").rglob("*.py")
            if "__pycache__" not in str(p) and "safe_dump" in _read(p)]
    assert hits == [], f"这些文件里有 safe_dump：{hits}"


@pytest.mark.parametrize("marker,why", [
    pytest.param("_BOT_PORTS", "web 的端口表", id="web端口表"),
    pytest.param("_BOT_NAMESPACES", "chat_history 的命名空间表", id="命名空间表"),
])
def test_python侧的bot表必须来自注册表(marker, why):
    """BRIEF 需求 4：5 处硬编码收敛为读同一配置源，加 bot 零代码改动。
    判据取"还留着这个名字的文件必须同时读注册表"，允许它变成派生出来的同名变量。"""
    bad = []
    for p in _iter_sources("*.py"):
        if p.name.startswith("bots_registry"):
            continue
        txt = _read(p)
        if marker in txt and "bots_registry" not in txt:
            bad.append(str(p.relative_to(REPO_ROOT)))
    assert bad == [], f"{why} 还是硬编码的（没读注册表）：{bad}"


def test_源码里不再散落chenlulu硬编码():
    """§13 A9：病灶是「bot名→namespace 映射表」散落，判据定为映射值 uuid 的
    出现位置 —— 只许在 bots_registry（唯一源）。注释/docstring/默认参数值里
    出现 chenlulu 名字不是病；映射表被复制到新文件时 uuid 必然跟着走，此判据照样红。"""
    legacy_uuid = "550e8400-e29b-41d4-a716-446655440001"
    allowed = {"bots_registry.py"}
    hits = []
    for p in _iter_sources("*.py", "*.ts", "*.sh", "*.ps1"):
        rel = str(p.relative_to(REPO_ROOT))
        if rel in allowed:
            continue
        if legacy_uuid in _read(p):
            hits.append(rel)
    assert hits == [], f"legacy 映射值散落到了唯一源之外：{hits}"

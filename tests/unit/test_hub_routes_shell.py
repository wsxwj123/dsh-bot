# -*- coding: utf-8 -*-
"""M1 空壳骨架的骨架级自测（PLAN §5 M1 / INTERFACE §2）。

只测 M1 自己的产出：各段路由都在、页面的关键元素、导航 include 各页一致。
8765 的门户首页、模型来源页和两个老页面已随 8765 下线，量它们的用例随之删除。

不起 17990（``moments.adapter_service``，那是 test_console_pages.py 与验收测试的地盘），
只把蓝图挂到一个裸 Flask app 上 —— 要验的正是蓝图和模板本身。
"""
import re
from pathlib import Path

import pytest
from flask import Flask

from moments.hub_routes import hub_bp

TEMPLATES = Path(__file__).resolve().parents[2] / "moments" / "templates"

# 四段均已实现，空壳清单与 501 用例已删（抽查 9）。各段契约见
# test_hub_routes_provider.py / test_hub_oauth.py / test_bots_client.py。


@pytest.fixture
def client():
    app = Flask(__name__, template_folder=str(TEMPLATES))
    app.register_blueprint(hub_bp)
    app.config["TESTING"] = True
    return app.test_client()


def page(client, path):
    r = client.get(path)
    assert r.status_code == 200, "%s 期望 200，实得 %s" % (path, r.status_code)
    return r.get_data(as_text=True)


def test_没有端点还停在501施工态(client):
    """501 不在 §7 错误码总表里 —— 它只该在"这段还没人填"时出现，四段都填完了就不该有。"""
    from moments import hub_routes
    assert "not_implemented" not in Path(hub_routes.__file__).read_text(encoding="utf-8")


def test_各段都在_每段至少一个端点(client):
    """第 2 段（provider CRUD）已随 8765 下线、只剩共用的锁与补偿，不再有端点。"""
    rules = {r.rule for r in client.application.url_map.iter_rules()}
    for seg in ("/hub/bots", "/hub/api/oauth/accounts", "/hub/api/bots"):
        assert seg in rules, "第 X 段缺端点：%s" % seg


@pytest.mark.parametrize("path", ["/hub/bots", "/hub/dsh-model"])
def test_各页都带同一条导航(client, path):
    """导航按新契约分组（INTERFACE-管理台UI §1），各页 include 的是同一份 _nav.html。
    17990 渲染时会把整条导航换成占位注释（test_console_pages.py），这里量的是模板本身。"""
    body = page(client, path)
    for href in ('href="/hub"', 'href="/hub/dsh-model"', 'href="/hub/bots"',
                 'href="/provider"', 'href="/"', 'href="/styles"'):
        assert href in body, "%s 的导航缺 %s" % (path, href)


def test_导航高亮各页不同(client):
    """nav_active 传错会让各页都高亮同一个 chip —— 这是 include 复用最容易出的错。"""
    marks = {p: page(client, p).count('class="chip on"')
             for p in ("/hub/dsh-model", "/hub/bots")}
    assert set(marks.values()) == {1}, "每页应恰好高亮一个导航项，实得 %s" % marks
    on = {p: re.search(r'<a [^>]*class="chip on"[^>]*>', page(client, p)).group(0)
          for p in marks}
    assert len(set(on.values())) == len(on), "两页高亮的是同一项：%s" % on


def test_bot状态页有重启入口与状态列(client):
    body = page(client, "/hub/bots")
    assert "重启" in body and 'id="restart-all"' in body
    for col in ("dispatcher", "phase", "排队"):
        assert col in body, "bot 状态表缺列 %s" % col


def test_回调端口表只此一份():
    """§4.2：端口不许在路由、文案、文档里各写一遍。原来显示端口的 hub_provider.html
    已随 8765 下线，这里只剩表本身的值。"""
    from moments import hub_routes
    assert hub_routes.OAUTH_CALLBACK_PORTS == {"codex": 1455, "antigravity": 51121}


def test_四段之间没有重名的顶层函数():
    """四段并行开发合到一个文件里，后定义的同名函数会**静默**顶掉前一个。

    真出过事：第 2 段与第 3 段各写了一个 `_compensate` / `_activate_lock`，
    合并后 provider activate 变 404，四段路由都没报错（第 2 段的端点后来随 8765 下线）。
    规矩：段内辅助带段前缀（`_oauth_*`），共用的放模块公共区且只此一份。
    """
    import ast
    import collections

    from moments import hub_routes

    src = Path(hub_routes.__file__).read_text(encoding="utf-8")
    names = [n.name for n in ast.parse(src).body
             if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    dup = [n for n, k in collections.Counter(names).items() if k > 1]
    assert dup == [], "hub_routes 顶层函数重名（后者顶掉前者）：%s" % dup


def test_请求体通则辅助三段共用而不是各段一份():
    """§0.1 是各段通用的通则，各段再造一个就是上一条要防的事故形状。

    直接验"用的是同一个"：第 3 段的 `_json_body` 源码里得引它，不能自己再写一遍
    isinstance 判断（原来一起量的第 2 段 `_validated` 已随 8765 下线）。
    """
    import inspect

    from moments import hub_routes

    assert callable(hub_routes._require_json_object)
    for fn in (hub_routes._json_body,):
        assert "_require_json_object" in inspect.getsource(fn), fn.__name__

# -*- coding: utf-8 -*-
"""从 test_pages.py 挪来的 /hub/bots 页面用例（宿主换成 17990 适配服务，带对的令牌）。

test_pages.py 其余用例量的是 8765 的门户 /hub、/hub/provider 与根路径 /，随 8765 下线删除；
这三条打的是页面名单里的 /hub/bots，断言与原用例逐字相同，只去掉了 8765 专有的路径参数。
"""
import pytest


def _html(client, path):
    r = client.get(path, headers={"Accept": "text/html"})
    assert r.status_code == 200, "%s 期望 200 HTML，实得 %s" % (path, r.status_code)
    return r.get_data(as_text=True)


@pytest.mark.parametrize("href", ["/hub/bots"])
def test_门户首页链接可达(client, href):
    assert client.get(href, headers={"Accept": "text/html"}).status_code == 200


def test_bot状态页有重启全部入口(client):
    body = _html(client, "/hub/bots")
    assert "重启" in body


@pytest.mark.parametrize("path", ["/hub/bots"])
def test_cliproxy挂掉时页面仍返回200(make_client, stub, path):
    """§2 末（[R4D] I1-3）：页面层与依赖进程解耦，禁止页面本身返回 503/500。"""
    c, _ = make_client()
    stub.set_down(True)
    r = c.get(path, headers={"Accept": "text/html"})
    assert r.status_code == 200, "%s 在 cliproxy 挂掉时返回了 %s" % (path, r.status_code)

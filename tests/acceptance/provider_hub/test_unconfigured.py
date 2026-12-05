# -*- coding: utf-8 -*-
"""§0.3 修订 3：cliproxy「压根没配」这一形态（区别于「装了没跑」）。

场景很真实：用户刚 git clone 就打开门户，还没跑 install。
铁律是页面与两个列表端点仍 200，写操作才 503 `cliproxy_unconfigured`。
"""
import pytest

from conftest import _Api

MISSING = {"CLIPROXY_PORT": None, "CLIPROXY_MGMT_KEY": None, "CLIPROXY_API_KEY": None}


def _unconfigured(make_client):
    return _Api(make_client(**MISSING)[0])


@pytest.mark.parametrize("path", ["/hub/bots"])
def test_没配时bots页面仍200(make_client, path):
    c, _ = make_client(**MISSING)
    r = c.get(path, headers={"Accept": "text/html"})
    assert r.status_code == 200, "%s 在未配置时返回 %s（§2 铁律）" % (path, r.status_code)


def test_没配时oauth账户列表200且给unconfigured警告(make_client):
    code, body = _unconfigured(make_client).get("/hub/api/oauth/accounts")
    assert code == 200
    assert body["accounts"] == []
    assert "cliproxy_unconfigured" in body["warnings"]


def test_没配时bot接口不受影响(make_client):
    code, body = _unconfigured(make_client).get("/hub/api/bots")
    assert code == 200, body
    assert isinstance(body["bots"], list)


def test_没配时写与自测端点全线503(make_client):
    """§0.3 表：其余 provider/oauth 的写与自测端点一律 cliproxy_unconfigured。"""
    a = _unconfigured(make_client)
    calls = [
        a.post("/hub/api/oauth/start", {"provider": "codex"}),
        a.post("/hub/api/oauth/submit", {"provider": "codex",
                                         "redirect_url": "http://localhost:1455/cb?code=x"}),
        a.delete("/hub/api/oauth/accounts/codex/deadbeef"),
        a.post("/hub/api/oauth/accounts/codex/deadbeef/activate"),
    ]
    bad = [(c, b) for c, b in calls
           if c != 503 or b.get("error") != "cliproxy_unconfigured"]
    assert bad == [], "这些端点没按 §0.3 回 503 cliproxy_unconfigured：%s" % bad


# ---------------- §0.3 回落：环境变量没有时直读 hub.env ----------------



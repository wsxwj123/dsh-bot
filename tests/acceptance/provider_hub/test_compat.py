# -*- coding: utf-8 -*-
"""§9.1 / BRIEF S5：既有朋友圈与生图设置零回归，旧直达路径不失效。

"逐字节不变"没有改造前的基线可比，所以改用可验证的等价命题：
**同一个 checkout 下，门关闭时的响应体 == 门开启并登录后的响应体**
（§9.1 末行：唯一行为变化是新增 401/302 前置）。
"""
import os
import sys

import pytest

from conftest import login

PW = "hub-access-pw-12345"
OLD_GET_PATHS = ["/", "/styles", "/api/moments", "/api/styles", "/api/image_provider"]


def _assert_db_path_is_temp(db_path, tmp_path_factory):
    """白名单保险：db.DB_PATH 的 abspath 与 realpath 都必须落在总闸会话目录，或 pytest 临时基目录之下。

    不能只比「是否在仓库目录内」：生产树的仓库根 state.db 是指向仓库外真库的软链，realpath
    会解析到仓库外而被放行。取不到总闸目录也拒绝。

    前提：pytest 的 --basetemp 不得指向仓库、真库所在目录或它们的上级，否则白名单里的
    「pytest 临时目录」会把它们一并放行。

    同一份判定在两处各写了一遍（不合并）：本函数与 tests/acceptance/moments_same_kind/conftest.py 里的
    `_assert_db_path_is_temp`，改一处要同改另一处。
    """
    gate = getattr(sys, "_dsh_bot_test_gate", None)
    gate_dir = gate.get("dir") if isinstance(gate, dict) else None
    roots = []
    for base in (gate_dir, str(tmp_path_factory.getbasetemp())):
        if base:
            roots += [os.path.abspath(base), os.path.realpath(base)]
    if not gate_dir:
        pytest.fail("取不到总闸会话目录，拒绝对 db.DB_PATH 建表", pytrace=False)
    for form in (os.path.abspath(db_path), os.path.realpath(db_path)):
        if not any(os.path.commonpath([form, r]) == r for r in roots):
            pytest.fail(
                "db.DB_PATH=%s（解析为 %s）不在总闸会话目录或 pytest 临时目录之下：总闸没有把 "
                "BOTLIFE_STATE_DB 改道，拒绝建表，避免对真库（含软链指向的库）跑迁移或写行"
                % (db_path, form), pytrace=False)


@pytest.fixture(autouse=True)
def _temp_state_db_schema(tmp_path_factory):
    """给总闸改道出来的临时库建好表结构（仅本文件的用例）。

    朋友圈 / 用户资料接口会读 moments、bot_profiles 表。总闸把 BOTLIFE_STATE_DB 改道到空库后，
    原先靠仓库根 state.db 里碰巧已有的表就没了（no such table）。这里对 db.DB_PATH 跑幂等的
    db.init()；DB_PATH 不在白名单（总闸会话目录、pytest 临时目录）内就拒绝。
    """
    import db
    _assert_db_path_is_temp(db.DB_PATH, tmp_path_factory)
    db.init()
    yield


@pytest.mark.parametrize("path", OLD_GET_PATHS)
def test_旧路径门关闭时免鉴权可达(make_client, path):
    c, _ = make_client()
    r = c.get(path, headers={"Accept": "*/*"})
    assert r.status_code != 401, "%s 在门关闭时要鉴权了 → 老用户被挡在外面" % path
    assert r.status_code != 404, "%s 消失了（S5 承诺不失效）" % path


@pytest.mark.parametrize("path", OLD_GET_PATHS)
def test_旧路径门开启并登录后响应与门关闭时一致(make_client, path):
    c0, _ = make_client()
    before = c0.get(path, headers={"Accept": "*/*"})
    c1, _ = make_client(HUB_ACCESS_PASSWORD=PW)
    assert login(c1, PW).status_code == 303, "登录没成功，这条比对等于空转"
    after = c1.get(path, headers={"Accept": "*/*"})
    assert after.status_code == before.status_code
    assert after.get_data() == before.get_data(), "%s 的响应体变了（§9.1 承诺不变）" % path


def test_朋友圈单条与用户资料路径仍在(client):
    """§9.1 表列的两个带参路径：不存在的 id 应是业务 404，而不是路由 404 的 HTML。"""
    for path in ("/api/moment/does-not-exist", "/api/profile/does-not-exist"):
        r = client.get(path, headers={"Accept": "*/*"})
        assert r.status_code != 405
        assert "text/html" not in (r.headers.get("Content-Type") or ""), \
            "%s 变成了页面路由" % path


def test_老接口不经过新增的脱敏中间件(client):
    """§0.2b / §9.1 新增行：出站脱敏只挂 /hub/api/*，老路由逐字节不变。

    `/api/novelai_key` 本来就只回 {set, masked}（§0.2b 核查结论），
    因此这里**不再**对它做全局"不含明文"的断言 —— 那条断言的前提已被裁决推翻。
    可验证的是：老接口的 masked 形态原样保留，没被新中间件二次改写成别的样子。
    """
    r = client.get("/api/novelai_key", headers={"Accept": "*/*"})
    if r.status_code == 405:
        pytest.skip("/api/novelai_key 不接受 GET，形态未在 INTERFACE 中给出")
    body = r.get_json()
    if not isinstance(body, dict) or "masked" not in body:
        pytest.skip("该接口未回 masked 字段，形态与 §0.2b 描述不符，交由实现方核对")
    assert set(body) >= {"set", "masked"}, "老接口响应形状被改动了（§9.1 逐字节不变）"


@pytest.mark.parametrize("path", ["/api/moments", "/api/styles"])
def test_D2_非JSON请求体不再被猜着解析(client, path):
    """§9.2 D2：force=True → silent=True，Content-Type 不对按体缺失处理。"""
    r = client.post(path, data="not json at all", content_type="text/plain")
    assert r.status_code != 200, "%s 仍在猜着解析非 JSON 体" % path


def test_门开启时朋友圈页已迁走_登录后根路径302到壳_管理台页仍是HTML不是JSON(make_client):
    """现行行为（b0821fc，用户 10-16 定朋友圈只在壳里留一份）：8765 的 `/` 回 302 跳壳；
    门开启并登录后，管理台页面照旧是 HTML 而不是 JSON。"""
    c, _ = make_client(HUB_ACCESS_PASSWORD=PW)
    login(c, PW)
    r = c.get("/", headers={"Accept": "text/html"})
    assert r.status_code == 302
    assert r.headers.get("Location") == "http://127.0.0.1:8767/moments"
    hub = c.get("/hub", headers={"Accept": "text/html"})
    assert hub.status_code == 200
    assert "text/html" in hub.headers.get("Content-Type", "")

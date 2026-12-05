# -*- coding: utf-8 -*-
"""§1 页面与入口、框架级错误形状（宿主是 17990 适配服务，8765 的口令门与导航已下线）。

黑盒依据：INTERFACE-hub2 §1、§0（通则表）。
"""
import pytest

pytestmark = pytest.mark.usefixtures("global_yml")


def test_参数页_返回200_HTML(client):
    r = client.get("/hub/params")
    assert r.status_code == 200
    assert "text/html" in r.headers.get("Content-Type", "")


def test_加bot页_返回200_HTML(client):
    r = client.get("/hub/addbot")
    assert r.status_code == 200
    assert "text/html" in r.headers.get("Content-Type", "")


def test_参数页_配置文件不存在时仍返回200(configs_dir, client):
    """§2 铁律：页面层与依赖解耦，状态由前端调 API 呈现。"""
    (configs_dir / "_global.yml").unlink(missing_ok=True)
    assert client.get("/hub/params").status_code == 200


def test_加bot页_配置目录为空时仍返回200(configs_dir, client):
    for p in configs_dir.iterdir():
        p.unlink()
    assert client.get("/hub/addbot").status_code == 200


def test_不存在的hubAPI_404同形状JSON(api):
    code, body = api.get("/hub/api/params/nope-not-a-route")
    assert code == 404
    # 17990 的既有约定：错误体是 {"ok": false, "code": 码名, ...}（8765 的 {"error": ...} 形状不迁移）
    assert body.get("ok") is False and body.get("code") == "not_found", body


def test_测token端点_用GET调_405同形状JSON(api):
    code, body = api.get("/hub/api/bots/test_token")
    assert code == 405
    # 17990 的既有约定：错误体是 {"ok": false, "code": 码名, ...}（8765 的 {"error": ...} 形状不迁移）
    assert body.get("ok") is False and body.get("code") == "method_not_allowed", body

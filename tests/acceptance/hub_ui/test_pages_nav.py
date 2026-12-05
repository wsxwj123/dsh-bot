# -*- coding: utf-8 -*-
"""契约 1：页面契约（/hub/dsh-model 重写，其余页面不动）。宿主是 17990 适配服务，8765 的门户与导航条已下线。

判定一律"包含即可"，不要求逐字相同（契约开头就写明）。
实现未落地时本文件红，那是红基线。
"""
import re


def page(hub, path):
    r = hub.get(path)
    assert r.status_code == 200, "%s 期望 200，实得 %s" % (path, r.status_code)
    return r.get_data(as_text=True)


def test_cliproxy的hub_provider撤出了导航(hub):
    """契约 1 第 18 行：/hub/provider 不再出现在 _nav.html，只在门户里留卡片。

    /hub/bots 是纯导航加状态页，它不该再提到 /hub/provider。
    """
    html = page(hub, "/hub/bots")
    assert "/hub/provider" not in html, "导航里还留着 /hub/provider（/hub/bots 页里出现了它）"


def test_供应商与模型页的关键元素齐全(hub):
    """契约 1 第 15 行：重写为「供应商与模型」闭环页的关键词与输入位。"""
    html = page(hub, "/hub/dsh-model")
    for word in ("自建供应商", "添加供应商", "编辑", "删除", "管理", "OpenAI 格式", "Anthropic 格式"):
        assert word in html, "/hub/dsh-model 缺「%s」" % word
    assert 'type="password"' in html, "/hub/dsh-model 缺 type=\"password\" 的密钥输入位"


def test_刷新模型列表出现在可见元素文案里(hub):
    """契约 1 第 15 行：必须保留；且落在供应商行内那颗按钮的文案上，不许只藏在脚本字符串里。

    判定用"某个元素的文字里出现它"（>文字< 的形状），脚本里的 "刷新模型列表" 不满足。
    """
    html = page(hub, "/hub/dsh-model")
    assert "刷新模型列表" in html, "/hub/dsh-model 缺「刷新模型列表」"
    assert re.search(r">[^<>]*刷新模型列表[^<>]*<", html), \
        "「刷新模型列表」只出现在脚本字符串里，没有落在元素文案上"


def test_思考按钮在页面上_档位名不是初始渲染(hub):
    """契约 2.6 的页面断言：HTML 含「思考」；档位懒加载，初始 HTML 不含档位名。

    档位名用按钮文字的形状（>最高< 之类）判定：JS 里的映射表（'最高' 带引号）不算初始渲染。
    """
    html = page(hub, "/hub/dsh-model")
    assert "思考" in html, "/hub/dsh-model 缺「思考」按钮的字样"
    for label in (">最高<", ">关<", ">低<", ">高<"):
        assert label not in html, "初始 HTML 里就渲染了档位按钮（%s），档位应懒加载" % label


def test_既有页面还能开(hub):
    """契约 1 恒 200 铁律：这些页面重写后都必须仍能打开。

    宿主换成 17990 后只留页面名单里的四页；8765 专有的 /hub、/hub/provider、/styles、/
    随 8765 下线拿掉。
    """
    for path in ("/hub/dsh-model", "/hub/bots", "/hub/addbot", "/hub/params"):
        r = hub.get(path)
        assert r.status_code == 200, "%s 期望 200，实得 %s" % (path, r.status_code)

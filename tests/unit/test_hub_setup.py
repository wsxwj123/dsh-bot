# -*- coding: utf-8 -*-
"""「密钥待填」页已下线（INTERFACE-dsh修补 第四节）之后留下的两条结构约束。

跑：python3 -m pytest tests/unit/test_hub_setup.py -q

这个文件原来测的是那一页和它的两条接口（/hub/setup、/hub/api/setup/status、
/hub/api/setup/keys），以及 8765 鉴权门先于 404。8765 与它的鉴权门已整体下线，
17990 只认名单内路径，/hub/setup 的 404 由 tests/unit/test_console_pages.py 的名单外用例盯着；
这里只留两条量 hub_routes 模块本身的：

  1. 路由段里那条对命令行脚本的导入没了，也不留那一段的处理函数与模板；
  2. 「把仓库根放进搜索路径」的兜底还在（后面的段还要在模块顶层导入仓库根下的模块）。
"""
import os
import sys
from pathlib import Path

from moments import hub_routes

ROOT = Path(__file__).resolve().parents[2]
TEMPLATES = ROOT / "moments" / "templates"


def test_路由段不再导入命令行脚本_也不留那一段的处理函数与模板():
    for gone in ("setup_keys", "_sk_paths", "_sk_deepseek_provider", "hub_setup_page",
                 "setup_status", "setup_write_key"):
        assert not hasattr(hub_routes, gone), "hub_routes 里还留着 %s" % gone
    assert not (TEMPLATES / "hub_setup.html").exists()


def test_仓库根仍在搜索路径里_后面的段要靠它导入仓库根下的模块():
    # 用 samefile 比：仓库路径上有符号链接时，两边取到的字符串写法可以不同
    assert os.path.samefile(hub_routes._SK_REPO_ROOT, ROOT)
    assert any(p and os.path.isdir(p) and os.path.samefile(p, ROOT) for p in sys.path)
    # 第 9 段在模块顶层导入的两个仓库根下的模块
    assert os.path.isfile(os.path.join(hub_routes._SK_REPO_ROOT, "gateway_client.py"))
    assert os.path.isfile(os.path.join(hub_routes._SK_REPO_ROOT, "config_loader.py"))
    assert hub_routes.gateway_client is sys.modules["gateway_client"]
    assert hub_routes.config_loader is sys.modules["config_loader"]

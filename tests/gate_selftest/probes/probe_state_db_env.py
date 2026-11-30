# -*- coding: utf-8 -*-
"""探针。场景：从某个目录启动 pytest，被测代码看到的 BOTLIFE_STATE_DB 指向哪儿。

只读环境变量，不碰任何文件。导入期（模块顶层）与用例期各记一次，写进 GATE_PROBE_OUT。
"""
import json
import os

AT_IMPORT = os.environ.get("BOTLIFE_STATE_DB")


def test_记录_导入期与用例期的BOTLIFE_STATE_DB():
    with open(os.environ["GATE_PROBE_OUT"], "w", encoding="utf-8") as f:
        json.dump({"at_import": AT_IMPORT, "in_case": os.environ.get("BOTLIFE_STATE_DB"),
                   "poison": os.environ.get("HUB_LAUNCHCTL")}, f)

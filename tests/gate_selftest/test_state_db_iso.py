# -*- coding: utf-8 -*-
"""总闸对 state.db 的隔离与兜底（tests/conftest.py 第 7 条）的自测。

背景：`db.py` 导入期把 `BOTLIFE_STATE_DB` 读成 `DB_PATH`，没设就落到仓库根的 `state.db`。
测试不改道，数据就跨运行累积在仓库根那个文件里，让后面的运行莫名失败。

怎么验证而不碰真实仓库根的 state.db（开发树根本来就有一个本地文件，测试不许动它）：
- 只读环境变量的场景（接口 §1 第 1 条）：起子进程，从真实仓库根与 tests/ 启动探针，
  探针不碰任何文件，只把看到的变量值写出来。
- 会写库、会动仓库根文件的场景（第 2、3、4、5 条）：先把仓库里受版本管理的文件复制成
  一份「临时副本」（目录名带 selftest-repo），在副本里起子进程跑。副本的仓库根是副本自己，
  db.py 的默认落点、总闸的兜底盯的文件都在副本里；真实仓库根不会被写。
  会写的探针自带保险：路径里没有 selftest-repo 就拒绝执行。
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PROBES = HERE / "probes"
TESTS_DIR = HERE.parent
REPO_ROOT = TESTS_DIR.parent

STATE_DB_FILES = ("state.db", "state.db-wal", "state.db-shm")
#: 子进程环境里要先抹掉的变量：从一个干净的 shell 启动，只认子进程自己的总闸设的值
CLEAR_ENV = ("HUB_LAUNCHCTL", "HUB_BUN", "HUB_LAUNCHAGENTS_DIR", "DSH_BOT_HOME",
             "HUB_CONFIGS_DSH_DIR", "HUB_CHANNELS_DIR", "HUB_CONFIGS_DIR", "HUB_TELEGRAM_API_BASE",
             "BOTLIFE_STATE_DB", "HUB_RESTART_CMD", "DSH_TEST_GATE_SNAPSHOT_LAUNCHCTL",
             "PYTEST_ADDOPTS", "PYTEST_PLUGINS")
#: 复制副本时不带走的东西
SKIP_PREFIXES = (".devflow/", ".git/", "tests/gate_selftest/")


# ------------------------------------------------------------------ 小工具

def _tally(out):
    import re
    lines = [ln for ln in out.splitlines() if re.search(r"\bin \d+(\.\d+)?s\b", ln)]
    assert lines, "输出里没有 pytest 的汇总行：\n" + out
    return {kind: int(n) for n, kind in re.findall(
        r"(\d+) (passed|failed|errors?|skipped|xfailed|xpassed)", lines[-1])}


def _pytest(cwd, *args, env=None):
    child_env = dict(os.environ)
    for key in CLEAR_ENV:
        child_env.pop(key, None)
    child_env["PYTHONIOENCODING"] = "utf-8"
    child_env["PYTHONDONTWRITEBYTECODE"] = "1"
    child_env.update(env or {})
    cmd = [sys.executable, "-m", "pytest", "-p", "no:cacheprovider", "-q"] + list(args)
    r = subprocess.run(cmd, cwd=str(cwd), env=child_env, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, timeout=300)
    return r.returncode, r.stdout.decode("utf-8", "replace")


def _fingerprint(root):
    """仓库根 state.db 及 -wal、-shm：不存在记 None，存在记（内容哈希, 大小, 修改时间ns）。"""
    out = {}
    for name in STATE_DB_FILES:
        p = Path(root) / name
        if not p.exists():
            out[name] = None
        else:
            st = p.stat()
            out[name] = (hashlib.sha256(p.read_bytes()).hexdigest(), st.st_size, st.st_mtime_ns)
    return out


@pytest.fixture(scope="session")
def repo_template(tmp_path_factory):
    """受版本管理的文件复制一份（只在会话里做一次）。副本里没有任何 state.db*。"""
    # 已跟踪的 + 还没提交的新文件（排除 .gitignore 里的，state.db 就在其中）
    tracked = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                             cwd=str(REPO_ROOT), stdout=subprocess.PIPE,
                             check=True).stdout.decode("utf-8").split("\0")
    dst_root = tmp_path_factory.mktemp("tpl") / "selftest-repo"
    for rel in filter(None, tracked):
        if rel.startswith(SKIP_PREFIXES) or Path(rel).name in STATE_DB_FILES:
            continue
        src = REPO_ROOT / rel
        if not src.exists() and not src.is_symlink():
            continue                      # 已删除但还没提交的文件
        dst = dst_root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_symlink():
            os.symlink(os.readlink(str(src)), str(dst))
        else:
            shutil.copy2(str(src), str(dst))
    # 总闸改过但还没提交的情形：以工作区里的 conftest 为准（上面已按工作区内容复制）
    assert (dst_root / "tests" / "conftest.py").is_file()
    return dst_root


@pytest.fixture
def repo(repo_template, tmp_path):
    """每条用例一份全新的仓库副本（自己的仓库根、自己的 state.db 位置）。"""
    dst = tmp_path / "selftest-repo"
    shutil.copytree(str(repo_template), str(dst), symlinks=True)
    assert [n for n in STATE_DB_FILES if (dst / n).exists()] == [], "前提不成立：副本里已有 state.db"
    probes = dst / "tests" / "selftest_probes"
    probes.mkdir()
    for name in ("probe_import_db_and_write.py", "probe_touch_repo_state_db.py", "probe_clean.py"):
        shutil.copy2(str(PROBES / name), str(probes / name))
    return dst


def _seed_real_db_with_interfering_rows(repo):
    """在副本根放一个真的 state.db，里面有 tbot 刚发的 wildcard 朋友圈（会干扰同类判断的那种行）。"""
    code = ("import time, db; db.init(); "
            "db.insert_moment('tbot', int(time.time()) - 600, '前次运行留下的行', '', {}, 'wildcard')")
    env = dict(os.environ, BOTLIFE_STATE_DB=str(repo / "state.db"), PYTHONDONTWRITEBYTECODE="1")
    r = subprocess.run([sys.executable, "-c", code], cwd=str(repo), env=env,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
    assert r.returncode == 0, r.stdout.decode("utf-8", "replace")
    assert (repo / "state.db").stat().st_size > 0
    # 播种用的连接关闭后 WAL 旁路文件可能还在；指纹以此刻为准，不依赖它们是否存在


# ------------------------------------------------------------------ 第 1 条：变量指向总闸目录

def test_用例期_BOTLIFE_STATE_DB是本用例专属路径_在总闸目录之下(total_gate):
    value = os.environ["BOTLIFE_STATE_DB"]
    case_dir = os.path.dirname(value)
    assert os.path.basename(value) == "state.db"
    assert case_dir.startswith(os.path.join(total_gate.dir, "cases") + os.sep)
    assert os.path.dirname(os.environ["DSH_BOT_HOME"]) == case_dir     # 与其它目录接缝同属一套
    assert value != total_gate.session_env["BOTLIFE_STATE_DB"]


def test_用例期_BOTLIFE_STATE_DB不在仓库目录内(total_gate):
    value = os.path.realpath(os.environ["BOTLIFE_STATE_DB"])
    repo = os.path.realpath(str(REPO_ROOT))
    assert os.path.commonpath([value, repo]) != repo, "%s 落在仓库 %s 之内" % (value, repo)


def test_会话默认值_是总闸会话目录下的state_db(total_gate):
    assert total_gate.session_env["BOTLIFE_STATE_DB"] == os.path.join(
        total_gate.dir, "session", "state.db")


def test_用例期_BOTLIFE_STATE_DB所在目录已存在(total_gate):
    assert os.path.isdir(os.path.dirname(os.environ["BOTLIFE_STATE_DB"]))


@pytest.mark.parametrize("start_dir", ["repo_root", "tests_dir"])
def test_子进程_从仓库根或tests启动_导入期与用例期都指向总闸目录且不在仓库内(tmp_path, start_dir):
    out_file = tmp_path / "state-db-env.json"
    cwd = REPO_ROOT if start_dir == "repo_root" else TESTS_DIR
    probe = PROBES / "probe_state_db_env.py"
    code, out = _pytest(cwd, str(probe), env={"GATE_PROBE_OUT": str(out_file)})
    assert code == 0, out
    seen = json.loads(out_file.read_text(encoding="utf-8"))
    gate_dir = os.path.dirname(os.path.dirname(seen["poison"]))      # <总闸目录>/poison/launchctl
    assert os.path.basename(gate_dir).startswith("dsh-test-gate-"), seen
    assert seen["at_import"] == os.path.join(gate_dir, "session", "state.db")
    assert seen["in_case"].startswith(os.path.join(gate_dir, "cases") + os.sep)
    assert seen["in_case"].endswith(os.sep + "state.db")
    for value in (seen["at_import"], seen["in_case"]):
        assert os.path.commonpath([os.path.realpath(value), os.path.realpath(str(REPO_ROOT))]) \
            != os.path.realpath(str(REPO_ROOT)), value


def test_子进程_外部环境带着指向仓库根的BOTLIFE_STATE_DB_导入期被总闸盖掉(tmp_path):
    out_file = tmp_path / "state-db-env.json"
    inherited = str(REPO_ROOT / "state.db")
    code, out = _pytest(REPO_ROOT, str(PROBES / "probe_state_db_env.py"),
                        env={"GATE_PROBE_OUT": str(out_file), "BOTLIFE_STATE_DB": inherited})
    assert code == 0, out
    seen = json.loads(out_file.read_text(encoding="utf-8"))
    assert seen["at_import"] != inherited
    assert "dsh-test-gate-" in seen["at_import"]
    assert "dsh-test-gate-" in seen["in_case"]


# ------------------------------------------------------------------ 第 2 条：不新增、不改动

def test_副本_导入db并写库的探针_仓库根不出现state_db(repo, tmp_path):
    out_file = tmp_path / "db-path.json"
    code, out = _pytest(repo, "tests/selftest_probes/probe_import_db_and_write.py",
                        env={"GATE_PROBE_OUT": str(out_file)})
    assert code == 0, out
    assert _tally(out) == {"passed": 1}, out
    seen = json.loads(out_file.read_text(encoding="utf-8"))
    assert "dsh-test-gate-" in seen["db_path"], seen          # 库真的建在总闸目录里
    assert not str(seen["db_path"]).startswith(str(repo))
    assert _fingerprint(repo) == {n: None for n in STATE_DB_FILES}


def test_副本_跑moments_same_kind_仓库根不出现state_db(repo):
    code, out = _pytest(repo, "tests/acceptance/moments_same_kind")
    assert code == 0, out
    tally = _tally(out)
    assert tally.get("failed", 0) == 0 and tally.get("passed", 0) >= 1, out
    assert _fingerprint(repo) == {n: None for n in STATE_DB_FILES}
    assert "state.db 兜底：仓库根 state.db（含 -wal、-shm）会话前后没有变化" in out


def test_副本_仓库根原本有真库_导入db并写库后字节大小修改时间都不变(repo, tmp_path):
    _seed_real_db_with_interfering_rows(repo)
    before = _fingerprint(repo)
    code, out = _pytest(repo, "tests/selftest_probes/probe_import_db_and_write.py",
                        env={"GATE_PROBE_OUT": str(tmp_path / "o.json")})
    assert code == 0, out
    assert _fingerprint(repo) == before


# ------------------------------------------------------------------ 第 3 条：预置的库不干扰

def test_副本_仓库根预置含干扰行的真库_moments_same_kind照样全过且库不被改(repo):
    _seed_real_db_with_interfering_rows(repo)
    before = _fingerprint(repo)
    code, out = _pytest(repo, "tests/acceptance/moments_same_kind")
    assert code == 0, out
    tally = _tally(out)
    assert tally.get("failed", 0) == 0 and tally.get("passed", 0) >= 1, out
    assert _fingerprint(repo) == before


def test_副本_仓库根预置的是非库的任意字节_moments_same_kind照样全过且文件不被改(repo):
    (repo / "state.db").write_bytes(b"this is not a sqlite database \x00\xff" * 50)
    before = _fingerprint(repo)
    code, out = _pytest(repo, "tests/acceptance/moments_same_kind",
                        "tests/selftest_probes/probe_import_db_and_write.py",
                        env={"GATE_PROBE_OUT": str(repo.parent / "o.json")})
    assert code == 0, out
    assert _tally(out).get("failed", 0) == 0, out
    assert _fingerprint(repo) == before


def test_对照_去掉总闸的改道后_探针真的会写到仓库根_证明上面的检查有牙(repo):
    conftest = repo / "tests" / "conftest.py"
    text = conftest.read_text(encoding="utf-8")
    needle = '"BOTLIFE_STATE_DB": os.path.join(base, "state.db"),'
    assert text.count(needle) == 1, "总闸里改道那一行的写法变了，对照组要跟着改"
    conftest.write_text(text.replace(needle, ""), encoding="utf-8")
    code, out = _pytest(repo, "tests/selftest_probes/probe_import_db_and_write.py",
                        env={"GATE_PROBE_OUT": str(repo.parent / "o.json")})
    assert code == 0, out
    assert (repo / "state.db").is_file(), "去掉改道后探针没把库写到副本根，说明这套检查测不出问题"
    assert "仓库根 state.db 在会话期间变了" in out      # 兜底同时报出来


def test_对照_仓库根state_db是指向仓库外真库的软链且总闸改道失效_建表夹具拒绝执行且外部真库不动(repo, tmp_path):
    """生产树布局：仓库根 state.db 是软链，指向仓库外的真 SQLite 库。夹具的保险不能被软链绕过。

    外部库是真库（有哨兵表）：保险一旦放行，db.init() 会在里面建表、转 WAL，哈希必变，
    -wal/-shm 也会出现；换成垃圾字节就测不出这些。拒绝信息只认运行时才有的内容
    （新保险的报错文案与副本里的 state.db 路径），不靠 traceback 里的源码行。
    """
    import sqlite3
    outside = tmp_path / "outside-real.db"
    conn = sqlite3.connect(str(outside))
    conn.execute("CREATE TABLE sentinel (k TEXT)")
    conn.execute("INSERT INTO sentinel VALUES ('keep-me')")
    conn.commit()
    conn.close()
    link = repo / "state.db"
    os.symlink(str(outside), str(link))
    before = hashlib.sha256(outside.read_bytes()).hexdigest()
    conftest = repo / "tests" / "conftest.py"
    text = conftest.read_text(encoding="utf-8")
    needle = '"BOTLIFE_STATE_DB": os.path.join(base, "state.db"),'
    assert text.count(needle) == 1
    conftest.write_text(text.replace(needle, ""), encoding="utf-8")
    for target in ("tests/acceptance/moments_same_kind", "tests/acceptance/provider_hub/test_compat.py"):
        code, out = _pytest(repo, target, "-x", "--tb=line")
        assert code != 0, out
        assert "不在总闸会话目录或 pytest 临时目录之下" in out, "%s：没看到白名单保险的报错\n%s" % (target, out)
        assert str(link) in out, "%s：报错里没带出被拒绝的 DB_PATH\n%s" % (target, out)
        assert hashlib.sha256(outside.read_bytes()).hexdigest() == before, "%s：外部真库被动了" % target
        assert not (tmp_path / "outside-real.db-wal").exists() and not (tmp_path / "outside-real.db-shm").exists(), \
            "%s：外部真库旁边出现了 -wal/-shm，说明有人打开并写了它" % target


@pytest.mark.parametrize("where", ["tests/acceptance/moments_same_kind", "tests/acceptance/provider_hub"])
def test_子进程_保险函数_清掉总闸标记后拒绝_白名单内放行_白名单外拒绝(repo, where):
    """直接调保险函数（两份各测一次）：没有总闸标记 -> fail；有标记时 tmp 内放行、tmp 外 fail。"""
    probe = (
        "import sys\n"
        "import pytest\n\n\n"
        "def _find_guard(config):\n"
        "    for plugin in config.pluginmanager.get_plugins():\n"
        "        fn = getattr(plugin, '_assert_db_path_is_temp', None)\n"
        "        if fn is not None:\n"
        "            return fn\n"
        "    import test_compat\n"
        "    return test_compat._assert_db_path_is_temp\n\n\n"
        "def test_无总闸标记_拒绝(request, tmp_path_factory, tmp_path, monkeypatch):\n"
        "    fn = _find_guard(request.config)\n"
        "    monkeypatch.delattr(sys, '_dsh_bot_test_gate')\n"
        "    with pytest.raises(pytest.fail.Exception) as e:\n"
        "        fn(str(tmp_path / 'state.db'), tmp_path_factory)\n"
        "    assert '取不到总闸会话目录' in str(e.value)\n\n\n"
        "def test_白名单内放行(request, tmp_path_factory, tmp_path):\n"
        "    _find_guard(request.config)(str(tmp_path / 'state.db'), tmp_path_factory)\n\n\n"
        "def test_白名单外拒绝(request, tmp_path_factory):\n"
        "    with pytest.raises(pytest.fail.Exception) as e:\n"
        "        _find_guard(request.config)('/nonexistent-dir/state.db', tmp_path_factory)\n"
        "    assert '不在总闸会话目录或 pytest 临时目录之下' in str(e.value)\n"
    )
    (repo / where / "test_selftest_guard_probe.py").write_text(probe, encoding="utf-8")
    code, out = _pytest(repo, where + "/test_selftest_guard_probe.py", "--tb=short")
    assert code == 0, out
    assert _tally(out) == {"passed": 3}, out


# ------------------------------------------------------------------ 第 4 条：子目录自己钉的以子目录为准

# bot_ops、legacy_entry、desync 三个真实目录的回归，由「分目录整跑」承担（见交付说明）：
# 在副本里整跑它们要好几分钟，且它们依赖的东西不全在版本库里。这里只用一个迷你目录复现同一种写法。
def test_子进程_子目录夹具钉的值_覆盖总闸的值且别的目录不受影响(repo):
    pin = repo / "tests" / "selftest_pin"
    pin.mkdir()
    (pin / "conftest.py").write_text(
        "import pytest\n\n\n"
        "@pytest.fixture(autouse=True)\n"
        "def _pin(monkeypatch, tmp_path):\n"
        "    monkeypatch.setenv('BOTLIFE_STATE_DB', str(tmp_path / 'pinned.db'))\n", encoding="utf-8")
    (pin / "test_pin.py").write_text(
        "import os\n\n\n"
        "def test_钉住的值生效(tmp_path):\n"
        "    assert os.environ['BOTLIFE_STATE_DB'] == str(tmp_path / 'pinned.db')\n", encoding="utf-8")
    nopin = repo / "tests" / "selftest_nopin"
    nopin.mkdir()
    (nopin / "test_nopin.py").write_text(
        "import os\n\n\n"
        "def test_没钉的目录_拿到的是总闸的专属路径():\n"
        "    value = os.environ['BOTLIFE_STATE_DB']\n"
        "    assert 'dsh-test-gate-' in value and value.endswith('/state.db')\n", encoding="utf-8")
    # 先跑钉了的目录，再跑没钉的：前者的值不许漏到后者
    code, out = _pytest(repo, "tests/selftest_pin", "tests/selftest_nopin")
    assert code == 0, out
    assert _tally(out) == {"passed": 2}, out


# ------------------------------------------------------------------ 第 5 条：绕过总闸的兜底提示

def _run_touch(repo, mode):
    return _pytest(repo, "tests/selftest_probes/probe_touch_repo_state_db.py",
                   env={"GATE_PROBE_MODE": mode})


def test_兜底_没有用例动仓库根state_db_总结报没有变化且不出现变了的提示(repo):
    (repo / "state.db").write_bytes(b"pre-existing")
    code, out = _pytest(repo, "tests/selftest_probes/probe_clean.py")
    assert code == 0, out
    assert "state.db 兜底：仓库根 state.db（含 -wal、-shm）会话前后没有变化" in out
    assert "在会话期间变了" not in out


def test_兜底_用例新建了仓库根state_db_总结里报出(repo):
    code, out = _run_touch(repo, "create")
    assert _tally(out) == {"passed": 1}, out
    assert "state.db 兜底：仓库根 state.db（含 -wal、-shm）会话前后有变化" in out
    assert "测试总闸：仓库根 state.db 在会话期间变了（会话前 不存在；会话后 大小 16 字节" in out


def test_兜底_用例改写了仓库根state_db的内容_总结里报出大小变化(repo):
    (repo / "state.db").write_bytes(b"x" * 10)
    code, out = _run_touch(repo, "append")
    assert "测试总闸：仓库根 state.db 在会话期间变了（会话前 大小 10 字节" in out, out
    assert "会话后 大小 27 字节" in out, out


def test_兜底_用例只改了修改时间_总结里也报出(repo):
    (repo / "state.db").write_bytes(b"x" * 10)
    code, out = _run_touch(repo, "touch")
    assert "测试总闸：仓库根 state.db 在会话期间变了" in out, out
    assert "会话前 大小 10 字节" in out and "会话后 大小 10 字节" in out, out


def test_兜底_用例删了仓库根state_db_总结里报出(repo):
    (repo / "state.db").write_bytes(b"x" * 10)
    code, out = _run_touch(repo, "delete")
    assert "测试总闸：仓库根 state.db 在会话期间变了（会话前 大小 10 字节" in out, out
    assert "；会话后 不存在）" in out, out


def test_兜底_用例新建了state_db_wal_总结里点名这个文件(repo):
    code, out = _run_touch(repo, "wal")
    assert "测试总闸：仓库根 state.db-wal 在会话期间变了（会话前 不存在；会话后 大小 12 字节" in out, out
    assert "测试总闸：仓库根 state.db 在会话期间变了" not in out.replace("state.db-wal", "")


def test_兜底_只提示不改退出码_用例本身通过时整场仍为零(repo):
    code, out = _run_touch(repo, "create")
    assert code == 0, out
    assert _tally(out) == {"passed": 1}, out

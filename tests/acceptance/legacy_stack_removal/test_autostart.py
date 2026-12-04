# -*- coding: utf-8 -*-
"""行为清单第 10 条：网关 `autostart.ts install-shared` 不再装 moments-web，`uninstall moments-web` 仍可用。

命令行入口是 `gateway/scripts/autostart.ts`（gateway/README 与 CUTOVER 手册的写法；
`gateway/src/autostart.ts` 作为命令行跑时不产生任何输出）。它按 PATH 找 launchctl，
本目录夹具在 PATH 最前放了只记账的假 launchctl，并在沙箱里禁了真 launchctl。
"""
AUTOSTART = "gateway/scripts/autostart.ts"
MOMENTS_WEB_PLIST = "com.dsh-bot.moments-web.plist"


def _plists(world):
    d = world.home / "Library" / "LaunchAgents"
    return sorted(p.name for p in d.glob("*.plist")) if d.is_dir() else []


def test_10_install_shared_only_moments_web_回不认识_退出2(world):
    r = world.run([world.bun, AUTOSTART, "install-shared", "--only", "moments-web",
                   "--botlife-db", world.tmp / "state.db"], timeout=60)
    out = r.stdout + r.stderr
    assert r.returncode == 2, "退出码 %r，输出：\n%s" % (r.returncode, out[-1500:])
    assert "不认识：moments-web" in out, out[-1500:]


def test_10_install_shared_only_moments_web_不写plist也不调launchctl(world):
    world.run([world.bun, AUTOSTART, "install-shared", "--only", "moments-web",
               "--botlife-db", world.tmp / "state.db"], timeout=60)
    assert MOMENTS_WEB_PLIST not in _plists(world)
    assert world.launchctl_calls() == []


def test_10_install_shared_不带only_装了别的共用服务但不装moments_web(world):
    r = world.run([world.bun, AUTOSTART, "install-shared",
                   "--botlife-db", world.tmp / "state.db"], timeout=120)
    plists = _plists(world)
    # 前提：命令确实装了东西，否则「没装 moments-web」是空洞的
    assert any(p.startswith("com.dsh-bot.") for p in plists), \
        "install-shared 一个启动项都没装（退出码 %r）：\n%s" % (r.returncode, (r.stdout + r.stderr)[-1500:])
    assert MOMENTS_WEB_PLIST not in plists, "install-shared 仍装了 moments-web：%s" % plists
    assert not any("moments-web" in c for c in world.launchctl_calls()), world.launchctl_calls()


def test_10_uninstall_moments_web_仍被认识_退出0(world):
    r = world.run([world.bun, AUTOSTART, "uninstall", "moments-web"], timeout=60)
    out = r.stdout + r.stderr
    assert "不认识" not in out, out[-1500:]
    assert r.returncode == 0, "退出码 %r，输出：\n%s" % (r.returncode, out[-1500:])

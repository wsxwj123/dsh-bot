# dsh-bot · 数字生命 Telegram bot（DeepSeek Harness 版）

每个 bot 一个网关进程（`gateway/`），大脑是 DeepSeek Harness（dsh），通过 ACP 协议驱动，不依赖 Claude Code。bot 有人设、记忆、情绪，还有随时间变化的「好感 / 信任 / NSFW / 精力」四个关系数值。

- **想装 Claude Code 当大脑的 claude 版**：去 [`euphoriaaaaaa1/claude-tgbot`](https://github.com/euphoriaaaaaa1/claude-tgbot)。本仓已不再提供 claude 版的安装、启停和 Windows 计划任务脚本。
- **安装与命令**：见 [`gateway/README.md`](gateway/README.md)（装 dsh、生成密钥模板、从示例人设建 bot、启动与查看状态）。
- **从 claude 版切过来**：见 [`docs/dsh-migration/CUTOVER.md`](docs/dsh-migration/CUTOVER.md)。
- **示例人设**：`channels/chenlulu/`（陈露露，35 岁小学语文老师，慢热高冷，从陌生人起步），可用 `bun gateway/scripts/setup.ts bot <名> --from channels/chenlulu` 建一只 bot（人设等文件复制到 `~/.dsh-bot/bots/<名>/channel/`，配置生成在 `~/.dsh-bot/configs/<名>.yml`；设了 `DSH_BOT_HOME` 就以它代替 `~/.dsh-bot`）。示例目录只带 `.env.example`，setup 会提示缺 `.env`，属正常：建好后在 `~/.dsh-bot/bots/<名>/channel/.env` 写一行 `TELEGRAM_BOT_TOKEN=<@BotFather 给的令牌>`，再把同目录 `access.json` 里 `allowFrom` 的占位符 `YOUR_TELEGRAM_USER_ID` 改成你自己的 Telegram 数字 id，然后跑 `setup.ts check` 自检。填空模板在 `channels/_persona_template/`。

> ⚠️ 成人向角色扮演项目，仅供授权的个人娱乐用途。请遵守当地法律与 Telegram / 模型服务条款。

## 让别的管理台接管本仓的 bot

外部管理台（例如 claude 版自带的那一个）要管本仓的 bot，经本仓的适配服务接入；接上之后，管理台里才会出现「dsh 侧」这部分（建 bot、换供应商、看状态、启停）。接入分三步：

1. **装 dsh 并起适配服务**：在本仓根目录运行 `python3 -m moments.adapter_service`，它只监听本机回环地址，默认 `127.0.0.1:17990`。常驻用启动项 `com.dsh-bot.console`。
2. **生成令牌**：把一个随机串写进 `~/.config/claude-dsh-console/adapter.token`，权限 `0600`。适配服务启动时读这个文件，不存在或为空就拒绝启动；令牌只进请求头，不打印、不进日志。
3. **在管理台里填地址**：管理台那边设 `CONSOLE_DSH_ADAPTER_URL=http://127.0.0.1:17990`，`CONSOLE_ADAPTER_TOKEN_FILE` 指向上面的令牌文件。

验证（令牌经进程替换传给 curl，不出现在进程参数里）：`curl -H @<(printf 'Authorization: Bearer %s\n' "$(cat ~/.config/claude-dsh-console/adapter.token)") http://127.0.0.1:17990/adapter/v1/meta`，返回 `{"backend":"dsh","adapter":"v1",...}` 就是通了。

能做什么、每个接口的请求与响应，见 [`docs/console-adapter.md`](docs/console-adapter.md)。几条限制先说清：只提供本机接口，不接受远程连接，管理台和 dsh 必须在同一台机器；开机自启目前只做了 macOS，Linux 和 Windows 要自己用 tmux 或系统服务拉起；dsh 侧的 bot 还需要供应商清单 `~/.dsh-bot/providers.json` 和每只 bot 的 `~/.dsh-bot/configs/<名字>.yml`，这两份得先配好，管理台新建的 bot 才能真的跑起来。

---

## 关系数值怎么工作（治"随叫随到"）

每个 bot 一份 `relationship.json`，四个数值 0–100：**好感 / 信任 / NSFW / 精力**。

- **信任** 决定关系阶段（陌生 → 客气 → 多聊 → 暧昧 → 亲密），门槛没到不会跳级。
- **NSFW** 没起来时 bot 不主动，需要被撩、有情境；夜里有随机小高峰。
- **精力** 随作息+当日活动+随机波动：晚上高、后半夜 3–6 点低谷；低了会**温柔婉拒并给补偿**，不是冷脸拒。
- 数值由 `jiwen/tick.py` 后台读对话涨跌，每个 bot 各算各的，不会时刻相同。

陈露露出厂是陌生人（好感 5 / 信任 5 / NSFW 0），需要慢慢处。

## 生活作息配置

下面这些键都写在 bot 自己的配置 `~/.dsh-bot/configs/<名>.yml` 里：作息、爱好、寒暑假、生日、冷却这类写在**顶层**，连发合并写在 `gateway:` 段里。配置里若用 `life_config:` 指向另一份 yml，顶层键会从那份读，本文件写了的同名键优先。各键的格式照 `configs/_example.yml` 抄。

### 作息与爱好（她此刻在干嘛）

- `sleep_hours`：睡觉时段，例如 `["00:00-07:30"]`。这些时段不主动找你。
- `recurring_activities`：每天在干嘛的时间表（上班、午休、自由时间……）。每条可加 `interruptible: false`，表示这段时间忙，不追问你（见下方「被晾追问」）。
- `personal_hobbies`：爱好，自由时段随机想起。
- `interest_keywords` + `rss_feeds`（可选）：让她聊到关心的新闻。

你每条私聊交给她时，网关会附上她此刻的状态（在干什么、学期状态），来源就是上面的作息表和下方的校历。没配 `recurring_activities` 的 bot 只会是「自由时间 / 睡觉中」。

### 主动找你聊

`scripts/self_initiate.py` 定时任务每次投递后，按随机间隔安排下一次机会：默认 30 分钟到 24 小时之间，可用顶层 `proactive_cooldown_min_minutes` / `proactive_cooldown_max_minutes`（分钟）改，不写就取全局配置，再没有就是默认值。想念值满时可以提前开口，但距上次投递至少 3 小时、每天最多提前 2 次。

### 连发合并（你连发几条，她当一段话读）

`gateway.burst_window_ms`：对方停手满这么久才把这一波消息一起交给她，默认 `8000`（8 秒），每来一条重新计时；填 `0` 关掉，回到来一条处理一条。`gateway.burst_max_ms`：从第一条起最多攒多久，默认 `0`（不设上限）。

### 被晾追问

私聊里她回完话、你一直没回，她会在约 7 / 25 / 90 分钟（各带随机浮动）三个点各看一次要不要开口：闲着就追问，最多两句，第三次只把「这次被晾了」记下；处在 `interruptible: false` 的时段就不发，只记下被晾多久；在睡觉就顺延。你回一句，这一轮立刻取消。每天最多三轮，群聊不算。

### 功能开关

顶层 `features:` 块，每项填 `true` / `false`，不写就按开处理（`nsfw` 例外，要这只 bot 已有成人内容技能才开）。与本节相关的三项：`moments`（发朋友圈）、`proactive`（主动找你聊）、`life`（生活作息）。管理台的功能开关页写的也是这一块。

### 寒暑假（老师 / 学生这类角色才需要）

不配这块也能跑，配了才有。**问题是这样的**：程序原本只认法定节假日（元旦春节国庆那些），不知道寒暑假。所以一个老师角色到了七八月，作息表照样把她排在「上课/办公」，她就会在暑假里天天跟你说自己在学校批作业。

在 bot 配置的顶层加一块：

```yaml
school_calendar:
  summer_start: "07-01"     # 暑假起止，按你角色所在地的校历填
  summer_end: "08-31"
  early_return: "08-26"     # 可选：提前返校（老师备课 / 学生自习）
  winter_days: 15           # 寒假 = 春节前后各 15 天，闭区间共 31 天
```

**寒假不用填日期**，程序按农历春节自动算——春节每年公历日期能差半个月，写死必错。

然后在 `recurring_activities` 下面多写两档作息：

- `break` —— 放假期间在干嘛（寒暑假共用，所以描述别写「天热开空调」这种，寒假会念错）
- `early_return` —— 提前返校期间（可选，不写就退回平时作息）

`configs/_example.yml` 里有注释掉的完整示例，取消注释就能用。

配好之后，模型收到的提示词里会多一行 `学期状态：暑假`，它就不会再自己编了。

### 年龄别写死（生日字段）

人设里写「27 岁」，一年后还是 27 岁——写死的年龄会随时间变假。改成在 bot 配置的顶层填生日，程序每天自己算：

```yaml
birthday: "1999-03-15"     # YYYY-MM-DD，要加引号，不然 YAML 会当日期对象
schooling:                 # 可选，只有在读的角色才写
  stage: 大学               # 目前认「高中」和「大学」
  enrollment_year: 2024    # 入学年份；7 月 1 日翻学年、6 月 30 日毕业
```

算出来的结果会以「【当前身份】27 岁 · 大二在读」的形式前置到人设摘要，主动消息的提示词里也带一行。**未满 18 岁是硬门禁**：年龄不会进任何对外文本，也绝不会拼进生图提示词（`face_traits`），只在日志里留一行提醒。不填 `birthday` 就是老样子，什么都不注入。

---

## 目录速览

```
gateway/        每个 bot 一个网关进程（TypeScript / Bun）：收发 Telegram、驱动 dsh、生活节奏；安装脚本在 gateway/scripts/
harness/        钉死版本的 dsh 依赖清单（gateway/scripts/setup.ts harness 用）
moments/        适配服务 adapter_service（17990，供外部管理台接入）、管理台页面与路由、朋友圈投递
jiwen/          情绪引擎 + DeepSeek 关系数值裁判 + 5 分钟 tick
memory/         长期记忆压缩与注入
generators/     情境 / 心情 / 世界事件生成器
scripts/        主动消息 self_initiate.py、每日随机项、朋友圈点赞 / 回复 / 配图等网关调用的脚本
relationship.py 四维关系数值（作息精力 / NSFW 波动 / 分寸提示）
director.py     多 bot 群聊导演（可选）
configs/        bot yml 的结构样例（_example.yml、_global.example.yml）
channels/       示例人设 chenlulu 与填空模板 _persona_template（setup.ts bot --from 的来源）
skills/         NovelAI / ComfyUI 生图 skill（二选一）
voice-bridge/   语音服务（可选）：本地 STT 转文字 + Fish Audio 合成语音；装法见 voice-bridge/README.md
voicecall/      电话页（可选，依赖 voice-bridge）
persona-sync/   多 bot 共用规则段的同步工具（可选）
docs/           适配服务接口说明（console-adapter.md）与 dsh 迁移文档（dsh-migration/）
tests/          Python 测试（网关测试在 gateway/test/）
```

---

## 安全

`.env`、`configs/_global.yml`（含 DeepSeek key）、运行时的 inbox/记忆/日志都在 `.gitignore` 里，不会被提交。fork 或改动后请自查，别把 key / token 传上仓库。

# Claude Code Gateway for 元宝派 Bot

把元宝 Bot 收到的消息转交给 Claude Code CLI，再把输出回发到元宝。

## 功能

- 支持元宝 Bot WebSocket 连接
- 支持私聊消息转 Claude Code
- 支持群聊 `@机器人` 后转 Claude Code
- 支持按用户 / 群白名单限制
- 支持 Claude Code 命令、参数、工作目录通过环境变量配置

## 使用方式

1. 复制 `.env.example` 为你自己的环境配置
2. 填好元宝 `AppKey / AppSecret`
3. 确保本机能直接执行 Claude Code 命令，默认是：

```bash
claude -p "你的问题"
```

4. 启动：

```bash
npm start
```

## 关键环境变量

- `YUANBAO_APP_KEY` / `YUANBAO_APP_SECRET`: 元宝 Bot 凭据
- `YUANBAO_TOKEN`: 也可直接写成 `appKey:appSecret`
- `YUANBAO_REQUIRE_MENTION`: 群聊是否必须 `@机器人`
- `YUANBAO_ALLOW_USERS`: 允许访问的用户 ID 列表
- `YUANBAO_ALLOW_GROUPS`: 允许访问的群 ID 列表
- `CLAUDE_CODE_BIN`: Claude Code 可执行文件，默认 `claude`
- `CLAUDE_CODE_ARGS`: Claude Code 参数，默认 `-p`
- `CLAUDE_CODE_WORKDIR`: Claude Code 执行目录
- `CLAUDE_SYSTEM_PROMPT`: 转交给 Claude 的系统说明

## 说明

这个项目直接复用了 `openclaw-plugin-yuanbao` 包里的元宝签票、WebSocket 和消息编码能力，没有依赖 OpenClaw 主程序。

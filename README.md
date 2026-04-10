# Claude Code Gateway for 元宝 Bot

把元宝 Bot 收到的消息转发给本机 `claude code`，再把 Claude 的回复回发到元宝。

这个项目直接复用了 [`openclaw-plugin-yuanbao`](C:/work/claude_code_gateway/node_modules/openclaw-plugin-yuanbao/README.md) 里的元宝签票、WebSocket 收发和附件下载能力，但不依赖 OpenClaw 主程序。

## 功能概览

- 支持元宝 Bot WebSocket 长连接
- 支持私聊消息转发给 Claude Code
- 支持群聊 `@机器人` 后触发 Claude Code
- 支持图片、文件消息下载到本地后交给 Claude 读取
- 支持按用户 / 群白名单限制
- 支持按“私聊用户 / 群号”分别维护 Claude session
- 支持把 session 持久化到本地 [`config.json`](C:/work/claude_code_gateway/config.json)
- 支持控制命令查看 / 重置当前会话
- 支持详细工作台日志，便于排查“答非所问”“附件未读到”等问题

## 工作原理

整体流程：

1. 网关启动后使用 `YUANBAO_APP_KEY` / `YUANBAO_APP_SECRET` 向元宝签票
2. 建立元宝 WebSocket 连接
3. 收到元宝消息后解析文本、图片、文件
4. 如果有附件，会先复制到项目内的 [`.yuanbao-uploads`](C:/work/claude_code_gateway/.yuanbao-uploads)
5. 调用本机 Claude Code CLI
6. Claude 返回结果后，把文本回复发回元宝
7. 如果这次 Claude 返回了新的 `session_id`，写回 [`config.json`](C:/work/claude_code_gateway/config.json)

默认会带 `--allow-dangerously-skip-permissions`，也就是默认启用 yolo 模式。

## 目录说明

- [index.js](C:/work/claude_code_gateway/index.js)
  核心入口，负责元宝消息接入、Claude 调用、session 管理、附件中转
- [config.json](C:/work/claude_code_gateway/config.json)
  本地运行时配置，主要保存每个私聊/群聊对应的 Claude `sessionId`
- [`.env.example`](C:/work/claude_code_gateway/.env.example)
  环境变量示例
- [`.yuanbao-uploads`](C:/work/claude_code_gateway/.yuanbao-uploads)
  元宝上传附件复制到工作区后的临时目录

## 环境要求

- Node.js 18+
- 已安装可用的 Claude Code CLI
- 已有元宝 Bot 的 `AppKey` / `AppSecret`

## 安装与启动

### 1. 安装依赖

```bash
npm install
```

### 2. 配置环境变量

复制 [`.env.example`](C:/work/claude_code_gateway/.env.example) 为 `.env`，至少填写：

```env
YUANBAO_APP_KEY=你的元宝AppKey
YUANBAO_APP_SECRET=你的元宝AppSecret

CLAUDE_CODE_BIN=C:\Program Files\nodejs\claude.cmd
CLAUDE_CODE_ARGS=-p --allow-dangerously-skip-permissions
CLAUDE_CODE_WORKDIR=C:\work\claude_code_gateway
```

### 3. 确认 Claude Code CLI 可用

先手动试一下：

```powershell
& "C:\Program Files\nodejs\claude.cmd" -p --allow-dangerously-skip-permissions "你只回复：ok"
```

如果这条不通，网关也不会通。

### 4. 启动

```bash
npm start
```

## 配置说明

### `.env` 关键字段

- `YUANBAO_APP_KEY`
  元宝 Bot AppKey
- `YUANBAO_APP_SECRET`
  元宝 Bot AppSecret
- `YUANBAO_TOKEN`
  可选，格式为 `appKey:appSecret`
- `YUANBAO_ACCOUNT_ID`
  元宝账号 ID，默认 `default`
- `YUANBAO_API_DOMAIN`
  元宝 API 域名，默认 `bot.yuanbao.tencent.com`
- `YUANBAO_WS_URL`
  元宝 WebSocket 地址
- `YUANBAO_ROUTE_ENV`
  可选，路由环境
- `YUANBAO_BOT_ID`
  可选，手动指定 botId
- `YUANBAO_ALLOW_USERS`
  可选，允许访问的用户 ID，多个用逗号分隔
- `YUANBAO_ALLOW_GROUPS`
  可选，允许访问的群 ID，多个用逗号分隔
- `YUANBAO_REQUIRE_MENTION`
  群聊是否必须 `@机器人`，默认 `true`
- `YUANBAO_REPLY_PREFIX`
  回复前缀，可选
- `CLAUDE_CODE_BIN`
  Claude Code 可执行文件路径
- `CLAUDE_CODE_ARGS`
  Claude Code 参数，默认 `-p --allow-dangerously-skip-permissions`
- `CLAUDE_CODE_WORKDIR`
  Claude Code 工作目录
- `CONFIG_PATH`
  运行时配置文件路径，默认 `config.json`
- `DEBUG`
  是否输出更多调试日志

### `config.json` 结构

当前结构如下：

```json
{
  "sessions": {
    "c2c:用户ID": {
      "sessionId": "claude-session-id",
      "updatedAt": "2026-04-10T10:00:00.000Z"
    },
    "group:群号": {
      "sessionId": "another-session-id",
      "updatedAt": "2026-04-10T10:01:00.000Z"
    }
  }
}
```

含义：

- 私聊按 `c2c:<fromAccount>` 保存 session
- 群聊按 `group:<groupCode>` 保存 session
- 启动时会先读取这些 session
- 收到新回复后，如果 Claude 返回新的 `session_id`，会自动更新对应项

## 消息处理规则

### 私聊

- 直接转给 Claude
- 每个私聊用户单独维护一个 Claude session

### 群聊

- 默认必须 `@机器人` 才会触发
- 每个群单独维护一个 Claude session

### 文本消息

- 收到什么文本，就直接把什么文本作为 prompt 发给 Claude
- 不追加默认系统提示词
- 不追加会话说明
- 不做多消息等待合并

### 图片和文件消息

- 元宝消息里如果包含 `TIMImageElem` 或 `TIMFileElem`
- 网关会先下载附件
- 再复制到工作区目录 [`.yuanbao-uploads`](C:/work/claude_code_gateway/.yuanbao-uploads)
- 文件名默认保持用户上传时的原名
- 如果工作区中已有同名文件，直接覆盖
- 调用 Claude 时会通过 `--add-dir` 把 [`.yuanbao-uploads`](C:/work/claude_code_gateway/.yuanbao-uploads) 放行
- prompt 中会把用户文本和附件路径合成一条输入

示例：

```text
帮我看看这个文件做了什么

附件：testcode.js(C:\work\claude_code_gateway\.yuanbao-uploads\testcode.js)
```

注意：

- 当前逻辑是“收到一条就发一条”
- 不会等待后续附件再合并
- 如果元宝把“文本”和“图片”拆成两条消息到达，就会分别调用两次 Claude

## Claude Session 机制

网关会调用 Claude Code 的原生会话参数：

- `--resume <sessionId>`
- `--output-format json`

每个会话的 session 都存在 [`config.json`](C:/work/claude_code_gateway/config.json)。

### 自动行为

- 第一次对话时没有 `sessionId`，Claude 会创建新 session
- 之后这个用户 / 群会一直续用同一个 session
- 新的 `session_id` 会自动写回配置

## 支持指令

目前网关内置的是“会话控制指令”，主要用于查看和切换当前私聊 / 群聊对应的 Claude session。

这些指令的特点：

- 指令只作用于“当前会话”
- 私聊里发送，只影响当前私聊用户
- 群里发送，只影响当前群
- 指令由网关自己处理，不会转发给 Claude

### 1. 查看当前 Session

支持以下写法：

- `/session`
- `/session id`

作用：

- 查看当前私聊 / 群聊正在使用的 Claude `sessionId`

私聊示例：

```text
/session
```

返回示例：

```text
当前会话 session_id: a05cc5ab-6a08-432f-acdb-160ab8a0d36b
```

如果当前还没有 session，会返回：

```text
当前还没有已保存的 Claude session。下一条正常消息会自动创建。
```

### 2. 新建 / 重置当前 Session

支持以下写法：

- `/new`
- `/session new`
- `/reset`

作用：

- 清空当前私聊 / 群聊绑定的 Claude `sessionId`
- 下一条正常消息会自动创建一个新的 Claude session

示例：

```text
/new
```

返回示例：

```text
已切换到新会话。你下一条消息开始会使用全新的 Claude session。
```

### 3. 指令作用范围

- 私聊中发 `/new`
  只会重置当前这个私聊用户的 session
- 群聊中发 `/new`
  只会重置当前这个群的 session
- 不会影响其他用户
- 不会影响其他群

### 4. 指令和普通消息的区别

- 指令消息不会转发给 Claude
- 普通消息会转发给 Claude
- 附件消息如果正文就是上述指令，也优先按指令处理

### 5. 什么时候建议使用这些指令

- Claude 上下文跑偏了，用 `/new` 开新会话
- 想确认当前是否在续用某个 session，用 `/session`
- 某个群的上下文污染了，只在该群里发 `/reset`

### 6. 当前不支持的指令

目前还不支持这些功能：

- 指定某个历史 `sessionId` 手动切回
- 列出全部用户 / 群的 session
- 删除全部 session
- 导出 session 历史

如果后续需要，可以继续扩展。

## 日志说明

工作台里会打印很多和 Claude 调用相关的日志，常见的有：

- `[claude:inbound]`
  收到的元宝消息内容
- `[claude:attachments]`
  已下载并复制到工作区的附件路径
- `[claude:spawn]`
  实际调用 Claude 的命令、参数、工作目录、prompt 预览
- `[claude:close]`
  Claude 进程退出时的 `stdout` / `stderr`
- `[claude:parsed]`
  Claude JSON 返回结果、`session_id`、结果预览
- `[claude:outbound]`
  即将发回元宝的文本
- `[claude:failure]`
  调用失败信息

## 常见问题

### 1. `spawn claude ENOENT`

说明程序没找到 Claude Code 可执行文件。

建议把 `.env` 里的：

```env
CLAUDE_CODE_BIN=C:\Program Files\nodejs\claude.cmd
```

写成绝对路径。

### 2. `Input must be provided either through stdin or as a prompt argument when using --print`

这通常是 Claude CLI 启动参数没传进去，或者旧进程还在跑旧代码。

现在代码会优先直接调用：

- `node.exe`
- `@anthropic-ai/claude-code/cli.js`

所以一般重启后即可恢复。

### 3. 上传文件后 Claude 说“当前项目目录下没有找到文件”

说明附件路径还没切到工作区内。

正常情况下，附件应该在：

- [`.yuanbao-uploads`](C:/work/claude_code_gateway/.yuanbao-uploads)

如果不是，看 `[claude:attachments]` 日志。

### 4. 上传同名文件会怎样

会直接覆盖 [`.yuanbao-uploads`](C:/work/claude_code_gateway/.yuanbao-uploads) 里已有的同名文件。

### 5. 为什么图片和文字有时不会一起处理

因为元宝当前入站消息结构里没有明确的“后续还有附件”完成标识。

当前实现是：

- 收到什么，就立即发什么
- 不做多条消息聚合等待

### 6. 为什么群里发消息没反应

可能原因：

- 没有 `@机器人`
- `YUANBAO_REQUIRE_MENTION=true`
- 当前群不在 `YUANBAO_ALLOW_GROUPS` 白名单里

## 开发与测试

### 语法检查

```bash
npm test
```

当前 `npm test` 只做：

```bash
node --check index.js
```

### 推荐排障方式

1. 启动网关
2. 在元宝发一条测试消息
3. 观察工作台日志中的：
   `[claude:inbound]`
   `[claude:attachments]`
   `[claude:spawn]`
   `[claude:parsed]`
   `[claude:outbound]`

## 当前已知限制

- 不会等待多条消息合并
- 不会自动判断“下一条是不是当前消息的附件补充”
- 目前只把 Claude 的文本回复发回元宝
- 还没有实现 Claude 生成文件 / 图片后再上传回元宝

## 后续可扩展方向

- 支持 Claude 生成文件后自动上传回元宝
- 支持图片输出回传元宝
- 支持更细粒度的会话清理命令
- 支持单独配置不同群 / 用户的工作目录

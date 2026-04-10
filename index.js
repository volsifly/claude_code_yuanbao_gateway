import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, extname, join } from 'node:path';
import process from 'node:process';
import { YuanbaoWsClient } from 'openclaw-plugin-yuanbao/dist/src/yuanbao-server/ws/client.js';
import { wsPushToInboundMessage } from 'openclaw-plugin-yuanbao/dist/src/yuanbao-server/ws/gateway.js';
import { getSignToken, forceRefreshSignToken } from 'openclaw-plugin-yuanbao/dist/src/yuanbao-server/api.js';
import { sendYuanbaoMessage, sendYuanbaoGroupMessage } from 'openclaw-plugin-yuanbao/dist/src/message-handler/outbound.js';
import { extractTextFromMsgBody } from 'openclaw-plugin-yuanbao/dist/src/message-handler/extract.js';
import { downloadMediasToLocalFiles } from 'openclaw-plugin-yuanbao/dist/src/media.js';

const DEFAULT_WS_URL = 'wss://bot-wss.yuanbao.tencent.com/wss/connection';
const DEFAULT_API_DOMAIN = 'bot.yuanbao.tencent.com';
const DEFAULT_CLAUDE_ARGS = ['-p', '--allow-dangerously-skip-permissions'];
const MAX_OUTPUT_CHARS = 12000;
const HEARTBEAT_RUNNING = 1;
const HEARTBEAT_FINISH = 2;
const LOG_TEXT_LIMIT = 2000;
const LOCAL_UPLOAD_DIRNAME = '.yuanbao-uploads';

function loadDotEnv() {
  const envPath = env('DOTENV_PATH', '.env');
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1).trim().replace(/^"(.*)"$/, '$1');
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function env(name, fallback = '') {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function envBool(name, fallback = false) {
  const value = process.env[name];
  if (!value) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function envList(name, fallback = []) {
  const raw = process.env[name];
  if (!raw?.trim()) return fallback;
  return raw
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseArgs(raw, fallback) {
  if (!raw?.trim()) return fallback;
  return raw.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((part) => part.replace(/^"(.*)"$/, '$1')) ?? fallback;
}

function buildAccount() {
  const token = env('YUANBAO_TOKEN');
  const [tokenAppKey, tokenAppSecret] = token.includes(':') ? token.split(/:(.+)/) : [];
  const appKey = env('YUANBAO_APP_KEY', tokenAppKey ?? '');
  const appSecret = env('YUANBAO_APP_SECRET', tokenAppSecret ?? '');
  if (!appKey || !appSecret) {
    throw new Error('缺少元宝凭据。请设置 YUANBAO_APP_KEY/YUANBAO_APP_SECRET 或 YUANBAO_TOKEN=appKey:appSecret');
  }
  return {
    accountId: env('YUANBAO_ACCOUNT_ID', 'default'),
    appKey,
    appSecret,
    apiDomain: env('YUANBAO_API_DOMAIN', DEFAULT_API_DOMAIN),
    wsGatewayUrl: env('YUANBAO_WS_URL', DEFAULT_WS_URL),
    wsMaxReconnectAttempts: Number(env('YUANBAO_WS_MAX_RECONNECTS', '100')),
    botId: env('YUANBAO_BOT_ID') || undefined,
    config: {
      routeEnv: env('YUANBAO_ROUTE_ENV') || undefined,
    },
  };
}

loadDotEnv();
const CONFIG_PATH = env('CONFIG_PATH', 'config.json');
const account = buildAccount();
const claudeBin = env('CLAUDE_CODE_BIN', 'claude');
const claudeArgs = parseArgs(process.env.CLAUDE_CODE_ARGS, DEFAULT_CLAUDE_ARGS);
const claudeWorkdir = env('CLAUDE_CODE_WORKDIR', process.cwd());
const allowedUsers = new Set(envList('YUANBAO_ALLOW_USERS'));
const allowedGroups = new Set(envList('YUANBAO_ALLOW_GROUPS'));
const replyPrefix = env('YUANBAO_REPLY_PREFIX');
const requireMention = envBool('YUANBAO_REQUIRE_MENTION', true);
const debug = envBool('DEBUG', false);

const processingLocks = new Map();
const runtimeConfig = loadRuntimeConfig();

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function debugLog(...args) {
  if (debug) log('[debug]', ...args);
}

function clipText(value, limit = LOG_TEXT_LIMIT) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)} ...<truncated ${text.length - limit} chars>`;
}

function logClaude(tag, payload) {
  log(`[claude:${tag}]`, payload);
}

function sanitizeFileName(name, fallback = 'attachment') {
  const base = basename(name || fallback);
  const ext = extname(base);
  const stem = (ext ? base.slice(0, -ext.length) : base)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .slice(0, 80) || fallback;
  return `${stem}${ext}` || fallback;
}

function ensureWorkspaceUploadDir() {
  const uploadDir = join(claudeWorkdir, LOCAL_UPLOAD_DIRNAME);
  mkdirSync(uploadDir, { recursive: true });
  return uploadDir;
}

function stageAttachmentsInWorkspace(attachments, conversationKey) {
  if (!attachments.length) {
    return { stagedAttachments: [], addDirs: [] };
  }
  const uploadDir = ensureWorkspaceUploadDir();
  const stagedAttachments = attachments.map((attachment, index) => {
    const desiredName = sanitizeFileName(
      attachment.mediaName || basename(attachment.path) || `attachment-${index + 1}`
    );
    const stagedPath = join(uploadDir, desiredName);
    copyFileSync(attachment.path, stagedPath);
    return {
      ...attachment,
      originalPath: attachment.path,
      path: stagedPath,
      workspacePath: stagedPath,
    };
  });
  return {
    stagedAttachments,
    addDirs: [uploadDir],
  };
}

function loadRuntimeConfig() {
  if (!existsSync(CONFIG_PATH)) {
    return { sessions: {} };
  }
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf8').trim();
    if (!raw) return { sessions: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { sessions: {} };
    }
    const sessions = parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
    const migrated = { ...parsed, sessions };
    if (typeof parsed.sessionId === 'string' && parsed.sessionId.trim() && !sessions.default) {
      migrated.sessions.default = {
        sessionId: parsed.sessionId.trim(),
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
      delete migrated.sessionId;
    }
    return migrated;
  } catch (error) {
    log('读取 config.json 失败，已忽略', String(error));
    return { sessions: {} };
  }
}

function saveRuntimeConfig() {
  writeFileSync(CONFIG_PATH, JSON.stringify(runtimeConfig, null, 2), 'utf8');
}

function getSessionKey(chatType, fromAccount, groupCode) {
  return chatType === 'group' ? `group:${groupCode}` : `c2c:${fromAccount}`;
}

function getSessionId(sessionKey) {
  const value = runtimeConfig.sessions?.[sessionKey]?.sessionId;
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function setSessionId(sessionKey, sessionId) {
  runtimeConfig.sessions ||= {};
  runtimeConfig.sessions[sessionKey] = {
    sessionId,
    updatedAt: new Date().toISOString(),
  };
  runtimeConfig.updatedAt = new Date().toISOString();
  saveRuntimeConfig();
}

function clearSessionId(sessionKey) {
  runtimeConfig.sessions ||= {};
  delete runtimeConfig.sessions[sessionKey];
  runtimeConfig.updatedAt = new Date().toISOString();
  saveRuntimeConfig();
}

function parseControlCommand(text) {
  const normalized = text.trim().toLowerCase();
  if (normalized === '/new' || normalized === '/session new' || normalized === '/reset') {
    return { type: 'new-session' };
  }
  if (normalized === '/session' || normalized === '/session id') {
    return { type: 'show-session' };
  }
  return null;
}

function resolveExecutable(binName) {
  if (!binName) return null;
  const pathEnv = process.env.PATH || '';
  const pathExts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.PS1')
      .split(';')
      .map((ext) => ext.toLowerCase())
    : [''];
  const hasExt = /\.[^\\/]+$/.test(binName);
  const candidates = [];
  if (binName.includes('\\') || binName.includes('/')) {
    if (process.platform === 'win32' && !hasExt) {
      for (const ext of pathExts) candidates.push(`${binName}${ext}`);
      candidates.push(binName);
    } else {
      candidates.push(binName);
    }
  } else {
    for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
      if (process.platform === 'win32' && !hasExt) {
        for (const ext of pathExts) candidates.push(`${dir}\\${binName}${ext}`);
        candidates.push(`${dir}\\${binName}`);
      } else {
        candidates.push(`${dir}\\${binName}`);
      }
    }
  }
  const existing = candidates.find((candidate) => existsSync(candidate));
  return existing || null;
}

function resolveClaudeDirectNodeCommand(resolved) {
  if (!resolved || process.platform !== 'win32' || !/\.cmd$/i.test(resolved)) {
    return null;
  }
  const baseDir = dirname(resolved);
  const nodePath = join(baseDir, 'node.exe');
  const cliPath = join(baseDir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  if (existsSync(nodePath) && existsSync(cliPath)) {
    return {
      command: nodePath,
      leadingArgs: [cliPath],
    };
  }
  return null;
}

function buildClaudeCommand(prompt) {
  return buildClaudeCommandWithOptions({ prompt });
}

function buildClaudeCommandWithOptions({ prompt, sessionId, addDirs = [] }) {
  const resolved = resolveExecutable(claudeBin);
  const directNode = resolveClaudeDirectNodeCommand(resolved);
  const executable = resolved || claudeBin;
  const args = [...(directNode?.leadingArgs || []), ...claudeArgs, '--output-format', 'json'];
  for (const dir of addDirs) {
    args.push('--add-dir', dir);
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }
  if (directNode) {
    return {
      command: directNode.command,
      args: [...args, prompt],
    };
  }
  if (process.platform === 'win32' && resolved?.toLowerCase().endsWith('.ps1')) {
    return {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolved,
        ...args,
        prompt,
      ],
    };
  }
  if (process.platform === 'win32' && resolved && /\.(cmd|bat)$/i.test(resolved)) {
    const escapedPath = resolved.replace(/'/g, "''");
    const escapedArgs = [...args, prompt]
      .map((arg) => `'${String(arg).replace(/'/g, "''")}'`)
      .join(', ');
    return {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `& '${escapedPath}' @(${escapedArgs})`,
      ],
    };
  }
  return {
    command: executable,
    args: [...args, prompt],
  };
}

function extractText(msgBody = []) {
  const parts = [];
  let isAtBot = false;
  for (const elem of msgBody) {
    if (elem.msg_type === 'TIMTextElem' && elem.msg_content?.text) {
      parts.push(elem.msg_content.text);
    }
    if (elem.msg_type === 'TIMCustomElem' && elem.msg_content?.data) {
      try {
        const data = JSON.parse(elem.msg_content.data);
        if (data?.elem_type === 1002) {
          isAtBot = true;
          parts.push(data.text || '');
        }
      } catch {
        // ignore malformed custom payloads
      }
    }
  }
  return { text: parts.join('').trim(), isAtBot };
}

function makeContext(wsClient) {
  return {
    account,
    config: {},
    core: {},
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      verbose: () => {},
    },
    wsClient,
  };
}

async function sendHeartbeat(wsClient, chatType, target) {
  if (chatType === 'group') {
    return wsClient.sendGroupHeartbeat({
      from_account: account.botId,
      to_account: target.fromAccount,
      group_code: target.groupCode,
      send_time: Date.now(),
      heartbeat: HEARTBEAT_RUNNING,
    }).catch(() => undefined);
  }
  return wsClient.sendPrivateHeartbeat({
    from_account: account.botId,
    to_account: target.toAccount,
    heartbeat: HEARTBEAT_RUNNING,
  }).catch(() => undefined);
}

async function finishHeartbeat(wsClient, chatType, target) {
  if (chatType === 'group') {
    return wsClient.sendGroupHeartbeat({
      from_account: account.botId,
      to_account: target.fromAccount,
      group_code: target.groupCode,
      send_time: Date.now(),
      heartbeat: HEARTBEAT_FINISH,
    }).catch(() => undefined);
  }
  return wsClient.sendPrivateHeartbeat({
    from_account: account.botId,
    to_account: target.toAccount,
    heartbeat: HEARTBEAT_FINISH,
  }).catch(() => undefined);
}

function buildPrompt(input) {
  const text = input.text?.trim() || '';
  if (!input.attachments?.length) {
    return text;
  }
  const attachmentRefs = input.attachments.map((item, index) => {
    const promptPath = item.workspacePath || item.path;
    const fileName = item.mediaName || promptPath.split(/[/\\]/).pop() || `attachment-${index + 1}`;
    return `${fileName}(${promptPath})`;
  });
  if (!text) {
    return `请处理我上传的附件：${attachmentRefs.join('，')}`;
  }
  return `${text}\n\n附件：${attachmentRefs.join('，')}`;
}

function runClaude(input) {
  const prompt = buildPrompt(input);
  const commandSpec = buildClaudeCommandWithOptions({
    prompt,
    sessionId: input.sessionId,
    addDirs: input.addDirs,
  });
  logClaude('spawn', {
    configuredBin: claudeBin,
    command: commandSpec.command,
    args: commandSpec.args,
    cwd: claudeWorkdir,
    sessionId: input.sessionId || '(new)',
    promptPreview: clipText(prompt),
  });
  return new Promise((resolve, reject) => {
    const child = spawn(commandSpec.command, commandSpec.args, {
      cwd: claudeWorkdir,
      shell: false,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      logClaude('process-error', {
        message: error.message,
        sessionId: input.sessionId || '(new)',
      });
      reject(error);
    });
    child.on('close', (code) => {
      logClaude('close', {
        code,
        sessionId: input.sessionId || '(new)',
        stdoutPreview: clipText(stdout),
        stderrPreview: clipText(stderr),
      });
      if (code !== 0) {
        reject(new Error(`Claude Code 命令退出码 ${code}\n${stderr || stdout}`.trim()));
        return;
      }
      const output = stdout.trim();
      if (!output) {
        reject(new Error(`Claude Code 没有返回标准输出内容${stderr.trim() ? `，stderr: ${stderr.trim()}` : ''}`));
        return;
      }
      try {
        const parsed = JSON.parse(output);
        const resultText = String(parsed.result || '').trim();
        logClaude('parsed', {
          sessionId: parsed.session_id || input.sessionId || '(none)',
          subtype: parsed.subtype,
          isError: parsed.is_error,
          durationMs: parsed.duration_ms,
          resultPreview: clipText(resultText),
          rawPreview: clipText(output),
        });
        if (!resultText) {
          reject(new Error(`Claude Code 返回为空${stderr.trim() ? `，stderr: ${stderr.trim()}` : ''}`));
          return;
        }
        resolve({
          text: resultText.slice(0, MAX_OUTPUT_CHARS),
          sessionId: parsed.session_id || input.sessionId || null,
          raw: parsed,
        });
      } catch (error) {
        reject(new Error(`Claude Code JSON 解析失败: ${String(error)}\n原始输出: ${output}`));
      }
    });
  });
}

function withConversationLock(key, task) {
  const previous = processingLocks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  processingLocks.set(key, current);
  current.finally(() => {
    if (processingLocks.get(key) === current) {
      processingLocks.delete(key);
    }
  });
  return current;
}

function isAllowed(chatType, fromAccount, groupCode) {
  if (chatType === 'group' && allowedGroups.size > 0 && !allowedGroups.has(groupCode)) {
    return false;
  }
  if (allowedUsers.size > 0 && !allowedUsers.has(fromAccount)) {
    return false;
  }
  return true;
}

async function reply(wsClient, chatType, payload, text) {
  const finalText = `${replyPrefix}${text}`;
  const ctx = makeContext(wsClient);
  if (chatType === 'group') {
    return sendYuanbaoGroupMessage({
      account,
      groupCode: payload.groupCode,
      text: finalText,
      fromAccount: account.botId,
      refMsgId: payload.msgId,
      refFromAccount: payload.fromAccount,
      ctx,
    });
  }
  return sendYuanbaoMessage({
    account,
    toAccount: payload.toAccount,
    text: finalText,
    fromAccount: account.botId,
    ctx,
  });
}

async function handleMessage(wsClient, msg, chatType) {
  const extracted = extractTextFromMsgBody({}, msg.msg_body);
  const text = extracted.rawBody.trim();
  const isAtBot = extracted.isAtBot;
  const fromAccount = (msg.from_account || '').trim();
  const groupCode = (msg.group_code || '').trim();
  const senderNickname = msg.sender_nickname?.trim();
  const conversationKey = getSessionKey(chatType, fromAccount, groupCode);

  if (!text && (!extracted.medias || extracted.medias.length === 0)) {
    debugLog('skip empty text');
    return;
  }
  if (account.botId && fromAccount === account.botId) {
    debugLog('skip self message');
    return;
  }
  if (!isAllowed(chatType, fromAccount, groupCode)) {
    log('skip unauthorized sender/group', { chatType, fromAccount, groupCode });
    return;
  }
  if (chatType === 'group' && requireMention && !isAtBot) {
    debugLog('skip group message without mention');
    return;
  }

  await withConversationLock(conversationKey, async () => {
    const target =
      chatType === 'group'
        ? { groupCode, fromAccount, msgId: msg.msg_id || msg.msg_key }
        : { toAccount: fromAccount };
    const controlCommand = parseControlCommand(text);
    if (controlCommand?.type === 'new-session') {
      clearSessionId(conversationKey);
      await reply(wsClient, chatType, target, '已切换到新会话。你下一条消息开始会使用全新的 Claude session。');
      log('已手动切换新 session', { conversationKey });
      return;
    }
    if (controlCommand?.type === 'show-session') {
      const currentSessionId = getSessionId(conversationKey);
      await reply(
        wsClient,
        chatType,
        target,
        currentSessionId
          ? `当前会话 session_id: ${currentSessionId}`
          : '当前还没有已保存的 Claude session。下一条正常消息会自动创建。'
      );
      return;
    }

    const currentSessionId = getSessionId(conversationKey);
    log('收到消息', { chatType, fromAccount, groupCode, text, sessionId: currentSessionId || '(new)' });
    logClaude('inbound', {
      conversationKey,
      sessionId: currentSessionId || '(new)',
      fromAccount,
      groupCode: groupCode || '(none)',
      senderNickname: senderNickname || '(unknown)',
      text: clipText(text),
      mediaCount: extracted.medias?.length || 0,
      medias: extracted.medias || [],
    });
    const timer = setInterval(() => {
      sendHeartbeat(wsClient, chatType, target).catch(() => undefined);
    }, 30000);

    try {
      await sendHeartbeat(wsClient, chatType, target);
      let attachments = [];
      let addDirs = [];
      if (extracted.medias?.length) {
        const downloaded = await downloadMediasToLocalFiles(
          extracted.medias,
          { ...account, mediaMaxMb: 20 },
          { media: {}, channel: {} },
          {
            verbose: (...args) => log('[media:verbose]', ...args),
            warn: (...args) => log('[media:warn]', ...args),
          }
        );
        attachments = downloaded.results.map((item, index) => ({
          path: item.path,
          contentType: item.contentType,
          mediaType: extracted.medias[index]?.mediaType || 'file',
          mediaName: extracted.medias[index]?.mediaName || undefined,
        }));
        const staged = stageAttachmentsInWorkspace(attachments, conversationKey);
        attachments = staged.stagedAttachments;
        addDirs = staged.addDirs;
        logClaude('attachments', {
          conversationKey,
          sessionId: currentSessionId || '(new)',
          attachments,
          addDirs,
        });
      }
      const result = await runClaude({
        chatType,
        fromAccount,
        groupCode,
        senderNickname,
        text,
        sessionId: currentSessionId,
        attachments,
        addDirs,
      });
      if (result.sessionId && result.sessionId !== currentSessionId) {
        setSessionId(conversationKey, result.sessionId);
      }
      logClaude('outbound', {
        conversationKey,
        sessionId: result.sessionId || currentSessionId || '(none)',
        replyPreview: clipText(result.text),
      });
      const sendResult = await reply(wsClient, chatType, target, result.text);
      if (!sendResult?.ok) {
        throw new Error(sendResult?.error || '元宝消息发送失败');
      }
      log('回复成功', {
        chatType,
        fromAccount,
        groupCode,
        sessionId: result.sessionId || currentSessionId || '(none)',
      });
    } catch (error) {
      const errText = `处理失败：${error.message || String(error)}`;
      log(errText);
      logClaude('failure', {
        conversationKey,
        sessionId: currentSessionId || '(new)',
        error: error.message || String(error),
      });
      await reply(wsClient, chatType, target, errText).catch(() => undefined);
    } finally {
      clearInterval(timer);
      await finishHeartbeat(wsClient, chatType, target);
    }
  });
}

async function createAuth() {
  const tokenData = await getSignToken(account);
  if (tokenData.bot_id) {
    account.botId = tokenData.bot_id;
  }
  return {
    bizId: 'ybBot',
    uid: tokenData.bot_id || account.botId || '',
    source: tokenData.source || 'bot',
    token: tokenData.token,
    routeEnv: account.config.routeEnv,
  };
}

async function main() {
  const auth = await createAuth();
  const wsClient = new YuanbaoWsClient({
    connection: {
      gatewayUrl: account.wsGatewayUrl,
      auth,
    },
    config: {
      maxReconnectAttempts: account.wsMaxReconnectAttempts,
    },
    callbacks: {
      onReady(data) {
        log(`元宝 WS 已连接，connectId=${data.connectId}, botId=${account.botId || 'unknown'}`);
      },
      onDispatch(pushEvent) {
        const decoded = wsPushToInboundMessage(pushEvent);
        if (!decoded) {
          debugLog('skip non-message event', pushEvent.cmd);
          return;
        }
        handleMessage(wsClient, decoded.msg, decoded.chatType).catch((error) => {
          log('处理入站消息异常', error);
        });
      },
      onStateChange(state) {
        log(`WS 状态变更: ${state}`);
      },
      onError(error) {
        log(`WS 错误: ${error.message}`);
      },
      onClose(code, reason) {
        log(`WS 关闭: code=${code}, reason=${reason}`);
      },
      onKickout(data) {
        log(`WS 被踢下线: status=${data.status}, reason=${data.reason}`);
      },
      async onAuthFailed(code) {
        log(`鉴权失效，刷新 token: code=${code}`);
        const tokenData = await forceRefreshSignToken(account);
        if (tokenData.bot_id) {
          account.botId = tokenData.bot_id;
        }
        return {
          bizId: 'ybBot',
          uid: tokenData.bot_id || account.botId || '',
          source: tokenData.source || 'bot',
          token: tokenData.token,
          routeEnv: account.config.routeEnv,
        };
      },
    },
  });

  process.on('SIGINT', () => {
    log('收到 SIGINT，准备退出');
    wsClient.disconnect();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    log('收到 SIGTERM，准备退出');
    wsClient.disconnect();
    process.exit(0);
  });

  wsClient.connect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

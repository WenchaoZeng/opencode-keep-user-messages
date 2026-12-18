# opencode-keep-user-messages

[![OpenCode V2](https://img.shields.io/badge/OpenCode-V2-blue)](https://opencode.ai/docs/)
[![TypeScript](https://img.shields.io/badge/language-TypeScript-3178c6)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

面向 OpenCode V2 的上下文压缩插件：在每次上下文压缩后保留原始用户消息，并将其放在压缩摘要之前，声明原始用户消息的优先级高于摘要。

[English README](./README.md)

## 为什么需要它

OpenCode 在长会话中会把上下文压缩成 LLM 生成的摘要，并保留最近一段原文。摘要是有损的：早期用户提出的需求、约束和精确措辞可能被改写或遗漏，而且多次压缩会不断累积偏差。

这个插件在压缩边界之外确定性地保存原始用户消息文本，不依赖摘要模型“记住”用户原话。

## 功能特性

- **确定性保留**：由插件代码归档活动会话边界之前的真实用户消息，并注入到压缩检查点之前。
- **原文优先于摘要**：注入内容明确提示模型，如果摘要与原始用户消息冲突，以原始用户消息为准。
- **兼容摘要压缩与提供商原生压缩**：支持 OpenCode 的摘要压缩，也支持 provider native compaction，且不会修改提供商返回的加密内容。
- **冻结快照**：主请求和压缩请求共享同一份冻结快照，避免压缩请求生成与原始要求不一致的摘要。
- **长会话支持**：处理多次压缩、后台压缩、模型或凭证切换等情况。
- **仅本地存储**：按会话保存 JSON 文件，原子写入，仅当前用户可读，会话删除时自动清理。
- **零配置**：安装后即可使用。

## 环境要求

- OpenCode V2，使用 `@opencode/plugin` API（已在 OpenCode 2.6.x 验证）
- 全局 OpenCode 配置目录位于 `~/.config/opencode`（或 `$XDG_CONFIG_HOME/opencode`）
- 不支持 OpenCode V1

## 安装

共提供四种安装方式。

### 方式一：从 npm 安装（推荐）

使用 OpenCode CLI 安装已发布的包：

```bash
opencode plugin add opencode-keep-user-messages@latest
```

或在全局 `~/.config/opencode/opencode.jsonc`（或项目级 `opencode.jsonc`）中添加：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-keep-user-messages"]
}
```

### 方式二：克隆仓库并软链（适合本地开发）

克隆仓库，确保 OpenCode 插件目录存在，然后把插件软链过去：

```bash
git clone https://github.com/WenchaoZeng/opencode-keep-user-messages.git
mkdir -p ~/.config/opencode/plugins
ln -s "$(pwd)/opencode-keep-user-messages/keep-user-messages.ts" \
  ~/.config/opencode/plugins/keep-user-messages.ts
```

修改克隆仓库中的文件后，重新加载 OpenCode 即可生效。

### 方式三：克隆仓库并复制文件（固定快照）

克隆仓库后直接复制文件，不使用软链：

```bash
git clone https://github.com/WenchaoZeng/opencode-keep-user-messages.git
mkdir -p ~/.config/opencode/plugins
cp opencode-keep-user-messages/keep-user-messages.ts \
  ~/.config/opencode/plugins/keep-user-messages.ts
```

### 方式四：直接让 OpenCode Agent 安装

在 OpenCode 会话中粘贴下面的提示词：

```text
帮我安装 OpenCode 插件 `opencode-keep-user-messages`。
优先使用 npm 包：执行 `opencode plugin add opencode-keep-user-messages@latest`。
如果 npm 不可用，则克隆 https://github.com/WenchaoZeng/opencode-keep-user-messages.git，并将 `keep-user-messages.ts` 软链或复制到 `~/.config/opencode/plugins/keep-user-messages.ts`（或 `$XDG_CONFIG_HOME/opencode/plugins/keep-user-messages.ts`）。
运行时的存档目录保持在 `~/.config/opencode/plugins/keep-user-messages/`，不要提交到插件仓库。
安装后重新加载 OpenCode 或重启，确认插件正常加载且没有报错。
```

OpenCode 会自动加载配置目录 `plugins` 下的插件。如果安装后没有生效，执行 `/reload` 或重启 OpenCode。

### 使用 `XDG_CONFIG_HOME`

如果 OpenCode 使用 `$XDG_CONFIG_HOME/opencode`，请把软链或副本放在 `$XDG_CONFIG_HOME/opencode/plugins/` 下；npm CLI 安装会自动使用相同的 OpenCode 配置目录。

## 工作原理

1. 插件注册 V2 的 `context` 和 `compaction` hook。
2. 当会话存在已完成的压缩检查点时，`context` hook 会归档压缩前、且位于第一条压缩后活动用户消息之前的真实用户消息。
3. 对摘要压缩，插件把归档内容拼接到 `<conversation-checkpoint>` 消息的最前面，位于 `<summary>` 之前：

   ```text
   ## 原始用户消息
   ...
   <conversation-checkpoint>
   <summary>...</summary>
   ...
   </conversation-checkpoint>
   ```

   同时附带提醒：若摘要与原始用户消息冲突，以原始用户消息为准；`<recent-context>` 中的 `[User]:` 条目与原始用户消息一致，按时间顺序靠后的要求覆盖先前冲突的要求。
4. 对 provider native compaction，插件会在上下文最前面插入一条包含相同归档内容和优先级提醒的 synthetic 用户消息，不改动提供商加密的 compression 数据。
5. `compaction` hook 只读复用冻结快照，不会在压缩请求中重写归档。
6. 收到 `session.deleted` 事件时删除对应会话的存档文件。

### 存档位置

存档保存在 OpenCode 配置目录下，不在 Git 仓库中：

```text
~/.config/opencode/plugins/keep-user-messages/<sessionID>.json
```

如果设置了 `XDG_CONFIG_HOME`，则为：

```text
$XDG_CONFIG_HOME/opencode/plugins/keep-user-messages/<sessionID>.json
```

文件只包含该会话归档的用户消息 ID 和文本，采用原子写入，权限为文件 `0600`、目录 `0700`。

## 注意事项与已知限制

- 只保留**用户消息文本**；assistant/tool 输出、图片、附件和 skill 正文不会归档。
- 压缩本身仍走 OpenCode 原生流程；插件只负责恢复原始用户消息，不替换摘要。
- 每次压缩后请求都会重新注入所有已归档的用户消息。用户消息很长、会话很多时，会额外消耗上下文 token。
- OpenCode 也会把最近保留的消息序列化到检查点的 `<recent-context>` 里。插件有意在 `## 原始用户消息` 中保留全量用户消息，因此最近保留窗口内的用户消息也会同时出现在 `<recent-context>` 中。这是有意接受的重复而非去重目标：它让所有用户消息保持在同一个权威的时间顺序列表中，而不是把最近要求降级到较弱的历史上下文定位里。注入提醒会说明 `<recent-context>` 中的 `[User]:` 条目与原始用户消息一致，以及冲突时的优先顺序。
- 仅支持 OpenCode V2，其插件 API 可能随版本变化。

## 开发

插件是单个 TypeScript 文件，没有构建步骤。

1. 在本仓库修改 `keep-user-messages.ts`。
2. 将它软链到 `~/.config/opencode/plugins/keep-user-messages.ts`（或复制过去）。
3. 修改后重新加载 OpenCode。

运行时的存档位于 OpenCode 配置目录，不在本仓库内。

### 发布

使用 `publish.sh` 校验并发布到 npm：

```bash
./publish.sh --dry-run   # 只检查语法和 npm 打包内容，不发布
./publish.sh             # 发布当前版本
./publish.sh patch       # 升级 patch 版本，提交、打 tag 并发布
./publish.sh 1.2.0       # 使用指定版本，提交、打 tag 并发布
```

正式发布要求 Git 工作区干净，并且已登录官方 npm registry。如果本机 npm 配置了镜像（例如 `npmmirror`），请显式登录官方 registry：

```bash
npm login --registry=https://registry.npmjs.org/
```

`publish.sh` 始终发布到 `https://registry.npmjs.org/`，不受本地 `npm config get registry` 配置影响。脚本发布成功后会在本地创建提交和 `v<version>` tag，并自动执行 `git push && git push --tags`。

## 许可证

[MIT](./LICENSE)

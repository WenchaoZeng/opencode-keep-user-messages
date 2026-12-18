# opencode-keep-user-messages

[![OpenCode V2](https://img.shields.io/badge/OpenCode-V2-blue)](https://opencode.ai/docs/)
[![TypeScript](https://img.shields.io/badge/language-TypeScript-3178c6)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

An OpenCode V2 plugin that preserves original user messages verbatim across context compaction and re-injects them with priority over the compaction summary.

Read this in [简体中文](./README.zh-CN.md).

## Why

OpenCode compacts long sessions into an LLM-generated summary plus a recent-context tail. Summaries are lossy: requirements, constraints, and exact wording from earlier user messages can be paraphrased or dropped, and repeated compactions compound the drift.

This plugin keeps the original user message text across compaction boundaries. It is deterministic — user messages are preserved by plugin code, not by asking the summarizer to remember them.

## Features

- **Deterministic retention**: archives real user messages from before the active conversation boundary and injects them before the compaction checkpoint.
- **Priority over the summary**: the injected block explicitly tells the model that original user messages override the summary if they conflict.
- **Summary and native compaction**: supports OpenCode's summary compaction and provider-native compaction windows without modifying encrypted provider content.
- **Frozen snapshots**: main requests and compaction requests share the same frozen snapshot, so a summary request cannot drift from the original requirements.
- **Long-session handling**: supports repeated compaction, background compaction, and model/credential changes.
- **Local-only storage**: per-session JSON archives written atomically with owner-only permissions and removed when the session is deleted.
- **Zero configuration**: install and go.

## Requirements

- OpenCode V2 with the `@opencode/plugin` API (tested with OpenCode 2.6.x).
- Global OpenCode config directory at `~/.config/opencode` (or `$XDG_CONFIG_HOME/opencode`).
- Not compatible with OpenCode V1.

## Installation

Clone the repository:

```bash
git clone https://github.com/<your-username>/opencode-keep-user-messages.git
```

Create the OpenCode plugins directory if it does not exist, then symlink the plugin into it:

```bash
mkdir -p ~/.config/opencode/plugins
ln -s "$(pwd)/opencode-keep-user-messages/keep-user-messages.ts" \
  ~/.config/opencode/plugins/keep-user-messages.ts
```

Alternatively, copy the file instead of symlinking:

```bash
mkdir -p ~/.config/opencode/plugins
cp opencode-keep-user-messages/keep-user-messages.ts \
  ~/.config/opencode/plugins/keep-user-messages.ts
```

OpenCode loads plugins in the config `plugins` directory automatically. If the plugin is not picked up after installation, run `/reload` or restart OpenCode.

### Using `XDG_CONFIG_HOME`

If OpenCode uses `$XDG_CONFIG_HOME/opencode`, place the symlink or copy under `$XDG_CONFIG_HOME/opencode/plugins/` instead.

## How it works

1. The plugin registers V2 `context` and `compaction` hooks.
2. When a session has a completed compaction checkpoint, the `context` hook archives the real user messages that come before the first active post-compaction user message.
3. For summary compaction, the plugin prepends the archived messages to the `<conversation-checkpoint>` message, before `<summary>`:

   ```text
   ## 原始用户消息
   ...
   <conversation-checkpoint>
   <summary>...</summary>
   ...
   </conversation-checkpoint>
   ```

   It also adds a reminder that original user messages take priority if the summary conflicts with them, and that `[User]:` entries in `<recent-context>` match the original user messages with later requirements taking precedence.
4. For provider-native compaction, the plugin prepends a synthetic user message with the same archived content and priority reminder, leaving the provider's encrypted compaction data untouched.
5. The `compaction` hook reuses the frozen snapshot for the compaction request without rewriting it.
6. On `session.deleted`, the session archive is removed.

### Archive location

Archives are stored outside the repository, under the OpenCode config directory:

```text
~/.config/opencode/plugins/keep-user-messages/<sessionID>.json
```

or `$XDG_CONFIG_HOME/opencode/plugins/keep-user-messages/<sessionID>.json` when `XDG_CONFIG_HOME` is set.

Each file contains only the session's archived user message IDs and text, is written atomically, and uses owner-only permissions (`0600` for files, `0700` for the directory).

## Notes and limitations

- Only **user message text** is preserved. Assistant/tool output, images, attachments, and skill bodies are not archived by this plugin.
- Compaction itself still uses OpenCode's native flow; the plugin only restores original user messages and does not replace the summary.
- All archived user messages are re-injected on post-compaction requests. Very long sessions with large user messages will use additional context tokens.
- OpenCode also serializes recent messages into `<recent-context>` inside the checkpoint. The plugin intentionally keeps the full user-message list in `## 原始用户消息`, so user messages in that recent tail also appear in `<recent-context>`. This is accepted duplication rather than a deduplication target: it keeps all user messages in one authoritative chronological list instead of moving recent requirements into a weaker historical-context framing. The injected reminder clarifies that `[User]:` entries in `<recent-context>` match the original user messages and how conflicts are ordered.
- Only OpenCode V2 is supported. Plugin APIs may change between OpenCode versions.

## Development

The plugin is a single TypeScript file with no build step.

1. Edit `keep-user-messages.ts` in this repository.
2. Symlink it into `~/.config/opencode/plugins/keep-user-messages.ts` (or copy it).
3. Reload OpenCode after changes.

Runtime archives are stored under the OpenCode config directory, not in this repository.

## License

[MIT](./LICENSE)

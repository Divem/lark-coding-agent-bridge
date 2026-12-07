# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).
See [CONTRIBUTING.md](CONTRIBUTING.md) for the versioning and release rules.

## [Unreleased]

## [0.10.0] - 2026-12-07

### Features

- feat: 飞书单聊富文本、表情与图文混排消息按原顺序归一化送达，支持仅附件消息
- feat: 完整委托接通图片/文本/PDF/Office/音视频附件原件（受权分块上传，失败说明具体附件与原因）
- feat: 附件接收记录持久化，重启后按证据恢复准备，未知提交不重放
- feat: 附件下载预算与缓存策略（bounded-download），复用飞书资源缓存与哈希校验

### Other Changes

- test: 富文本、接收记录、附件解析与委托适配契约测试配套

## [0.9.0] - 2026-12-06

### Features

- feat: /resume 会话列表显示会话名（别名 > 桌面标题 > 首个任务摘要）
- feat: ChatPage 委托拒绝原因透传展示与 /status 会话忙闲

### Other Changes

- docs: README 补充 ChatPage 委托、会议智能体与本地 Web 控制台说明

## [0.8.0] - 2026-12-03

### Features

- Add ChatPage browser and full desktop delegation profiles with conversation continuation, workspace selection, browser switching, screenshots, quick actions, and recovery after restarts.
- Add desktop conversation browsing and turn-following notifications through `/sessions`.
- Compact ChatPage task cards with combined status and elapsed time, masked task identifiers, and foldable step details.
- Add versioning and release rules, release scripts, and a tag-triggered release workflow.
- Automatically derive release versions from conventional commits and generate changelog sections on pushes to `main`.
- Deliver the build package and source archive to Feishu when the Lark secrets are configured.

### Bug Fixes

- Preserve ChatPage task identity, pending work, and final responses across uncertain delivery and Bridge restarts.
- Improve streaming startup failure recovery and pending-queue handling.

### Other Changes

- Document ChatPage setup, browser switching, desktop history, and mobile commands in English and Chinese.

## [0.7.1] - 2026-11-25

- Baseline release. Earlier releases predate this changelog.

# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).
See [CONTRIBUTING.md](CONTRIBUTING.md) for the versioning and release rules.

## [Unreleased]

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

# Hi0 Computer License & Third-Party Software Notices

## Hi0 Computer Open-Source License

Copyright (c) 2026 Hi0 Contributors.

Hi0 Computer (`Hi0.app`, `@hi0/space-console`, `@hi0/wland-hub`, `@hi0/mcp-server`, `@hi0/protocol`, `@hi0/float-surface`, `@hi0/website`, and container scripts) is licensed under the **Apache License, Version 2.0** (https://www.apache.org/licenses/LICENSE-2.0). See the repository `LICENSE` file for full terms.

Hi0 incorporates or interacts with open-source software, fonts, icons, and container runtime components. This document provides the required copyright notices, license information, source-code availability notices, and trademark disclaimers for third-party materials used in Hi0.

---

## 1. Core Copyleft / Weak-Copyleft Components (Source Availability)

### wland & wlandr (`v0.1.0-261208-e72f4c9`)
- **Author:** Pooya Parsa (`pooya@pi0.io`)
- **Upstream Source:** https://github.com/pithings/wland (tag `v0.1.0-261208-e72f4c9`)
- **Licenses:** **MPL-2.0** (Zig sources `core/`, `server/`, `build.zig`, and compiled binaries `wland.wasm` and `wlandr`) and **MIT** (client TypeScript/JavaScript modules and remaining files). Wayland protocol XML files retain their respective upstream licenses.
- **Usage in Hi0:** Hi0 uses unmodified upstream `wland` (`wland.wasm` and JS client) and unmodified upstream `wlandr` (`wlandr-linux-arm64`) as part of a Larger Work under Section 3.3 of the Mozilla Public License 2.0.
- **Source Code:** Complete corresponding source code for `wland` and `wlandr` is publicly available at https://github.com/pithings/wland/tree/v0.1.0-261208-e72f4c9.
- **License Text:** https://mozilla.org/MPL/2.0/

### Isolated Linux Container Base & System Packages (`container/Containerfile`)
Hi0 runs GUI and CLI applications inside an isolated Linux container built on official **Debian 13 (`debian:trixie-slim`)** repositories. Hi0's host application communicates with container processes exclusively over standard process/network/IPC boundaries (WebSocket, HTTP, stdio MCP, Unix sockets) and does not link against GPL/LGPL libraries in Hi0's host binaries.

The container image contains unmodified upstream packages from Debian Trixie (`main`), including but not limited to:
- **Chromium** — BSD-3-Clause and third-party open-source licenses
- **Foot** — MIT License
- **GNU/Linux & GNOME/Desktop components** (`nautilus`, `thunar`, `eog`, `gnome-text-editor`, `papers`, `file-roller`, `wl-clipboard`, `iptables`, `iproute2`, `procps`, `dbus`, `at-spi2-core`, `xdg-desktop-portal`, `xdg-desktop-portal-gtk`, `adwaita-icon-theme`, `bibata-cursor-theme`, `xwayland-satellite`) — GPL-2.0 / GPL-3.0 / LGPL-2.1 / LGPL-3.0 / MPL-2.0 / CC-BY-SA-3.0
- **Papirus Icon Theme (`20260801`, standalone `Papirus-Dark` with Nordic folder palette)** — GPL-3.0 (https://github.com/PapirusDevelopmentTeam/papirus-icon-theme; upstream `LICENSE` and `AUTHORS` preserved at `/usr/share/icons/Papirus-Dark/`)
- **Colloid GTK Theme (`2026-08-08`, `Colloid-Dark-Compact`)** — GPL-3.0 (https://github.com/vinceliuice/Colloid-gtk-theme)
- **Starship Shell Prompt** — ISC License (https://github.com/starship/starship)
- **Python 3** — Python Software Foundation License v2 (PSF-2.0)
- **Container Fonts** (`fonts-inter`, `fonts-jetbrains-mono`, `fonts-noto-cjk`, `fonts-noto-color-emoji`, `fonts-dejavu-core`) — SIL OFL 1.1 / Apache-2.0 / Bitstream Vera License

**Corresponding Source Availability:** All Debian packages in the Hi0 container image are installed unmodified from the official Debian Trixie archive. Their complete corresponding source code and exact per-package copyright files (`/usr/share/doc/<package>/copyright`) are available inside the container image and via the official Debian source archives:
- https://deb.debian.org/debian/
- https://snapshot.debian.org/

---

## 2. Apache-2.0 Licensed Components

### Vercel Labs `fx` & `libfx` (`v0.0.17` / `0.0.18`)
- **Project:** https://github.com/vercel-labs/fx
- **Packages / Binaries:** `libfx@0.0.18`, `@libfx/libfx-darwin-arm64@0.0.18`, `fx` Linux aarch64 binary (`v0.0.17`)
- **License:** Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

### Apple `container` CLI (`v1.7.1`, Host Runtime Dependency on macOS)
- **Project:** https://github.com/apple/container
- **License:** Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
- **Usage & Mirroring:** Invoked as an external host virtualization CLI on Apple Silicon macOS (macOS 15+). For reliable first-run installation, Hi0 may mirror the unmodified official Apple-signed installer (`container-1.7.1-installer-signed.pkg`, verified via SHA-256) on `dl.hi0.dev` and launch the standard macOS Installer wizard with user consent.

### Kata Containers Default Linux Kernel (`v4.3.1` / `vmlinux-6.18.56-208-debug`)
- **Project:** https://github.com/kata-containers/kata-containers (Linux kernel source under GPL-2.0-only; Kata Containers tooling under Apache-2.0)
- **Usage & Mirroring:** Unmodified official ARM64 guest Linux kernel binary used by Apple `container` to boot the isolated Linux micro-VM. Mirrored unmodified for fast fallback installation with SHA-256 verification. Complete upstream source code is available at https://github.com/kata-containers/kata-containers/releases/tag/4.3.1 and https://kernel.org.

---

## 3. Vendored UI Code, Icons, Fonts, and Media

### ARC Library Components (`apps/space-console/src/vendor/arc`)
- **Author:** Copyright (c) 2026 Elia Kuratli
- **Source:** https://github.com/kuratlielia/arc-library
- **License:** MIT License (full license text preserved in `apps/space-console/src/vendor/arc/LICENSE`)

### LobeHub Icons (`apps/space-console/src/assets/ai-icons/*.svg`)
- **Source:** https://github.com/lobehub/lobe-icons (`@lobehub/icons`)
- **License:** MIT License
- **Trademark Notice:** All third-party product names, logos, and brand marks (including Claude, OpenAI, Cursor, Windsurf, DeepSeek, Kimi, Qwen, GitHub Copilot, Cline, Kiro, Trae, Antigravity, OpenClaw, CodeBuddy, WorkBuddy, Qoder, Gemini CLI, OpenCode) are trademarks or registered trademarks of their respective owners. Their inclusion indicates integration or compatibility only and does not imply affiliation or endorsement.

### Simple Icons (`simple-icons@16.39.0`)
- **Source:** https://simpleicons.org
- **License:** CC0-1.0 (for icon SVG data). Brand trademarks remain the property of their respective owners.

### Fonts (SIL Open Font License 1.1)
- **Schibsted Grotesk** — Copyright 2022 Schibsted Media Group (https://github.com/schibsted/Schibsted-Grotesk), licensed under **SIL OFL 1.1** (used in `@hi0/website`).
- **Fragment Mono** — Copyright 2022 The Fragment Mono Project Authors (https://github.com/weiweihuanghuang/fragment-mono), licensed under **SIL OFL 1.1** (used in `@hi0/website`).
- **Geist / Geist Mono** — Copyright Vercel Inc. (https://vercel.com/font), licensed under **SIL OFL 1.1** (used in `@hi0/float-surface` demo).
- **Inter** (`v4.0`) — Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter), licensed under **SIL OFL 1.1** (bundled offline for Hi0 Artifacts).
- **DM Sans** (`v4.0`) — Copyright 2014 The DM Sans Project Authors (https://github.com/googlefonts/dm-fonts), licensed under **SIL OFL 1.1** (bundled offline for Hi0 Artifacts).
- **Space Grotesk** (`v2.0`) — Copyright 2020 The Space Grotesk Project Authors (https://github.com/floriankarsten/space-grotesk), licensed under **SIL OFL 1.1** (bundled offline for Hi0 Artifacts).

### Offline Artifact Runtime Libraries (`packages/wland-hub/assets/artifact-libs/`)
Bundled locally for zero-CDN, offline-first rendering of interactive Hi0 Artifacts:
- **React & ReactDOM** (`v18.3.1`) — MIT License (Meta Platforms, Inc.)
- **Sucrase** (`v3.35.0`) — MIT License (Alan Pierce)
- **Twind** (`v1.0.8`) — MIT License (Twind Contributors)
- **Lucide** (`v0.469.0`) — ISC License (Lucide Contributors; portions MIT Feather)
- **Chart.js** (`v4.5.0`) — MIT License (Chart.js Contributors)
- **Recharts** (`v2.15.1`, with `prop-types` `v15.8.1`) — MIT License (Recharts Group / Facebook, Inc.)
- **D3** (`v7.9.0`) — ISC License (Mike Bostock)
- **Three.js** (`r188`) — MIT License (three.js authors)
- **Mermaid** (`v11.17.2`) — MIT License (Knut Sveidqvist / Mermaid Contributors)
- **Pele** (`v1.13.0`) — MIT License (kepano; includes ISC Lucide icon)
- **KaTeX** (`v0.16.21`) — MIT License (Khan Academy and contributors)
- **Grid.js** (`v5.0.2`) — MIT License (Afshin Mehrabani)
- **Marked** (`v15.0.12`) — MIT License (MarkedJS / Christopher Jeffrey)
- **PapaParse** (`v5.5.2`) — MIT License (Matthew Holt)
- **Lodash** (`v4.17.21`) — MIT License (OpenJS Foundation and contributors)

---

## 4. Permissive JavaScript / TypeScript Runtime Dependencies

The shipped Hi0 runtime (`@hi0/space-console`, `@hi0/wland-hub`, `@hi0/mcp-server`, `@hi0/protocol`, `@hi0/float-surface`) depends on the following permissive open-source packages:

### MIT License
| Package | Version(s) | Author / Project |
| :--- | :--- | :--- |
| `react`, `react-dom`, `scheduler` | `19.3.1`, `0.28.0` | Meta Platforms, Inc. (https://react.dev) |
| `@radix-ui/*`, `radix-ui` | `1.x`–`2.x` | WorkOS / Radix UI (https://radix-ui.com/primitives) |
| `motion`, `framer-motion`, `motion-dom`, `motion-utils` | `13.4.0`–`13.5.1` | Matt Perry / Motion (https://github.com/motiondivision/motion) |
| `@dnd-kit/core`, `@dnd-kit/accessibility`, `@dnd-kit/utilities` | `6.3.1`, `3.1.1`, `3.2.2` | Claudéric Demers (https://github.com/clauderic/dnd-kit) |
| `@floating-ui/core`, `dom`, `react-dom`, `utils` | `1.8.0`, `2.1.9`, `0.2.12` | atomiks (https://floating-ui.com) |
| `overlayscrollbars`, `overlayscrollbars-react` | `2.17.1`, `0.5.8` | Rene Haas / KingSora (https://kingsora.github.io/OverlayScrollbars) |
| `ws` | `8.23.1` | Einar Otto Stangvik (https://github.com/websockets/ws) |
| `zod` | `4.6.7` | Colin McDonnell (https://zod.dev) |
| `cn` | `0.4.0` | shadcn-ui (https://github.com/shadcn-ui/cn) |
| `csstype` | `3.2.4` | Fredrik Nicol (https://github.com/frenic/csstype) |
| `aria-hidden`, `get-nonce`, `react-remove-scroll`, `react-remove-scroll-bar`, `react-style-singleton`, `use-callback-ref`, `use-sidecar` | `1.x`–`2.x` | Anton Korzunov / theKashey |
| `detect-node-es` | `1.1.0` | Ilya Kantor |
| Node.js Runtime *(if bundled or invoked on host)* | `>=22` | OpenJS Foundation / Node.js contributors (https://nodejs.org) |

### ISC License
| Package | Version | Author / Project |
| :--- | :--- | :--- |
| `lucide-react` | `1.47.0` | Eric Fennis / Lucide Contributors (https://lucide.dev) |

### 0BSD License
| Package | Version | Author / Project |
| :--- | :--- | :--- |
| `tslib` | `2.9.1` | Microsoft Corp. (https://www.typescriptlang.org) |

---

## 5. On-Demand User-Installed Applications (Hi0 Store)

Applications listed in the Hi0 Store (`container/app-catalog.json` and `container/capability-packs.json`) are **not** bundled into Hi0. When a user explicitly chooses to install an application or capability pack, Hi0 downloads it directly from official upstream repositories (such as Debian APT or the vendor's official distribution channel). Each user-installed application remains governed by its own upstream license.

---

## 6. Personal Agent Architectural & Adapted Pattern Attributions (Apache-2.0 / MIT)

Hi0's Personal Agent cognitive architecture, protocol contracts, and security guardrails incorporate architectural concepts and adapted sanitization/recall/verification patterns informed by the following Apache-2.0 and MIT licensed open-source projects:

### Apache License 2.0

```text
========================================================================
n8n Nod (https://github.com/n8n-io/nod)
Licensed under the Apache License, Version 2.0.
Copyright (c) n8n GmbH and contributors.
Architectural concepts and adapted sanitization/recall patterns in
packages/hi0-managed-agent/src/{memory,skills,trust,ledger},
packages/wland-hub/src/web-vault, and packages/protocol/src/ include
modifications derived from n8n-io/nod under Apache-2.0.
========================================================================
Apache Maka (Incubating) (https://github.com/apache/maka)
Licensed under the Apache License, Version 2.0.
Copyright (c) The Apache Software Foundation.
Two-phase CallerIntent outcome/cleanup state machine concepts,
cache-preserving memory snapshot designs, and zero-LLM script watcher
patterns are informed by Apache Maka.
========================================================================
Block Goose (https://github.com/aaif-goose/goose)
Licensed under the Apache License, Version 2.0.
Copyright (c) Block, Inc. / AAIF and contributors.
Bounded non-recursive helper execution and independent verification
loop concepts are informed by Block Goose.
========================================================================
Eigent (https://github.com/eigent-ai/eigent)
Licensed under the Apache License, Version 2.0.
Copyright (c) Eigent / CAMEL-AI contributors.
Consecutive decomposition failure circuit-breaker concepts and live
human-takeover browser handoff patterns are informed by Eigent.
========================================================================
```

### MIT License

```text
========================================================================
NousResearch Hermes Agent (https://github.com/NousResearch/hermes-agent)
Licensed under the MIT License.
Copyright (c) Nous Research and contributors.
Context compaction summary structure, background memory write-approval
staging, monotonic budget tightening, quiet-hours DND, and idle-sleep
heartbeat concepts are informed by NousResearch Hermes Agent.
========================================================================
OpenClaw (https://github.com/openclaw/openclaw)
Licensed under the MIT License.
Copyright (c) OpenClaw contributors.
Resumable workflow and time-bounded execution approval expiry concepts
are informed by OpenClaw.
========================================================================
Browser-Use (https://github.com/browser-use/browser-use)
Licensed under the MIT License.
Copyright (c) Browser-Use contributors.
Origin-scoped credential isolation and 2FA/TOTP browser automation
security boundary analysis are informed by Browser-Use.
========================================================================
```

---

## 7. Standard License Texts (Reference)

- **MIT License:** https://opensource.org/license/mit
- **ISC License:** https://opensource.org/license/isc-license-txt
- **Apache License 2.0:** https://www.apache.org/licenses/LICENSE-2.0
- **Mozilla Public License 2.0 (MPL-2.0):** https://www.mozilla.org/en-US/MPL/2.0/
- **SIL Open Font License 1.1:** https://openfontlicense.org/open-font-license-official-text/
- **CC0 1.0 Universal:** https://creativecommons.org/publicdomain/zero/1.0/
- **0BSD License:** https://opensource.org/license/0bsd

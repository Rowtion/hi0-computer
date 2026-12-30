#!/usr/bin/env bash
# Send a debug command to a running Hi0Fusion launched with --debug-hooks.
#   bash apps/mac-shell/fusion-debug.sh present-active
#   bash apps/mac-shell/fusion-debug.sh corner:topRight
set -euo pipefail
CMD="${1:?usage: fusion-debug.sh <command[:arg]>}"
swift - "$CMD" <<'SWIFT'
import Foundation
let cmd = CommandLine.arguments[1]
DistributedNotificationCenter.default().postNotificationName(Notification.Name("app.hi0.fusion.debug"), object: cmd, userInfo: nil, deliverImmediately: true)
SWIFT

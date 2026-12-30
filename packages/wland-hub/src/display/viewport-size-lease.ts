export interface ViewportDimensions {
  width: number;
  height: number;
  dpr?: number;
}

interface ViewportLeaseMemberInput<TPayload = undefined> {
  /** Passive mini previews NEVER claim resize leadership or send desktop size overrides. */
  passivePreview?: boolean;
  /** Whether this viewer is eligible to hold the lease (e.g. not stateOnly/readOnly/closing). */
  eligible: boolean;
  /** Whether this viewer is currently visible (not hidden/suspended). */
  visible: boolean;
  /** Explicit focus state (`true` focused, `false` unfocused, `null` unspecified/legacy). */
  focused: boolean | null;
  /** Whether this viewer is a primary desktop viewer (vs side-pane / shadow / MCP sidebar). */
  isDesktopViewer: boolean;
  /** Whether this viewer currently holds interactive control authority (`canForwardInput`). */
  canControl?: boolean;
  connectedAt?: number;
  lastInteractionAt?: number;
  lastResizeAt?: number;
  viewport?: ViewportDimensions;
  payload?: TPayload;
}

interface ViewportLeaseMemberState<TPayload = undefined> {
  passivePreview: boolean;
  eligible: boolean;
  visible: boolean;
  focused: boolean | null;
  isDesktopViewer: boolean;
  canControl: boolean;
  connectedAt: number;
  lastInteractionAt: number;
  lastResizeAt: number;
  viewport?: ViewportDimensions;
  payload?: TPayload;
}

/**
 * Monotonic viewport score used for resize leadership election across both Wayland
 * (`DisplayMux`) and Host GPU Browser (`host-browser-routes`).
 * Heavily penalizes abnormally squashed/ultra-flat viewports (e.g. 1267x454) so a full
 * desktop Hi0 window always wins resize leadership over them without ping-pong.
 */
export function scoreViewportForResizeLeader(
  vp?: { width: number; height: number },
): number {
  if (!vp || vp.width <= 0 || vp.height <= 0) return 0;
  const area = vp.width * vp.height;
  const aspect = vp.width / vp.height;
  if (vp.height < 520 || aspect > 2.35) {
    return area * 0.4;
  }
  return area;
}

/**
 * Unified single-source-of-truth viewport resize lease shared by `DisplayMux` and
 * `host-browser-routes`. Guarantees:
 * - Viewers marked `passivePreview: true` NEVER claim resize leadership or override sizes.
 * - Full desktop focused/interactive windows win monotonically via `scoreViewportForResizeLeader`.
 * - Leader disconnect/hide falls back cleanly to the best remaining eligible viewer.
 */
export class ViewportSizeLease<TKey, TPayload = undefined> {
  private readonly members = new Map<TKey, ViewportLeaseMemberState<TPayload>>();
  private leaderKey: TKey | null = null;

  register(key: TKey, input: ViewportLeaseMemberInput<TPayload>): void {
    this.members.set(key, {
      passivePreview: input.passivePreview === true,
      eligible: input.eligible,
      visible: input.visible,
      focused: input.focused,
      isDesktopViewer: input.isDesktopViewer,
      canControl: input.canControl ?? true,
      connectedAt: input.connectedAt ?? Date.now(),
      lastInteractionAt: input.lastInteractionAt ?? 0,
      lastResizeAt: input.lastResizeAt ?? 0,
      ...(input.viewport ? { viewport: input.viewport } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
    });
  }

  unregister(key: TKey): TKey | null {
    this.members.delete(key);
    if (this.leaderKey === key) {
      this.leaderKey = null;
      return this.electFallbackLeader();
    }
    return this.leaderKey;
  }

  get(key: TKey): ViewportLeaseMemberState<TPayload> | undefined {
    return this.members.get(key);
  }

  getLeaderKey(): TKey | null {
    return this.leaderKey;
  }

  update(key: TKey, patch: Partial<ViewportLeaseMemberInput<TPayload>>): void {
    const member = this.members.get(key);
    if (!member) return;
    if (patch.passivePreview !== undefined) member.passivePreview = patch.passivePreview;
    if (patch.eligible !== undefined) member.eligible = patch.eligible;
    if (patch.visible !== undefined) member.visible = patch.visible;
    if (patch.focused !== undefined) member.focused = patch.focused;
    if (patch.isDesktopViewer !== undefined) member.isDesktopViewer = patch.isDesktopViewer;
    if (patch.canControl !== undefined) member.canControl = patch.canControl;
    if (patch.lastInteractionAt !== undefined) member.lastInteractionAt = patch.lastInteractionAt;
    if (patch.lastResizeAt !== undefined) member.lastResizeAt = patch.lastResizeAt;
    if (patch.viewport !== undefined) member.viewport = patch.viewport;
    if (patch.payload !== undefined) member.payload = patch.payload;
  }

  recordViewport(key: TKey, viewport: ViewportDimensions, payload?: TPayload): void {
    const member = this.members.get(key);
    if (!member) return;
    member.viewport = viewport;
    if (payload !== undefined) {
      member.payload = payload;
    }
  }

  markResizeApplied(key: TKey, now = Date.now()): void {
    const member = this.members.get(key);
    if (!member || member.passivePreview) return;
    member.lastResizeAt = now;
  }

  isEligibleLeader(key: TKey): boolean {
    const member = this.members.get(key);
    return Boolean(member && this.isMemberEligible(member));
  }

  private isMemberEligible(member: ViewportLeaseMemberState<TPayload>): boolean {
    return !member.passivePreview && member.eligible && member.visible;
  }

  private hasOtherVisibleMember(excludeKey: TKey): boolean {
    for (const [otherKey, member] of this.members.entries()) {
      if (otherKey === excludeKey) continue;
      if (this.isMemberEligible(member) && member.focused !== false) {
        return true;
      }
    }
    return false;
  }

  electFallbackLeader(): TKey | null {
    let bestKey: TKey | null = null;
    let bestMeta: ViewportLeaseMemberState<TPayload> | null = null;

    for (const [candidate, meta] of this.members.entries()) {
      if (!this.isMemberEligible(meta)) continue;
      if (!bestMeta) {
        bestKey = candidate;
        bestMeta = meta;
        continue;
      }
      if (meta.canControl !== bestMeta.canControl) {
        if (meta.canControl) {
          bestKey = candidate;
          bestMeta = meta;
        }
        continue;
      }
      if (meta.isDesktopViewer !== bestMeta.isDesktopViewer) {
        if (meta.isDesktopViewer) {
          bestKey = candidate;
          bestMeta = meta;
        }
        continue;
      }
      const candFocused = meta.focused === true ? 2 : meta.focused === null ? 1 : 0;
      const bestFocused = bestMeta.focused === true ? 2 : bestMeta.focused === null ? 1 : 0;
      if (candFocused !== bestFocused) {
        if (candFocused > bestFocused) {
          bestKey = candidate;
          bestMeta = meta;
        }
        continue;
      }
      if (meta.lastInteractionAt !== bestMeta.lastInteractionAt) {
        if (meta.lastInteractionAt > bestMeta.lastInteractionAt) {
          bestKey = candidate;
          bestMeta = meta;
        }
        continue;
      }
      const candScore = scoreViewportForResizeLeader(meta.viewport);
      const bestScore = scoreViewportForResizeLeader(bestMeta.viewport);
      if (candScore !== bestScore) {
        if (candScore > bestScore) {
          bestKey = candidate;
          bestMeta = meta;
        }
        continue;
      }
      if (meta.connectedAt > bestMeta.connectedAt) {
        bestKey = candidate;
        bestMeta = meta;
      }
    }

    this.leaderKey = bestKey;
    return bestKey;
  }

  releaseIfLeader(key: TKey): TKey | null {
    if (this.leaderKey !== key) return this.leaderKey;
    this.leaderKey = null;
    return this.electFallbackLeader();
  }

  promoteOnInteraction(
    key: TKey,
    options?: { requireDesktopViewer?: boolean; now?: number },
  ): { promoted: boolean; changed: boolean; state?: ViewportLeaseMemberState<TPayload> } {
    const member = this.members.get(key);
    if (!member || member.passivePreview || !member.eligible) {
      return { promoted: false, changed: false };
    }
    if (options?.requireDesktopViewer && !member.isDesktopViewer) {
      return { promoted: false, changed: false };
    }

    const now = options?.now ?? Date.now();
    member.visible = true;
    member.focused = true;
    member.lastInteractionAt = now;

    const prevLeader = this.leaderKey;
    if (prevLeader !== null && prevLeader !== key) {
      const prevMeta = this.members.get(prevLeader);
      if (prevMeta && prevMeta.focused === true) {
        prevMeta.focused = false;
      }
    }
    this.leaderKey = key;
    return { promoted: true, changed: prevLeader !== key, state: member };
  }

  canLeadResize(
    key: TKey,
    options?: {
      explicitFocused?: boolean;
      allowSoleUncontrolled?: boolean;
      enforceControlAuthority?: boolean;
    },
  ): boolean {
    const meta = this.members.get(key);
    if (!meta || !this.isMemberEligible(meta)) {
      return false;
    }

    const explicitFocused = options?.explicitFocused;
    if (explicitFocused === false && this.hasOtherVisibleMember(key)) {
      return false;
    }

    const leaderMeta = this.leaderKey !== null ? this.members.get(this.leaderKey) : undefined;
    if (
      this.leaderKey === null ||
      !leaderMeta ||
      !this.isMemberEligible(leaderMeta)
    ) {
      if (options?.enforceControlAuthority && !meta.canControl) {
        if (!options.allowSoleUncontrolled || this.members.size > 1) {
          return false;
        }
      }
      this.leaderKey = key;
      return true;
    }

    if (this.leaderKey === key) {
      return true;
    }

    if (options?.enforceControlAuthority) {
      if (meta.canControl && !leaderMeta.canControl) {
        this.leaderKey = key;
        return true;
      }
      if (!meta.canControl && leaderMeta.canControl) {
        return false;
      }
    }

    const thisDesktop = meta.isDesktopViewer;
    const leaderDesktop = leaderMeta.isDesktopViewer;

    // Explicitly focused viewer claims leadership cleanly
    if (explicitFocused === true && (thisDesktop || !leaderDesktop || leaderMeta.focused !== true)) {
      if (leaderMeta.focused === true) {
        leaderMeta.focused = false;
      }
      this.leaderKey = key;
      return true;
    }

    // Desktop viewer beats side-pane viewer unless side-pane is explicitly focused and desktop isn't
    if (thisDesktop && !leaderDesktop && leaderMeta.focused !== true) {
      this.leaderKey = key;
      return true;
    }

    // If leader has explicit focus or recent user interaction, non-focused secondary viewers stay out
    if (leaderMeta.focused === true && meta.focused !== true) {
      return false;
    }
    if (leaderMeta.lastInteractionAt > 0 && meta.lastInteractionAt < leaderMeta.lastInteractionAt) {
      return false;
    }

    // Two concurrent desktop viewers without explicit focus (e.g. Preview app + background tab):
    // strictly monotonic viewport-score upgrade lets a full desktop window (e.g. 1280x700)
    // replace an abnormally squashed background tab (e.g. 1267x454) with zero ping-pong,
    // while otherwise honoring the active leader until it closes, hides, or loses focus.
    if (
      thisDesktop &&
      leaderDesktop &&
      meta.focused !== true &&
      meta.lastInteractionAt === 0 &&
      leaderMeta.lastResizeAt > 0
    ) {
      const candScore = scoreViewportForResizeLeader(meta.viewport);
      const leaderScore = scoreViewportForResizeLeader(leaderMeta.viewport);
      if (candScore > 0 && leaderScore > 0 && candScore > leaderScore * 1.15) {
        this.leaderKey = key;
        return true;
      }
      return false;
    }

    return true;
  }

  clear(): void {
    this.members.clear();
    this.leaderKey = null;
  }
}

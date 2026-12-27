/**
 * Isolated Dynamic Island & Execution Stream UI Suite (`agent-island`).
 */
export {
  AgentActivityDrawer,
  allowBlockedEgressDomainViaApi,
  type AgentActivityDrawerProps,
} from './AgentActivityDrawer';
export {
  DesktopToastLayer,
  resolveDesktopToastOffset,
  shouldShowFullscreenExitZone,
  type DesktopToastItem,
  type DesktopToastLayerProps,
  type DesktopToastOffset,
  type FullscreenExitZoneGuardInput,
} from './DesktopToastLayer';
export {
  NeedsYouTray,
  countNeedsYouDecisions,
  isTrustedPhysicalEvent,
  type NeedsYouApprovalItem,
  type NeedsYouCountInput,
  type NeedsYouTrayProps,
} from './NeedsYouTray';
export {
  ActivityTimeline,
  SpamSafeCopyButton,
  computeRingSegments,
  formatClockElapsed,
  formatDurationMs,
  type ActivityTimelineProps,
} from './ActivityTimeline';
export type {
  DynamicIslandConnectViewProps,
  IslandCustomAgentUser,
} from './DynamicIslandConnectView';
export {
  PhaseKindIcon,
  PhaseStatusCircle,
  RunCompletionRing,
} from './PhaseGlyphs';
export {
  MorphingLabel,
  PixelStatusMatrix,
  RollingNumber,
  resolvePixelVariantForPhase,
  type MorphingLabelProps,
  type PixelStatusMatrixProps,
  type PixelStatusVariant,
  type RollingNumberProps,
} from './MotionPrimitives';

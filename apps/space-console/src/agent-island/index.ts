/**
 * Isolated Dynamic Island & Execution Stream UI Suite (`agent-island`).
 *
 * Preserved as a clean, self-contained surface for Hi0's own System Agent / AI OS
 * workbench while keeping external MCP Computer Use views focused strictly on
 * screen-bound live execution and Deliverable Studios.
 */
export {
  AgentActivityDrawer,
  allowBlockedEgressDomainViaApi,
  type AgentActivityDrawerProps,
} from './AgentActivityDrawer';
export {
  ActivityHierarchyPanel,
  type ActivityHierarchyPanelProps,
} from './ActivityHierarchyPanel';
export {
  DynamicIslandConnectView,
  type DynamicIslandConnectViewProps,
  type IslandCustomAgentUser,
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

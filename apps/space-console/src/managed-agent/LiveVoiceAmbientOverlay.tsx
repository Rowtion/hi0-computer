import React from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type { SpiritOrbAnchor } from './SpiritOrbDock';
import type { LiveVoiceStatus } from './useLiveDuplexVoice';

export interface LiveVoiceAmbientOverlayProps {
  active: boolean;
  status: LiveVoiceStatus;
  voiceLevel: number;
  originX: number;
  originY: number;
  anchor: SpiritOrbAnchor;
  wakePulseSeq: number;
  docTheme: 'light' | 'dark';
  usePortal?: boolean;
}

/**
 * Full-viewport ambient visual feedback for Live Duplex Voice:
 * 1. Immediate large-area expanding acoustic wake shockwaves + luminous bloom radiating from the Spirit Orb
 *    at t = 0ms on click so peripheral vision registers activation instantaneously.
 * 2. Continuous, non-intrusive living screen-edge aura (`pointer-events: none`, zero `backdrop-filter`)
 *    modulated smoothly by live vocal energy and voice state (`connecting` / `listening` / `speaking`).
 * 3. Strictly compositor-only (`transform`, `opacity`) and `prefers-reduced-motion` aware.
 */
export function LiveVoiceAmbientOverlay({
  active,
  status,
  voiceLevel,
  originX,
  originY,
  anchor,
  wakePulseSeq,
  docTheme,
  usePortal = true,
}: LiveVoiceAmbientOverlayProps) {
  const reducedMotion = useReducedMotion();
  const clampedLevel = Number.isFinite(voiceLevel) ? Math.max(0, Math.min(1, voiceLevel)) : 0;
  const verticalZone = anchor.startsWith('top') ? 'top' : 'bottom';
  const effectiveStatus: LiveVoiceStatus =
    active && (status === 'idle' || status === 'error') ? 'listening' : status;

  const styleVars = {
    '--hi0-voice-level': clampedLevel.toFixed(3),
    '--hi0-voice-origin-x': `${Math.round(originX)}px`,
    '--hi0-voice-origin-y': `${Math.round(originY)}px`,
  } as React.CSSProperties;

  const overlayNode = (
    <AnimatePresence>
      {active ? (
        <motion.div
          key="hi0-voice-ambient"
          className="hi0-voice-ambient"
          data-status={effectiveStatus}
          data-theme={docTheme}
          data-vzone={verticalZone}
          data-anchor={anchor}
          aria-hidden="true"
          style={styleVars}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.14 : 0.28, ease: [0.22, 1, 0.36, 1] }}
        >
          {/* Full-screen perimeter luminous edge aura + orb-edge ambient wash */}
          <div className="hi0-voice-ambient__edge-frame" />
          <div className="hi0-voice-ambient__edge-wash" />

          {/* Large-area expanding radial bloom & dual concentric wake rings radiating from Orb center */}
          {!reducedMotion && wakePulseSeq > 0 ? (
            <div key={`wake-${wakePulseSeq}`} className="hi0-voice-ambient__wake-origin">
              <span className="hi0-voice-ambient__bloom" />
              <span className="hi0-voice-ambient__ring hi0-voice-ambient__ring--primary" />
              <span className="hi0-voice-ambient__ring hi0-voice-ambient__ring--secondary" />
            </div>
          ) : null}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );

  if (usePortal && typeof document !== 'undefined' && document.body) {
    return createPortal(overlayNode, document.body);
  }
  return overlayNode;
}

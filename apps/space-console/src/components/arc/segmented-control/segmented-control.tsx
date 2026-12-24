'use client';

import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { LayoutGroup, m, useReducedMotion } from 'motion/react';
import { motionTokens } from '../motion-tokens';
import { RadioGroup } from '../radio-group/radio-group';
import styles from './segmented-control.module.css';

export interface Segment {
  value: string;
  label: string /** Optional content after the label, such as a badge. */;
  accessory?: ReactNode;
}
export interface SegmentedControlProps {
  options: Segment[];
  value: string;
  onValueChange: (value: string) => void;
  label?: string;
  /** Called when the pointer or focus reaches an option, before it is chosen. Use it to start loading what that option shows. */
  onOptionIntent?: (value: string) => void;
  className?: string;
}

export default function SegmentedControl({
  options,
  value,
  onValueChange,
  label,
  onOptionIntent,
  className,
}: SegmentedControlProps) {
  const id = useId();
  const reduced = useReducedMotion();
  const track = useRef<HTMLDivElement>(null);

  // When the options are wider than the container, the track scrolls inside itself. Edges fade only on the side with more to see.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  useLayoutEffect(() => {
    const node = track.current;
    if (!node) return;
    const edges = () => {
      const rest = node.scrollWidth - node.clientWidth - node.scrollLeft;
      node.toggleAttribute('data-fade-start', node.scrollLeft > 1);
      node.toggleAttribute('data-fade-end', rest > 1);
    };
    edges();
    node.addEventListener('scroll', edges, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(edges);
    observer?.observe(node);
    return () => {
      node.removeEventListener('scroll', edges);
      observer?.disconnect();
    };
  }, [options.length]);

  // The selected option is always scrolled fully into view, with a little room so it clears the fade.
  const first = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  useEffect(() => {
    const node = track.current;
    const button = node?.querySelector<HTMLElement>('[aria-checked="true"]');
    if (!node || !button || node.scrollWidth <= node.clientWidth) {
      first.current = false;
      return;
    }
    const room = 20,
      start = button.offsetLeft - room,
      end = button.offsetLeft + button.offsetWidth + room - node.clientWidth;
    const left = node.scrollLeft > start ? start : node.scrollLeft < end ? end : node.scrollLeft;
    if (left !== node.scrollLeft)
      node.scrollTo({
        left: Math.max(0, left),
        behavior: first.current || reduced ? 'auto' : 'smooth',
      });
    first.current = false;
  }, [value, reduced]);

  return (
    <RadioGroup.Root
      className={`${styles.root} ${className ?? ''}`}
      value={value}
      onValueChange={onValueChange}
      aria-label={label}
      orientation="horizontal"
    >
      <LayoutGroup id={id}>
        <m.div ref={track} layoutScroll className={styles.track}>
          {options.map((option) => (
            <RadioGroup.Item
              key={option.value}
              id={`${id}-${option.value}`}
              value={option.value}
              className={styles.button}
              data-value={option.value}
              onPointerEnter={onOptionIntent ? () => onOptionIntent(option.value) : undefined}
              onFocus={onOptionIntent ? () => onOptionIntent(option.value) : undefined}
            >
              {value === option.value && (
                <m.span
                  className={styles.selection}
                  layoutId="selection"
                  layoutDependency={value}
                  transition={reduced ? { duration: 0 } : motionTokens.spring.morph}
                  aria-hidden="true"
                />
              )}
              <span className={styles.label}>
                {option.label}
                {option.accessory}
              </span>
            </RadioGroup.Item>
          ))}
        </m.div>
      </LayoutGroup>
    </RadioGroup.Root>
  );
}

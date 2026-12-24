import type { CSSProperties } from 'react';

export interface Hi0WordmarkProps {
  className?: string;
  style?: CSSProperties;
  'aria-label'?: string;
}

const H_PATH_D =
  'M 52 50 A 12 12 0 0 1 76 50 L 76 73 Q 76 82 85 82 L 111 82 Q 120 82 120 73 L 120 50 A 12 12 0 0 1 144 50 L 144 136 A 12 12 0 0 1 120 136 L 120 113 Q 120 104 111 104 L 85 104 Q 76 104 76 113 L 76 136 A 12 12 0 0 1 52 136 Z';

const ZERO_PATH_D =
  'M 200 71.8 A 36.2 36.2 0 0 1 236.2 35.6 L 238.8 35.6 A 36.2 36.2 0 0 1 275 71.8 L 275 114.2 A 36.2 36.2 0 0 1 238.8 150.4 L 236.2 150.4 A 36.2 36.2 0 0 1 200 114.2 Z M 223.2 73.1 A 14.3 14.3 0 0 1 251.8 73.1 L 251.8 112.9 A 14.3 14.3 0 0 1 223.2 112.9 Z';

const COMPUTER_MARK_D =
  'M 452.5 184.1 A 27.0 27.0 0 0 1 472.4 181.9 L 753.9 259.7 A 26.0 26.0 0 0 1 773.0 284.8 L 773.0 304.6 A 6.0 6.0 0 0 0 777.2 310.3 L 800.0 317.6 A 20.0 20.0 0 0 1 814.0 336.6 L 814.0 524.6 A 22.0 22.0 0 0 1 804.7 542.6 L 772.1 565.5 A 5.0 5.0 0 0 0 770.0 569.6 L 770.0 573.3 A 5.0 5.0 0 0 0 773.6 578.1 L 799.7 585.8 A 20.0 20.0 0 0 1 814.0 604.9 L 814.0 664.4 A 22.0 22.0 0 0 1 804.4 682.5 L 576.2 838.0 A 26.0 26.0 0 0 1 554.1 841.4 L 227.1 743.1 A 24.0 24.0 0 0 1 210.0 720.2 L 210.0 695.0 A 22.0 22.0 0 0 1 216.3 679.6 L 296.7 597.4 A 22.0 22.0 0 0 1 316.6 591.2 L 351.1 597.9 A 5.0 5.0 0 0 0 357.0 592.9 L 357.0 584.7 A 5.0 5.0 0 0 0 353.5 579.9 L 320.5 569.5 A 25.0 25.0 0 0 1 303.0 545.7 L 303.0 278.4 A 24.0 24.0 0 0 1 315.7 257.2 Z M 374.5 322.8 C 420.2 328.0 526.8 360.0 572.5 382.2 C 589.9 387.4 600.5 401.2 600.5 418.6 C 606.0 453.7 606.0 542.8 600.5 574.6 C 600.5 592.0 589.9 599.4 572.5 594.2 C 526.8 589.0 420.2 557.0 374.5 534.8 C 357.1 529.6 346.5 515.8 346.5 498.4 C 341.0 463.3 341.0 374.2 346.5 342.4 C 346.5 325.0 357.1 317.6 374.5 322.8 Z M 318.3 689.3 A 7.5 7.5 0 0 1 325.9 687.3 L 465.1 729.1 A 6.6 6.6 0 0 1 467.9 740.0 L 462.2 745.9 A 7.5 7.5 0 0 1 454.6 747.9 L 315.4 706.1 A 6.6 6.6 0 0 1 312.6 695.2 Z M 559.2 694.9 A 5.5 5.5 0 0 1 564.7 693.5 L 586.8 700.1 A 5.5 5.5 0 0 1 589.2 709.2 L 576.8 721.9 A 5.5 5.5 0 0 1 571.3 723.3 L 549.2 716.7 A 5.5 5.5 0 0 1 546.8 707.6 Z M 432.0 425.8 L 432.0 464.8 C 432.0 475.2 423.5 481.2 413.0 478.1 C 402.5 474.9 394.0 463.8 394.0 453.3 L 394.0 414.3 C 394.0 403.9 402.5 397.9 413.0 401.1 C 423.5 404.2 432.0 415.3 432.0 425.8 Z M 544.5 459.5 L 544.5 498.5 C 544.5 509.0 536.0 514.9 525.5 511.8 C 515.0 508.7 506.5 497.6 506.5 487.1 L 506.5 448.1 C 506.5 437.6 515.0 431.7 525.5 434.8 C 536.0 437.9 544.5 449.0 544.5 459.5 Z';

/**
 * Canonical Hi0 Computer brand symbol (matches docs/design/brand/hi0-mark.svg 1:1).
 */
export function Hi0ComputerMark({
  className,
  style,
  'aria-label': ariaLabel = 'Hi0 Computer',
}: Hi0WordmarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="132 132 760 760"
      fill="none"
      role="img"
      aria-label={ariaLabel}
      className={className}
      style={style}
    >
      <path fill="currentColor" fillRule="evenodd" d={COMPUTER_MARK_D} />
    </svg>
  );
}

/**
 * Canonical Hi0 OS v2 static brand wordmark (matches docs/design/brand/hi0-logo.svg 1:1).
 */
export function Hi0Wordmark({
  className,
  style,
  'aria-label': ariaLabel = 'Hi0',
}: Hi0WordmarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="44 26 239 134"
      fill="none"
      role="img"
      aria-label={ariaLabel}
      className={className}
      style={style}
    >
      <g fill="currentColor">
        <path d={H_PATH_D} />
        <rect x="160" y="72" width="24" height="76" rx="12" />
        <circle cx="172" cy="48.5" r="13.5" />
        <path fillRule="evenodd" d={ZERO_PATH_D} />
      </g>
    </svg>
  );
}

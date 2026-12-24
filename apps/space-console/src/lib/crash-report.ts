export interface CrashReportInput {
  version: string;
  locale: string;
  message: string;
  stack?: string;
  componentStack?: string;
}

const MAX_STACK_LINES = 12;
const MAX_SECTION_CHARS = 1500;

function trimStackBlock(raw?: string): string {
  if (!raw) return '';
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return '';
  const sliced = lines.slice(0, MAX_STACK_LINES).join('\n');
  if (sliced.length > MAX_SECTION_CHARS) {
    return `${sliced.slice(0, MAX_SECTION_CHARS)}…`;
  }
  return lines.length > MAX_STACK_LINES ? `${sliced}\n…` : sliced;
}

/**
 * Formats uncaught UI crash information into a compact, copyable text block.
 * Pure function with zero React context dependencies so it is safe inside ErrorBoundary.
 */
export function formatCrashDetails(input: CrashReportInput): string {
  const lines: string[] = [
    'Hi0 Computer Crash Report',
    `Version: v${input.version}`,
    `Locale: ${input.locale}`,
    `Error: ${input.message || 'Unknown error'}`,
  ];

  const trimmedStack = trimStackBlock(input.stack);
  if (trimmedStack) {
    lines.push('', 'Stack:', trimmedStack);
  }

  const trimmedComponentStack = trimStackBlock(input.componentStack);
  if (trimmedComponentStack) {
    lines.push('', 'Component Stack:', trimmedComponentStack);
  }

  return lines.join('\n');
}

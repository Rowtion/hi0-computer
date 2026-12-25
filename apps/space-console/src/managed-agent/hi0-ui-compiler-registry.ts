import type { ComponentProps, ComponentType } from 'react';
import type {
  compileStreamingHi0Ui as compileStreamingHi0UiFn,
  resolveInlineHi0UiScopeKey as resolveInlineHi0UiScopeKeyFn,
} from './intelligent-ui-compiler';
import type {
  IntelligentUiDesktopWidgetProps,
  IntelligentUiMarkdownBlock,
  IntelligentUiRendererProps,
} from './IntelligentUiRenderer';

export interface RegisteredHi0UiCompiler {
  compileStreamingHi0Ui: typeof compileStreamingHi0UiFn;
  resolveInlineHi0UiScopeKey: typeof resolveInlineHi0UiScopeKeyFn;
}

export interface RegisteredHi0UiRenderers {
  IntelligentUiRenderer: ComponentType<IntelligentUiRendererProps>;
  IntelligentUiMarkdownBlock: ComponentType<ComponentProps<typeof IntelligentUiMarkdownBlock>>;
  IntelligentUiDesktopWidget: ComponentType<IntelligentUiDesktopWidgetProps>;
}

let registeredCompiler: RegisteredHi0UiCompiler | null = null;
let registeredRenderers: RegisteredHi0UiRenderers | null = null;

export function registerHi0UiCompiler(compiler: RegisteredHi0UiCompiler): void {
  registeredCompiler = compiler;
}

export function getRegisteredHi0UiCompiler(): RegisteredHi0UiCompiler | null {
  return registeredCompiler;
}

export function registerHi0UiRenderers(renderers: RegisteredHi0UiRenderers): void {
  registeredRenderers = renderers;
}

export function getRegisteredHi0UiRenderers(): RegisteredHi0UiRenderers | null {
  return registeredRenderers;
}

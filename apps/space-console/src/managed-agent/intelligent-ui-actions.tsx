import { createContext, useContext, type ReactNode } from 'react';
import type { Hi0UiDocument } from './intelligent-ui-compiler';
import type { DesktopWidgetSlot } from './useDesktopCustomization';

export interface Hi0UiHostActionHandlers {
  onSendPrompt?: (prompt: string) => void;
  onLaunchApp?: (appId: string) => void;
  onOpenOutputs?: () => void;
  onOpenWallpapers?: () => void;
  onOpenSettings?: () => void;
  onOpenUrl?: (url: string) => void;
  onHoverUrl?: (url: string | null) => void;
  onPinToDesktop?: (
    document: Hi0UiDocument,
    widgetId: string,
    slot: DesktopWidgetSlot,
  ) => Promise<unknown> | void;
}

const IntelligentUiActionContext = createContext<Hi0UiHostActionHandlers | null>(null);

export function IntelligentUiActionProvider({
  handlers,
  children,
}: {
  handlers: Hi0UiHostActionHandlers;
  children: ReactNode;
}) {
  return (
    <IntelligentUiActionContext.Provider value={handlers}>
      {children}
    </IntelligentUiActionContext.Provider>
  );
}

export function useIntelligentUiActions(): Hi0UiHostActionHandlers | null {
  return useContext(IntelligentUiActionContext);
}

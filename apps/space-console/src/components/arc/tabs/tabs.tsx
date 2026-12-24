'use client';

import { forwardRef } from 'react';
import type { ComponentPropsWithoutRef, ElementRef } from 'react';
import { Tabs as TabsPrimitive } from 'radix-ui';

const TabsRoot = forwardRef<
  ElementRef<typeof TabsPrimitive.Root>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(function TabsRoot(props, ref) {
  return <TabsPrimitive.Root ref={ref} {...props} />;
});
TabsRoot.displayName = 'Tabs.Root';

const TabsList = forwardRef<
  ElementRef<typeof TabsPrimitive.List>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(function TabsList(props, ref) {
  return <TabsPrimitive.List ref={ref} {...props} />;
});
TabsList.displayName = 'Tabs.List';

const TabsTrigger = forwardRef<
  ElementRef<typeof TabsPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(function TabsTrigger(props, ref) {
  return <TabsPrimitive.Trigger ref={ref} {...props} />;
});
TabsTrigger.displayName = 'Tabs.Trigger';

const TabsContent = forwardRef<
  ElementRef<typeof TabsPrimitive.Content>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(function TabsContent(props, ref) {
  return <TabsPrimitive.Content ref={ref} {...props} />;
});
TabsContent.displayName = 'Tabs.Content';

export const Tabs = {
  Root: TabsRoot,
  List: TabsList,
  Trigger: TabsTrigger,
  Content: TabsContent,
};

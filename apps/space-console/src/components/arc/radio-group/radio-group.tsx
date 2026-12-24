'use client';

import { forwardRef } from 'react';
import type { ComponentPropsWithoutRef, ElementRef } from 'react';
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui';

const RadioGroupRoot = forwardRef<
  ElementRef<typeof RadioGroupPrimitive.Root>,
  ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Root>
>(function RadioGroupRoot(props, ref) {
  return <RadioGroupPrimitive.Root ref={ref} {...props} />;
});
RadioGroupRoot.displayName = 'RadioGroup.Root';

const RadioGroupItem = forwardRef<
  ElementRef<typeof RadioGroupPrimitive.Item>,
  ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Item>
>(function RadioGroupItem(props, ref) {
  return <RadioGroupPrimitive.Item ref={ref} {...props} />;
});
RadioGroupItem.displayName = 'RadioGroup.Item';

const RadioGroupIndicator = forwardRef<
  ElementRef<typeof RadioGroupPrimitive.Indicator>,
  ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Indicator>
>(function RadioGroupIndicator(props, ref) {
  return <RadioGroupPrimitive.Indicator ref={ref} {...props} />;
});
RadioGroupIndicator.displayName = 'RadioGroup.Indicator';

export const RadioGroup = {
  Root: RadioGroupRoot,
  Item: RadioGroupItem,
  Indicator: RadioGroupIndicator,
};

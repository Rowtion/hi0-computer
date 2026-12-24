import { NetworkSettingsSection } from './NetworkSettingsSection';

export interface ResourcesSettingsSectionProps {
  active: boolean;
  restarting?: boolean;
  onRestartVm?: () => void;
}

export function ResourcesSettingsSection({
  active,
  restarting = false,
  onRestartVm,
}: ResourcesSettingsSectionProps) {
  return (
    <NetworkSettingsSection
      active={active}
      restarting={restarting}
      onRestartVm={onRestartVm}
    />
  );
}

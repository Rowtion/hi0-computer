export type SystemWindowId =
  | 'settings'
  | 'artifacts-library'
  | 'artifact-workbench'
  | 'quick-look';

const INITIAL_SYSTEM_WINDOW_Z_BASE = 100;

export const INITIAL_SYSTEM_WINDOW_Z = {
  settings: INITIAL_SYSTEM_WINDOW_Z_BASE,
  artifactsLibrary: INITIAL_SYSTEM_WINDOW_Z_BASE,
  artifactWorkbench: INITIAL_SYSTEM_WINDOW_Z_BASE,
  quickLook: INITIAL_SYSTEM_WINDOW_Z_BASE,
};

type SystemWindowZState = typeof INITIAL_SYSTEM_WINDOW_Z;

const SYSTEM_WINDOW_Z_KEY: Record<SystemWindowId, keyof SystemWindowZState> = {
  settings: 'settings',
  'artifacts-library': 'artifactsLibrary',
  'artifact-workbench': 'artifactWorkbench',
  'quick-look': 'quickLook',
};

export function focusSystemWindowZ(
  prev: SystemWindowZState,
  id: SystemWindowId,
  topZ: number,
  allocateZ: () => number,
): SystemWindowZState {
  const key = SYSTEM_WINDOW_Z_KEY[id];
  if (prev[key] > INITIAL_SYSTEM_WINDOW_Z_BASE && prev[key] === topZ) {
    return prev;
  }
  const z = allocateZ();
  return { ...prev, [key]: z };
}

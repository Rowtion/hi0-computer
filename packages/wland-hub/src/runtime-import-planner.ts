export type RuntimeImportSource = 'staged' | 'bundled' | 'remote' | 'none';

type StagedCleanupAction =
  | 'none'
  | 'clear_invalid'
  | 'clear_already_applied'
  | 'clear_exhausted'
  | 'clear_downgrade';

interface PlannerInstalledState {
  image: string;
  arch: string;
  format: string;
  version: string | null;
  sha256: string | null;
}

interface PlannerStagedState {
  image: string;
  arch: string;
  format: string;
  version: string | null;
  sha256: string;
  failedImportAttempts?: number;
}

interface PlannerBundledSpec {
  manifest: {
    version?: string;
  };
}

interface RuntimeImportPlan<TStaged extends PlannerStagedState = PlannerStagedState> {
  source: RuntimeImportSource;
  upgradingExistingImage: boolean;
  bundledFallbackEligible: boolean;
  stagedCleanupAction: StagedCleanupAction;
  stagedRecord: TStaged | null;
}

function shouldPreferStagedOverBundled(
  staged: PlannerStagedState,
  bundled: PlannerBundledSpec,
  compareVersions: (a: string, b: string) => number,
): boolean {
  const stagedVer = staged.version?.trim() || '';
  const bundledVer = bundled.manifest.version?.trim() || '';
  if (stagedVer && bundledVer) {
    return compareVersions(stagedVer, bundledVer) > 0;
  }
  if (stagedVer && !bundledVer) {
    return true;
  }
  return false;
}

export function planRuntimeImportSource<
  TFormat extends string,
  TInstalled extends PlannerInstalledState,
  TStaged extends PlannerStagedState,
  TBundled extends PlannerBundledSpec,
>(params: {
  imageExists: boolean;
  installedState: TInstalled | null;
  bundledImage: TBundled | null;
  stagedStateFileExists: boolean;
  staged: TStaged | null;
  stagedArchiveExists: boolean;
  target: { image: string; arch: string; format: TFormat };
  maxStagedImportAttempts: number;
  failedStagedImportSha256s: ReadonlySet<string>;
  compareVersions: (a: string, b: string) => number;
  isBundledOutdated: () => boolean;
  isCompatibleFormat: (stagedFormat: TFormat, targetFormat: TFormat) => boolean;
}): RuntimeImportPlan<TStaged> {
  const {
    imageExists,
    installedState,
    bundledImage,
    stagedStateFileExists,
    staged,
    stagedArchiveExists,
    target,
    maxStagedImportAttempts,
    failedStagedImportSha256s,
    compareVersions,
    isBundledOutdated,
    isCompatibleFormat,
  } = params;

  if (!imageExists) {
    return {
      source: bundledImage ? 'bundled' : 'remote',
      upgradingExistingImage: false,
      bundledFallbackEligible: false,
      stagedCleanupAction: 'none',
      stagedRecord: null,
    };
  }

  const bundledEligible = Boolean(bundledImage && isBundledOutdated());
  let stagedEligible = false;
  let stagedCleanupAction: StagedCleanupAction = 'none';

  if (stagedStateFileExists) {
    const matchesTarget =
      staged !== null &&
      staged.image === target.image &&
      staged.arch === target.arch &&
      isCompatibleFormat(staged.format as TFormat, target.format);

    if (!staged || !matchesTarget || !stagedArchiveExists) {
      stagedCleanupAction = 'clear_invalid';
    } else if (
      installedState &&
      installedState.image === staged.image &&
      installedState.arch === staged.arch &&
      installedState.format === staged.format &&
      installedState.sha256 &&
      installedState.sha256 === staged.sha256
    ) {
      stagedCleanupAction = 'clear_already_applied';
    } else if (
      (staged.failedImportAttempts ?? 0) >= maxStagedImportAttempts ||
      failedStagedImportSha256s.has(staged.sha256)
    ) {
      stagedCleanupAction = 'clear_exhausted';
    } else if (
      installedState &&
      installedState.image === staged.image &&
      installedState.arch === staged.arch &&
      (installedState.format === staged.format ||
        isCompatibleFormat(staged.format as TFormat, installedState.format as TFormat) ||
        isCompatibleFormat(installedState.format as TFormat, staged.format as TFormat)) &&
      staged.version &&
      installedState.version &&
      (compareVersions(staged.version, installedState.version) < 0 ||
        (compareVersions(staged.version, installedState.version) === 0 &&
          installedState.format !== staged.format))
    ) {
      stagedCleanupAction = 'clear_downgrade';
    } else {
      stagedEligible = true;
    }
  }

  if (stagedEligible && bundledEligible && staged && bundledImage) {
    if (shouldPreferStagedOverBundled(staged, bundledImage, compareVersions)) {
      return {
        source: 'staged',
        upgradingExistingImage: true,
        bundledFallbackEligible: true,
        stagedCleanupAction: 'none',
        stagedRecord: staged,
      };
    }
    return {
      source: 'bundled',
      upgradingExistingImage: true,
      bundledFallbackEligible: false,
      stagedCleanupAction: 'none',
      stagedRecord: staged,
    };
  }

  if (stagedEligible && staged) {
    return {
      source: 'staged',
      upgradingExistingImage: true,
      bundledFallbackEligible: false,
      stagedCleanupAction: 'none',
      stagedRecord: staged,
    };
  }

  if (bundledEligible) {
    return {
      source: 'bundled',
      upgradingExistingImage: true,
      bundledFallbackEligible: false,
      stagedCleanupAction,
      stagedRecord: staged,
    };
  }

  return {
    source: 'none',
    upgradingExistingImage: false,
    bundledFallbackEligible: false,
    stagedCleanupAction,
    stagedRecord: staged,
  };
}

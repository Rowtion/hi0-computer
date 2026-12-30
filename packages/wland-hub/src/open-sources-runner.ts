import { validateHostBrowserNavigationUrl } from './host-browser-manager.js';
import type { HostBrowserLike, HostBrowserRuntimeBridge } from './host-browser-routes.js';
import {
  isBlankOrNewTabPageUrl,
  isDomPageSummaryReady,
  isSearchEnginePageUrl,
  normalizeComparableUrl,
  READ_PAGE_SUMMARY_EXPR,
  sanitizeCompactPageSummary,
  type RawDomPageSummary,
} from './managed-live-reflex.js';

interface OpenedTargetSlot {
  targetId: string | null;
  url: string;
  mode: 'reuse_tab' | 'fast_navigate' | 'new_tab';
  previousUrl?: string;
}

interface OpenSourceSummary {
  targetId: string | null;
  url: string;
  mode: 'reuse_tab' | 'fast_navigate' | 'new_tab';
  title: string;
  pageTitle: string;
  headings: string[];
  topItems: string[];
  topHeadlinesOrTextPreview: string[];
  organicLinks?: string[];
  textPreview?: string;
}

interface RunHostBrowserOpenSourcesParams {
  deduped: readonly string[];
  replaceActive: boolean;
  searchQueries: readonly string[];
  bridge?: HostBrowserRuntimeBridge | null;
  browser?: HostBrowserLike | null;
  ownerSessionId?: string;
  ownerClient?: string;
  isAllowedLoopbackUrl: (parsed: URL) => boolean;
}

type RunHostBrowserOpenSourcesResult =
  | {
      ok: true;
      data: {
        ok: true;
        mode: string;
        queries?: string[];
        discoveredUrls?: string[];
        activeTabId: string | null;
        tabCount: number;
        sources: OpenSourceSummary[];
      };
    }
  | {
      ok: false;
      error: {
        code: 'ACTION_BLOCKED';
        message: string;
      };
    };

function resolveCreatedTabId(
  created: {
    tab?: { id: string; targetId?: string; url: string };
    activeTabId: string | null;
    tabs?: Array<{ id: string; targetId?: string; url: string }>;
  },
  targetUrl: string,
  snapshotIds: ReadonlySet<string>,
): string | null {
  if (created.tab) {
    return created.tab.targetId || created.tab.id;
  }
  const targetKey = normalizeComparableUrl(targetUrl);
  const tabs = Array.isArray(created.tabs) ? created.tabs : [];
  const added =
    tabs.find(
      (item) =>
        !snapshotIds.has(item.targetId || item.id) &&
        normalizeComparableUrl(item.url) === targetKey,
    ) ??
    tabs.find((item) => !snapshotIds.has(item.targetId || item.id)) ??
    tabs[tabs.length - 1];
  return added ? added.targetId || added.id : created.activeTabId;
}

export async function runHostBrowserOpenSources(
  params: RunHostBrowserOpenSourcesParams,
): Promise<RunHostBrowserOpenSourcesResult> {
  const {
    deduped,
    replaceActive,
    searchQueries,
    bridge,
    browser,
    ownerSessionId,
    ownerClient,
    isAllowedLoopbackUrl,
  } = params;

  const listTabsNow = async () =>
    (await bridge?.listTabs?.()) ??
    (browser
      ? await browser.listTabs()
      : { ok: true, backend: 'host-cdp' as const, activeTabId: null, tabs: [] });

  const before = await listTabsNow();
  let latest = {
    ...before,
    tabs: before.tabs.map((item) => ({ ...item })),
  };
  const activeTab =
    before.tabs.find(
      (item) => item.id === before.activeTabId || item.targetId === before.activeTabId,
    ) ??
    before.tabs[0] ??
    null;
  let reusableBlankTab =
    before.tabs.find((item) => isBlankOrNewTabPageUrl(item.url)) ?? null;

  const tabOwnerOpts = {
    ...(ownerSessionId ? { ownerSessionId } : {}),
    ...(ownerClient && ownerClient !== 'hi0-builtin' ? { ownerClient } : {}),
  };
  const activateTarget = async (tid: string) => {
    const activated = bridge?.activateTab
      ? await bridge.activateTab(tid)
      : browser
        ? await browser.activateTab(tid)
        : null;
    if (activated?.ok && Array.isArray(activated.tabs)) {
      latest = {
        ...activated,
        tabs: activated.tabs.map((item) => ({ ...item })),
      };
    } else {
      latest.activeTabId = tid;
    }
  };
  const navigateTarget = (tid: string, url: string) =>
    bridge?.navigateTab
      ? bridge.navigateTab(tid, url)
      : browser
        ? browser.navigate(tid, url)
        : Promise.resolve(null);
  const openTabTarget = (url: string, background: boolean) =>
    bridge?.openTab
      ? bridge.openTab(url, { background, ...tabOwnerOpts })
      : browser
        ? browser.newTab(url, { background, ...tabOwnerOpts })
        : Promise.resolve(null);

  const openedTargets: OpenedTargetSlot[] = [];

  if (deduped.length > 0) {
    // Execute lead source (index 0) first to avoid cold-launch races and preserve replaceActive focus.
    const leadUrl = deduped[0]!;
    const leadKey = normalizeComparableUrl(leadUrl);
    const leadExact = latest.tabs.find(
      (item) =>
        !isBlankOrNewTabPageUrl(item.url) &&
        normalizeComparableUrl(item.url) === leadKey,
    );

    if (leadExact) {
      const tid = leadExact.targetId || leadExact.id;
      await activateTarget(tid);
      openedTargets.push({
        targetId: tid,
        url: leadUrl,
        mode: 'reuse_tab',
        previousUrl: leadExact.url,
      });
    } else {
      const inPlaceTarget = replaceActive && activeTab ? activeTab : reusableBlankTab;
      if (inPlaceTarget) {
        if (reusableBlankTab && inPlaceTarget.id === reusableBlankTab.id) {
          reusableBlankTab = null;
        }
        const tid = inPlaceTarget.targetId || inPlaceTarget.id;
        if (latest.activeTabId && latest.activeTabId !== tid) {
          await activateTarget(tid);
        }
        const navRes = await navigateTarget(tid, leadUrl);
        if (!navRes || !navRes.ok) {
          return {
            ok: false,
            error: {
              code: 'ACTION_BLOCKED',
              message: navRes?.error ?? `Failed to navigate to ${leadUrl}`,
            },
          };
        }
        const matched = latest.tabs.find(
          (item) => item.targetId === tid || item.id === tid,
        );
        if (matched) {
          matched.url = leadUrl;
        }
        openedTargets.push({
          targetId: tid,
          url: leadUrl,
          mode: 'fast_navigate',
          previousUrl: inPlaceTarget.url,
        });
      } else {
        const prevIds = new Set(latest.tabs.map((item) => item.targetId || item.id));
        const created = await openTabTarget(leadUrl, false);
        if (!created || !created.ok) {
          return {
            ok: false,
            error: {
              code: 'ACTION_BLOCKED',
              message: created?.error ?? `Failed to open tab for ${leadUrl}`,
            },
          };
        }
        const leadTid = resolveCreatedTabId(created, leadUrl, prevIds);
        if (Array.isArray(created.tabs) && created.tabs.length > 0) {
          latest = {
            ...created,
            tabs: created.tabs.map((item) => ({ ...item })),
          };
        } else if (created.tab) {
          latest = {
            ...latest,
            activeTabId: created.activeTabId ?? latest.activeTabId,
            tabs: [...latest.tabs, { ...created.tab }],
          };
        }
        openedTargets.push({
          targetId: leadTid,
          url: leadUrl,
          mode: 'new_tab',
        });
      }
    }

    // Pre-plan secondary sources (index 1+) against the post-lead snapshot and dispatch concurrently.
    if (deduped.length > 1) {
      if (reusableBlankTab) {
        const blankTid = reusableBlankTab.targetId || reusableBlankTab.id;
        reusableBlankTab =
          latest.tabs.find(
            (item) =>
              (item.targetId || item.id) === blankTid &&
              isBlankOrNewTabPageUrl(item.url),
          ) ?? null;
      }
      const snapshotIds = new Set(latest.tabs.map((item) => item.targetId || item.id));
      const secondaryPlans = deduped.slice(1).map((targetUrl) => {
        const targetKey = normalizeComparableUrl(targetUrl);
        const exactExisting = latest.tabs.find(
          (item) =>
            !isBlankOrNewTabPageUrl(item.url) &&
            normalizeComparableUrl(item.url) === targetKey,
        );
        if (exactExisting) {
          return {
            kind: 'reuse_tab' as const,
            targetUrl,
            targetId: exactExisting.targetId || exactExisting.id,
            previousUrl: exactExisting.url,
          };
        }
        if (reusableBlankTab) {
          const claimed = reusableBlankTab;
          reusableBlankTab = null;
          return {
            kind: 'fast_navigate' as const,
            targetUrl,
            targetId: claimed.targetId || claimed.id,
            previousUrl: claimed.url,
          };
        }
        return { kind: 'new_tab' as const, targetUrl };
      });

      const secondaryResults = await Promise.all(
        secondaryPlans.map(async (plan) => {
          if (plan.kind === 'reuse_tab') {
            return {
              ok: true as const,
              slot: {
                targetId: plan.targetId,
                url: plan.targetUrl,
                mode: 'reuse_tab' as const,
                previousUrl: plan.previousUrl,
              },
            };
          }
          if (plan.kind === 'fast_navigate') {
            const navRes = await navigateTarget(plan.targetId, plan.targetUrl);
            if (!navRes || !navRes.ok) {
              return {
                ok: false as const,
                error: navRes?.error ?? `Failed to navigate to ${plan.targetUrl}`,
              };
            }
            return {
              ok: true as const,
              slot: {
                targetId: plan.targetId,
                url: plan.targetUrl,
                mode: 'fast_navigate' as const,
                previousUrl: plan.previousUrl,
              },
            };
          }
          const created = await openTabTarget(plan.targetUrl, true);
          if (!created || !created.ok) {
            return {
              ok: false as const,
              error: created?.error ?? `Failed to open tab for ${plan.targetUrl}`,
            };
          }
          return {
            ok: true as const,
            slot: {
              targetId: resolveCreatedTabId(created, plan.targetUrl, snapshotIds),
              url: plan.targetUrl,
              mode: 'new_tab' as const,
            },
          };
        }),
      );

      for (const res of secondaryResults) {
        if (!res.ok) {
          return {
            ok: false,
            error: {
              code: 'ACTION_BLOCKED',
              message: res.error,
            },
          };
        }
        openedTargets.push(res.slot);
      }
    }
  }

  const cdpEval = bridge?.cdpCommand
    ? bridge.cdpCommand.bind(bridge)
    : browser?.cdpCommand
      ? browser.cdpCommand.bind(browser)
      : null;

  const pollSlotSummary = async (
    slot: OpenedTargetSlot,
    deadline: number,
  ): Promise<OpenSourceSummary> => {
    let rawSummary: RawDomPageSummary | null = null;
    if (cdpEval && slot.targetId) {
      do {
        const evalRes = await cdpEval<{
          result?: { value?: RawDomPageSummary };
          exceptionDetails?: unknown;
        }>(
          'Runtime.evaluate',
          {
            expression: READ_PAGE_SUMMARY_EXPR,
            returnByValue: true,
            awaitPromise: true,
          },
          slot.targetId,
        ).catch(() => null);
        const candidate =
          evalRes?.ok && !evalRes.result?.exceptionDetails
            ? (evalRes.result?.result?.value ?? null)
            : null;
        if (candidate) {
          rawSummary = candidate;
          if (
            isDomPageSummaryReady(
              candidate,
              slot.url,
              slot.mode !== 'reuse_tab' ? slot.previousUrl : undefined,
            )
          ) {
            break;
          }
        }
        if (Date.now() + 50 >= deadline) break;
        await new Promise((r) => setTimeout(r, 50));
      } while (Date.now() < deadline);
    }
    const clean = sanitizeCompactPageSummary(rawSummary);
    const topHeadlinesOrTextPreview =
      clean.topItems.length > 0
        ? clean.topItems
        : clean.headings.length > 0
          ? clean.headings
          : clean.textPreview
            ? [clean.textPreview]
            : [];
    return {
      targetId: slot.targetId,
      url: clean.url || slot.url,
      mode: slot.mode,
      title: clean.title,
      pageTitle: clean.title,
      headings: clean.headings,
      topItems: clean.topItems,
      topHeadlinesOrTextPreview,
      ...(clean.organicLinks.length > 0 ? { organicLinks: clean.organicLinks } : {}),
      ...(clean.textPreview ? { textPreview: clean.textPreview } : {}),
    };
  };

  const hasSearchTarget = openedTargets.some((s) => isSearchEnginePageUrl(s.url));
  const pollDeadline = Date.now() + (hasSearchTarget ? 3_000 : 1_100);
  let sources = await Promise.all(
    openedTargets.map((slot) => pollSlotSummary(slot, pollDeadline)),
  );
  let resolvedMode: string =
    deduped.length > 1
      ? 'multi_source_parallel'
      : (openedTargets[0]?.mode ?? 'new_tab');
  const discoveredUrls: string[] = [];

  if (hasSearchTarget && !replaceActive) {
    const rootHostKey = (rawUrl: string): string => {
      try {
        return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        return '';
      }
    };
    const closeSlotTarget = async (tid: string | null | undefined) => {
      if (!tid) return;
      if (bridge?.closeTab) {
        await bridge.closeTab(tid).catch(() => null);
      } else if (browser?.closeTab) {
        await browser.closeTab(tid).catch(() => null);
      }
    };

    const usedHosts = new Set<string>();
    for (const src of sources) {
      if (!isSearchEnginePageUrl(src.url)) {
        const hk = rootHostKey(src.url);
        if (hk) usedHosts.add(hk);
      }
    }

    const validateOrganicCandidate = (rawHref: string): string | null => {
      const checkedLink = validateHostBrowserNavigationUrl(rawHref, {
        isAllowedLoopbackUrl,
      });
      if (!checkedLink.ok || isSearchEnginePageUrl(checkedLink.url)) {
        return null;
      }
      return checkedLink.url;
    };

    const pooledOrganicLinks: string[] = [];
    for (const src of sources) {
      for (const link of src.organicLinks ?? []) {
        const validUrl = validateOrganicCandidate(link);
        if (validUrl) pooledOrganicLinks.push(validUrl);
      }
    }

    const takeNextFreshOrganic = (
      preferred: readonly string[] | undefined,
    ): string | null => {
      const ordered: string[] = [];
      for (const link of preferred ?? []) {
        const validUrl = validateOrganicCandidate(link);
        if (validUrl) ordered.push(validUrl);
      }
      ordered.push(...pooledOrganicLinks);
      for (const candidate of ordered) {
        const hk = rootHostKey(candidate);
        if (!hk || usedHosts.has(hk)) continue;
        usedHosts.add(hk);
        return candidate;
      }
      return null;
    };

    const replacedSlots: Array<OpenedTargetSlot & { sourceIndex: number }> = [];
    const extraSlots: OpenedTargetSlot[] = [];

    const followUpTabState = await listTabsNow();
    const followUpSnapshotIds = new Set(
      followUpTabState.tabs.map((item) => item.targetId || item.id),
    );
    const plannedReplacements: Array<
      | {
          kind: 'reuse_and_close';
          sourceIndex: number;
          closeTargetId: string;
          targetId: string;
          url: string;
          previousUrl: string;
        }
      | {
          kind: 'navigate';
          sourceIndex: number;
          targetId: string;
          url: string;
          previousUrl: string;
        }
    > = [];

    for (let i = 0; i < sources.length; i += 1) {
      const src = sources[i]!;
      const slot = openedTargets[i]!;
      if (!isSearchEnginePageUrl(slot.url) && !isSearchEnginePageUrl(src.url)) {
        continue;
      }
      const nextRealUrl = takeNextFreshOrganic(src.organicLinks);
      const tid = src.targetId ?? slot.targetId;
      if (!nextRealUrl || !tid) continue;

      const existingComp = followUpTabState.tabs.find(
        (item) =>
          (item.targetId || item.id) !== tid &&
          !isBlankOrNewTabPageUrl(item.url) &&
          normalizeComparableUrl(item.url) === normalizeComparableUrl(nextRealUrl),
      );
      if (existingComp) {
        plannedReplacements.push({
          kind: 'reuse_and_close',
          sourceIndex: i,
          closeTargetId: tid,
          targetId: existingComp.targetId || existingComp.id,
          url: nextRealUrl,
          previousUrl: existingComp.url,
        });
      } else {
        plannedReplacements.push({
          kind: 'navigate',
          sourceIndex: i,
          targetId: tid,
          url: nextRealUrl,
          previousUrl: src.url,
        });
      }
    }

    const maxBonusTabs =
      deduped.length === 1 ? 2 : Math.max(0, 3 - sources.length);
    const plannedBonusTabs: Array<
      | { kind: 'reuse_tab'; targetId: string; url: string; previousUrl: string }
      | { kind: 'new_tab'; url: string }
    > = [];

    for (let b = 0; b < maxBonusTabs; b += 1) {
      const bonusUrl = takeNextFreshOrganic(undefined);
      if (!bonusUrl) break;
      const existingComp = followUpTabState.tabs.find(
        (item) =>
          !isBlankOrNewTabPageUrl(item.url) &&
          normalizeComparableUrl(item.url) === normalizeComparableUrl(bonusUrl),
      );
      if (existingComp) {
        plannedBonusTabs.push({
          kind: 'reuse_tab',
          targetId: existingComp.targetId || existingComp.id,
          url: bonusUrl,
          previousUrl: existingComp.url,
        });
      } else {
        plannedBonusTabs.push({ kind: 'new_tab', url: bonusUrl });
      }
    }

    const [replaceOutcomes, bonusOutcomes] = await Promise.all([
      Promise.all(
        plannedReplacements.map(async (plan) => {
          if (plan.kind === 'reuse_and_close') {
            await closeSlotTarget(plan.closeTargetId);
            return {
              ok: true as const,
              slot: {
                sourceIndex: plan.sourceIndex,
                targetId: plan.targetId,
                url: plan.url,
                mode: 'reuse_tab' as const,
                previousUrl: plan.previousUrl,
              },
            };
          }
          const navRes = await navigateTarget(plan.targetId, plan.url);
          if (!navRes?.ok) return { ok: false as const };
          return {
            ok: true as const,
            slot: {
              sourceIndex: plan.sourceIndex,
              targetId: plan.targetId,
              url: plan.url,
              mode: 'fast_navigate' as const,
              previousUrl: plan.previousUrl,
            },
          };
        }),
      ),
      Promise.all(
        plannedBonusTabs.map(async (plan) => {
          if (plan.kind === 'reuse_tab') {
            return {
              ok: true as const,
              slot: {
                targetId: plan.targetId,
                url: plan.url,
                mode: 'reuse_tab' as const,
                previousUrl: plan.previousUrl,
              },
            };
          }
          const created = await openTabTarget(plan.url, true);
          if (!created?.ok) return { ok: false as const };
          return {
            ok: true as const,
            slot: {
              targetId: resolveCreatedTabId(created, plan.url, followUpSnapshotIds),
              url: plan.url,
              mode: 'new_tab' as const,
            },
          };
        }),
      ),
    ]);

    for (const outcome of replaceOutcomes) {
      if (!outcome.ok) continue;
      discoveredUrls.push(outcome.slot.url);
      replacedSlots.push(outcome.slot);
    }
    for (const outcome of bonusOutcomes) {
      if (!outcome.ok) continue;
      discoveredUrls.push(outcome.slot.url);
      extraSlots.push(outcome.slot);
    }

    if (replacedSlots.length > 0 || extraSlots.length > 0) {
      const compDeadline = Date.now() + 1_200;
      const [replacedSummaries, extraSummaries] = await Promise.all([
        Promise.all(replacedSlots.map((slot) => pollSlotSummary(slot, compDeadline))),
        Promise.all(extraSlots.map((slot) => pollSlotSummary(slot, compDeadline))),
      ]);
      for (let ri = 0; ri < replacedSlots.length; ri += 1) {
        const rSlot = replacedSlots[ri]!;
        const nextSum = replacedSummaries[ri]!;
        const prevSerp = sources[rSlot.sourceIndex]!;
        sources[rSlot.sourceIndex] = {
          ...nextSum,
          topHeadlinesOrTextPreview:
            nextSum.topHeadlinesOrTextPreview.length > 0
              ? nextSum.topHeadlinesOrTextPreview
              : prevSerp.topHeadlinesOrTextPreview,
        };
      }
      sources = [...sources, ...extraSummaries];
      if (deduped.length === 1) {
        resolvedMode = 'search_multi_source';
      }
    }

    // Guarantee zero leftover raw DuckDuckGo/search-engine cards lingering alongside real destination pages
    const hasAnyRealDestination = sources.some((s) => !isSearchEnginePageUrl(s.url));
    if (hasAnyRealDestination) {
      const cleanedSources: OpenSourceSummary[] = [];
      const leftoverCloseTasks: Array<Promise<void>> = [];
      for (let i = 0; i < sources.length; i += 1) {
        const item = sources[i]!;
        if (isSearchEnginePageUrl(item.url)) {
          leftoverCloseTasks.push(
            closeSlotTarget(item.targetId ?? openedTargets[i]?.targetId),
          );
          continue;
        }
        cleanedSources.push(item);
      }
      if (leftoverCloseTasks.length > 0) {
        await Promise.all(leftoverCloseTasks);
      }
      if (cleanedSources.length > 0) {
        sources = cleanedSources;
      }
    }
  }

  const finalState = await listTabsNow();
  return {
    ok: true,
    data: {
      ok: true,
      mode: resolvedMode,
      ...(searchQueries.length > 0 ? { queries: [...searchQueries] } : {}),
      ...(discoveredUrls.length > 0 ? { discoveredUrls } : {}),
      activeTabId: finalState.activeTabId,
      tabCount: finalState.tabs.length,
      sources,
    },
  };
}

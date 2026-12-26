import { Check, ChevronDown, SlidersHorizontal } from 'lucide-react';
import { ChromeButton, DropdownMenu } from '../ui';
import { useI18n } from '../i18n';
import type { ManagedAgentBlueprint } from './types';

export interface AgentProfileSelectorProps {
  agents: readonly ManagedAgentBlueprint[];
  selectedAgentId: string;
  defaultAgentId?: string;
  onSelectAgentId: (id: string) => void;
  onOpenManageProfiles?: () => void;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
}

export function AgentProfileSelector({
  agents,
  selectedAgentId,
  defaultAgentId = 'default-operator',
  onSelectAgentId,
  onOpenManageProfiles,
  compact = false,
  disabled = false,
  className,
}: AgentProfileSelectorProps) {
  const { t } = useI18n();

  const resolvedList: readonly ManagedAgentBlueprint[] =
    agents.length > 0
      ? agents
      : [
          {
            id: 'default-operator',
            name: 'Hi0 Operator',
            description: '',
            systemPrompt: '',
            isBuiltin: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ];

  const activeAgent =
    resolvedList.find((a) => a.id === selectedAgentId) ??
    resolvedList.find((a) => a.id === defaultAgentId) ??
    resolvedList[0];

  const triggerClass = [
    'hi0-profile-pill',
    compact ? 'hi0-profile-pill--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <ChromeButton
          type="button"
          className={triggerClass}
          disabled={disabled}
          aria-label={t('managed.profile.selectorAria')}
          data-testid="agent-profile-selector"
          data-selected-agent={activeAgent.id}
        >
          <span className="hi0-profile-pill__label">{activeAgent.name}</span>
          <ChevronDown size={13} className="hi0-profile-pill__chev" aria-hidden="true" />
        </ChromeButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="start" sideOffset={8} className="hi0-profile-menu">
          {resolvedList.map((agent) => {
            const isSelected = agent.id === activeAgent.id;
            const isDefault = agent.id === defaultAgentId;
            return (
              <DropdownMenu.Item
                key={agent.id}
                className="hi0-profile-menu__item"
                data-profile-option={agent.id}
                onSelect={() => onSelectAgentId(agent.id)}
              >
                <span className="hi0-profile-menu__row">
                  <span className="hi0-profile-menu__check" aria-hidden="true">
                    {isSelected ? <Check size={13} /> : null}
                  </span>
                  <span className="hi0-profile-menu__name">{agent.name}</span>
                  {isDefault ? (
                    <span className="hi0-profile-menu__tag">
                      {t('managed.profile.defaultTag')}
                    </span>
                  ) : null}
                </span>
              </DropdownMenu.Item>
            );
          })}
          {onOpenManageProfiles ? (
            <>
              <DropdownMenu.Separator className="hi0-profile-menu__sep" />
              <DropdownMenu.Item
                className="hi0-profile-menu__item hi0-profile-menu__item--manage"
                onSelect={onOpenManageProfiles}
              >
                <span className="hi0-profile-menu__row">
                  <span className="hi0-profile-menu__check" aria-hidden="true">
                    <SlidersHorizontal size={13} />
                  </span>
                  <span>{t('managed.profile.manageLink')}</span>
                </span>
              </DropdownMenu.Item>
            </>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

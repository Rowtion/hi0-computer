import { useCallback, useState } from 'react';
import { ArrowLeft, Layers, Moon, MousePointer2, Sun } from 'lucide-react';
import { Button, ChromeButton } from '../ui';
import { ChromaticRingLab } from './ChromaticRingCursor';
import { TopCapsuleLab } from './TopCapsuleLab';
import './agent-cursor-lab.css';

type Hi0CraftLabTab = 'capsule' | 'cursor';

function readInitialLabTab(): Hi0CraftLabTab {
  if (typeof window === 'undefined') return 'capsule';
  try {
    const raw = new URLSearchParams(window.location.search).get('lab')?.trim().toLowerCase();
    return raw === 'cursor' ? 'cursor' : 'capsule';
  } catch {
    return 'capsule';
  }
}

function readResolvedTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function Hi0CraftLab() {
  const [activeTab, setActiveTab] = useState<Hi0CraftLabTab>(readInitialLabTab);
  const [theme, setTheme] = useState<'light' | 'dark'>(readResolvedTheme);

  const handleSelectTab = useCallback((next: Hi0CraftLabTab) => {
    setActiveTab(next);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('lab', next);
      window.history.replaceState(null, '', url.toString());
    } catch {
      // Ignore history errors
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      document.documentElement.dataset.hi0Theme = next;
      document.documentElement.style.colorScheme = next;
      return next;
    });
  }, []);

  return (
    <div className="hi0-cursor-lab" data-hi0-craft-lab="true">
      <header className="hi0-cursor-lab__header">
        <div className="hi0-cursor-lab__brand">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              window.location.href = '/';
            }}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回桌面</span>
          </Button>
          <div>
            <h1 className="hi0-cursor-lab__title">Hi0 交互方案实验室</h1>
            <p className="hi0-cursor-lab__subtitle">
              原版黑曜石灵动岛 + 左侧独立切屏圆钮 × Hi0 盐湖锐尖指针（8 态无缝变形）
            </p>
          </div>
        </div>

        <div className="hi0-cursor-lab__tab-switch" role="tablist" aria-label="实验室模块切换">
          <ChromeButton
            role="tab"
            aria-selected={activeTab === 'capsule'}
            className="hi0-cursor-lab__pill-btn"
            data-active={activeTab === 'capsule' ? 'true' : undefined}
            onClick={() => handleSelectTab('capsule')}
          >
            <Layers size={14} aria-hidden="true" />
            <span>顶部胶囊 Lab</span>
          </ChromeButton>
          <ChromeButton
            role="tab"
            aria-selected={activeTab === 'cursor'}
            className="hi0-cursor-lab__pill-btn"
            data-active={activeTab === 'cursor' ? 'true' : undefined}
            onClick={() => handleSelectTab('cursor')}
          >
            <MousePointer2 size={14} aria-hidden="true" />
            <span>Agent Cursor Lab</span>
          </ChromeButton>
        </div>

        <div className="hi0-cursor-lab__header-actions">
          <Button size="sm" variant="ghost" onClick={toggleTheme}>
            {theme === 'dark' ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
            <span>{theme === 'dark' ? '切浅色' : '切深色'}</span>
          </Button>
        </div>
      </header>

      <main className="hi0-cursor-lab__main">
        {activeTab === 'capsule' ? <TopCapsuleLab /> : <ChromaticRingLab />}
      </main>
    </div>
  );
}

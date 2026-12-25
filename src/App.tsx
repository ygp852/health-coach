import React, { useCallback, useEffect, useState } from 'react';
import { Activity, BarChart3, MessageSquare, User } from 'lucide-react';
import type { PublicSettings } from '../shared/contracts.js';
import { AuthOnboarding } from './components/AuthOnboarding.js';
import { CoachChat } from './components/CoachChat.js';
import { ReviewHome } from './components/ReviewHome.js';
import { ImportModal, SettingsView } from './components/SettingsAndImport.js';
import { TrendsRulebook } from './components/TrendsRulebook.js';
import { api, ApiError, type DashboardResponse } from './lib/api.js';

type Tab = 'review' | 'trends' | 'coach' | 'settings';

export const App: React.FC = () => {
  const [authReady, setAuthReady] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [lockedSec, setLockedSec] = useState(0);
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [selectedWeek, setSelectedWeek] = useState<string | undefined>(undefined);
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [tab, setTab] = useState<Tab>('review');
  const [showImport, setShowImport] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2600);
  }, []);

  const applyTheme = useCallback((mode: 'paper' | 'watch') => {
    document.documentElement.classList.add('theme-switching');
    if (mode === 'watch') {
      document.documentElement.setAttribute('data-theme', 'watch');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    window.requestAnimationFrame(() => document.documentElement.classList.remove('theme-switching'));
  }, []);

  const loadDashboard = useCallback(async (weekStartOverride?: string) => {
    try {
      const targetWeek = weekStartOverride !== undefined ? weekStartOverride : selectedWeek;
      const res = await api.getDashboard(targetWeek);
      setDashboard(res);
      setSettings(res.settings);
      applyTheme(res.settings.themeMode);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthenticated(false);
      }
    }
  }, [applyTheme, selectedWeek]);

  useEffect(() => {
    void (async () => {
      try {
        const st = await api.authStatus();
        setAuthenticated(st.authenticated);
        setLockedSec(st.lockRemainingSec);
        if (st.authenticated) {
          await loadDashboard();
        }
      } finally {
        setAuthReady(true);
      }
    })();
  }, [loadDashboard]);

  if (!authReady) {
    return (
      <div className="app-shell" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <span className="muted-text">正在启动个人健康恢复教练...</span>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <>
        <AuthOnboarding
          mode="login"
          lockedSec={lockedSec}
          onUnlocked={async (s) => {
            setSettings(s);
            applyTheme(s.themeMode);
            setAuthenticated(true);
            await loadDashboard();
          }}
          onOnboardingDone={() => undefined}
          onToast={showToast}
        />
        {toast && <div className="toast" role="status">{toast}</div>}
      </>
    );
  }

  if (settings && !settings.onboardingCompleted) {
    return (
      <>
        <AuthOnboarding
          mode="onboarding"
          lockedSec={0}
          initialSettings={settings}
          onUnlocked={() => undefined}
          onOnboardingDone={async (s) => {
            setSettings(s);
            await loadDashboard();
          }}
          onToast={showToast}
        />
        {toast && <div className="toast" role="status">{toast}</div>}
      </>
    );
  }

  return (
    <div className={`app-shell ${tab === 'trends' ? 'wide-view' : ''}`}>
      {tab === 'review' && dashboard && (
        <ReviewHome
          data={dashboard}
          onReload={() => loadDashboard()}
          onSelectWeek={(ws) => {
            setSelectedWeek(ws);
            void loadDashboard(ws);
          }}
          onOpenImport={() => setShowImport(true)}
          onGoCoach={() => setTab('coach')}
          onToast={showToast}
        />
      )}

      {tab === 'trends' && <TrendsRulebook onOpenImport={() => setShowImport(true)} />}

      {tab === 'coach' && settings && (
        <CoachChat
          settings={settings}
          snapshot={dashboard?.snapshot ?? null}
          onDataChanged={loadDashboard}
          onGoSettings={() => setTab('settings')}
          onToast={showToast}
        />
      )}

      {tab === 'settings' && settings && (
        <SettingsView
          settings={settings}
          onSettingsUpdated={(s) => {
            setSettings(s);
            applyTheme(s.themeMode);
          }}
          onDataChanged={loadDashboard}
          onOpenImport={() => setShowImport(true)}
          onLoggedOut={() => {
            setAuthenticated(false);
            setDashboard(null);
            setTab('review');
          }}
          onToast={showToast}
        />
      )}

      <nav className="bottom-nav" aria-label="主导航">
        <button className={`nav-item pressable ${tab === 'review' ? 'active' : ''}`} onClick={() => setTab('review')}>
          <BarChart3 size={21} strokeWidth={tab === 'review' ? 2 : 1.6} />
          <span>复盘</span>
        </button>
        <button className={`nav-item pressable ${tab === 'trends' ? 'active' : ''}`} onClick={() => setTab('trends')}>
          <Activity size={21} strokeWidth={tab === 'trends' ? 2 : 1.6} />
          <span>趋势</span>
        </button>
        <button className={`nav-item pressable ${tab === 'coach' ? 'active' : ''}`} onClick={() => setTab('coach')}>
          <MessageSquare size={21} strokeWidth={tab === 'coach' ? 2 : 1.6} />
          <span>教练</span>
        </button>
        <button className={`nav-item pressable ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          <User size={21} strokeWidth={tab === 'settings' ? 2 : 1.6} />
          <span>我的</span>
        </button>
      </nav>

      {showImport && (
        <ImportModal
          onClose={() => setShowImport(false)}
          onImported={loadDashboard}
          onToast={showToast}
        />
      )}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
};

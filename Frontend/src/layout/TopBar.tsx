import React, { useEffect, useState } from 'react';
import { Menu, Moon, Sun } from 'lucide-react';
import { useLocation, matchPath } from 'react-router-dom';

export function TopBar({ onMenuClick }: { onMenuClick: () => void }) {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const location = useLocation();

  useEffect(() => {
    const saved = localStorage.getItem('theme');
    if (saved === 'dark' || (!saved && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
      setTheme('dark');
      document.documentElement.classList.add('dark');
    } else {
      setTheme('light');
      document.documentElement.classList.remove('dark');
    }
  }, []);

  const toggleTheme = () => {
    if (theme === 'light') {
      setTheme('dark');
      document.documentElement.classList.add('dark');
      localStorage.setItem('theme', 'dark');
    } else {
      setTheme('light');
      document.documentElement.classList.remove('dark');
      localStorage.setItem('theme', 'light');
    }
  };

  const getPageTitle = () => {
    if (matchPath('/dashboard', location.pathname)) return 'Dashboard';
    if (matchPath('/accounts', location.pathname)) return 'Accounts';
    if (matchPath('/audit', location.pathname)) return 'Audit Log';
    if (matchPath('/profile', location.pathname)) return 'Profile';
    return '';
  };

  return (
    <header className="flex h-16 shrink-0 items-center gap-4 border-b bg-bg-card px-4 md:px-8">
      <button 
        onClick={onMenuClick}
        className="md:hidden text-text-secondary hover:text-text-primary"
        aria-label="Open menu"
      >
        <Menu size={20} />
      </button>
      
      <h1 className="text-lg font-semibold flex-1">{getPageTitle()}</h1>

      <div className="flex items-center gap-4">
        <button
          onClick={toggleTheme}
          className="rounded-full p-2 text-text-secondary hover:bg-bg-secondary hover:text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-color-accent"
          aria-label="Toggle theme"
        >
          {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
        </button>
      </div>
    </header>
  );
}

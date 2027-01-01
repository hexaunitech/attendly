(() => {
  const contentRoot = document.getElementById('dashboardContent');
  const errorBox = document.getElementById('dashboardError');
  const errorText = document.getElementById('dashboardErrorText');
  const retryButton = document.getElementById('dashboardRetry');
  const sidebar = document.getElementById('sidebar');

  document.getElementById('menuBtn')?.addEventListener('click', () => sidebar?.classList.toggle('open'));
  document.addEventListener('click', (event) => {
    if (window.innerWidth <= 1024 && sidebar?.classList.contains('open') &&
        !sidebar.contains(event.target) && !event.target.closest('#menuBtn')) sidebar.classList.remove('open');
  });

  const setText = (id, value) => {
    const node = document.getElementById(id);
    if (node) { node.classList.remove('skeleton'); node.textContent = String(value ?? 0); }
  };
  const formatTime = (value) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('en', {
      hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Karachi'
    }).format(date);
  };

  const renderWeekly = (days) => {
    const chart = document.getElementById('weeklyChart');
    chart.replaceChildren();
    const safeDays = Array.isArray(days) ? days : [];
    const max = Math.max(1, ...safeDays.map(day => Number(day.count) || 0));
    safeDays.forEach(day => {
      const count = Math.max(0, Number(day.count) || 0);
      const column = document.createElement('div');
      column.className = 'flex-1 h-full flex flex-col items-center justify-end gap-2 min-w-0';
      const value = document.createElement('span');
      value.className = 'text-xs font-semibold text-slate-600';
      value.textContent = String(count);
      const track = document.createElement('div');
      track.className = 'w-full max-w-10 flex-1 flex items-end';
      const bar = document.createElement('div');
      bar.className = 'bar w-full';
      bar.style.height = `${count ? Math.max(8, (count / max) * 100) : 2}%`;
      track.append(bar);
      const label = document.createElement('span');
      label.className = 'text-[11px] text-slate-400';
      label.textContent = String(day.label || '');
      column.append(value, track, label);
      chart.append(column);
    });
    document.getElementById('weeklyEmpty')?.classList.toggle('hidden', safeDays.some(day => Number(day.count) > 0));
  };

  const renderActivity = (items) => {
    const tbody = document.getElementById('recentActivity');
    tbody.replaceChildren();
    if (!Array.isArray(items) || !items.length) {
      const row = document.createElement('tr');
      const cell = document.createElement('td');
      cell.colSpan = 4;
      cell.className = 'px-5 py-10 text-center text-sm text-slate-400';
      cell.textContent = 'No attendance activity has been recorded yet.';
      row.append(cell);
      tbody.append(row);
      return;
    }
    items.forEach(item => {
      const row = document.createElement('tr');
      const employeeCell = document.createElement('td');
      employeeCell.className = 'px-5 py-3.5';
      const name = document.createElement('p');
      name.className = 'font-semibold text-slate-800';
      name.textContent = item.name || 'Employee';
      const id = document.createElement('p');
      id.className = 'text-[11px] text-slate-400';
      id.textContent = item.employeeId || '';
      employeeCell.append(name, id);
      const dateCell = document.createElement('td');
      dateCell.className = 'px-5 py-3.5 text-slate-600';
      dateCell.textContent = item.date || '—';
      const timeCell = document.createElement('td');
      timeCell.className = 'px-5 py-3.5 text-slate-600';
      timeCell.textContent = formatTime(item.matchedAt);
      const eventCell = document.createElement('td');
      eventCell.className = 'px-5 py-3.5';
      const pill = document.createElement('span');
      const isOut = String(item.status || '').toLowerCase().includes('out');
      pill.className = `rounded-full px-2.5 py-1 text-xs font-semibold ${isOut ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'}`;
      pill.textContent = item.status || 'Attendance';
      eventCell.append(pill);
      row.append(employeeCell, dateCell, timeCell, eventCell);
      tbody.append(row);
    });
  };

  const clearLoadingState = () => {
    contentRoot?.querySelectorAll('.skeleton').forEach(node => {
      node.classList.remove('skeleton');
      if (!node.textContent.trim()) node.textContent = '—';
    });
    if (contentRoot) contentRoot.setAttribute('aria-busy', 'false');
  };

  async function loadDashboard() {
    errorBox?.classList.add('hidden');
    if (retryButton) retryButton.disabled = true;
    if (contentRoot) contentRoot.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch('/api/dashboard-data', {
        method: 'GET', headers: { Accept: 'application/json' },
        credentials: 'same-origin', cache: 'no-store'
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 401) { window.location.assign('/login'); return; }
      if (!response.ok) throw new Error(result.error || 'Dashboard data could not be loaded.');
      const data = result.data;
      if (!data || typeof data !== 'object') throw new Error('The dashboard returned an invalid response.');
      setText('employeeCount', data.employeeCount);
      setText('faceEnrolled', data.faceEnrolled);
      setText('checkedInToday', data.checkedInToday);
      setText('todayEvents', data.todayEvents);
      setText('snapshotEmployees', data.employeeCount);
      setText('snapshotCheckedIn', data.checkedInToday);
      setText('snapshotEvents', data.todayEvents);
      renderWeekly(data.weekly);
      renderActivity(data.recentActivity);
      if (contentRoot) contentRoot.setAttribute('aria-busy', 'false');
    } catch (error) {
      clearLoadingState();
      if (errorText) errorText.textContent = error.message || 'Dashboard data could not be loaded.';
      errorBox?.classList.remove('hidden');
    } finally {
      if (retryButton) retryButton.disabled = false;
    }
  }

  retryButton?.addEventListener('click', loadDashboard);
  loadDashboard();
})();

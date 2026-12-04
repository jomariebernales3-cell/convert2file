import { createClient } from './supabase-client.js';
import { supabaseConfig } from './config.js';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const date = (value) => value ? new Date(value).toLocaleString() : '—';
const shortDate = (value) => value ? new Date(value).toLocaleDateString() : '—';
const modalReturnFocus = new WeakMap();
let confirmDialogResolve = null;
let appInfoSheetTrigger = null;
let reportEditing = null;
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const statusText = (value) => ({
  in_review: 'In review',
  seen: 'Seen',
  in_progress: 'In progress',
}[value] ?? value);
const badge = (value) => `<span class="pill ${esc(value)}">${esc(statusText(value))}</span>`;

function relativeTime(value) {
  if (!value) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days}d ago` : shortDate(value);
}

function updateDashboardTimestamp() {
  const value = dashboardUpdatedAt ? `Updated ${relativeTime(dashboardUpdatedAt)}` : 'Not updated yet';
  ['#last-updated', '#mobile-last-updated'].forEach((selector) => {
    const node = $(selector);
    if (node) node.textContent = value;
  });
}

function setDashboardLoading(loading) {
  $('#page-dashboard').setAttribute('aria-busy', String(loading));
  $('#signup-chart').setAttribute('aria-busy', String(loading));
  $$('.stat strong').forEach((node) => node.classList.toggle('skeleton', loading));
  ['#refresh', '#mobile-refresh'].forEach((selector) => {
    const button = $(selector);
    if (!button) return;
    button.disabled = loading;
    button.classList.toggle('is-refreshing', loading);
    button.setAttribute('aria-busy', String(loading));
  });
}

function showAdminModal(dialog, focusTarget = null, returnTarget = document.activeElement) {
  modalReturnFocus.set(dialog, returnTarget);
  dialog.showModal();
  requestAnimationFrame(() => {
    const target = typeof focusTarget === 'string' ? dialog.querySelector(focusTarget) : focusTarget;
    const first = target || dialog.querySelector('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]');
    first?.focus({ preventScroll: true });
  });
}

function reportHasUnsavedChanges(dialog) {
  if (!dialog?.open || !reportEditing) return false;
  return $('#detail-status')?.value !== reportEditing.status || $('#detail-notes')?.value !== reportEditing.notes;
}

async function requestReportClose(dialog) {
  if (dialog?.dataset.saving === 'true' || dialog?.dataset.confirmingDiscard === 'true' || !dialog?.open) return false;
  if (reportHasUnsavedChanges(dialog)) {
    dialog.dataset.confirmingDiscard = 'true';
    let discard = false;
    try {
      discard = await confirmAdminAction({
        title: 'Discard changes?',
        message: 'Your status or admin note changes have not been saved.',
        confirmLabel: 'Discard',
        cancelLabel: 'Keep editing',
      });
    } finally {
      delete dialog.dataset.confirmingDiscard;
    }
    if (!discard || !dialog.open) return false;
  }
  dialog.close();
  return true;
}

function closeAdminModal(dialog) {
  if (dialog?.dataset.saving === 'true' || !dialog?.open) return false;
  if (dialog.id === 'report-dialog' && reportHasUnsavedChanges(dialog)) {
    void requestReportClose(dialog);
    return false;
  }
  dialog.close();
  return true;
}

function confirmAdminAction({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel' }) {
  const dialog = $('#confirm-dialog');
  $('#confirm-dialog-title').textContent = title;
  $('#confirm-dialog-message').textContent = message;
  $('#confirm-dialog-accept').textContent = confirmLabel;
  $('#confirm-dialog-cancel').textContent = cancelLabel;
  return new Promise((resolve) => {
    confirmDialogResolve = resolve;
    showAdminModal(dialog, '#confirm-dialog-cancel');
  });
}

function setupAdminDialogs() {
  document.querySelectorAll('dialog.modal').forEach((dialog) => {
    dialog.addEventListener('cancel', (event) => {
      if (dialog.dataset.saving === 'true' || dialog.id === 'report-dialog') {
        event.preventDefault();
        if (dialog.id === 'report-dialog') closeAdminModal(dialog);
      }
    });
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog || dialog.dataset.saving === 'true') return;
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeAdminModal(dialog);
    });
    dialog.addEventListener('close', () => {
      const opener = modalReturnFocus.get(dialog);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      modalReturnFocus.delete(dialog);
      if (dialog.id === 'confirm-dialog' && confirmDialogResolve) {
        confirmDialogResolve(false);
        confirmDialogResolve = null;
      }
    });
  });
  $('#confirm-dialog-cancel').addEventListener('click', () => closeAdminModal($('#confirm-dialog')));
  $('#confirm-dialog-accept').addEventListener('click', () => {
    const resolve = confirmDialogResolve;
    confirmDialogResolve = null;
    closeAdminModal($('#confirm-dialog'));
    resolve?.(true);
  });
  document.addEventListener('click', (event) => {
    const closeButton = event.target.closest('[data-modal-close]');
    if (closeButton) closeAdminModal(closeButton.closest('dialog.modal'));
  });
}

let client;
let actor;
let account;
let role;
let users = [];
let reports = [];
const selectedReportIds = new Set();
let admins = [];
let auditEntries = [];
let auditPage = 1;
const auditPageSize = 20;
let announcements = [];
let editingAnnouncementId = null;
let appSettings = null;
let appInfoContent = null;
let currentPage = 'dashboard';
let appInfoActiveTab = 'sections';
let appInfoOpenSectionIndex = null;
let appInfoOpenReleaseIndex = null;
let appInfoReleasePage = 1;
const APP_INFO_RELEASES_PER_PAGE = 6;
const appInfoMobileQuery = window.matchMedia('(max-width: 700px)');
let appInfoSheetItem = null;
let appInfoSheetCloseTimer = null;
let reportRealtimeChannel = null;
let reportRefreshTimer = null;
let dashboardUpdatedAt = null;
const featureDefinitions = [
  ['offline_ai', 'AI assistant', 'Show the offline AI chat'],
  ['quiz_generator', 'Quiz generator', 'Allow quiz creation'],
  ['study_guides', 'Study guides', 'Allow study guide creation'],
  ['document_conversion', 'Document conversion', 'Allow document conversion'],
  ['qr_code', 'QR code', 'Allow QR code scanning and creation'],
  ['text_to_file', 'Text to file', 'Allow creating files from text'],
  ['my_materials', 'My materials', 'Allow access to saved files and outputs'],
];

function notice(message, isError = false) {
  const node = $('#notice');
  node.textContent = message;
  node.classList.toggle('error', isError);
  node.hidden = !message;
  if (message) window.setTimeout(() => { if (node.textContent === message) node.hidden = true; }, 6500);
}

function setTheme(choice) {
  localStorage.setItem('c2f-admin-theme', choice);
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = choice === 'system' ? (dark ? 'night' : 'day') : choice;
  $('#appearance').value = choice;
  if ($('#mobile-appearance')) $('#mobile-appearance').value = choice;
}

function setSidebarCollapsed(collapsed) {
  const portal = $('#portal');
  portal.classList.toggle('sidebar-collapsed', collapsed);
  $$('.sidebar .nav').forEach((item) => { item.title = item.querySelector('span:not(.report-notification)')?.textContent?.trim() || ''; });
  try { localStorage.setItem('c2f-admin-sidebar-collapsed', String(collapsed)); } catch (_) {}
}

function setMobileSidebarOpen(open) {
  const portal = $('#portal');
  const toggle = $('#mobile-sidebar-toggle');
  const backdrop = $('#mobile-sidebar-backdrop');
  portal.classList.toggle('mobile-sidebar-open', open);
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
  backdrop.hidden = !open;
  document.body.classList.toggle('mobile-sidebar-lock', open);
}

function showLogin(message = '') {
  $('#portal').hidden = true;
  $('#login').hidden = false;
  $('#login-error').textContent = message;
}

function showPortal() {
  $('#login').hidden = true;
  $('#portal').hidden = false;
  $('#identity').textContent = account.display_name || account.email;
  $('#role-label').textContent = role === 'owner' ? 'Owner' : 'Admin / Support';
  $$('.owner-only').forEach((node) => { node.hidden = role !== 'owner'; });
  if (currentPage === 'team' && role !== 'owner') showPage('dashboard');
}

async function loadActor() {
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || !user) { actor = account = null; role = null; showLogin(); return false; }
  actor = user;
  const { data: profile, error: profileError } = await client.from('profiles')
    .select('id,email,display_name,account_status').eq('id', user.id).maybeSingle();
  if (profileError || !profile) throw profileError ?? new Error('Your profile is not set up yet.');
  if (profile.account_status !== 'active') {
    await client.auth.signOut();
    actor = account = null; role = null;
    showLogin('This account is suspended. Contact the project Owner.');
    return false;
  }
  const { data: adminRow, error: adminError } = await client.from('admin_users')
    .select('role').eq('user_id', user.id).maybeSingle();
  if (adminError) throw adminError;
  if (!adminRow) {
    await client.auth.signOut();
    actor = account = null; role = null;
    showLogin('This account does not have admin access.');
    return false;
  }
  account = profile;
  role = adminRow.role;
  await client.rpc('record_my_login');
  showPortal();
  await refreshData();
  subscribeToProblemReports();
  return true;
}

async function queryRows(table, fields, orderField = 'created_at') {
  const { data, error } = await client.from(table).select(fields).order(orderField, { ascending: false }).limit(500);
  if (error) throw error;
  return data ?? [];
}

async function queryProblemReports() {
  return queryRows('problem_reports', 'id,user_id,reporter_email,area,description,app_version,platform,device_info,context,source_file_path,output_file_path,screenshot_file_path,status,admin_note,admin_reply,created_at');
}

function stopProblemReportSubscription() {
  if (reportRefreshTimer) window.clearTimeout(reportRefreshTimer);
  reportRefreshTimer = null;
  if (reportRealtimeChannel) client?.removeChannel(reportRealtimeChannel);
  reportRealtimeChannel = null;
}

function subscribeToProblemReports() {
  if (!actor || reportRealtimeChannel) return;
  reportRealtimeChannel = client.channel('admin-problem-report-updates')
    .on('postgres_changes', {
      event: '*', schema: 'public', table: 'problem_reports',
    }, () => {
      window.clearTimeout(reportRefreshTimer);
      reportRefreshTimer = window.setTimeout(() => refreshProblemReports(), 250);
    })
    .subscribe((status) => {
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        notice('Live report updates are unavailable. Use Refresh to check for new reports.', true);
      }
    });
}

async function refreshProblemReports() {
  if (!actor) return;
  try {
    reports = await queryProblemReports();
    drawReports();
    drawDashboard();
    dashboardUpdatedAt = new Date();
    updateDashboardTimestamp();
  } catch (error) {
    notice(`Could not update reports: ${error.message}`, true);
  }
}

async function refreshData() {
  if (!actor) return;
  setDashboardLoading(true);
  try {
    const { data: selfProfile, error: selfError } = await client.from('profiles')
      .select('account_status').eq('id', actor.id).maybeSingle();
    if (selfError || !selfProfile || selfProfile.account_status !== 'active') {
      await client.auth.signOut();
      actor = account = null; role = null;
      showLogin('This account is no longer active.');
      return;
    }
    const { data: selfAdmin, error: selfAdminError } = await client.from('admin_users')
      .select('role').eq('user_id', actor.id).maybeSingle();
    if (selfAdminError || !selfAdmin) {
      await client.auth.signOut();
      actor = account = null; role = null;
      showLogin('This account no longer has admin access.');
      return;
    }
    role = selfAdmin.role;
    showPortal();
    [users, reports, auditEntries] = await Promise.all([
      queryRows('profiles', 'id,email,display_name,account_status,created_at,last_seen_at'),
      queryProblemReports(),
      queryRows('admin_audit_log', 'id,actor_id,action,target_type,target_id,details,created_at'),
    ]);
    [announcements, appSettings, appInfoContent] = await Promise.all([
      queryRows('announcements', 'id,title,body,kind,starts_at,ends_at,is_active,link_url,link_label,hide_after_version,created_at,updated_at'),
      (async () => {
        const { data, error } = await client.from('app_control_settings').select('*').eq('id', true).single();
        if (error) throw error;
        return data;
      })(),
      (async () => {
        const { data, error } = await client.from('app_info_content').select('sections,release_notes,updated_at').eq('id', true).maybeSingle();
        if (error) return null;
        return data;
      })(),
    ]);
    admins = role === 'owner'
      ? await queryRows('admin_users', 'user_id,role,created_by,created_at')
      : [];
    drawDashboard(); drawUsers(); drawReports(); drawTeam(); populateAuditFilters(); drawAudit(); drawAnnouncements(); drawAppControl(); drawAppInfo();
    dashboardUpdatedAt = new Date();
    updateDashboardTimestamp();
    notice('Data refreshed.');
  } catch (error) {
    notice(`Could not load portal data: ${error.message}`, true);
    $$('.stat strong').forEach((node) => { node.classList.remove('skeleton'); node.textContent = '—'; });
    $$('.stat-caption').forEach((node) => { node.textContent = 'Couldn’t load'; node.classList.add('stat-error'); });
    $('#signup-chart').innerHTML = '<p class="empty chart-empty">Couldn’t load signup activity.</p>';
    $('#signup-chart').setAttribute('aria-busy', 'false');
    $('#latest-reports').innerHTML = '<p class="empty">Couldn’t load bug reports.</p>';
    $('#recent-activity').innerHTML = '<p class="empty">Couldn’t load recent activity.</p>';
  } finally { setDashboardLoading(false); }
}

function drawDashboard() {
  const now = new Date();
  const weekStart = new Date(now); weekStart.setHours(0, 0, 0, 0); weekStart.setDate(weekStart.getDate() - 6);
  const priorWeekStart = new Date(weekStart); priorWeekStart.setDate(priorWeekStart.getDate() - 7);
  const newUsers = users.filter((u) => new Date(u.created_at) >= weekStart && new Date(u.created_at) <= now);
  const previousWeekUsers = users.filter((u) => {
    const created = new Date(u.created_at);
    return created >= priorWeekStart && created < weekStart;
  });
  const openReports = reports.filter((r) => r.status !== 'resolved');
  const suspendedUsers = users.filter((u) => u.account_status === 'suspended');
  const values = { users: users.length, new: newUsers.length, open: openReports.length, suspended: suspendedUsers.length };
  [['#stat-users', values.users], ['#stat-new', values.new], ['#stat-open', values.open], ['#stat-suspended', values.suspended]].forEach(([selector, value]) => {
    const node = $(selector);
    node.textContent = String(value);
    node.classList.remove('skeleton');
    node.setAttribute('aria-label', String(value));
  });
  const comparison = previousWeekUsers.length
    ? (newUsers.length === previousWeekUsers.length ? 'Same as last week' : `${newUsers.length > previousWeekUsers.length ? '+' : ''}${newUsers.length - previousWeekUsers.length} vs last week`)
    : 'Last 7 days';
  $('#stat-users-caption').textContent = 'All time';
  $('#stat-new-caption').textContent = comparison;
  $('#stat-open-caption').textContent = openReports.length ? 'Need attention' : 'All clear';
  $('#stat-suspended-caption').textContent = suspendedUsers.length ? 'Currently suspended' : 'None right now';
  $$('.stat-caption').forEach((node) => node.classList.remove('stat-error'));
  $('#stat-open').classList.toggle('stat-warning', openReports.length > 0);
  $('#stat-suspended').classList.toggle('stat-danger', suspendedUsers.length > 0);
  $('#stat-open-caption').classList.toggle('stat-warning-text', openReports.length > 0);
  $('#stat-suspended-caption').classList.toggle('stat-danger-text', suspendedUsers.length > 0);
  const openBadge = $('#reports-badge-dashboard');
  openBadge.hidden = openReports.length === 0;
  openBadge.textContent = openReports.length > 99 ? '99+' : String(openReports.length);
  openBadge.setAttribute('aria-label', `${openReports.length} open report${openReports.length === 1 ? '' : 's'}`);

  const days = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() - (6 - i));
    return { date: day, label: day.toLocaleDateString(undefined, { weekday: 'short' }), count: 0 };
  });
  newUsers.forEach((u) => {
    const created = new Date(u.created_at); created.setHours(0, 0, 0, 0);
    const match = days.find((d) => d.date.getTime() === created.getTime()); if (match) match.count++;
  });
  const highest = Math.max(0, ...days.map((d) => d.count));
  const raw = Math.max(5, highest + 1);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const normalized = raw / magnitude;
  const ceiling = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  const chartMax = ceiling * magnitude;
  const ticks = [chartMax, Math.round(chartMax * 2 / 3), Math.round(chartMax / 3), 0];
  const chartDays = days.map((d) => {
    const today = d.date.toDateString() === new Date().toDateString();
    const title = `${d.date.toLocaleDateString(undefined, { weekday: 'short', day: '2-digit', month: 'short' })}: ${d.count} signup${d.count === 1 ? '' : 's'}`;
    const height = d.count ? `${Math.max(4, d.count / chartMax * 70)}%` : '3px';
    return `<div class="chart-column ${today ? 'is-today' : ''}" tabindex="0" role="img" aria-label="${esc(title)}" title="${esc(title)}"><span class="chart-value ${d.count ? '' : 'is-zero'}">${d.count || '0'}</span><span class="chart-bar" style="--bar-height:${height}"></span><span class="chart-day">${esc(d.label)}${today ? `<small>${d.date.getDate()}</small>` : ''}</span></div>`;
  }).join('');
  const gridlines = ticks.map((tick, index) => `<span class="chart-gridline" style="--grid-position:${index * 28}%"></span><span class="chart-y-label" style="--grid-position:${index * 28}%">${tick}</span>`).join('');
  const plotLines = ticks.map((_, index) => `<span class="chart-gridline" aria-hidden="true" style="--grid-position:${index * 28}%"></span>`).join('');
  $('#signup-chart').innerHTML = `<div class="chart-axis" aria-hidden="true">${gridlines}</div><div class="chart-plot">${plotLines}<div class="chart-columns">${chartDays}</div></div>`;
  $('#signup-chart').setAttribute('aria-busy', 'false');

  const latest = [...reports].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 5);
  $('#latest-reports').innerHTML = latest.map((r) => {
    const area = String(r.area || 'other').replaceAll('_', ' ');
    const reporter = r.reporter_email || users.find((u) => u.id === r.user_id)?.display_name || 'Guest';
    return `<button type="button" class="dashboard-report-row" data-report="${esc(r.id)}" aria-label="Open ${esc(area)} report, ${esc(relativeTime(r.created_at))}"><span class="dashboard-report-copy"><span class="dashboard-report-title"><b>${esc(reporter)}</b><small class="dashboard-report-category">${esc(area)}</small></span><span class="dashboard-report-message">${esc(r.description || 'No message provided')}</span><small class="dashboard-report-time">${esc(relativeTime(r.created_at))}</small></span>${badge(r.status)}</button>`;
  }).join('') || '<div class="empty dashboard-empty"><b>No bug reports yet</b><span>New reports from users will appear here.</span></div>';
  drawRecentActivity();
}

function drawRecentActivity() {
  const entries = [...auditEntries].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 5);
  $('#recent-activity').innerHTML = entries.map((entry) => {
    const user = users.find((item) => item.id === entry.actor_id);
    const actorName = user?.display_name || user?.email || 'System';
    const action = String(entry.action || 'updated').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
    const targetType = String(entry.target_type || '').replace(/[._]+/g, ' ').trim();
    const target = targetType ? ` · ${targetType}` : '';
    const glyph = /delete|remove/i.test(entry.action) ? '×' : /suspend|disable/i.test(entry.action) ? '!' : /create|add|invite/i.test(entry.action) ? '+' : '↻';
    return `<div class="activity-row"><span class="activity-icon" aria-hidden="true">${glyph}</span><p><strong>${esc(actorName)}</strong> ${esc(action)}${esc(target)}</p><time datetime="${esc(entry.created_at)}" title="${esc(date(entry.created_at))}">${esc(relativeTime(entry.created_at))}</time></div>`;
  }).join('') || '<div class="empty dashboard-empty"><b>No activity yet.</b></div>';
}

function drawUsers() {
  const q = $('#user-search').value.trim().toLowerCase();
  const status = $('#user-status').value;
  $$('#user-status-pills [data-status]').forEach((button) => button.classList.toggle('active', button.dataset.status === status));
  const matches = users.filter((u) => {
    const statusMatch = !status || (status === 'new_7_days'
      ? new Date(u.created_at) >= new Date(Date.now() - 7 * 86400000)
      : u.account_status === status);
    return statusMatch && `${u.display_name} ${u.email}`.toLowerCase().includes(q);
  });
  $('#users-body').innerHTML = matches.map((u) => `<tr class="clickable" tabindex="0" data-user="${esc(u.id)}"><td><b>${esc(u.display_name || 'Unnamed account')}</b></td><td>${esc(u.email)}</td><td>${badge(u.account_status)}</td><td>${esc(shortDate(u.created_at))}</td><td>${esc(date(u.last_seen_at))}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No accounts found.</td></tr>';
  $('#users-cards').innerHTML = matches.map((u) => `<button type="button" class="mobile-data-card" data-user="${esc(u.id)}"><span class="mobile-card-main"><b>${esc(u.display_name || 'Unnamed account')}</b><span class="mobile-card-chevron" aria-hidden="true">›</span></span><span class="mobile-card-sub">${esc(u.email)}</span><span class="mobile-card-meta">${badge(u.account_status)} <span>Joined ${esc(shortDate(u.created_at))}</span></span></button>`).join('') || '<p class="empty mobile-empty">No accounts found.</p>';
}

function openUser(id, trigger = document.activeElement) {
  const user = users.find((item) => item.id === id); if (!user) return;
  const admin = admins.find((item) => item.user_id === id);
  const canManage = !admin || role === 'owner';
  const suspend = user.account_status === 'active';
  const name = user.display_name || 'Unnamed account';
  const words = name.trim().split(/\s+/).filter(Boolean);
  const initials = (words.length > 1 ? `${words[0][0]}${words[1][0]}` : (words[0]?.[0] || '?')).toUpperCase();
  const formatUserDateTime = (value) => {
    if (!value) return { date: 'Never', time: '' };
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return { date: 'Never', time: '' };
    const parts = new Intl.DateTimeFormat(undefined, { day: '2-digit', month: 'short', year: 'numeric' }).formatToParts(parsed);
    const dateLabel = ['day', 'month', 'year'].map((part) => parts.find((item) => item.type === part)?.value).filter(Boolean).join(' ');
    const timeLabel = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(parsed);
    return { date: dateLabel, time: timeLabel };
  };
  const joined = formatUserDateTime(user.created_at);
  const lastSeen = formatUserDateTime(user.last_seen_at);
  const email = user.email || '—';
  const roleLabel = admin ? 'Admin' : 'User';
  const statusLabel = user.account_status === 'active' ? 'Active' : 'Suspended';
  const emailIcon = '<svg class="user-detail-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m3.5 7 8.5 6 8.5-6"/></svg>';
  const infoIcon = '<svg class="user-detail-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>';
  const suspendIcon = '<svg class="user-detail-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></svg>';
  $('#user-detail').innerHTML = `<div class="modal-bar" aria-hidden="true"></div><div class="modal-body user-detail-body"><header class="modal-head user-detail-head"><div class="modal-head-icon user-detail-avatar" aria-hidden="true">${esc(initials)}</div><div class="modal-title-block user-detail-identity"><h2 id="user-detail-name">${esc(name)}</h2><div class="user-detail-badges"><span class="user-detail-badge ${suspend ? 'user-detail-suspended' : 'user-detail-active'}"><i aria-hidden="true"></i>${statusLabel}</span><span class="user-detail-badge ${admin ? 'user-detail-admin' : 'user-detail-user'}">${roleLabel}</span></div></div><button class="modal-x" type="button" data-modal-close aria-label="Close">×</button></header><section class="modal-card user-detail-card user-detail-email" aria-label="Email address">${emailIcon}<div class="user-detail-email-copy"><span class="user-detail-label">Email</span><span class="user-detail-value" title="${esc(email)}">${esc(email)}</span></div><button id="user-detail-copy" class="btn btn-ghost user-detail-copy" type="button">Copy</button></section><div class="user-detail-grid"><section class="modal-card user-detail-card user-detail-stat"><span class="user-detail-label">Joined</span><span class="user-detail-value">${esc(joined.date)}</span>${joined.time ? `<span class="user-detail-sub">${esc(joined.time)}</span>` : ''}</section><section class="modal-card user-detail-card user-detail-stat"><span class="user-detail-label">Last seen</span><span class="user-detail-value">${esc(lastSeen.date)}</span>${lastSeen.time ? `<span class="user-detail-sub">${esc(lastSeen.time)}</span>` : ''}</section></div><aside class="modal-note user-detail-note">${infoIcon}<p>This portal only manages the online account. Local-only files and workspaces stay on the user's device.</p></aside><footer class="modal-actions user-detail-actions"><button class="btn btn-ghost user-detail-close-action" type="button" data-modal-close>Close</button>${canManage && user.id !== actor.id ? `<button id="user-status-action" type="button" class="btn ${suspend ? 'btn-danger' : 'btn-primary'}">${suspend ? suspendIcon : ''}<span>${suspend ? 'Suspend account' : 'Reactivate account'}</span></button>` : ''}</footer></div>`;
  const dialog = $('#user-dialog');
  $('#user-detail-copy').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(email);
      button.textContent = 'Copied';
      window.setTimeout(() => { if (button.isConnected) button.textContent = 'Copy'; }, 1500);
    } catch (_) {}
  });
  showAdminModal(dialog, '#user-detail-copy', trigger);
  $('#user-status-action')?.addEventListener('click', async () => {
    if (suspend && !await confirmAdminAction({ title: 'Suspend this account?', message: `${user.email} will lose access to online services.`, confirmLabel: 'Suspend account' })) return;
    const action = $('#user-status-action');
    const originalLabel = action.textContent;
    dialog.dataset.saving = 'true'; action.disabled = true; action.textContent = suspend ? 'Suspending…' : 'Reactivating…';
    try {
      const { error } = await client.rpc('admin_set_user_status', { p_user_id: id, p_status: suspend ? 'suspended' : 'active' });
      if (error) { notice(error.message, true); return; }
      delete dialog.dataset.saving; closeAdminModal(dialog); await refreshData();
    } finally { delete dialog.dataset.saving; if (action.isConnected) { action.disabled = false; action.textContent = originalLabel; } }
  });
}

function drawReports() {
  const newReportCount = reports.filter((report) => report.status === 'new').length;
  for (const selector of ['#reports-badge-sidebar', '#reports-badge-mobile']) {
    const badgeNode = $(selector);
    badgeNode.hidden = newReportCount === 0;
    badgeNode.classList.toggle('dot', newReportCount === 1);
    badgeNode.textContent = newReportCount === 1 ? '' : newReportCount > 99 ? '99+' : String(newReportCount);
    badgeNode.setAttribute('aria-label', `${newReportCount} new report${newReportCount === 1 ? '' : 's'}`);
  }
  const status = $('#report-status').value;
  $$('#report-status-pills [data-status]').forEach((button) => button.classList.toggle('active', button.dataset.status === status));
  const matches = reports.filter((r) => !status || (status === 'open' ? r.status !== 'resolved' : r.status === status));
  const allSelected = matches.length > 0 && matches.every((r) => selectedReportIds.has(r.id));
  $('#reports-body').innerHTML = matches.map((r) => `<tr class="clickable" tabindex="0" data-report="${esc(r.id)}"><td><input class="report-select" type="checkbox" data-report-select="${esc(r.id)}" aria-label="Select report" ${selectedReportIds.has(r.id) ? 'checked' : ''}></td><td><b>${esc(r.area.replaceAll('_', ' '))}</b><small>${esc(r.description.slice(0, 90))}${r.description.length > 90 ? '…' : ''}</small></td><td>${esc(r.reporter_email || users.find((u) => u.id === r.user_id)?.email || 'Guest')}<small>${esc(r.app_version || 'App version unknown')} · ${esc(r.platform || r.device_info || 'Device not provided')}</small></td><td>${esc(shortDate(r.created_at))}</td><td>${badge(r.status)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No reports found.</td></tr>';
  $('#reports-cards').innerHTML = matches.map((r) => `<article class="mobile-data-card report-card" data-report-card="${esc(r.id)}"><label class="report-card-check"><input class="report-select" type="checkbox" data-report-select="${esc(r.id)}" aria-label="Select report" ${selectedReportIds.has(r.id) ? 'checked' : ''}></label><button class="report-card-open" type="button" data-report="${esc(r.id)}"><span class="mobile-card-main"><b>${esc(r.area.replaceAll('_', ' '))}</b>${badge(r.status)}</span><span class="mobile-card-sub">${esc(r.description.slice(0, 120))}${r.description.length > 120 ? '…' : ''}</span><span class="mobile-card-sub">${esc(r.reporter_email || users.find((u) => u.id === r.user_id)?.email || 'Guest')}</span><span class="mobile-card-meta">${esc(r.app_version || 'App version unknown')} · ${esc(shortDate(r.created_at))}</span><span class="mobile-card-chevron" aria-hidden="true">Open report ›</span></button></article>`).join('') || '<p class="empty mobile-empty">No reports found.</p>';
  $('#select-all-reports').checked = allSelected;
  $('#delete-selected-reports').disabled = selectedReportIds.size === 0;
  $('#delete-selected-reports').textContent = `Delete selected (${selectedReportIds.size})`;
  $('#mobile-selected-count').textContent = `${selectedReportIds.size} selected`;
  $('#mobile-bulk-actions').hidden = selectedReportIds.size === 0 || currentPage !== 'reports';
}

async function deleteProblemReports(reportIds, { all = false, confirmMessage, onConfirmed = null, onFinished = null } = {}) {
  if (!await confirmAdminAction({ title: 'Delete report(s)?', message: confirmMessage, confirmLabel: 'Delete' })) return false;
  onConfirmed?.();
  try {
    try { await deleteReportAttachments(reportIds, all); }
    catch (error) {
      notice(`Could not delete report attachments. Apply the report attachment cleanup migration, then retry. ${error.message}`, true);
      return false;
    }
    const { data, error } = await client.rpc('admin_delete_problem_reports', { p_report_ids: all ? null : reportIds });
    if (error) { notice(error.message, true); return false; }
    selectedReportIds.clear();
    await refreshData();
    const count = Number(data) || 0;
    notice(`Deleted ${count} report${count === 1 ? '' : 's'}.`);
    return true;
  } finally { onFinished?.(); }
}

async function deleteReportAttachments(reportIds, all) {
  const fields = 'source_file_path,output_file_path,screenshot_file_path';
  const paths = new Set();
  const addPaths = (rows) => {
    for (const row of rows ?? []) {
      for (const value of [row.source_file_path, row.output_file_path, row.screenshot_file_path]) {
        if (typeof value === 'string' && value.trim()) paths.add(value);
      }
    }
  };

  if (all) {
    const pageSize = 500;
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await client.from('problem_reports')
        .select(fields).order('created_at', { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      addPaths(data);
      if (!data || data.length < pageSize) break;
    }
  } else if (reportIds.length) {
    const { data, error } = await client.from('problem_reports')
      .select(fields).in('id', reportIds);
    if (error) throw error;
    addPaths(data);
  }

  const attachments = [...paths];
  for (let offset = 0; offset < attachments.length; offset += 100) {
    const { error } = await client.storage.from('report-files')
      .remove(attachments.slice(offset, offset + 100));
    if (error) throw error;
  }
}

async function openReport(id, trigger = document.activeElement) {
  const report = reports.find((item) => item.id === id); if (!report) return;
  const reporter = users.find((item) => item.id === report.user_id);
  const reporterEmail = reporter?.email ?? report.reporter_email ?? 'Guest';
  const context = JSON.stringify(report.context ?? {}, null, 2);
  const reportDate = new Date(report.created_at);
  const dateLabel = `${reportDate.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' })} · ${reportDate.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  const fileName = (path) => {
    if (!path) return '';
    const rawName = String(path).split('/').pop() || String(path);
    try { return decodeURIComponent(rawName); } catch (_) { return rawName; }
  };
  let screenshotLink = '';
  if (report.screenshot_file_path) {
    try {
      const { data, error } = await client.storage.from('report-files')
        .createSignedUrl(report.screenshot_file_path, 3600);
      if (!error && data?.signedUrl) {
        screenshotLink = `<a class="report-attachment-link" href="${esc(data.signedUrl)}" target="_blank" rel="noopener">View attached screenshot</a>`;
      }
    } catch (_) {}
  }
  const attachments = [
    report.source_file_path && `<span class="report-tag">Source: ${esc(fileName(report.source_file_path))}</span>`,
    report.output_file_path && `<span class="report-tag">Output: ${esc(fileName(report.output_file_path))}</span>`,
    report.screenshot_file_path && `<span class="report-tag">Screenshot: ${esc(fileName(report.screenshot_file_path))}</span>`,
    report.app_version && `<span class="report-tag">App ${esc(report.app_version)}</span>`,
    report.platform && `<span class="report-tag">${esc(report.platform)}</span>`,
    report.device_info && `<span class="report-tag">${esc(report.device_info)}</span>`,
  ].filter(Boolean).join('');
  const replyHelp = report.user_id
    ? 'Appears in the reporter’s in-app Announcements.'
    : 'Appears in the reporter’s in-app Announcements. Guest reports do not have an account recipient.';
  reportEditing = { id: report.id, status: report.status, notes: report.admin_note ?? '' };
  $('#report-detail').innerHTML = `<div class="modal-bar" aria-hidden="true"></div><div class="report-dialog-body"><header class="modal-head report-modal-head"><div class="modal-head-icon report-category-icon" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M4 1.5A1.5 1.5 0 0 0 2.5 3v10A1.5 1.5 0 0 0 4 14.5h8a1.5 1.5 0 0 0 1.5-1.5V5l-4-3.5zM9 2.6 12.4 5H9zM5 7h6v1H5zm0 2.5h6v1H5z"/></svg></div><div class="modal-title-block"><div class="report-title-line"><h2 id="report-dialog-title">${esc(String(report.area || 'other').replaceAll('_', ' '))}</h2><span id="report-status-chip" class="report-status-chip">${esc(statusText(report.status))}</span></div><div class="report-header-meta"><span id="report-reporter-email">${esc(reporterEmail)}</span><button id="report-copy-email" class="report-copy-button" type="button" aria-label="Copy reporter email">Copy</button><time datetime="${esc(report.created_at)}">${esc(dateLabel)}</time></div></div><button class="modal-x report-close-x" type="button" data-modal-close aria-label="Close report details">×</button></header><div class="report-dialog-scroll"><section class="modal-card report-description"><h3 class="report-section-title">Report</h3><p class="report-message">${esc(report.description || '')}</p>${attachments ? `<div class="report-tags">${attachments}</div>` : ''}${screenshotLink ? `<div class="report-attachment-links">${screenshotLink}</div>` : ''}<details><summary>Technical context</summary><pre>${esc(context)}</pre></details></section><section class="modal-card report-control-card report-status-card"><h3 class="report-section-title">Status</h3><select id="detail-status" class="visually-hidden" aria-label="Report status"><option value="new">New</option><option value="seen">Seen</option><option value="in_progress">In progress</option><option value="resolved">Resolved</option></select><div id="detail-status-buttons" class="report-status-segments" role="group" aria-label="Set report status"><button type="button" data-status="new" aria-pressed="false">New</button><button type="button" data-status="seen" aria-pressed="false">Seen</button><button type="button" data-status="in_progress" aria-pressed="false">In progress</button><button type="button" data-status="resolved" aria-pressed="false">Resolved</button></div></section><section class="modal-card report-control-card"><header class="report-field-heading"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0a5 5 0 0 0-5 5v2.1c-.6.5-1 1.2-1 2V14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9.1c0-.8-.4-1.5-1-2V5a5 5 0 0 0-5-5m-3 5a3 3 0 1 1 6 0v2H5zm1 5h4v1H6z"/></svg><div><h3>Admin notes</h3><p>Private. Only admins can see this.</p></div></header><label class="modal-field" for="detail-notes"><span class="visually-hidden">Admin notes</span><textarea id="detail-notes" rows="3" maxlength="8000" placeholder="Internal notes for the admin team">${esc(report.admin_note)}</textarea><span class="report-field-footer"><small class="report-counter" id="report-notes-count">0 / 8000</small><small id="report-save-error" class="modal-error" role="alert" hidden></small></span></label></section><section class="modal-card report-control-card"><header class="report-field-heading"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1.5 15 8 1 14.5l2.2-5.7L10 8 3.2 7.2z"/></svg><div><h3>Reply to user</h3><p>${esc(replyHelp)}</p></div></header><label class="modal-field" for="detail-reply"><span class="visually-hidden">Reply to user</span><textarea id="detail-reply" rows="3" maxlength="8000" placeholder="Write a private reply for the reporter" ${report.user_id ? '' : 'disabled'}>${esc(report.admin_reply)}</textarea><span class="report-field-footer"><small class="report-counter" id="report-reply-count">0 / 8000</small><small id="report-reply-error" class="modal-error" role="alert" hidden></small></span></label>${!report.user_id ? '<p class="modal-hint report-guest-hint">Guest reports have no account recipient, so a private in-app reply cannot be sent.</p>' : ''}<p id="report-reply-status" class="report-reply-status" role="status" hidden></p><div class="report-reply-actions"><button id="send-report-reply" class="btn btn-ghost" type="button" ${report.user_id && String(report.admin_reply ?? '').trim() ? '' : 'disabled'}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1.5 15 8 1 14.5l2.2-5.7L10 8 3.2 7.2z"/></svg><span>Send reply</span></button></div></section></div><footer class="modal-actions detail-actions"><button id="delete-report" class="btn btn-danger-outline" type="button"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 5.5v7m5-7v7M2 3.5h12m-9.5 0 .5-2h5l.5 2m-8 0 .7 11h8.6l.7-11"/></svg><span>Delete report</span></button><div class="report-footer-right"><span id="report-dirty" class="report-dirty" hidden><i aria-hidden="true"></i>Unsaved changes</span><button id="report-close" class="btn btn-ghost" type="button" data-modal-close>Close</button><button id="save-report" class="btn btn-primary" type="button" disabled><span>Save report</span></button></div></footer></div>`;
  $('#detail-status').value = report.status;
  const statusNames = { new: 'New', seen: 'Seen', in_progress: 'In progress', resolved: 'Resolved' };
  const syncStatus = () => {
    const value = $('#detail-status').value;
    $$('#detail-status-buttons [data-status]').forEach((button) => {
      const selected = button.dataset.status === value;
      button.setAttribute('aria-pressed', String(selected));
      button.classList.toggle('selected', selected);
    });
    const chip = $('#report-status-chip');
    chip.textContent = statusNames[value] ?? statusText(value);
    chip.className = `report-status-chip status-${value}`;
  };
  const resizeTextarea = (textarea) => {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
    textarea.style.overflowY = textarea.scrollHeight > 160 ? 'auto' : 'hidden';
  };
  const updateCounters = () => {
    $('#report-notes-count').textContent = `${$('#detail-notes').value.length} / 8000`;
    $('#report-reply-count').textContent = `${$('#detail-reply').value.length} / 8000`;
  };
  const updateDirty = () => {
    const dirty = reportHasUnsavedChanges($('#report-dialog'));
    $('#report-dirty').hidden = !dirty;
    $('#save-report').disabled = !dirty || $('#report-dialog').dataset.saving === 'true';
  };
  syncStatus();
  updateCounters();
  [$('#detail-notes'), $('#detail-reply')].forEach(resizeTextarea);
  showAdminModal($('#report-dialog'), '#detail-status-buttons button', trigger);
  $('#detail-status-buttons').addEventListener('click', (event) => {
    const button = event.target.closest('[data-status]');
    if (!button) return;
    $('#detail-status').value = button.dataset.status;
    syncStatus();
    updateDirty();
  });
  $('#detail-notes').addEventListener('input', () => { resizeTextarea($('#detail-notes')); updateCounters(); updateDirty(); });
  $('#detail-reply').addEventListener('input', () => {
    resizeTextarea($('#detail-reply'));
    updateCounters();
    $('#send-report-reply').disabled = !report.user_id || !$('#detail-reply').value.trim();
    const statusNode = $('#report-reply-status');
    statusNode.textContent = 'Reply not sent yet.';
    statusNode.hidden = !$('#detail-reply').value.trim();
  });
  $('#report-copy-email').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(reporterEmail);
      button.textContent = 'Copied';
      window.setTimeout(() => { if (button.isConnected) button.textContent = 'Copy'; }, 1500);
    } catch (_) {
      button.textContent = 'Unavailable';
      window.setTimeout(() => { if (button.isConnected) button.textContent = 'Copy'; }, 1500);
    }
  });
  $('#send-report-reply').addEventListener('click', async () => {
    const reply = $('#detail-reply').value.trim();
    if (!report.user_id || !reply) return;
    const button = $('#send-report-reply');
    const errorNode = $('#report-reply-error');
    errorNode.hidden = true;
    button.disabled = true;
    button.classList.add('is-loading');
    button.innerHTML = '<span class="report-spinner" aria-hidden="true"></span><span>Sending…</span>';
    const dialog = $('#report-dialog');
    dialog.dataset.saving = 'true';
    let error;
    try { ({ error } = await client.rpc('admin_send_problem_report_reply', { p_report_id: report.id, p_admin_reply: reply })); }
    catch (requestError) { error = requestError; }
    finally { delete dialog.dataset.saving; button.classList.remove('is-loading'); }
    if (error) {
      errorNode.textContent = error.message;
      errorNode.hidden = false;
      button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1.5 15 8 1 14.5l2.2-5.7L10 8 3.2 7.2z"/></svg><span>Send reply</span>';
      button.disabled = !$('#detail-reply').value.trim();
      return;
    }
    report.admin_reply = reply;
    const statusNode = $('#report-reply-status');
    statusNode.textContent = 'Reply sent to this user’s Announcements.';
    statusNode.hidden = false;
    button.innerHTML = '<span>Sent ✓</span>';
    button.disabled = true;
    window.setTimeout(() => {
      if (!button.isConnected) return;
      button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1.5 15 8 1 14.5l2.2-5.7L10 8 3.2 7.2z"/></svg><span>Send reply</span>';
      button.disabled = !$('#detail-reply').value.trim();
    }, 2000);
  });
  $('#save-report').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const dialog = $('#report-dialog');
    const errorNode = $('#report-save-error');
    errorNode.hidden = true;
    dialog.dataset.saving = 'true';
    button.disabled = true;
    button.innerHTML = '<span class="report-spinner" aria-hidden="true"></span><span>Saving…</span>';
    let error;
    try { ({ error } = await client.rpc('admin_save_problem_report', { p_report_id: report.id, p_status: $('#detail-status').value, p_admin_note: $('#detail-notes').value, p_admin_reply: report.admin_reply ?? '' })); }
    catch (requestError) { error = requestError; }
    finally { delete dialog.dataset.saving; }
    if (error) {
      errorNode.textContent = error.message;
      errorNode.hidden = false;
      button.innerHTML = '<span>Save report</span>';
      updateDirty();
      return;
    }
    report.status = $('#detail-status').value;
    report.admin_note = $('#detail-notes').value;
    reportEditing = { id: report.id, status: report.status, notes: report.admin_note };
    updateDirty();
    button.innerHTML = '<span>Saved ✓</span>';
    button.disabled = true;
    await refreshData();
    window.setTimeout(() => { if (button.isConnected) button.innerHTML = '<span>Save report</span>'; }, 2000);
  });
  $('#delete-report').addEventListener('click', async () => {
    const dialog = $('#report-dialog');
    const button = $('#delete-report');
    const originalLabel = button.innerHTML;
    const deleted = await deleteProblemReports([report.id], {
      confirmMessage: 'Delete this report? This can’t be undone.',
      onConfirmed: () => { dialog.dataset.saving = 'true'; button.disabled = true; button.innerHTML = '<span class="report-spinner" aria-hidden="true"></span><span>Deleting…</span>'; },
      onFinished: () => { delete dialog.dataset.saving; button.disabled = false; button.innerHTML = originalLabel; },
    });
    if (deleted) {
      reportEditing = null;
      dialog.close();
    }
  });
}

function drawTeam() {
  $('#team-body').innerHTML = admins.map((admin) => {
    const user = users.find((item) => item.id === admin.user_id);
    return `<tr><td>${esc(user?.email ?? 'Account unavailable')}</td><td>${esc(user?.display_name ?? '—')}</td><td>${badge(admin.role)}</td><td>${esc(shortDate(admin.created_at))}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="empty">No admins found.</td></tr>';
  $('#team-cards').innerHTML = admins.map((admin) => {
    const user = users.find((item) => item.id === admin.user_id);
    return `<article class="mobile-data-card"><span class="mobile-card-main"><b>${esc(user?.display_name ?? 'Account unavailable')}</b>${badge(admin.role)}</span><span class="mobile-card-sub">${esc(user?.email ?? 'Account unavailable')}</span><span class="mobile-card-meta">Added ${esc(shortDate(admin.created_at))}</span></article>`;
  }).join('') || '<p class="empty mobile-empty">No admins found.</p>';
}

function drawAudit() {
  const query = $('#audit-search').value.trim().toLowerCase();
  const action = $('#audit-action-filter').value;
  const targetType = $('#audit-target-filter').value;
  const actorId = $('#audit-actor-filter').value;
  const fromValue = $('#audit-date-from').value;
  const toValue = $('#audit-date-to').value;
  const from = fromValue ? new Date(`${fromValue}T00:00:00`) : null;
  const to = toValue ? new Date(`${toValue}T23:59:59.999`) : null;
  const matches = auditEntries.filter((entry) => {
    const user = users.find((item) => item.id === entry.actor_id);
    const searchable = `${entry.action} ${user?.email ?? 'System / removed account'} ${entry.target_type} ${entry.target_id} ${JSON.stringify(entry.details ?? {})}`.toLowerCase();
    const createdAt = new Date(entry.created_at);
    return (!query || searchable.includes(query)) && (!action || entry.action === action) &&
      (!targetType || entry.target_type === targetType) && (!actorId || (actorId === 'system' ? !entry.actor_id : entry.actor_id === actorId)) &&
      (!from || createdAt >= from) && (!to || createdAt <= to);
  });
  const pageCount = Math.max(1, Math.ceil(matches.length / auditPageSize));
  auditPage = Math.min(auditPage, pageCount);
  const startIndex = (auditPage - 1) * auditPageSize;
  const pageEntries = matches.slice(startIndex, startIndex + auditPageSize);
  $('#audit-body').innerHTML = pageEntries.map((entry) => {
    const user = users.find((item) => item.id === entry.actor_id);
    return `<tr><td><b>${esc(entry.action)}</b></td><td>${esc(user?.email ?? 'System / removed account')}</td><td>${esc(entry.target_type)} ${esc(entry.target_id)}</td><td>${esc(JSON.stringify(entry.details ?? {}))}</td><td>${esc(date(entry.created_at))}</td></tr>`;
  }).join('') || `<tr><td colspan="5" class="empty">${auditEntries.length ? 'No matching audit entries.' : 'No audit entries yet.'}</td></tr>`;
  $('#audit-cards').innerHTML = pageEntries.map((entry) => {
    const user = users.find((item) => item.id === entry.actor_id);
    const details = JSON.stringify(entry.details ?? {});
    return `<article class="mobile-data-card"><span class="mobile-card-main"><b>${esc(entry.action)}</b></span><span class="mobile-card-sub">by ${esc(user?.email ?? 'System / removed account')}</span><span class="mobile-card-sub">${esc(entry.target_type)} ${esc(entry.target_id)}</span><span class="mobile-card-meta">${esc(date(entry.created_at))}</span><details class="audit-card-details"><summary>Details</summary><pre>${esc(details)}</pre></details></article>`;
  }).join('') || `<p class="empty mobile-empty">${auditEntries.length ? 'No matching audit entries.' : 'No audit entries yet.'}</p>`;
  $('#audit-page-info').textContent = `Page ${auditPage} of ${pageCount}`;
  $('#audit-range-info').textContent = matches.length
    ? `Showing ${startIndex + 1}–${Math.min(startIndex + auditPageSize, matches.length)} of ${matches.length}`
    : 'Showing 0 of 0';
  $('#audit-prev').disabled = auditPage <= 1;
  $('#audit-next').disabled = auditPage >= pageCount;
  $('#audit-pagination').hidden = matches.length <= auditPageSize;
  $('#audit-loaded-note').textContent = auditEntries.length >= 500
    ? 'Showing the newest 500 audit entries. Use the date filter to narrow this list.'
    : `Showing all ${auditEntries.length} loaded audit entries.`;
  drawActiveAuditFilters();
}

function drawActiveAuditFilters() {
  const filters = [
    ['#audit-action-filter', 'Action'], ['#audit-target-filter', 'Target'], ['#audit-actor-filter', 'Actor'],
  ];
  const chips = filters.flatMap(([selector, label]) => {
    const select = $(selector);
    return select.value ? [{ selector, label, value: select.selectedOptions[0]?.textContent ?? select.value }] : [];
  });
  if ($('#audit-date-from').value) chips.push({ selector: '#audit-date-from', label: 'From', value: $('#audit-date-from').value });
  if ($('#audit-date-to').value) chips.push({ selector: '#audit-date-to', label: 'To', value: $('#audit-date-to').value });
  $('#active-audit-filters').innerHTML = chips.map((chip) => `<button type="button" class="active-filter-chip" data-clear-filter="${chip.selector}">${esc(chip.label)}: ${esc(chip.value)} <span aria-hidden="true">×</span></button>`).join('');
}

function populateAuditFilters() {
  const setOptions = (selector, values, placeholder) => {
    const select = $(selector);
    const selected = select.value;
    const options = [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
    select.innerHTML = `<option value="">${placeholder}</option>${options.map((value) => `<option value="${esc(value)}">${esc(value)}</option>`).join('')}`;
    if (options.includes(selected)) select.value = selected;
  };
  setOptions('#audit-action-filter', auditEntries.map((entry) => entry.action), 'All actions');
  setOptions('#audit-target-filter', auditEntries.map((entry) => entry.target_type), 'All target types');
  const actorSelect = $('#audit-actor-filter');
  const selectedActor = actorSelect.value;
  const actors = [...new Map(auditEntries.map((entry) => {
    const user = users.find((item) => item.id === entry.actor_id);
    return [entry.actor_id || 'system', { id: entry.actor_id || 'system', label: user?.email ?? (entry.actor_id ? 'Removed account' : 'System / removed account') }];
  })).values()].sort((a, b) => a.label.localeCompare(b.label));
  actorSelect.innerHTML = `<option value="">All actors</option>${actors.map((item) => `<option value="${esc(item.id)}">${esc(item.label)}</option>`).join('')}`;
  if (actors.some((item) => item.id === selectedActor)) actorSelect.value = selectedActor;
}

function drawAnnouncements() {
  $('#announcement-history').innerHTML = announcements.map((item) => `<div class="row"><div><b>${esc(item.title)}</b><small>${esc(item.kind)} · ${item.is_active ? 'Active' : 'Inactive'} · Starts ${esc(date(item.starts_at))} · Ends ${esc(date(item.ends_at))}</small>${item.hide_after_version ? `<small>Hidden at app version ${esc(item.hide_after_version)} and newer</small>` : ''}<small>${esc(item.body)}</small></div><div class="announcement-actions"><button class="button" data-edit-announcement="${esc(item.id)}">Edit</button><button class="button danger" data-delete-announcement="${esc(item.id)}">Delete</button></div></div>`).join('') || '<p class="empty">No announcements yet.</p>';
}

function announcementDateInput(value) {
  if (!value) return '';
  const parsed = new Date(value);
  const local = new Date(parsed.getTime() - parsed.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function resetAnnouncementForm() {
  editingAnnouncementId = null;
  $('#announcement-form').reset();
  $('#announcement-form-title').textContent = 'New announcement';
  $('#announcement-submit').textContent = 'Publish';
  $('#announcement-cancel').hidden = true;
  $('#announcement-active').checked = true;
  $('#announcement-starts').value = announcementDateInput(new Date().toISOString());
  $('#announcement-form-error').hidden = true;
  $('#announcement-form-error').textContent = '';
  $('#announcement-link-error').hidden = true;
  $('#announcement-version-error').hidden = true;
}

function editAnnouncement(id, trigger = document.activeElement) {
  const item = announcements.find((announcement) => announcement.id === id);
  if (!item) return;
  editingAnnouncementId = item.id;
  $('#announcement-form-title').textContent = 'Edit announcement';
  $('#announcement-submit').textContent = 'Save changes';
  $('#announcement-cancel').hidden = false;
  $('#announcement-title').value = item.title;
  $('#announcement-message').value = item.body;
  $('#announcement-kind').value = item.kind;
  $('#announcement-starts').value = announcementDateInput(item.starts_at);
  $('#announcement-ends').value = announcementDateInput(item.ends_at);
  $('#announcement-active').checked = item.is_active;
  $('#announcement-link-url').value = item.link_url ?? '';
  $('#announcement-link-label').value = item.link_label ?? '';
  $('#announcement-hide-after-version').value = item.hide_after_version ?? '';
  $('#announcement-form-error').hidden = true;
  showAdminModal($('#announcement-dialog'), '#announcement-title', trigger);
}

function drawAppControl() {
  if (!appSettings) return;
  $('#maintenance-enabled').checked = appSettings.maintenance_enabled;
  $('#latest-version').value = appSettings.latest_version;
  $('#minimum-version').value = appSettings.minimum_supported_version;
  $('#apk-download-url').value = appSettings.apk_download_url ?? '';
  const flags = appSettings.feature_flags ?? {};
  $('#feature-switches').innerHTML = featureDefinitions.map(([key, title, description]) => `<div class="control-row"><div><b>${esc(title)}</b><small>${esc(description)}</small></div><label class="switch"><input type="checkbox" data-feature="${esc(key)}" ${flags[key] !== false ? 'checked' : ''}><span></span></label></div>`).join('');
}

function drawAppInfo() {
  const unavailable = !appInfoContent;
  $('#app-info-unavailable').hidden = !unavailable;
  $('#save-app-info').disabled = unavailable;
  $('#add-info-section').disabled = unavailable;
  $('#add-info-release').disabled = unavailable;
  $('#app-info-sections-count').textContent = unavailable ? '0' : String(appInfoContent.sections.length);
  $('#app-info-history-count').textContent = unavailable ? '0' : String(appInfoContent.release_notes.length);
  setAppInfoTab(appInfoActiveTab, false);
  if (unavailable) {
    $('#app-info-sections').innerHTML = '';
    $('#app-info-releases').innerHTML = '';
    $('#app-info-releases-empty').hidden = true;
    return;
  }
  $('#app-info-sections').innerHTML = appInfoContent.sections.map((section, index) => `
    <article class="app-info-accordion info-editor info-editor-section${appInfoOpenSectionIndex === index ? ' is-open' : ''}" data-info-section="${index}">
      <button class="app-info-accordion-header" id="app-info-section-heading-${index}" type="button" data-app-info-toggle="sections" data-index="${index}" aria-expanded="${appInfoOpenSectionIndex === index}" aria-controls="app-info-section-panel-${index}"><span class="app-info-accordion-number">${index + 1}</span><span class="app-info-accordion-summary" data-section-summary>${esc(section.title || 'Untitled section')}</span><svg class="bi-icon app-info-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M1.646 4.646a.5.5 0 0 1 .708 0L8 10.293l5.646-5.647a.5.5 0 0 1 .708.708l-6 6a.5.5 0 0 1-.708 0l-6-6a.5.5 0 0 1 0-.708"/></svg></button>
      <div class="app-info-accordion-panel" id="app-info-section-panel-${index}" role="region" aria-labelledby="app-info-section-heading-${index}" aria-hidden="${appInfoOpenSectionIndex !== index}" ${appInfoOpenSectionIndex === index ? '' : 'inert'}><div class="app-info-accordion-inner">${appInfoFieldsHTML('sections', section, index)}<div class="app-info-item-actions"><button class="button danger" type="button" data-remove-info-section="${index}">Remove section</button></div></div></div>
    </article>`).join('');
  $('#app-info-releases').innerHTML = appInfoContent.release_notes.map((release, index) => `
    <article class="app-info-accordion info-editor info-editor-release${appInfoOpenReleaseIndex === index ? ' is-open' : ''}" data-info-release="${index}">
      <button class="app-info-accordion-header" id="app-info-release-heading-${index}" type="button" data-app-info-toggle="history" data-index="${index}" aria-expanded="${appInfoOpenReleaseIndex === index}" aria-controls="app-info-release-panel-${index}"><span class="app-info-accordion-number">${index + 1}</span><span class="app-info-accordion-summary"><span data-release-summary-version>${esc(release.version || 'Untitled version')}</span><span class="app-info-accordion-meta" data-release-summary-date>${esc(release.date || 'Date not set')}</span></span><span class="app-info-latest-badge" data-release-summary-latest ${release.is_latest ? '' : 'hidden'}>Latest</span><i class="bi bi-chevron-down app-info-chevron" aria-hidden="true"></i></button>
      <div class="app-info-accordion-panel" id="app-info-release-panel-${index}" role="region" aria-labelledby="app-info-release-heading-${index}" aria-hidden="${appInfoOpenReleaseIndex !== index}" ${appInfoOpenReleaseIndex === index ? '' : 'inert'}><div class="app-info-accordion-inner">${appInfoFieldsHTML('history', release, index)}<div class="app-info-item-actions"><button class="button danger" type="button" data-remove-info-release="${index}">Remove update history</button></div></div></div>
    </article>`).join('');
  $('#app-info-releases-empty').hidden = appInfoContent.release_notes.length > 0;
  filterAppInfoReleases();
}

function appInfoFieldsHTML(kind, item, index, sheet = false) {
  const detailsText = (item.details ?? []).join('\n');
  if (kind === 'sections') return `<div class="app-info-fields${sheet ? ' app-info-sheet-fields' : ''}" data-app-info-form data-kind="sections" data-index="${index}">
    <label class="app-info-field-wide">Section title<input data-app-info-field="title" maxlength="80" value="${esc(item.title)}" required></label>
    <label class="app-info-field-wide">Details <small>Put each paragraph on its own line.</small><textarea data-app-info-field="details" rows="5" required>${esc(detailsText)}</textarea></label>
  </div>`;
  return `<div class="app-info-fields${sheet ? ' app-info-sheet-fields' : ''}" data-app-info-form data-kind="history" data-index="${index}">
    <div class="version-fields app-info-version-fields"><label>Version<input data-app-info-field="version" maxlength="32" value="${esc(item.version)}" required></label><label>Date or label<input data-app-info-field="date" maxlength="64" value="${esc(item.date)}" required></label></div>
    <label class="app-info-field-wide">Date and time picker <small>Choose a date and time to fill the Date or label field. You can still type a custom label there.</small><input data-app-info-field="date_time" type="datetime-local" value="${esc(appInfoDateTimeInput(item.date, item.date_time))}"></label>
    <label class="app-info-field-wide">Features <small>One item per line.</small><textarea data-app-info-field="features" rows="4">${esc((item.features ?? []).join('\n'))}</textarea></label>
    <label class="app-info-field-wide">Fixes and updates <small>One item per line.</small><textarea data-app-info-field="fixes" rows="4">${esc((item.fixes ?? []).join('\n'))}</textarea></label>
    <label class="info-current-version"><span><b>Mark as current version</b><small>This entry gets the latest badge in the app.</small></span><input data-app-info-field="is_latest" type="checkbox" ${item.is_latest ? 'checked' : ''}></label>
  </div>`;
}

function appInfoDateTimeInput(value, dateTime = '') {
  if (!dateTime && !value) return '';
  const parsed = new Date(dateTime || value);
  if (Number.isNaN(parsed.getTime())) return '';
  const local = new Date(parsed.getTime() - parsed.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function appInfoDateTimeLabel(value) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(parsed);
}

function updateAppInfoField(input) {
  const form = input.closest('[data-app-info-form]');
  if (!form || !appInfoContent) return;
  const kind = form.dataset.kind;
  const index = Number(form.dataset.index);
  const item = kind === 'sections' ? appInfoContent.sections[index] : appInfoContent.release_notes[index];
  if (!item) return;
  const field = input.dataset.appInfoField;
  if (field === 'is_latest') {
    if (input.checked) appInfoContent.release_notes.forEach((release) => { release.is_latest = false; });
    item.is_latest = input.checked;
    $$('[data-app-info-field="is_latest"]').forEach((checkbox) => {
      const checkboxForm = checkbox.closest('[data-app-info-form]');
      checkbox.checked = appInfoContent.release_notes[Number(checkboxForm.dataset.index)]?.is_latest === true;
    });
  } else if (field === 'date_time') {
    item.date = input.value ? appInfoDateTimeLabel(input.value) : '';
    item.date_time = input.value ? new Date(input.value).toISOString() : '';
    const dateLabel = form.querySelector('[data-app-info-field="date"]');
    if (dateLabel) dateLabel.value = item.date;
  } else if (['details', 'features', 'fixes'].includes(field)) {
    item[field] = input.value.split('\n');
  } else {
    item[field] = input.value;
    if (field === 'date') {
      const parsed = new Date(item.date);
      item.date_time = Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
      const dateTime = form.querySelector('[data-app-info-field="date_time"]');
      if (dateTime) dateTime.value = appInfoDateTimeInput(item.date, item.date_time);
    }
  }
  updateAppInfoHeader(input, kind, item);
  if (kind === 'history') {
    if (field === 'is_latest') updateAppInfoLatestBadges();
    if (field === 'version' || field === 'date' || field === 'date_time') filterAppInfoReleases();
  }
}

function openAppInfoSheet(kind, index, focusField = null) {
  if (!appInfoMobileQuery.matches || !appInfoContent) return;
  const item = kind === 'sections' ? appInfoContent.sections[index] : appInfoContent.release_notes[index];
  if (!item) return;
  clearTimeout(appInfoSheetCloseTimer);
  appInfoSheetItem = { kind, index };
  appInfoSheetTrigger = document.activeElement;
  const sheet = $('#app-info-sheet');
  $('#app-info-sheet-title').textContent = kind === 'sections' ? (item.title || 'New section') : (item.version || 'New update history');
  $('#app-info-sheet-back-label').textContent = kind === 'sections' ? 'Sections' : 'History';
  $('#app-info-sheet-body').innerHTML = appInfoFieldsHTML(kind, item, index, true);
  $('#app-info-sheet-remove').textContent = kind === 'sections' ? 'Remove section' : 'Remove update';
  sheet.hidden = false;
  sheet.inert = false;
  sheet.setAttribute('aria-hidden', 'false');
  document.body.classList.add('app-info-sheet-open');
  requestAnimationFrame(() => sheet.classList.add('is-open'));
  window.setTimeout(() => {
    const target = focusField
      ? $('#app-info-sheet-body').querySelector(`[data-app-info-field="${focusField}"]`)
      : $('#app-info-sheet-back');
    target?.focus({ preventScroll: true });
    $('#app-info-sheet-body').scrollTop = 0;
  }, 40);
}

function closeAppInfoSheet(returnFocus = true) {
  const sheet = $('#app-info-sheet');
  if (sheet.hidden || sheet.dataset.saving === 'true') return;
  const previous = appInfoSheetItem;
  const trigger = appInfoSheetTrigger;
  sheet.classList.remove('is-open');
  sheet.inert = true;
  sheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('app-info-sheet-open');
  appInfoSheetItem = null;
  appInfoSheetTrigger = null;
  clearTimeout(appInfoSheetCloseTimer);
  appInfoSheetCloseTimer = window.setTimeout(() => { sheet.hidden = true; }, 260);
  if (returnFocus) window.setTimeout(() => {
    const target = trigger?.isConnected ? trigger : previous && document.querySelector(`[data-app-info-toggle="${previous.kind}"][data-index="${previous.index}"]`);
    target?.focus();
  }, 0);
}

async function removeAppInfoItem(kind, index) {
  if (!appInfoContent) return false;
  const items = kind === 'sections' ? appInfoContent.sections : appInfoContent.release_notes;
  if (!items[index]) return false;
  const label = kind === 'sections' ? `information section ${index + 1}` : `update history entry ${index + 1}`;
  if (!await confirmAdminAction({ title: 'Remove this item?', message: `This ${label} will be removed from the draft. Save App Info to publish this change.`, confirmLabel: 'Remove' })) return false;
  items.splice(index, 1);
  if (kind === 'sections') appInfoOpenSectionIndex = null;
  else appInfoOpenReleaseIndex = null;
  if (appInfoSheetItem?.kind === kind && appInfoSheetItem.index === index) closeAppInfoSheet(false);
  drawAppInfo();
  return true;
}

function setAppInfoTab(tab, remember = true, focus = false) {
  appInfoActiveTab = tab === 'history' ? 'history' : 'sections';
  const isHistory = appInfoActiveTab === 'history';
  const sectionTab = $('#app-info-tab-sections');
  const historyTab = $('#app-info-tab-history');
  sectionTab.setAttribute('aria-selected', String(!isHistory));
  historyTab.setAttribute('aria-selected', String(isHistory));
  sectionTab.tabIndex = isHistory ? -1 : 0;
  historyTab.tabIndex = isHistory ? 0 : -1;
  $('#app-info-panel-sections').hidden = isHistory;
  $('#app-info-panel-history').hidden = !isHistory;
  if (remember) {
    try { localStorage.setItem('c2f-admin-app-info-tab', appInfoActiveTab); } catch (_) {}
  }
  if (focus) (isHistory ? historyTab : sectionTab).focus();
}

function filterAppInfoReleases() {
  const query = $('#app-info-history-search').value.trim().toLocaleLowerCase();
  const matchingRows = [...$('#app-info-releases').querySelectorAll('[data-info-release]')].filter((row) => {
    const release = appInfoContent?.release_notes[Number(row.dataset.infoRelease)];
    return release && `${release.version} ${release.date}`.toLocaleLowerCase().includes(query);
  });
  const pageCount = Math.max(1, Math.ceil(matchingRows.length / APP_INFO_RELEASES_PER_PAGE));
  appInfoReleasePage = Math.min(Math.max(1, appInfoReleasePage), pageCount);
  const firstVisibleIndex = (appInfoReleasePage - 1) * APP_INFO_RELEASES_PER_PAGE;
  const visibleRows = new Set(matchingRows.slice(firstVisibleIndex, firstVisibleIndex + APP_INFO_RELEASES_PER_PAGE));
  $('#app-info-releases').querySelectorAll('[data-info-release]').forEach((row) => { row.hidden = !visibleRows.has(row); });

  const hasEntries = Boolean(appInfoContent?.release_notes.length);
  $('#app-info-history-no-results').hidden = !hasEntries || matchingRows.length > 0;
  const pagination = $('#app-info-history-pagination');
  pagination.hidden = matchingRows.length <= APP_INFO_RELEASES_PER_PAGE;
  $('#app-info-history-previous').disabled = appInfoReleasePage <= 1;
  $('#app-info-history-next').disabled = appInfoReleasePage >= pageCount;
  const from = matchingRows.length ? firstVisibleIndex + 1 : 0;
  const to = Math.min(firstVisibleIndex + APP_INFO_RELEASES_PER_PAGE, matchingRows.length);
  $('#app-info-history-page-status').textContent = `Page ${appInfoReleasePage} of ${pageCount} · Showing ${from}–${to} of ${matchingRows.length}`;
}

function updateAppInfoHeader(input, kind, item) {
  const form = input.closest('[data-app-info-form]');
  const index = Number(form?.dataset.index);
  const row = document.querySelector(`[data-info-${kind === 'sections' ? 'section' : 'release'}="${index}"]`);
  if (kind === 'sections' && input.dataset.appInfoField === 'title' && row) {
    row.querySelector('[data-section-summary]').textContent = item.title.trim() || 'Untitled section';
  }
  if (kind === 'history') {
    if (row && input.dataset.appInfoField === 'version') row.querySelector('[data-release-summary-version]').textContent = item.version.trim() || 'Untitled version';
    if (row && ['date', 'date_time'].includes(input.dataset.appInfoField)) row.querySelector('[data-release-summary-date]').textContent = item.date.trim() || 'Date not set';
    if (input.dataset.appInfoField === 'is_latest') {
      document.querySelectorAll(`[data-info-release="${index}"] [data-release-summary-latest]`).forEach((badge) => { badge.hidden = !item.is_latest; });
    }
  }
  if (appInfoSheetItem?.kind === kind && appInfoSheetItem.index === index) {
    $('#app-info-sheet-title').textContent = kind === 'sections' ? (item.title.trim() || 'New section') : (item.version.trim() || 'New update history');
  }
}

function updateAppInfoLatestBadges() {
  $('#app-info-releases').querySelectorAll('[data-info-release]').forEach((row) => {
    const index = Number(row.dataset.infoRelease);
    row.querySelector('[data-release-summary-latest]').hidden = !appInfoContent.release_notes[index]?.is_latest;
  });
}

function editorLines(value) {
  return value.split('\n').map((line) => line.trim()).filter(Boolean);
}

function readAppInfoEditors() {
  if (!appInfoContent) return { sections: [], releaseNotes: [] };
  const sections = appInfoContent.sections.map((section) => ({
    ...section,
    title: String(section.title ?? '').trim(),
    details: editorLines((section.details ?? []).join('\n')),
  }));
  const releaseNotes = appInfoContent.release_notes.map((release) => ({
    ...release,
    version: String(release.version ?? '').trim(),
    date: String(release.date ?? '').trim(),
    features: editorLines((release.features ?? []).join('\n')),
    fixes: editorLines((release.fixes ?? []).join('\n')),
    is_latest: release.is_latest === true,
  }));
  return { sections, releaseNotes };
}

async function saveAppInfo() {
  if (!appInfoContent || $('#save-app-info').disabled) return false;
  const { sections, releaseNotes } = readAppInfoEditors();
  if (!sections.length || sections.some((item) => !item.title || !item.details.length)) {
    notice('Each App Info section needs a title and at least one detail.', true); return false;
  }
  if (!releaseNotes.length || releaseNotes.filter((item) => item.is_latest).length !== 1) {
    notice('Keep at least one release entry and mark exactly one as the current version.', true); return false;
  }
  if (releaseNotes.some((item) => !item.version || !item.date)) {
    notice('Each release entry needs a version and date or label.', true); return false;
  }
  $('#save-app-info').disabled = true;
  $('#app-info-sheet-save').disabled = true;
  const sheet = $('#app-info-sheet');
  const sheetSave = $('#app-info-sheet-save');
  const oldSheetLabel = sheetSave.textContent;
  const sheetRemove = $('#app-info-sheet-remove');
  if (!sheet.hidden) {
    sheet.dataset.saving = 'true'; sheetSave.textContent = 'Saving…';
    sheetRemove.disabled = true; $('#app-info-sheet-close').disabled = true; $('#app-info-sheet-back').disabled = true;
  }
  let error;
  try {
    ({ error } = await client.rpc('admin_update_app_info', {
      p_sections: sections,
      p_release_notes: releaseNotes,
    }));
  } catch (requestError) {
    error = requestError;
  } finally {
    $('#save-app-info').disabled = false;
    $('#app-info-sheet-save').disabled = false;
    delete sheet.dataset.saving;
    sheetSave.textContent = oldSheetLabel;
    sheetRemove.disabled = false; $('#app-info-sheet-close').disabled = false; $('#app-info-sheet-back').disabled = false;
  }
  if (error) { notice(error.message, true); return false; }
  closeAppInfoSheet(false);
  await refreshData();
  showPage('app-info');
  notice('App Info and update history saved.');
  return true;
}

async function saveAppSettings(changes, auditLabel) {
  const { error } = await client.rpc('admin_update_app_settings', {
    p_maintenance_enabled: changes.maintenance_enabled ?? appSettings.maintenance_enabled,
    p_latest_version: changes.latest_version ?? appSettings.latest_version,
    p_minimum_supported_version: changes.minimum_supported_version ?? appSettings.minimum_supported_version,
    p_feature_flags: changes.feature_flags ?? appSettings.feature_flags,
    p_apk_download_url: changes.apk_download_url ?? appSettings.apk_download_url ?? '',
  });
  if (error) { notice(error.message, true); return false; }
  await refreshData();
  notice(auditLabel);
  return true;
}

function showPage(page) {
  if (page === 'team' && role !== 'owner') page = 'dashboard';
  currentPage = page;
  window.scrollTo({ top: 0, behavior: 'auto' });
  $$('.page').forEach((node) => { node.hidden = node.id !== `page-${page}`; });
  $$('.nav').forEach((node) => node.classList.toggle('active', node.dataset.page === page));
  $$('#mobile-tabs [data-page]').forEach((node) => node.classList.toggle('active', node.dataset.page === page));
  $('#more-tab').classList.toggle('active', !['dashboard', 'users', 'reports', 'announcements'].includes(page));
  $('#mobile-bulk-actions').hidden = selectedReportIds.size === 0 || page !== 'reports';
  closeAdminModal($('#more-dialog'));
  $('#page-title').textContent = ({ dashboard: 'Dashboard', users: 'Users', reports: 'Bug reports', announcements: 'Announcements', 'app-control': 'App control', 'app-info': 'App Info', team: 'Admin team', audit: 'Audit log' })[page];
  $('#mobile-page-title').textContent = $('#page-title').textContent;
}

function initTheme() {
  const saved = localStorage.getItem('c2f-admin-theme') || 'system';
  setTheme(saved);
  $('#appearance').addEventListener('change', () => setTheme($('#appearance').value));
  $('#mobile-appearance').addEventListener('change', () => setTheme($('#mobile-appearance').value));
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if ((localStorage.getItem('c2f-admin-theme') || 'system') === 'system') setTheme('system');
  });
}

async function init() {
  initTheme();
  setupAdminDialogs();
  const sidebar = $('#admin-sidebar');
  const desktopSidebar = window.matchMedia('(min-width: 900px)');
  sidebar.addEventListener('pointerenter', () => { if (desktopSidebar.matches) setSidebarCollapsed(false); });
  sidebar.addEventListener('pointerleave', () => {
    if (desktopSidebar.matches && !sidebar.contains(document.activeElement)) setSidebarCollapsed(true);
  });
  sidebar.addEventListener('focusin', () => { if (desktopSidebar.matches) setSidebarCollapsed(false); });
  sidebar.addEventListener('focusout', (event) => {
    if (desktopSidebar.matches && !sidebar.contains(event.relatedTarget) && !sidebar.matches(':hover')) setSidebarCollapsed(true);
  });
  $('#mobile-sidebar-toggle').addEventListener('click', () => setMobileSidebarOpen(!$('#portal').classList.contains('mobile-sidebar-open')));
  $('#mobile-sidebar-backdrop').addEventListener('click', () => setMobileSidebarOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && $('#portal').classList.contains('mobile-sidebar-open')) {
      setMobileSidebarOpen(false);
      $('#mobile-sidebar-toggle').focus();
    }
  });
  try { setSidebarCollapsed(true); } catch (_) { setSidebarCollapsed(true); }
  try {
    if (localStorage.getItem('c2f-admin-app-info-tab') === 'history') appInfoActiveTab = 'history';
  } catch (_) {}
  if (!supabaseConfig?.url || supabaseConfig.url.includes('YOUR_PROJECT') || !supabaseConfig.anonKey || supabaseConfig.anonKey.includes('YOUR_SUPABASE')) {
    showLogin('Set up docs/admin/config.js from config.example.js with the new project URL and anon key.');
    $('#login-form').querySelectorAll('input,button').forEach((node) => { node.disabled = true; });
    return;
  }
  client = createClient(supabaseConfig.url, supabaseConfig.anonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  $('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); $('#login-error').textContent = '';
    const { error } = await client.auth.signInWithPassword({ email: $('#email').value.trim(), password: $('#password').value });
    if (error) { $('#login-error').textContent = error.message; return; }
    try { await loadActor(); } catch (e) { await client.auth.signOut(); showLogin(e.message); }
  });
  $('#signout').addEventListener('click', async () => { await client.auth.signOut(); actor = account = null; role = null; showLogin(); });
  $('#refresh').addEventListener('click', refreshData);
  window.setInterval(updateDashboardTimestamp, 30000);
  $('#mobile-refresh').addEventListener('click', refreshData);
  $('#page-dashboard').addEventListener('click', (event) => {
    const report = event.target.closest('[data-report]');
    if (report) { openReport(report.dataset.report, report); return; }
    const target = event.target.closest('[data-dashboard-target]');
    if (!target) return;
    const destination = target.dataset.dashboardTarget;
    if (destination === 'reports' || destination === 'open-reports') {
      $('#report-status').value = destination === 'open-reports' ? 'open' : '';
      drawReports();
      showPage('reports');
    } else {
      $('#user-search').value = '';
      $('#user-status').value = destination === 'new-users' ? 'new_7_days' : destination === 'suspended-users' ? 'suspended' : '';
      drawUsers();
      showPage('users');
    }
  });
  $$('.nav').forEach((node) => node.addEventListener('click', () => {
    showPage(node.dataset.page);
    if (window.matchMedia('(max-width: 899px)').matches) setMobileSidebarOpen(false);
  }));
  $$('#mobile-tabs [data-page], .more-link').forEach((node) => node.addEventListener('click', () => showPage(node.dataset.page)));
  $('#more-tab').addEventListener('click', (event) => showAdminModal($('#more-dialog'), null, event.currentTarget));
  $('#mobile-signout').addEventListener('click', async () => { closeAdminModal($('#more-dialog')); await $('#signout').click(); });
  $('#audit-open-filters').addEventListener('click', (event) => showAdminModal($('#audit-filter-dialog'), null, event.currentTarget));
  $('#audit-filter-apply').addEventListener('click', () => closeAdminModal($('#audit-filter-dialog')));
  $('#app-info-tab-sections').addEventListener('click', () => setAppInfoTab('sections'));
  $('#app-info-tab-history').addEventListener('click', () => setAppInfoTab('history'));
  $('.app-info-tabs').addEventListener('keydown', (event) => {
    const tabs = [$('#app-info-tab-sections'), $('#app-info-tab-history')];
    const currentIndex = tabs.indexOf(event.target.closest('[role="tab"]'));
    if (currentIndex < 0) return;
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex + tabs.length - 1) % tabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabs.length - 1;
    else return;
    event.preventDefault();
    setAppInfoTab(nextIndex === 0 ? 'sections' : 'history', true, true);
  });
  const auditToolbar = $('.audit-toolbar');
  const auditFilterNodes = ['#audit-action-filter', '#audit-target-filter', '#audit-actor-filter', ...$$('.audit-date-filter'), '#audit-clear-filters'].map((s) => typeof s === 'string' ? $(s) : s);
  const moveAuditFilters = () => {
    const target = window.matchMedia('(max-width: 899px)').matches ? $('#audit-filter-fields') : auditToolbar;
    auditFilterNodes.forEach((node) => target.append(node));
  };
  moveAuditFilters();
  window.matchMedia('(max-width: 899px)').addEventListener('change', moveAuditFilters);
  document.querySelectorAll('[data-app-info-collapse]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.appInfoCollapse === 'sections') appInfoOpenSectionIndex = null;
    else appInfoOpenReleaseIndex = null;
    drawAppInfo();
  }));
  $('#add-info-section').addEventListener('click', () => {
    if (!appInfoContent) return;
    appInfoContent.sections.push({ id: `custom_${Date.now()}`, title: '', icon: 'info', details: [''] });
    const newIndex = appInfoContent.sections.length - 1;
    appInfoOpenSectionIndex = newIndex;
    drawAppInfo();
    if (appInfoMobileQuery.matches) openAppInfoSheet('sections', newIndex, 'title');
    else $(`#app-info-sections [data-info-section="${newIndex}"] [data-app-info-field="title"]`)?.focus();
  });
  $('#add-info-release').addEventListener('click', () => {
    if (!appInfoContent) return;
    appInfoContent.release_notes.forEach((entry) => { entry.is_latest = false; });
    const publishedAt = new Date();
    appInfoContent.release_notes.unshift({ version: '', date: appInfoDateTimeLabel(publishedAt), date_time: publishedAt.toISOString(), is_latest: true, features: [], fixes: [] });
    appInfoOpenReleaseIndex = 0;
    appInfoReleasePage = 1;
    $('#app-info-history-search').value = '';
    drawAppInfo();
    if (appInfoMobileQuery.matches) openAppInfoSheet('history', 0, 'version');
    else $('#app-info-releases [data-app-info-field="version"]')?.focus();
  });
  $('#app-info-sections').addEventListener('click', async (event) => {
    const toggle = event.target.closest('[data-app-info-toggle="sections"]');
    if (toggle) {
      const index = Number(toggle.dataset.index);
      if (appInfoMobileQuery.matches) { openAppInfoSheet('sections', index); return; }
      appInfoOpenSectionIndex = appInfoOpenSectionIndex === index ? null : index;
      drawAppInfo();
      return;
    }
    const remove = event.target.closest('[data-remove-info-section]');
    if (!remove || !appInfoContent) return;
    await removeAppInfoItem('sections', Number(remove.dataset.removeInfoSection));
  });
  $('#app-info-releases').addEventListener('click', async (event) => {
    const toggle = event.target.closest('[data-app-info-toggle="history"]');
    if (toggle) {
      const index = Number(toggle.dataset.index);
      if (appInfoMobileQuery.matches) { openAppInfoSheet('history', index); return; }
      appInfoOpenReleaseIndex = appInfoOpenReleaseIndex === index ? null : index;
      drawAppInfo();
      return;
    }
    const remove = event.target.closest('[data-remove-info-release]');
    if (!remove || !appInfoContent) return;
    await removeAppInfoItem('history', Number(remove.dataset.removeInfoRelease));
  });
  document.addEventListener('input', (event) => {
    if (event.target.matches('[data-app-info-field]')) updateAppInfoField(event.target);
  });
  $('#app-info-sheet-back').addEventListener('click', () => closeAppInfoSheet());
  $('#app-info-sheet-close').addEventListener('click', () => closeAppInfoSheet());
  $('#app-info-sheet').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeAppInfoSheet();
  });
  $('#app-info-sheet-remove').addEventListener('click', async () => {
    if (appInfoSheetItem) await removeAppInfoItem(appInfoSheetItem.kind, appInfoSheetItem.index);
  });
  $('#app-info-sheet-save').addEventListener('click', saveAppInfo);
  $('#app-info-sheet').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); closeAppInfoSheet(); return; }
    if (event.key !== 'Tab') return;
    const focusable = $$('#app-info-sheet button:not(:disabled), #app-info-sheet input:not(:disabled), #app-info-sheet select:not(:disabled), #app-info-sheet textarea:not(:disabled), #app-info-sheet a[href]');
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  $('#app-info-sheet-body').addEventListener('focusin', (event) => {
    if (event.target.matches('input, textarea')) window.setTimeout(() => event.target.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 120);
  });
  document.addEventListener('change', (event) => {
    if (event.target.matches('[data-app-info-field="is_latest"]')) updateAppInfoField(event.target);
  });
  appInfoMobileQuery.addEventListener('change', (event) => { if (!event.matches) closeAppInfoSheet(false); });
  const syncAppInfoViewport = () => {
    const viewport = window.visualViewport;
    document.documentElement.style.setProperty('--app-info-viewport-height', `${viewport?.height ?? window.innerHeight}px`);
    document.documentElement.style.setProperty('--app-info-viewport-top', `${viewport?.offsetTop ?? 0}px`);
  };
  syncAppInfoViewport();
  window.visualViewport?.addEventListener('resize', syncAppInfoViewport);
  window.visualViewport?.addEventListener('scroll', syncAppInfoViewport);
  $('#app-info-history-search').addEventListener('input', () => {
    appInfoReleasePage = 1;
    filterAppInfoReleases();
  });
  $('#app-info-history-previous').addEventListener('click', () => {
    if (appInfoReleasePage <= 1) return;
    appInfoReleasePage--;
    filterAppInfoReleases();
  });
  $('#app-info-history-next').addEventListener('click', () => {
    appInfoReleasePage++;
    filterAppInfoReleases();
  });
  $('#save-app-info').addEventListener('click', saveAppInfo);
  $('#user-search').addEventListener('input', drawUsers);
  $('#user-status').addEventListener('change', drawUsers);
  $('#user-status-pills').addEventListener('click', (event) => {
    const button = event.target.closest('[data-status]');
    if (!button) return;
    $('#user-status').value = button.dataset.status;
    drawUsers();
  });
  $('#report-status').addEventListener('change', drawReports);
  $('#report-status-pills').addEventListener('click', (event) => {
    const button = event.target.closest('[data-status]');
    if (!button) return;
    $('#report-status').value = button.dataset.status;
    drawReports();
  });
  ['#audit-search', '#audit-action-filter', '#audit-target-filter', '#audit-actor-filter', '#audit-date-from', '#audit-date-to']
    .forEach((selector) => $(selector).addEventListener(selector === '#audit-search' ? 'input' : 'change', () => {
      auditPage = 1;
      drawAudit();
    }));
  $('#audit-prev').addEventListener('click', () => { auditPage = Math.max(1, auditPage - 1); drawAudit(); });
  $('#audit-next').addEventListener('click', () => { auditPage += 1; drawAudit(); });
  $('#audit-clear-filters').addEventListener('click', () => {
    $('#audit-search').value = '';
    $('#audit-action-filter').value = '';
    $('#audit-target-filter').value = '';
    $('#audit-actor-filter').value = '';
    $('#audit-date-from').value = '';
    $('#audit-date-to').value = '';
    auditPage = 1;
    drawAudit();
  });
  $('#active-audit-filters').addEventListener('click', (event) => {
    const button = event.target.closest('[data-clear-filter]');
    if (!button) return;
    $(button.dataset.clearFilter).value = '';
    auditPage = 1;
    drawAudit();
  });
  $('#reports-cards').addEventListener('change', (event) => {
    const checkbox = event.target.closest('[data-report-select]');
    if (!checkbox) return;
    if (checkbox.checked) selectedReportIds.add(checkbox.dataset.reportSelect);
    else selectedReportIds.delete(checkbox.dataset.reportSelect);
    drawReports();
  });
  $('#reports-cards').addEventListener('click', (event) => {
    const button = event.target.closest('[data-report]');
    if (button) openReport(button.dataset.report, button);
  });
  $('#reports-body').addEventListener('change', (event) => {
    const checkbox = event.target.closest('[data-report-select]');
    if (!checkbox) return;
    if (checkbox.checked) selectedReportIds.add(checkbox.dataset.reportSelect);
    else selectedReportIds.delete(checkbox.dataset.reportSelect);
    drawReports();
  });
  $('#select-all-reports').addEventListener('change', (event) => {
    const status = $('#report-status').value;
    reports.filter((r) => !status || r.status === status).forEach((r) => {
      if (event.target.checked) selectedReportIds.add(r.id);
      else selectedReportIds.delete(r.id);
    });
    drawReports();
  });
  $('#delete-selected-reports').addEventListener('click', () => {
    const ids = [...selectedReportIds];
    if (ids.length) deleteProblemReports(ids, {
      confirmMessage: `Permanently delete ${ids.length} selected report${ids.length === 1 ? '' : 's'}? Each deletion will be recorded in the audit log.`,
    });
  });
  $('#mobile-delete-selected').addEventListener('click', () => $('#delete-selected-reports').click());
  $('#mobile-resolve-selected').addEventListener('click', async () => {
    const ids = [...selectedReportIds];
    if (!ids.length) return;
    const { error } = await client.from('problem_reports').update({ status: 'resolved' }).in('id', ids);
    if (error) { notice(error.message, true); return; }
    selectedReportIds.clear();
    await refreshData();
    showPage('reports');
    notice(`Resolved ${ids.length} report${ids.length === 1 ? '' : 's'}.`);
  });
  $('#delete-all-reports').addEventListener('click', () => deleteProblemReports([], {
    all: true,
    confirmMessage: 'Permanently delete all reports? Each deletion will be recorded in the audit log.',
  }));
  resetAnnouncementForm();
  $('#announcement-new').addEventListener('click', (event) => {
    resetAnnouncementForm();
    showAdminModal($('#announcement-dialog'), '#announcement-title', event.currentTarget);
  });
  $('#announcement-cancel').addEventListener('click', () => {
    resetAnnouncementForm();
    closeAdminModal($('#announcement-dialog'));
  });
  $('#announcement-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('#announcement-form-error').hidden = true;
    $('#announcement-link-error').hidden = true;
    $('#announcement-version-error').hidden = true;
    const linkUrl = $('#announcement-link-url').value.trim();
    if (linkUrl && new URL(linkUrl).protocol !== 'https:') {
      $('#announcement-link-error').textContent = 'Use an https link.';
      $('#announcement-link-error').hidden = false; $('#announcement-link-url').focus(); return;
    }
    const rawHideAfterVersion = $('#announcement-hide-after-version').value.trim().replace(/^v/i, '');
    if (rawHideAfterVersion && !/^\d+(?:\.\d+)*$/.test(rawHideAfterVersion)) {
      $('#announcement-version-error').textContent = 'Enter a version such as 3.0.3.35.';
      $('#announcement-version-error').hidden = false; $('#announcement-hide-after-version').focus(); return;
    }
    const savedAt = new Date().toISOString();
    const values = {
      title: $('#announcement-title').value.trim(),
      body: $('#announcement-message').value.trim(),
      kind: $('#announcement-kind').value,
      starts_at: new Date($('#announcement-starts').value).toISOString(),
      ends_at: $('#announcement-ends').value ? new Date($('#announcement-ends').value).toISOString() : null,
      is_active: $('#announcement-active').checked,
      link_url: linkUrl || null,
      link_label: $('#announcement-link-label').value.trim() || null,
      hide_after_version: rawHideAfterVersion || null,
      updated_at: savedAt,
    };
    // Announcement reads/dismissals are stored on-device by row ID. Rotate
    // the ID when an admin edits a notice so every app version treats the
    // revised message or link as a new unread announcement. Refresh created_at
    // too so it appears near the top of clients' recent-announcement query.
    const dialog = $('#announcement-dialog');
    const submit = $('#announcement-submit');
    const originalLabel = submit.textContent;
    dialog.dataset.saving = 'true'; submit.disabled = true; submit.textContent = 'Saving…';
    let result;
    try {
      result = editingAnnouncementId
        ? await client.from('announcements').update({ ...values, id: crypto.randomUUID(), created_at: savedAt }).eq('id', editingAnnouncementId)
        : await client.from('announcements').insert(values);
    } catch (error) { result = { error }; }
    finally { delete dialog.dataset.saving; submit.disabled = false; submit.textContent = originalLabel; }
    if (result.error) {
      $('#announcement-form-error').textContent = result.error.message;
      $('#announcement-form-error').hidden = false; return;
    }
    resetAnnouncementForm(); closeAdminModal(dialog); await refreshData();
    showPage('announcements'); notice('Announcement saved.');
  });
  $('#announcement-history').addEventListener('click', async (event) => {
    const editButton = event.target.closest('[data-edit-announcement]');
    if (editButton) { editAnnouncement(editButton.dataset.editAnnouncement, editButton); return; }
    const deleteButton = event.target.closest('[data-delete-announcement]');
    if (!deleteButton) return;
    const item = announcements.find((announcement) => announcement.id === deleteButton.dataset.deleteAnnouncement);
    if (!item || !await confirmAdminAction({ title: 'Delete this announcement?', message: `“${item.title}” will be permanently deleted.`, confirmLabel: 'Delete' })) return;
    const { error } = await client.from('announcements').delete().eq('id', item.id);
    if (error) { notice(error.message, true); return; }
    await refreshData(); showPage('announcements'); notice('Announcement deleted.');
  });
  $('#maintenance-enabled').addEventListener('change', async () => {
    await saveAppSettings({ maintenance_enabled: $('#maintenance-enabled').checked }, 'Maintenance setting saved.');
  });
  $('#app-settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    await saveAppSettings({
      latest_version: $('#latest-version').value.trim(),
      minimum_supported_version: $('#minimum-version').value.trim(),
      apk_download_url: $('#apk-download-url').value.trim(),
    }, 'App settings saved.');
    showPage('app-control');
  });
  $('#feature-switches').addEventListener('change', async (event) => {
    const input = event.target.closest('[data-feature]'); if (!input) return;
    const featureFlags = { ...(appSettings.feature_flags ?? {}), [input.dataset.feature]: input.checked };
    await saveAppSettings({ feature_flags: featureFlags }, 'Feature setting saved.');
    showPage('app-control');
  });
  $('#users-body').addEventListener('click', (e) => { const row = e.target.closest('[data-user]'); if (row) openUser(row.dataset.user, row); });
  $('#users-cards').addEventListener('click', (e) => { const card = e.target.closest('[data-user]'); if (card) openUser(card.dataset.user, card); });
  $('#reports-body').addEventListener('click', (e) => { if (e.target.closest('[data-report-select]')) return; const row = e.target.closest('[data-report]'); if (row) openReport(row.dataset.report, row); });
  $$('#users-body, #reports-body').forEach((body) => body.addEventListener('keydown', (event) => {
    const row = event.target.closest('tr[data-user], tr[data-report]');
    if (!row || !['Enter', ' '].includes(event.key)) return;
    if (event.target.matches('[data-report-select]')) return;
    event.preventDefault();
    if (row.dataset.user) openUser(row.dataset.user, row);
    else openReport(row.dataset.report, row);
  }));
  $('#team-open-form').addEventListener('click', (event) => {
    $('#team-form').reset(); $('#team-form-error').hidden = true; $('#team-email-error').hidden = true;
    showAdminModal($('#team-dialog'), '#team-email', event.currentTarget);
  });
  $('#team-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('#team-form-error').hidden = true; $('#team-email-error').hidden = true;
    const email = $('#team-email').value.trim().toLowerCase();
    const user = users.find((item) => item.email.toLowerCase() === email);
    if (!user) { $('#team-email-error').textContent = 'No account with this email exists in the project yet.'; $('#team-email-error').hidden = false; $('#team-email').focus(); return; }
    const nextRole = $('#team-role').value;
    const currentAdmin = admins.find((item) => item.user_id === user.id);
    if (currentAdmin && nextRole === 'user' && !await confirmAdminAction({ title: 'Remove admin access?', message: `${email} will lose access to the admin portal.`, confirmLabel: 'Remove access' })) return;
    const button = $('#team-form button');
    const originalLabel = button.textContent;
    button.disabled = true; button.textContent = 'Saving…';
    const dialog = $('#team-dialog'); dialog.dataset.saving = 'true';
    try {
      const { error } = await client.rpc('owner_set_admin_role', { p_user_id: user.id, p_role: nextRole });
      if (error) { $('#team-form-error').textContent = error.message; $('#team-form-error').hidden = false; return; }
      closeAdminModal(dialog); $('#team-email').value = ''; await refreshData();
    } catch (error) { $('#team-form-error').textContent = error.message; $('#team-form-error').hidden = false; }
    finally { delete dialog.dataset.saving; button.disabled = false; button.textContent = originalLabel; }
  });

  client.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' || !session) { stopProblemReportSubscription(); actor = account = null; role = null; showLogin(); }
  });
  const { data: { session } } = await client.auth.getSession();
  if (!session) { showLogin(); return; }
  try { await loadActor(); } catch (error) { await client.auth.signOut(); showLogin(error.message); }
}

init().catch((error) => showLogin(`Portal initialization failed: ${error.message}`));

const STAGES = [
  { id: 'metadata', label: 'Metadata' },
  { id: 'git-mirror', label: 'Git Mirror' },
  { id: 'git-bundle', label: 'Bundle' },
  { id: 'files-snapshot', label: 'Files' },
  { id: 'issues', label: 'Issues' },
  { id: 'pull-requests', label: 'Pull Requests' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'zip', label: 'ZIP' },
];

const RESTORE_STAGES = [
  { id: 'validating', label: 'Validate' },
  { id: 'repository', label: 'Repository' },
  { id: 'git-push', label: 'Git Push' },
  { id: 'wiki', label: 'Wiki' },
  { id: 'labels-milestones', label: 'Labels & Milestones' },
  { id: 'issues', label: 'Issues' },
  { id: 'pull-requests', label: 'Pull Requests' },
  { id: 'cleanup', label: 'Cleanup' },
  { id: 'releases', label: 'Releases' },
];

const state = {
  activeJobId: null,
  eventSource: null,
  activeRestoreJobId: null,
  restoreEventSource: null,
  archives: [],
  currentArchive: null,
  currentFilesPath: '',
  issuesFilterState: 'all',
  issuesQuery: '',
  pullsFilterState: 'all',
  pullsQuery: '',
  rateLimit: null,
  secondaryRateLimit: null,
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

async function apiJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

const STORAGE_ACTIVE_VIEW_KEY = 'gitvault:activeView';
const STORAGE_RESTORE_JOB_KEY = 'gitvault:activeRestoreJobId';
const STORAGE_RESTORE_FORM_KEY = 'gitvault:restoreForm';
const RESTORE_CHECKBOX_NAMES = [
  'createIfMissing',
  'restoreGit',
  'forcePush',
  'restoreRepoSettings',
  'restoreLabels',
  'restoreMilestones',
  'restoreIssues',
  'restorePullRequests',
  'restoreClosedPrsAsRealPrs',
  'restoreReleases',
  'restoreWiki',
  'syncExisting',
  'inlineComments',
  'preserveNumberOrder',
];

function readStorageJson(key, fallback = null) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeStorageJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage errors (private browsing / quota)
  }
}

function saveRestoreFormState() {
  const form = document.getElementById('restore-form');
  if (!form) return;
  const saved = {
    archiveId: form.querySelector('[name="archiveId"]')?.value || '',
    targetRepo: form.querySelector('[name="targetRepo"]')?.value || '',
    visibility: form.querySelector('[name="visibility"]')?.value || 'same',
    concurrency: form.querySelector('[name="concurrency"]')?.value || '4',
    writeDelayMs: form.querySelector('[name="writeDelayMs"]')?.value ?? '750',
    checks: {},
  };
  for (const name of RESTORE_CHECKBOX_NAMES) {
    const el = form.querySelector(`[name="${name}"]`);
    if (el) saved.checks[name] = Boolean(el.checked);
  }
  writeStorageJson(STORAGE_RESTORE_FORM_KEY, saved);
}

function applySavedRestoreFormState() {
  const form = document.getElementById('restore-form');
  const saved = readStorageJson(STORAGE_RESTORE_FORM_KEY, null);
  if (!form || !saved || typeof saved !== 'object') return;

  const archiveSelect = form.querySelector('[name="archiveId"]');
  if (archiveSelect && typeof saved.archiveId === 'string' && saved.archiveId) {
    if (Array.from(archiveSelect.options).some((opt) => opt.value === saved.archiveId)) {
      archiveSelect.value = saved.archiveId;
    }
  }
  const targetInput = form.querySelector('[name="targetRepo"]');
  if (targetInput && typeof saved.targetRepo === 'string') {
    targetInput.value = saved.targetRepo;
    targetInput.dispatchEvent(new Event('input'));
  }
  const visibilityEl = form.querySelector('[name="visibility"]');
  if (visibilityEl && typeof saved.visibility === 'string') {
    visibilityEl.value = saved.visibility;
  }
  const concurrencyEl = form.querySelector('[name="concurrency"]');
  if (concurrencyEl && saved.concurrency !== undefined) {
    concurrencyEl.value = String(saved.concurrency);
  }
  const delayEl = form.querySelector('[name="writeDelayMs"]');
  if (delayEl && saved.writeDelayMs !== undefined) {
    delayEl.value = String(saved.writeDelayMs);
  }
  if (saved.checks && typeof saved.checks === 'object') {
    for (const name of RESTORE_CHECKBOX_NAMES) {
      if (typeof saved.checks[name] === 'boolean') {
        const el = form.querySelector(`[name="${name}"]`);
        if (el) el.checked = saved.checks[name];
      }
    }
  }
  updateRestoreBackupPreview();
}

function switchMainView(viewName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${viewName}`);
  });
  writeStorageJson(STORAGE_ACTIVE_VIEW_KEY, viewName);
  if (viewName === 'saved-backups') {
    void loadArchives();
  }
}

function quotaSeverityClass(remaining, limit) {
  if (!limit) return '';
  const ratio = remaining / limit;
  if (ratio <= 0.05) return 'danger';
  if (ratio <= 0.25) return 'warn';
  return '';
}

function renderQuotaPill() {
  const pillEl = document.getElementById('rate-limit-pill');
  const textEl = document.getElementById('rate-limit-text');
  const dotEl = document.getElementById('rate-limit-dot');
  if (!pillEl || !textEl || !dotEl) return;

  const info = state.rateLimit;
  const sec = state.secondaryRateLimit;
  const segments = [];
  const tips = [];
  const remainingRatios = [];

  if (info) {
    const apiRem = Math.max(0, info.remaining);
    const resetTime = info.reset ? new Date(info.reset * 1000).toLocaleTimeString() : '';
    const apiCls = quotaSeverityClass(apiRem, info.limit);
    segments.push(
      `<span class="quota-item"><span class="quota-lbl">API Left</span> <strong class="quota-val ${apiCls}">${apiRem.toLocaleString('en-US')}</strong><span class="quota-max">/${info.limit.toLocaleString('en-US')}</span></span>`
    );
    tips.push(
      `Primary API: ${apiRem.toLocaleString('en-US')}/${info.limit.toLocaleString('en-US')} left${resetTime ? ` (resets ${resetTime})` : ''}`
    );
    remainingRatios.push(apiRem / Math.max(1, info.limit));
  } else {
    segments.push(`<span class="quota-item"><span class="quota-lbl">API Left</span> <strong class="quota-val">Ready</strong></span>`);
  }

  let isHourlyPaused = false;
  if (sec) {
    isHourlyPaused = Boolean(sec.hourlyBlockedUntil && sec.hourlyBlockedUntil > Date.now());
    const minRem = Math.max(0, sec.postsPerMinuteLimit - sec.postsLastMinute);
    const hrRem = isHourlyPaused ? 0 : Math.max(0, sec.postsPerHourLimit - sec.postsLastHour);
    const ptsRem = Math.max(0, sec.pointsPerMinuteLimit - sec.pointsLastMinute);
    const minCls = quotaSeverityClass(minRem, sec.postsPerMinuteLimit);
    const hrCls = isHourlyPaused ? 'danger' : quotaSeverityClass(hrRem, sec.postsPerHourLimit);

    segments.push(
      `<span class="quota-item"><span class="quota-lbl">Writes/min</span> <strong class="quota-val ${minCls}">${minRem}</strong><span class="quota-max">/${sec.postsPerMinuteLimit}</span></span>`,
      `<span class="quota-item"><span class="quota-lbl">Writes/hr</span> <strong class="quota-val ${hrCls}">${hrRem}</strong><span class="quota-max">/${sec.postsPerHourLimit}</span></span>`
    );

    if (isHourlyPaused) {
      const resumeTime = escapeHtml(new Date(sec.hourlyBlockedUntil).toLocaleTimeString());
      segments.push(`<span class="quota-pause-tag">Paused &rarr; ${resumeTime}</span>`);
    }

    remainingRatios.push(
      minRem / Math.max(1, sec.postsPerMinuteLimit),
      hrRem / Math.max(1, sec.postsPerHourLimit),
      ptsRem / Math.max(1, sec.pointsPerMinuteLimit)
    );

    let secTip = `Secondary writes left: ${minRem}/${sec.postsPerMinuteLimit} min, ${hrRem}/${sec.postsPerHourLimit} hr, ${ptsRem}/${sec.pointsPerMinuteLimit} pts/min`;
    if (sec.nextMinuteResetAt && sec.postsLastMinute > 0) {
      secTip += ` • Min slot frees ${new Date(sec.nextMinuteResetAt).toLocaleTimeString()}`;
    }
    if (sec.nextHourResetAt && (sec.postsLastHour > 0 || isHourlyPaused)) {
      secTip += ` • Hour resets ${new Date(sec.nextHourResetAt).toLocaleTimeString()}`;
    }
    tips.push(secTip);
  }

  textEl.innerHTML = segments.join('<span class="quota-sep" aria-hidden="true"></span>');

  const minRemainingRatio = remainingRatios.length ? Math.min(...remainingRatios) : 1;
  dotEl.classList.remove('warn', 'danger');
  if (isHourlyPaused || minRemainingRatio <= 0.05) {
    dotEl.classList.add('danger');
  } else if (minRemainingRatio <= 0.25) {
    dotEl.classList.add('warn');
  }

  tips.push('Click to refresh');
  pillEl.title = tips.join(' | ');
}

function updateRateLimitPill(info) {
  if (!info) return;
  state.rateLimit = info;
  renderQuotaPill();
}

function updateSecondaryLimitPill(sec) {
  if (!sec) return;
  state.secondaryRateLimit = sec;
  renderQuotaPill();
}

function renderStagePills(currentStage, status) {
  const container = document.getElementById('stage-pills');
  const currentIdx = STAGES.findIndex((s) => s.id === currentStage);
  container.innerHTML = STAGES.map((stage, idx) => {
    let cls = 'stage-pill';
    if (status === 'completed' || (currentIdx >= 0 && idx < currentIdx)) {
      cls += ' done';
    } else if (stage.id === currentStage && status === 'running') {
      cls += ' active';
    }
    return `<span class="${cls}">${escapeHtml(stage.label)}</span>`;
  }).join('');
}

function renderJobState(job) {
  const fill = document.getElementById('progress-bar-fill');
  const stageLbl = document.getElementById('progress-stage-label');
  const pctLbl = document.getElementById('progress-percent-label');
  const subtitle = document.getElementById('job-subtitle');
  const cancelBtn = document.getElementById('cancel-job-btn');
  const startBtn = document.getElementById('start-backup-btn');
  const completedActions = document.getElementById('completed-actions');
  const liveStats = document.getElementById('live-stats');

  const pct = Math.max(0, Math.min(100, Number(job.percent || 0)));
  fill.style.width = `${pct}%`;
  fill.classList.remove('done', 'failed');
  if (job.status === 'completed') fill.classList.add('done');
  if (job.status === 'failed' || job.status === 'cancelled') fill.classList.add('failed');

  stageLbl.textContent = job.message || job.stage;
  pctLbl.textContent = `${pct}%`;
  subtitle.textContent = `${job.repo} — ${job.status.toUpperCase()}`;

  cancelBtn.classList.toggle('hidden', job.status !== 'running');
  startBtn.disabled = job.status === 'running';

  renderStagePills(job.stage, job.status);
  if (job.rateLimit) {
    updateRateLimitPill(job.rateLimit);
  }

  if (job.status === 'completed' && job.manifest) {
    const m = job.manifest;
    liveStats.classList.remove('hidden');
    liveStats.innerHTML = `
      <div class="stat-mini"><span class="val">${m.stats.branches} / ${m.stats.tags}</span><span class="lbl">Branches / Tags</span></div>
      <div class="stat-mini"><span class="val">${m.stats.issues}</span><span class="lbl">Bug Reports</span></div>
      <div class="stat-mini"><span class="val">${m.stats.pullRequests}</span><span class="lbl">Merge Requests</span></div>
    `;
    completedActions.classList.remove('hidden');
    document.getElementById('browse-completed-btn').onclick = () => {
      switchMainView('saved-backups');
      void openInspector(m.backupId);
    };
    const zipBtn = document.getElementById('download-completed-zip-btn');
    if (m.artifacts.zipFile) {
      zipBtn.classList.remove('hidden');
      zipBtn.href = `/api/archives/${encodeURIComponent(m.backupId)}/download-zip`;
    } else {
      zipBtn.classList.add('hidden');
    }
    void loadArchives();
  } else {
    completedActions.classList.add('hidden');
    liveStats.classList.add('hidden');
  }
}

function appendLogLine(line) {
  const box = document.getElementById('log-box');
  if (box.textContent === 'Waiting to start...') {
    box.textContent = '';
  }
  box.textContent += (box.textContent ? '\n' : '') + line;
  box.scrollTop = box.scrollHeight;
}

function subscribeToJob(jobId) {
  if (state.eventSource) {
    state.eventSource.close();
  }
  state.activeJobId = jobId;
  document.getElementById('log-box').textContent = '';

  const es = new EventSource(`/api/backups/jobs/${encodeURIComponent(jobId)}/events`);
  state.eventSource = es;

  es.addEventListener('snapshot', (ev) => {
    const job = JSON.parse(ev.data);
    const box = document.getElementById('log-box');
    box.textContent = (job.logs || []).join('\n') || 'Waiting to start...';
    box.scrollTop = box.scrollHeight;
    renderJobState(job);
    if (job.status !== 'running') {
      es.close();
      state.eventSource = null;
    }
  });

  es.addEventListener('progress', (ev) => {
    const data = JSON.parse(ev.data);
    const fill = document.getElementById('progress-bar-fill');
    if (typeof data.percent === 'number') {
      fill.style.width = `${data.percent}%`;
      document.getElementById('progress-percent-label').textContent = `${data.percent}%`;
    }
    document.getElementById('progress-stage-label').textContent = data.message || data.stage;
    renderStagePills(data.stage, 'running');
    if (data.rateLimit) updateRateLimitPill(data.rateLimit);
  });

  es.addEventListener('ratelimit', (ev) => {
    updateRateLimitPill(JSON.parse(ev.data));
  });

  es.addEventListener('secondarylimit', (ev) => {
    updateSecondaryLimitPill(JSON.parse(ev.data));
  });

  es.addEventListener('log', (ev) => {
    const { line } = JSON.parse(ev.data);
    appendLogLine(line);
  });

  es.addEventListener('done', (ev) => {
    const job = JSON.parse(ev.data);
    renderJobState(job);
    es.close();
    state.eventSource = null;
  });
}

async function loadArchives() {
  try {
    const data = await apiJson('/api/archives');
    state.archives = data.archives || [];
    document.getElementById('archives-count-badge').textContent = String(state.archives.length);
    renderArchivesGrid();
    populateRestoreArchiveSelect();
  } catch (err) {
    document.getElementById('archives-grid').innerHTML = `<div class="card empty-state">Failed to load archives: ${escapeHtml(err.message)}</div>`;
  }
}

function populateRestoreArchiveSelect(selectedId) {
  const select = document.getElementById('restore-archive-select');
  if (!select) return;
  const currentVal = selectedId || select.value;
  const optionsHtml = [
    '<option value="">Select a saved backup...</option>',
    ...state.archives.map((item) => {
      const m = item.manifest;
      return `<option value="${escapeHtml(item.id)}">${escapeHtml(m.repo.fullName)} (${escapeHtml(item.id)})</option>`;
    }),
  ];
  select.innerHTML = optionsHtml.join('');
  if (currentVal && state.archives.some((a) => a.id === currentVal)) {
    select.value = currentVal;
  }
  updateRestoreBackupPreview();
}

function updateRestoreBackupPreview() {
  const select = document.getElementById('restore-archive-select');
  const box = document.getElementById('restore-backup-preview');
  if (!select || !box) return;
  const item = state.archives.find((a) => a.id === select.value);
  if (!item) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const m = item.manifest;
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="row-between" style="margin-bottom:6px;">
      <strong>${escapeHtml(m.repo.fullName)}</strong>
      <span class="muted">${escapeHtml(formatDate(m.createdAt))}</span>
    </div>
    <div class="pill-row">
      <span class="pill">${m.stats.branches} branches</span>
      <span class="pill">${m.stats.tags} tags</span>
      <span class="pill">${m.stats.labels} labels</span>
      <span class="pill">${m.stats.issues} issues</span>
      <span class="pill">${m.stats.pullRequests} PRs</span>
      <span class="pill">${m.stats.releases} releases</span>
      <span class="pill">${escapeHtml(formatBytes(m.stats.totalBytes))}</span>
    </div>
  `;
}

function openRestoreForArchive(archiveId) {
  switchMainView('restore');
  populateRestoreArchiveSelect(archiveId);
  saveRestoreFormState();
}

function renderArchivesGrid() {
  const grid = document.getElementById('archives-grid');
  if (state.archives.length === 0) {
    grid.innerHTML = `<div class="card empty-state">No backups saved yet. Switch to <strong>New Backup</strong> to archive a repository.</div>`;
    return;
  }

  grid.innerHTML = state.archives
    .map((item) => {
      const m = item.manifest;
      return `
      <div class="archive-card">
        <div class="row-between">
          <h3>${escapeHtml(m.repo.fullName)}</h3>
          <span class="pill">${escapeHtml(m.repo.isPrivate ? 'Private' : 'Public')}</span>
        </div>
        <div class="muted" style="font-size:12px;">
          <div>Backup ID: <code>${escapeHtml(item.id)}</code></div>
          <div>Created: ${escapeHtml(formatDate(m.createdAt))}</div>
        </div>
        <div class="pill-row">
          <span class="pill">${m.stats.branches} branches</span>
          <span class="pill">${m.stats.tags} tags</span>
          <span class="pill">${m.stats.issues} issues</span>
          <span class="pill">${m.stats.pullRequests} PRs</span>
          <span class="pill">${escapeHtml(formatBytes(m.stats.totalBytes))}</span>
        </div>
        <div class="row-gap" style="margin-top:auto;">
          <button type="button" class="btn btn-primary btn-sm" data-action="browse" data-id="${escapeHtml(item.id)}">Browse</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="restore" data-id="${escapeHtml(item.id)}">Restore</button>
          <a class="btn btn-secondary btn-sm" href="/api/archives/${encodeURIComponent(item.id)}/download-zip">ZIP</a>
          <button type="button" class="btn btn-danger btn-sm" data-action="delete" data-id="${escapeHtml(item.id)}">Delete</button>
        </div>
      </div>`;
    })
    .join('');

  grid.querySelectorAll('button[data-action="browse"]').forEach((btn) => {
    btn.addEventListener('click', () => void openInspector(btn.dataset.id));
  });
  grid.querySelectorAll('button[data-action="restore"]').forEach((btn) => {
    btn.addEventListener('click', () => openRestoreForArchive(btn.dataset.id));
  });
  grid.querySelectorAll('button[data-action="delete"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      if (!confirm(`Delete backup archive "${id}" and its ZIP file? This cannot be undone.`)) {
        return;
      }
      try {
        await apiJson(`/api/archives/${encodeURIComponent(id)}`, { method: 'DELETE' });
        await loadArchives();
      } catch (err) {
        alert(`Failed to delete archive: ${err.message}`);
      }
    });
  });
}

async function openInspector(archiveId) {
  try {
    const details = await apiJson(`/api/archives/${encodeURIComponent(archiveId)}`);
    state.currentArchive = details;
    state.currentFilesPath = '';

    document.getElementById('archives-list-panel').classList.add('hidden');
    document.getElementById('inspector-panel').classList.remove('hidden');

    const m = details.manifest;
    document.getElementById('inspector-title').textContent = m.repo.fullName;
    document.getElementById('inspector-subtitle').textContent = `Backup ID: ${m.backupId} • Created ${formatDate(m.createdAt)} • ${formatBytes(m.stats.totalBytes)}`;
    document.getElementById('inspector-issues-count').textContent = String(m.stats.issues);
    document.getElementById('inspector-pulls-count').textContent = String(m.stats.pullRequests);
    document.getElementById('inspector-zip-btn').href = `/api/archives/${encodeURIComponent(archiveId)}/download-zip`;
    document.getElementById('inspector-restore-btn').onclick = () => openRestoreForArchive(archiveId);

    switchInspectorSubtab('overview');
    renderOverviewTab(details);
    void loadFilesDir('');
    void loadIssuesList();
    void loadPullsList();
  } catch (err) {
    alert(`Could not open archive: ${err.message}`);
  }
}

function switchInspectorSubtab(name) {
  document.querySelectorAll('#inspector-tabs .sub-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.subtab === name);
  });
  document.querySelectorAll('.subtab-content').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `subtab-${name}`);
  });
}

function renderOverviewTab(details) {
  const m = details.manifest;
  const restoreBundleCmd = `git clone "${m.options.outputDir}/${m.backupId}/repo.bundle" ${m.repo.name}-restored`;
  const restoreMirrorCmd = `git clone "${m.options.outputDir}/${m.backupId}/repo.git" ${m.repo.name}-restored`;

  const labelsHtml = (details.labels || []).length
    ? details.labels
        .map(
          (l) =>
            `<span class="pill" style="border-color:#${escapeHtml(l.color || '30363d')}">${escapeHtml(l.name)}</span>`
        )
        .join('')
    : '<span class="muted">No labels recorded</span>';

  const branchesHtml = (details.branches || []).length
    ? details.branches.map((b) => `<span class="pill">${escapeHtml(b.name)}</span>`).join('')
    : '<span class="muted">None</span>';

  const tagsHtml = (details.tags || []).length
    ? details.tags.slice(0, 40).map((t) => `<span class="pill">${escapeHtml(t.name)}</span>`).join('')
    : '<span class="muted">None</span>';

  const warningsHtml = (m.warnings || []).length
    ? `<div class="card" style="margin-top:16px;">
        <h3>Warnings (${m.warnings.length})</h3>
        <ul>${m.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>
      </div>`
    : '';

  const container = document.getElementById('subtab-overview');
  container.innerHTML = `
    <div class="overview-grid">
      <div class="card">
        <h3>Repository Summary</h3>
        <p class="muted">${escapeHtml(m.repo.description || 'No repository description.')}</p>
        <div class="pill-row">
          <span class="pill">Default branch: <strong>${escapeHtml(m.repo.defaultBranch)}</strong></span>
          <span class="pill">${m.stats.issues} bug reports (${m.stats.issueComments} comments)</span>
          <span class="pill">${m.stats.pullRequests} merge requests (${m.stats.prReviews} reviews)</span>
          <span class="pill">${m.stats.releases} releases</span>
          <span class="pill">${m.stats.filesCount} archived files</span>
        </div>
      </div>

      <div class="card">
        <h3>Restore Git Repository</h3>
        <p class="muted" style="margin-top:0;">Clone from the portable single-file bundle or local bare git mirror:</p>
        <div class="restore-cmd">
          <code>${escapeHtml(restoreBundleCmd)}</code>
          <button type="button" class="btn btn-ghost btn-sm copy-btn" data-copy="${escapeHtml(restoreBundleCmd)}">Copy</button>
        </div>
        <div class="restore-cmd">
          <code>${escapeHtml(restoreMirrorCmd)}</code>
          <button type="button" class="btn btn-ghost btn-sm copy-btn" data-copy="${escapeHtml(restoreMirrorCmd)}">Copy</button>
        </div>
      </div>

      <div class="card">
        <h3>Branches (${details.branches.length})</h3>
        <div class="pill-row">${branchesHtml}</div>
      </div>

      <div class="card">
        <h3>Tags (${details.tags.length})</h3>
        <div class="pill-row">${tagsHtml}</div>
      </div>

      <div class="card">
        <h3>Labels (${details.labels.length})</h3>
        <div class="pill-row">${labelsHtml}</div>
      </div>
    </div>
    ${warningsHtml}
  `;

  container.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(btn.dataset.copy);
      const old = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = old;
      }, 1200);
    });
  });
}

async function loadFilesDir(relPath) {
  if (!state.currentArchive) return;
  state.currentFilesPath = relPath;
  const id = state.currentArchive.id;

  const crumbsEl = document.getElementById('files-breadcrumbs');
  const parts = relPath ? relPath.split('/').filter(Boolean) : [];
  let accum = '';
  const crumbHtml = [`<button class="crumb-btn" data-path="">files</button>`];
  for (const part of parts) {
    accum = accum ? `${accum}/${part}` : part;
    crumbHtml.push(`<span class="muted">/</span><button class="crumb-btn" data-path="${escapeHtml(accum)}">${escapeHtml(part)}</button>`);
  }
  crumbsEl.innerHTML = crumbHtml.join('');
  crumbsEl.querySelectorAll('.crumb-btn').forEach((btn) => {
    btn.addEventListener('click', () => void loadFilesDir(btn.dataset.path));
  });

  const listEl = document.getElementById('files-list');
  try {
    const data = await apiJson(`/api/archives/${encodeURIComponent(id)}/files?path=${encodeURIComponent(relPath)}`);
    const entries = data.entries || [];
    if (entries.length === 0) {
      listEl.innerHTML = `<div class="empty-state">No files found in this directory.</div>`;
      return;
    }
    listEl.innerHTML = entries
      .map(
        (e) => `
      <button class="file-row" data-type="${escapeHtml(e.type)}" data-path="${escapeHtml(e.path)}">
        <div class="row-between">
          <span>${e.type === 'dir' ? '&#128193;' : '&#128196;'} ${escapeHtml(e.name)}</span>
          <span class="muted" style="font-size:11px;">${e.type === 'file' ? escapeHtml(formatBytes(e.size)) : 'dir'}</span>
        </div>
      </button>`
      )
      .join('');

    listEl.querySelectorAll('.file-row').forEach((row) => {
      row.addEventListener('click', () => {
        listEl.querySelectorAll('.file-row').forEach((r) => r.classList.remove('selected'));
        row.classList.add('selected');
        if (row.dataset.type === 'dir') {
          void loadFilesDir(row.dataset.path);
        } else {
          void loadFileContent(row.dataset.path);
        }
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function loadFileContent(relPath) {
  if (!state.currentArchive) return;
  const id = state.currentArchive.id;
  const viewer = document.getElementById('file-viewer');
  viewer.innerHTML = '<div class="empty-state">Loading file...</div>';

  try {
    const data = await apiJson(`/api/archives/${encodeURIComponent(id)}/file?path=${encodeURIComponent(relPath)}`);
    const downloadHref = `/api/archives/${encodeURIComponent(id)}/file?path=${encodeURIComponent(relPath)}&download=1`;

    if (data.binary) {
      viewer.innerHTML = `
        <div class="row-between">
          <strong><code>${escapeHtml(data.path)}</code></strong>
          <a class="btn btn-secondary btn-sm" href="${downloadHref}">Download (${escapeHtml(formatBytes(data.size))})</a>
        </div>
        <div class="empty-state">Binary file preview unavailable. Use Download to inspect locally.</div>
      `;
      return;
    }

    viewer.innerHTML = `
      <div class="row-between">
        <div>
          <strong><code>${escapeHtml(data.path)}</code></strong>
          <span class="muted" style="font-size:12px;">(${escapeHtml(formatBytes(data.size))}${data.truncated ? ', preview truncated at 512 KB' : ''})</span>
        </div>
        <a class="btn btn-secondary btn-sm" href="${downloadHref}">Download</a>
      </div>
      <pre class="code-block">${escapeHtml(data.content ?? '')}</pre>
    `;
  } catch (err) {
    viewer.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function loadIssuesList() {
  if (!state.currentArchive) return;
  const id = state.currentArchive.id;
  const listEl = document.getElementById('issues-list');

  try {
    const params = new URLSearchParams({
      state: state.issuesFilterState,
      q: state.issuesQuery,
    });
    const data = await apiJson(`/api/archives/${encodeURIComponent(id)}/issues?${params.toString()}`);
    const issues = data.issues || [];
    if (issues.length === 0) {
      listEl.innerHTML = `<div class="empty-state">No matching bug reports.</div>`;
      return;
    }

    listEl.innerHTML = issues
      .map(
        (iss) => `
      <button class="list-item" data-num="${iss.number}">
        <div class="row-between">
          <strong>#${iss.number} ${escapeHtml(iss.title)}</strong>
          <span class="pill ${iss.state === 'open' ? 'pill-open' : 'pill-closed'}">${escapeHtml(iss.state)}</span>
        </div>
        <div class="muted" style="font-size:12px;margin-top:4px;">
          @${escapeHtml(iss.author)} &bull; ${iss.commentsCount} comments &bull; ${escapeHtml(formatDate(iss.updatedAt))}
        </div>
      </button>`
      )
      .join('');

    listEl.querySelectorAll('.list-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        listEl.querySelectorAll('.list-item').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
        void loadIssueDetail(Number(btn.dataset.num));
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function loadIssueDetail(issueNumber) {
  if (!state.currentArchive) return;
  const id = state.currentArchive.id;
  const detailEl = document.getElementById('issue-detail');
  detailEl.innerHTML = '<div class="empty-state">Loading bug report...</div>';

  try {
    const record = await apiJson(`/api/archives/${encodeURIComponent(id)}/issues/${issueNumber}`);
    const { issue, comments } = record;
    const labelsHtml = (issue.labels || [])
      .map((l) => {
        const name = typeof l === 'string' ? l : l.name;
        const color = typeof l === 'string' ? '30363d' : l.color || '30363d';
        return `<span class="pill" style="border-color:#${escapeHtml(color)}">${escapeHtml(name)}</span>`;
      })
      .join('');

    const commentsHtml = comments.length
      ? comments
          .map(
            (c) => `
          <div class="comment-card">
            <div class="comment-head">
              <strong>@${escapeHtml(c.user?.login ?? 'ghost')}</strong>
              <span class="muted">${escapeHtml(formatDate(c.created_at))}</span>
            </div>
            <div class="comment-body">${escapeHtml(c.body || '_Empty comment_')}</div>
          </div>`
          )
          .join('')
      : '<p class="muted">No comments on this issue.</p>';

    detailEl.innerHTML = `
      <div class="row-between">
        <h2 style="margin:0;">#${issue.number}: ${escapeHtml(issue.title)}</h2>
        <span class="pill ${issue.state === 'open' ? 'pill-open' : 'pill-closed'}">${escapeHtml(issue.state)}</span>
      </div>
      <div class="muted" style="font-size:12px;margin:6px 0 10px;">
        Opened by @${escapeHtml(issue.user?.login ?? 'ghost')} on ${escapeHtml(formatDate(issue.created_at))}
        ${issue.closed_at ? ` • Closed ${escapeHtml(formatDate(issue.closed_at))}` : ''}
      </div>
      ${labelsHtml ? `<div class="pill-row" style="margin-bottom:12px;">${labelsHtml}</div>` : ''}
      <div class="comment-card">
        <div class="comment-head"><strong>Description</strong></div>
        <div class="comment-body">${escapeHtml(issue.body || 'No description provided.')}</div>
      </div>
      <h3 style="margin:18px 0 6px;">Comments (${comments.length})</h3>
      ${commentsHtml}
    `;
  } catch (err) {
    detailEl.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderDiffHtml(diffText) {
  if (!diffText) return '';
  const lines = diffText.split('\n').map((line) => {
    let cls = 'diff-line';
    if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add';
    else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del';
    else if (line.startsWith('@@')) cls += ' diff-hunk';
    return `<div class="${cls}">${escapeHtml(line)}</div>`;
  });
  return `<div class="diff-viewer">${lines.join('')}</div>`;
}

async function loadPullsList() {
  if (!state.currentArchive) return;
  const id = state.currentArchive.id;
  const listEl = document.getElementById('pulls-list');

  try {
    const params = new URLSearchParams({
      state: state.pullsFilterState,
      q: state.pullsQuery,
    });
    const data = await apiJson(`/api/archives/${encodeURIComponent(id)}/pulls?${params.toString()}`);
    const pulls = data.pulls || [];
    if (pulls.length === 0) {
      listEl.innerHTML = `<div class="empty-state">No matching merge requests.</div>`;
      return;
    }

    listEl.innerHTML = pulls
      .map((pr) => {
        const status = pr.merged ? 'merged' : pr.state;
        const pillCls = pr.merged ? 'pill-merged' : pr.state === 'open' ? 'pill-open' : 'pill-closed';
        return `
        <button class="list-item" data-num="${pr.number}">
          <div class="row-between">
            <strong>#${pr.number} ${escapeHtml(pr.title)}</strong>
            <span class="pill ${pillCls}">${escapeHtml(status)}</span>
          </div>
          <div class="muted" style="font-size:12px;margin-top:4px;">
            <code>${escapeHtml(pr.baseRef)}</code> &larr; <code>${escapeHtml(pr.headRef)}</code> &bull;
            ${pr.reviewsCount} reviews &bull; +${pr.additions} / -${pr.deletions}
          </div>
        </button>`;
      })
      .join('');

    listEl.querySelectorAll('.list-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        listEl.querySelectorAll('.list-item').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
        void loadPullDetail(Number(btn.dataset.num));
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

async function loadPullDetail(prNumber) {
  if (!state.currentArchive) return;
  const id = state.currentArchive.id;
  const detailEl = document.getElementById('pull-detail');
  detailEl.innerHTML = '<div class="empty-state">Loading merge request...</div>';

  try {
    const record = await apiJson(`/api/archives/${encodeURIComponent(id)}/pulls/${prNumber}`);
    const { pullRequest: pr, comments, reviews, reviewComments, files, commits, diffText, diffNote } = record;
    const status = pr.merged_at ? 'merged' : pr.state;
    const pillCls = pr.merged_at ? 'pill-merged' : pr.state === 'open' ? 'pill-open' : 'pill-closed';

    const reviewsHtml = reviews.length
      ? reviews
          .map(
            (r) => `
          <div class="comment-card">
            <div class="comment-head">
              <strong>@${escapeHtml(r.user?.login ?? 'ghost')} — ${escapeHtml(r.state)}</strong>
              <span class="muted">${escapeHtml(formatDate(r.submitted_at))}</span>
            </div>
            ${r.body ? `<div class="comment-body">${escapeHtml(r.body)}</div>` : ''}
          </div>`
          )
          .join('')
      : '<p class="muted">No formal reviews.</p>';

    const inlineHtml = reviewComments.length
      ? reviewComments
          .map(
            (rc) => `
          <div class="comment-card">
            <div class="comment-head">
              <strong>@${escapeHtml(rc.user?.login ?? 'ghost')} on <code>${escapeHtml(rc.path)}</code> (line ${escapeHtml(String(rc.line ?? rc.original_line ?? '?'))})</strong>
              <span class="muted">${escapeHtml(formatDate(rc.created_at))}</span>
            </div>
            ${rc.diff_hunk ? `<pre class="code-block" style="margin:0;border:none;border-bottom:1px solid var(--border);">${escapeHtml(rc.diff_hunk)}</pre>` : ''}
            <div class="comment-body">${escapeHtml(rc.body || '')}</div>
          </div>`
          )
          .join('')
      : '<p class="muted">No inline code review comments.</p>';

    const commentsHtml = comments.length
      ? comments
          .map(
            (c) => `
          <div class="comment-card">
            <div class="comment-head">
              <strong>@${escapeHtml(c.user?.login ?? 'ghost')}</strong>
              <span class="muted">${escapeHtml(formatDate(c.created_at))}</span>
            </div>
            <div class="comment-body">${escapeHtml(c.body || '')}</div>
          </div>`
          )
          .join('')
      : '<p class="muted">No conversation comments.</p>';

    const filesHtml = files.length
      ? files
          .map(
            (f) =>
              `<div class="row-between" style="padding:5px 0;border-bottom:1px solid var(--border);font-size:12px;">
                <code>${escapeHtml(f.filename)}</code>
                <span><span style="color:var(--success-text);">+${f.additions}</span> / <span style="color:var(--danger-text);">-${f.deletions}</span> (${escapeHtml(f.status)})</span>
              </div>`
          )
          .join('')
      : '<p class="muted">No changed files recorded.</p>';

    detailEl.innerHTML = `
      <div class="row-between">
        <h2 style="margin:0;">PR #${pr.number}: ${escapeHtml(pr.title)}</h2>
        <span class="pill ${pillCls}">${escapeHtml(status)}</span>
      </div>
      <div class="muted" style="font-size:12px;margin:6px 0 12px;">
        @${escapeHtml(pr.user?.login ?? 'ghost')} wants to merge <code>${escapeHtml(pr.head.label || pr.head.ref)}</code> into <code>${escapeHtml(pr.base.ref)}</code>
        &bull; ${commits.length} commits &bull; ${files.length} files
      </div>

      <div class="comment-card">
        <div class="comment-head"><strong>Description</strong></div>
        <div class="comment-body">${escapeHtml(pr.body || 'No description provided.')}</div>
      </div>

      <h3 style="margin:18px 0 6px;">Reviews (${reviews.length})</h3>
      ${reviewsHtml}

      <h3 style="margin:18px 0 6px;">Inline Review Comments (${reviewComments.length})</h3>
      ${inlineHtml}

      <h3 style="margin:18px 0 6px;">Conversation Comments (${comments.length})</h3>
      ${commentsHtml}

      <h3 style="margin:18px 0 6px;">Changed Files (${files.length})</h3>
      <div>${filesHtml}</div>

      ${
        diffText
          ? `<details style="margin-top:16px;">
              <summary class="btn btn-secondary btn-sm">Toggle Unified Diff</summary>
              ${renderDiffHtml(diffText)}
            </details>`
          : diffNote
            ? `<p class="muted" style="margin-top:12px;">${escapeHtml(diffNote)}</p>`
            : ''
      }
    `;
  } catch (err) {
    detailEl.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
  }
}

function renderRestoreStagePills(currentStage, status) {
  const container = document.getElementById('restore-stage-pills');
  if (!container) return;
  const currentIdx = RESTORE_STAGES.findIndex((s) => s.id === currentStage);
  container.innerHTML = RESTORE_STAGES.map((stage, idx) => {
    let cls = 'stage-pill';
    if (status === 'completed' || (currentIdx >= 0 && idx < currentIdx)) {
      cls += ' done';
    } else if (stage.id === currentStage && status === 'running') {
      cls += ' active';
    }
    return `<span class="${cls}">${escapeHtml(stage.label)}</span>`;
  }).join('');
}

function appendRestoreLogLine(line) {
  const box = document.getElementById('restore-log-box');
  if (box.textContent === 'Waiting to start...') {
    box.textContent = '';
  }
  box.textContent += (box.textContent ? '\n' : '') + line;
  box.scrollTop = box.scrollHeight;
}

function updateRestoreWaitBanner(waitMessage, isRunning) {
  const banner = document.getElementById('restore-wait-banner');
  if (!banner) return;
  if (isRunning && waitMessage) {
    banner.textContent = waitMessage;
    banner.classList.remove('hidden');
  } else {
    banner.textContent = '';
    banner.classList.add('hidden');
  }
}

function renderRestoreJobState(job) {
  const fill = document.getElementById('restore-progress-bar-fill');
  const stageLbl = document.getElementById('restore-progress-stage-label');
  const pctLbl = document.getElementById('restore-progress-percent-label');
  const subtitle = document.getElementById('restore-job-subtitle');
  const cancelBtn = document.getElementById('cancel-restore-btn');
  const startBtn = document.getElementById('start-restore-btn');
  const completedActions = document.getElementById('restore-completed-actions');
  const liveStats = document.getElementById('restore-live-stats');
  const warningsBox = document.getElementById('restore-warnings-box');

  const pct = Math.max(0, Math.min(100, Number(job.percent || 0)));
  fill.style.width = `${pct}%`;
  fill.classList.remove('done', 'failed');
  if (job.status === 'completed') fill.classList.add('done');
  if (job.status === 'failed' || job.status === 'cancelled') fill.classList.add('failed');

  stageLbl.textContent = job.message || job.stage;
  pctLbl.textContent = `${pct}%`;
  subtitle.textContent = `${job.targetRepo} — ${job.status.toUpperCase()}`;
  updateRestoreWaitBanner(job.waitMessage, job.status === 'running');

  cancelBtn.classList.toggle('hidden', job.status !== 'running');
  startBtn.disabled = job.status === 'running';

  renderRestoreStagePills(job.stage, job.status);
  if (job.rateLimit) {
    updateRateLimitPill(job.rateLimit);
  }
  if (job.secondaryRateLimit) {
    updateSecondaryLimitPill(job.secondaryRateLimit);
  }

  if (job.status === 'completed' && job.report) {
    const r = job.report;
    liveStats.classList.remove('hidden');
    liveStats.innerHTML = `
      <div class="stat-mini"><span class="val">${r.stats.branchesPushed} / ${r.stats.tagsPushed}</span><span class="lbl">Branches / Tags</span></div>
      <div class="stat-mini"><span class="val">${r.stats.issuesRestored}${r.stats.issuesUpdated ? ` (+${r.stats.issuesUpdated} upd)` : ''}${r.stats.issuesRemoved ? ` (-${r.stats.issuesRemoved})` : ''}</span><span class="lbl">Issues</span></div>
      <div class="stat-mini"><span class="val">${r.stats.pullRequestsRestored}${r.stats.pullRequestsFallbackAsIssues ? ` (+${r.stats.pullRequestsFallbackAsIssues} fb)` : ''}${r.stats.pullRequestsUpdated ? ` (+${r.stats.pullRequestsUpdated} upd)` : ''}${r.stats.pullRequestsRemoved ? ` (-${r.stats.pullRequestsRemoved})` : ''}</span><span class="lbl">Pull Requests</span></div>
    `;
    completedActions.classList.remove('hidden');
    document.getElementById('open-restored-repo-btn').href = r.targetHtmlUrl;

    if (r.warnings && r.warnings.length > 0) {
      warningsBox.classList.remove('hidden');
      warningsBox.innerHTML = `<strong>Warnings (${r.warnings.length})</strong><ul>${r.warnings
        .map((w) => `<li>${escapeHtml(w)}</li>`)
        .join('')}</ul>`;
    } else {
      warningsBox.classList.add('hidden');
    }
  } else {
    completedActions.classList.add('hidden');
    liveStats.classList.add('hidden');
    warningsBox.classList.add('hidden');
  }
}

function subscribeToRestoreJob(jobId) {
  if (state.restoreEventSource) {
    state.restoreEventSource.close();
  }
  state.activeRestoreJobId = jobId;
  writeStorageJson(STORAGE_RESTORE_JOB_KEY, jobId);
  document.getElementById('restore-log-box').textContent = '';

  const es = new EventSource(`/api/restores/jobs/${encodeURIComponent(jobId)}/events`);
  state.restoreEventSource = es;

  es.addEventListener('snapshot', (ev) => {
    const job = JSON.parse(ev.data);
    const box = document.getElementById('restore-log-box');
    box.textContent = (job.logs || []).join('\n') || 'Waiting to start...';
    box.scrollTop = box.scrollHeight;
    renderRestoreJobState(job);
    if (job.status !== 'running') {
      es.close();
      state.restoreEventSource = null;
    }
  });

  es.addEventListener('progress', (ev) => {
    const data = JSON.parse(ev.data);
    const fill = document.getElementById('restore-progress-bar-fill');
    if (typeof data.percent === 'number') {
      fill.style.width = `${data.percent}%`;
      document.getElementById('restore-progress-percent-label').textContent = `${data.percent}%`;
    }
    document.getElementById('restore-progress-stage-label').textContent = data.message || data.stage;
    updateRestoreWaitBanner(data.waitMessage, true);
    renderRestoreStagePills(data.stage, 'running');
    if (data.rateLimit) updateRateLimitPill(data.rateLimit);
  });

  es.addEventListener('ratelimit', (ev) => {
    updateRateLimitPill(JSON.parse(ev.data));
  });

  es.addEventListener('secondarylimit', (ev) => {
    updateSecondaryLimitPill(JSON.parse(ev.data));
  });

  es.addEventListener('log', (ev) => {
    const { line } = JSON.parse(ev.data);
    appendRestoreLogLine(line);
  });

  es.addEventListener('done', (ev) => {
    const job = JSON.parse(ev.data);
    renderRestoreJobState(job);
    es.close();
    state.restoreEventSource = null;
  });
}

async function init() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchMainView(btn.dataset.view));
  });

  document.getElementById('toggle-token-btn').addEventListener('click', () => {
    const input = document.getElementById('token-input');
    const btn = document.getElementById('toggle-token-btn');
    if (input.type === 'password') {
      input.type = 'text';
      btn.textContent = 'Hide';
    } else {
      input.type = 'password';
      btn.textContent = 'Show';
    }
  });

  document.getElementById('repo-input').addEventListener('input', (e) => {
    const val = e.target.value.trim();
    const hint = document.getElementById('repo-validation');
    if (!val) {
      hint.textContent = '';
      hint.className = 'field-hint';
      return;
    }
    const validSlug = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(val);
    const validUrl = /^https?:\/\/.*github\.com\/[^/]+\/[^/]+/i.test(val) || /^git@[^:]+:[^/]+\/[^/]+/i.test(val);
    if (validSlug || validUrl) {
      hint.textContent = 'Valid repository format.';
      hint.className = 'field-hint ok';
    } else {
      hint.textContent = 'Enter "owner/repo" or a GitHub URL.';
      hint.className = 'field-hint error';
    }
  });

  document.getElementById('backup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    const payload = {
      repo: String(fd.get('repo') || '').trim(),
      token: String(fd.get('token') || '').trim() || undefined,
      outputDir: String(fd.get('outputDir') || '').trim(),
      includeGitMirror: form.querySelector('[name="includeGitMirror"]').checked,
      includeBundle: form.querySelector('[name="includeBundle"]').checked,
      includeFilesSnapshot: form.querySelector('[name="includeFilesSnapshot"]').checked,
      includeIssues: form.querySelector('[name="includeIssues"]').checked,
      includePullRequests: form.querySelector('[name="includePullRequests"]').checked,
      includePrDiffs: form.querySelector('[name="includePrDiffs"]').checked,
      generateMarkdown: form.querySelector('[name="generateMarkdown"]').checked,
      createZip: form.querySelector('[name="createZip"]').checked,
      includeReleases: form.querySelector('[name="includeReleases"]').checked,
      includeReleaseAssets: form.querySelector('[name="includeReleaseAssets"]').checked,
      includeWiki: form.querySelector('[name="includeWiki"]').checked,
    };

    try {
      const data = await apiJson('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      subscribeToJob(data.job.id);
    } catch (err) {
      alert(`Could not start backup: ${err.message}`);
    }
  });

  document.getElementById('cancel-job-btn').addEventListener('click', async () => {
    if (!state.activeJobId) return;
    await apiJson(`/api/backups/jobs/${encodeURIComponent(state.activeJobId)}/cancel`, {
      method: 'POST',
    }).catch(() => undefined);
  });

  document.getElementById('refresh-archives-btn').addEventListener('click', () => void loadArchives());

  document.getElementById('back-to-archives-btn').addEventListener('click', () => {
    document.getElementById('inspector-panel').classList.add('hidden');
    document.getElementById('archives-list-panel').classList.remove('hidden');
  });

  document.querySelectorAll('#inspector-tabs .sub-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchInspectorSubtab(btn.dataset.subtab));
  });

  document.getElementById('issues-search').addEventListener('input', (e) => {
    state.issuesQuery = e.target.value;
    void loadIssuesList();
  });
  document.querySelectorAll('#issues-state-pills .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#issues-state-pills .filter-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.issuesFilterState = btn.dataset.state;
      void loadIssuesList();
    });
  });

  document.getElementById('pulls-search').addEventListener('input', (e) => {
    state.pullsQuery = e.target.value;
    void loadPullsList();
  });
  document.querySelectorAll('#pulls-state-pills .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#pulls-state-pills .filter-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.pullsFilterState = btn.dataset.state;
      void loadPullsList();
    });
  });

  renderStagePills('', 'idle');
  renderRestoreStagePills('', 'idle');

  document.getElementById('restore-archive-select').addEventListener('change', () => updateRestoreBackupPreview());

  document.getElementById('toggle-restore-token-btn').addEventListener('click', () => {
    const input = document.getElementById('restore-token-input');
    const btn = document.getElementById('toggle-restore-token-btn');
    if (input.type === 'password') {
      input.type = 'text';
      btn.textContent = 'Hide';
    } else {
      input.type = 'password';
      btn.textContent = 'Show';
    }
  });

  document.getElementById('restore-target-repo').addEventListener('input', (e) => {
    const val = e.target.value.trim();
    const hint = document.getElementById('restore-repo-validation');
    if (!val) {
      hint.textContent = '';
      hint.className = 'field-hint';
      return;
    }
    const validSlug = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(val);
    const validUrl = /^https?:\/\/.*github\.com\/[^/]+\/[^/]+/i.test(val) || /^git@[^:]+:[^/]+\/[^/]+/i.test(val);
    if (validSlug || validUrl) {
      hint.textContent = 'Valid repository format.';
      hint.className = 'field-hint ok';
    } else {
      hint.textContent = 'Enter "owner/repo" or a GitHub URL.';
      hint.className = 'field-hint error';
    }
  });

  document.getElementById('import-zip-btn').addEventListener('click', () => {
    document.getElementById('import-zip-input').click();
  });

  document.getElementById('import-zip-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const statusEl = document.getElementById('import-zip-status');
    statusEl.textContent = `Uploading and extracting "${file.name}"...`;
    statusEl.className = 'field-hint';

    try {
      const res = await fetch('/api/archives/import-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      await loadArchives();
      populateRestoreArchiveSelect(data.backupId);
      statusEl.textContent = `Imported backup "${data.backupId}".`;
      statusEl.className = 'field-hint ok';
    } catch (err) {
      statusEl.textContent = `ZIP import failed: ${err.message}`;
      statusEl.className = 'field-hint error';
    } finally {
      e.target.value = '';
    }
  });

  const restoreForm = document.getElementById('restore-form');
  restoreForm.addEventListener('input', (ev) => {
    if (ev.target?.id === 'restore-token-input') return;
    saveRestoreFormState();
  });
  restoreForm.addEventListener('change', (ev) => {
    if (ev.target?.id === 'restore-token-input') return;
    saveRestoreFormState();
  });

  restoreForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    const archiveId = String(fd.get('archiveId') || '').trim();
    if (!archiveId) {
      alert('Please select a source backup archive (or import a .zip file).');
      return;
    }
    saveRestoreFormState();

    const payload = {
      archiveId,
      targetRepo: String(fd.get('targetRepo') || '').trim(),
      token: String(fd.get('token') || '').trim() || undefined,
      createIfMissing: form.querySelector('[name="createIfMissing"]').checked,
      visibility: String(fd.get('visibility') || 'same'),
      restoreGit: form.querySelector('[name="restoreGit"]').checked,
      forcePush: form.querySelector('[name="forcePush"]').checked,
      restoreRepoSettings: form.querySelector('[name="restoreRepoSettings"]').checked,
      restoreLabels: form.querySelector('[name="restoreLabels"]').checked,
      restoreMilestones: form.querySelector('[name="restoreMilestones"]').checked,
      restoreIssues: form.querySelector('[name="restoreIssues"]').checked,
      restorePullRequests: form.querySelector('[name="restorePullRequests"]').checked,
      restoreClosedPrsAsRealPrs: form.querySelector('[name="restoreClosedPrsAsRealPrs"]').checked,
      restoreReleases: form.querySelector('[name="restoreReleases"]').checked,
      restoreWiki: form.querySelector('[name="restoreWiki"]').checked,
      syncExisting: form.querySelector('[name="syncExisting"]').checked,
      inlineComments: form.querySelector('[name="inlineComments"]').checked,
      preserveNumberOrder: form.querySelector('[name="preserveNumberOrder"]').checked,
      concurrency: Number(fd.get('concurrency') || 4),
      writeDelayMs: Number(fd.get('writeDelayMs') ?? 750),
    };

    try {
      const data = await apiJson('/api/restores', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      subscribeToRestoreJob(data.job.id);
    } catch (err) {
      alert(`Could not start restore: ${err.message}`);
    }
  });

  document.getElementById('cancel-restore-btn').addEventListener('click', async () => {
    if (!state.activeRestoreJobId) return;
    await apiJson(`/api/restores/jobs/${encodeURIComponent(state.activeRestoreJobId)}/cancel`, {
      method: 'POST',
    }).catch(() => undefined);
  });

  const backupTokenInput = document.getElementById('token-input');
  const restoreTokenInput = document.getElementById('restore-token-input');
  const backupTokenStatus = document.getElementById('token-save-status');
  const restoreTokenStatus = document.getElementById('restore-token-save-status');

  function setTokenStatus(text) {
    const label = text ? ` • ${text}` : '';
    if (backupTokenStatus) backupTokenStatus.textContent = label;
    if (restoreTokenStatus) restoreTokenStatus.textContent = label;
  }

  async function refreshRateLimit(live = false) {
    try {
      const data = await apiJson(live ? '/api/rate-limit?live=1' : '/api/rate-limit');
      if (data.rateLimit) {
        updateRateLimitPill(data.rateLimit);
      }
      if (data.secondaryRateLimit) {
        updateSecondaryLimitPill(data.secondaryRateLimit);
      }
    } catch {
      // Ignore rate-limit fetch errors
    }
  }

  let saveTokenTimer = null;
  async function persistTokenNow(value) {
    try {
      const data = await apiJson('/api/token', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: value }),
      });
      setTokenStatus(data.saved ? 'Saved locally.' : 'Cleared.');
      void refreshRateLimit(true);
    } catch {
      setTokenStatus('Could not save token.');
    }
  }

  function syncAndSaveToken(value, sourceId) {
    if (sourceId !== 'token-input' && backupTokenInput.value !== value) {
      backupTokenInput.value = value;
    }
    if (sourceId !== 'restore-token-input' && restoreTokenInput.value !== value) {
      restoreTokenInput.value = value;
    }
    setTokenStatus('Saving...');
    if (saveTokenTimer) clearTimeout(saveTokenTimer);
    saveTokenTimer = setTimeout(() => {
      void persistTokenNow(value);
    }, 400);
  }

  backupTokenInput.addEventListener('input', (e) => syncAndSaveToken(e.target.value, 'token-input'));
  backupTokenInput.addEventListener('change', (e) => syncAndSaveToken(e.target.value, 'token-input'));
  restoreTokenInput.addEventListener('input', (e) => syncAndSaveToken(e.target.value, 'restore-token-input'));
  restoreTokenInput.addEventListener('change', (e) => syncAndSaveToken(e.target.value, 'restore-token-input'));

  async function clearSavedTokenFromUi() {
    if (saveTokenTimer) clearTimeout(saveTokenTimer);
    backupTokenInput.value = '';
    restoreTokenInput.value = '';
    await apiJson('/api/token', { method: 'DELETE' }).catch(() => undefined);
    setTokenStatus('Cleared.');
  }

  document.getElementById('clear-token-btn').addEventListener('click', () => void clearSavedTokenFromUi());
  document.getElementById('clear-restore-token-btn').addEventListener('click', () => void clearSavedTokenFromUi());
  document.getElementById('rate-limit-pill').addEventListener('click', () => void refreshRateLimit(true));

  try {
    const [health, tokenInfo, rateInfo] = await Promise.all([
      apiJson('/api/health'),
      apiJson('/api/token').catch(() => ({ token: '', hasSavedToken: false })),
      apiJson('/api/rate-limit').catch(() => ({ rateLimit: null })),
    ]);
    document.getElementById('output-dir-input').value = health.defaultOutputDir;
    document.getElementById('archives-dir-label').textContent = `Directory: ${health.defaultOutputDir}`;
    if (tokenInfo.token) {
      backupTokenInput.value = tokenInfo.token;
      restoreTokenInput.value = tokenInfo.token;
      setTokenStatus('Loaded saved token.');
    }
    if (rateInfo.rateLimit) {
      updateRateLimitPill(rateInfo.rateLimit);
    }
    if (rateInfo.secondaryRateLimit) {
      updateSecondaryLimitPill(rateInfo.secondaryRateLimit);
    }
    if (health.hasEnvToken) {
      document
        .getElementById('token-hint')
        .append(document.createTextNode(' (Server detected a GITHUB_TOKEN environment variable; leave blank to use it.)'));
      document
        .getElementById('restore-token-hint')
        .append(document.createTextNode(' (Server detected a GITHUB_TOKEN environment variable; leave blank to use it.)'));
    }
  } catch {
    // Ignore health fetch error
  }

  void refreshRateLimit(true);
  setInterval(() => void refreshRateLimit(false), 15000);
  await loadArchives();

  const savedView = readStorageJson(STORAGE_ACTIVE_VIEW_KEY, null);
  if (savedView === 'new-backup' || savedView === 'saved-backups' || savedView === 'restore') {
    switchMainView(savedView);
  }
  applySavedRestoreFormState();

  try {
    const [restoresData, backupsData] = await Promise.all([
      apiJson('/api/restores/jobs').catch(() => ({ jobs: [] })),
      apiJson('/api/backups/jobs').catch(() => ({ jobs: [] })),
    ]);

    const restoreJobs = restoresData.jobs || [];
    const savedJobId = readStorageJson(STORAGE_RESTORE_JOB_KEY, null);
    const restoreJob =
      restoreJobs.find((j) => j.status === 'running' && j.id === savedJobId) ||
      restoreJobs.find((j) => j.status === 'running') ||
      restoreJobs.find((j) => j.id === savedJobId) ||
      restoreJobs[0];

    if (restoreJob) {
      writeStorageJson(STORAGE_RESTORE_JOB_KEY, restoreJob.id);
      if (restoreJob.status === 'running') {
        subscribeToRestoreJob(restoreJob.id);
      } else {
        state.activeRestoreJobId = restoreJob.id;
        const box = document.getElementById('restore-log-box');
        box.textContent = (restoreJob.logs || []).join('\n') || 'Waiting to start...';
        box.scrollTop = box.scrollHeight;
        renderRestoreJobState(restoreJob);
      }
    }

    const runningBackup = (backupsData.jobs || []).find((j) => j.status === 'running');
    if (runningBackup) {
      subscribeToJob(runningBackup.id);
    }
  } catch {
    // Ignore job state recovery error
  }
}

void init();

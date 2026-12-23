(function () {
  'use strict';

  // ---------- 全局状态 ----------
  const state = {
    user: null,
    spaces: [],
    currentSpaceId: null,
    contacts: [],
    tags: [],
    activeNav: 'people',
    previousView: 'people',

    // 单个人物详情状态
    currentPerson: null,
    personTab: 'records', // 'records' | 'photos' | 'diary'
    diary: [],
    personTagFilter: '',
    personPhotos: [],
    selectingPhotos: false,
    selectedPhotoIds: new Set(),

    // 动态流筛选
    feedContactFilter: '',
    feedTagFilter: '',

    // 随手存状态
    composeFiles: [], // [{ file, previewUrl }]
    composeContacts: new Set(),
    composeTags: new Set(),
    composeBubbles: [],
    composeReturnToPersonId: null,

    // 详情页状态
    currentDetail: null, // { import, messages, photos }
    editContacts: new Set(),
    editTags: new Set(),

    // 跨空间复制上下文
    copyContext: null, // { type: 'import', importId } | { type: 'photos', photoIds, contactNames }

    // 专业看图器与聚会传阅锁
    viewerPhotos: [],
    viewerIndex: 0,
    viewerFitWidth: false,
    viewerZoomed: false,
    viewerLocked: false,

    // URL 中的邀请码
    pendingInviteCode: new URLSearchParams(window.location.search).get('invite') || '',
  };

  const DEFAULT_TAG_SUGGESTIONS = ['名场面', '金句', '约饭', '旅行', '黑历史'];

  // ---------- 工具函数 ----------
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function highlightHtml(text, query) {
    const safe = escapeHtml(text || '');
    const q = String(query || '').trim();
    if (!q) return safe;
    const terms = q
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!terms.length) return safe;
    const re = new RegExp(`(${terms.join('|')})`, 'gi');
    return safe.replace(re, '<mark>$1</mark>');
  }

  function fmtDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  let toastTimer = null;
  function showToast(msg, duration = 2400) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, opts);
    let body = null;
    try {
      body = await res.json();
    } catch (e) { /* empty body */ }
    if (!res.ok) {
      if (res.status === 401 && body && body.code === 'AUTH_REQUIRED') {
        showAuthScreen();
      }
      const msg = (body && body.error) || `请求失败 (${res.status})`;
      throw new Error(msg);
    }
    return body;
  }

  function getCurrentSpace() {
    return state.spaces.find((s) => s.id === state.currentSpaceId) || state.spaces[0] || null;
  }

  function saveSelectedSpace(spaceId) {
    state.currentSpaceId = Number(spaceId);
    if (state.user) {
      localStorage.setItem(`fbi_space_${state.user.id}`, String(state.currentSpaceId));
    }
  }

  function isTallPhoto(p) {
    return Boolean(p && p.width && p.height && p.height / p.width > 2.1);
  }

  // ---------- 认证与邀请落地 ----------
  const authScreen = document.getElementById('auth-screen');
  const appShell = document.getElementById('app-shell');
  const formSetup = document.getElementById('form-setup');
  const formLogin = document.getElementById('form-login');
  const formRegister = document.getElementById('form-register');
  const authTabs = document.getElementById('auth-tabs');

  function switchAuthTab(tabName) {
    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.authTab === tabName);
    });
    formLogin.classList.toggle('hidden', tabName !== 'login');
    formRegister.classList.toggle('hidden', tabName !== 'register');
  }

  document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchAuthTab(btn.dataset.authTab));
  });

  async function initApp() {
    try {
      const qs = state.pendingInviteCode
        ? `?invite=${encodeURIComponent(state.pendingInviteCode)}`
        : '';
      const status = await api(`/api/auth/status${qs}`);

      if (!status.initialized) {
        showSetupScreen(status.bootstrapProtected);
        return;
      }

      if (!status.authenticated) {
        showLoginOrInviteScreen(status.inviteInfo);
        return;
      }

      state.user = status.user;
      state.spaces = status.spaces || [];

      // 已登录老用户点开朋友发来的新空间邀请链接 -> 自动加入
      if (state.pendingInviteCode) {
        try {
          const joined = await api('/api/spaces/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: state.pendingInviteCode }),
          });
          state.spaces = joined.spaces;
          saveSelectedSpace(joined.joinedSpaceId);
          showToast('已加入好友共享空间！');
        } catch (e) {
          showToast(e.message);
        }
        clearInviteFromUrl();
      }

      enterAppShell();
    } catch (err) {
      showToast('连接服务器失败：' + err.message);
    }
  }

  function clearInviteFromUrl() {
    state.pendingInviteCode = '';
    const url = new URL(window.location.href);
    if (url.searchParams.has('invite')) {
      url.searchParams.delete('invite');
      window.history.replaceState({}, '', url.pathname + url.search);
    }
  }

  function showAuthScreen() {
    appShell.classList.add('hidden');
    authScreen.classList.remove('hidden');
  }

  function showSetupScreen(bootstrapProtected) {
    showAuthScreen();
    formSetup.classList.remove('hidden');
    authTabs.classList.add('hidden');
    formLogin.classList.add('hidden');
    formRegister.classList.add('hidden');
    document
      .getElementById('setup-bootstrap-row')
      .classList.toggle('hidden', !bootstrapProtected);
  }

  function showLoginOrInviteScreen(inviteInfo) {
    showAuthScreen();
    formSetup.classList.add('hidden');
    authTabs.classList.remove('hidden');

    const banner = document.getElementById('auth-invite-banner');
    const loginHint = document.getElementById('login-invite-hint');

    if (inviteInfo && inviteInfo.valid) {
      banner.innerHTML = `<strong>🎉 ${escapeHtml(inviteInfo.inviter_name)}</strong> 邀请你加入共享空间「<strong>${escapeHtml(inviteInfo.space_name)}</strong>」`;
      banner.classList.remove('hidden');
      document.getElementById('reg-invite').value = inviteInfo.code;
      loginHint.classList.remove('hidden');
      switchAuthTab('register');
    } else {
      if (inviteInfo && !inviteInfo.valid) {
        banner.textContent = inviteInfo.error || '邀请链接已失效';
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
      }
      loginHint.classList.add('hidden');
      switchAuthTab('login');
    }
  }

  formSetup.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('setup-error');
    errEl.classList.add('hidden');
    try {
      const data = await api('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bootstrap_code: document.getElementById('setup-bootstrap').value,
          username: document.getElementById('setup-username').value,
          display_name: document.getElementById('setup-display').value,
          password: document.getElementById('setup-password').value,
        }),
      });
      state.user = data.user;
      state.spaces = data.spaces;
      saveSelectedSpace(data.defaultSpaceId);
      enterAppShell();
      showToast('欢迎！');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  formLogin.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    errEl.classList.add('hidden');
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('login-username').value,
          password: document.getElementById('login-password').value,
          invite_code: state.pendingInviteCode || undefined,
        }),
      });
      state.user = data.user;
      state.spaces = data.spaces;
      if (data.joinedSpaceId) {
        saveSelectedSpace(data.joinedSpaceId);
        clearInviteFromUrl();
      }
      enterAppShell();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  formRegister.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('reg-error');
    errEl.classList.add('hidden');
    try {
      const data = await api('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          invite_code: document.getElementById('reg-invite').value,
          username: document.getElementById('reg-username').value,
          display_name: document.getElementById('reg-display').value,
          password: document.getElementById('reg-password').value,
        }),
      });
      state.user = data.user;
      state.spaces = data.spaces;
      if (data.joinedSpaceId) saveSelectedSpace(data.joinedSpaceId);
      clearInviteFromUrl();
      enterAppShell();
      showToast('注册成功');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  function enterAppShell() {
    authScreen.classList.add('hidden');
    appShell.classList.remove('hidden');

    const savedId = Number(localStorage.getItem(`fbi_space_${state.user.id}`));
    if (savedId && state.spaces.some((s) => s.id === savedId)) {
      state.currentSpaceId = savedId;
    } else {
      // 优先进第一个共享空间或个人私密库
      const shared = state.spaces.find((s) => !s.is_personal);
      state.currentSpaceId = (shared || state.spaces[0]).id;
    }

    renderTopbar();
    navigateTo('people');
    // 接着在本机识别自己之前上传、还没识别完的截图
    FBIMedia.resumeOcr(state.spaces.map((s) => s.id));
  }

  // ---------- 顶栏与空间切换 ----------
  function renderTopbar() {
    const sp = getCurrentSpace();
    if (!sp) return;
    document.getElementById('current-space-icon').textContent = sp.is_personal ? '🔒' : '👥';
    document.getElementById('current-space-name').textContent = sp.name;
    document.getElementById('current-space-members-count').textContent = sp.is_personal
      ? ''
      : `${(sp.members || []).length}人`;

    document.getElementById('btn-top-invite').classList.toggle('hidden', sp.is_personal);

    const badge = document.getElementById('top-user-badge');
    badge.textContent = (state.user.display_name || state.user.username).charAt(0).toUpperCase();
    badge.style.background = state.user.avatar_color || '#92400e';
    badge.title = `${state.user.display_name} (@${state.user.username})`;
  }

  async function refreshSpaces() {
    state.spaces = await api('/api/spaces');
    if (!state.spaces.some((s) => s.id === state.currentSpaceId) && state.spaces[0]) {
      saveSelectedSpace(state.spaces[0].id);
    }
    renderTopbar();
  }

  async function refreshSpaceMeta() {
    const sid = state.currentSpaceId;
    if (!sid) return;
    const [contacts, tags] = await Promise.all([
      api(`/api/contacts?spaceId=${sid}`),
      api(`/api/tags?spaceId=${sid}`),
    ]);
    state.contacts = contacts;
    state.tags = tags;
  }

  // 弹窗通用关闭
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeModal).classList.add('hidden');
    });
  });
  document.querySelectorAll('.modal-backdrop').forEach((bd) => {
    bd.addEventListener('click', (e) => {
      if (e.target === bd) bd.classList.add('hidden');
    });
  });

  document.getElementById('btn-space-switcher').addEventListener('click', async () => {
    await refreshSpaces();
    renderSpacesModal();
    document.getElementById('modal-spaces').classList.remove('hidden');
  });

  function renderSpacesModal() {
    const listEl = document.getElementById('spaces-list');
    listEl.innerHTML = state.spaces
      .map((sp) => {
        const isCur = sp.id === state.currentSpaceId;
        const memberNames = (sp.members || []).map((m) => m.display_name).join('、');
        return `
        <div class="space-row-item ${isCur ? 'is-current' : ''}" data-switch-space="${sp.id}">
          <div>
            <div><strong>${sp.is_personal ? '🔒 ' : '👥 '}${escapeHtml(sp.name)}</strong></div>
            <div class="muted small-text">
              ${sp.is_personal ? '仅自己可见' : `成员 (${sp.members.length})：${escapeHtml(memberNames)}`}
              · ${sp.contact_count || 0} 人物 · ${sp.photo_count || 0} 图
            </div>
          </div>
          <span>${isCur ? '✓ 当前' : '切换 ›'}</span>
        </div>
      `;
      })
      .join('');

    listEl.querySelectorAll('[data-switch-space]').forEach((el) => {
      el.addEventListener('click', () => {
        const sid = Number(el.dataset.switchSpace);
        saveSelectedSpace(sid);
        document.getElementById('modal-spaces').classList.add('hidden');
        renderTopbar();
        navigateTo('people');
        const sp = getCurrentSpace();
        if (sp) showToast(`已切换到「${sp.name}」`);
      });
    });
  }

  document.getElementById('form-create-space').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('new-space-name');
    const name = input.value.trim();
    if (!name) return;
    try {
      const res = await api('/api/spaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      input.value = '';
      state.spaces = res.spaces;
      saveSelectedSpace(res.spaceId);
      document.getElementById('modal-spaces').classList.add('hidden');
      renderTopbar();
      navigateTo('people');
      showToast(`已创建「${name}」`);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('form-join-space').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('join-space-code');
    const code = input.value.trim();
    if (!code) return;
    try {
      const res = await api('/api/spaces/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      input.value = '';
      state.spaces = res.spaces;
      saveSelectedSpace(res.joinedSpaceId);
      document.getElementById('modal-spaces').classList.add('hidden');
      renderTopbar();
      navigateTo('people');
      showToast('成功加入好友空间！');
    } catch (err) {
      showToast(err.message);
    }
  });

  // 邀请好友弹窗
  async function openInviteModal() {
    const sp = getCurrentSpace();
    if (!sp || sp.is_personal) {
      showToast('个人私密库不能邀请，请先切到共享空间');
      return;
    }
    document.getElementById('invite-modal-title').textContent = `邀请好友加入「${sp.name}」`;
    document.getElementById('invite-result-box').classList.add('hidden');
    document.getElementById('modal-invite').classList.remove('hidden');
    await loadActiveInvites();
  }

  document.getElementById('btn-top-invite').addEventListener('click', openInviteModal);

  async function loadActiveInvites() {
    const sp = getCurrentSpace();
    if (!sp || sp.is_personal) return;
    const list = await api(`/api/spaces/${sp.id}/invites`);
    const container = document.getElementById('active-invites-list');
    if (!list.length) {
      container.innerHTML = '<p class="muted small-text" style="margin-top:10px;">暂无有效邀请码，点击上方按钮即可生成。</p>';
      return;
    }
    // 默认把最新一个有效邀请码直接展示出来方便复制
    showInviteCodeBox(list[0].code);
    container.innerHTML =
      '<div class="muted small-text" style="margin:10px 0 4px;">当前有效邀请码：</div>' +
      list
        .map(
          (inv) => `
        <div class="trash-item">
          <span><strong>${escapeHtml(inv.code)}</strong> · 已用 ${inv.used_count} 次</span>
          <button type="button" class="btn btn-xs btn-danger" data-revoke-code="${escapeHtml(inv.code)}">作废</button>
        </div>
      `
        )
        .join('');

    container.querySelectorAll('[data-revoke-code]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/spaces/${sp.id}/invites/${encodeURIComponent(btn.dataset.revokeCode)}`, {
          method: 'DELETE',
        });
        document.getElementById('invite-result-box').classList.add('hidden');
        loadActiveInvites();
        showToast('邀请码已作废');
      });
    });
  }

  function showInviteCodeBox(code) {
    const link = `${window.location.origin}/?invite=${encodeURIComponent(code)}`;
    document.getElementById('invite-code-display').textContent = code;
    document.getElementById('invite-link-input').value = link;
    document.getElementById('invite-result-box').classList.remove('hidden');
  }

  document.getElementById('btn-generate-invite').addEventListener('click', async () => {
    const sp = getCurrentSpace();
    if (!sp) return;
    try {
      const inv = await api(`/api/spaces/${sp.id}/invites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expires_days: 7 }),
      });
      showInviteCodeBox(inv.code);
      await loadActiveInvites();
      showToast('已生成新的 7 天邀请码');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btn-copy-invite').addEventListener('click', async () => {
    const sp = getCurrentSpace();
    const link = document.getElementById('invite-link-input').value;
    const code = document.getElementById('invite-code-display').textContent;
    const shareText = `快来加入我们的 FBI 共享空间「${sp ? sp.name : ''}」！点链接直接进入：${link} （邀请码：${code}）`;
    try {
      await navigator.clipboard.writeText(shareText);
      showToast('已复制邀请链接');
    } catch (e) {
      document.getElementById('invite-link-input').select();
      document.execCommand('copy');
      showToast('已复制链接');
    }
  });

  // ---------- 视图路由 ----------
  const viewIds = {
    people: 'view-people',
    'person-detail': 'view-person-detail',
    feed: 'view-feed',
    compose: 'view-compose',
    search: 'view-search',
    detail: 'view-detail',
    manage: 'view-manage',
  };

  function showOnlyView(viewName) {
    Object.entries(viewIds).forEach(([k, id]) => {
      document.getElementById(id).classList.toggle('hidden', k !== viewName);
    });
    const navKey = viewName === 'person-detail' ? 'people' : viewName;
    document.querySelectorAll('[data-nav]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.nav === navKey);
    });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  async function navigateTo(viewName, opts = {}) {
    if (viewName !== 'detail' && viewName !== 'compose') {
      state.previousView = viewName;
    }
    state.activeNav = viewName;
    showOnlyView(viewName);

    if (viewName === 'people') await loadPeopleView();
    if (viewName === 'feed') await loadFeedView(opts);
    if (viewName === 'compose') await prepareComposeView(opts);
    if (viewName === 'search') await prepareSearchView();
    if (viewName === 'manage') await loadManageView();
  }

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.nav));
  });

  // ---------- 视图 1：人物档案墙 ----------
  async function loadPeopleView() {
    const sp = getCurrentSpace();
    if (!sp) return;
    document.getElementById('people-space-title').textContent = sp.is_personal
      ? '我的人物档案墙'
      : `${sp.name} · 人物档案墙`;
    document.getElementById('people-space-desc').textContent = sp.is_personal
      ? '仅自己可见'
      : `${(sp.members || []).length} 人共享`;

    const grid = document.getElementById('people-grid');
    grid.innerHTML = '<p class="muted">加载中…</p>';

    try {
      await refreshSpaceMeta();
      const unassigned = await api(`/api/imports?spaceId=${sp.id}&contactId=none`);
      const banner = document.getElementById('unassigned-banner');
      if (unassigned.length > 0) {
        document.getElementById('unassigned-count').textContent = unassigned.length;
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
      }

      let html = state.contacts
        .map((c) => {
          const initial = (c.name || '?').trim().charAt(0);
          const coverHtml = c.cover_photo
            ? `<img src="/api/photos/thumb/${encodeURIComponent(c.cover_photo.stored_name)}" alt="${escapeHtml(c.name)}" loading="lazy" />`
            : `<div class="person-initial-badge" style="background:${escapeHtml(c.avatar_color || '#92400e')}">${escapeHtml(initial)}</div>`;
          return `
            <div class="person-card" data-person-id="${c.id}">
              <div class="person-card-cover">${coverHtml}</div>
              <div class="person-card-body">
                <div class="person-card-name">${escapeHtml(c.name)}</div>
                <div class="person-card-meta">${c.photo_count || 0} 张图 · ${c.import_count || 0} 条记录</div>
              </div>
            </div>
          `;
        })
        .join('');

      html += `
        <div class="person-card person-card-add" id="card-add-person">
          <span style="font-size:28px;line-height:1;">+</span>
          <span>新建人物档案</span>
        </div>
      `;

      grid.innerHTML = html;

      grid.querySelectorAll('[data-person-id]').forEach((card) => {
        card.addEventListener('click', () => {
          const cid = Number(card.dataset.personId);
          const person = state.contacts.find((c) => c.id === cid);
          if (person) openPersonDetail(person);
        });
      });

      document.getElementById('card-add-person').addEventListener('click', promptCreatePerson);
    } catch (err) {
      grid.innerHTML = `<div class="error">${escapeHtml(err.message)}</div>`;
    }
  }

  async function promptCreatePerson() {
    const name = prompt('输入新人物的名字（例如：小丽 / 阿华）：');
    if (!name || !name.trim()) return;
    try {
      const contact = await api('/api/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ space_id: state.currentSpaceId, name: name.trim() }),
      });
      await refreshSpaceMeta();
      openPersonDetail(contact);
      showToast(`已创建「${contact.name}」`);
    } catch (err) {
      showToast(err.message);
    }
  }

  document.getElementById('unassigned-banner').addEventListener('click', () => {
    state.feedContactFilter = 'none';
    navigateTo('feed', { preserveFilter: true });
  });

  // ---------- 视图 1B：单个人物专属主页 ----------
  async function openPersonDetail(person) {
    await refreshSpaceMeta();
    const latest = state.contacts.find((c) => c.id === person.id) || person;
    state.currentPerson = latest;
    state.previousView = 'person-detail';
    state.selectingPhotos = false;
    state.selectedPhotoIds.clear();
    state.personTagFilter = '';

    showOnlyView('person-detail');

    const av = document.getElementById('person-detail-avatar');
    av.textContent = (latest.name || '?').charAt(0);
    av.style.background = latest.avatar_color || '#92400e';
    document.getElementById('person-detail-name').textContent = latest.name;
    document.getElementById('person-detail-alias').textContent = latest.alias
      ? `别名：${latest.alias}`
      : '';
    document.getElementById('btn-add-for-person').textContent = `+ 添加关于「${latest.name}」的截图 / 聊天记录`;

    setDiaryDate(todayLocal(), []);
    document.getElementById('diary-list').innerHTML = '';
    await Promise.all([loadPersonContent(), loadDiary(true)]);
  }

  document.getElementById('btn-back-people').addEventListener('click', () => navigateTo('people'));

  document.getElementById('btn-add-for-person').addEventListener('click', () => {
    if (!state.currentPerson) return;
    navigateTo('compose', {
      preselectContact: state.currentPerson.name,
      returnToPersonId: state.currentPerson.id,
    });
  });

  document.getElementById('btn-edit-person').addEventListener('click', async () => {
    const p = state.currentPerson;
    if (!p) return;
    const newName = prompt('修改人物名字：', p.name);
    if (newName === null || !newName.trim()) return;
    const newAlias = prompt('设置人物别名/昵称（多个用逗号隔开，方便搜索匹配）：', p.alias || '');
    if (newAlias === null) return;
    try {
      const updated = await api(`/api/contacts/${p.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName.trim(), alias: newAlias.trim() }),
      });
      openPersonDetail(updated);
      showToast('人物信息已更新');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btn-delete-person').addEventListener('click', async () => {
    const p = state.currentPerson;
    if (!p || !confirm(`删除「${p.name}」？可在回收站恢复。`)) return;
    try {
      await api(`/api/contacts/${p.id}`, { method: 'DELETE' });
      navigateTo('people');
      showToast('已删除');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.querySelectorAll('[data-person-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.personTab = btn.dataset.personTab;
      state.selectingPhotos = false;
      state.selectedPhotoIds.clear();
      syncPersonTabUI();
    });
  });

  function syncPersonTabUI() {
    document.querySelectorAll('[data-person-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.personTab === state.personTab);
    });
    const isPhotos = state.personTab === 'photos';
    const isDiary = state.personTab === 'diary';
    document.getElementById('person-records-list').classList.toggle('hidden', isPhotos || isDiary);
    document.getElementById('person-tag-chips').classList.toggle('hidden', isDiary);
    document.getElementById('person-diary').classList.toggle('hidden', !isDiary);
    document.getElementById('person-photos-grid').classList.toggle('hidden', !isPhotos);
    document
      .getElementById('btn-toggle-select-photos')
      .classList.toggle('hidden', !isPhotos || state.personPhotos.length === 0);
    document
      .getElementById('photo-select-bar')
      .classList.toggle('hidden', !state.selectingPhotos);
    renderPersonPhotoWall();
  }

  async function loadPersonContent() {
    const p = state.currentPerson;
    if (!p) return;
    const sid = state.currentSpaceId;
    const tagParam = state.personTagFilter ? `&tagId=${encodeURIComponent(state.personTagFilter)}` : '';

    const [records, photos] = await Promise.all([
      api(`/api/imports?spaceId=${sid}&contactId=${p.id}${tagParam}`),
      api(`/api/photos?spaceId=${sid}&contactId=${p.id}${tagParam}`),
    ]);

    state.personPhotos = photos;
    document.getElementById('person-detail-stats').textContent = `共 ${photos.length} 张截图/照片 · ${records.length} 条记录`;

    // 标签筛选胶囊
    const tagChipsEl = document.getElementById('person-tag-chips');
    if (state.tags.length > 0) {
      tagChipsEl.innerHTML =
        `<button type="button" class="filter-chip ${!state.personTagFilter ? 'is-active' : ''}" data-ptag="">全部</button>` +
        state.tags
          .map(
            (t) =>
              `<button type="button" class="filter-chip ${String(state.personTagFilter) === String(t.id) ? 'is-active' : ''}" data-ptag="${t.id}">#${escapeHtml(t.name)}</button>`
          )
          .join('');
      tagChipsEl.querySelectorAll('[data-ptag]').forEach((chip) => {
        chip.addEventListener('click', () => {
          state.personTagFilter = chip.dataset.ptag;
          loadPersonContent();
        });
      });
    } else {
      tagChipsEl.innerHTML = '';
    }

    renderRecordCards(document.getElementById('person-records-list'), records, {
      emptyText: `还没有关于「${p.name}」的记录，点上方按钮添加第一张截图或聊天记录吧！`,
    });
    syncPersonTabUI();
  }

  function renderPersonPhotoWall() {
    const grid = document.getElementById('person-photos-grid');
    if (!state.personPhotos.length) {
      grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">还没有上传过照片或截图。</div>';
      return;
    }
    grid.innerHTML = state.personPhotos
      .map((ph, idx) => {
        const selected = state.selectedPhotoIds.has(ph.id);
        return `
        <div class="album-cell ${selected ? 'is-selected' : ''}" data-pwall-idx="${idx}" data-photo-id="${ph.id}">
          <img src="/api/photos/thumb/${encodeURIComponent(ph.stored_name)}" alt="${escapeHtml(ph.filename)}" loading="lazy" />
          ${ph.uploader_name ? `<span class="uploader-tag">${escapeHtml(ph.uploader_name)}</span>` : ''}
          ${isTallPhoto(ph) ? '<span class="tall-tag">长图</span>' : ''}
          ${state.selectingPhotos ? `<span class="album-check">${selected ? '✓' : ''}</span>` : ''}
        </div>
      `;
      })
      .join('');

    grid.querySelectorAll('.album-cell').forEach((cell) => {
      cell.addEventListener('click', () => {
        const pid = Number(cell.dataset.photoId);
        const idx = Number(cell.dataset.pwallIdx);
        if (state.selectingPhotos) {
          if (state.selectedPhotoIds.has(pid)) state.selectedPhotoIds.delete(pid);
          else state.selectedPhotoIds.add(pid);
          document.getElementById('photo-select-count').textContent = `已选 ${state.selectedPhotoIds.size} 张`;
          renderPersonPhotoWall();
        } else {
          openViewer(state.personPhotos, idx, false);
        }
      });
    });
  }

  document.getElementById('btn-toggle-select-photos').addEventListener('click', () => {
    state.selectingPhotos = !state.selectingPhotos;
    state.selectedPhotoIds.clear();
    document.getElementById('photo-select-count').textContent = '已选 0 张';
    syncPersonTabUI();
  });

  document.getElementById('btn-cancel-select-photos').addEventListener('click', () => {
    state.selectingPhotos = false;
    state.selectedPhotoIds.clear();
    syncPersonTabUI();
  });

  document.getElementById('btn-showcase-selected').addEventListener('click', () => {
    const chosen = state.personPhotos.filter((p) => state.selectedPhotoIds.has(p.id));
    if (!chosen.length) {
      showToast('请先点选要给朋友传阅的图片');
      return;
    }
    openViewer(chosen, 0, true);
  });

  document.getElementById('btn-copy-selected-photos').addEventListener('click', () => {
    const ids = [...state.selectedPhotoIds];
    if (!ids.length) {
      showToast('请先点选要复制的图片');
      return;
    }
    openCopyToSpaceModal({
      type: 'photos',
      photoIds: ids,
      contactNames: state.currentPerson ? [state.currentPerson.name] : [],
      title: state.currentPerson ? `关于 ${state.currentPerson.name} 的精选截图` : '',
    });
  });

  // ---------- 人物日记 ----------
  const diaryDateEl = document.getElementById('diary-date');
  const diaryContentEl = document.getElementById('diary-content');
  let diaryDate = '';
  let diarySaved = ''; // 当前日期已保存的内容，用来判断有没有未保存的修改

  function todayLocal() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function setDiaryDate(date, entries = state.diary) {
    const mine = entries.find((d) => d.user_id === state.user.id && d.entry_date === date);
    state.diary = entries;
    diaryDate = date;
    diarySaved = mine ? mine.content : '';
    diaryDateEl.value = date;
    diaryContentEl.value = diarySaved;
  }

  function switchDiaryDate(date) {
    if (diaryContentEl.value.trim() !== diarySaved && !confirm('放弃未保存的内容？')) {
      diaryDateEl.value = diaryDate;
      return false;
    }
    setDiaryDate(date);
    return true;
  }

  async function loadDiary(keepDraft = false) {
    const p = state.currentPerson;
    try {
      const entries = await api(`/api/contacts/${p.id}/diary`);
      if (state.currentPerson !== p) return;
      // 载入期间已经开始写了就别覆盖
      if (keepDraft && diaryContentEl.value) state.diary = entries;
      else setDiaryDate(diaryDate, entries);
      renderDiary();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderDiary() {
    const listEl = document.getElementById('diary-list');
    if (!state.diary.length) {
      listEl.innerHTML = '<div class="empty-state">还没有日记</div>';
      return;
    }
    listEl.innerHTML = state.diary
      .map(
        (d) => `
        <article class="record-card diary-card">
          <div class="record-card-top">
            <div class="record-card-title">${escapeHtml(d.entry_date)}</div>
            <span class="record-author-pill">${escapeHtml(d.author_name)}</span>
          </div>
          <div class="diary-text">${escapeHtml(d.content)}</div>
          ${
            d.user_id === state.user.id
              ? `<div class="diary-actions">
                  <button type="button" class="btn btn-ghost btn-xs" data-edit-diary="${escapeHtml(d.entry_date)}">编辑</button>
                  <button type="button" class="btn btn-ghost btn-xs" data-del-diary="${escapeHtml(d.entry_date)}">删除</button>
                </div>`
              : ''
          }
        </article>`
      )
      .join('');
    listEl.querySelectorAll('[data-edit-diary]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (switchDiaryDate(btn.dataset.editDiary)) diaryContentEl.focus();
      });
    });
    listEl.querySelectorAll('[data-del-diary]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const date = btn.dataset.delDiary;
        if (!confirm(`删除 ${date} 的日记？不能恢复。`)) return;
        try {
          await api(`/api/contacts/${state.currentPerson.id}/diary/${date}`, { method: 'DELETE' });
          await loadDiary(date !== diaryDate);
          showToast('已删除');
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  diaryDateEl.addEventListener('change', () => {
    if (diaryDateEl.value) switchDiaryDate(diaryDateEl.value);
    else diaryDateEl.value = diaryDate;
  });

  document.getElementById('form-diary').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api(`/api/contacts/${state.currentPerson.id}/diary/${diaryDate}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: diaryContentEl.value }),
      });
      await loadDiary();
      showToast('已保存');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- 通用记录卡片渲染 ----------
  function renderRecordCards(container, records, { emptyText = '暂无记录' } = {}) {
    if (!records.length) {
      container.innerHTML = `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
      return;
    }
    container.innerHTML = records
      .map((rec) => {
        const thumbs = (rec.preview_photos || [])
          .map(
            (p, idx) => `
          <div class="record-thumb-box" data-preview-import="${rec.id}" data-preview-idx="${idx}">
            <img src="/api/photos/thumb/${encodeURIComponent(p.stored_name)}" alt="" loading="lazy" />
            ${p.uploader_name ? `<span class="uploader-tag">${escapeHtml(p.uploader_name)}</span>` : ''}
            ${isTallPhoto(p) ? '<span class="tall-tag">长图</span>' : ''}
          </div>
        `
          )
          .join('');

        const peopleHtml = (rec.contacts || [])
          .map((c) => `<span class="mini-chip">@${escapeHtml(c.name)}</span>`)
          .join('');
        const tagsHtml = (rec.tags || [])
          .map((t) => `<span class="mini-chip mini-chip-tag">#${escapeHtml(t.name)}</span>`)
          .join('');

        const counts = [];
        if (rec.photo_count > 0) counts.push(`${rec.photo_count} 张图`);
        if (rec.message_count > 0) counts.push(`${rec.message_count} 条对话`);

        return `
        <div class="record-card" data-record-id="${rec.id}">
          <div class="record-card-top">
            <div class="record-card-title">${rec.pinned ? '📌 ' : ''}${escapeHtml(rec.title)}</div>
            <span class="record-author-pill">${escapeHtml(rec.creator_name || '成员')} · ${fmtDate(rec.created_at)}</span>
          </div>
          ${rec.note && rec.note.trim() !== rec.title ? `<div class="record-card-note">${escapeHtml(rec.note)}</div>` : ''}
          ${thumbs ? `<div class="record-thumbs">${thumbs}</div>` : ''}
          <div class="record-card-footer">
            <div class="mini-chips">${peopleHtml}${tagsHtml}</div>
            <span class="muted small-text">${counts.join(' · ')}</span>
          </div>
        </div>
      `;
      })
      .join('');

    container.querySelectorAll('.record-card').forEach((card) => {
      card.addEventListener('click', () => {
        openDetail(Number(card.dataset.recordId));
      });
    });
  }

  // ---------- 视图 2：最新动态流 ----------
  async function loadFeedView(opts = {}) {
    if (!opts.preserveFilter) {
      state.feedContactFilter = state.feedContactFilter || '';
    }
    await refreshSpaceMeta();
    renderFeedFilters();
    const listEl = document.getElementById('feed-list');
    listEl.innerHTML = '<p class="muted">加载中…</p>';

    const params = new URLSearchParams({ spaceId: String(state.currentSpaceId) });
    if (state.feedContactFilter) params.set('contactId', state.feedContactFilter);
    if (state.feedTagFilter) params.set('tagId', state.feedTagFilter);

    try {
      const records = await api(`/api/imports?${params.toString()}`);
      renderRecordCards(listEl, records, {
        emptyText: '这个空间还没有任何动态，点下方「+ 随手存」上传第一张聊天截图吧！',
      });
    } catch (err) {
      listEl.innerHTML = `<div class="error">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderFeedFilters() {
    const pStrip = document.getElementById('feed-people-strip');
    pStrip.innerHTML =
      `<button type="button" class="filter-chip ${!state.feedContactFilter ? 'is-active' : ''}" data-fcontact="">全部人物</button>` +
      state.contacts
        .map(
          (c) =>
            `<button type="button" class="filter-chip ${String(state.feedContactFilter) === String(c.id) ? 'is-active' : ''}" data-fcontact="${c.id}">${escapeHtml(c.name)}</button>`
        )
        .join('') +
      `<button type="button" class="filter-chip ${state.feedContactFilter === 'none' ? 'is-active' : ''}" data-fcontact="none">未归类</button>`;

    pStrip.querySelectorAll('[data-fcontact]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.feedContactFilter = btn.dataset.fcontact;
        loadFeedView({ preserveFilter: true });
      });
    });

    const tStrip = document.getElementById('feed-tag-strip');
    if (!state.tags.length) {
      tStrip.innerHTML = '';
      return;
    }
    tStrip.innerHTML =
      `<button type="button" class="filter-chip ${!state.feedTagFilter ? 'is-active' : ''}" data-ftag="">全部话题</button>` +
      state.tags
        .map(
          (t) =>
            `<button type="button" class="filter-chip ${String(state.feedTagFilter) === String(t.id) ? 'is-active' : ''}" data-ftag="${t.id}">#${escapeHtml(t.name)}</button>`
        )
        .join('');

    tStrip.querySelectorAll('[data-ftag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.feedTagFilter = btn.dataset.ftag;
        loadFeedView({ preserveFilter: true });
      });
    });
  }

  // ---------- 视图 3：+ 随手存一屏工作台 ----------
  async function prepareComposeView(opts = {}) {
    await refreshSpaceMeta();
    clearComposeFiles();
    state.composeContacts.clear();
    state.composeTags.clear();
    state.composeBubbles = [];
    state.composeReturnToPersonId = opts.returnToPersonId || null;

    if (opts.preselectContact) {
      state.composeContacts.add(opts.preselectContact);
      document.getElementById('compose-heading').textContent = `往「${opts.preselectContact}」档案里添加`;
    } else {
      document.getElementById('compose-heading').textContent = '随手存一条';
    }

    document.getElementById('compose-note').value = '';
    document.getElementById('compose-title').value = '';
    document.getElementById('compose-source').value = '';
    document.getElementById('compose-chat-file').value = '';
    document.getElementById('compose-error').classList.add('hidden');
    document.getElementById('compose-bubble-warnings').classList.add('hidden');
    document.getElementById('compose-bubble-tools').classList.add('hidden');
    document.getElementById('compose-bubble-list').classList.add('hidden');
    document.getElementById('btn-clear-bubbles').classList.add('hidden');

    // 空间下拉
    const spSelect = document.getElementById('compose-space-select');
    spSelect.innerHTML = state.spaces
      .map(
        (sp) =>
          `<option value="${sp.id}" ${sp.id === state.currentSpaceId ? 'selected' : ''}>${sp.is_personal ? '🔒 ' : '👥 '}${escapeHtml(sp.name)}</option>`
      )
      .join('');

    renderComposeContactChips();
    renderComposeTagChips();
  }

  document.getElementById('compose-space-select').addEventListener('change', async (e) => {
    saveSelectedSpace(Number(e.target.value));
    renderTopbar();
    await refreshSpaceMeta();
    renderComposeContactChips();
    renderComposeTagChips();
  });

  function clearComposeFiles() {
    state.composeFiles.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    state.composeFiles = [];
    renderComposePreviews();
  }

  function addFilesToCompose(fileList) {
    const incoming = Array.from(fileList || []).filter(
      (f) => f && (f.type.startsWith('image/') || /\.(heic|heif|jpg|jpeg|png|webp|gif)$/i.test(f.name || ''))
    );
    if (!incoming.length) return;
    incoming.forEach((file) => {
      state.composeFiles.push({
        file,
        previewUrl: URL.createObjectURL(file),
      });
    });
    renderComposePreviews();
  }

  function renderComposePreviews() {
    const grid = document.getElementById('compose-photo-previews');
    if (!state.composeFiles.length) {
      grid.classList.add('hidden');
      grid.innerHTML = '';
      return;
    }
    grid.classList.remove('hidden');
    grid.innerHTML = state.composeFiles
      .map(
        (item, idx) => `
      <div class="compose-thumb-item">
        <img src="${item.previewUrl}" alt="" />
        <button type="button" class="thumb-remove-btn" data-rm-idx="${idx}" aria-label="移除">×</button>
        ${
          state.composeFiles.length > 1
            ? `<div class="thumb-order-bar">
                <button type="button" class="thumb-move-btn" data-mv-idx="${idx}" data-mv-dir="-1">◀</button>
                <button type="button" class="thumb-move-btn" data-mv-idx="${idx}" data-mv-dir="1">▶</button>
              </div>`
            : ''
        }
      </div>
    `
      )
      .join('');

    grid.querySelectorAll('[data-rm-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.rmIdx);
        URL.revokeObjectURL(state.composeFiles[idx].previewUrl);
        state.composeFiles.splice(idx, 1);
        renderComposePreviews();
      });
    });

    grid.querySelectorAll('[data-mv-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.mvIdx);
        const dir = Number(btn.dataset.mvDir);
        const target = idx + dir;
        if (target < 0 || target >= state.composeFiles.length) return;
        const tmp = state.composeFiles[idx];
        state.composeFiles[idx] = state.composeFiles[target];
        state.composeFiles[target] = tmp;
        renderComposePreviews();
      });
    });
  }

  const dropzone = document.getElementById('compose-dropzone');
  const photoInput = document.getElementById('compose-photo-input');
  dropzone.addEventListener('click', () => photoInput.click());
  photoInput.addEventListener('change', () => {
    addFilesToCompose(photoInput.files);
    photoInput.value = '';
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (e.dataTransfer && e.dataTransfer.files) addFilesToCompose(e.dataTransfer.files);
  });

  // 电脑端全局 Ctrl+V 粘贴剪贴板截图到随手存
  document.addEventListener('paste', (e) => {
    if (state.activeNav !== 'compose') return;
    const items = (e.clipboardData && e.clipboardData.items) || [];
    const pastedFiles = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.startsWith('image/')) {
        const f = items[i].getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length) {
      addFilesToCompose(pastedFiles);
      showToast(`已从剪贴板粘贴 ${pastedFiles.length} 张截图`);
    }
  });

  function renderSelectableChips(container, allNames, selectedSet) {
    const merged = [...new Set([...allNames, ...selectedSet])];
    if (!merged.length) {
      container.innerHTML = '<span class="muted small-text">暂无，可在下方输入直接新建</span>';
      return;
    }
    container.innerHTML = merged
      .map(
        (name) =>
          `<button type="button" class="sel-chip ${selectedSet.has(name) ? 'is-selected' : ''}" data-chip-val="${escapeHtml(name)}">${escapeHtml(name)}</button>`
      )
      .join('');
    container.querySelectorAll('[data-chip-val]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.chipVal;
        if (selectedSet.has(val)) selectedSet.delete(val);
        else selectedSet.add(val);
        renderSelectableChips(container, allNames, selectedSet);
      });
    });
  }

  function renderComposeContactChips() {
    renderSelectableChips(
      document.getElementById('compose-contact-chips'),
      state.contacts.map((c) => c.name),
      state.composeContacts
    );
  }

  function renderComposeTagChips() {
    const existingTagNames = state.tags.map((t) => t.name);
    const pool = existingTagNames.length ? existingTagNames : DEFAULT_TAG_SUGGESTIONS;
    renderSelectableChips(
      document.getElementById('compose-tag-chips'),
      pool,
      state.composeTags
    );
  }

  function bindQuickAddChip(inputId, btnId, targetSet, renderFn) {
    const input = document.getElementById(inputId);
    const addNow = () => {
      const val = input.value.replace(/^#+/, '').trim();
      if (!val) return;
      targetSet.add(val);
      input.value = '';
      renderFn();
    };
    document.getElementById(btnId).addEventListener('click', addNow);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addNow();
      }
    });
  }

  bindQuickAddChip('compose-new-contact', 'btn-compose-add-contact', state.composeContacts, renderComposeContactChips);
  bindQuickAddChip('compose-new-tag', 'btn-compose-add-tag', state.composeTags, renderComposeTagChips);

  // 可选：解析聊天气泡预览
  document.getElementById('btn-parse-bubbles').addEventListener('click', async () => {
    const fileInput = document.getElementById('compose-chat-file');
    const file = fileInput.files && fileInput.files[0];
    const noteText = document.getElementById('compose-note').value;
    if (!file && !noteText.trim()) {
      showToast('请先粘贴对话或选择文件');
      return;
    }
    const fd = new FormData();
    if (file) fd.append('file', file);
    else fd.append('text', noteText);

    try {
      const res = await api('/api/imports/preview', { method: 'POST', body: fd });
      state.composeBubbles = res.messages || [];
      if (!file && state.composeBubbles.length > 0) {
        // 已转为结构化气泡，清空上方纯备注避免重复显示两遍
        document.getElementById('compose-note').value = '';
      }
      renderComposeBubbles(res.warnings || []);
      showToast(`已识别为 ${state.composeBubbles.length} 条对话气泡`);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btn-clear-bubbles').addEventListener('click', () => {
    state.composeBubbles = [];
    document.getElementById('compose-bubble-list').classList.add('hidden');
    document.getElementById('compose-bubble-tools').classList.add('hidden');
    document.getElementById('compose-bubble-warnings').classList.add('hidden');
    document.getElementById('btn-clear-bubbles').classList.add('hidden');
  });

  function renderComposeBubbles(warnings = []) {
    const warnEl = document.getElementById('compose-bubble-warnings');
    const listEl = document.getElementById('compose-bubble-list');
    const toolsEl = document.getElementById('compose-bubble-tools');
    const clearBtn = document.getElementById('btn-clear-bubbles');

    if (!state.composeBubbles.length) {
      listEl.classList.add('hidden');
      toolsEl.classList.add('hidden');
      clearBtn.classList.add('hidden');
      return;
    }
    listEl.classList.remove('hidden');
    toolsEl.classList.remove('hidden');
    clearBtn.classList.remove('hidden');

    if (warnings.length) {
      warnEl.textContent = `提示：有 ${warnings.length} 行未带标准时间，可直接在下方补充发送人。`;
      warnEl.classList.remove('hidden');
    } else {
      warnEl.classList.add('hidden');
    }

    const senders = [...new Set(state.composeBubbles.map((m) => m.sender).filter(Boolean))];
    const senderSel = document.getElementById('compose-primary-sender');
    senderSel.innerHTML =
      '<option value="">自动（名为“我”靠右）</option>' +
      senders.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');

    listEl.innerHTML = state.composeBubbles
      .map(
        (m, idx) => `
      <div class="bubble-edit-row" data-bidx="${idx}">
        <input type="text" data-bfield="sender" placeholder="发送人" value="${escapeHtml(m.sender || '')}" />
        <input type="text" data-bfield="content" value="${escapeHtml(m.content || '')}" />
        <button type="button" class="btn-icon" data-bdel="${idx}">✕</button>
      </div>
    `
      )
      .join('');

    listEl.querySelectorAll('input[data-bfield]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.closest('[data-bidx]').dataset.bidx);
        state.composeBubbles[idx][inp.dataset.bfield] = inp.value;
      });
    });

    listEl.querySelectorAll('[data-bdel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.composeBubbles.splice(Number(btn.dataset.bdel), 1);
        renderComposeBubbles();
      });
    });
  }

  document.getElementById('btn-compose-cancel').addEventListener('click', () => {
    if (state.composeReturnToPersonId) {
      const p = state.contacts.find((c) => c.id === state.composeReturnToPersonId);
      if (p) return openPersonDetail(p);
    }
    navigateTo('people');
  });

  document.getElementById('btn-compose-save').addEventListener('click', async () => {
    const saveBtn = document.getElementById('btn-compose-save');
    const errEl = document.getElementById('compose-error');
    errEl.classList.add('hidden');

    // 若输入框里还有未点“+”的人物或标签，贴心自动收入
    const leftoverPerson = document.getElementById('compose-new-contact').value.trim();
    if (leftoverPerson) state.composeContacts.add(leftoverPerson);
    const leftoverTag = document.getElementById('compose-new-tag').value.replace(/^#+/, '').trim();
    if (leftoverTag) state.composeTags.add(leftoverTag);

    const note = document.getElementById('compose-note').value.trim();
    const title = document.getElementById('compose-title').value.trim();
    const source = document.getElementById('compose-source').value.trim();
    const targetSpaceId = Number(document.getElementById('compose-space-select').value) || state.currentSpaceId;

    if (!state.composeFiles.length && !note && !state.composeBubbles.length) {
      errEl.textContent = '请选图片或写备注';
      errEl.classList.remove('hidden');
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';

    try {
      const fd = new FormData();
      fd.append('space_id', String(targetSpaceId));
      if (title) fd.append('title', title);
      if (note) fd.append('note', note);
      if (source) fd.append('source', source);
      fd.append('contact_names', JSON.stringify([...state.composeContacts]));
      fd.append('tag_names', JSON.stringify([...state.composeTags]));

      if (state.composeBubbles.length) {
        const ps = document.getElementById('compose-primary-sender').value;
        if (ps) fd.append('primary_sender', ps);
        fd.append('messages_json', JSON.stringify(state.composeBubbles));
      }

      const prepared = await FBIMedia.prepareAll(
        state.composeFiles.map((item) => item.file),
        (i, n) => { saveBtn.textContent = `压缩图片 ${i}/${n}…`; }
      );
      FBIMedia.appendPhotos(fd, prepared);
      saveBtn.textContent = '上传中…';

      const created = await api('/api/records', { method: 'POST', body: fd });
      FBIMedia.ocrAfterUpload(created.photos, prepared);
      clearComposeFiles();
      await refreshSpaces();
      showToast('已保存！');
      openDetail(created.id);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存到空间';
    }
  });

  // ---------- 视图 5：档案详情页（平等共编 + 随时追加 + 跨空间转存） ----------
  async function openDetail(importId, highlightMessageId = null) {
    showOnlyView('detail');
    document.getElementById('detail-edit-panel').classList.add('hidden');
    document.getElementById('detail-title').textContent = '加载中…';

    try {
      await refreshSpaceMeta();
      const data = await api(`/api/imports/${importId}`);
      state.currentDetail = data;
      renderDetail(highlightMessageId);
    } catch (err) {
      document.getElementById('detail-title').textContent = '加载失败';
      document.getElementById('detail-meta').textContent = err.message;
    }
  }

  function renderDetail(highlightMessageId = null) {
    const { import: imp, messages, photos } = state.currentDetail;
    document.getElementById('detail-title').textContent = (imp.pinned ? '📌 ' : '') + imp.title;
    document.getElementById('btn-detail-pin').textContent = imp.pinned ? '取消置顶' : '📌 置顶';

    const metaParts = [
      `由 ${imp.creator_name || '成员'} 创建于 ${fmtDate(imp.created_at)}`,
    ];
    if (imp.source) metaParts.push(`来源：${imp.source}`);
    document.getElementById('detail-meta').textContent = metaParts.join(' · ');

    // 人物与标签胶囊（点击人物直接进入该人物主页）
    const chipsRow = document.getElementById('detail-chips');
    chipsRow.innerHTML =
      (imp.contacts || [])
        .map(
          (c) =>
            `<button type="button" class="filter-chip" data-goto-person="${c.id}">@${escapeHtml(c.name)}</button>`
        )
        .join('') +
      (imp.tags || [])
        .map((t) => `<span class="mini-chip mini-chip-tag">#${escapeHtml(t.name)}</span>`)
        .join('');

    chipsRow.querySelectorAll('[data-goto-person]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = state.contacts.find((x) => x.id === Number(btn.dataset.gotoPerson));
        if (c) openPersonDetail(c);
      });
    });

    // 备注
    const noteEl = document.getElementById('detail-note');
    if (imp.note) {
      noteEl.textContent = imp.note;
      noteEl.classList.remove('hidden');
    } else {
      noteEl.classList.add('hidden');
    }

    // 照片区
    const photosSec = document.getElementById('detail-photos-section');
    const photoGrid = document.getElementById('detail-photo-grid');
    if (photos.length > 0) {
      photosSec.classList.remove('hidden');
      document.getElementById('detail-photos-count').textContent = `共 ${photos.length} 张截图/照片（点击看大图）`;
      photoGrid.innerHTML = photos
        .map(
          (p, idx) => `
        <div class="detail-photo-item" data-dphoto-idx="${idx}">
          <img src="/api/photos/thumb/${encodeURIComponent(p.stored_name)}" alt="${escapeHtml(p.filename)}" loading="lazy" />
          ${p.uploader_name ? `<span class="uploader-tag">${escapeHtml(p.uploader_name)} 传</span>` : ''}
          ${isTallPhoto(p) ? '<span class="tall-tag">长截图</span>' : ''}
          <button type="button" class="photo-del-btn" data-del-photo="${p.id}" title="删除此图">×</button>
        </div>
      `
        )
        .join('');

      photoGrid.querySelectorAll('.detail-photo-item').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target.closest('[data-del-photo]')) return;
          openViewer(photos, Number(el.dataset.dphotoIdx), false);
        });
      });

      photoGrid.querySelectorAll('[data-del-photo]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!confirm('删除这张图片？（可在空间回收站恢复）')) return;
          await api(`/api/photos/${btn.dataset.delPhoto}`, { method: 'DELETE' });
          openDetail(imp.id);
          showToast('图片已移入回收站');
        });
      });
    } else {
      photosSec.classList.add('hidden');
    }

    // 聊天气泡与好友补充留言
    const msgSec = document.getElementById('detail-messages-section');
    const timelineEl = document.getElementById('detail-timeline');
    if (messages.length > 0) {
      msgSec.classList.remove('hidden');
      const rightSender =
        imp.primary_sender ||
        messages.map((m) => m.sender).find((s) => s === '我') ||
        (state.user && state.user.display_name) ||
        '';

      timelineEl.innerHTML = messages
        .map((m) => {
          const sender = m.sender || m.creator_name || '未知';
          const isMe = rightSender && sender === rightSender;
          const initial = sender.trim().charAt(0) || '?';
          const isTarget = highlightMessageId && String(m.id) === String(highlightMessageId);
          return `
          <div class="msg-row ${isMe ? 'me' : 'other'} ${isTarget ? 'target' : ''}" id="msg-${m.id}">
            ${!isMe ? `<div class="msg-avatar">${escapeHtml(initial)}</div>` : ''}
            <div class="msg-bubble-wrap">
              <div class="msg-meta">
                <span>${escapeHtml(sender)}</span>
                ${m.sent_at ? `<span>${fmtDate(m.sent_at)}</span>` : ''}
                <button type="button" class="msg-del-link" data-edit-msg="${m.id}">编辑</button>
                <button type="button" class="msg-del-link" data-del-msg="${m.id}">删除</button>
              </div>
              <div class="msg-bubble">${escapeHtml(m.content)}</div>
            </div>
          </div>
        `;
        })
        .join('');

      timelineEl.querySelectorAll('[data-edit-msg]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const m = messages.find((x) => String(x.id) === btn.dataset.editMsg);
          const content = prompt('编辑消息：', m.content);
          if (content === null || !content.trim()) return;
          try {
            await api(`/api/messages/${m.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ content: content.trim() }),
            });
            openDetail(imp.id);
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      timelineEl.querySelectorAll('[data-del-msg]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!confirm('删除这条消息？')) return;
          await api(`/api/messages/${btn.dataset.delMsg}`, { method: 'DELETE' });
          openDetail(imp.id);
        });
      });

      if (highlightMessageId) {
        const target = document.getElementById(`msg-${highlightMessageId}`);
        if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    } else {
      msgSec.classList.add('hidden');
    }
  }

  document.getElementById('btn-detail-back').addEventListener('click', () => {
    if (state.previousView === 'person-detail' && state.currentPerson) {
      openPersonDetail(state.currentPerson);
    } else {
      navigateTo(state.previousView || 'people');
    }
  });

  document.getElementById('btn-detail-pin').addEventListener('click', async () => {
    if (!state.currentDetail) return;
    const imp = state.currentDetail.import;
    await api(`/api/imports/${imp.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: !imp.pinned }),
    });
    openDetail(imp.id);
    showToast(imp.pinned ? '已取消置顶' : '已置顶该档案');
  });

  document.getElementById('btn-detail-showcase').addEventListener('click', () => {
    if (!state.currentDetail || !state.currentDetail.photos.length) return;
    openViewer(state.currentDetail.photos, 0, true);
  });

  // 原地编辑信息面板
  document.getElementById('btn-detail-edit').addEventListener('click', () => {
    if (!state.currentDetail) return;
    const panel = document.getElementById('detail-edit-panel');
    const opening = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !opening);
    if (!opening) return;

    const { import: imp, messages } = state.currentDetail;
    document.getElementById('edit-title').value = imp.title || '';
    document.getElementById('edit-note').value = imp.note || '';
    state.editContacts = new Set((imp.contacts || []).map((c) => c.name));
    state.editTags = new Set((imp.tags || []).map((t) => t.name));

    renderEditChips();

    const senderRow = document.getElementById('edit-sender-row');
    if (messages.length > 0) {
      senderRow.classList.remove('hidden');
      const senders = [...new Set(messages.map((m) => m.sender).filter(Boolean))];
      const sel = document.getElementById('edit-primary-sender');
      sel.innerHTML =
        '<option value="">默认</option>' +
        senders
          .map(
            (s) =>
              `<option value="${escapeHtml(s)}" ${imp.primary_sender === s ? 'selected' : ''}>${escapeHtml(s)}</option>`
          )
          .join('');
    } else {
      senderRow.classList.add('hidden');
    }
  });

  function renderEditChips() {
    renderSelectableChips(
      document.getElementById('edit-contact-chips'),
      state.contacts.map((c) => c.name),
      state.editContacts
    );
    const tagPool = state.tags.length ? state.tags.map((t) => t.name) : DEFAULT_TAG_SUGGESTIONS;
    renderSelectableChips(document.getElementById('edit-tag-chips'), tagPool, state.editTags);
  }

  bindQuickAddChip('edit-new-contact', 'btn-edit-add-contact', state.editContacts, renderEditChips);
  bindQuickAddChip('edit-new-tag', 'btn-edit-add-tag', state.editTags, renderEditChips);

  document.getElementById('btn-edit-cancel').addEventListener('click', () => {
    document.getElementById('detail-edit-panel').classList.add('hidden');
  });

  document.getElementById('btn-edit-save').addEventListener('click', async () => {
    if (!state.currentDetail) return;
    const imp = state.currentDetail.import;
    const extraC = document.getElementById('edit-new-contact').value.trim();
    if (extraC) state.editContacts.add(extraC);
    const extraT = document.getElementById('edit-new-tag').value.replace(/^#+/, '').trim();
    if (extraT) state.editTags.add(extraT);

    try {
      await api(`/api/imports/${imp.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: document.getElementById('edit-title').value.trim(),
          note: document.getElementById('edit-note').value.trim(),
          contact_names: [...state.editContacts],
          tag_names: [...state.editTags],
          primary_sender: document.getElementById('edit-primary-sender').value,
        }),
      });
      document.getElementById('edit-new-contact').value = '';
      document.getElementById('edit-new-tag').value = '';
      openDetail(imp.id);
      showToast('修改已保存');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btn-detail-delete').addEventListener('click', async () => {
    if (!state.currentDetail) return;
    if (!confirm('删除这条档案？删除后进入本空间回收站，30 天内可随时恢复。')) return;
    await api(`/api/imports/${state.currentDetail.import.id}`, { method: 'DELETE' });
    await refreshSpaces();
    showToast('已移入空间回收站');
    navigateTo(state.previousView === 'person-detail' ? 'people' : state.previousView || 'people');
  });

  // 详情页直接追加新截图（选完即传）
  const detailPhotoInput = document.getElementById('detail-add-photos-input');
  detailPhotoInput.addEventListener('change', async () => {
    if (!state.currentDetail || !detailPhotoInput.files.length) return;
    const hint = document.getElementById('detail-uploading-hint');
    hint.classList.remove('hidden');
    const files = Array.from(detailPhotoInput.files);
    detailPhotoInput.value = '';
    try {
      const prepared = await FBIMedia.prepareAll(files, (i, n) => { hint.textContent = `压缩图片 ${i}/${n}…`; });
      hint.textContent = '上传中…';
      const fd = new FormData();
      FBIMedia.appendPhotos(fd, prepared);
      const res = await api(`/api/imports/${state.currentDetail.import.id}/photos`, {
        method: 'POST',
        body: fd,
      });
      FBIMedia.ocrAfterUpload(res.photos, prepared);
      await openDetail(state.currentDetail.import.id);
      showToast(`成功追加 ${res.added} 张截图`);
    } catch (err) {
      showToast(err.message);
    } finally {
      hint.classList.add('hidden');
    }
  });

  // 详情页补充留言或追加聊天记录
  document.getElementById('btn-detail-add-text').addEventListener('click', async () => {
    if (!state.currentDetail) return;
    const input = document.getElementById('detail-add-text-input');
    const text = input.value.trim();
    if (!text) {
      showToast('请先输入补充内容');
      return;
    }
    const parseAsChat = document.getElementById('detail-parse-as-chat').checked;
    try {
      await api(`/api/imports/${state.currentDetail.import.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          as_comment: !parseAsChat,
        }),
      });
      input.value = '';
      await openDetail(state.currentDetail.import.id);
      showToast('已追加补充内容');
    } catch (err) {
      showToast(err.message);
    }
  });

  // 跨空间复制
  document.getElementById('btn-detail-copy').addEventListener('click', () => {
    if (!state.currentDetail) return;
    openCopyToSpaceModal({
      type: 'import',
      importId: state.currentDetail.import.id,
    });
  });

  async function openCopyToSpaceModal(ctx) {
    await refreshSpaces();
    const otherSpaces = state.spaces.filter((s) => s.id !== state.currentSpaceId);
    if (!otherSpaces.length) {
      showToast('没有其他空间');
      return;
    }
    state.copyContext = ctx;
    const listEl = document.getElementById('copy-target-spaces');
    listEl.innerHTML = otherSpaces
      .map(
        (sp) => `
      <div class="space-row-item" data-copy-target="${sp.id}">
        <div>
          <strong>${sp.is_personal ? '🔒 ' : '👥 '}${escapeHtml(sp.name)}</strong>
          <div class="muted small-text">${sp.is_personal ? '仅自己可见' : `${sp.members.length} 位成员共享`}</div>
        </div>
        <span class="btn btn-xs btn-primary">复制到这里</span>
      </div>
    `
      )
      .join('');

    listEl.querySelectorAll('[data-copy-target]').forEach((el) => {
      el.addEventListener('click', async () => {
        const targetSpaceId = Number(el.dataset.copyTarget);
        try {
          if (state.copyContext.type === 'import') {
            await api(`/api/imports/${state.copyContext.importId}/copy`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ target_space_id: targetSpaceId }),
            });
          } else if (state.copyContext.type === 'photos') {
            await api('/api/photos/copy-to-space', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                photo_ids: state.copyContext.photoIds,
                target_space_id: targetSpaceId,
                contact_names: state.copyContext.contactNames,
                title: state.copyContext.title,
              }),
            });
            state.selectingPhotos = false;
            state.selectedPhotoIds.clear();
            syncPersonTabUI();
          }
          document.getElementById('modal-copy-space').classList.add('hidden');
          await refreshSpaces();
          showToast('已复制');
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    document.getElementById('modal-copy-space').classList.remove('hidden');
  }

  // ---------- 视图 4：搜索（中文短词 + 截图 OCR + 高亮） ----------
  async function prepareSearchView() {
    await refreshSpaceMeta();
    const cSel = document.getElementById('search-contact');
    cSel.innerHTML =
      '<option value="">全部人物</option>' +
      state.contacts.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');

    const tSel = document.getElementById('search-tag');
    tSel.innerHTML =
      '<option value="">全部 #标签</option>' +
      state.tags.map((t) => `<option value="${t.id}">#${escapeHtml(t.name)}</option>`).join('');
  }

  document.getElementById('form-search').addEventListener('submit', async (e) => {
    e.preventDefault();
    runSearch();
  });

  async function runSearch() {
    const q = document.getElementById('search-q').value.trim();
    const contactId = document.getElementById('search-contact').value;
    const tagId = document.getElementById('search-tag').value;
    const scope = document.getElementById('search-scope').value;
    const hasPhotos = document.getElementById('search-has-photos').checked;
    const from = document.getElementById('search-from').value;
    const to = document.getElementById('search-to').value;

    const params = new URLSearchParams({
      spaceId: String(state.currentSpaceId),
      scope,
    });
    if (q) params.set('q', q);
    if (contactId) params.set('contactId', contactId);
    if (tagId) params.set('tagId', tagId);
    if (hasPhotos) params.set('hasPhotos', '1');
    if (from) params.set('dateFrom', from);
    if (to) params.set('dateTo', to);

    const resultsEl = document.getElementById('search-results');
    if (!q && !contactId && !tagId && !hasPhotos && !from && !to) {
      resultsEl.innerHTML = '<div class="empty-state">请输入关键词或选择人物/标签开始搜索。</div>';
      return;
    }

    resultsEl.innerHTML = '<p class="muted">搜索中…</p>';
    try {
      const res = await api(`/api/search?${params.toString()}`);
      renderSearchResults(res, q, scope === 'all');
    } catch (err) {
      resultsEl.innerHTML = `<div class="error">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderSearchResults(res, q, showSpaceName) {
    const { photos = [], records = [], messages = [] } = res;
    const resultsEl = document.getElementById('search-results');

    if (!photos.length && !records.length && !messages.length) {
      resultsEl.innerHTML = '<div class="empty-state">没有找到匹配的内容。</div>';
      return;
    }

    let html = '';

    if (photos.length) {
      html +=
        `<div class="result-group"><h2>🖼 截图画面文字命中 (${photos.length})</h2>` +
        photos
          .map((p, idx) => {
            const snippet = p.ocr_text || p.caption || p.filename;
            return `
            <div class="search-hit-card" data-hit-photo-idx="${idx}">
              <img class="search-hit-thumb" src="/api/photos/thumb/${encodeURIComponent(p.stored_name)}" alt="" loading="lazy" />
              <div>
                <div class="muted small-text">
                  ${showSpaceName ? `[${escapeHtml(p.space_name)}] · ` : ''}${escapeHtml(p.import_title)}
                  ${p.uploader_name ? ` · ${escapeHtml(p.uploader_name)} 传` : ''}
                </div>
                <div style="margin-top:3px;font-size:14px;">${highlightHtml(snippet.slice(0, 160), q)}</div>
              </div>
            </div>
          `;
          })
          .join('') +
        '</div>';
    }

    if (records.length) {
      html +=
        `<div class="result-group"><h2>🗂 匹配的档案记录 (${records.length})</h2>` +
        records
          .map(
            (r) => `
          <div class="search-hit-card" data-hit-import="${r.id}" data-hit-space="${r.space_id}">
            <div>
              <div class="muted small-text">
                ${showSpaceName ? `[${escapeHtml(r.space_name)}] · ` : ''}${escapeHtml(r.creator_name || '')} · ${fmtDate(r.created_at)}
              </div>
              <div><strong>${highlightHtml(r.title, q)}</strong></div>
              ${r.note ? `<div class="small-text" style="margin-top:3px;">${highlightHtml(r.note.slice(0, 140), q)}</div>` : ''}
            </div>
          </div>
        `
          )
          .join('') +
        '</div>';
    }

    if (messages.length) {
      html +=
        `<div class="result-group"><h2>💬 匹配的对话原话 (${messages.length})</h2>` +
        messages
          .map(
            (m) => `
          <div class="search-hit-card" data-hit-import="${m.import_id}" data-hit-space="${m.space_id}" data-hit-msg="${m.id}">
            <div>
              <div class="muted small-text">
                ${showSpaceName ? `[${escapeHtml(m.space_name)}] · ` : ''}${escapeHtml(m.import_title)} · ${escapeHtml(m.sender || '成员')} · ${fmtDate(m.sent_at)}
              </div>
              <div style="margin-top:3px;">${highlightHtml(m.content.slice(0, 180), q)}</div>
            </div>
          </div>
        `
          )
          .join('') +
        '</div>';
    }

    resultsEl.innerHTML = html;

    resultsEl.querySelectorAll('[data-hit-photo-idx]').forEach((el) => {
      el.addEventListener('click', () => {
        openViewer(photos, Number(el.dataset.hitPhotoIdx), false);
      });
    });

    resultsEl.querySelectorAll('[data-hit-import]').forEach((el) => {
      el.addEventListener('click', () => {
        const sid = Number(el.dataset.hitSpace);
        if (sid && sid !== state.currentSpaceId) {
          saveSelectedSpace(sid);
          renderTopbar();
        }
        openDetail(Number(el.dataset.hitImport), el.dataset.hitMsg || null);
      });
    });
  }

  // ---------- 视图 6：管理页 ----------
  async function loadManageView() {
    await refreshSpaces();
    const sp = getCurrentSpace();
    if (!sp) return;

    document.getElementById('manage-space-title').textContent = sp.name;
    document.getElementById('manage-space-badge').textContent = sp.is_personal
      ? '个人私密空间'
      : `共享空间 · ${sp.members.length} 人`;

    document.getElementById('btn-manage-invite').classList.toggle('hidden', sp.is_personal);
    document.getElementById('btn-leave-space').classList.toggle('hidden', sp.is_personal);

    const isOwner = sp.created_by === state.user.id || state.user.is_admin;
    document.getElementById('btn-leave-space').textContent = isOwner
      ? '解散并删除该共享空间'
      : '退出该共享空间';

    const membersEl = document.getElementById('manage-space-members');
    membersEl.innerHTML = (sp.members || [])
      .map((m) => {
        const canKick = !sp.is_personal && isOwner && m.id !== state.user.id;
        return `
        <span class="member-chip">
          <span class="user-avatar-sm" style="width:22px;height:22px;font-size:11px;background:${escapeHtml(m.avatar_color || '#92400e')}">${escapeHtml((m.display_name || '?').charAt(0))}</span>
          <span>${escapeHtml(m.display_name)}${m.role === 'owner' ? ' (创建者)' : ''}</span>
          ${canKick ? `<button type="button" class="btn-icon" style="font-size:13px;padding:0 3px;" data-kick-user="${m.id}" title="移除成员">✕</button>` : ''}
        </span>
      `;
      })
      .join('');

    renderManageTags(sp.id);

    membersEl.querySelectorAll('[data-kick-user]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('确定将该成员移出此共享空间吗？')) return;
        await api(`/api/spaces/${sp.id}/members/${btn.dataset.kickUser}`, { method: 'DELETE' });
        loadManageView();
        showToast('已移除该成员');
      });
    });

    // 站长全站备份区
    document.getElementById('manage-admin-card').classList.toggle('hidden', !state.user.is_admin);
    document.getElementById('manage-user-label').textContent = `${state.user.display_name} (@${state.user.username})`;

    // OCR 状态
    try {
      const ocr = await api(`/api/ocr/stats?spaceId=${sp.id}`);
      const statusEl = document.getElementById('manage-ocr-status');
      const local = FBIMedia.ocrQueueLength();
      statusEl.textContent =
        `已识别 ${ocr.done} 张 · 待识别 ${ocr.pending + ocr.processing} 张${ocr.failed ? ` · 识别失败 ${ocr.failed} 张` : ''}` +
        (local ? ` · 本机识别中 ${local} 张` : '') +
        '';
    } catch (e) { /* ignore */ }

    // 回收站
    await loadManageTrash(sp.id);
  }

  document.getElementById('btn-manage-invite').addEventListener('click', openInviteModal);

  document.getElementById('btn-manage-rename-space').addEventListener('click', async () => {
    const sp = getCurrentSpace();
    if (!sp) return;
    const name = prompt('修改空间名称：', sp.name);
    if (!name || !name.trim()) return;
    await api(`/api/spaces/${sp.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() }),
    });
    await loadManageView();
    renderTopbar();
    showToast('空间名称已修改');
  });

  document.getElementById('btn-leave-space').addEventListener('click', async () => {
    const sp = getCurrentSpace();
    if (!sp || sp.is_personal) return;
    const isOwner = sp.created_by === state.user.id || state.user.is_admin;
    if (isOwner) {
      if (!confirm(`确定解散并彻底删除共享空间「${sp.name}」及其全部记录吗？此操作不可恢复！`)) return;
      const res = await api(`/api/spaces/${sp.id}`, { method: 'DELETE' });
      state.spaces = res.spaces;
    } else {
      if (!confirm(`确定退出共享空间「${sp.name}」吗？`)) return;
      const res = await api(`/api/spaces/${sp.id}/members/${state.user.id}`, { method: 'DELETE' });
      state.spaces = res.spaces;
    }
    if (state.spaces[0]) saveSelectedSpace(state.spaces[0].id);
    renderTopbar();
    navigateTo('people');
    showToast('已离开该空间');
  });

  document.getElementById('btn-ocr-retry').addEventListener('click', async () => {
    const res = await api('/api/ocr/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ space_id: state.currentSpaceId }),
    });
    const count = await FBIMedia.resumeOcr([state.currentSpaceId], true);
    showToast(count ? `开始在本机识别 ${count} 张截图，请保持页面打开` : '没有需要识别的截图');
    loadManageView();
  });

  async function runZipExport(btn, opts) {
    const label = btn.textContent;
    btn.disabled = true;
    try {
      await FBIMedia.exportZip({ ...opts, onProgress: (msg) => { btn.textContent = msg; } });
      showToast('备份已下载');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  document.getElementById('btn-export-space-zip').addEventListener('click', (e) => {
    const sp = getCurrentSpace();
    if (!sp) return;
    runZipExport(e.currentTarget, {
      jsonUrl: `/api/spaces/${sp.id}/export.json`,
      photoUrl: (name) => `/api/photos/file/${encodeURIComponent(name)}`,
      filename: `fbi-space-${sp.id}-${Date.now()}.zip`,
    });
  });

  document.getElementById('btn-export-full-zip').addEventListener('click', (e) => {
    runZipExport(e.currentTarget, {
      jsonUrl: '/api/backup/export.json',
      photoUrl: (name) => `/api/backup/photo/${encodeURIComponent(name)}`,
      filename: `fbi-full-backup-${Date.now()}.zip`,
    });
  });

  document.getElementById('input-restore-zip').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!confirm('确认从该 .zip 备份包恢复数据吗？（全站备份将覆盖当前数据；单空间备份将导入为新空间）')) {
      e.target.value = '';
      return;
    }
    e.target.value = '';
    try {
      const res = await FBIMedia.restoreZip(file, (msg) => showToast(msg + '（请保持页面打开）', 60000));
      await refreshSpaces();
      if (res.spaceId) saveSelectedSpace(res.spaceId);
      renderTopbar();
      await loadManageView();
      showToast('备份恢复完成！');
    } catch (err) {
      showToast(err.message);
    }
  });

  async function loadManageTrash(spaceId) {
    const box = document.getElementById('manage-trash-content');
    const [imports, contacts, photos] = await Promise.all([
      api(`/api/trash?spaceId=${spaceId}`),
      api(`/api/contacts/trash?spaceId=${spaceId}`),
      api(`/api/photos/trash?spaceId=${spaceId}`),
    ]);

    if (!imports.length && !contacts.length && !photos.length) {
      box.innerHTML = '<p class="muted small-text">回收站是空的。</p>';
      return;
    }

    const rows = [
      ...imports.map((i) => ({
        label: `[记录] ${i.title}`,
        restore: `/api/imports/${i.id}/restore`,
        purge: `/api/imports/${i.id}/purge`,
      })),
      ...photos.map((p) => ({
        label: `[图片] ${p.filename} (来自 ${p.import_title})`,
        restore: `/api/photos/${p.id}/restore`,
        purge: `/api/photos/${p.id}/purge`,
      })),
      ...contacts.map((c) => ({
        label: `[人物] ${c.name}`,
        restore: `/api/contacts/${c.id}/restore`,
        purge: `/api/contacts/${c.id}/purge`,
      })),
    ];

    box.innerHTML = rows
      .map(
        (r, idx) => `
      <div class="trash-item" data-tidx="${idx}">
        <span>${escapeHtml(r.label)}</span>
        <div class="actions">
          <button type="button" class="btn btn-xs btn-outline" data-trestore="${escapeHtml(r.restore)}">恢复</button>
          <button type="button" class="btn btn-xs btn-danger" data-tpurge="${escapeHtml(r.purge)}">彻底删除</button>
        </div>
      </div>
    `
      )
      .join('');

    box.querySelectorAll('[data-trestore]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(btn.dataset.trestore, { method: 'POST' });
        loadManageView();
        showToast('已恢复');
      });
    });

    box.querySelectorAll('[data-tpurge]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('彻底删除后不可恢复，确定吗？')) return;
        await api(btn.dataset.tpurge, { method: 'DELETE' });
        loadManageView();
        showToast('已彻底删除');
      });
    });
  }

  document.getElementById('btn-empty-trash').addEventListener('click', async () => {
    if (!confirm('确定一键彻底清空本空间回收站中的所有内容吗？')) return;
    await api(`/api/spaces/${state.currentSpaceId}/trash/empty`, { method: 'POST' });
    loadManageView();
    showToast('本空间回收站已清空');
  });

  document.getElementById('btn-change-nickname').addEventListener('click', async () => {
    const name = prompt('输入新的显示昵称：', state.user.display_name);
    if (!name || !name.trim()) return;
    const res = await api('/api/auth/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ display_name: name.trim() }),
    });
    state.user = res.user;
    renderTopbar();
    loadManageView();
    showToast('昵称已更新');
  });

  document.getElementById('btn-change-password').addEventListener('click', async () => {
    const current = prompt('当前密码：');
    if (!current) return;
    const next = prompt('新密码（至少 4 位）：');
    if (!next) return;
    try {
      await api('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: current, new_password: next }),
      });
      showToast('密码已修改');
    } catch (err) {
      showToast(err.message);
    }
  });

  async function renderManageTags(spaceId) {
    const el = document.getElementById('manage-tags-list');
    const tags = await api(`/api/tags?spaceId=${spaceId}`);
    el.innerHTML = tags.length
      ? tags
          .map(
            (t) => `<span class="member-chip">#${escapeHtml(t.name)}
              <button type="button" class="btn-icon" data-rename-tag="${t.id}" title="改名">✎</button>
              <button type="button" class="btn-icon" data-del-tag="${t.id}" title="删除">✕</button></span>`
          )
          .join('')
      : '<span class="muted small-text">暂无标签</span>';
    const call = async (url, opts) => {
      try {
        await api(url, opts);
        state.tags = await api(`/api/tags?spaceId=${spaceId}`);
        renderManageTags(spaceId);
      } catch (err) {
        showToast(err.message);
      }
    };
    el.querySelectorAll('[data-rename-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = tags.find((x) => String(x.id) === btn.dataset.renameTag);
        const name = prompt('标签改名：', t.name);
        if (!name || !name.trim()) return;
        call(`/api/tags/${t.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name.trim() }),
        });
      });
    });
    el.querySelectorAll('[data-del-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = tags.find((x) => String(x.id) === btn.dataset.delTag);
        if (confirm(`删除标签 #${t.name}？记录本身不会被删除。`)) call(`/api/tags/${t.id}`, { method: 'DELETE' });
      });
    });
  }

  document.getElementById('btn-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    state.user = null;
    state.spaces = [];
    initApp();
  });

  // ---------- 专业触摸看图器 + 微信长截图自适应铺宽 + 🔒 聚会传阅锁 ----------
  const viewerEl = document.getElementById('viewer');
  const viewerImg = document.getElementById('viewer-img');
  const viewerScrollWrap = document.getElementById('viewer-scroll-wrap');

  function openViewer(photos, startIndex = 0, autoLock = false) {
    if (!photos || !photos.length) return;
    state.viewerPhotos = photos;
    state.viewerIndex = Math.max(0, Math.min(startIndex, photos.length - 1));
    state.viewerZoomed = false;
    viewerEl.classList.remove('hidden');
    document.getElementById('viewer-drawer').classList.add('hidden');
    document.getElementById('viewer-unlock-modal').classList.add('hidden');

    if (autoLock) {
      setViewerLocked(true);
    } else {
      setViewerLocked(false);
    }
    renderViewerSlide();
  }

  function renderViewerSlide() {
    const p = state.viewerPhotos[state.viewerIndex];
    if (!p) return;

    document.getElementById('viewer-counter').textContent = `${state.viewerIndex + 1} / ${state.viewerPhotos.length}`;
    document.getElementById('viewer-uploader').textContent = p.uploader_name
      ? `${p.uploader_name} 上传`
      : '';

    document.getElementById('btn-viewer-prev').classList.toggle('hidden', state.viewerPhotos.length <= 1);
    document.getElementById('btn-viewer-next').classList.toggle('hidden', state.viewerPhotos.length <= 1);

    state.viewerZoomed = false;
    viewerScrollWrap.classList.remove('is-zoomed');

    // 自动识别微信长截图并切换为“铺满宽度上下滑动看清字”
    applyFitWidth(isTallPhoto(p));

    viewerImg.onload = () => {
      if (!p.width || !p.height) {
        const tall = viewerImg.naturalHeight / (viewerImg.naturalWidth || 1) > 2.1;
        applyFitWidth(tall);
      }
      viewerScrollWrap.scrollTop = 0;
    };
    viewerImg.src = `/api/photos/file/${encodeURIComponent(p.stored_name)}`;

    document.getElementById('viewer-caption-input').value = p.caption || '';
    document.getElementById('viewer-ocr-input').value = p.ocr_text || '';
  }

  function applyFitWidth(fitWidth) {
    state.viewerFitWidth = Boolean(fitWidth);
    viewerScrollWrap.classList.toggle('is-fit-width', state.viewerFitWidth);
    const btn = document.getElementById('btn-viewer-fit');
    btn.classList.toggle('is-active', state.viewerFitWidth);
    btn.textContent = state.viewerFitWidth ? '适应整屏' : '铺宽读长图';
  }

  document.getElementById('btn-viewer-fit').addEventListener('click', () => {
    applyFitWidth(!state.viewerFitWidth);
    viewerScrollWrap.scrollTop = 0;
  });

  function stepViewer(delta) {
    const len = state.viewerPhotos.length;
    if (len <= 1) return;
    state.viewerIndex = (state.viewerIndex + delta + len) % len;
    document.getElementById('viewer-drawer').classList.add('hidden');
    renderViewerSlide();
  }

  document.getElementById('btn-viewer-prev').addEventListener('click', () => stepViewer(-1));
  document.getElementById('btn-viewer-next').addEventListener('click', () => stepViewer(1));

  // 双击缩放
  viewerImg.addEventListener('dblclick', () => {
    if (state.viewerFitWidth) {
      applyFitWidth(false);
    } else {
      state.viewerZoomed = !state.viewerZoomed;
      viewerScrollWrap.classList.toggle('is-zoomed', state.viewerZoomed);
    }
  });

  // 手机手指左右滑动切图
  let touchStartX = 0;
  let touchStartY = 0;
  viewerScrollWrap.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      }
    },
    { passive: true }
  );
  viewerScrollWrap.addEventListener(
    'touchend',
    (e) => {
      if (state.viewerZoomed || e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        stepViewer(dx < 0 ? 1 : -1);
      }
    },
    { passive: true }
  );

  // 键盘左右切图与 Esc（传阅锁定时禁用 Esc 退出）
  document.addEventListener('keydown', (e) => {
    if (viewerEl.classList.contains('hidden')) return;
    if (e.key === 'ArrowLeft') stepViewer(-1);
    if (e.key === 'ArrowRight') stepViewer(1);
    if (e.key === 'Escape') {
      if (state.viewerLocked) {
        showToast('🔒 当前处于聚会传阅锁定中，请点击右上角输入密码解锁');
      } else {
        closeViewer();
      }
    }
  });

  function closeViewer() {
    if (state.viewerLocked) {
      openUnlockModal();
      return;
    }
    viewerEl.classList.add('hidden');
    viewerImg.src = '';
  }

  document.getElementById('btn-viewer-close').addEventListener('click', closeViewer);

  // 单图备注与 OCR 抽屉
  document.getElementById('btn-viewer-ocr').addEventListener('click', () => {
    if (state.viewerLocked) return;
    document.getElementById('viewer-drawer').classList.toggle('hidden');
  });
  document.getElementById('btn-viewer-drawer-close').addEventListener('click', () => {
    document.getElementById('viewer-drawer').classList.add('hidden');
  });
  document.getElementById('btn-viewer-save-meta').addEventListener('click', async () => {
    const p = state.viewerPhotos[state.viewerIndex];
    if (!p) return;
    const updated = await api(`/api/photos/${p.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caption: document.getElementById('viewer-caption-input').value,
        ocr_text: document.getElementById('viewer-ocr-input').value,
      }),
    });
    p.caption = updated.caption;
    p.ocr_text = updated.ocr_text;
    document.getElementById('viewer-drawer').classList.add('hidden');
    showToast('图片说明与识别文字已保存');
  });

  // 🔒 聚会传阅锁（递手机给朋友看时防误退看到其他人记录）
  function setViewerLocked(locked) {
    state.viewerLocked = Boolean(locked);
    document.getElementById('viewer-lock-badge').classList.toggle('hidden', !state.viewerLocked);
    document.getElementById('btn-viewer-lock').classList.toggle('hidden', state.viewerLocked);
    document.getElementById('btn-viewer-close').classList.toggle('hidden', state.viewerLocked);
    document.getElementById('btn-viewer-ocr').classList.toggle('hidden', state.viewerLocked);
    if (state.viewerLocked) {
      document.getElementById('viewer-drawer').classList.add('hidden');
      window.history.pushState({ fbiShowcaseLock: true }, '');
      showToast('🔒 已开启聚会传阅锁：朋友只能在这几张图里滑动，退出需输你的密码');
    }
  }

  window.addEventListener('popstate', () => {
    if (state.viewerLocked && !viewerEl.classList.contains('hidden')) {
      window.history.pushState({ fbiShowcaseLock: true }, '');
      openUnlockModal();
    }
  });

  document.getElementById('btn-viewer-lock').addEventListener('click', () => setViewerLocked(true));
  document.getElementById('btn-viewer-unlock').addEventListener('click', openUnlockModal);

  function openUnlockModal() {
    document.getElementById('unlock-user-name').textContent =
      (state.user && state.user.display_name) || '';
    document.getElementById('viewer-unlock-pwd').value = '';
    document.getElementById('viewer-unlock-error').classList.add('hidden');
    document.getElementById('viewer-unlock-modal').classList.remove('hidden');
    setTimeout(() => document.getElementById('viewer-unlock-pwd').focus(), 60);
  }

  document.getElementById('btn-unlock-cancel').addEventListener('click', () => {
    document.getElementById('viewer-unlock-modal').classList.add('hidden');
  });

  document.getElementById('form-viewer-unlock').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pwd = document.getElementById('viewer-unlock-pwd').value;
    const errEl = document.getElementById('viewer-unlock-error');
    errEl.classList.add('hidden');
    try {
      const res = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pwd }),
      });
      if (!res.ok) {
        errEl.textContent = '密码不正确，请重试';
        errEl.classList.remove('hidden');
        return;
      }
      document.getElementById('viewer-unlock-modal').classList.add('hidden');
      setViewerLocked(false);
      showToast('🔓 已解除传阅锁');
    } catch (err) {
      errEl.textContent = '验证失败';
      errEl.classList.remove('hidden');
    }
  });

  // 启动应用
  initApp();
})();

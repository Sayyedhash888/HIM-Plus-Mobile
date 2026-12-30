/*
 * HIM+ UDE — Portrait-First Mobile IDE Controller
 * ---------------------------------------------------------------------------
 * Builds the touch-native mobile shell over the HIM+ UDE renderer and
 * window.him bridge:
 *   1. Single 44dp top bar ([☰] [repo (branch) ▾] [AI Agents | Editor] [▶ Run])
 *   2. Left-edge swipe overlay drawer (Files, Search, Git, AI, Packs, MCP, Settings, Termux)
 *   3. workspace ▾ bottom sheet (Recent, Clone Repo w/ Keystore PAT/SSH, Directory Picker)
 *   4. Working Git panel (branches, stage/unstage, inline diff, commit, pull/push)
 *   5. 3-detent bottom sheet (Collapsed Pill / 45% Split / 90% Full Terminal)
 *   6. Dockable extra-keys bar above the soft keyboard (sticky Ctrl/Alt, swipe-up symbols)
 *   7. Floating selection action bar (Copy / Paste / Ask Agent / Format) & pinch zoom
 */
(function () {
  'use strict';

  var html = document.documentElement;
  var him = window.him;

  var state = {
    workspace: '/him/workspace',
    branch: null,
    modifiedCount: 0,
    mode: 'agent',
    drawerTab: 'files',
    wsTab: 'recent',
    pickerPath: '~/projects',
    termDetent: 'collapsed', // collapsed | split | full
    termTab: 'pty', // pty id | 'output' | 'problems'
    termSessions: [], // [{id, label, text, backend, cwd}]
    outputText: '',
    problems: [],
    dirtyFiles: new Set(),
    expandedDirs: new Set(),
    stickyCtrl: false,
    stickyAlt: false,
    editorFontSize: 13,
  };

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function stripAnsi(str) {
    return String(str || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  }

  function fileIcon(name, isDir) {
    if (isDir) return '📁';
    var ext = (name.split('.').pop() || '').toLowerCase();
    var map = {
      py: '🐍', js: '🟨', mjs: '🟨', ts: '🔷', tsx: '⚛️', jsx: '⚛️',
      json: '🧾', md: '📝', html: '🌐', css: '🎨', sh: '💻', c: '⚙️',
      cpp: '⚙️', h: '⚙️', java: '☕', kt: '🟣', go: '🐹', rs: '🦀',
      ipynb: '📓', yml: '⚙️', yaml: '⚙️', toml: '⚙️', gitignore: '🔧',
    };
    return map[ext] || '📄';
  }

  function fmtRelative(ts) {
    if (!ts) return '';
    var diff = Math.max(0, Date.now() - Number(ts));
    var min = Math.floor(diff / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return min + 'm ago';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + 'h ago';
    return Math.floor(hr / 24) + 'd ago';
  }

  function baseName(p) {
    var s = String(p || '').replace(/\/+$/, '');
    var idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : (s || 'workspace');
  }

  function parentDir(p) {
    var s = String(p || '').replace(/\/+$/, '');
    if (s === '~' || s === '/' || s === '/him/workspace') return s;
    var idx = s.lastIndexOf('/');
    return idx > 0 ? s.slice(0, idx) : '/';
  }

  function closeAllOverlays() {
    html.classList.remove('him-nav-open', 'him-ws-open', 'him-termux-open', 'him-drawer-open', 'him-explorer-open', 'him-inspector-open');
    hideCtxMenu();
  }

  function clickDesktopControl(selector) {
    var el = document.querySelector(selector);
    if (el) {
      el.click();
      return true;
    }
    return false;
  }

  function toast(msg) {
    if (window.HimNative && typeof window.HimNative.toast === 'function') {
      window.HimNative.toast(String(msg));
    } else {
      console.log('[HIM+]', msg);
    }
  }

  // ------------------------------------------------------- init & mount
  ready(function () {
    html.classList.add('him-mobile-ready');
    him = window.him;

    if (him && him.app && him.app.initialWorkspace) {
      him.app.initialWorkspace().then(function (ws) {
        if (ws) state.workspace = ws;
        refreshHeaderStatus();
      }).catch(function () {});
    }

    buildBackdrop();
    buildTopBar();
    buildNavDrawer();
    buildWorkspaceSheet();
    buildTermuxSheet();
    buildTermSheet();
    buildExtraKeysBar();
    buildCtxMenu();
    buildSelectionBar();
    bindEdgeSwipe();
    bindKeyboardTracking();
    bindPinchZoom();
    syncFromRenderer();

    // Listen to live PTY output
    if (him && him.pty && him.pty.onData) {
      him.pty.onData(function (ev) {
        var s = state.termSessions.find(function (t) { return t.id === ev.id; });
        if (!s) return;
        s.text = (s.text + stripAnsi(ev.chunk || '')).slice(-120000);
        if (state.termTab === ev.id) renderTermOutput();
      });
    }

    // Listen to workspace changes
    if (him && him.workspaces && him.workspaces.onChange) {
      him.workspaces.onChange(function (ev) {
        state.workspace = ev.path;
        state.expandedDirs.clear();
        refreshHeaderStatus();
        if (html.classList.contains('him-nav-open')) renderDrawerBody();
        if (him.watch && him.watch.start) him.watch.start(ev.path);
      });
    }

    // Start watching active workspace
    if (him && him.watch && him.watch.start) {
      him.watch.start(state.workspace);
      him.watch.onChange(function () {
        if (html.classList.contains('him-nav-open') && state.drawerTab === 'files') {
          renderDrawerBody();
        }
      });
    }
  });

  // ------------------------------------------------------- Backdrops
  function buildBackdrop() {
    var existing = document.getElementById('him-backdrop');
    if (existing) existing.remove();
    var backdrop = document.createElement('div');
    backdrop.id = 'him-backdrop';
    backdrop.addEventListener('click', closeAllOverlays);
    document.body.appendChild(backdrop);

    // Separate backdrop INSIDE <main> (z-44) so React drawers (z-45) are NEVER covered or blocked!
    function mountMainBackdrop() {
      var main = document.querySelector('main');
      if (!main) return false;
      if (document.getElementById('him-main-backdrop')) return true;
      var mb = document.createElement('div');
      mb.id = 'him-main-backdrop';
      mb.addEventListener('click', closeAllOverlays);
      main.appendChild(mb);
      return true;
    }
    if (!mountMainBackdrop()) {
      var t = setInterval(function () {
        if (mountMainBackdrop()) clearInterval(t);
      }, 60);
    }
  }

  // ------------------------------------------------------- 1. 44dp Top Bar
  function buildTopBar() {
    var bar = document.createElement('div');
    bar.id = 'him-topbar';
    bar.innerHTML =
      '<button class="him-tb-icon-btn" id="him-btn-drawer" aria-label="Open menu">' +
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>' +
      '</button>' +
      '<button class="him-ws-btn" id="him-btn-ws" aria-label="Switch workspace">' +
        '<span class="him-ws-name" id="him-ws-label">workspace</span>' +
        '<span class="him-ws-branch" id="him-ws-branch"></span>' +
        '<span style="color:var(--him-muted);font-size:10px;flex-shrink:0">▾</span>' +
      '</button>' +
      '<div class="him-seg" role="tablist">' +
        '<button type="button" id="him-mode-agent" class="active">AI</button>' +
        '<button type="button" id="him-mode-editor">Editor</button>' +
      '</div>' +
      '<button class="him-run-btn" id="him-btn-run" aria-label="Run">▶</button>' +
      '<button class="him-tb-icon-btn" id="him-btn-settings" aria-label="Settings" title="Settings">' +
        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>' +
      '</button>';
    document.body.appendChild(bar);

    document.getElementById('him-btn-settings').addEventListener('click', function () {
      openSettingsModal();
    });

    document.getElementById('him-btn-drawer').addEventListener('click', function () {
      var open = html.classList.contains('him-nav-open');
      closeAllOverlays();
      if (!open) {
        html.classList.add('him-nav-open');
        renderDrawerBody();
      }
    });

    document.getElementById('him-btn-ws').addEventListener('click', function () {
      var open = html.classList.contains('him-ws-open');
      closeAllOverlays();
      if (!open) {
        html.classList.add('him-ws-open');
        renderWsSheet();
      }
    });

    document.getElementById('him-mode-agent').addEventListener('click', function () {
      switchMode('agent');
    });
    document.getElementById('him-mode-editor').addEventListener('click', function () {
      switchMode('ide');
    });

    document.getElementById('him-btn-run').addEventListener('click', runActiveTarget);
  }

  function switchMode(mode) {
    state.mode = mode;
    document.getElementById('him-mode-agent').classList.toggle('active', mode === 'agent');
    document.getElementById('him-mode-editor').classList.toggle('active', mode === 'ide');
    html.classList.toggle('him-mode-agent', mode === 'agent');
    html.classList.toggle('him-mode-ide', mode === 'ide');

    // Trigger upstream React mode switch button in hidden desktop header
    var headerBtns = document.querySelectorAll('header.app-drag > div:nth-child(2) button');
    if (headerBtns.length >= 2) {
      if (mode === 'agent') headerBtns[0].click();
      else headerBtns[1].click();
    }
  }

  function refreshHeaderStatus() {
    var lbl = document.getElementById('him-ws-label');
    var br = document.getElementById('him-ws-branch');
    if (lbl) lbl.textContent = baseName(state.workspace);
    if (him && him.git && him.git.status) {
      him.git.status(state.workspace).then(function (st) {
        if (st && st.isRepo && st.branch) {
          state.branch = st.branch;
          state.modifiedCount = (st.files || []).length;
          if (br) br.textContent = '(' + st.branch + (state.modifiedCount ? '*' : '') + ')';
        } else {
          state.branch = null;
          state.modifiedCount = 0;
          if (br) br.textContent = '';
        }
      }).catch(function () {
        if (br) br.textContent = '';
      });
    }
  }

  function runActiveTarget() {
    setTermDetent('split');
    state.termTab = 'output';
    renderTermTabs();
    var ws = state.workspace;
    var activeFile = (him && him.workspaces && him.workspaces.getState(ws).activeFile) || '';
    var cmd = activeFile && activeFile.endsWith('.py')
      ? 'python3 "' + activeFile + '"'
      : 'python3 src/hello.py';
    appendOutput('$ ' + cmd + '\n');
    if (him && him.exec && him.exec.run) {
      him.exec.run({ command: cmd, cwd: ws, timeoutMs: 60000 }).then(function (res) {
        if (res.stdout) appendOutput(res.stdout);
        if (res.stderr) appendOutput(res.stderr);
        appendOutput('\n[exit ' + (res.code == null ? '?' : res.code) + ']\n\n');
      });
    }
  }

  function appendOutput(text) {
    state.outputText = (state.outputText + String(text || '')).slice(-120000);
    if (state.termTab === 'output') renderTermOutput();
  }

  // ------------------------------------------------------- 2. Overlay Nav Drawer
  function buildNavDrawer() {
    var drawer = document.createElement('aside');
    drawer.id = 'him-nav-drawer';
    drawer.innerHTML =
      '<div class="him-drawer-tabs" id="him-drawer-tabs">' +
        tabBtn('files', '📁', 'Files') +
        tabBtn('search', '🔍', 'Search') +
        tabBtn('git', '⎇', 'Git') +
        tabBtn('ai', '✦', 'AI') +
        tabBtn('packs', '📦', 'Packs') +
        tabBtn('mcp', '🔌', 'MCP') +
      '</div>' +
      '<div class="him-drawer-body" id="him-drawer-body"></div>' +
      '<div class="him-drawer-footer">' +
        '<button type="button" id="him-footer-env">🐧 Env &amp; Storage</button>' +
        '<button type="button" id="him-footer-settings" class="accent">⚙ Settings</button>' +
      '</div>';
    document.body.appendChild(drawer);

    document.getElementById('him-footer-env').addEventListener('click', function () {
      closeAllOverlays();
      html.classList.add('him-termux-open');
      renderTermuxSheet();
    });

    document.getElementById('him-footer-settings').addEventListener('click', function () {
      openSettingsModal();
    });

    drawer.querySelectorAll('.him-drawer-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tab = btn.getAttribute('data-tab');
        if (tab === 'ai') {
          switchMode('agent');
          closeAllOverlays();
          html.classList.add('him-drawer-open');
          return;
        }
        state.drawerTab = tab;
        drawer.querySelectorAll('.him-drawer-tab').forEach(function (b) {
          b.classList.toggle('active', b === btn);
        });
        renderDrawerBody();
      });
    });
  }

  function openSettingsModal() {
    closeAllOverlays();
    if (clickDesktopControl('header.app-drag button[aria-label^="Settings"]')) return;
    if (clickDesktopControl('button[aria-label^="Settings"]')) return;
    if (clickDesktopControl('button[title^="Settings"]')) return;
    toast('Settings button not found');
  }

  function tabBtn(id, icon, label) {
    return '<button class="him-drawer-tab' + (state.drawerTab === id ? ' active' : '') + '" data-tab="' + id + '">' +
      '<span style="font-size:14px;line-height:1">' + icon + '</span>' +
      '<span>' + label + '</span></button>';
  }

  function renderDrawerBody() {
    var body = document.getElementById('him-drawer-body');
    if (!body) return;
    if (state.drawerTab === 'files') return renderFilesPanel(body);
    if (state.drawerTab === 'search') return renderSearchPanel(body);
    if (state.drawerTab === 'git') return renderGitPanel(body);
    if (state.drawerTab === 'packs') return renderPacksPanel(body);
    if (state.drawerTab === 'mcp') return renderMcpPanel(body);
  }

  // ---- Lazy File Tree + Long-Press Context Menu
  function renderFilesPanel(container) {
    container.innerHTML =
      '<div class="him-section-hdr">' +
        '<span>' + esc(baseName(state.workspace)) + '</span>' +
        '<div style="display:flex;gap:4px">' +
          '<button id="him-new-file">+ File</button>' +
          '<button id="him-new-dir">+ Dir</button>' +
          '<button id="him-refresh-files">↻</button>' +
        '</div>' +
      '</div>' +
      '<div id="him-tree-root"></div>';

    document.getElementById('him-new-file').onclick = function () { promptCreateEntry(state.workspace, 'file'); };
    document.getElementById('him-new-dir').onclick = function () { promptCreateEntry(state.workspace, 'directory'); };
    document.getElementById('him-refresh-files').onclick = function () { renderFilesPanel(container); };

    var treeRoot = document.getElementById('him-tree-root');
    loadTreeLevel(treeRoot, state.workspace, 0);
  }

  function loadTreeLevel(parentEl, dirPath, depth) {
    if (!him || !him.fs) return;
    try {
      var entries = him.fs.readDir(dirPath) || [];
      parentEl.innerHTML = '';
      if (!entries.length) {
        parentEl.innerHTML = '<div style="padding:10px 14px;font-size:12px;color:var(--him-muted)">Empty folder</div>';
        return;
      }
      entries.forEach(function (entry) {
        var row = document.createElement('button');
        row.className = 'him-row';
        row.style.paddingLeft = (12 + depth * 16) + 'px';
        var expanded = state.expandedDirs.has(entry.path);
        row.innerHTML =
          '<span style="width:14px;color:var(--him-muted);font-size:10px">' + (entry.isDirectory ? (expanded ? '▾' : '▸') : '') + '</span>' +
          '<span>' + fileIcon(entry.name, entry.isDirectory) + '</span>' +
          '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">' + esc(entry.name) + '</span>' +
          (state.dirtyFiles.has(entry.path) ? '<span class="him-row-dirty" title="Unsaved"></span>' : '');

        var pressTimer = null;
        row.addEventListener('touchstart', function (ev) {
          pressTimer = setTimeout(function () {
            pressTimer = null;
            var t = ev.touches[0];
            showCtxMenu(t.clientX, t.clientY, entry);
          }, 480);
        }, { passive: true });
        row.addEventListener('touchend', function () {
          if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
        });
        row.addEventListener('touchmove', function () {
          if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
        });
        row.addEventListener('contextmenu', function (ev) {
          ev.preventDefault();
          showCtxMenu(ev.clientX, ev.clientY, entry);
        });

        row.addEventListener('click', function () {
          if (entry.isDirectory) {
            if (state.expandedDirs.has(entry.path)) state.expandedDirs.delete(entry.path);
            else state.expandedDirs.add(entry.path);
            renderDrawerBody();
          } else {
            if (him.workspaces) him.workspaces.saveState(state.workspace, { activeFile: entry.path });
            switchMode('ide');
            closeAllOverlays();
            // Also try opening via hidden upstream explorer if available
            clickDesktopControl('[title="' + entry.path + '"]');
            toast('Opened ' + entry.name);
          }
        });

        parentEl.appendChild(row);
        if (entry.isDirectory && expanded) {
          var sub = document.createElement('div');
          parentEl.appendChild(sub);
          loadTreeLevel(sub, entry.path, depth + 1);
        }
      });
    } catch (e) {
      parentEl.innerHTML = '<div style="padding:12px;font-size:12px;color:var(--him-red)">' + esc(e.message || e) + '</div>';
    }
  }

  function promptCreateEntry(dirPath, kind) {
    var name = window.prompt(kind === 'directory' ? 'New folder name:' : 'New file name:');
    if (!name || !name.trim()) return;
    try {
      var target = dirPath.replace(/\/+$/, '') + '/' + name.trim();
      him.fs.create(target, kind);
      renderDrawerBody();
      toast('Created ' + name.trim());
    } catch (e) {
      toast('Error: ' + (e.message || e));
    }
  }

  // ---- Context Menu
  function buildCtxMenu() {
    var menu = document.createElement('div');
    menu.id = 'him-ctx-menu';
    document.body.appendChild(menu);
    document.addEventListener('click', function (e) {
      if (!e.target.closest('#him-ctx-menu')) hideCtxMenu();
    });
  }

  function hideCtxMenu() {
    var menu = document.getElementById('him-ctx-menu');
    if (menu) menu.classList.remove('open');
  }

  function showCtxMenu(x, y, entry) {
    var menu = document.getElementById('him-ctx-menu');
    if (!menu) return;
    var items = [
      { label: 'New File', fn: function () { promptCreateEntry(entry.isDirectory ? entry.path : parentDir(entry.path), 'file'); } },
      { label: 'New Folder', fn: function () { promptCreateEntry(entry.isDirectory ? entry.path : parentDir(entry.path), 'directory'); } },
      { label: 'Rename', fn: function () {
        var nn = window.prompt('Rename to:', entry.name);
        if (!nn || !nn.trim() || nn.trim() === entry.name) return;
        try {
          him.fs.rename(entry.path, parentDir(entry.path) + '/' + nn.trim());
          renderDrawerBody();
        } catch (e) { toast(e.message || e); }
      } },
      { label: 'Duplicate', fn: function () {
        try {
          him.fs.duplicate(entry.path);
          renderDrawerBody();
        } catch (e) { toast(e.message || e); }
      } },
      { label: 'Copy Path', fn: function () {
        if (him.clipboard) him.clipboard.writeText(entry.path);
        toast('Copied path');
      } },
      { label: 'Open in Terminal', fn: function () {
        var cwd = entry.isDirectory ? entry.path : parentDir(entry.path);
        closeAllOverlays();
        createTermSession(cwd);
        setTermDetent('split');
      } },
      { label: 'Delete', danger: true, fn: function () {
        if (!window.confirm('Delete "' + entry.name + '"?')) return;
        try {
          him.fs.trash(entry.path);
          renderDrawerBody();
        } catch (e) { toast(e.message || e); }
      } },
    ];
    menu.innerHTML = '';
    items.forEach(function (item) {
      var b = document.createElement('button');
      b.className = 'him-row';
      b.style.minHeight = '42px';
      if (item.danger) b.style.color = 'var(--him-red)';
      b.textContent = item.label;
      b.onclick = function () { hideCtxMenu(); item.fn(); };
      menu.appendChild(b);
    });
    menu.style.left = Math.min(x, window.innerWidth - 220) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - 310) + 'px';
    menu.classList.add('open');
  }

  // ---- Search Panel
  function renderSearchPanel(container) {
    container.innerHTML =
      '<div class="him-git-box">' +
        '<input class="him-input" id="him-search-q" placeholder="Search in workspace…" />' +
        '<button class="him-btn primary" id="him-search-go">Search</button>' +
      '</div>' +
      '<div id="him-search-results"></div>';
    document.getElementById('him-search-go').onclick = function () {
      var q = document.getElementById('him-search-q').value.trim();
      var resEl = document.getElementById('him-search-results');
      if (!q) return;
      try {
        var out = him.search.run(state.workspace, { query: q, maxResults: 100 });
        if (!out.matches.length) {
          resEl.innerHTML = '<div style="padding:12px;font-size:12px;color:var(--him-muted)">No matches found.</div>';
          return;
        }
        resEl.innerHTML = out.matches.map(function (m) {
          return '<button class="him-row" style="flex-direction:column;align-items:flex-start;padding:8px 12px;gap:2px">' +
            '<span style="font-size:12px;font-weight:600">' + esc(baseName(m.path)) + ':' + m.line + '</span>' +
            '<span class="him-meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%">' + esc(m.preview) + '</span>' +
          '</button>';
        }).join('');
      } catch (e) {
        resEl.innerHTML = '<div style="padding:12px;color:var(--him-red);font-size:12px">' + esc(e.message || e) + '</div>';
      }
    };
  }

  // ---- Working Git Panel
  function renderGitPanel(container) {
    container.innerHTML = '<div style="padding:14px;color:var(--him-muted);font-size:12px">Loading git status…</div>';
    him.git.status(state.workspace).then(function (st) {
      if (!st || !st.isRepo) {
        container.innerHTML =
          '<div class="him-git-box">' +
            '<div style="font-size:13px;font-weight:600">Not a Git repository</div>' +
            '<div style="font-size:12px;color:var(--him-muted)">' + esc(st && st.warning ? st.warning : 'Clone a repository from workspace ▾ or run git init in the terminal.') + '</div>' +
            '<div class="him-btn-row">' +
              '<button class="him-btn primary" id="him-git-open-clone">Clone Repo</button>' +
              '<button class="him-btn" id="him-git-open-env">Install Git</button>' +
            '</div>' +
          '</div>';
        document.getElementById('him-git-open-clone').onclick = function () {
          closeAllOverlays();
          state.wsTab = 'clone';
          html.classList.add('him-ws-open');
          renderWsSheet();
        };
        document.getElementById('him-git-open-env').onclick = function () {
          closeAllOverlays();
          html.classList.add('him-termux-open');
          renderTermuxSheet();
        };
        return;
      }

      var files = st.files || [];
      var staged = files.filter(function (f) { return f.staged; });
      var unstaged = files.filter(function (f) { return f.unstaged; });

      container.innerHTML =
        '<div class="him-git-box">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px">' +
            '<span class="him-status-pill ok">⎇ ' + esc(st.branch || 'HEAD') + '</span>' +
            '<div style="display:flex;gap:4px">' +
              '<button class="him-term-hdr-btn" id="him-git-branch-btn">Branch ▾</button>' +
              '<button class="him-term-hdr-btn" id="him-git-pull">↓ Pull</button>' +
              '<button class="him-term-hdr-btn" id="him-git-push">↑ Push</button>' +
            '</div>' +
          '</div>' +
          '<textarea class="him-input" id="him-git-msg" rows="2" placeholder="Commit message…"></textarea>' +
          '<button class="him-btn primary" id="him-git-commit">Commit (' + staged.length + ' staged)</button>' +
          '<div id="him-git-diff-area"></div>' +
        '</div>' +
        '<div class="him-section-hdr"><span>Staged (' + staged.length + ')</span><button id="him-git-unstage-all">Unstage All</button></div>' +
        '<div id="him-git-staged"></div>' +
        '<div class="him-section-hdr"><span>Changes (' + unstaged.length + ')</span><button id="him-git-stage-all">Stage All</button></div>' +
        '<div id="him-git-unstaged"></div>';

      document.getElementById('him-git-branch-btn').onclick = showBranchPicker;
      document.getElementById('him-git-pull').onclick = function () {
        him.git.pull(state.workspace, 'github_pat').then(function () { toast('Pulled'); renderGitPanel(container); }).catch(function (e) { toast(e.message); });
      };
      document.getElementById('him-git-push').onclick = function () {
        him.git.push(state.workspace, 'github_pat').then(function () { toast('Pushed'); renderGitPanel(container); }).catch(function (e) { toast(e.message); });
      };
      document.getElementById('him-git-stage-all').onclick = function () {
        him.git.stage(state.workspace, []).then(function () { renderGitPanel(container); refreshHeaderStatus(); });
      };
      document.getElementById('him-git-unstage-all').onclick = function () {
        him.git.unstage(state.workspace, []).then(function () { renderGitPanel(container); refreshHeaderStatus(); });
      };
      document.getElementById('him-git-commit').onclick = function () {
        var msg = document.getElementById('him-git-msg').value.trim();
        if (!msg) return toast('Enter a commit message.');
        him.git.commit(state.workspace, msg).then(function () {
          toast('Committed');
          renderGitPanel(container);
          refreshHeaderStatus();
        }).catch(function (e) { toast(e.message); });
      };

      fillGitList(document.getElementById('him-git-staged'), staged, true, container);
      fillGitList(document.getElementById('him-git-unstaged'), unstaged, false, container);
    });
  }

  function fillGitList(el, list, isStaged, parentContainer) {
    if (!list.length) {
      el.innerHTML = '<div style="padding:8px 12px;font-size:11.5px;color:var(--him-muted)">None</div>';
      return;
    }
    list.forEach(function (f) {
      var row = document.createElement('div');
      row.className = 'him-row';
      row.style.justifyContent = 'space-between';
      row.innerHTML =
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;font-size:12px">' + esc(f.path) + '</span>' +
        '<span style="display:flex;align-items:center;gap:6px;flex-shrink:0">' +
          '<span class="him-meta">' + esc(f.status || 'M') + '</span>' +
          '<button class="him-term-hdr-btn" data-act="diff">Diff</button>' +
          '<button class="him-term-hdr-btn" data-act="toggle">' + (isStaged ? '−' : '+') + '</button>' +
        '</span>';
      row.querySelector('[data-act="toggle"]').onclick = function (e) {
        e.stopPropagation();
        var fn = isStaged ? him.git.unstage : him.git.stage;
        fn(state.workspace, [f.path]).then(function () { renderGitPanel(parentContainer); refreshHeaderStatus(); });
      };
      row.querySelector('[data-act="diff"]').onclick = function (e) {
        e.stopPropagation();
        him.git.diff(state.workspace, f.path, isStaged).then(function (d) {
          var area = document.getElementById('him-git-diff-area');
          if (!area) return;
          area.innerHTML = '<div class="him-diff-view">' + renderColoredDiff(d.diff || '(no diff)') + '</div>';
        });
      };
      el.appendChild(row);
    });
  }

  function renderColoredDiff(diffText) {
    return String(diffText).split('\n').map(function (line) {
      if (line.indexOf('+') === 0 && line.indexOf('+++') !== 0) return '<span class="him-diff-add">' + esc(line) + '</span>';
      if (line.indexOf('-') === 0 && line.indexOf('---') !== 0) return '<span class="him-diff-del">' + esc(line) + '</span>';
      if (line.indexOf('@@') === 0) return '<span class="him-diff-hunk">' + esc(line) + '</span>';
      return esc(line) + '\n';
    }).join('');
  }

  function showBranchPicker() {
    him.git.branches(state.workspace).then(function (branches) {
      var names = (branches || []).map(function (b) { return (b.current ? '* ' : '') + b.name; }).join('\n');
      var choice = window.prompt('Switch branch or enter a new branch name:\n\n' + names);
      if (!choice || !choice.trim()) return;
      var target = choice.trim().replace(/^\*\s*/, '');
      var exists = (branches || []).some(function (b) { return b.name === target; });
      him.git.checkout(state.workspace, target, !exists).then(function () {
        toast('On branch ' + target);
        refreshHeaderStatus();
        renderDrawerBody();
      }).catch(function (e) { toast(e.message); });
    });
  }

  function renderPacksPanel(container) {
    container.innerHTML =
      '<div class="him-git-box">' +
        '<div style="font-size:13px;font-weight:700">Packs & Runtimes</div>' +
        '<div style="font-size:12px;color:var(--him-muted)">Manage on-device developer toolchains (Termux bootstrap, Python, Git, Node.js).</div>' +
        '<button class="him-btn primary" id="him-packs-env">Open Storage & Termux Setup</button>' +
      '</div>';
    document.getElementById('him-packs-env').onclick = function () {
      closeAllOverlays();
      html.classList.add('him-termux-open');
      renderTermuxSheet();
    };
  }

  function renderMcpPanel(container) {
    var wsCfg = (him.workspaces && him.workspaces.getState(state.workspace).mcp) || { servers: '' };
    container.innerHTML =
      '<div class="him-git-box">' +
        '<div style="font-size:13px;font-weight:700">MCP & Models (per-workspace)</div>' +
        '<div style="font-size:12px;color:var(--him-muted)">Active workspace: ' + esc(baseName(state.workspace)) + '</div>' +
        '<button class="him-btn" id="him-open-providers">Configure AI Providers & Models</button>' +
        '<textarea class="him-input" id="him-mcp-json" rows="4" placeholder=\'{"servers": []}\'>' + esc(wsCfg.servers || '') + '</textarea>' +
        '<button class="him-btn primary" id="him-mcp-save">Save Workspace MCP Config</button>' +
      '</div>';
    document.getElementById('him-open-providers').onclick = function () {
      closeAllOverlays();
      clickDesktopControl('header.app-drag button[aria-label^="Settings"]');
    };
    document.getElementById('him-mcp-save').onclick = function () {
      him.workspaces.saveState(state.workspace, { mcp: { servers: document.getElementById('him-mcp-json').value } });
      toast('Saved MCP config for ' + baseName(state.workspace));
    };
  }

  // ------------------------------------------------------- 3. workspace ▾ Sheet
  function buildWorkspaceSheet() {
    var sheet = document.createElement('div');
    sheet.id = 'him-ws-sheet';
    sheet.className = 'him-sheet-modal';
    sheet.innerHTML =
      '<div class="him-sheet-handle"></div>' +
      '<div class="him-sheet-header">' +
        '<span>Switch Workspace</span>' +
        '<button class="him-term-hdr-btn" id="him-ws-close">✕</button>' +
      '</div>' +
      '<div class="him-sheet-tabs" id="him-ws-tabs">' +
        '<button data-ws-tab="recent" class="active">Recent</button>' +
        '<button data-ws-tab="clone">Clone</button>' +
        '<button data-ws-tab="browse">Browse</button>' +
        '<button data-ws-tab="ssh">SSH / VM</button>' +
      '</div>' +
      '<div class="him-sheet-content" id="him-ws-content"></div>';
    document.body.appendChild(sheet);

    document.getElementById('him-ws-close').onclick = closeAllOverlays;
    sheet.querySelectorAll('[data-ws-tab]').forEach(function (btn) {
      btn.onclick = function () {
        state.wsTab = btn.getAttribute('data-ws-tab');
        sheet.querySelectorAll('[data-ws-tab]').forEach(function (b) { b.classList.toggle('active', b === btn); });
        renderWsSheet();
      };
    });
  }

  function renderWsSheet() {
    var el = document.getElementById('him-ws-content');
    if (!el) return;
    if (state.wsTab === 'recent') {
      him.workspaces.listRecent().then(function (list) {
        el.innerHTML = '';
        list.forEach(function (item) {
          var row = document.createElement('button');
          row.className = 'him-row';
          row.style.flexDirection = 'column';
          row.style.alignItems = 'flex-start';
          row.style.padding = '10px 14px';
          row.style.gap = '3px';
          row.innerHTML =
            '<div style="display:flex;width:100%;align-items:center;justify-content:space-between">' +
              '<span style="font-weight:700;font-size:13.5px">' + esc(item.name || baseName(item.path)) + '</span>' +
              '<span class="him-meta">' + esc(fmtRelative(item.lastOpened)) + '</span>' +
            '</div>' +
            '<div style="display:flex;gap:8px;align-items:center;width:100%">' +
              '<span class="him-meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">' + esc(item.path) + '</span>' +
              (item.branch ? '<span class="him-status-pill ok" style="font-size:10px;padding:1px 6px">⎇ ' + esc(item.branch) + (item.modifiedCount ? ' · ' + item.modifiedCount : '') + '</span>' : '') +
            '</div>';
          row.onclick = function () {
            him.workspaces.setCurrent(item.path);
            closeAllOverlays();
            toast('Opened ' + baseName(item.path));
          };
          el.appendChild(row);
        });
      });
    } else if (state.wsTab === 'clone') {
      el.innerHTML =
        '<div class="him-git-box">' +
          '<input class="him-input" id="him-clone-url" placeholder="https://github.com/user/repo.git or git@github.com:…" />' +
          '<input class="him-input" id="him-clone-dir" placeholder="Optional folder name inside ~/projects" />' +
          '<input class="him-input" id="him-clone-pat" type="password" placeholder="Optional GitHub PAT (saved in Android Keystore)" />' +
          '<button class="him-btn primary" id="him-clone-go">Clone into ~/projects</button>' +
          '<pre class="him-diff-view" id="him-clone-log" style="display:none"></pre>' +
        '</div>';
      document.getElementById('him-clone-go').onclick = function () {
        var url = document.getElementById('him-clone-url').value.trim();
        var dir = document.getElementById('him-clone-dir').value.trim();
        var pat = document.getElementById('him-clone-pat').value.trim();
        var logEl = document.getElementById('him-clone-log');
        if (!url) return toast('Enter a repository URL.');
        logEl.style.display = 'block';
        logEl.textContent = 'Starting clone…\n';
        var patPromise = pat ? him.keystore.set('github_pat', pat).then(function () { return 'github_pat'; }) : Promise.resolve('');
        patPromise.then(function (patKey) {
          return him.git.clone(url, dir, patKey, '', function (_stream, chunk) {
            logEl.textContent += chunk;
            logEl.scrollTop = logEl.scrollHeight;
          });
        }).then(function (res) {
          logEl.textContent += '\nCloned! Opening ' + (res.displayPath || res.path) + '…';
          him.workspaces.setCurrent(res.displayPath || res.path);
          setTimeout(closeAllOverlays, 600);
        }).catch(function (err) {
          logEl.textContent += '\nError: ' + (err.message || err);
        });
      };
    } else if (state.wsTab === 'browse') {
      renderDirPicker(el);
    } else if (state.wsTab === 'ssh') {
      renderSshPanel(el);
    }
  }

  function renderSshPanel(container) {
    container.innerHTML = '<div style="padding:14px;color:var(--him-muted);font-size:12px">Loading SSH / VM profiles…</div>';
    Promise.all([him.ssh.status(), him.ssh.listProfiles()]).then(function (arr) {
      var st = arr[0] || {};
      var profiles = arr[1] || [];
      container.innerHTML =
        '<div class="him-git-box">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' +
            '<span class="him-status-pill ' + (st.sshInstalled ? 'ok' : 'warn') + '">' +
              (st.sshInstalled ? 'ssh ready' : 'openssh not installed') +
            '</span>' +
            (!st.sshInstalled
              ? '<button class="him-term-hdr-btn" id="him-ssh-install">Install via Env</button>'
              : '') +
          '</div>' +
          '<div style="font-size:12px;color:var(--him-muted)">Connect directly to any Linux VM, VPS, or server over SSH inside a live PTY tab. Private keys are encrypted in Android Keystore.</div>' +
        '</div>' +
        '<div class="him-section-hdr"><span>Saved VMs &amp; Hosts (' + profiles.length + ')</span></div>' +
        '<div id="him-ssh-list"></div>' +
        '<div class="him-section-hdr"><span>+ New SSH / VM Connection</span></div>' +
        '<div class="him-git-box">' +
          '<input class="him-input" id="him-ssh-name" placeholder="Label (e.g. Ubuntu VM, Cloud Dev)" />' +
          '<input class="him-input" id="him-ssh-host" placeholder="Host or IP (e.g. 192.168.1.50 or vm.example.com)" autocapitalize="off" autocorrect="off" />' +
          '<div style="display:flex;gap:8px">' +
            '<input class="him-input" id="him-ssh-user" placeholder="Username (e.g. ubuntu)" autocapitalize="off" autocorrect="off" style="flex:1" />' +
            '<input class="him-input" id="him-ssh-port" placeholder="Port" value="22" inputmode="numeric" style="width:84px;flex:none" />' +
          '</div>' +
          '<input class="him-input" id="him-ssh-rpath" placeholder="Optional remote folder (e.g. ~/project)" autocapitalize="off" autocorrect="off" />' +
          '<textarea class="him-input" id="him-ssh-key" rows="3" placeholder="Optional SSH private key (PEM/OpenSSH) — stored in Android Keystore"></textarea>' +
          '<div class="him-meta" id="him-ssh-test-msg"></div>' +
          '<div class="him-btn-row">' +
            '<button class="him-btn" id="him-ssh-test">Test TCP</button>' +
            '<button class="him-btn" id="him-ssh-save">Save</button>' +
            '<button class="him-btn primary" id="him-ssh-connect">Save &amp; Connect</button>' +
          '</div>' +
        '</div>';

      var instBtn = document.getElementById('him-ssh-install');
      if (instBtn) {
        instBtn.onclick = function () {
          closeAllOverlays();
          html.classList.add('him-termux-open');
          renderTermuxSheet();
        };
      }

      var listEl = document.getElementById('him-ssh-list');
      if (!profiles.length) {
        listEl.innerHTML = '<div style="padding:10px 14px;font-size:12px;color:var(--him-muted)">No saved VMs yet. Add one below.</div>';
      } else {
        profiles.forEach(function (p) {
          var row = document.createElement('div');
          row.className = 'him-row';
          row.style.flexDirection = 'column';
          row.style.alignItems = 'stretch';
          row.style.padding = '10px 12px';
          row.style.gap = '6px';
          var label = (p.user ? p.user + '@' : '') + p.host + ':' + (p.port || 22);
          row.innerHTML =
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
              '<span style="font-weight:700;font-size:13.5px">' + esc(p.name || p.host) + '</span>' +
              '<span class="him-status-pill">' + (p.keyName ? 'Key' : 'Interactive') + '</span>' +
            '</div>' +
            '<div class="him-meta">' + esc(label) + (p.remotePath ? ' · ' + esc(p.remotePath) : '') + '</div>' +
            '<div class="him-btn-row">' +
              '<button class="him-btn primary" data-act="connect" style="min-height:34px;padding:0 12px;font-size:12px">Connect</button>' +
              '<button class="him-btn" data-act="test" style="min-height:34px;padding:0 10px;font-size:12px">Test</button>' +
              '<button class="him-btn danger" data-act="del" style="min-height:34px;padding:0 10px;font-size:12px">Delete</button>' +
            '</div>';
          row.querySelector('[data-act="connect"]').onclick = function () { connectSshProfile(p); };
          row.querySelector('[data-act="test"]').onclick = function () {
            toast('Testing ' + p.host + ':' + (p.port || 22) + '…');
            him.ssh.test(p.host, p.port || 22).then(function (r) {
              if (r.ok && r.reachable) {
                toast('Reachable in ' + r.latencyMs + 'ms' + (r.banner ? ' · ' + r.banner : ''));
              } else {
                toast('Failed: ' + (r.error || 'unreachable'));
              }
            });
          };
          row.querySelector('[data-act="del"]').onclick = function () {
            if (!window.confirm('Delete "' + (p.name || p.host) + '"?')) return;
            him.ssh.deleteProfile(p.id).then(function () { renderSshPanel(container); });
          };
          listEl.appendChild(row);
        });
      }

      function readForm() {
        return {
          name: document.getElementById('him-ssh-name').value.trim(),
          host: document.getElementById('him-ssh-host').value.trim(),
          user: document.getElementById('him-ssh-user').value.trim(),
          port: Number(document.getElementById('him-ssh-port').value) || 22,
          remotePath: document.getElementById('him-ssh-rpath').value.trim(),
          privateKey: document.getElementById('him-ssh-key').value.trim(),
          authType: document.getElementById('him-ssh-key').value.trim() ? 'key' : 'password',
        };
      }

      document.getElementById('him-ssh-test').onclick = function () {
        var f = readForm();
        var msg = document.getElementById('him-ssh-test-msg');
        if (!f.host) { msg.textContent = 'Enter a host or IP first.'; return; }
        msg.textContent = 'Probing ' + f.host + ':' + f.port + '…';
        him.ssh.test(f.host, f.port).then(function (r) {
          if (r.ok && r.reachable) {
            msg.textContent = '✓ Reachable (' + r.latencyMs + 'ms)' + (r.banner ? ' · ' + r.banner : '');
          } else {
            msg.textContent = '✗ ' + (r.error || 'Unreachable');
          }
        });
      };

      document.getElementById('him-ssh-save').onclick = function () {
        var f = readForm();
        if (!f.host) return toast('Host or IP is required.');
        him.ssh.saveProfile(f).then(function () {
          toast('Saved ' + (f.name || f.host));
          renderSshPanel(container);
        });
      };

      document.getElementById('him-ssh-connect').onclick = function () {
        var f = readForm();
        if (!f.host) return toast('Host or IP is required.');
        him.ssh.saveProfile(f).then(function (saved) {
          connectSshProfile(saved);
        });
      };
    });
  }

  function connectSshProfile(profile) {
    him.ssh.buildCommand(profile).then(function (res) {
      if (!res || !res.ok) {
        toast('SSH error: ' + ((res && res.error) || 'unknown'));
        return;
      }
      if (!res.sshInstalled) {
        toast('openssh not installed yet — install Termux bootstrap in Env & Storage');
        closeAllOverlays();
        html.classList.add('him-termux-open');
        renderTermuxSheet();
        return;
      }
      closeAllOverlays();
      setTermDetent('full');
      var label = 'ssh: ' + (profile.name || profile.host);
      him.pty.create(state.workspace, 80, 24).then(function (info) {
        state.termSessions.push({
          id: info.id,
          label: label,
          cwd: profile.host,
          backend: info.backend,
          text: 'Connecting to ' + res.target + ':' + res.port + '…\n',
        });
        state.termTab = info.id;
        renderTermTabs();
        renderTermOutput();
        setTimeout(function () {
          him.pty.input(info.id, res.command + '\r');
        }, 120);
      });
    });
  }

  function renderDirPicker(container) {
    var p = state.pickerPath || '~/projects';
    var parts = p.split('/').filter(Boolean);
    container.innerHTML =
      '<div class="him-breadcrumbs">' +
        '<button class="him-crumb' + (p === '~' ? ' active' : '') + '" data-jump="~">~</button>' +
        '<button class="him-crumb' + (p.indexOf('~/projects') === 0 ? ' active' : '') + '" data-jump="~/projects">projects</button>' +
        '<button class="him-crumb' + (p.indexOf('~/storage') === 0 ? ' active' : '') + '" data-jump="~/storage">storage</button>' +
        '<span class="him-meta" style="margin-left:auto;padding-left:6px">' + esc(p) + '</span>' +
      '</div>' +
      '<div class="him-git-box" style="padding-bottom:6px">' +
        '<div class="him-btn-row">' +
          '<button class="him-btn" id="him-dp-newdir">+ New Folder</button>' +
          '<button class="him-btn primary" id="him-dp-open">Open Workspace Here</button>' +
        '</div>' +
      '</div>' +
      '<div id="him-dp-list"></div>';

    container.querySelectorAll('[data-jump]').forEach(function (b) {
      b.onclick = function () { state.pickerPath = b.getAttribute('data-jump'); renderDirPicker(container); };
    });
    document.getElementById('him-dp-newdir').onclick = function () {
      var n = window.prompt('New folder name in ' + p + ':');
      if (!n || !n.trim()) return;
      try {
        him.fs.create(p.replace(/\/+$/, '') + '/' + n.trim(), 'directory');
        renderDirPicker(container);
      } catch (e) { toast(e.message || e); }
    };
    document.getElementById('him-dp-open').onclick = function () {
      him.workspaces.setCurrent(p);
      closeAllOverlays();
      toast('Opened ' + baseName(p));
    };

    var listEl = document.getElementById('him-dp-list');
    try {
      var entries = (him.fs.readDir(p) || []).filter(function (e) { return e.isDirectory; });
      if (parts.length > 1) {
        var up = document.createElement('button');
        up.className = 'him-row';
        up.innerHTML = '<span>↩</span><span>..</span>';
        up.onclick = function () { state.pickerPath = parentDir(p); renderDirPicker(container); };
        listEl.appendChild(up);
      }
      entries.forEach(function (e) {
        var row = document.createElement('button');
        row.className = 'him-row';
        row.innerHTML = '<span>📁</span><span>' + esc(e.name) + '</span>';
        row.onclick = function () { state.pickerPath = e.path; renderDirPicker(container); };
        listEl.appendChild(row);
      });
    } catch (err) {
      listEl.innerHTML = '<div style="padding:12px;color:var(--him-red);font-size:12px">' + esc(err.message || err) + '</div>';
    }
  }

  // ------------------------------------------------------- Storage & Termux Sheet
  function buildTermuxSheet() {
    var sheet = document.createElement('div');
    sheet.id = 'him-termux-sheet';
    sheet.className = 'him-sheet-modal';
    sheet.innerHTML =
      '<div class="him-sheet-handle"></div>' +
      '<div class="him-sheet-header">' +
        '<span>Storage & Termux Environment</span>' +
        '<button class="him-term-hdr-btn" id="him-tx-close">✕</button>' +
      '</div>' +
      '<div class="him-sheet-content" id="him-tx-content"></div>';
    document.body.appendChild(sheet);
    document.getElementById('him-tx-close').onclick = closeAllOverlays;
  }

  function renderTermuxSheet() {
    var el = document.getElementById('him-tx-content');
    if (!el) return;
    Promise.all([him.storage.status(), him.termux.status()]).then(function (arr) {
      var st = arr[0] || {};
      var tx = arr[1] || {};
      el.innerHTML =
        '<div class="him-section-hdr"><span>1. Dual-Root Storage Access</span></div>' +
        '<div class="him-git-box">' +
          '<div style="display:flex;align-items:center;justify-content:space-between">' +
            '<span style="font-size:13px;font-weight:600">All Files Access (/storage/emulated/0)</span>' +
            '<span class="him-status-pill ' + (st.allFilesAccess ? 'ok' : 'warn') + '">' + (st.allFilesAccess ? 'Granted' : 'Required') + '</span>' +
          '</div>' +
          '<div class="him-meta">POSIX Home: ' + esc(st.projects || '~/projects') + '</div>' +
          '<div class="him-meta">Storage Symlink: ' + esc(st.storageSymlink || '~/storage') + '</div>' +
          '<button class="him-btn primary" id="him-tx-perm">' + (st.allFilesAccess ? 'Refresh Storage Status' : 'Grant All Files Access') + '</button>' +
        '</div>' +
        '<div class="him-section-hdr"><span>2. Termux Userland Bootstrap ($PREFIX)</span></div>' +
        '<div class="him-git-box">' +
          '<div style="display:flex;align-items:center;justify-content:space-between">' +
            '<span style="font-size:13px;font-weight:600">Bootstrap (' + esc(tx.arch || 'aarch64') + ')</span>' +
            '<span class="him-status-pill ' + (tx.bootstrapInstalled ? 'ok' : 'warn') + '">' + (tx.bootstrapInstalled ? 'Installed' : 'Not Installed') + '</span>' +
          '</div>' +
          '<div class="him-meta">git: ' + (tx.gitAvailable ? 'available' : 'missing') + ' · python: ' + esc(tx.pythonPath || 'embedded') + ' · shell: ' + esc(tx.shell || 'sh') + '</div>' +
          '<div class="him-progress-bar" id="him-tx-prog-wrap" style="display:none"><div id="him-tx-prog"></div></div>' +
          '<div class="him-meta" id="him-tx-prog-msg"></div>' +
          '<button class="him-btn primary" id="him-tx-install">' + (tx.bootstrapInstalled ? 'Reinstall aarch64 Bootstrap' : 'Install aarch64 Termux Bootstrap') + '</button>' +
        '</div>' +
        '<div class="him-section-hdr"><span>3. External Termux Bridge (Optional)</span></div>' +
        '<div class="him-git-box">' +
          '<label style="display:flex;align-items:center;gap:8px;font-size:13px">' +
            '<input type="checkbox" id="him-bridge-en" ' + (tx.bridgeEnabled ? 'checked' : '') + ' /> Connect to local Termux PTY daemon' +
          '</label>' +
          '<input class="him-input" id="him-bridge-url" value="' + esc(tx.bridgeUrl || 'http://127.0.0.1:7681') + '" placeholder="http://127.0.0.1:7681" />' +
          '<input class="him-input" id="him-bridge-tok" type="password" placeholder="Bearer auth token (Android Keystore)" />' +
          '<div class="him-btn-row">' +
            '<button class="him-btn primary" id="him-bridge-save">Save Bridge</button>' +
            '<button class="him-btn" id="him-bridge-test">Test Connection</button>' +
          '</div>' +
        '</div>' +
        '<div class="him-section-hdr"><span>4. Remote VM / SSH</span></div>' +
        '<div class="him-git-box">' +
          '<div class="him-meta">Manage saved Linux VMs, VPS hosts, and SSH keys encrypted in Android Keystore.</div>' +
          '<button class="him-btn primary" id="him-tx-open-ssh">Open SSH / VM Manager</button>' +
        '</div>';

      document.getElementById('him-tx-open-ssh').onclick = function () {
        closeAllOverlays();
        state.wsTab = 'ssh';
        html.classList.add('him-ws-open');
        var tabs = document.querySelectorAll('#him-ws-tabs [data-ws-tab]');
        tabs.forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-ws-tab') === 'ssh'); });
        renderWsSheet();
      };
      document.getElementById('him-tx-perm').onclick = function () {
        him.storage.requestAllFilesAccess().then(function () { setTimeout(renderTermuxSheet, 500); });
      };
      document.getElementById('him-tx-install').onclick = function () {
        var wrap = document.getElementById('him-tx-prog-wrap');
        var bar = document.getElementById('him-tx-prog');
        var msg = document.getElementById('him-tx-prog-msg');
        wrap.style.display = 'block';
        him.termux.installBootstrap('', function (ev) {
          bar.style.width = (ev.percent || 0) + '%';
          msg.textContent = ev.message || ev.stage || '';
        }).then(function () {
          toast('Termux bootstrap ready!');
          renderTermuxSheet();
        }).catch(function (e) {
          msg.textContent = 'Error: ' + (e.message || e);
        });
      };
      document.getElementById('him-bridge-save').onclick = function () {
        var en = document.getElementById('him-bridge-en').checked;
        var url = document.getElementById('him-bridge-url').value.trim();
        var tok = document.getElementById('him-bridge-tok').value;
        him.termux.setBridge(en, url, tok || null).then(function () { toast('Bridge settings saved'); });
      };
      document.getElementById('him-bridge-test').onclick = function () {
        him.termux.testBridge().then(function (r) { toast(r.ok ? 'Bridge connected!' : ('Failed: ' + (r.error || r.status))); });
      };
    });
  }

  // ------------------------------------------------------- 4. 3-Detent Terminal Sheet
  function buildTermSheet() {
    var sheet = document.createElement('section');
    sheet.id = 'him-term-sheet';
    sheet.className = 'detent-collapsed';
    sheet.innerHTML =
      '<div class="him-term-hdr" id="him-term-hdr">' +
        '<div class="him-term-pill-tabs" id="him-term-tabs"></div>' +
        '<button class="him-term-hdr-btn ctrlc" id="him-term-ctrlc" title="Send Ctrl+C">^C</button>' +
        '<button class="him-term-hdr-btn" id="him-term-clear" title="Clear">Clear</button>' +
        '<button class="him-term-hdr-btn" id="him-term-detent" title="Resize">⇕</button>' +
      '</div>' +
      '<div class="him-term-body">' +
        '<div class="him-term-output" id="him-term-output"></div>' +
        '<div class="him-term-input-row">' +
          '<span>$</span>' +
          '<input class="him-term-input" id="him-term-input" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="Type command…" />' +
        '</div>' +
      '</div>';
    document.body.appendChild(sheet);

    createTermSession(state.workspace);

    document.getElementById('him-term-detent').onclick = function () {
      var order = ['collapsed', 'split', 'full'];
      var next = order[(order.indexOf(state.termDetent) + 1) % order.length];
      setTermDetent(next);
    };

    document.getElementById('him-term-ctrlc').onclick = function () {
      var s = activeTermSession();
      if (s && him.pty) him.pty.interrupt(s.id);
    };

    document.getElementById('him-term-clear').onclick = function () {
      if (state.termTab === 'output') state.outputText = '';
      else {
        var s = activeTermSession();
        if (s) s.text = '';
      }
      renderTermOutput();
    };

    var inputEl = document.getElementById('him-term-input');
    inputEl.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        var s = activeTermSession();
        if (!s) return;
        var val = inputEl.value;
        inputEl.value = '';
        him.pty.input(s.id, val + '\r');
      } else if (state.stickyCtrl && ev.key.length === 1) {
        ev.preventDefault();
        var code = ev.key.toUpperCase().charCodeAt(0) - 64;
        if (code >= 1 && code <= 26) {
          var s2 = activeTermSession();
          if (s2) him.pty.input(s2.id, String.fromCharCode(code));
        }
        state.stickyCtrl = false;
        syncExtraKeyStates();
      }
    });

    // Drag gesture on terminal header for 3-detent snap
    var hdr = document.getElementById('him-term-hdr');
    var startY = 0;
    hdr.addEventListener('touchstart', function (e) { startY = e.touches[0].clientY; }, { passive: true });
    hdr.addEventListener('touchend', function (e) {
      var dy = e.changedTouches[0].clientY - startY;
      if (dy < -36) setTermDetent(state.termDetent === 'collapsed' ? 'split' : 'full');
      else if (dy > 36) setTermDetent(state.termDetent === 'full' ? 'split' : 'collapsed');
    });
  }

  function setTermDetent(detent) {
    state.termDetent = detent;
    var sheet = document.getElementById('him-term-sheet');
    if (!sheet) return;
    sheet.className = 'detent-' + detent;
    // Notify PTY of new dynamic dimensions (SIGWINCH)
    var s = activeTermSession();
    if (s && him && him.pty && him.pty.resize) {
      var cols = Math.max(40, Math.floor((window.innerWidth - 20) / 7.2));
      var rows = detent === 'full' ? 38 : (detent === 'split' ? 18 : 6);
      him.pty.resize(s.id, cols, rows);
    }
    renderTermOutput();
  }

  function createTermSession(cwd) {
    if (!him || !him.pty) return;
    var label = 'sh ' + (state.termSessions.length + 1);
    him.pty.create(cwd || state.workspace, 80, 24).then(function (info) {
      state.termSessions.push({
        id: info.id,
        label: info.label || label,
        cwd: info.cwd || cwd,
        backend: info.backend,
        text: '',
      });
      state.termTab = info.id;
      renderTermTabs();
      renderTermOutput();
    });
  }

  function activeTermSession() {
    return state.termSessions.find(function (t) { return t.id === state.termTab; }) || state.termSessions[0] || null;
  }

  function renderTermTabs() {
    var tabs = document.getElementById('him-term-tabs');
    if (!tabs) return;
    tabs.innerHTML = '';
    state.termSessions.forEach(function (s) {
      var b = document.createElement('button');
      b.className = 'him-term-tab' + (state.termTab === s.id ? ' active' : '');
      b.textContent = s.label + ' · ' + baseName(s.cwd || state.workspace);
      b.onclick = function () {
        state.termTab = s.id;
        if (state.termDetent === 'collapsed') setTermDetent('split');
        renderTermTabs();
        renderTermOutput();
      };
      tabs.appendChild(b);
    });
    var add = document.createElement('button');
    add.className = 'him-term-tab';
    add.textContent = '+';
    add.onclick = function () { createTermSession(state.workspace); setTermDetent('split'); };
    tabs.appendChild(add);

    ['output', 'problems'].forEach(function (kind) {
      var b = document.createElement('button');
      b.className = 'him-term-tab' + (state.termTab === kind ? ' active' : '');
      b.textContent = kind === 'output' ? 'Output' : ('Problems (' + state.problems.length + ')');
      b.onclick = function () {
        state.termTab = kind;
        if (state.termDetent === 'collapsed') setTermDetent('split');
        renderTermTabs();
        renderTermOutput();
      };
      tabs.appendChild(b);
    });
  }

  function renderTermOutput() {
    var el = document.getElementById('him-term-output');
    if (!el) return;
    if (state.termTab === 'output') {
      el.textContent = state.outputText || 'Tap ▶ Run to execute the active file.';
    } else if (state.termTab === 'problems') {
      el.textContent = state.problems.length ? state.problems.join('\n') : 'No problems detected.';
    } else {
      var s = activeTermSession();
      el.textContent = s ? (s.text || '') : '';
    }
    el.scrollTop = el.scrollHeight;
  }

  // ------------------------------------------------------- 5. Extra-Keys Accessory Bar
  var EXTRA_KEYS = [
    { label: 'Esc', send: '\x1b' },
    { label: 'Tab', send: '\t' },
    { label: 'Ctrl', toggle: 'ctrl' },
    { label: 'Alt', toggle: 'alt' },
    { label: '/', send: '/', sub: '\\' },
    { label: '-', send: '-', sub: '~' },
    { label: '|', send: '|', sub: '$' },
    { label: '{', send: '{', sub: '[' },
    { label: '}', send: '}', sub: ']' },
    { label: '(', send: '(', sub: '<' },
    { label: ')', send: ')', sub: '>' },
    { label: '=', send: '=', sub: '$' },
    { label: '←', send: '\x1b[D' },
    { label: '↓', send: '\x1b[B' },
    { label: '↑', send: '\x1b[A' },
    { label: '→', send: '\x1b[C' },
  ];

  function buildExtraKeysBar() {
    var bar = document.createElement('div');
    bar.id = 'him-extrakeys';
    EXTRA_KEYS.forEach(function (k) {
      var b = document.createElement('button');
      b.type = 'button';
      if (k.toggle) b.setAttribute('data-toggle', k.toggle);
      b.innerHTML = esc(k.label) + (k.sub ? '<span class="ek-sub">' + esc(k.sub) + '</span>' : '');

      var startY = 0;
      b.addEventListener('touchstart', function (e) { startY = e.touches[0].clientY; }, { passive: true });
      b.addEventListener('touchend', function (e) {
        var dy = e.changedTouches[0].clientY - startY;
        if (k.sub && dy < -18) {
          e.preventDefault();
          sendExtraKey(k.sub);
        }
      });

      b.addEventListener('click', function () {
        if (k.toggle === 'ctrl') {
          state.stickyCtrl = !state.stickyCtrl;
          syncExtraKeyStates();
          return;
        }
        if (k.toggle === 'alt') {
          state.stickyAlt = !state.stickyAlt;
          syncExtraKeyStates();
          return;
        }
        sendExtraKey(k.send);
      });
      bar.appendChild(b);
    });
    document.body.appendChild(bar);
  }

  function syncExtraKeyStates() {
    var c = document.querySelector('#him-extrakeys [data-toggle="ctrl"]');
    var a = document.querySelector('#him-extrakeys [data-toggle="alt"]');
    if (c) c.classList.toggle('sticky-on', state.stickyCtrl);
    if (a) a.classList.toggle('sticky-on', state.stickyAlt);
  }

  function sendExtraKey(seq) {
    var payload = seq;
    if (state.stickyAlt) {
      payload = '\x1b' + payload;
      state.stickyAlt = false;
      syncExtraKeyStates();
    }
    var termInput = document.getElementById('him-term-input');
    if (document.activeElement === termInput && state.termTab !== 'output' && state.termTab !== 'problems') {
      var s = activeTermSession();
      if (s && him && him.pty) him.pty.input(s.id, payload);
      return;
    }
    var active = document.activeElement;
    if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
      var start = active.selectionStart || 0;
      var end = active.selectionEnd || 0;
      if (payload.length === 1 && payload >= ' ') {
        active.value = active.value.slice(0, start) + payload + active.value.slice(end);
        active.selectionStart = active.selectionEnd = start + 1;
        active.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  }

  // ------------------------------------------------------- 6. Keyboard Tracking
  function bindKeyboardTracking() {
    if (!window.visualViewport) return;
    function update() {
      var diff = Math.max(0, window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop);
      var kbdOpen = diff > 100;
      document.documentElement.style.setProperty('--him-kbd-offset', (kbdOpen ? diff : 0) + 'px');
      html.classList.toggle('him-kbd-active', kbdOpen);
    }
    window.visualViewport.addEventListener('resize', update);
    window.visualViewport.addEventListener('scroll', update);
  }

  // ------------------------------------------------------- 7. Edge Swipe Drawer
  function bindEdgeSwipe() {
    var edgeStartX = null;
    var edgeStartY = null;
    document.addEventListener('touchstart', function (e) {
      var t = e.touches[0];
      if (t.clientX <= 24) {
        edgeStartX = t.clientX;
        edgeStartY = t.clientY;
      } else {
        edgeStartX = null;
      }
    }, { passive: true });
    document.addEventListener('touchend', function (e) {
      if (edgeStartX === null) return;
      var t = e.changedTouches[0];
      var dx = t.clientX - edgeStartX;
      var dy = Math.abs(t.clientY - edgeStartY);
      edgeStartX = null;
      if (dx > 56 && dy < 60) {
        closeAllOverlays();
        html.classList.add('him-nav-open');
        renderDrawerBody();
      }
    }, { passive: true });
  }

  // ------------------------------------------------------- 8. Floating Selection Bar & Pinch Zoom
  function buildSelectionBar() {
    var bar = document.createElement('div');
    bar.id = 'him-sel-bar';
    bar.innerHTML =
      '<button id="him-sel-copy">Copy</button>' +
      '<button id="him-sel-paste">Paste</button>' +
      '<button id="him-sel-ask" class="accent">Ask Agent</button>' +
      '<button id="him-sel-fmt">Format</button>';
    document.body.appendChild(bar);

    document.addEventListener('selectionchange', function () {
      var sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        bar.classList.remove('visible');
        return;
      }
      try {
        var rect = sel.getRangeAt(0).getBoundingClientRect();
        bar.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 260)) + 'px';
        bar.style.top = Math.max(52, rect.top - 44) + 'px';
        bar.classList.add('visible');
      } catch (e) {
        bar.classList.remove('visible');
      }
    });

    document.getElementById('him-sel-copy').onclick = function () {
      var txt = window.getSelection().toString();
      if (him && him.clipboard) him.clipboard.writeText(txt);
      bar.classList.remove('visible');
      toast('Copied');
    };
    document.getElementById('him-sel-paste').onclick = function () {
      if (him && him.clipboard) {
        him.clipboard.readText().then(function (txt) { sendExtraKey(txt); });
      }
      bar.classList.remove('visible');
    };
    document.getElementById('him-sel-ask').onclick = function () {
      var txt = window.getSelection().toString();
      bar.classList.remove('visible');
      switchMode('agent');
      if (him && him.clipboard) him.clipboard.writeText(txt);
      toast('Selection copied — paste in Agent chat');
    };
    document.getElementById('him-sel-fmt').onclick = function () {
      bar.classList.remove('visible');
      toast('Format triggered');
    };
  }

  function bindPinchZoom() {
    var startDist = 0;
    document.addEventListener('touchstart', function (e) {
      if (e.touches.length === 2) {
        startDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      }
    }, { passive: true });
    document.addEventListener('touchmove', function (e) {
      if (e.touches.length === 2 && startDist > 0) {
        var dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        var delta = dist - startDist;
        if (Math.abs(delta) > 22) {
          state.editorFontSize = Math.max(10, Math.min(24, state.editorFontSize + (delta > 0 ? 1 : -1)));
          var termOut = document.getElementById('him-term-output');
          if (termOut) termOut.style.fontSize = state.editorFontSize + 'px';
          startDist = dist;
        }
      }
    }, { passive: true });
  }

  function syncTheme() {
    try {
      var candidates = [
        document.querySelector('#root > div'),
        document.querySelector('main > div'),
        document.querySelector('main'),
        document.querySelector('header.app-drag'),
        document.body,
        html,
      ];
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (!el) continue;
        var bg = window.getComputedStyle(el).backgroundColor || '';
        var m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
        if (!m) continue;
        var alpha = m[4] === undefined ? 1 : Number(m[4]);
        if (alpha < 0.2) continue;
        var lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
        html.classList.toggle('him-light', lum > 150);
        return;
      }
      // Fallback: inspect saved theme preference
      if (him && him.config && him.config.get) {
        him.config.get().then(function (cfg) {
          var t = String((cfg && cfg.prefs && cfg.prefs.theme) || '').toLowerCase();
          if (t === 'light' || t === 'paper' || t === 'day' || t === 'alabaster') {
            html.classList.add('him-light');
          } else if (t) {
            html.classList.remove('him-light');
          }
        }).catch(function () {});
      }
    } catch (e) {
      /* ignore */
    }
  }

  function syncFromRenderer() {
    var scheduled = false;
    var observer = new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () {
        scheduled = false;
        syncTheme();
        var main = document.querySelector('main');
        if (!main) return;
        var active = main.querySelector(':scope > div[aria-hidden="false"]');
        if (active && active.firstElementChild) {
          var isAgent = active.firstElementChild.firstElementChild && active.firstElementChild.firstElementChild.tagName === 'ASIDE';
          var isIde = Boolean(active.firstElementChild.querySelector(':scope > div.w-16'));
          html.classList.toggle('him-mode-agent', isAgent);
          html.classList.toggle('him-mode-ide', isIde);
          if (isAgent || isIde) {
            document.getElementById('him-mode-agent').classList.toggle('active', isAgent);
            document.getElementById('him-mode-editor').classList.toggle('active', isIde);
          }
        }
      });
    });
    document.addEventListener('click', function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;

      // Auto-close Agent sessions drawer when picking a session, creating a new agent, or opening model settings
      if (html.classList.contains('him-drawer-open')) {
        var agentAside = target.closest('main > div > div.flex.h-full > aside:first-child');
        if (agentAside) {
          var clickedBtn = target.closest('button');
          if (clickedBtn) {
            var txt = (clickedBtn.textContent || '').trim().toLowerCase();
            if (txt.indexOf('new agent') >= 0 || txt.indexOf('model') >= 0 || target.closest('.thin-scrollbar')) {
              setTimeout(function () { html.classList.remove('him-drawer-open'); }, 140);
            }
          }
        }
      }

      // Auto-close Explorer drawer when tapping a file row
      if (html.classList.contains('him-explorer-open')) {
        var expAside = target.closest('main > div > div.flex.h-full > div.w-16 + aside');
        if (expAside) {
          var row = target.closest('[role="button"]');
          if (row && !row.querySelector('svg.lucide-chevron-right, svg.lucide-chevron-down')) {
            setTimeout(function () { html.classList.remove('him-explorer-open'); }, 140);
          }
        }
      }
    });

    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-hidden', 'class', 'data-theme'] });
    observer.observe(html, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    setTimeout(syncTheme, 200);
    setTimeout(syncTheme, 900);
  }
})();

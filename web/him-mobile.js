/*
 * HIM+ UDE — Android bridge
 * ---------------------------------------------------------------------------
 * The desktop app gets `window.him` from Electron's preload script. On Android
 * there is no Electron main process, so this file implements the same
 * HimApi contract (shared/types.ts) on top of HimNative (a WebView JS
 * interface, see HimNative.java) plus browser storage.
 *
 * Implemented for real on-device:
 *   config, fs (inside /him/workspace and /him/attachments), search, chats,
 *   attachments, llm (streaming SSE through native HTTP, so provider CORS does
 *   not apply), web.fetch, dialog, clipboard, app, window.
 *
 * Desktop-only capabilities (shell, PTY terminal, git, LSP, MCP, ACP, Copilot,
 * notebooks, debugger, C/C++ toolchains, CLI agents, FIM, checkpoints) answer
 * with shape-correct "unavailable" results so the UI stays coherent and the
 * agent loop keeps working with the file tools.
 *
 * When window.HimNative is absent (opening the bundle in a desktop browser)
 * a small web fallback backs the same API with localStorage + fetch, which is
 * how the mobile layout is previewed.
 */
(function () {
  'use strict';
  if (window.him) return;

  var IS_NATIVE = typeof window.HimNative !== 'undefined' && window.HimNative !== null;
  var N = IS_NATIVE ? window.HimNative : createWebFallback();

  var APP_ROOT = '/him';
  var DEFAULT_WORKSPACE = '/him/workspace';
  var ATTACHMENTS_DIR = '/him/attachments';
  var CONFIG_KEY = 'him.config';
  var CHAT_PREFIX = 'him.chat.';
  var VERSION = '0.0.4-alpha';

  // ---------------------------------------------------------------- utilities

  function uid(prefix) {
    return (
      prefix +
      '_' +
      Date.now().toString(36) +
      Math.random().toString(36).slice(2, 10)
    );
  }

  function nc(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    var raw = N[name].apply(N, args);
    if (raw === undefined || raw === null) return { ok: true };
    var res = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (res && res.ok === false) throw new Error(res.error || 'Native call failed: ' + name);
    return res;
  }

  function toPosix(input) {
    return String(input == null ? '' : input).replace(/\\/g, '/');
  }

  /** Same normalization as src/lib/paths.ts so guards behave identically. */
  function normalizeAbsolute(input) {
    var posix = toPosix(input);
    var drive = /^([a-zA-Z]:)\//.exec(posix);
    var prefix = '';
    var rest = posix;
    if (drive) {
      prefix = drive[1].toUpperCase();
      rest = posix.slice(drive[0].length);
    } else if (posix.indexOf('//') === 0) {
      prefix = '//';
      rest = posix.slice(2);
    } else if (posix.charAt(0) === '/') {
      prefix = '/';
      rest = posix.slice(1);
    }
    var parts = rest.split('/');
    var stack = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') {
        if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
        else if (!prefix) stack.push('..');
        continue;
      }
      stack.push(part);
    }
    var joined = stack.join('/');
    if (prefix === '/') return ('/' + joined).replace(/\/+$/, '') || '/';
    if (prefix === '//') return '//' + joined;
    if (prefix) return prefix + '/' + joined;
    return joined || '.';
  }

  function dirname(p) {
    var s = toPosix(p).replace(/\/+$/, '');
    var idx = s.lastIndexOf('/');
    if (idx <= 0) return '/';
    return s.slice(0, idx);
  }

  function basename(p) {
    var s = toPosix(p).replace(/\/+$/, '');
    var idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function extname(p) {
    var name = basename(p);
    var idx = name.lastIndexOf('.');
    return idx > 0 ? name.slice(idx + 1).toLowerCase() : '';
  }

  // ------------------------------------------------------- workspace guard

  var guardRoot = null;
  var guardRestrict = true;

  function guarded(target) {
    if (typeof target !== 'string' || !target.trim()) throw new Error('Path is required.');
    var resolved = normalizeAbsolute(target);
    if (!guardRestrict || !guardRoot) return resolved;
    var rootLower = guardRoot.toLowerCase();
    var candidateLower = resolved.toLowerCase();
    if (candidateLower !== rootLower && candidateLower.indexOf(rootLower + '/') !== 0) {
      throw new Error(
        'Access outside the workspace is blocked: ' +
          resolved +
          '. Open that folder as the workspace, or disable "Restrict file access" in Settings.',
      );
    }
    return resolved;
  }

  // --------------------------------------------------------- event plumbing

  var listeners = {};
  function on(channel, fn) {
    if (!listeners[channel]) listeners[channel] = new Set();
    listeners[channel].add(fn);
    return function () {
      if (listeners[channel]) listeners[channel].delete(fn);
    };
  }
  function emitLocal(channel, payload) {
    var set = listeners[channel];
    if (!set) return;
    set.forEach(function (fn) {
      try {
        fn(payload);
      } catch (error) {
        console.error('[him] listener failed on ' + channel, error);
      }
    });
  }

  var pendingHttp = new Map();
  var pendingConfirm = new Map();
  var pendingFolder = new Map();
  var pendingGitClone = new Map();
  var pendingCopilot = new Map();
  var copilotListeners = new Set();
  var pendingBootstrap = new Map();

  window.__himNativeEmit = function (json) {
    var e;
    try {
      e = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (error) {
      return;
    }
    if (!e || !e.kind) return;
    if (e.kind === 'http') {
      var pending = pendingHttp.get(e.id);
      if (!pending) return;
      pendingHttp.delete(e.id);
      if (e.error) pending.reject(new Error(e.error));
      else pending.resolve({ status: e.status, headers: e.headers || {}, body: e.body || '' });
      return;
    }
    if (e.kind === 'confirm') {
      var confirmCb = pendingConfirm.get(e.id);
      pendingConfirm.delete(e.id);
      if (confirmCb) confirmCb(Boolean(e.result));
      return;
    }
    if (e.kind === 'folder') {
      var folderCb = pendingFolder.get(e.id);
      pendingFolder.delete(e.id);
      if (folderCb) folderCb(e.path || null);
      return;
    }
    if (e.kind === 'stream') {
      handleStreamEvent(e);
      return;
    }
    if (e.kind === 'exec') {
      handleExecEvent(e);
      return;
    }
    if (e.kind === 'pty') {
      if (e.type === 'data') emitPty(e.id, e.data || '');
      else if (e.type === 'exit') emitLocal('pty:exit', e);
      return;
    }
    if (e.kind === 'fsWatch') {
      emitLocal('fs:watch', e);
      return;
    }
    if (e.kind === 'storageStatus') {
      emitLocal('storage:status', e);
      return;
    }
    if (e.kind === 'copilot') {
      if (e.type === 'status' && e.status) {
        copilotListeners.forEach(function (fn) {
          try {
            fn(e.status);
          } catch (error) {
            console.error('[him] copilot status listener failed', error);
          }
        });
      } else if (e.requestId && pendingCopilot.has(e.requestId)) {
        var cpResolve = pendingCopilot.get(e.requestId);
        pendingCopilot.delete(e.requestId);
        cpResolve(e.result);
      }
      return;
    }
    if (e.kind === 'gitClone') {
      var cloneEntry = pendingGitClone.get(e.id);
      if (e.type === 'chunk') {
        if (cloneEntry && cloneEntry.onOutput) cloneEntry.onOutput(e.stream, e.chunk || '');
        emitLocal('git:clone', e);
      } else if (e.type === 'done') {
        pendingGitClone.delete(e.id);
        if (cloneEntry) {
          if (e.ok) cloneEntry.resolve(e);
          else cloneEntry.reject(new Error(e.error || 'Clone failed.'));
        }
        emitLocal('git:clone', e);
      }
      return;
    }
    if (e.kind === 'termuxBootstrap') {
      var bsEntry = pendingBootstrap.get(e.id);
      if (e.type === 'progress') {
        if (bsEntry && bsEntry.onProgress) bsEntry.onProgress(e);
        emitLocal('termux:bootstrap', e);
      } else if (e.type === 'done') {
        pendingBootstrap.delete(e.id);
        if (bsEntry) bsEntry.resolve(e);
        emitLocal('termux:bootstrap', e);
      } else if (e.type === 'error') {
        pendingBootstrap.delete(e.id);
        if (bsEntry) bsEntry.reject(new Error(e.error || 'Bootstrap failed.'));
        emitLocal('termux:bootstrap', e);
      }
    }
  };

  function nativeRequest(method, url, headers, body, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = uid('http');
      pendingHttp.set(id, { resolve: resolve, reject: reject });
      try {
        N.httpRequestAsync(id, method, url, JSON.stringify(headers || {}), body || null, timeoutMs || 30000);
      } catch (error) {
        pendingHttp.delete(id);
        reject(error);
      }
    });
  }

  function nativeConfirm(title, message, confirmLabel, danger) {
    return new Promise(function (resolve) {
      var id = uid('confirm');
      pendingConfirm.set(id, resolve);
      try {
        N.confirm(id, title || '', message || '', confirmLabel || '', Boolean(danger));
      } catch (error) {
        pendingConfirm.delete(id);
        resolve(false);
      }
    });
  }

  // ------------------------------------------------------------------ config

  function defaultCliAgents() {
    return [
      { id: 'cli-freebuff', name: 'Freebuff', command: 'freebuff', args: [], env: {}, enabled: true, preset: 'Freebuff' },
      { id: 'cli-aider', name: 'Aider', command: 'aider', args: [], env: {}, enabled: false, preset: 'Aider' },
      { id: 'cli-claude', name: 'Claude Code', command: 'claude', args: [], env: {}, enabled: false, preset: 'Claude Code' },
      { id: 'cli-codex', name: 'Codex CLI', command: 'codex', args: [], env: {}, enabled: false, preset: 'Codex CLI' },
      { id: 'cli-gemini', name: 'Gemini CLI', command: 'gemini', args: [], env: {}, enabled: false, preset: 'Gemini CLI' },
    ];
  }

  function defaultConfig() {
    return {
      version: 1,
      providers: [],
      defaults: { primary: null, fast: null, planning: null },
      prefs: {
        mode: 'agent',
        disableAgentMode: false,
        autoSaveDelayMs: 0,
        minimap: true,
        theme: 'onyx',
        keyboardSound: false,
        restrictFileAccess: true,
        matchJupyterNotebook: true,
        notebookAutoWrangle: true,
      },
      fim: { enabled: false, mode: 'chat', model: null },
      copilot: { enabled: false },
      acpAgents: [],
      cliAgents: defaultCliAgents(),
      lastWorkspace: null,
    };
  }

  function normalizeConfig(raw) {
    var fallback = defaultConfig();
    if (!raw || typeof raw !== 'object') return fallback;
    var prefs = Object.assign({}, fallback.prefs, raw.prefs || {});
    var defaults = Object.assign({}, fallback.defaults, raw.defaults || {});
    return {
      version: 1,
      providers: Array.isArray(raw.providers) ? raw.providers : [],
      defaults: defaults,
      prefs: prefs,
      fim: Object.assign({}, fallback.fim, raw.fim || {}),
      copilot: Object.assign({}, fallback.copilot, raw.copilot || {}),
      acpAgents: Array.isArray(raw.acpAgents) ? raw.acpAgents : [],
      cliAgents: Array.isArray(raw.cliAgents) && raw.cliAgents.length ? raw.cliAgents : fallback.cliAgents,
      lastWorkspace: typeof raw.lastWorkspace === 'string' ? raw.lastWorkspace : null,
    };
  }

  function readConfig() {
    try {
      var raw = localStorage.getItem(CONFIG_KEY);
      return normalizeConfig(raw ? JSON.parse(raw) : null);
    } catch (error) {
      return defaultConfig();
    }
  }

  // ---------------------------------------------------------------- file API

  var fs = {
    readDir: function (dirPath) {
      var dir = guarded(dirPath);
      var res = nc('fsReadDir', dir);
      return res.entries.map(function (entry) {
        return {
          name: entry.name,
          path: dir === '/' ? '/' + entry.name : dir + '/' + entry.name,
          isDirectory: entry.isDirectory,
          size: entry.size,
        };
      });
    },
    readFile: function (filePath) {
      var file = guarded(filePath);
      var res = nc('fsReadFile', file);
      return { path: file, content: res.content, size: res.size, binary: res.binary };
    },
    readImage: function (filePath) {
      var file = guarded(filePath);
      var mime = IMAGE_MIME[extname(file)];
      if (!mime) throw new Error('"' + file + '" is not a supported image file.');
      var res = nc('fsReadBase64', file, true);
      return 'data:' + mime + ';base64,' + res.base64;
    },
    readBinary: function (filePath) {
      var file = guarded(filePath);
      var res = nc('fsReadBase64', file, false);
      return base64ToBytes(res.base64);
    },
    writeFile: function (filePath, content) {
      var file = guarded(filePath);
      if (typeof content !== 'string') throw new Error('File content must be a string.');
      nc('fsWriteFile', file, content);
    },
    create: function (target, kind) {
      var file = guarded(target);
      nc('fsCreate', file, kind === 'directory' ? 'directory' : 'file');
    },
    rename: function (oldPath, newPath) {
      var from = guarded(oldPath);
      var to = guarded(newPath);
      if (nc('fsExists', to).exists) throw new Error('"' + to + '" already exists.');
      nc('fsRename', from, to);
    },
    copy: function (sourcePath, targetDir) {
      var from = guarded(sourcePath);
      var destDir = guarded(targetDir);
      return nc('fsCopy', from, destDir).path;
    },
    duplicate: function (sourcePath) {
      var from = guarded(sourcePath);
      if (N.fsDuplicate) return nc('fsDuplicate', from).path;
      return nc('fsCopy', from, dirname(from)).path;
    },
    stat: function (target) {
      var file = guarded(target);
      return nc('fsStat', file);
    },
    trash: function (target) {
      nc('fsTrash', guarded(target));
    },
    delete: function (target) {
      nc('fsTrash', guarded(target));
    },
    listDir: function (dirPath) {
      return fs.readDir(dirPath);
    },
    createFile: function (target) {
      return fs.create(target, 'file');
    },
    createDir: function (target) {
      return fs.create(target, 'directory');
    },
    watchDir: function (root, cb) {
      if (N.fsWatchStart) nc('fsWatchStart', guarded(root));
      return on('fs:watch', function (ev) {
        if (!cb) return;
        cb(ev);
      });
    },
    exists: function (target) {
      var file = guarded(target);
      return Boolean(nc('fsExists', file).exists);
    },
    listFiles: function (root, limit) {
      var dir = guarded(root);
      return nc('fsListFiles', dir, limit || 4000).files;
    },
    setWorkspaceAccess: function (root, restrict) {
      guardRoot = root ? normalizeAbsolute(root) : null;
      guardRestrict = restrict !== false;
    },
  };

  var IMAGE_MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    svg: 'image/svg+xml',
  };

  var EXT_FOR_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'image/bmp': 'bmp',
  };

  var MIME_FOR_EXT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    bmp: 'image/bmp',
  };

  function base64ToBytes(b64) {
    var binary = atob(b64 || '');
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bytesToBase64(bytes) {
    var binary = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function dataUrlByteLength(b64) {
    var clean = (b64 || '').replace(/\s+/g, '');
    var padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.floor((clean.length * 3) / 4) - padding;
  }

  // ------------------------------------------------------------------ search

  var SEARCH_IGNORED_DIRS = {
    '.git': 1, node_modules: 1, dist: 1, 'dist-electron': 1, build: 1, out: 1, '.next': 1,
    '.nuxt': 1, '.turbo': 1, '.cache': 1, '.venv': 1, venv: 1, __pycache__: 1, coverage: 1,
    '.idea': 1, '.him-worktrees': 1, '.npm-cache': 1, '.electron-cache': 1, '.yarn': 1,
    '.pnpm-store': 1,
  };
  var MAX_SEARCH_FILE_BYTES = 1024 * 1024;
  var REPLACE_MATCH_LIMIT = 2000;

  function buildMatcher(options) {
    var raw = String((options && options.query) || '');
    if (!raw) throw new Error('Search query is required.');
    var source = options.regex ? raw : raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(source, options.caseSensitive ? 'g' : 'gi');
  }

  function scanWorkspace(root, matcher, maxResults) {
    var matches = [];
    var filesScanned = 0;
    var truncated = false;
    var relFiles = nc('fsListFiles', root, 5000).files;
    for (var f = 0; f < relFiles.length && !truncated; f++) {
      var abs = root === '/' ? '/' + relFiles[f] : root + '/' + relFiles[f];
      var fileRes;
      try {
        fileRes = nc('fsReadFile', abs);
      } catch (error) {
        continue;
      }
      if (fileRes.binary || fileRes.size > MAX_SEARCH_FILE_BYTES) continue;
      filesScanned += 1;
      var lines = fileRes.content.split(/\r?\n/);
      for (var i = 0; i < lines.length; i++) {
        matcher.lastIndex = 0;
        var match = matcher.exec(lines[i]);
        if (!match) continue;
        matches.push({
          path: abs,
          line: i + 1,
          column: (match.index || 0) + 1,
          preview: lines[i].slice(0, 320),
        });
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
      }
    }
    return { matches: matches, truncated: truncated, filesScanned: filesScanned };
  }

  var search = {
    run: function (root, options) {
      var started = Date.now();
      var dir = guarded(root);
      var matcher = buildMatcher(options || {});
      var maxResults = Math.max(1, Math.min(Number(options && options.maxResults) || 200, 1000));
      var scan = scanWorkspace(dir, matcher, maxResults);
      return {
        matches: scan.matches,
        truncated: scan.truncated,
        filesScanned: scan.filesScanned,
        elapsedMs: Date.now() - started,
      };
    },
    replace: function (root, options) {
      var dir = guarded(root);
      var matcher = buildMatcher(options || {});
      var scan = scanWorkspace(dir, matcher, REPLACE_MATCH_LIMIT);
      if (scan.truncated) {
        throw new Error('Replace matched too many results and was stopped before changing any file.');
      }
      var seen = {};
      var changedPaths = [];
      var filesChanged = 0;
      var replacements = 0;
      for (var i = 0; i < scan.matches.length; i++) {
        var abs = scan.matches[i].path;
        if (seen[abs]) continue;
        seen[abs] = true;
        var fileRes;
        try {
          fileRes = nc('fsReadFile', abs);
        } catch (error) {
          continue;
        }
        if (fileRes.binary) continue;
        var text = fileRes.content;
        var pattern = new RegExp(matcher.source, matcher.flags);
        var count = 0;
        var replaced = text.replace(pattern, function () {
          count += 1;
          return options.replace == null ? '' : String(options.replace);
        });
        if (count === 0 || replaced === text) continue;
        nc('fsWriteFile', abs, replaced);
        filesChanged += 1;
        replacements += count;
        changedPaths.push(abs);
      }
      return { filesChanged: filesChanged, replacements: replacements, changedPaths: changedPaths };
    },
  };

  // ------------------------------------------------------------------- chats

  function chatKeys() {
    var keys = [];
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (key && key.indexOf(CHAT_PREFIX) === 0) keys.push(key);
    }
    return keys;
  }

  function readConversation(id) {
    try {
      var raw = localStorage.getItem(CHAT_PREFIX + id);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function toRecord(conv) {
    return {
      id: conv.id,
      title: conv.title,
      workspaceRoot: conv.workspaceRoot,
      backend: conv.backend || 'him',
      status: conv.status,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
      messageCount: Array.isArray(conv.messages) ? conv.messages.length : 0,
      data: conv.data,
    };
  }

  function allConversations() {
    return chatKeys()
      .map(function (key) {
        return readConversation(key.slice(CHAT_PREFIX.length));
      })
      .filter(Boolean);
  }

  function snippetAround(content, query) {
    var text = String(content || '').replace(/\s+/g, ' ').trim();
    var idx = text.toLowerCase().indexOf(query.toLowerCase());
    if (idx < 0) return text.slice(0, 120);
    var start = Math.max(0, idx - 40);
    var end = Math.min(text.length, idx + query.length + 80);
    return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
  }

  var chats = {
    saveSession: function (snapshot) {
      var conv = {
        id: snapshot.id,
        title: snapshot.title,
        workspaceRoot: snapshot.workspaceRoot,
        backend: snapshot.backend || 'him',
        status: snapshot.status,
        createdAt: snapshot.createdAt,
        updatedAt: snapshot.updatedAt,
        data: snapshot.data,
        messages: Array.isArray(snapshot.messages) ? snapshot.messages : [],
      };
      localStorage.setItem(CHAT_PREFIX + conv.id, JSON.stringify(conv));
    },
    deleteSession: function (id) {
      localStorage.removeItem(CHAT_PREFIX + id);
    },
    listSessions: function () {
      return allConversations()
        .map(toRecord)
        .sort(function (a, b) {
          return b.updatedAt - a.updatedAt;
        });
    },
    search: function (query, limit) {
      var needle = String(query || '').trim().toLowerCase();
      if (!needle) return [];
      var hits = [];
      var convs = allConversations();
      for (var c = 0; c < convs.length; c++) {
        var conv = convs[c];
        var messages = Array.isArray(conv.messages) ? conv.messages : [];
        for (var m = 0; m < messages.length; m++) {
          var msg = messages[m];
          if (String(msg.content || '').toLowerCase().indexOf(needle) < 0) continue;
          hits.push({
            conversationId: conv.id,
            title: conv.title,
            messageId: msg.id,
            role: msg.role,
            snippet: snippetAround(msg.content, needle),
            createdAt: msg.createdAt || conv.createdAt,
          });
        }
      }
      hits.sort(function (a, b) {
        return b.createdAt - a.createdAt;
      });
      return hits.slice(0, limit || 20);
    },
    get: function (id) {
      var conv = readConversation(id);
      if (!conv) return null;
      return Object.assign(toRecord(conv), { messages: Array.isArray(conv.messages) ? conv.messages : [] });
    },
    path: function () {
      return '/him/chats.db';
    },
    reveal: function () {},
  };

  // -------------------------------------------------------------- attachments

  var attachments = {
    save: function (dataUrl, name) {
      var match = /^data:([a-zA-Z0-9.+/~-]+);base64,(.*)$/s.exec(String(dataUrl || ''));
      if (!match) throw new Error('Attachment must be a base64 data URL.');
      var mime = match[1].toLowerCase();
      var ext = EXT_FOR_MIME[mime];
      if (!ext) throw new Error('Unsupported attachment type: ' + mime);
      var b64 = match[2];
      var size = dataUrlByteLength(b64);
      if (size === 0) throw new Error('Attachment is empty.');
      if (size > 20 * 1024 * 1024) {
        throw new Error('Attachment is too large (' + (size / 1024 / 1024).toFixed(1) + ' MB). The limit is 20 MB.');
      }
      var base = String(name || 'attachment')
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
        .replace(/^[.\s-]+|[.\s-]+$/g, '')
        .slice(0, 80);
      var stem = base.replace(/\.[a-zA-Z0-9]+$/, '') || 'attachment';
      var fileName = stem + '.' + ext;
      var id = Math.random().toString(36).slice(2, 10);
      var stored = Date.now().toString(36) + '-' + id + '-' + fileName;
      var target = ATTACHMENTS_DIR + '/' + stored;
      nc('fsWriteBase64', target, b64);
      return { path: target, name: fileName, mime: mime, size: size };
    },
    read: function (filePath) {
      if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('Attachment path is required.');
      var resolved = normalizeAbsolute(filePath);
      if (resolved.indexOf(ATTACHMENTS_DIR + '/') !== 0) {
        throw new Error('Refusing to read a file outside the attachment store.');
      }
      var mime = MIME_FOR_EXT[extname(resolved)];
      if (!mime) throw new Error('Unsupported attachment type.');
      var res = nc('fsReadBase64', resolved, true);
      return 'data:' + mime + ';base64,' + res.base64;
    },
    importPaths: function (paths) {
      var results = [];
      var list = Array.isArray(paths) ? paths : [];
      for (var i = 0; i < list.length; i++) {
        var p = list[i];
        try {
          var file = guarded(p);
          if (!IMAGE_MIME[extname(file)]) continue;
          var res = nc('fsReadBase64', file, true);
          var dataUrl = 'data:' + IMAGE_MIME[extname(file)] + ';base64,' + res.base64;
          results.push(attachments.save(dataUrl, basename(file)));
        } catch (error) {
          console.warn('[him] could not import attachment', p, error);
        }
      }
      return results;
    },
  };

  // --------------------------------------------------------------- web.fetch

  function decodeEntities(text) {
    return String(text || '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#x([0-9a-f]+);/gi, function (_, hex) {
        return String.fromCodePoint(parseInt(hex, 16));
      })
      .replace(/&#(\d+);/g, function (_, dec) {
        return String.fromCodePoint(parseInt(dec, 10));
      });
  }

  function htmlToText(html) {
    var raw = String(html || '');
    var titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
    var title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
    var body = raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|table|ul|ol|pre|blockquote|dd|dt)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
    body = decodeEntities(body)
      .replace(/\r/g, '')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { title: title, text: body };
  }

  var web = {
    fetch: function (rawUrl) {
      var url;
      try {
        url = new URL(String(rawUrl || '').trim());
      } catch (error) {
        throw new Error('The URL is not valid.');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Only http(s) URLs can be fetched.');
      }
      if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed.');
      return nativeRequest(
        'GET',
        url.toString(),
        {
          'User-Agent': 'Mozilla/5.0 (Linux; Android) HIM+/0.1 (+local AI IDE)',
          Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
        },
        null,
        20000,
      ).then(function (res) {
        var contentType = String(res.headers['content-type'] || '').toLowerCase();
        var body = res.body || '';
        var truncated = false;
        if (body.length > 3 * 1024 * 1024) {
          body = body.slice(0, 3 * 1024 * 1024);
          truncated = true;
        }
        var extracted = htmlToText(body);
        var text = extracted.text;
        if (text.length > 60000) {
          text = text.slice(0, 60000);
          truncated = true;
        }
        return {
          url: url.toString(),
          status: res.status,
          ok: res.status >= 200 && res.status < 300,
          contentType: contentType,
          title: extracted.title,
          text: text,
          truncated: truncated,
        };
      });
    },
  };

  // --------------------------------------------------------------------- llm

  var llmListeners = new Set();
  var llmStreams = new Map();
  var MAX_CHAT_ATTEMPTS = 3;
  var RETRY_DELAYS_MS = [800, 2000];
  var MAX_RETRY_AFTER_MS = 15000;
  var HEADER_TIMEOUT_MS = 120000;
  var STREAM_IDLE_TIMEOUT_MS = 90000;
  var IDLE_TIMEOUT_MESSAGE = 'The provider stopped streaming for more than 90 seconds.';
  var HEADER_TIMEOUT_MESSAGE = 'The provider did not respond within 120 seconds.';
  var RETRYABLE_HTTP_STATUSES = { 408: 1, 409: 1, 425: 1, 429: 1, 500: 1, 502: 1, 503: 1, 504: 1 };
  var TRANSIENT_NETWORK_PATTERN = /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|Failed to connect|Connection reset|Software caused connection abort|unexpected end of stream|broken pipe|Stream closed|Connection closed|timeout|timed out|Unable to resolve host|No address associated/i;

  function emitLlm(event) {
    llmListeners.forEach(function (fn) {
      try {
        fn(event);
      } catch (error) {
        console.error('[him] llm listener failed', error);
      }
    });
  }

  function trimBase(baseUrl) {
    var trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) throw new Error('Provider base URL is empty.');
    var url;
    try {
      url = new URL(trimmed);
    } catch (error) {
      throw new Error('Invalid provider base URL: ' + trimmed);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Provider base URL must use http or https.');
    }
    return trimmed;
  }

  function llmEndpoint(baseUrl, kind) {
    var url = new URL(trimBase(baseUrl));
    var path = url.pathname.replace(/\/+$/, '');
    if (kind === 'models') {
      if (path.endsWith('/chat/completions')) {
        url.pathname = path.slice(0, -'/chat/completions'.length) + '/models';
      } else if (path.endsWith('/completions')) {
        url.pathname = path.slice(0, -'/completions'.length) + '/models';
      } else {
        url.pathname = path.endsWith('/models') ? path : path + '/models';
      }
    } else if (path.endsWith('/chat/completions')) {
      url.pathname = path;
    } else if (path.endsWith('/completions')) {
      url.pathname = path.slice(0, -'/completions'.length) + '/chat/completions';
    } else {
      url.pathname = path + '/chat/completions';
    }
    return url.toString();
  }

  function buildHeaders(apiKey, custom, accept) {
    var headers = { 'Content-Type': 'application/json', Accept: accept };
    if (apiKey && String(apiKey).trim()) headers.Authorization = 'Bearer ' + String(apiKey).trim();
    var source = custom || {};
    Object.keys(source).forEach(function (key) {
      var value = source[key];
      if (!key.trim() || !value || typeof value !== 'string') return;
      if (key.toLowerCase() === 'authorization') {
        headers.Authorization = value;
        return;
      }
      headers[key] = value;
    });
    return headers;
  }

  function textOf(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value
        .map(function (part) {
          if (typeof part === 'string') return part;
          if (part && typeof part.text === 'string') return part.text;
          if (part && typeof part.content === 'string') return part.content;
          return '';
        })
        .join('');
    }
    return '';
  }

  function normalizeUsage(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    var promptTokens = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : typeof raw.promptTokens === 'number' ? raw.promptTokens : undefined;
    var completionTokens = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : typeof raw.completionTokens === 'number' ? raw.completionTokens : undefined;
    var totalTokens = typeof raw.total_tokens === 'number' ? raw.total_tokens : typeof raw.totalTokens === 'number' ? raw.totalTokens : undefined;
    var cost = typeof raw.cost === 'number' ? raw.cost : typeof raw.total_cost === 'number' ? raw.total_cost : undefined;
    if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined && cost === undefined) return undefined;
    return { promptTokens: promptTokens, completionTokens: completionTokens, totalTokens: totalTokens, cost: cost };
  }

  function extractToolDeltas(delta) {
    var result = [];
    if (delta && Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach(function (call, index) {
        if (!call || typeof call !== 'object') return;
        var entry = { index: typeof call.index === 'number' ? call.index : index };
        if (typeof call.id === 'string' && call.id) entry.id = call.id;
        if (call.function && typeof call.function === 'object') {
          if (typeof call.function.name === 'string' && call.function.name) entry.name = call.function.name;
          if (typeof call.function.arguments === 'string') entry.arguments = call.function.arguments;
          else if (call.function.arguments && typeof call.function.arguments === 'object') {
            entry.arguments = JSON.stringify(call.function.arguments);
          }
        }
        result.push(entry);
      });
    } else if (delta && delta.function_call && typeof delta.function_call === 'object') {
      var legacy = { index: 0 };
      if (typeof delta.function_call.name === 'string') legacy.name = delta.function_call.name;
      if (typeof delta.function_call.arguments === 'string') legacy.arguments = delta.function_call.arguments;
      result.push(legacy);
    }
    return result.length ? result : undefined;
  }

  function supportsStreamUsageOption(baseUrl) {
    return /openai\.com|openrouter\.ai|deepseek\.com|groq\.com|together\.xyz|fireworks\.ai/i.test(baseUrl);
  }

  function supportsPromptCacheControl(baseUrl) {
    return /openrouter\.ai|anthropic\.com/i.test(baseUrl);
  }

  function prepareMessagesForRequest(messages, baseUrl) {
    if (!supportsPromptCacheControl(baseUrl) || !messages.length) return messages;
    return messages.map(function (msg, idx) {
      if (idx === 0 && msg.role === 'system' && typeof msg.content === 'string' && msg.content.length > 1024) {
        return Object.assign({}, msg, { content: [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }] });
      }
      return msg;
    });
  }

  function parseRetryAfterMs(raw) {
    if (!raw) return null;
    var value = String(raw).trim();
    if (!value) return null;
    var seconds = Number(value);
    if (isFinite(seconds)) {
      if (seconds <= 0) return null;
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
    var date = Date.parse(value);
    if (isNaN(date)) return null;
    var delta = date - Date.now();
    if (delta <= 0) return null;
    return Math.min(delta, MAX_RETRY_AFTER_MS);
  }

  function llmFetchModels(input) {
    var url;
    try {
      url = llmEndpoint(input.baseUrl, 'models');
    } catch (error) {
      return Promise.reject(error);
    }
    return nativeRequest('GET', url, buildHeaders(input.apiKey, input.headers, 'application/json'), null, 30000)
      .then(
        function (res) {
          var text = res.body || '';
          if (res.status < 200 || res.status >= 300) {
            throw new Error(
              'Model discovery failed (HTTP ' + res.status + '): ' + (text.trim().slice(0, 300) || 'empty response'),
            );
          }
          var json;
          try {
            json = JSON.parse(text);
          } catch (error) {
            throw new Error('Model discovery returned a non-JSON response.');
          }
          if (json && json.error) {
            var message = typeof json.error === 'string' ? json.error : (json.error && json.error.message) || 'unknown error';
            throw new Error('Provider returned an error: ' + message);
          }
          var rawItems = Array.isArray(json && json.data)
            ? json.data
            : Array.isArray(json && json.models)
              ? json.models
              : Array.isArray(json)
                ? json
                : [];
          var seen = {};
          var ids = [];
          rawItems.forEach(function (item) {
            var id = typeof item === 'string' ? item : item && (item.id || item.name || item.model || item.slug);
            if (typeof id !== 'string') return;
            id = id.trim();
            if (!id || seen[id]) return;
            seen[id] = true;
            ids.push(id);
          });
          ids.sort(function (a, b) {
            return a.localeCompare(b);
          });
          return { models: ids };
        },
        function (error) {
          var message = (error && error.message) || 'unknown error';
          if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|Failed to connect|Unable to resolve|No address|timed out|timeout/i.test(message)) {
            throw new Error('Could not reach provider at ' + url + '. Check the base URL and network.');
          }
          throw error;
        },
      );
  }

  function llmStart(request) {
    return new Promise(function (resolve) {
      var state;
      try {
        if (!request || typeof request.requestId !== 'string' || !request.requestId) throw new Error('Invalid chat request.');
        if (!Array.isArray(request.messages) || request.messages.length === 0) throw new Error('Chat request has no messages.');
        if (typeof request.model !== 'string' || !request.model.trim()) throw new Error('No model selected.');
        if (llmStreams.has(request.requestId)) throw new Error('A request with this ID is already running.');
        var url = llmEndpoint(request.baseUrl, 'chat');
        var body = {
          model: request.model,
          messages: prepareMessagesForRequest(request.messages, request.baseUrl),
          stream: true,
        };
        if (supportsStreamUsageOption(request.baseUrl)) body.stream_options = { include_usage: true };
        if (Array.isArray(request.tools) && request.tools.length > 0) {
          body.tools = request.tools;
          body.tool_choice = 'auto';
        }
        if (typeof request.temperature === 'number') body.temperature = request.temperature;
        if (typeof request.maxTokens === 'number' && request.maxTokens > 0) body.max_tokens = request.maxTokens;
        state = {
          requestId: request.requestId,
          url: url,
          headers: buildHeaders(request.apiKey, request.headers, 'text/event-stream'),
          body: JSON.stringify(body),
          attempt: 0,
          finished: false,
          done: false,
          emittedPayload: false,
          aborted: false,
          abortReason: null,
          gotStatus: false,
          status: 0,
          errorBody: '',
          usage: undefined,
          finishReason: null,
          dataLines: [],
          headerTimer: null,
          idleTimer: null,
          retryTimer: null,
          resolve: resolve,
        };
      } catch (error) {
        resolve({ ok: false, error: (error && error.message) || String(error) });
        return;
      }
      llmStreams.set(state.requestId, state);
      llmAttempt(state);
    });
  }

  function llmSend(state, payload) {
    var event = Object.assign({ requestId: state.requestId }, payload);
    emitLlm(event);
  }

  function llmClearTimers(state) {
    if (state.headerTimer) clearTimeout(state.headerTimer);
    if (state.idleTimer) clearTimeout(state.idleTimer);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.headerTimer = null;
    state.idleTimer = null;
    state.retryTimer = null;
  }

  function llmFinish(state, result) {
    if (state.done) return;
    state.done = true;
    llmClearTimers(state);
    llmStreams.delete(state.requestId);
    state.resolve(result);
  }

  function llmSendDone(state) {
    if (state.finished) return;
    state.finished = true;
    llmSend(state, { type: 'done', usage: state.usage, finishReason: state.finishReason });
    llmFinish(state, { ok: true });
  }

  function llmFail(state, message) {
    llmSend(state, { type: 'error', message: message });
    llmFinish(state, { ok: false, error: message });
  }

  function llmAbortWithReason(state, reason) {
    if (state.aborted || state.done) return;
    state.aborted = true;
    state.abortReason = reason;
    llmClearTimers(state);
    try {
      N.httpAbort(state.requestId);
    } catch (error) {
      /* ignore */
    }
    if (reason === 'user') {
      llmSend(state, { type: 'error', message: 'Request aborted.', aborted: true });
      llmFinish(state, { ok: false, error: 'aborted' });
    } else if (reason === 'idle-timeout') {
      llmFail(state, IDLE_TIMEOUT_MESSAGE);
    } else {
      llmFail(state, HEADER_TIMEOUT_MESSAGE);
    }
  }

  function llmArmIdle(state) {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(function () {
      state.idleTimer = null;
      llmAbortWithReason(state, 'idle-timeout');
    }, STREAM_IDLE_TIMEOUT_MS);
  }

  function llmAttempt(state) {
    if (state.aborted || state.done) return;
    state.attempt += 1;
    state.gotStatus = false;
    state.status = 0;
    state.errorBody = '';
    state.dataLines = [];
    state.headerTimer = setTimeout(function () {
      state.headerTimer = null;
      llmAbortWithReason(state, 'header-timeout');
    }, HEADER_TIMEOUT_MS);
    try {
      N.httpStreamStart(state.requestId, state.url, JSON.stringify(state.headers), state.body);
    } catch (error) {
      llmClearTimers(state);
      llmRetryOrFail(state, { message: (error && error.message) || String(error) });
    }
  }

  function llmRetryOrFail(state, error) {
    if (state.aborted || state.done) return;
    if (state.finished) {
      llmFinish(state, { ok: true });
      return;
    }
    llmClearTimers(state);
    var retryable = false;
    var retryAfterMs = null;
    if (error && error.httpStatus) {
      retryable = Boolean(RETRYABLE_HTTP_STATUSES[error.httpStatus]);
      retryAfterMs = error.retryAfterMs || null;
    } else {
      retryable = TRANSIENT_NETWORK_PATTERN.test(String((error && error.message) || ''));
    }
    if (!retryable || state.emittedPayload || state.attempt >= MAX_CHAT_ATTEMPTS) {
      llmFail(state, (error && error.message) || 'Unknown provider error');
      return;
    }
    state.usage = undefined;
    state.finishReason = null;
    var delay = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : RETRY_DELAYS_MS[Math.min(Math.max(state.attempt - 1, 0), RETRY_DELAYS_MS.length - 1)];
    state.retryTimer = setTimeout(function () {
      state.retryTimer = null;
      if (!state.aborted && !state.done) llmAttempt(state);
    }, delay);
  }

  function llmHandlePayload(state, payload) {
    var trimmed = String(payload || '').trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      llmSendDone(state);
      return;
    }
    var json;
    try {
      json = JSON.parse(trimmed);
    } catch (error) {
      return;
    }
    if (json && json.error) {
      var message = typeof json.error === 'string' ? json.error : (json.error && json.error.message) || 'stream error';
      llmRetryOrFail(state, { message: 'Provider stream error: ' + message });
      return;
    }
    var candidateUsage = normalizeUsage(json && json.usage);
    if (candidateUsage) state.usage = Object.assign({}, state.usage, candidateUsage);
    var choice = (json && json.choices && json.choices[0]) || (json && json.data && json.data[0]);
    var delta = choice ? choice.delta || choice.message : json && json.delta;
    if (!delta && !choice) return;
    var content = textOf(delta && delta.content);
    var reasoning = textOf(
      delta ? delta.reasoning_content != null ? delta.reasoning_content : delta.reasoning != null ? delta.reasoning : delta.thinking : null,
    );
    var toolCalls = extractToolDeltas(delta);
    if (content || reasoning || toolCalls) {
      state.emittedPayload = true;
      llmSend(state, {
        type: 'delta',
        content: content || undefined,
        reasoning: reasoning || undefined,
        toolCalls: toolCalls,
        usage: candidateUsage,
      });
    }
    if (choice && typeof choice.finish_reason === 'string') state.finishReason = choice.finish_reason;
    else if (choice && choice.finish_reason === null) state.finishReason = null;
  }

  function llmFlushData(state) {
    if (state.dataLines.length === 0) return;
    var payload = state.dataLines.join('\n');
    state.dataLines = [];
    llmHandlePayload(state, payload);
  }

  function llmHandleLine(state, rawLine) {
    if (state.aborted || state.done) return;
    var line = rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') {
      llmFlushData(state);
      return;
    }
    if (line.charAt(0) === ':') return;
    if (line.indexOf('data:') === 0) {
      state.dataLines.push(line.slice(5).replace(/^\s+/, ''));
      return;
    }
    if (/^(event|id|retry):/.test(line)) return;
    var trimmedLine = line.trim();
    if (trimmedLine.charAt(0) === '{') {
      llmFlushData(state);
      llmHandlePayload(state, trimmedLine);
    }
  }

  function handleStreamEvent(e) {
    var state = llmStreams.get(e.id);
    if (!state || state.aborted || state.done) return;
    if (e.type === 'status') {
      state.gotStatus = true;
      state.status = e.status;
      if (state.headerTimer) {
        clearTimeout(state.headerTimer);
        state.headerTimer = null;
      }
      llmArmIdle(state);
      return;
    }
    if (e.type === 'line') {
      llmArmIdle(state);
      if (state.status >= 400) {
        state.errorBody += (e.data || '') + '\n';
        return;
      }
      llmHandleLine(state, e.data || '');
      return;
    }
    if (e.type === 'httpError') {
      if (state.headerTimer) {
        clearTimeout(state.headerTimer);
        state.headerTimer = null;
      }
      if (state.idleTimer) {
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
      }
      var bodyText = String(e.body || '').trim();
      var headers = {};
      llmRetryOrFail(state, {
        httpStatus: e.status,
        retryAfterMs: null,
        message: 'Provider request failed (HTTP ' + e.status + '): ' + (bodyText.slice(0, 500) || 'empty response'),
      });
      return;
    }
    if (e.type === 'end') {
      if (state.idleTimer) {
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
      }
      if (state.finished) {
        llmFinish(state, { ok: true });
        return;
      }
      llmFlushData(state);
      if (state.finished) {
        llmFinish(state, { ok: true });
        return;
      }
      llmSendDone(state);
      return;
    }
    if (e.type === 'error') {
      llmRetryOrFail(state, { message: e.message || 'Network error' });
      return;
    }
    if (e.type === 'aborted') {
      if (state.aborted) return;
      llmRetryOrFail(state, { message: 'Connection closed unexpectedly' });
    }
  }

  var llm = {
    fetchModels: llmFetchModels,
    start: llmStart,
    abort: function (requestId) {
      var state = llmStreams.get(requestId);
      if (!state) {
        try {
          N.httpAbort(requestId);
        } catch (error) {
          /* ignore */
        }
        return;
      }
      llmAbortWithReason(state, 'user');
    },
    onEvent: function (callback) {
      llmListeners.add(callback);
      return function () {
        llmListeners.delete(callback);
      };
    },
  };

  // -------------------------------------------------------- program execution
  // Shell commands run through /system/bin/sh (toybox); commands that start
  // with python/python3 are routed by HimNative to the embedded CPython
  // (Chaquopy). Output streams back as exec events.

  var pendingExec = new Map(); // runId -> {resolve, stdout, stderr, cwd, ptyId?}
  var execListeners = new Set();
  var bgProcesses = new Map();

  function handleExecEvent(e) {
    var pending = pendingExec.get(e.runId);
    var bg = bgProcesses.get(e.runId);
    if (e.type === 'chunk') {
      var chunk = e.chunk || '';
      if (pending) {
        if (e.stream === 'stderr') pending.stderr += chunk;
        else pending.stdout += chunk;
        if (pending.ptyId) emitPty(pending.ptyId, chunk.replace(/\r?\n/g, '\r\n'));
      }
      if (bg) bg.output = (bg.output + chunk).slice(-200000);
      execListeners.forEach(function (fn) {
        try {
          fn({ runId: e.runId, chunk: chunk, stream: e.stream === 'stderr' ? 'stderr' : 'stdout' });
        } catch (error) {
          console.error('[him] exec listener failed', error);
        }
      });
      return;
    }
    if (e.type === 'exit') {
      if (pending) {
        pendingExec.delete(e.runId);
        pending.resolve({
          code: typeof e.code === 'number' ? e.code : null,
          stdout: pending.stdout,
          stderr: pending.stderr,
          cwd: pending.cwd,
          timedOut: Boolean(e.timedOut),
          killed: Boolean(e.killed),
        });
      }
      if (bg) {
        bg.running = false;
        bg.code = typeof e.code === 'number' ? e.code : null;
        bg.endedAt = Date.now();
      }
    }
  }

  function execRun(request) {
    var req = request || {};
    var runId = req.runId || uid('run');
    var cwd = req.cwd || guardRoot || DEFAULT_WORKSPACE;
    return new Promise(function (resolve) {
      pendingExec.set(runId, { resolve: resolve, stdout: '', stderr: '', cwd: cwd });
      try {
        N.execRun(runId, String(req.command || ''), cwd, Number(req.timeoutMs) || 0);
      } catch (error) {
        pendingExec.delete(runId);
        resolve({
          code: 127,
          stdout: '',
          stderr: 'Could not start the command: ' + ((error && error.message) || error) + '\n',
          cwd: cwd,
        });
      }
    });
  }

  var execApi = {
    run: execRun,
    kill: function (runId) {
      try {
        N.execKill(runId);
      } catch (error) {
        /* ignore */
      }
      return Promise.resolve();
    },
    onChunk: function (callback) {
      execListeners.add(callback);
      return function () {
        execListeners.delete(callback);
      };
    },
    startBg: function (command, cwd) {
      var id = uid('bg');
      var info = {
        id: id,
        command: String(command || ''),
        cwd: cwd || guardRoot || DEFAULT_WORKSPACE,
        running: true,
        code: null,
        startedAt: Date.now(),
        endedAt: undefined,
        output: '',
      };
      bgProcesses.set(id, info);
      try {
        N.execRun(id, info.command, info.cwd, 0);
      } catch (error) {
        info.running = false;
        info.output = String((error && error.message) || error);
      }
      return Promise.resolve({
        id: info.id,
        command: info.command,
        cwd: info.cwd,
        running: info.running,
        code: info.code,
        startedAt: info.startedAt,
        outputBytes: info.output.length,
      });
    },
    readBg: function (id, tailChars) {
      var bg = bgProcesses.get(id);
      if (!bg) return Promise.resolve({ id: id, running: false, code: null, output: '', truncated: false });
      var limit = Number(tailChars) || 20000;
      var truncated = bg.output.length > limit;
      return Promise.resolve({
        id: id,
        running: bg.running,
        code: bg.code,
        output: truncated ? bg.output.slice(-limit) : bg.output,
        truncated: truncated,
      });
    },
    stopBg: function (id) {
      var bg = bgProcesses.get(id);
      if (!bg || !bg.running) return Promise.resolve(false);
      try {
        N.execKill(id);
      } catch (error) {
        /* ignore */
      }
      return Promise.resolve(true);
    },
    listBg: function () {
      var list = [];
      bgProcesses.forEach(function (bg) {
        list.push({
          id: bg.id,
          command: bg.command,
          cwd: bg.cwd,
          running: bg.running,
          code: bg.code,
          startedAt: bg.startedAt,
          endedAt: bg.endedAt,
          outputBytes: bg.output.length,
        });
      });
      return Promise.resolve(list);
    },
  };

  // Line-based shell for the terminal pane: Android has no PTY for apps, so
  // keystrokes are echoed locally, a line runs on Enter, and output streams
  // back into xterm. Good for `ls`, `cat`, `python3 file.py`, etc.
  var ptySessions = new Map();
  var ptyListeners = new Set();

  function emitPty(id, chunk) {
    ptyListeners.forEach(function (fn) {
      try {
        fn({ id: id, chunk: chunk });
      } catch (error) {
        console.error('[him] pty listener failed', error);
      }
    });
  }

  function ptyPrompt(session) {
    var label = session.cwd.indexOf('/him/workspace') === 0 ? session.cwd.slice('/him/workspace'.length) : session.cwd;
    emitPty(session.id, '\r\n\x1b[38;5;209mhim+\x1b[0m \x1b[90m' + (label ? '~' + label : '~') + '\x1b[0m $ ');
  }

  function ptyStart(session, command, echo) {
    if (echo) emitPty(session.id, command + '\r\n');
    session.busy = true;
    var runId = uid('pty');
    session.runId = runId;
    return new Promise(function (resolve) {
      pendingExec.set(runId, {
        cwd: session.cwd,
        stdout: '',
        stderr: '',
        ptyId: session.id,
        resolve: function (result) {
          session.busy = false;
          session.runId = null;
          if (result.code) emitPty(session.id, '\r\n\x1b[90m[exit ' + result.code + ']\x1b[0m');
          if (!session.disposed) ptyPrompt(session);
          resolve(result);
        },
      });
      try {
        N.execRun(runId, command, session.cwd, 0);
      } catch (error) {
        pendingExec.delete(runId);
        session.busy = false;
        session.runId = null;
        emitPty(session.id, 'error: ' + ((error && error.message) || error));
        ptyPrompt(session);
        resolve({ code: 127 });
      }
    });
  }

  var ptyApi = {
    create: function (cwd, cols, rows) {
      var id = uid('pty');
      var dir = cwd || guardRoot || DEFAULT_WORKSPACE;
      if (IS_NATIVE && typeof N.ptyCreate === 'function') {
        try {
          var res = JSON.parse(N.ptyCreate(id, dir, Number(cols) || 80, Number(rows) || 24));
          if (res && res.ok) {
            var sessionInfo = {
              id: res.id || id,
              label: res.label || 'sh',
              cwd: res.cwd || dir,
              shell: res.shell || '/system/bin/sh',
              backend: res.backend || 'native-pty',
              truePty: Boolean(res.truePty),
              native: true,
              disposed: false,
            };
            ptySessions.set(sessionInfo.id, sessionInfo);
            return Promise.resolve(sessionInfo);
          }
        } catch (err) {
          console.warn('[him] native ptyCreate failed, using fallback:', err);
        }
      }
      var session = { id: id, label: 'sh', cwd: dir, buffer: '', busy: false, runId: null, disposed: false, lastWasCR: false, native: false, backend: 'pipe-fallback', truePty: false };
      ptySessions.set(id, session);
      setTimeout(function () {
        emitPty(
          id,
          '\x1b[90mHIM+ shell — ' + (IS_NATIVE ? '/system/bin/sh + Termux env' : 'browser preview (no shell)') + '\x1b[0m',
        );
        ptyPrompt(session);
      }, 30);
      return Promise.resolve({ id: id, label: 'sh', cwd: dir, shell: '/system/bin/sh', backend: session.backend, truePty: false });
    },
    input: function (id, data) {
      var session = ptySessions.get(id);
      if (!session || session.disposed) return Promise.resolve();
      if (session.native && typeof N.ptyWrite === 'function') {
        N.ptyWrite(id, String(data == null ? '' : data));
        return Promise.resolve();
      }
      var text = String(data == null ? '' : data);
      for (var i = 0; i < text.length; i++) {
        var ch = text.charAt(i);
        if (ch === '\r' || ch === '\n') {
          if (ch === '\n' && session.lastWasCR) {
            session.lastWasCR = false;
            continue;
          }
          session.lastWasCR = ch === '\r';
          emitPty(id, '\r\n');
          var line = session.buffer;
          session.buffer = '';
          if (session.busy) {
            emitPty(id, '\x1b[90m(a command is still running)\x1b[0m');
            ptyPrompt(session);
            continue;
          }
          if (line.trim()) void ptyStart(session, line.trim(), false);
          else ptyPrompt(session);
        } else if (ch === '\x7f' || ch === '\b') {
          if (session.buffer.length > 0) {
            session.buffer = session.buffer.slice(0, -1);
            emitPty(id, '\b \b');
          }
        } else if (ch === '\x03') {
          if (session.runId) {
            try {
              N.execKill(session.runId);
            } catch (error) {
              /* ignore */
            }
            emitPty(id, '^C');
          }
        } else if (ch >= ' ') {
          session.buffer += ch;
          emitPty(id, ch);
        }
      }
      return Promise.resolve();
    },
    runCommand: function (id, command) {
      var session = ptySessions.get(id);
      if (!session) return Promise.reject(new Error('Terminal session not found.'));
      var cmdStr = String(command || '').trim();
      var isPy = /^(python3?|py)(\s|$)/.test(cmdStr);
      var termuxHasPy = false;
      if (isPy && IS_NATIVE && typeof N.termuxStatus === 'function') {
        try {
          var ts = JSON.parse(N.termuxStatus());
          termuxHasPy = Boolean(ts && ts.pythonPath && ts.pythonPath !== 'chaquopy-embedded');
        } catch (e) {
          termuxHasPy = false;
        }
      }
      if (isPy && !termuxHasPy) {
        return ptyStart(session, cmdStr, true).then(function (result) {
          return { ok: result.code === 0, interrupted: Boolean(result.killed) };
        });
      }
      if (session.native && typeof N.ptyWrite === 'function') {
        N.ptyWrite(id, cmdStr + '\r');
        return Promise.resolve({ ok: true, interrupted: false });
      }
      return ptyStart(session, cmdStr, true).then(function (result) {
        return { ok: result.code === 0, interrupted: Boolean(result.killed) };
      });
    },
    interrupt: function (id) {
      var session = ptySessions.get(id);
      if (session && session.native && typeof N.ptySignal === 'function') {
        N.ptySignal(id, 'INT');
        return Promise.resolve(true);
      }
      if (session && session.runId) {
        try {
          N.execKill(session.runId);
        } catch (error) {
          /* ignore */
        }
        return Promise.resolve(true);
      }
      return Promise.resolve(false);
    },
    resize: function (id, cols, rows) {
      var session = ptySessions.get(id);
      if (session && session.native && typeof N.ptyResize === 'function') {
        N.ptyResize(id, Number(cols) || 80, Number(rows) || 24);
      }
      return Promise.resolve();
    },
    kill: function (id) {
      var session = ptySessions.get(id);
      if (session && session.native && typeof N.ptySignal === 'function') {
        N.ptySignal(id, 'TERM');
        return Promise.resolve();
      }
      if (session && session.runId) {
        try {
          N.execKill(session.runId);
        } catch (error) {
          /* ignore */
        }
      }
      return Promise.resolve();
    },
    dispose: function (id) {
      var session = ptySessions.get(id);
      if (session) {
        session.disposed = true;
        if (session.native && typeof N.ptyDispose === 'function') {
          try {
            N.ptyDispose(id);
          } catch (error) {
            /* ignore */
          }
        } else if (session.runId) {
          try {
            N.execKill(session.runId);
          } catch (error) {
            /* ignore */
          }
        }
        ptySessions.delete(id);
      }
      return Promise.resolve();
    },
    list: function () {
      if (IS_NATIVE && typeof N.ptyList === 'function') {
        try {
          return Promise.resolve(JSON.parse(N.ptyList()).sessions || []);
        } catch (e) {
          return Promise.resolve([]);
        }
      }
      var list = [];
      ptySessions.forEach(function (s) {
        list.push({ id: s.id, label: s.label || 'sh', cwd: s.cwd, backend: s.backend || 'pipe-fallback' });
      });
      return Promise.resolve(list);
    },
    onData: function (callback) {
      ptyListeners.add(callback);
      return function () {
        ptyListeners.delete(callback);
      };
    },
    onExit: function (callback) {
      return on('pty:exit', callback);
    },
  };

  var terminalSessions = new Map();
  var terminalApi = {
    create: function (cwd) {
      var id = uid('term');
      var dir = cwd || guardRoot || DEFAULT_WORKSPACE;
      terminalSessions.set(id, dir);
      return Promise.resolve({ id: id, cwd: dir, shell: '/system/bin/sh' });
    },
    run: function (request) {
      var req = request || {};
      var dir = terminalSessions.get(req.id) || guardRoot || DEFAULT_WORKSPACE;
      return execRun({ runId: req.id || uid('term'), command: req.command, cwd: dir, timeoutMs: 120000 }).then(function (result) {
        return { code: result.code, cwd: result.cwd, output: (result.stdout || '') + (result.stderr || '') };
      });
    },
    input: noop,
    kill: function (id) {
      return execApi.kill(id);
    },
    dispose: function (id) {
      terminalSessions.delete(id);
      return Promise.resolve();
    },
    onData: noopUnsub,
  };

  // Notebooks: cells execute in the embedded CPython (persistent namespace per
  // notebook). Rich display output and the DataFrame wrangler stay desktop-only.
  var nbApi = {
    open: function (path) {
      var file = guarded(path);
      return Promise.resolve().then(function () {
        var raw = nc('fsReadFile', file).content;
        var json = JSON.parse(raw);
        var cells = (Array.isArray(json.cells) ? json.cells : []).map(function (cell, index) {
          return {
            id: cell.id || 'cell-' + index,
            cellType: cell.cell_type || 'code',
            source: Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || ''),
            outputs: [],
            executionCount: cell.execution_count == null ? null : cell.execution_count,
          };
        });
        return {
          path: file,
          cells: cells,
          metadata: json.metadata || {},
          nbformat: json.nbformat || 4,
          nbformatMinor: json.nbformat_minor == null ? 5 : json.nbformat_minor,
          kernelName: (json.metadata && json.metadata.kernelspec && json.metadata.kernelspec.name) || 'python3',
        };
      });
    },
    save: function (data) {
      var file = guarded(data.path);
      var notebook = {
        cells: (data.cells || []).map(function (cell) {
          return {
            id: cell.id,
            cell_type: cell.cellType,
            source: cell.source,
            metadata: {},
            outputs: [],
            execution_count: cell.cellType === 'code' ? (cell.executionCount == null ? null : cell.executionCount) : null,
          };
        }),
        metadata: data.metadata || {},
        nbformat: data.nbformat || 4,
        nbformat_minor: data.nbformatMinor == null ? 5 : data.nbformatMinor,
      };
      nc('fsWriteFile', file, JSON.stringify(notebook, null, 1) + '\n');
      return Promise.resolve();
    },
    execute: function (path, code) {
      return Promise.resolve().then(function () {
        var raw = N.pyNotebookExec ? N.pyNotebookExec(String(path), String(code)) : null;
        if (!raw) throw new Error('The Python runtime is not available.');
        var result = JSON.parse(raw);
        return {
          ok: Boolean(result.ok),
          error: result.error || undefined,
          kernel: 'exec',
          executionCount: result.executionCount == null ? null : result.executionCount,
          outputs: Array.isArray(result.outputs) ? result.outputs : [],
          dataframes: {},
        };
      });
    },
    restart: function () {
      return Promise.resolve({ kernel: 'exec' });
    },
    interrupt: function () {
      return Promise.resolve();
    },
    status: function () {
      return Promise.resolve({ running: false, kernel: 'exec' });
    },
    onStream: noopUnsub,
    dispose: function () {
      return Promise.resolve();
    },
    listKernels: function () {
      return Promise.resolve([{ id: 'him-python', label: 'Python (embedded CPython)', pythonPath: 'python3', source: 'system' }]);
    },
    selectKernel: function () {
      return Promise.resolve({ kernel: 'exec' });
    },
  };

  // ------------------------------------------------------------- desktop-only

  function unavailable(feature) {
    return Promise.reject(new Error(feature + ' is not available in the Android build of HIM+ UDE.'));
  }

  function noop() {}
  function noopUnsub() {
    return noop;
  }

  var gitUnavailable = function (feature) {
    return unavailable(feature || 'Git');
  };

  var stub = {
    dialog: {
      openFolder: function () {
        return new Promise(function (resolve) {
          var id = uid('folder');
          pendingFolder.set(id, resolve);
          try {
            N.pickFolder(id, guardRoot || DEFAULT_WORKSPACE);
          } catch (error) {
            pendingFolder.delete(id);
            resolve(null);
          }
        });
      },
      confirm: function (options) {
        var opts = options || {};
        return nativeConfirm(opts.title || 'HIM+ UDE', opts.message || '', opts.confirmLabel || 'Confirm', opts.danger);
      },
    },
    watch: {
      start: function (root) {
        if (IS_NATIVE && typeof N.fsWatchStart === 'function') {
          try {
            N.fsWatchStart(root || guardRoot || DEFAULT_WORKSPACE);
          } catch (e) {
            /* ignore */
          }
        }
        return Promise.resolve();
      },
      stop: function (root) {
        if (IS_NATIVE && typeof N.fsWatchStop === 'function') {
          try {
            N.fsWatchStop(root || guardRoot || DEFAULT_WORKSPACE);
          } catch (e) {
            /* ignore */
          }
        }
        return Promise.resolve();
      },
      onChange: function (cb) {
        return on('fs:watch', cb);
      },
    },
    mcp: {
      status: function () {
        return Promise.resolve({ servers: [], userConfigPath: '/him/mcp.json', projectConfigPath: '' });
      },
      reload: function () {
        return Promise.resolve({ servers: [], userConfigPath: '/him/mcp.json', projectConfigPath: '' });
      },
      call: function () {
        return unavailable('MCP servers');
      },
    },
    lsp: {
      setRoot: function (root) {
        return Promise.resolve({ root: root || '', servers: [], configPath: '' });
      },
      status: function () {
        return Promise.resolve({ root: guardRoot || '', servers: [], configPath: '' });
      },
      openDocument: function () {
        return Promise.resolve();
      },
      changeDocument: function () {
        return Promise.resolve();
      },
      closeDocument: function () {
        return Promise.resolve();
      },
      hover: function () {
        return Promise.resolve(null);
      },
      definition: function () {
        return Promise.resolve([]);
      },
      references: function () {
        return Promise.resolve([]);
      },
      documentSymbols: function () {
        return Promise.resolve([]);
      },
      onDiagnostics: noopUnsub,
    },
    fim: {
      complete: function () {
        return unavailable('Inline FIM completions');
      },
    },
    copilot: {
      status: function () {
        return Promise.resolve({
          running: false,
          serverAvailable: false,
          signedIn: false,
          kind: 'Inactive',
          message: 'GitHub Copilot requires the Android app runtime.',
        });
      },
      setRoot: function () {
        return stub.copilot.status();
      },
      signIn: function () {
        return Promise.resolve({ ok: false, error: 'GitHub Copilot requires the Android app runtime.' });
      },
      signOut: function () {
        return Promise.resolve();
      },
      verifyAuth: function () {
        return Promise.resolve({ signedIn: false, message: 'GitHub Copilot requires the Android app runtime.' });
      },
      complete: function () {
        return Promise.resolve(null);
      },
      accept: function () {
        return Promise.resolve();
      },
      onStatus: noopUnsub,
    },
    acp: {
      // ACP removed on Android; minimal no-op shim kept solely for upstream renderer compatibility.
      prompt: function () {
        return Promise.resolve({ ok: false, error: 'ACP is not supported on Android.' });
      },
      connect: function () {
        return Promise.resolve({ ok: false, error: 'ACP is not supported on Android.' });
      },
      setModel: function () {
        return Promise.resolve({ ok: false, error: 'ACP is not supported on Android.' });
      },
      cancel: function () {
        return Promise.resolve();
      },
      dispose: function () {
        return Promise.resolve();
      },
      registry: function () {
        return Promise.resolve([]);
      },
      health: function (command) {
        return Promise.resolve({ ok: false, command: command || '', error: 'ACP is not supported on Android.' });
      },
      onEvent: noopUnsub,
    },
    checkpoint: {
      create: function () {
        return unavailable('Git checkpoints');
      },
      list: function () {
        return Promise.resolve([]);
      },
      diff: function () {
        return Promise.resolve([]);
      },
      revert: function () {
        return unavailable('Git checkpoints');
      },
    },
    git: {
      status: function (root) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitStatus === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.gitStatus(dir)));
          } catch (e) {
            return Promise.resolve({ isRepo: false, root: dir, branch: null, files: [], ahead: 0, behind: 0, error: String(e.message || e) });
          }
        }
        return Promise.resolve({ isRepo: false, root: dir, branch: null, files: [], ahead: 0, behind: 0 });
      },
      worktree: function () {
        return gitUnavailable();
      },
      diff: function (root, filePath, staged) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitDiff === 'function') {
          return Promise.resolve(nc('gitDiff', dir, filePath || '', Boolean(staged)));
        }
        return gitUnavailable();
      },
      log: function (root, limit) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitLog === 'function') {
          return Promise.resolve(nc('gitLog', dir, Number(limit) || 25));
        }
        return gitUnavailable();
      },
      commit: function (root, message) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitCommit === 'function') {
          return Promise.resolve(nc('gitCommit', dir, String(message || '')));
        }
        return gitUnavailable();
      },
      stage: function (root, paths) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitStage === 'function') {
          return Promise.resolve(nc('gitStage', dir, JSON.stringify(Array.isArray(paths) ? paths : (paths ? [paths] : []))));
        }
        return gitUnavailable();
      },
      unstage: function (root, paths) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitUnstage === 'function') {
          return Promise.resolve(nc('gitUnstage', dir, JSON.stringify(Array.isArray(paths) ? paths : (paths ? [paths] : []))));
        }
        return gitUnavailable();
      },
      discard: function (root, filePath) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitDiscard === 'function') {
          return Promise.resolve(nc('gitDiscard', dir, String(filePath || '')));
        }
        return gitUnavailable();
      },
      showFile: function (root, ref, filePath) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitShowFile === 'function') {
          return Promise.resolve(nc('gitShowFile', dir, String(ref || 'HEAD'), String(filePath || '')));
        }
        return gitUnavailable();
      },
      branches: function (root) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitBranches === 'function') {
          try {
            var res = JSON.parse(N.gitBranches(dir));
            return Promise.resolve(res && res.ok ? (res.branches || []) : []);
          } catch (e) {
            return Promise.resolve([]);
          }
        }
        return Promise.resolve([]);
      },
      checkout: function (root, branch, create) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitCheckout === 'function') {
          return Promise.resolve(nc('gitCheckout', dir, String(branch || ''), Boolean(create)));
        }
        return gitUnavailable();
      },
      pull: function (root, patKey) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitPull === 'function') {
          return Promise.resolve(nc('gitPull', dir, String(patKey || '')));
        }
        return gitUnavailable();
      },
      push: function (root, patKey) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitPush === 'function') {
          return Promise.resolve(nc('gitPush', dir, String(patKey || '')));
        }
        return gitUnavailable();
      },
      stash: function (root) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitStash === 'function') {
          return Promise.resolve(nc('gitStash', dir));
        }
        return gitUnavailable();
      },
      stashPop: function (root) {
        var dir = root || guardRoot || DEFAULT_WORKSPACE;
        if (IS_NATIVE && typeof N.gitStashPop === 'function') {
          return Promise.resolve(nc('gitStashPop', dir));
        }
        return gitUnavailable();
      },
      clone: function (url, targetDirName, patKey, sshKeyName, onOutput) {
        if (!IS_NATIVE || typeof N.gitCloneAsync !== 'function') {
          return gitUnavailable('git clone');
        }
        return new Promise(function (resolve, reject) {
          var id = uid('clone');
          pendingGitClone.set(id, { resolve: resolve, reject: reject, onOutput: onOutput });
          try {
            N.gitCloneAsync(id, String(url || ''), String(targetDirName || ''), String(patKey || ''), String(sshKeyName || ''));
          } catch (e) {
            pendingGitClone.delete(id);
            reject(e);
          }
        });
      },
    },
    exec: {
      run: function (request) {
        var req = request || {};
        return Promise.resolve({
          code: 127,
          stdout: '',
          stderr:
            'Shell commands are not available in the Android build of HIM+ UDE. Use the file tools (read, write, search) to work inside /him/workspace.',
          cwd: req.cwd || '',
        });
      },
      kill: function () {
        return Promise.resolve();
      },
      onChunk: noopUnsub,
      startBg: function () {
        return unavailable('Background processes');
      },
      readBg: function (id) {
        return Promise.resolve({ id: id, running: false, code: null, output: '', truncated: false });
      },
      stopBg: function () {
        return Promise.resolve(false);
      },
      listBg: function () {
        return Promise.resolve([]);
      },
    },
    terminal: {
      create: function () {
        return unavailable('The terminal');
      },
      run: function () {
        return unavailable('The terminal');
      },
      input: noop,
      kill: function () {
        return Promise.resolve();
      },
      dispose: function () {
        return Promise.resolve();
      },
      onData: noopUnsub,
    },
    pty: {
      create: function () {
        return unavailable('The PTY terminal');
      },
      input: function () {
        return Promise.resolve();
      },
      runCommand: function () {
        return unavailable('The PTY terminal');
      },
      interrupt: function () {
        return Promise.resolve(false);
      },
      resize: function () {
        return Promise.resolve();
      },
      kill: function () {
        return Promise.resolve();
      },
      dispose: function () {
        return Promise.resolve();
      },
      onData: noopUnsub,
    },
    cpp: {
      prepareRun: function () {
        return Promise.resolve({
          ok: false,
          error: 'C/C++ compilation needs a clang toolchain, which is not bundled in the Android build. Python files run with the embedded CPython.',
        });
      },
      checkSyntax: function () {
        return unavailable('C/C++ syntax checks');
      },
    },
    gamedev: {
      detect: function () {
        return Promise.resolve(null);
      },
      prepareRun: function () {
        return Promise.resolve({ ok: false, error: 'Game project runners are not available in the Android build.' });
      },
    },
    nb: {
      open: function (path) {
        return Promise.resolve({ path: path, cells: [], metadata: {}, nbformat: 4, nbformatMinor: 5 });
      },
      save: function () {
        return unavailable('Jupyter notebooks');
      },
      execute: function (path) {
        return Promise.resolve({
          ok: false,
          error: 'Jupyter notebooks need a Python kernel, which is not available in the Android build.',
          kernel: 'unknown',
          executionCount: null,
          outputs: [],
          dataframes: {},
        });
      },
      restart: function () {
        return Promise.resolve({ kernel: 'unknown' });
      },
      interrupt: function () {
        return Promise.resolve();
      },
      status: function () {
        return Promise.resolve({ running: false, kernel: 'unknown' });
      },
      onStream: noopUnsub,
      dispose: function () {
        return Promise.resolve();
      },
      listKernels: function () {
        return Promise.resolve([]);
      },
      selectKernel: function () {
        return Promise.resolve({ kernel: 'unknown' });
      },
    },
    debug: {
      start: function () {
        return Promise.resolve({ ok: false, error: 'Debugging is not available in the Android build.' });
      },
      stop: function () {
        return Promise.resolve();
      },
      request: function () {
        return unavailable('Debugging');
      },
      status: function () {
        return Promise.resolve({ running: false, adapter: null });
      },
      onEvent: noopUnsub,
      onLog: noopUnsub,
    },
    cliAgent: {
      start: function () {
        return Promise.resolve({ ok: false, error: 'CLI agents are not available in the Android build.' });
      },
      input: function () {
        return Promise.resolve();
      },
      resize: function () {
        return Promise.resolve();
      },
      stop: function () {
        return Promise.resolve();
      },
      onData: noopUnsub,
      onExit: noopUnsub,
    },
    jupyter: {
      detect: function () {
        return Promise.resolve({
          detected: false,
          themeName: null,
          dark: true,
          codeFontFamily: null,
          codeFontSize: null,
          lineNumbers: true,
          lineWrap: false,
          autoClosingBrackets: true,
          palette: {
            background: '#080808',
            surface: '#111111',
            cellBackground: '#0d0d0d',
            border: '#262626',
            text: '#f2efe8',
            muted: '#8a8578',
            accent: '#e8703a',
            accentSoft: '#e8703a22',
            keyword: '#e8703a',
            string: '#a3b18a',
            number: '#d4a373',
            comment: '#6b675e',
            function: '#e9c46a',
            variable: '#f2efe8',
            type: '#8fb9a8',
          },
          extensions: [],
          configRoot: null,
        });
      },
    },
    update: {
      info: function () {
        return Promise.resolve({ version: VERSION, feedConfigured: false, packaged: true });
      },
      check: function () {
        return Promise.resolve({ configured: false, currentVersion: VERSION, updateAvailable: false });
      },
    },
  };

  // ------------------------------------------------------------------- window

  var chromeVersion = (function () {
    var match = /Chrome\/([\d.]+)/.exec(navigator.userAgent || '');
    return match ? match[1] : 'unknown';
  })();

  function readCurrentWorkspace() {
    var config = readConfig();
    return config.lastWorkspace || DEFAULT_WORKSPACE;
  }

  var api = {
    platform: 'android',
    versions: {
      electron: 'n/a (Android WebView)',
      chrome: chromeVersion,
      node: 'n/a (WebView runtime)',
    },
    config: {
      get: function () {
        return Promise.resolve(readConfig());
      },
      save: function (config) {
        try {
          localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
        } catch (error) {
          return Promise.reject(error);
        }
        return Promise.resolve();
      },
      path: function () {
        return Promise.resolve('/him/config.json');
      },
      reveal: function () {
        return Promise.resolve();
      },
    },
    dialog: stub.dialog,
    fs: fs,
    search: search,
    attachments: attachments,
    web: web,
    watch: stub.watch,
    mcp: stub.mcp,
    lsp: stub.lsp,
    chats: chats,
    fim: stub.fim,
    copilot: {
      status: function () {
        if (IS_NATIVE && typeof N.copilotStatus === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.copilotStatus()));
          } catch (e) {
            return stub.copilot.status();
          }
        }
        return stub.copilot.status();
      },
      setRoot: function (root) {
        if (IS_NATIVE && typeof N.copilotSetRoot === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.copilotSetRoot(String(root || ''))));
          } catch (e) {
            return stub.copilot.status();
          }
        }
        return stub.copilot.setRoot(root);
      },
      signIn: function (root) {
        if (IS_NATIVE && typeof N.copilotSignIn === 'function') {
          var reqId = uid('cp-auth');
          return new Promise(function (resolve) {
            pendingCopilot.set(reqId, function (result) {
              resolve(result || { ok: false, error: 'GitHub Copilot sign-in failed.' });
            });
            N.copilotSignIn(reqId, String(root || guardRoot || DEFAULT_WORKSPACE));
          });
        }
        return stub.copilot.signIn(root);
      },
      signOut: function () {
        if (IS_NATIVE && typeof N.copilotSignOut === 'function') {
          N.copilotSignOut();
        }
        return Promise.resolve();
      },
      verifyAuth: function () {
        if (IS_NATIVE && typeof N.copilotVerifyAuth === 'function') {
          var reqId = uid('cp-verify');
          return new Promise(function (resolve) {
            pendingCopilot.set(reqId, function (result) {
              resolve(result || { signedIn: false, message: 'Could not verify Copilot auth.' });
            });
            N.copilotVerifyAuth(reqId);
          });
        }
        return stub.copilot.verifyAuth();
      },
      complete: function (input) {
        if (IS_NATIVE && typeof N.copilotComplete === 'function') {
          pendingCopilot.forEach(function (resolveFn, key) {
            if (key.indexOf('cp-cmp-') === 0) {
              pendingCopilot.delete(key);
              try { resolveFn(null); } catch (e) {}
            }
          });
          if (typeof N.copilotCancelComplete === 'function') {
            try { N.copilotCancelComplete(); } catch (e) {}
          }
          var reqId = uid('cp-cmp');
          return new Promise(function (resolve) {
            pendingCopilot.set(reqId, function (result) {
              resolve(result || null);
            });
            try {
              N.copilotComplete(reqId, JSON.stringify(input || {}));
            } catch (e) {
              pendingCopilot.delete(reqId);
              resolve(null);
            }
          });
        }
        return stub.copilot.complete(input);
      },
      accept: function () {
        return Promise.resolve();
      },
      onStatus: function (callback) {
        if (typeof callback !== 'function') return noopUnsub;
        copilotListeners.add(callback);
        return function () {
          copilotListeners.delete(callback);
        };
      },
    },
    acp: stub.acp,
    checkpoint: stub.checkpoint,
    git: stub.git,
    llm: llm,
    exec: execApi,
    terminal: terminalApi,
    pty: ptyApi,
    cpp: stub.cpp,
    gamedev: stub.gamedev,
    nb: nbApi,
    debug: stub.debug,
    update: stub.update,
    cliAgent: stub.cliAgent,
    jupyter: stub.jupyter,
    storage: {
      status: function () {
        if (IS_NATIVE && typeof N.storageStatus === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.storageStatus()));
          } catch (e) {
            return Promise.resolve({ ok: false, allFilesAccess: false, roots: [] });
          }
        }
        return Promise.resolve({
          ok: true,
          allFilesAccess: true,
          home: '/him',
          projects: '/him/projects',
          workspace: '/him/workspace',
          externalRoot: '/him/storage',
          roots: [
            { id: 'projects', label: 'Projects (~)', path: '/him/projects', accessible: true },
            { id: 'legacy', label: 'Workspace', path: '/him/workspace', accessible: true },
          ],
        });
      },
      requestAllFilesAccess: function () {
        if (IS_NATIVE && typeof N.requestAllFilesAccess === 'function') {
          return Promise.resolve(JSON.parse(N.requestAllFilesAccess()));
        }
        return Promise.resolve({ ok: true, launched: false, allFilesAccess: true });
      },
      onStatusChange: function (cb) {
        return on('storage:status', cb);
      },
    },
    termux: {
      status: function () {
        if (IS_NATIVE && typeof N.termuxStatus === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.termuxStatus()));
          } catch (e) {
            return Promise.resolve({ ok: false, bootstrapInstalled: false, gitAvailable: false });
          }
        }
        return Promise.resolve({
          ok: true,
          arch: 'web',
          bootstrapInstalled: false,
          gitAvailable: false,
          bridgeEnabled: false,
          bridgeUrl: 'http://127.0.0.1:7681',
          shell: 'browser-preview',
        });
      },
      installBootstrap: function (customUrl, onProgress) {
        if (!IS_NATIVE || typeof N.termuxInstallBootstrapAsync !== 'function') {
          return unavailable('Termux bootstrap installer');
        }
        return new Promise(function (resolve, reject) {
          var id = uid('bs');
          pendingBootstrap.set(id, { resolve: resolve, reject: reject, onProgress: onProgress });
          try {
            N.termuxInstallBootstrapAsync(id, customUrl || '');
          } catch (e) {
            pendingBootstrap.delete(id);
            reject(e);
          }
        });
      },
      setBridge: function (enabled, url, token) {
        if (IS_NATIVE && typeof N.termuxSetBridge === 'function') {
          return Promise.resolve(nc('termuxSetBridge', Boolean(enabled), String(url || ''), token == null ? null : String(token)));
        }
        return Promise.resolve({ ok: true, bridgeEnabled: Boolean(enabled), bridgeUrl: url || 'http://127.0.0.1:7681' });
      },
      testBridge: function () {
        if (IS_NATIVE && typeof N.termuxTestBridge === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.termuxTestBridge()));
          } catch (e) {
            return Promise.resolve({ ok: false, error: String(e.message || e) });
          }
        }
        return Promise.resolve({ ok: false, error: 'Bridge unavailable in browser preview.' });
      },
    },
    ssh: {
      status: function () {
        if (IS_NATIVE && typeof N.sshStatus === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.sshStatus()));
          } catch (e) {
            return Promise.resolve({ ok: false, sshInstalled: false });
          }
        }
        return Promise.resolve({ ok: true, sshInstalled: false, sshPath: null });
      },
      listProfiles: function () {
        try {
          var raw = JSON.parse(localStorage.getItem('him.sshProfiles') || '[]');
          return Promise.resolve(Array.isArray(raw) ? raw : []);
        } catch (e) {
          return Promise.resolve([]);
        }
      },
      saveProfile: function (profile) {
        var p = Object.assign({}, profile || {});
        if (!p.id) p.id = uid('ssh');
        p.name = String(p.name || p.host || 'Remote VM').trim();
        p.host = String(p.host || '').trim();
        p.port = Number(p.port) > 0 && Number(p.port) <= 65535 ? Number(p.port) : 22;
        p.user = String(p.user || '').trim();
        p.remotePath = String(p.remotePath || '').trim();
        p.authType = p.authType === 'password' ? 'password' : 'key';
        p.updatedAt = Date.now();
        var privateKey = p.privateKey;
        delete p.privateKey;
        var list = [];
        try {
          list = JSON.parse(localStorage.getItem('him.sshProfiles') || '[]');
          if (!Array.isArray(list)) list = [];
        } catch (e) {
          list = [];
        }
        var keyAlias = 'ssh_key_' + p.id;
        var saveKeyPromise = Promise.resolve();
        if (privateKey && String(privateKey).trim()) {
          p.keyName = keyAlias;
          if (IS_NATIVE && typeof N.keystoreSet === 'function') {
            saveKeyPromise = Promise.resolve().then(function () {
              return nc('keystoreSet', keyAlias, String(privateKey).trim());
            });
          } else {
            try { localStorage.setItem('him.ks.' + keyAlias, String(privateKey).trim()); } catch (e) {}
          }
        }
        return saveKeyPromise.then(function () {
          list = list.filter(function (item) { return item && item.id !== p.id; });
          list.unshift(p);
          localStorage.setItem('him.sshProfiles', JSON.stringify(list));
          return p;
        });
      },
      deleteProfile: function (id) {
        var list = [];
        try {
          list = JSON.parse(localStorage.getItem('him.sshProfiles') || '[]');
          if (!Array.isArray(list)) list = [];
        } catch (e) {
          list = [];
        }
        var found = list.find(function (item) { return item && item.id === id; });
        if (found && found.keyName) {
          if (IS_NATIVE && typeof N.keystoreDelete === 'function') {
            try { N.keystoreDelete(found.keyName); } catch (e) {}
          } else {
            localStorage.removeItem('him.ks.' + found.keyName);
          }
        }
        list = list.filter(function (item) { return item && item.id !== id; });
        localStorage.setItem('him.sshProfiles', JSON.stringify(list));
        return Promise.resolve({ ok: true });
      },
      test: function (host, port) {
        if (IS_NATIVE && typeof N.sshTestConnection === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.sshTestConnection(String(host || ''), Number(port) || 22)));
          } catch (e) {
            return Promise.resolve({ ok: false, error: String(e.message || e) });
          }
        }
        return Promise.resolve({ ok: false, error: 'SSH test runs inside the Android app.' });
      },
      buildCommand: function (profile) {
        var p = profile || {};
        if (IS_NATIVE && typeof N.sshBuildCommand === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.sshBuildCommand(
              String(p.host || ''),
              Number(p.port) || 22,
              String(p.user || ''),
              String(p.keyName || ''),
              String(p.remotePath || '')
            )));
          } catch (e) {
            return Promise.resolve({ ok: false, error: String(e.message || e) });
          }
        }
        var target = (p.user ? p.user + '@' : '') + (p.host || '');
        return Promise.resolve({
          ok: true,
          sshInstalled: false,
          command: 'ssh -tt -p ' + (Number(p.port) || 22) + ' ' + target,
          target: target,
        });
      },
    },
    keystore: {
      set: function (key, value) {
        if (IS_NATIVE && typeof N.keystoreSet === 'function') {
          return Promise.resolve(nc('keystoreSet', String(key), String(value)));
        }
        try {
          localStorage.setItem('him.ks.' + key, String(value));
        } catch (e) { /* ignore */ }
        return Promise.resolve({ ok: true });
      },
      has: function (key) {
        if (IS_NATIVE && typeof N.keystoreHas === 'function') {
          try {
            return Promise.resolve(Boolean(JSON.parse(N.keystoreHas(String(key))).exists));
          } catch (e) {
            return Promise.resolve(false);
          }
        }
        return Promise.resolve(localStorage.getItem('him.ks.' + key) !== null);
      },
      delete: function (key) {
        if (IS_NATIVE && typeof N.keystoreDelete === 'function') {
          N.keystoreDelete(String(key));
        } else {
          localStorage.removeItem('him.ks.' + key);
        }
        return Promise.resolve({ ok: true });
      },
      list: function () {
        if (IS_NATIVE && typeof N.keystoreList === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.keystoreList()).keys || []);
          } catch (e) {
            return Promise.resolve([]);
          }
        }
        var keys = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf('him.ks.') === 0) keys.push(k.slice(7));
        }
        return Promise.resolve(keys);
      },
    },
    workspaces: {
      listRecent: function () {
        var recent = [];
        try {
          recent = JSON.parse(localStorage.getItem('him.recentWorkspaces') || '[]');
        } catch (e) {
          recent = [];
        }
        if (!Array.isArray(recent)) recent = [];
        // Merge ~/projects entries when native
        if (IS_NATIVE && typeof N.listProjects === 'function') {
          try {
            var res = JSON.parse(N.listProjects());
            var projects = res && res.ok ? (res.projects || []) : [];
            var map = {};
            recent.forEach(function (r) { if (r && r.path) map[r.path] = r; });
            projects.forEach(function (p) {
              if (!map[p.path]) {
                map[p.path] = {
                  name: p.name,
                  path: p.path,
                  isRepo: Boolean(p.isRepo),
                  branch: p.branch || null,
                  modifiedCount: p.modifiedCount || 0,
                  lastOpened: p.lastModified || Date.now(),
                };
              } else {
                map[p.path].isRepo = Boolean(p.isRepo);
                map[p.path].branch = p.branch || map[p.path].branch || null;
                map[p.path].modifiedCount = p.modifiedCount || 0;
              }
            });
            recent = Object.keys(map).map(function (k) { return map[k]; });
          } catch (e) { /* ignore */ }
        }
        if (recent.length === 0) {
          recent.push({ name: 'workspace', path: DEFAULT_WORKSPACE, isRepo: false, branch: null, modifiedCount: 0, lastOpened: Date.now() });
        }
        recent.sort(function (a, b) { return (b.lastOpened || 0) - (a.lastOpened || 0); });
        return Promise.resolve(recent);
      },
      summary: function (path) {
        if (IS_NATIVE && typeof N.workspaceSummary === 'function') {
          try {
            return Promise.resolve(JSON.parse(N.workspaceSummary(String(path))));
          } catch (e) { /* fallback */ }
        }
        return Promise.resolve({ ok: true, path: path, exists: true, isRepo: false, branch: null, modifiedCount: 0 });
      },
      setCurrent: function (path) {
        var target = String(path || DEFAULT_WORKSPACE);
        var cfg = readConfig();
        cfg.lastWorkspace = target;
        localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
        guardRoot = normalizeAbsolute(target);
        // Record in recent workspaces
        var recent = [];
        try {
          recent = JSON.parse(localStorage.getItem('him.recentWorkspaces') || '[]');
        } catch (e) { recent = []; }
        if (!Array.isArray(recent)) recent = [];
        recent = recent.filter(function (r) { return r && r.path !== target; });
        recent.unshift({
          name: basename(target) || 'workspace',
          path: target,
          lastOpened: Date.now(),
          branch: null,
          modifiedCount: 0,
        });
        localStorage.setItem('him.recentWorkspaces', JSON.stringify(recent.slice(0, 25)));
        emitLocal('workspace:change', { path: target });
        return Promise.resolve({ ok: true, path: target });
      },
      getState: function (path) {
        var key = 'him.wsState.' + String(path || readCurrentWorkspace());
        try {
          return JSON.parse(localStorage.getItem(key) || '{}') || {};
        } catch (e) {
          return {};
        }
      },
      saveState: function (path, state) {
        var key = 'him.wsState.' + String(path || readCurrentWorkspace());
        try {
          var prev = JSON.parse(localStorage.getItem(key) || '{}') || {};
          var merged = Object.assign({}, prev, state || {});
          localStorage.setItem(key, JSON.stringify(merged));
        } catch (e) { /* ignore */ }
      },
      onChange: function (cb) {
        return on('workspace:change', cb);
      },
    },
    window: {
      minimize: function () {},
      maximize: function () {},
      close: function () {
        try {
          N.exitApp();
        } catch (error) {
          /* ignore */
        }
      },
      isMaximized: function () {
        return Promise.resolve(false);
      },
      onMaximizedChange: noopUnsub,
    },
    app: {
      openExternal: function (url) {
        try {
          N.openExternal(String(url));
        } catch (error) {
          /* ignore */
        }
        return Promise.resolve();
      },
      showItemInFolder: function () {},
      initialWorkspace: function () {
        return Promise.resolve(readCurrentWorkspace());
      },
      initialLaunch: function () {
        return Promise.resolve({ workspace: readCurrentWorkspace(), file: null });
      },
      onOpenTarget: noopUnsub,
    },
    clipboard: {
      readText: function () {
        if (navigator.clipboard && navigator.clipboard.readText) {
          return navigator.clipboard.readText().catch(function () {
            return String(N.readClipboard() || '');
          });
        }
        return Promise.resolve(String(N.readClipboard() || ''));
      },
      writeText: function (text) {
        var value = String(text == null ? '' : text);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(value).catch(function () {
            N.copyToClipboard(value);
          });
        }
        N.copyToClipboard(value);
        return Promise.resolve();
      },
    },
  };

  window.him = api;

  // Tell CSS/JS which shell we are in (him-mobile.css keys off these classes).
  try {
    var root = document.documentElement;
    root.classList.add(IS_NATIVE ? 'him-android' : 'him-webfallback');
    if (IS_NATIVE) {
      var info = JSON.parse(N.getInfo());
      root.setAttribute('data-him-platform', 'android');
      root.setAttribute('data-him-sdk', String(info.sdkInt || 0));
    }
  } catch (error) {
    /* cosmetic only */
  }

  // --------------------------------------------------------------------------
  // Web fallback (desktop browser preview): same method names as HimNative,
  // backed by localStorage + fetch. Never used inside the APK.
  // --------------------------------------------------------------------------
  function createWebFallback() {
    var FS_KEY = 'him.web.fs.v1';
    var files = null;
    var streams = new Map();

    function load() {
      if (files) return files;
      try {
        files = JSON.parse(localStorage.getItem(FS_KEY) || 'null');
      } catch (error) {
        files = null;
      }
      if (!files) {
        files = {
          '/him/workspace/README.md': '# HIM+ UDE — web preview\n\nThis is the browser preview of the Android bridge.\n',
          '/him/workspace/src/hello.py': 'def greet(name: str) -> str:\n    return f"Hello, {name}!"\n',
        };
        save();
      }
      return files;
    }
    function save() {
      try {
        localStorage.setItem(FS_KEY, JSON.stringify(files));
      } catch (error) {
        /* ignore quota */
      }
    }
    function emit(payload) {
      setTimeout(function () {
        if (window.__himNativeEmit) window.__himNativeEmit(JSON.stringify(payload));
      }, 0);
    }
    function ok(extra) {
      return JSON.stringify(Object.assign({ ok: true }, extra || {}));
    }
    function fail(message) {
      return JSON.stringify({ ok: false, error: message });
    }
    function isDir(path) {
      var prefix = path === '/' ? '/' : path + '/';
      return Object.keys(files).some(function (k) {
        return k.indexOf(prefix) === 0;
      });
    }
    function children(path) {
      var prefix = path === '/' ? '/' : path + '/';
      var names = {};
      Object.keys(files).forEach(function (k) {
        if (k.indexOf(prefix) !== 0) return;
        var rest = k.slice(prefix.length);
        var idx = rest.indexOf('/');
        var name = idx >= 0 ? rest.slice(0, idx) : rest;
        if (name) names[name] = idx >= 0 || isDir(prefix + name);
      });
      return Object.keys(names).map(function (name) {
        return { name: name, isDirectory: names[name], size: names[name] ? undefined : (files[prefix + name] || '').length };
      });
    }
    return {
      fsReadDir: function (path) {
        try {
          load();
          if (!isDir(path)) return fail('Read directory failed: "' + path + '" does not exist.');
          var entries = children(path).sort(function (a, b) {
            if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
          });
          return ok({ entries: entries });
        } catch (error) {
          return fail(error.message);
        }
      },
      fsReadFile: function (path) {
        load();
        if (!(path in files)) return fail('Read file failed: "' + path + '" does not exist.');
        var content = files[path];
        return ok({ content: content, size: content.length, binary: false });
      },
      fsReadBase64: function (path) {
        load();
        if (!(path in files)) return fail('Read file failed: "' + path + '" does not exist.');
        var content = files[path];
        var bytes = /^data:.*;base64,(.*)$/.test(content) ? content.split(',')[1] : btoa(unescape(encodeURIComponent(content)));
        return ok({ base64: bytes, size: content.length });
      },
      fsWriteFile: function (path, content) {
        load();
        files[path] = content;
        save();
        return ok();
      },
      fsWriteBase64: function (path, b64) {
        load();
        files[path] = 'data:application/octet-stream;base64,' + b64;
        save();
        return ok({ size: b64.length });
      },
      fsCreate: function (path, kind) {
        load();
        if (kind === 'directory') {
          files[path + '/.keep'] = '';
        } else {
          if (path in files) return fail('Create failed: "' + path + '" already exists.');
          files[path] = '';
        }
        save();
        return ok();
      },
      fsRename: function (from, to) {
        load();
        if (!(from in files)) return fail('Rename failed.');
        files[to] = files[from];
        delete files[from];
        save();
        return ok();
      },
      fsCopy: function (from, toDir) {
        load();
        if (!(from in files)) return fail('Copy failed.');
        var name = from.slice(from.lastIndexOf('/') + 1);
        var target = toDir + '/' + name;
        files[target] = files[from];
        save();
        return ok({ path: target });
      },
      fsTrash: function (path) {
        load();
        Object.keys(files).forEach(function (k) {
          if (k === path || k.indexOf(path + '/') === 0) delete files[k];
        });
        save();
        return ok();
      },
      fsExists: function (path) {
        load();
        return ok({ exists: path in files || isDir(path) });
      },
      fsStat: function (path) {
        load();
        return ok({ exists: path in files || isDir(path), isDirectory: isDir(path), isFile: path in files, size: (files[path] || '').length });
      },
      fsListFiles: function (root, limit) {
        load();
        var prefix = root === '/' ? '/' : root + '/';
        var list = Object.keys(files)
          .filter(function (k) {
            return k.indexOf(prefix) === 0 && !k.endsWith('/.keep');
          })
          .map(function (k) {
            return k.slice(prefix.length);
          })
          .sort();
        return ok({ files: list.slice(0, limit || 4000) });
      },
      httpRequestAsync: function (id, method, url, headersJson, body, timeoutMs) {
        var controller = new AbortController();
        var timer = setTimeout(function () {
          controller.abort();
        }, timeoutMs || 30000);
        fetch(url, {
          method: method,
          headers: JSON.parse(headersJson || '{}'),
          body: body || undefined,
          signal: controller.signal,
        })
          .then(function (res) {
            clearTimeout(timer);
            return res.text().then(function (text) {
              var headers = {};
              res.headers.forEach(function (value, key) {
                headers[key.toLowerCase()] = value;
              });
              emit({ kind: 'http', id: id, status: res.status, headers: headers, body: text });
            });
          })
          .catch(function (error) {
            clearTimeout(timer);
            emit({ kind: 'http', id: id, error: error.message || 'network error' });
          });
      },
      httpStreamStart: function (id, url, headersJson, body) {
        var controller = new AbortController();
        streams.set(id, controller);
        fetch(url, { method: 'POST', headers: JSON.parse(headersJson || '{}'), body: body, signal: controller.signal })
          .then(function (res) {
            if (!res.ok) {
              return res.text().then(function (text) {
                streams.delete(id);
                emit({ kind: 'stream', id: id, type: 'httpError', status: res.status, body: text });
              });
            }
            emit({ kind: 'stream', id: id, type: 'status', status: res.status });
            var reader = res.body.getReader();
            var decoder = new TextDecoder();
            var buffer = '';
            function pump() {
              return reader.read().then(function (chunk) {
                if (chunk.done) {
                  if (buffer) emit({ kind: 'stream', id: id, type: 'line', data: buffer });
                  streams.delete(id);
                  emit({ kind: 'stream', id: id, type: 'end' });
                  return;
                }
                buffer += decoder.decode(chunk.value, { stream: true });
                var lines = buffer.split('\n');
                buffer = lines.pop() || '';
                lines.forEach(function (line) {
                  emit({ kind: 'stream', id: id, type: 'line', data: line.replace(/\r$/, '') });
                });
                return pump();
              });
            }
            return pump();
          })
          .catch(function (error) {
            streams.delete(id);
            if (controller.signal.aborted) emit({ kind: 'stream', id: id, type: 'aborted' });
            else emit({ kind: 'stream', id: id, type: 'error', message: error.message || 'network error' });
          });
      },
      httpAbort: function (id) {
        var controller = streams.get(id);
        if (controller) controller.abort();
      },
      confirm: function (id, title, message, confirmLabel) {
        var result = window.confirm((title ? title + '\n\n' : '') + (message || ''));
        emit({ kind: 'confirm', id: id, result: result });
      },
      pickFolder: function (id) {
        emit({ kind: 'folder', id: id, path: '/him/workspace' });
      },
      openExternal: function (url) {
        window.open(url, '_blank', 'noopener');
      },
      copyToClipboard: function (text) {
        if (navigator.clipboard) navigator.clipboard.writeText(text);
      },
      readClipboard: function () {
        return '';
      },
      toast: function (message) {
        console.log('[toast]', message);
      },
      getInfo: function () {
        return JSON.stringify({ ok: true, sdkInt: 0, model: 'web-preview' });
      },
      exitApp: function () {},
      execRun: function (runId, command, cwd) {
        emit({
          kind: 'exec',
          runId: runId,
          type: 'exit',
          code: 127,
          stdout: '',
          stderr: 'Commands run inside the Android app (system shell + embedded Python). This browser preview has no shell.\n',
          timedOut: false,
          killed: false,
        });
      },
      execKill: function () {},
      pyNotebookExec: function () {
        return JSON.stringify({ ok: false, error: 'Python runs inside the Android app. This browser preview has no interpreter.', executionCount: null, outputs: [] });
      },
    };
  }
})();

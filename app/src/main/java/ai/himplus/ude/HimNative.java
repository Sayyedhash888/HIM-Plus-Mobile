package ai.himplus.ude;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Native half of the HIM+ UDE Android bridge.
 *
 * The renderer (the real HIM+ UDE React app, bundled under assets/www) talks to
 * this class through window.him, which is implemented in JS (him-mobile.js).
 * Everything here is deliberately dependency-light: app-private file storage
 * rooted at /him/workspace and /him/attachments, plus HttpURLConnection for
 * provider calls (WebView fetch() would be blocked by CORS on most providers).
 */
public class HimNative {

    private static final String TAG = "HimNative";
    private static final int MAX_READ_BYTES = 4 * 1024 * 1024;
    private static final int MAX_IMAGE_BYTES = 25 * 1024 * 1024;
    private static final int MAX_BINARY_BYTES = 50 * 1024 * 1024;
    private static final int MAX_LIST_FILES = 5000;

    private static final Set<String> IGNORED_DIRS = new HashSet<>(Arrays.asList(
            ".git", "node_modules", "dist", "dist-electron", "build", "out", ".next",
            ".nuxt", ".turbo", ".cache", ".venv", "venv", "__pycache__", "coverage",
            ".idea", ".him-worktrees", ".npm-cache", ".electron-cache", ".yarn",
            ".pnpm-store", "bin", "obj"
    ));

    private final Activity activity;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicInteger streamCounter = new AtomicInteger(0);
    private final Map<String, HttpURLConnection> activeStreams = new ConcurrentHashMap<>();
    private final Map<String, Boolean> abortedStreams = new ConcurrentHashMap<>();

    private final StorageManagerHelper storage;
    private final CredentialStore credentials;
    private final TermuxEnvManager termux;
    private final GitRunner gitRunner;
    private final PtySessionManager ptyManager;
    private final SshManager sshManager;
    private final CopilotManager copilotManager;

    HimNative(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
        // Belt and braces alongside the per-request "Connection: close" header.
        System.setProperty("http.keepAlive", "false");
        this.storage = new StorageManagerHelper(activity);
        this.credentials = new CredentialStore(activity);
        this.termux = new TermuxEnvManager(activity, storage, credentials);
        this.gitRunner = new GitRunner(storage, termux, credentials);
        this.sshManager = new SshManager(storage, termux, credentials);
        this.ptyManager = new PtySessionManager(storage, termux, new PtySessionManager.EventCallback() {
            @Override
            public void onData(String sessionId, String data) {
                try {
                    JSONObject e = new JSONObject();
                    e.put("kind", "pty");
                    e.put("id", sessionId);
                    e.put("type", "data");
                    e.put("data", data);
                    emit(e);
                } catch (Exception ignored) {
                }
            }

            @Override
            public void onExit(String sessionId, int code) {
                try {
                    JSONObject e = new JSONObject();
                    e.put("kind", "pty");
                    e.put("id", sessionId);
                    e.put("type", "exit");
                    e.put("code", code);
                    emit(e);
                } catch (Exception ignored) {
                }
            }
        });
        this.copilotManager = new CopilotManager(credentials, status -> {
            try {
                JSONObject e = new JSONObject();
                e.put("kind", "copilot");
                e.put("type", "status");
                e.put("status", status);
                emit(e);
            } catch (Exception ignored) {
            }
        });
        ensureStorage();
    }

    public void cleanup() {
        try {
            storage.stopAllWatches();
        } catch (Exception ignored) {
        }
        try {
            ptyManager.disposeAll();
        } catch (Exception ignored) {
        }
        try {
            copilotManager.cleanup();
        } catch (Exception ignored) {
        }
    }

    public void onPermissionResult() {
        storage.ensureStorageSymlink();
        try {
            JSONObject e = storage.getStatusJson();
            e.put("kind", "storageStatus");
            emit(e);
        } catch (Exception ignored) {
        }
    }

    /**
     * Boots the embedded CPython on first use (Chaquopy). Lazy on purpose:
     * interpreter start-up costs a couple of seconds and most sessions never
     * run Python, so app launch stays fast.
     */
    private void ensurePython() {
        if (Python.isStarted()) return;
        synchronized (HimNative.class) {
            if (!Python.isStarted()) {
                Python.start(new com.chaquo.python.android.AndroidPlatform(activity));
            }
        }
    }

    // ------------------------------------------------------------------ storage

    private File workspaceDir() {
        return new File(activity.getFilesDir(), "workspace");
    }

    private File attachmentsDir() {
        return new File(activity.getFilesDir(), "attachments");
    }

    private void ensureStorage() {
        storage.ensureLayout();
        File ws = workspaceDir();
        String[] existing = ws.list();
        if (existing == null || existing.length == 0) {
            seedWorkspace(ws);
        }
    }

    private void seedWorkspace(File ws) {
        try {
            writeText(new File(ws, "README.md"), seedReadme());
            File src = new File(ws, "src");
            //noinspection ResultOfMethodCallIgnored
            src.mkdirs();
            writeText(new File(src, "hello.py"), seedPython());
            writeText(new File(src, "notes.md"), seedNotes());
        } catch (IOException ignored) {
            // Seeding is a nicety; an empty workspace still works.
        }
    }

    private static String seedReadme() {
        return "# HIM+ UDE on Android\n\n"
                + "This workspace lives in the app's private storage (`/him/workspace`).\n"
                + "It is the folder the agent and the editor read and write.\n\n"
                + "## Try it\n\n"
                + "1. Open **Settings** (top right, or the workspace menu) and add an\n"
                + "   OpenAI-compatible provider: base URL, API key, then fetch models.\n"
                + "2. Switch to **Agent** mode and ask for a change, for example:\n"
                + "   \"Read src/hello.py and add a function that reverses a string.\"\n"
                + "3. Review the diff card, approve it, and the file is written here.\n\n"
                + "## What works in this build\n\n"
                + "- Agent chat with streaming, reasoning, tool calls and approval gates\n"
                + "- File tools (read, write, create, rename, delete, search) inside `/him/workspace`\n"
                + "- Editor with Monaco, image viewer and attachments\n"
                + "- BYOK providers over HTTP or HTTPS (including LAN endpoints)\n"
                + "- Shell commands via `/system/bin/sh` (ls, cat, grep, sed, ...)\n"
                + "- Python 3 (embedded CPython + standard library): `python3 src/hello.py`,\n"
                + "  `python3 -m py_compile src/hello.py`, and notebook cells\n\n"
                + "## What is desktop-only\n\n"
                + "C/C++ compilation (no clang toolchain bundled), git, LSP servers,\n"
                + "MCP/ACP agents, Jupyter kernels beyond plain Python cells, the Python\n"
                + "debugger and full-screen terminal programs. Their entry points stay\n"
                + "visible and report that they are unavailable here.\n";
    }

    private static String seedPython() {
        return "def greet(name: str) -> str:\n"
                + "    return f\"Hello, {name}!\"\n\n\n"
                + "if __name__ == \"__main__\":\n"
                + "    print(greet(\"HIM+ UDE\"))\n";
    }

    private static String seedNotes() {
        return "# Scratch notes\n\n"
                + "- Ask the agent to edit this file and watch the diff card.\n"
                + "- Open the file in the IDE view to edit it by hand.\n";
    }

    private static void writeText(File file, String content) throws IOException {
        File parent = file.getParentFile();
        if (parent != null) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }

    /** Maps virtual (/him/...), tilde (~/...), and real POSIX paths via StorageManagerHelper. */
    private File resolve(String virtualPath) throws IOException {
        return storage.resolve(virtualPath);
    }

    private String toVirtual(File file, String bucket) throws IOException {
        if ("attachments".equals(bucket)) {
            File base = attachmentsDir();
            String baseCanon = base.getCanonicalPath();
            String canon = file.getCanonicalPath();
            String rel = canon.equals(baseCanon) ? "" : canon.substring(baseCanon.length() + 1);
            return "/him/attachments" + (rel.isEmpty() ? "" : "/" + rel.replace(File.separatorChar, '/'));
        }
        return storage.toDisplayPath(file);
    }

    private static String fail(String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", message);
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    private static JSONObject ok() {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static String friendly(Exception e, String action, String target) {
        String m = e.getMessage() == null ? "unknown error" : e.getMessage();
        if (m.startsWith("Access outside") || m.startsWith("Path traversal")) return m;
        if (!new File(target).exists()) return action + " failed: \"" + target + "\" does not exist.";
        return action + " failed: " + m;
    }

    // ------------------------------------------------------------------ file system

    @JavascriptInterface
    public String fsReadDir(String dirPath) {
        try {
            File dir = resolve(dirPath);
            if (!dir.exists()) return fail("Read directory failed: \"" + dirPath + "\" does not exist.");
            if (!dir.isDirectory()) return fail("Read directory failed: \"" + dirPath + "\" is not a directory.");
            File[] children = dir.listFiles();
            if (children == null) children = new File[0];
            List<JSONObject> entries = new ArrayList<>();
            for (File child : children) {
                String name = child.getName();
                if (name.equals(".git") || name.equals(".DS_Store")) continue;
                JSONObject entry = new JSONObject();
                entry.put("name", name);
                entry.put("isDirectory", child.isDirectory());
                if (child.isFile()) entry.put("size", child.length());
                entries.add(entry);
            }
            Collections.sort(entries, (a, b) -> {
                boolean da = a.optBoolean("isDirectory");
                boolean db = b.optBoolean("isDirectory");
                if (da != db) return da ? -1 : 1;
                return a.optString("name").compareToIgnoreCase(b.optString("name"));
            });
            JSONObject out = ok();
            out.put("entries", new JSONArray(entries));
            return out.toString();
        } catch (Exception e) {
            return fail(e.getMessage() == null ? "Read directory failed." : e.getMessage()).toString();
        }
    }

    @JavascriptInterface
    public String fsReadFile(String filePath) {
        try {
            File file = resolve(filePath);
            if (!file.exists()) return fail("Read file failed: \"" + filePath + "\" does not exist.");
            if (!file.isFile()) return fail("Read file failed: \"" + filePath + "\" is not a file.");
            long size = file.length();
            if (size > MAX_READ_BYTES) {
                return fail("File is " + String.format("%.1f", size / 1024.0 / 1024.0)
                        + " MB - the preview limit is 4 MB.").toString();
            }
            byte[] bytes = readAllBytes(file);
            boolean binary = isProbablyBinary(bytes);
            JSONObject out = ok();
            out.put("content", binary ? "" : new String(bytes, StandardCharsets.UTF_8));
            out.put("size", bytes.length);
            out.put("binary", binary);
            return out.toString();
        } catch (Exception e) {
            return fail(friendly(e, "Read file", filePath)).toString();
        }
    }

    @JavascriptInterface
    public String fsReadBase64(String filePath, boolean image) {
        try {
            File file = resolve(filePath);
            if (!file.exists()) return fail("Read file failed: \"" + filePath + "\" does not exist.");
            if (!file.isFile()) return fail("Read file failed: \"" + filePath + "\" is not a file.");
            long limit = image ? MAX_IMAGE_BYTES : MAX_BINARY_BYTES;
            if (file.length() > limit) {
                return fail("File is " + String.format("%.1f", file.length() / 1024.0 / 1024.0)
                        + " MB - the limit is " + (limit / 1024 / 1024) + " MB.").toString();
            }
            byte[] bytes = readAllBytes(file);
            JSONObject out = ok();
            out.put("base64", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP));
            out.put("size", bytes.length);
            return out.toString();
        } catch (Exception e) {
            return fail(friendly(e, "Read file", filePath)).toString();
        }
    }

    @JavascriptInterface
    public String fsWriteFile(String filePath, String content) {
        try {
            File file = resolve(filePath);
            if (file.isDirectory()) return fail("Write file failed: \"" + filePath + "\" is a directory.").toString();
            writeText(file, content == null ? "" : content);
            return ok().toString();
        } catch (Exception e) {
            return fail(friendly(e, "Write file", filePath)).toString();
        }
    }

    @JavascriptInterface
    public String fsWriteBase64(String filePath, String base64) {
        try {
            File file = resolve(filePath);
            File parent = file.getParentFile();
            if (parent != null) {
                //noinspection ResultOfMethodCallIgnored
                parent.mkdirs();
            }
            byte[] bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write(bytes);
            }
            JSONObject out = ok();
            out.put("size", bytes.length);
            return out.toString();
        } catch (Exception e) {
            return fail("Write file failed: " + e.getMessage()).toString();
        }
    }

    @JavascriptInterface
    public String fsCreate(String targetPath, String kind) {
        try {
            File target = resolve(targetPath);
            if (target.exists()) return fail("Create failed: \"" + targetPath + "\" already exists.").toString();
            if ("directory".equals(kind)) {
                if (!target.mkdirs()) return fail("Create folder failed: \"" + targetPath + "\".").toString();
            } else {
                File parent = target.getParentFile();
                if (parent != null) {
                    //noinspection ResultOfMethodCallIgnored
                    parent.mkdirs();
                }
                if (!target.createNewFile()) return fail("Create file failed: \"" + targetPath + "\".").toString();
            }
            return ok().toString();
        } catch (Exception e) {
            return fail(friendly(e, "Create", targetPath)).toString();
        }
    }

    @JavascriptInterface
    public String fsRename(String oldPath, String newPath) {
        try {
            File from = resolve(oldPath);
            File to = resolve(newPath);
            if (!from.exists()) return fail("Rename failed: \"" + oldPath + "\" does not exist.").toString();
            if (to.exists()) return fail("Rename failed: \"" + newPath + "\" already exists.").toString();
            File parent = to.getParentFile();
            if (parent != null) {
                //noinspection ResultOfMethodCallIgnored
                parent.mkdirs();
            }
            if (!from.renameTo(to)) return fail("Rename failed: \"" + oldPath + "\".").toString();
            return ok().toString();
        } catch (Exception e) {
            return fail(friendly(e, "Rename", oldPath)).toString();
        }
    }

    @JavascriptInterface
    public String fsCopy(String sourcePath, String targetDirPath) {
        try {
            File from = resolve(sourcePath);
            File destDir = resolve(targetDirPath);
            if (!from.exists()) return fail("Copy failed: \"" + sourcePath + "\" does not exist.").toString();
            if (!destDir.isDirectory()) return fail("Copy failed: \"" + targetDirPath + "\" is not a directory.").toString();
            String destCanon = destDir.getCanonicalPath();
            String fromCanon = from.getCanonicalPath();
            if (from.isDirectory() && (destCanon.equals(fromCanon) || destCanon.startsWith(fromCanon + File.separator))) {
                return fail("Cannot copy a folder into itself.").toString();
            }
            String name = from.getName();
            String stem = name;
            String ext = "";
            if (from.isFile()) {
                int dot = name.lastIndexOf('.');
                if (dot > 0) {
                    stem = name.substring(0, dot);
                    ext = name.substring(dot);
                }
            }
            File candidate = new File(destDir, name);
            for (int i = 1; i < 1000 && candidate.exists(); i++) {
                String suffix = i == 1 ? " copy" : " copy " + i;
                candidate = new File(destDir, stem + suffix + ext);
            }
            copyRecursive(from, candidate);
            JSONObject out = ok();
            out.put("path", toVirtual(candidate, targetDirPath.startsWith("/him/attachments") ? "attachments" : "workspace"));
            return out.toString();
        } catch (Exception e) {
            return fail(friendly(e, "Copy", sourcePath)).toString();
        }
    }

    private static void copyRecursive(File from, File to) throws IOException {
        if (from.isDirectory()) {
            //noinspection ResultOfMethodCallIgnored
            to.mkdirs();
            File[] children = from.listFiles();
            if (children != null) {
                for (File child : children) {
                    copyRecursive(child, new File(to, child.getName()));
                }
            }
            return;
        }
        File parent = to.getParentFile();
        if (parent != null) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    @JavascriptInterface
    public String fsTrash(String targetPath) {
        try {
            File target = resolve(targetPath);
            if (!target.exists()) return fail("Delete failed: \"" + targetPath + "\" does not exist.").toString();
            deleteRecursive(target);
            return ok().toString();
        } catch (Exception e) {
            return fail(friendly(e, "Delete", targetPath)).toString();
        }
    }

    private static void deleteRecursive(File file) throws IOException {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteRecursive(child);
            }
        }
        if (!file.delete() && file.exists()) throw new IOException("Could not delete " + file.getName());
    }

    @JavascriptInterface
    public String fsExists(String targetPath) {
        try {
            File target = resolve(targetPath);
            JSONObject out = ok();
            out.put("exists", target.exists());
            return out.toString();
        } catch (Exception e) {
            JSONObject out = ok();
            try {
                out.put("exists", false);
            } catch (Exception ignored) {
            }
            return out.toString();
        }
    }

    @JavascriptInterface
    public String fsStat(String targetPath) {
        try {
            File target = resolve(targetPath);
            JSONObject out = ok();
            out.put("exists", target.exists());
            out.put("isDirectory", target.isDirectory());
            out.put("isFile", target.isFile());
            out.put("size", target.isFile() ? target.length() : 0);
            return out.toString();
        } catch (Exception e) {
            return fail(e.getMessage() == null ? "Stat failed." : e.getMessage()).toString();
        }
    }

    @JavascriptInterface
    public String fsListFiles(String rootPath, int limit) {
        try {
            File root = resolve(rootPath);
            if (!root.isDirectory()) return fail("List workspace failed: \"" + rootPath + "\" is not a directory.").toString();
            int max = limit > 0 ? Math.min(limit, MAX_LIST_FILES) : MAX_LIST_FILES;
            List<String> results = new ArrayList<>();
            String rootCanon = root.getCanonicalPath();
            walk(root, rootCanon, results, max);
            Collections.sort(results);
            JSONObject out = ok();
            out.put("files", new JSONArray(results));
            return out.toString();
        } catch (Exception e) {
            return fail(e.getMessage() == null ? "List workspace failed." : e.getMessage()).toString();
        }
    }

    private static void walk(File dir, String rootCanon, List<String> results, int max) {
        if (results.size() >= max) return;
        File[] children = dir.listFiles();
        if (children == null) return;
        List<File> dirs = new ArrayList<>();
        for (File child : children) {
            if (results.size() >= max) return;
            if (child.getName().equals(".DS_Store")) continue;
            if (child.isDirectory()) {
                if (!IGNORED_DIRS.contains(child.getName())) dirs.add(child);
            } else if (child.isFile()) {
                try {
                    String canon = child.getCanonicalPath();
                    String rel = canon.substring(rootCanon.length() + 1).replace(File.separatorChar, '/');
                    results.add(rel);
                } catch (IOException ignored) {
                }
            }
        }
        for (File d : dirs) walk(d, rootCanon, results, max);
    }

    private static boolean isProbablyBinary(byte[] bytes) {
        int end = Math.min(bytes.length, 8192);
        for (int i = 0; i < end; i++) {
            if (bytes[i] == 0) return true;
        }
        return false;
    }

    private static byte[] readAllBytes(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    // ------------------------------------------------------------------ http (async, event based)

    private void emit(JSONObject payload) {
        final String js = "window.__himNativeEmit(" + JSONObject.quote(payload.toString()) + ");";
        main.post(() -> {
            if (webView != null) webView.evaluateJavascript(js, null);
        });
    }

    private static void applyHeaders(HttpURLConnection conn, String headersJson) {
        if (headersJson == null || headersJson.isEmpty()) return;
        try {
            JSONObject headers = new JSONObject(headersJson);
            Iterator<String> keys = headers.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                String value = headers.optString(key, null);
                if (key == null || key.trim().isEmpty() || value == null) continue;
                conn.setRequestProperty(key, value);
            }
        } catch (Exception ignored) {
        }
    }

    private static JSONObject headersToJson(HttpURLConnection conn) {
        JSONObject headers = new JSONObject();
        try {
            Map<String, List<String>> map = conn.getHeaderFields();
            for (Map.Entry<String, List<String>> entry : map.entrySet()) {
                if (entry.getKey() == null || entry.getValue() == null || entry.getValue().isEmpty()) continue;
                headers.put(entry.getKey().toLowerCase(), entry.getValue().get(0));
            }
        } catch (Exception ignored) {
        }
        return headers;
    }

    private static String readStream(InputStream in, int maxBytes) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
            if (out.size() > maxBytes) break;
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    /**
     * One-shot HTTP request (JSON discovery, web.fetch). Emits
     * {kind:"http", id, status, headers, body} or {kind:"http", id, error}.
     */
    @JavascriptInterface
    public void httpRequestAsync(String id, String method, String url, String headersJson, String body, int timeoutMs) {
        final int timeout = timeoutMs > 0 ? timeoutMs : 30000;
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod(method == null ? "GET" : method);
                conn.setConnectTimeout(Math.min(timeout, 30000));
                conn.setReadTimeout(timeout);
                conn.setInstanceFollowRedirects(true);
                // No keep-alive pooling: a stale pooled connection makes the
                // next POST fail with "unexpected end of stream" (OkHttp cannot
                // replay a streaming body). Each request gets a fresh socket.
                conn.setRequestProperty("Connection", "close");
                applyHeaders(conn, headersJson);
                if (body != null && !body.isEmpty()) {
                    conn.setDoOutput(true);
                    byte[] payload = body.getBytes(StandardCharsets.UTF_8);
                    try (OutputStream out = conn.getOutputStream()) {
                        out.write(payload);
                    }
                }
                int status = conn.getResponseCode();
                InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                String text = readStream(stream, 6 * 1024 * 1024);
                JSONObject event = new JSONObject();
                event.put("kind", "http");
                event.put("id", id);
                event.put("status", status);
                event.put("headers", headersToJson(conn));
                event.put("body", text);
                emit(event);
            } catch (Exception e) {
                try {
                    JSONObject event = new JSONObject();
                    event.put("kind", "http");
                    event.put("id", id);
                    event.put("error", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                    emit(event);
                } catch (Exception ignored) {
                }
            } finally {
                if (conn != null) conn.disconnect();
            }
        }, "him-http-" + id).start();
    }

    /**
     * Streaming POST for chat completions (SSE). Emits
     *   {kind:"stream", id, type:"status", status}
     *   {kind:"stream", id, type:"line", data}
     *   {kind:"stream", id, type:"end"}
     *   {kind:"stream", id, type:"httpError", status, body}
     *   {kind:"stream", id, type:"error", message}
     *   {kind:"stream", id, type:"aborted"}
     */
    @JavascriptInterface
    public void httpStreamStart(String id, String url, String headersJson, String body) {
        abortedStreams.remove(id);
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(120_000);
                conn.setReadTimeout(90_000);
                conn.setDoOutput(true);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Connection", "close");
                conn.setRequestProperty("Content-Type", "application/json");
                applyHeaders(conn, headersJson);
                activeStreams.put(id, conn);
                byte[] payload = body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(payload);
                }
                int status = conn.getResponseCode();
                if (status >= 400) {
                    String errText = readStream(conn.getErrorStream(), 64 * 1024);
                    JSONObject event = new JSONObject();
                    event.put("kind", "stream");
                    event.put("id", id);
                    event.put("type", "httpError");
                    event.put("status", status);
                    event.put("body", errText);
                    emit(event);
                    return;
                }
                JSONObject statusEvent = new JSONObject();
                statusEvent.put("kind", "stream");
                statusEvent.put("id", id);
                statusEvent.put("type", "status");
                statusEvent.put("status", status);
                emit(statusEvent);

                InputStream in = conn.getInputStream();
                BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8), 16384);
                String line;
                while ((line = reader.readLine()) != null) {
                    if (abortedStreams.containsKey(id)) {
                        emitStreamEnd(id, "aborted", null);
                        return;
                    }
                    JSONObject event = new JSONObject();
                    event.put("kind", "stream");
                    event.put("id", id);
                    event.put("type", "line");
                    event.put("data", line);
                    emit(event);
                }
                emitStreamEnd(id, "end", null);
            } catch (Exception e) {
                if (abortedStreams.containsKey(id)) {
                    emitStreamEnd(id, "aborted", null);
                } else {
                    String message = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                    emitStreamEnd(id, "error", message);
                }
            } finally {
                activeStreams.remove(id);
                abortedStreams.remove(id);
                if (conn != null) conn.disconnect();
            }
        }, "him-stream-" + id).start();
    }

    private void emitStreamEnd(String id, String type, String message) {
        try {
            JSONObject event = new JSONObject();
            event.put("kind", "stream");
            event.put("id", id);
            event.put("type", type);
            if (message != null) event.put("message", message);
            emit(event);
        } catch (Exception ignored) {
        }
    }

    @JavascriptInterface
    public void httpAbort(String id) {
        abortedStreams.put(id, Boolean.TRUE);
        HttpURLConnection conn = activeStreams.get(id);
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
    }

    // ------------------------------------------------------------------ program execution

    private final Map<String, Process> activeProcesses = new ConcurrentHashMap<>();
    private final Map<String, Boolean> killedExec = new ConcurrentHashMap<>();
    private static final String[] PYTHON_PREFIXES = {"python3 ", "python ", "python3\t", "python\t", "py ", "py\t"};

    private static class ExecOutcome {
        int code;
        String stdout = "";
        String stderr = "";
        boolean timedOut;
        boolean killed;
    }

    /**
     * Runs a command in the workspace. "python"/"python3" commands are routed
     * to the embedded CPython (Chaquopy) because there is no python binary on
     * Android; everything else goes to /system/bin/sh (toybox).
     * Emits {kind:"exec", runId, type:"chunk", stream, chunk} while running and
     * {kind:"exec", runId, type:"exit", code, stdout, stderr, timedOut, killed}.
     */
    @JavascriptInterface
    public void execRun(String runId, String command, String cwd, int timeoutMs) {
        new Thread(() -> runExec(runId, command, cwd, timeoutMs), "him-exec-" + runId).start();
    }

    @JavascriptInterface
    public void execKill(String runId) {
        Process process = activeProcesses.get(runId);
        if (process != null) {
            killedExec.put(runId, Boolean.TRUE);
            try {
                process.destroy();
            } catch (Exception ignored) {
            }
        }
    }

    private String resolveCwd(String cwd) {
        try {
            File dir = resolve(cwd == null || cwd.trim().isEmpty() ? "/him/workspace" : cwd);
            if (dir.isDirectory()) return dir.getCanonicalPath();
            File parent = dir.getParentFile();
            if (parent != null && parent.isDirectory()) return parent.getCanonicalPath();
        } catch (Exception ignored) {
        }
        return workspaceDir().getAbsolutePath();
    }

    private void runExec(String runId, String command, String cwd, int timeoutMs) {
        String trimmed = command == null ? "" : command.trim();
        String dir = resolveCwd(cwd);
        if (trimmed.isEmpty()) {
            emitExecExit(runId, 1, "", "Command is empty.\n", false, false);
            return;
        }
        ExecOutcome outcome;
        List<String> chain = splitAndChain(trimmed);
        if (chain != null && chain.size() > 1) {
            StringBuilder out = new StringBuilder();
            StringBuilder err = new StringBuilder();
            int code = 0;
            boolean timedOut = false;
            boolean killed = false;
            for (int i = 0; i < chain.size(); i++) {
                String step = chain.get(i).trim();
                if (step.isEmpty()) {
                    code = 2;
                    err.append("sh: empty command in chain\n");
                    break;
                }
                ExecOutcome part = runStep(runId, step, dir, timeoutMs);
                out.append(part.stdout);
                err.append(part.stderr);
                code = part.code;
                timedOut = timedOut || part.timedOut;
                killed = killed || part.killed;
                if (code != 0 || timedOut || killed) break;
            }
            outcome = new ExecOutcome();
            outcome.code = code;
            outcome.stdout = out.toString();
            outcome.stderr = err.toString();
            outcome.timedOut = timedOut;
            outcome.killed = killed;
        } else {
            outcome = runStep(runId, trimmed, dir, timeoutMs);
        }
        emitExecExit(runId, outcome.killed ? 130 : outcome.code, outcome.stdout, outcome.stderr, outcome.timedOut, outcome.killed);
    }

    private ExecOutcome runStep(String runId, String command, String dir, int timeoutMs) {
        String tail = pythonCommandTail(command);
        if (tail != null && termux.findExecutable("python3") == null) {
            return runPythonCapture(runId, tail, dir);
        }
        return runShellCapture(runId, command, dir, timeoutMs);
    }

    /** Returns the argument tail when the command invokes Python, else null. */
    private static String pythonCommandTail(String command) {
        boolean matched = command.equals("python") || command.equals("python3") || command.equals("py");
        if (!matched) {
            for (String prefix : PYTHON_PREFIXES) {
                if (command.startsWith(prefix)) {
                    matched = true;
                    break;
                }
            }
        }
        if (!matched) return null;
        int idx = 0;
        while (idx < command.length() && command.charAt(idx) != ' ' && command.charAt(idx) != '\t') idx++;
        return command.substring(idx).trim();
    }

    /**
     * Splits "a && b && c" at top level. Returns null when the command uses
     * shell features we must hand to sh untouched (pipes, redirects, $, `).
     */
    private static List<String> splitAndChain(String command) {
        if (command.indexOf('\n') >= 0 || command.indexOf('|') >= 0 || command.indexOf('>') >= 0
                || command.indexOf('<') >= 0 || command.indexOf('`') >= 0 || command.indexOf("$(") >= 0) {
            return null;
        }
        List<String> parts = new ArrayList<>();
        StringBuilder current = new StringBuilder();
        char quote = 0;
        for (int i = 0; i < command.length(); i++) {
            char c = command.charAt(i);
            if (quote != 0) {
                current.append(c);
                if (c == quote) quote = 0;
                continue;
            }
            if (c == '\'' || c == '"') {
                quote = c;
                current.append(c);
                continue;
            }
            if (c == '&' && i + 1 < command.length() && command.charAt(i + 1) == '&') {
                parts.add(current.toString());
                current.setLength(0);
                i++;
                continue;
            }
            if (c == '&' || c == ';') return null;
            current.append(c);
        }
        if (quote != 0) return null;
        parts.add(current.toString());
        return parts;
    }

    private static List<String> tokenize(String input) {
        List<String> tokens = new ArrayList<>();
        StringBuilder current = new StringBuilder();
        boolean hasToken = false;
        char quote = 0;
        for (int i = 0; i < input.length(); i++) {
            char c = input.charAt(i);
            if (quote != 0) {
                if (c == quote) {
                    quote = 0;
                } else if (c == '\\' && quote == '"' && i + 1 < input.length()) {
                    current.append(input.charAt(++i));
                } else {
                    current.append(c);
                }
                continue;
            }
            if (c == '\'' || c == '"') {
                quote = c;
                hasToken = true;
                continue;
            }
            if (c == ' ' || c == '\t') {
                if (hasToken) {
                    tokens.add(current.toString());
                    current.setLength(0);
                    hasToken = false;
                }
                continue;
            }
            if (c == '\\' && i + 1 < input.length()) {
                current.append(input.charAt(++i));
                hasToken = true;
                continue;
            }
            current.append(c);
            hasToken = true;
        }
        if (hasToken) tokens.add(current.toString());
        return tokens;
    }

    private ExecOutcome runShellCapture(String runId, String command, String dir, int timeoutMs) {
        ExecOutcome outcome = new ExecOutcome();
        try {
            String shell = termux.preferredShell();
            ProcessBuilder pb = new ProcessBuilder(shell, "-c", command);
            pb.directory(new File(dir));
            Map<String, String> env = pb.environment();
            env.clear();
            env.putAll(termux.buildEnv(dir));
            Process process = pb.start();
            activeProcesses.put(runId, process);
            try {
                process.getOutputStream().close();
            } catch (Exception ignored) {
            }
            ByteArrayOutputStream outBuf = new ByteArrayOutputStream();
            ByteArrayOutputStream errBuf = new ByteArrayOutputStream();
            Thread outReader = streamReader(process.getInputStream(), outBuf, runId, "stdout");
            Thread errReader = streamReader(process.getErrorStream(), errBuf, runId, "stderr");
            outReader.start();
            errReader.start();
            boolean finished = process.waitFor(timeoutMs > 0 ? timeoutMs : 120000L, TimeUnit.MILLISECONDS);
            if (!finished) {
                outcome.timedOut = true;
                process.destroy();
            }
            outReader.join(1500);
            errReader.join(1500);
            outcome.killed = killedExec.remove(runId) != null;
            outcome.code = finished ? process.exitValue() : 124;
            outcome.stdout = new String(outBuf.toByteArray(), StandardCharsets.UTF_8);
            outcome.stderr = new String(errBuf.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            outcome.code = 127;
            outcome.stderr = "Failed to run command: "
                    + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()) + "\n";
        } finally {
            activeProcesses.remove(runId);
        }
        return outcome;
    }

    private Thread streamReader(InputStream stream, ByteArrayOutputStream sink, String runId, String name) {
        return new Thread(() -> {
            try (InputStreamReader reader = new InputStreamReader(stream, StandardCharsets.UTF_8)) {
                char[] buf = new char[2048];
                int n;
                while ((n = reader.read(buf)) > 0) {
                    String chunk = new String(buf, 0, n);
                    synchronized (sink) {
                        sink.write(chunk.getBytes(StandardCharsets.UTF_8));
                    }
                    emitExecChunk(runId, name, chunk);
                }
            } catch (Exception ignored) {
            }
        }, "him-exec-" + name + "-" + runId);
    }

    private ExecOutcome runPythonCapture(String runId, String tail, String dir) {
        ExecOutcome outcome = new ExecOutcome();
        try {
            ensurePython();
            Python python = Python.getInstance();
            PyObject runner = python.getModule("him_runner");
            List<String> tokens = tokenize(tail);
            if (tokens.isEmpty()) {
                outcome.code = 1;
                outcome.stderr = "Interactive Python REPL is not available here. Run a script instead: python3 script.py\n";
            } else {
                int i = 0;
                while (i < tokens.size() && tokens.get(i).startsWith("-") && tokens.get(i).length() > 1
                        && !tokens.get(i).equals("-m") && !tokens.get(i).equals("-c")
                        && !tokens.get(i).equals("-V") && !tokens.get(i).equals("--version")) {
                    i++;
                }
                if (i >= tokens.size()) {
                    outcome.code = 1;
                    outcome.stderr = "python: missing argument\n";
                } else {
                    String first = tokens.get(i);
                    String resultJson;
                    if (first.equals("-V") || first.equals("--version")) {
                        resultJson = "{\"code\":0,\"stdout\":" + JSONObject.quote("Python " + runner.callAttr("version").toString() + "\n") + ",\"stderr\":\"\"}";
                    } else if (first.equals("-m")) {
                        if (i + 1 >= tokens.size()) {
                            outcome.code = 2;
                            outcome.stderr = "Argument expected for the -m option\n";
                            resultJson = null;
                        } else {
                            String module = tokens.get(i + 1);
                            List<String> args = mapVirtualArgs(tokens.subList(i + 2, tokens.size()));
                            resultJson = runner.callAttr("run_module", module, new JSONArray(args).toString(), dir).toString();
                        }
                    } else if (first.equals("-c")) {
                        if (i + 1 >= tokens.size()) {
                            outcome.code = 2;
                            outcome.stderr = "Argument expected for the -c option\n";
                            resultJson = null;
                        } else {
                            String code = tokens.get(i + 1);
                            List<String> args = mapVirtualArgs(tokens.subList(i + 2, tokens.size()));
                            resultJson = runner.callAttr("run_code", code, new JSONArray(args).toString(), dir).toString();
                        }
                    } else {
                        String script = first;
                        List<String> args = mapVirtualArgs(tokens.subList(i + 1, tokens.size()));
                        // Script paths arrive either relative to cwd ("src/hello.py")
                        // or as virtual absolute paths ("/him/workspace/src/hello.py",
                        // which is what the IDE Run button passes). Both resolve to
                        // the real file inside app storage.
                        File scriptFile;
                        if (script.startsWith("/him/")) {
                            try {
                                scriptFile = resolve(script);
                            } catch (Exception e) {
                                scriptFile = new File(dir, script);
                            }
                        } else {
                            scriptFile = new File(dir, script);
                        }
                        String path = scriptFile.getCanonicalPath();
                        if (!scriptFile.exists() || !scriptFile.isFile()) {
                            outcome.code = 2;
                            outcome.stderr = "python: can't open file '" + path + "': [Errno 2] No such file or directory\n";
                            resultJson = null;
                        } else {
                            resultJson = runner.callAttr("run_script", path, new JSONArray(args).toString(), dir).toString();
                        }
                    }
                    if (resultJson != null) {
                        JSONObject result = new JSONObject(resultJson);
                        outcome.code = result.optInt("code", 0);
                        outcome.stdout = result.optString("stdout", "");
                        outcome.stderr = result.optString("stderr", "");
                    }
                }
            }
        } catch (Throwable t) {
            outcome.code = 1;
            outcome.stderr = "Python runtime is not available: " + String.valueOf(t.getMessage()) + "\n";
        }
        if (!outcome.stdout.isEmpty()) emitExecChunk(runId, "stdout", outcome.stdout);
        if (!outcome.stderr.isEmpty()) emitExecChunk(runId, "stderr", outcome.stderr);
        return outcome;
    }

    /** Maps virtual /him/... arguments to real storage paths for Python scripts. */
    private List<String> mapVirtualArgs(List<String> args) {
        List<String> mapped = new ArrayList<>();
        for (String arg : args) {
            if (arg.startsWith("/him/")) {
                try {
                    mapped.add(resolve(arg).getCanonicalPath());
                    continue;
                } catch (Exception ignored) {
                }
            }
            mapped.add(arg);
        }
        return mapped;
    }

    /** Executes a notebook cell in the embedded CPython; returns him_runner's JSON. */
    @JavascriptInterface
    public String pyNotebookExec(String path, String code) {
        try {
            ensurePython();
            Python python = Python.getInstance();
            PyObject runner = python.getModule("him_runner");
            return runner.callAttr("notebook_exec", path, code).toString();
        } catch (Throwable t) {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", false);
                o.put("error", "Python runtime is not available: " + t.getMessage());
                o.put("executionCount", JSONObject.NULL);
                o.put("outputs", new JSONArray());
                return o.toString();
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":\"Python runtime is not available\",\"outputs\":[]}";
            }
        }
    }

    private void emitExecChunk(String runId, String stream, String chunk) {
        try {
            JSONObject e = new JSONObject();
            e.put("kind", "exec");
            e.put("runId", runId);
            e.put("type", "chunk");
            e.put("stream", stream);
            e.put("chunk", chunk);
            emit(e);
        } catch (Exception ignored) {
        }
    }

    private void emitExecExit(String runId, int code, String stdout, String stderr, boolean timedOut, boolean killed) {
        try {
            JSONObject e = new JSONObject();
            e.put("kind", "exec");
            e.put("runId", runId);
            e.put("type", "exit");
            e.put("code", code);
            e.put("stdout", stdout);
            e.put("stderr", stderr);
            e.put("timedOut", timedOut);
            e.put("killed", killed);
            emit(e);
        } catch (Exception ignored) {
        }
    }

    // ------------------------------------------------------------------ misc native affordances

    @JavascriptInterface
    public void confirm(String id, String title, String message, String confirmLabel, boolean danger) {
        main.post(() -> {
            try {
                AlertDialog.Builder builder = new AlertDialog.Builder(activity, android.R.style.Theme_Material_Dialog_Alert);
                builder.setTitle(title == null || title.isEmpty() ? "HIM+ UDE" : title);
                String body = message == null ? "" : message;
                builder.setMessage(body);
                builder.setPositiveButton(confirmLabel == null || confirmLabel.isEmpty() ? "Confirm" : confirmLabel,
                        (dialog, which) -> emitConfirm(id, true));
                builder.setNegativeButton("Cancel", (dialog, which) -> emitConfirm(id, false));
                builder.setOnCancelListener(dialog -> emitConfirm(id, false));
                builder.show();
            } catch (Exception e) {
                emitConfirm(id, false);
            }
        });
    }

    private void emitConfirm(String id, boolean result) {
        try {
            JSONObject event = new JSONObject();
            event.put("kind", "confirm");
            event.put("id", id);
            event.put("result", result);
            emit(event);
        } catch (Exception ignored) {
        }
    }

    @JavascriptInterface
    public void pickFolder(String id, String startPath) {
        main.post(() -> showFolderDialog(id, startPath));
    }

    private void showFolderDialog(String id, String currentPath) {
        final String path = (currentPath == null || currentPath.isEmpty()) ? "/him/workspace" : currentPath;
        try {
            File dir = resolve(path);
            if (!dir.isDirectory()) return;
            File[] children = dir.listFiles();
            List<File> folders = new ArrayList<>();
            if (children != null) {
                for (File child : children) {
                    if (child.isDirectory() && !child.getName().startsWith(".")) folders.add(child);
                }
            }
            Collections.sort(folders, (a, b) -> a.getName().compareToIgnoreCase(b.getName()));
            String[] labels = new String[folders.size()];
            for (int i = 0; i < folders.size(); i++) labels[i] = "\uD83D\uDCC1  " + folders.get(i).getName();
            AlertDialog.Builder builder = new AlertDialog.Builder(activity, android.R.style.Theme_Material_Dialog_Alert);
            builder.setTitle("Open workspace\n" + path);
            builder.setItems(labels, (dialog, which) -> {
                try {
                    showFolderDialog(id, toVirtual(folders.get(which), "workspace"));
                } catch (IOException ignored) {
                }
            });
            builder.setPositiveButton("Select this folder", (dialog, which) -> emitFolder(id, path));
            builder.setNeutralButton("Up", (dialog, which) -> {
                int idx = path.lastIndexOf('/');
                String parent = idx > "/him/workspace".length() ? path.substring(0, idx) : "/him/workspace";
                showFolderDialog(id, parent);
            });
            builder.setNegativeButton("Cancel", (dialog, which) -> emitFolder(id, null));
            builder.setOnCancelListener(dialog -> emitFolder(id, null));
            builder.show();
        } catch (Exception e) {
            emitFolder(id, null);
        }
    }

    private void emitFolder(String id, String path) {
        try {
            JSONObject event = new JSONObject();
            event.put("kind", "folder");
            event.put("id", id);
            event.put("path", path == null ? JSONObject.NULL : path);
            emit(event);
        } catch (Exception ignored) {
        }
    }

    @JavascriptInterface
    public void openExternal(String url) {
        main.post(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(intent);
            } catch (Exception ignored) {
            }
        });
    }

    @JavascriptInterface
    public void copyToClipboard(String text) {
        main.post(() -> {
            try {
                ClipboardManager clipboard = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
                if (clipboard != null) {
                    clipboard.setPrimaryClip(ClipData.newPlainText("HIM+", text == null ? "" : text));
                }
            } catch (Exception ignored) {
            }
        });
    }

    @JavascriptInterface
    public String readClipboard() {
        try {
            ClipboardManager clipboard = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
            if (clipboard != null && clipboard.hasPrimaryClip() && clipboard.getPrimaryClip() != null
                    && clipboard.getPrimaryClip().getItemCount() > 0) {
                CharSequence text = clipboard.getPrimaryClip().getItemAt(0).coerceToText(activity);
                return text == null ? "" : text.toString();
            }
        } catch (Exception ignored) {
        }
        return "";
    }

    @JavascriptInterface
    public void toast(String message) {
        main.post(() -> Toast.makeText(activity, message == null ? "" : message, Toast.LENGTH_SHORT).show());
    }

    @JavascriptInterface
    public String getInfo() {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", true);
            out.put("sdkInt", Build.VERSION.SDK_INT);
            out.put("model", Build.MANUFACTURER + " " + Build.MODEL);
            out.put("filesDir", activity.getFilesDir().getAbsolutePath());
            out.put("homeDir", storage.homeDir().getAbsolutePath());
            out.put("projectsDir", storage.projectsDir().getAbsolutePath());
            out.put("prefixDir", storage.prefixDir().getAbsolutePath());
            out.put("allFilesAccess", storage.hasAllFilesAccess());
            out.put("truePtyAvailable", PtyBridge.isAvailable());
            out.put("gitAvailable", gitRunner.isGitAvailable());
        } catch (Exception ignored) {
        }
        return out.toString();
    }

    // ------------------------------------------------------------------ dual-root storage & watcher

    @JavascriptInterface
    public String storageStatus() {
        return storage.getStatusJson().toString();
    }

    @JavascriptInterface
    public String requestAllFilesAccess() {
        boolean launched = storage.requestAllFilesAccess();
        JSONObject o = ok();
        try {
            o.put("launched", launched);
            o.put("allFilesAccess", storage.hasAllFilesAccess());
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    @JavascriptInterface
    public String fsDuplicate(String sourcePath) {
        try {
            File from = resolve(sourcePath);
            if (!from.exists()) return fail("Duplicate failed: \"" + sourcePath + "\" does not exist.");
            File parent = from.getParentFile();
            if (parent == null) return fail("Cannot duplicate root directory.");
            return fsCopy(sourcePath, storage.toDisplayPath(parent));
        } catch (Exception e) {
            return fail(friendly(e, "Duplicate", sourcePath));
        }
    }

    @JavascriptInterface
    public String fsWatchStart(String rootPath) {
        try {
            storage.startWatch(rootPath, (root, path, event) -> {
                try {
                    JSONObject e = new JSONObject();
                    e.put("kind", "fsWatch");
                    e.put("root", root);
                    e.put("path", path);
                    e.put("event", event);
                    emit(e);
                } catch (Exception ignored) {
                }
            });
            return ok().toString();
        } catch (Exception e) {
            return fail(e.getMessage() == null ? "Watch failed." : e.getMessage());
        }
    }

    @JavascriptInterface
    public String fsWatchStop(String rootPath) {
        storage.stopWatch(rootPath);
        return ok().toString();
    }

    @JavascriptInterface
    public String listProjects() {
        try {
            File projects = storage.projectsDir();
            //noinspection ResultOfMethodCallIgnored
            projects.mkdirs();
            File[] children = projects.listFiles();
            JSONArray list = new JSONArray();
            if (children != null) {
                Arrays.sort(children, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
                for (File child : children) {
                    if (!child.isDirectory() || child.getName().startsWith(".")) continue;
                    JSONObject item = new JSONObject();
                    item.put("name", child.getName());
                    item.put("path", storage.toDisplayPath(child));
                    item.put("absPath", child.getAbsolutePath());
                    item.put("lastModified", child.lastModified());
                    JSONObject gitSum = gitRunner.repoSummary(child);
                    item.put("isRepo", gitSum.optBoolean("isRepo"));
                    item.put("branch", gitSum.opt("branch"));
                    item.put("modifiedCount", gitSum.optInt("modifiedCount", 0));
                    list.put(item);
                }
            }
            JSONObject out = ok();
            out.put("projects", list);
            return out.toString();
        } catch (Exception e) {
            return fail(e.getMessage() == null ? "Failed to list projects." : e.getMessage());
        }
    }

    @JavascriptInterface
    public String workspaceSummary(String path) {
        try {
            File dir = resolve(path);
            JSONObject out = ok();
            out.put("path", path);
            out.put("exists", dir.exists() && dir.isDirectory());
            if (dir.exists() && dir.isDirectory()) {
                JSONObject gitSum = gitRunner.repoSummary(dir);
                out.put("isRepo", gitSum.optBoolean("isRepo"));
                out.put("branch", gitSum.opt("branch"));
                out.put("modifiedCount", gitSum.optInt("modifiedCount", 0));
                out.put("lastModified", dir.lastModified());
            }
            return out.toString();
        } catch (Exception e) {
            return fail(e.getMessage());
        }
    }

    // ------------------------------------------------------------------ Android Keystore vault

    @JavascriptInterface
    public String keystoreSet(String key, String value) {
        try {
            credentials.put(key, value);
            return ok().toString();
        } catch (Exception e) {
            return fail(e.getMessage() == null ? "Keystore error." : e.getMessage());
        }
    }

    @JavascriptInterface
    public String keystoreHas(String key) {
        JSONObject o = ok();
        try {
            o.put("exists", credentials.contains(key));
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    @JavascriptInterface
    public String keystoreDelete(String key) {
        credentials.delete(key);
        return ok().toString();
    }

    @JavascriptInterface
    public String keystoreList() {
        JSONObject o = ok();
        try {
            o.put("keys", credentials.listKeys());
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    // ------------------------------------------------------------------ Git operations

    @JavascriptInterface
    public String gitStatus(String rootPath) {
        return gitRunner.status(rootPath).toString();
    }

    @JavascriptInterface
    public String gitBranches(String rootPath) {
        return gitRunner.branches(rootPath).toString();
    }

    @JavascriptInterface
    public String gitCheckout(String rootPath, String branch, boolean create) {
        return gitRunner.checkout(rootPath, branch, create).toString();
    }

    @JavascriptInterface
    public String gitStage(String rootPath, String pathsJson) {
        return gitRunner.stage(rootPath, parseStringArray(pathsJson)).toString();
    }

    @JavascriptInterface
    public String gitUnstage(String rootPath, String pathsJson) {
        return gitRunner.unstage(rootPath, parseStringArray(pathsJson)).toString();
    }

    @JavascriptInterface
    public String gitDiscard(String rootPath, String filePath) {
        return gitRunner.discard(rootPath, filePath).toString();
    }

    @JavascriptInterface
    public String gitDiff(String rootPath, String filePath, boolean staged) {
        return gitRunner.diff(rootPath, filePath, staged).toString();
    }

    @JavascriptInterface
    public String gitShowFile(String rootPath, String ref, String filePath) {
        return gitRunner.showFile(rootPath, ref, filePath).toString();
    }

    @JavascriptInterface
    public String gitCommit(String rootPath, String message) {
        return gitRunner.commit(rootPath, message).toString();
    }

    @JavascriptInterface
    public String gitLog(String rootPath, int limit) {
        return gitRunner.log(rootPath, limit).toString();
    }

    @JavascriptInterface
    public String gitPull(String rootPath, String patKey) {
        return gitRunner.pull(rootPath, patKey).toString();
    }

    @JavascriptInterface
    public String gitPush(String rootPath, String patKey) {
        return gitRunner.push(rootPath, patKey).toString();
    }

    @JavascriptInterface
    public String gitStash(String rootPath) {
        return gitRunner.stash(rootPath).toString();
    }

    @JavascriptInterface
    public String gitStashPop(String rootPath) {
        return gitRunner.stashPop(rootPath).toString();
    }

    @JavascriptInterface
    public void gitCloneAsync(String id, String url, String targetDirName, String patKey, String sshKeyName) {
        new Thread(() -> {
            JSONObject res = gitRunner.cloneRepo(url, targetDirName, patKey, sshKeyName, (stream, chunk) -> {
                try {
                    JSONObject e = new JSONObject();
                    e.put("kind", "gitClone");
                    e.put("id", id);
                    e.put("type", "chunk");
                    e.put("stream", stream);
                    e.put("chunk", chunk);
                    emit(e);
                } catch (Exception ignored) {
                }
            });
            try {
                res.put("kind", "gitClone");
                res.put("id", id);
                res.put("type", "done");
                emit(res);
            } catch (Exception ignored) {
            }
        }, "him-git-clone-" + id).start();
    }

    private static List<String> parseStringArray(String json) {
        List<String> list = new ArrayList<>();
        if (json == null || json.trim().isEmpty()) return list;
        try {
            JSONArray arr = new JSONArray(json);
            for (int i = 0; i < arr.length(); i++) {
                list.add(arr.getString(i));
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    // ------------------------------------------------------------------ Termux userland & bridge

    @JavascriptInterface
    public String termuxStatus() {
        return termux.getStatusJson().toString();
    }

    @JavascriptInterface
    public void termuxInstallBootstrapAsync(String id, String customUrl) {
        new Thread(() -> {
            try {
                termux.installBootstrap(customUrl, (stage, message, percent) -> {
                    try {
                        JSONObject e = new JSONObject();
                        e.put("kind", "termuxBootstrap");
                        e.put("id", id);
                        e.put("type", "progress");
                        e.put("stage", stage);
                        e.put("message", message);
                        e.put("percent", percent);
                        emit(e);
                    } catch (Exception ignored) {
                    }
                });
                JSONObject done = termux.getStatusJson();
                done.put("kind", "termuxBootstrap");
                done.put("id", id);
                done.put("type", "done");
                emit(done);
            } catch (Exception ex) {
                try {
                    JSONObject err = new JSONObject();
                    err.put("kind", "termuxBootstrap");
                    err.put("id", id);
                    err.put("type", "error");
                    err.put("error", ex.getMessage() == null ? "Bootstrap failed." : ex.getMessage());
                    emit(err);
                } catch (Exception ignored) {
                }
            }
        }, "him-termux-bootstrap-" + id).start();
    }

    @JavascriptInterface
    public String termuxSetBridge(boolean enabled, String url, String token) {
        try {
            termux.setBridgeConfig(enabled, url, token);
            return termux.getStatusJson().toString();
        } catch (Exception e) {
            return fail(e.getMessage());
        }
    }

    @JavascriptInterface
    public String termuxTestBridge() {
        return termux.testBridgeConnection().toString();
    }

    // ------------------------------------------------------------------ Multi-session PTY

    @JavascriptInterface
    public String ptyCreate(String id, String cwd, int cols, int rows) {
        return ptyManager.createSession(id, cwd, cols, rows).toString();
    }

    @JavascriptInterface
    public void ptyWrite(String id, String data) {
        ptyManager.write(id, data);
    }

    @JavascriptInterface
    public void ptyResize(String id, int cols, int rows) {
        ptyManager.resize(id, cols, rows);
    }

    @JavascriptInterface
    public void ptySignal(String id, String signalName) {
        ptyManager.sendSignal(id, signalName);
    }

    @JavascriptInterface
    public void ptyDispose(String id) {
        ptyManager.dispose(id);
    }

    @JavascriptInterface
    public String ptyList() {
        JSONObject o = ok();
        try {
            o.put("sessions", ptyManager.listSessions());
        } catch (Exception ignored) {
        }
        return o.toString();
    }

    // ------------------------------------------------------------------ Remote VM / SSH

    @JavascriptInterface
    public String sshStatus() {
        return sshManager.getStatusJson().toString();
    }

    @JavascriptInterface
    public String sshTestConnection(String host, int port) {
        return sshManager.testConnection(host, port).toString();
    }

    @JavascriptInterface
    public String sshBuildCommand(String host, int port, String user, String keyName, String remotePath) {
        return sshManager.buildConnectCommand(host, port, user, keyName, remotePath).toString();
    }

    // ------------------------------------------------------------------ GitHub Copilot (inline completions)

    @JavascriptInterface
    public String copilotStatus() {
        return copilotManager.getStatus().toString();
    }

    @JavascriptInterface
    public String copilotSetRoot(String root) {
        return copilotManager.setRoot(root).toString();
    }

    @JavascriptInterface
    public void copilotSignIn(String requestId, String root) {
        new Thread(() -> {
            JSONObject result = copilotManager.signIn(root);
            try {
                JSONObject e = new JSONObject();
                e.put("kind", "copilot");
                e.put("type", "signIn");
                e.put("requestId", requestId);
                e.put("result", result);
                emit(e);
            } catch (Exception ignored) {
            }
        }, "him-copilot-signin").start();
    }

    @JavascriptInterface
    public void copilotSignOut() {
        copilotManager.signOut();
    }

    @JavascriptInterface
    public void copilotVerifyAuth(String requestId) {
        new Thread(() -> {
            JSONObject result = copilotManager.verifyAuth();
            try {
                JSONObject e = new JSONObject();
                e.put("kind", "copilot");
                e.put("type", "verifyAuth");
                e.put("requestId", requestId);
                e.put("result", result);
                emit(e);
            } catch (Exception ignored) {
            }
        }, "him-copilot-verify").start();
    }

    @JavascriptInterface
    public void copilotComplete(String requestId, String inputJson) {
        new Thread(() -> {
            JSONObject result = copilotManager.complete(inputJson);
            try {
                JSONObject e = new JSONObject();
                e.put("kind", "copilot");
                e.put("type", "complete");
                e.put("requestId", requestId);
                e.put("result", result == null ? JSONObject.NULL : result);
                emit(e);
            } catch (Exception ignored) {
            }
        }, "him-copilot-complete").start();
    }

    @JavascriptInterface
    public void copilotCancelComplete() {
        copilotManager.cancelActiveCompletion();
    }

    @JavascriptInterface
    public void exitApp() {
        main.post(() -> activity.finish());
    }
}

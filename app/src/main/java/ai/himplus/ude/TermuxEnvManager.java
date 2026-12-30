package ai.himplus.ude;

import android.app.Activity;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

import android.system.Os;

/**
 * Manages the on-device Termux-style Linux userland ($PREFIX) and optional
 * External Termux Bridge (local loopback 127.0.0.1 HTTP/PTY daemon).
 */
public class TermuxEnvManager {

    public interface ProgressCallback {
        void onProgress(String stage, String message, int percent);
    }

    private static final String PREFS = "him_termux_prefs";
    private static final String KEY_BRIDGE_ENABLED = "bridge_enabled";
    private static final String KEY_BRIDGE_URL = "bridge_url";
    private static final String KEY_BOOTSTRAP_URL = "bootstrap_url";
    private static final String TOKEN_KEYSTORE_KEY = "termux_bridge_token";

    // Official Termux aarch64 bootstrap release URL (overridable in settings)
    private static final String DEFAULT_BOOTSTRAP_AARCH64 =
            "https://github.com/termux/termux-packages/releases/latest/download/bootstrap-aarch64.zip";

    private final Activity activity;
    private final StorageManagerHelper storage;
    private final CredentialStore credentials;
    private final SharedPreferences prefs;

    public TermuxEnvManager(Activity activity, StorageManagerHelper storage, CredentialStore credentials) {
        this.activity = activity;
        this.storage = storage;
        this.credentials = credentials;
        this.prefs = activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE);
    }

    public File prefixDir() {
        return storage.prefixDir();
    }

    public File binDir() {
        return new File(prefixDir(), "bin");
    }

    public File libDir() {
        return new File(prefixDir(), "lib");
    }

    public File etcDir() {
        return new File(prefixDir(), "etc");
    }

    public File tmpDir() {
        File tmp = new File(prefixDir(), "tmp");
        if (!tmp.exists()) {
            //noinspection ResultOfMethodCallIgnored
            tmp.mkdirs();
        }
        return tmp.exists() ? tmp : activity.getCacheDir();
    }

    public boolean isBootstrapInstalled() {
        File sh = new File(binDir(), "sh");
        File bash = new File(binDir(), "bash");
        File dpkg = new File(binDir(), "dpkg");
        return (sh.exists() || bash.exists()) && dpkg.exists();
    }

    public String findExecutable(String name) {
        File inPrefix = new File(binDir(), name);
        if (inPrefix.exists() && inPrefix.canExecute()) return inPrefix.getAbsolutePath();
        // Check Termux's installed prefix path if readable
        File extTermux = new File("/data/data/com.termux/files/usr/bin/" + name);
        if (extTermux.exists() && extTermux.canExecute()) return extTermux.getAbsolutePath();
        // System fallback
        String[] sysDirs = {"/system/bin", "/system/xbin", "/product/bin", "/vendor/bin"};
        for (String d : sysDirs) {
            File f = new File(d, name);
            if (f.exists() && f.canExecute()) return f.getAbsolutePath();
        }
        return null;
    }

    public String preferredShell() {
        String bash = findExecutable("bash");
        if (bash != null && bash.startsWith(prefixDir().getAbsolutePath())) return bash;
        String sh = findExecutable("sh");
        if (sh != null && sh.startsWith(prefixDir().getAbsolutePath())) return sh;
        return "/system/bin/sh";
    }

    public Map<String, String> buildEnv(String cwd) {
        Map<String, String> env = new HashMap<>();
        String home = storage.homeDir().getAbsolutePath();
        String prefix = prefixDir().getAbsolutePath();
        String bin = binDir().getAbsolutePath();
        String lib = libDir().getAbsolutePath();
        String tmp = tmpDir().getAbsolutePath();

        String path = bin + ":/system/bin:/system/xbin:/product/bin:/vendor/bin";
        env.put("HOME", home);
        env.put("PREFIX", prefix);
        env.put("PATH", path);
        env.put("LD_LIBRARY_PATH", lib);
        env.put("TMPDIR", tmp);
        env.put("PWD", cwd != null && !cwd.isEmpty() ? cwd : storage.projectsDir().getAbsolutePath());
        env.put("LANG", "en_US.UTF-8");
        env.put("TERM", "xterm-256color");
        env.put("COLORTERM", "truecolor");
        env.put("SHELL", preferredShell());

        // SSL certificates if installed in $PREFIX/etc/tls/cert.pem
        File cert = new File(etcDir(), "tls/cert.pem");
        if (cert.exists()) {
            env.put("SSL_CERT_FILE", cert.getAbsolutePath());
            env.put("CURL_CA_BUNDLE", cert.getAbsolutePath());
            env.put("GIT_SSL_CAINFO", cert.getAbsolutePath());
        }

        // Preserve Android system roots needed by bionic linker
        String androidRoot = System.getenv("ANDROID_ROOT");
        env.put("ANDROID_ROOT", androidRoot == null ? "/system" : androidRoot);
        String androidData = System.getenv("ANDROID_DATA");
        env.put("ANDROID_DATA", androidData == null ? "/data" : androidData);
        return env;
    }

    // --------------------------------------------------- External Termux Bridge

    public boolean isBridgeEnabled() {
        return prefs.getBoolean(KEY_BRIDGE_ENABLED, false);
    }

    public String getBridgeUrl() {
        return prefs.getString(KEY_BRIDGE_URL, "http://127.0.0.1:7681");
    }

    public String getBridgeToken() {
        String token = credentials.get(TOKEN_KEYSTORE_KEY);
        return token == null ? "" : token;
    }

    public void setBridgeConfig(boolean enabled, String url, String token) throws Exception {
        String cleanUrl = (url == null || url.trim().isEmpty()) ? "http://127.0.0.1:7681" : url.trim();
        while (cleanUrl.endsWith("/")) cleanUrl = cleanUrl.substring(0, cleanUrl.length() - 1);
        prefs.edit()
                .putBoolean(KEY_BRIDGE_ENABLED, enabled)
                .putString(KEY_BRIDGE_URL, cleanUrl)
                .apply();
        if (token != null) {
            if (token.isEmpty()) credentials.delete(TOKEN_KEYSTORE_KEY);
            else credentials.put(TOKEN_KEYSTORE_KEY, token);
        }
    }

    public JSONObject testBridgeConnection() {
        JSONObject out = new JSONObject();
        HttpURLConnection conn = null;
        try {
            String base = getBridgeUrl();
            URL url = new URL(base + "/health");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(3000);
            String token = getBridgeToken();
            if (!token.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + token);
            }
            int code = conn.getResponseCode();
            out.put("ok", code >= 200 && code < 400);
            out.put("status", code);
            out.put("url", base);
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (in != null) {
                BufferedReader br = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
                out.put("body", sb.toString());
            }
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            } catch (Exception ignored) {
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
        return out;
    }

    // --------------------------------------------------- Status & Bootstrap

    public JSONObject getStatusJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("arch", Build.SUPPORTED_ABIS != null && Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "unknown");
            o.put("prefix", prefixDir().getAbsolutePath());
            o.put("home", storage.homeDir().getAbsolutePath());
            o.put("bootstrapInstalled", isBootstrapInstalled());
            o.put("gitAvailable", findExecutable("git") != null);
            o.put("gitPath", findExecutable("git") == null ? JSONObject.NULL : findExecutable("git"));
            o.put("pythonPath", findExecutable("python3") == null ? "chaquopy-embedded" : findExecutable("python3"));
            o.put("nodeAvailable", findExecutable("node") != null);
            o.put("shell", preferredShell());
            o.put("bridgeEnabled", isBridgeEnabled());
            o.put("bridgeUrl", getBridgeUrl());
            o.put("bridgeHasToken", !getBridgeToken().isEmpty());
            o.put("bootstrapUrl", prefs.getString(KEY_BOOTSTRAP_URL, DEFAULT_BOOTSTRAP_AARCH64));
            o.put("targetSdk", activity.getApplicationInfo().targetSdkVersion);
        } catch (Exception ignored) {
        }
        return o;
    }

    /**
     * Downloads and extracts a Termux bootstrap archive into $PREFIX, processing
     * SYMLINKS.txt and setting executable permissions on $PREFIX/bin/*.
     */
    public void installBootstrap(String customUrl, ProgressCallback callback) throws Exception {
        String downloadUrl = (customUrl != null && !customUrl.trim().isEmpty())
                ? customUrl.trim()
                : prefs.getString(KEY_BOOTSTRAP_URL, DEFAULT_BOOTSTRAP_AARCH64);
        prefs.edit().putString(KEY_BOOTSTRAP_URL, downloadUrl).apply();

        File prefix = prefixDir();
        //noinspection ResultOfMethodCallIgnored
        prefix.mkdirs();
        File zipFile = new File(activity.getCacheDir(), "termux-bootstrap.zip");

        callback.onProgress("download", "Downloading Termux bootstrap from " + downloadUrl, 5);
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(downloadUrl).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(60000);
            conn.setRequestProperty("User-Agent", "HIM-Plus-UDE-Android/0.0.2-alpha");
            int status = conn.getResponseCode();
            if (status >= 400) {
                throw new Exception("Bootstrap download failed (HTTP " + status + ").");
            }
            long total = conn.getContentLengthLong();
            long read = 0;
            int lastPct = 5;
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(zipFile)) {
                byte[] buf = new byte[32768];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    read += n;
                    if (total > 0) {
                        int pct = 5 + (int) ((read * 55) / total);
                        if (pct >= lastPct + 3) {
                            lastPct = pct;
                            callback.onProgress("download", "Downloading (" + (read / 1024 / 1024) + " MB)...", pct);
                        }
                    }
                }
            }
        } finally {
            if (conn != null) conn.disconnect();
        }

        callback.onProgress("extract", "Extracting bootstrap into $PREFIX...", 65);
        File symlinksFile = new File(prefix, "SYMLINKS.txt");
        try (ZipInputStream zis = new ZipInputStream(new java.io.FileInputStream(zipFile))) {
            ZipEntry entry;
            byte[] buf = new byte[32768];
            while ((entry = zis.getNextEntry()) != null) {
                String name = entry.getName();
                if (name.contains("..")) continue;
                File outFile = new File(prefix, name);
                if (entry.isDirectory()) {
                    //noinspection ResultOfMethodCallIgnored
                    outFile.mkdirs();
                } else {
                    File parent = outFile.getParentFile();
                    if (parent != null) {
                        //noinspection ResultOfMethodCallIgnored
                        parent.mkdirs();
                    }
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        int n;
                        while ((n = zis.read(buf)) > 0) fos.write(buf, 0, n);
                    }
                    if (name.startsWith("bin/") || name.startsWith("libexec/")) {
                        //noinspection ResultOfMethodCallIgnored
                        outFile.setExecutable(true, false);
                    }
                }
                zis.closeEntry();
            }
        } finally {
            //noinspection ResultOfMethodCallIgnored
            zipFile.delete();
        }

        if (symlinksFile.exists()) {
            callback.onProgress("symlinks", "Linking Termux binaries and libraries...", 85);
            try (BufferedReader br = new BufferedReader(new InputStreamReader(
                    new java.io.FileInputStream(symlinksFile), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    String[] parts = line.split("\u2190"); // Termux separator: '←'
                    if (parts.length != 2) continue;
                    String oldPath = parts[0].trim();
                    String newPath = parts[1].trim();
                    if (oldPath.isEmpty() || newPath.isEmpty()) continue;
                    File linkFile = new File(prefix, newPath);
                    File parent = linkFile.getParentFile();
                    if (parent != null) {
                        //noinspection ResultOfMethodCallIgnored
                        parent.mkdirs();
                    }
                    //noinspection ResultOfMethodCallIgnored
                    linkFile.delete();
                    try {
                        Os.symlink(oldPath, linkFile.getAbsolutePath());
                    } catch (Throwable ignored) {
                    }
                }
            }
            //noinspection ResultOfMethodCallIgnored
            symlinksFile.delete();
        }

        // Ensure standard directories
        tmpDir();
        new File(binDir(), "login").setExecutable(true, false);
        callback.onProgress("done", "Termux bootstrap installed into " + prefix.getAbsolutePath(), 100);
    }
}

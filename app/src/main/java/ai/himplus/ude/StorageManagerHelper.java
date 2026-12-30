package ai.himplus.ude;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.FileObserver;
import android.provider.Settings;
import android.system.Os;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Dual-root Android storage manager.
 *
 * Roots:
 *  - Private POSIX HOME:     /data/data/<pkg>/files/home
 *  - Active codebases:       $HOME/projects
 *  - Termux-style PREFIX:    /data/data/<pkg>/files/usr
 *  - External storage link:  $HOME/storage -> /storage/emulated/0
 *  - Legacy HIM workspace:   /data/data/<pkg>/files/workspace (kept for compat)
 *  - Attachments store:      /data/data/<pkg>/files/attachments
 */
public class StorageManagerHelper {

    public interface WatchCallback {
        void onEvent(String root, String path, String event);
    }

    public static final int REQ_ALL_FILES_ACCESS = 2001;
    public static final int REQ_LEGACY_STORAGE = 2002;

    private final Activity activity;
    private final Map<String, List<FileObserver>> watchers = new ConcurrentHashMap<>();

    public StorageManagerHelper(Activity activity) {
        this.activity = activity;
    }

    public File filesDir() {
        return activity.getFilesDir();
    }

    public File homeDir() {
        return new File(filesDir(), "home");
    }

    public File projectsDir() {
        return new File(homeDir(), "projects");
    }

    public File prefixDir() {
        return new File(filesDir(), "usr");
    }

    public File sshDir() {
        return new File(homeDir(), ".ssh");
    }

    public File workspaceDir() {
        return new File(filesDir(), "workspace");
    }

    public File attachmentsDir() {
        return new File(filesDir(), "attachments");
    }

    public File externalRoot() {
        return Environment.getExternalStorageDirectory();
    }

    public File storageSymlink() {
        return new File(homeDir(), "storage");
    }

    @SuppressWarnings("ResultOfMethodCallIgnored")
    public void ensureLayout() {
        homeDir().mkdirs();
        projectsDir().mkdirs();
        prefixDir().mkdirs();
        sshDir().mkdirs();
        workspaceDir().mkdirs();
        attachmentsDir().mkdirs();

        // Create ~/storage symlink to /storage/emulated/0 if absent
        ensureStorageSymlink();

        // Create ~/projects/workspace symlink to legacy /files/workspace so users
        // see the seeded workspace right inside ~/projects as well.
        File wsLink = new File(projectsDir(), "workspace");
        if (!wsLink.exists() && workspaceDir().exists()) {
            try {
                Os.symlink(workspaceDir().getAbsolutePath(), wsLink.getAbsolutePath());
            } catch (Throwable ignored) {
                // Best effort; legacy path remains accessible directly.
            }
        }
    }

    public boolean ensureStorageSymlink() {
        File link = storageSymlink();
        File target = externalRoot();
        if (target == null) return false;
        try {
            if (link.exists()) return true;
            // Remove dangling symlink if present
            try {
                String read = Os.readlink(link.getAbsolutePath());
                if (read != null) {
                    //noinspection ResultOfMethodCallIgnored
                    link.delete();
                }
            } catch (Throwable ignored) {
            }
            Os.symlink(target.getAbsolutePath(), link.getAbsolutePath());
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    public boolean hasAllFilesAccess() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return Environment.isExternalStorageManager();
        }
        return activity.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    public boolean requestAllFilesAccess() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                if (Environment.isExternalStorageManager()) {
                    ensureStorageSymlink();
                    return true;
                }
                try {
                    Intent intent = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
                    intent.setData(Uri.parse("package:" + activity.getPackageName()));
                    activity.startActivityForResult(intent, REQ_ALL_FILES_ACCESS);
                    return true;
                } catch (Exception e) {
                    Intent fallback = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                    activity.startActivityForResult(fallback, REQ_ALL_FILES_ACCESS);
                    return true;
                }
            } else {
                activity.requestPermissions(new String[]{
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE
                }, REQ_LEGACY_STORAGE);
                return true;
            }
        } catch (Exception e) {
            return false;
        }
    }

    public JSONObject getStatusJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("allFilesAccess", hasAllFilesAccess());
            o.put("sdkInt", Build.VERSION.SDK_INT);
            o.put("home", homeDir().getAbsolutePath());
            o.put("projects", projectsDir().getAbsolutePath());
            o.put("prefix", prefixDir().getAbsolutePath());
            o.put("workspace", workspaceDir().getAbsolutePath());
            o.put("externalRoot", externalRoot().getAbsolutePath());
            o.put("storageSymlink", storageSymlink().getAbsolutePath());
            o.put("storageSymlinkExists", storageSymlink().exists());
            JSONArray roots = new JSONArray();
            roots.put(rootEntry("projects", "Projects (~)", projectsDir().getAbsolutePath(), true));
            roots.put(rootEntry("home", "Home (~)", homeDir().getAbsolutePath(), true));
            roots.put(rootEntry("storage", "Device Storage", externalRoot().getAbsolutePath(), hasAllFilesAccess()));
            roots.put(rootEntry("legacy", "Legacy Workspace", "/him/workspace", true));
            o.put("roots", roots);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static JSONObject rootEntry(String id, String label, String path, boolean accessible) throws Exception {
        JSONObject r = new JSONObject();
        r.put("id", id);
        r.put("label", label);
        r.put("path", path);
        r.put("accessible", accessible);
        return r;
    }

    /**
     * Resolves virtual (/him/...), tilde (~/...), and real POSIX paths inside
     * allowed roots ($HOME, $PREFIX, legacy workspace, attachments, and
     * /storage/emulated/0 when accessible).
     */
    public File resolve(String rawPath) throws IOException {
        if (rawPath == null) throw new IOException("Path is required.");
        String p = rawPath.trim().replace('\\', '/');
        while (p.contains("//")) p = p.replace("//", "/");
        if (p.isEmpty()) throw new IOException("Path is required.");

        // 1) Legacy virtual paths: /him/workspace/... or /him/attachments/...
        if (p.equals("/him/workspace") || p.startsWith("/him/workspace/")) {
            return resolveUnder(workspaceDir(), p.equals("/him/workspace") ? "" : p.substring("/him/workspace/".length()), rawPath);
        }
        if (p.equals("/him/attachments") || p.startsWith("/him/attachments/")) {
            return resolveUnder(attachmentsDir(), p.equals("/him/attachments") ? "" : p.substring("/him/attachments/".length()), rawPath);
        }
        if (p.equals("/him/projects") || p.startsWith("/him/projects/")) {
            return resolveUnder(projectsDir(), p.equals("/him/projects") ? "" : p.substring("/him/projects/".length()), rawPath);
        }
        if (p.equals("/him/storage") || p.startsWith("/him/storage/")) {
            if (!hasAllFilesAccess()) {
                throw new IOException("All Files Access permission is required to access /storage/emulated/0.");
            }
            return resolveUnder(externalRoot(), p.equals("/him/storage") ? "" : p.substring("/him/storage/".length()), rawPath);
        }

        // 2) Tilde paths: ~, ~/projects/..., ~/storage/...
        if (p.equals("~") || p.startsWith("~/")) {
            String rest = p.equals("~") ? "" : p.substring(2);
            if (rest.equals("storage") || rest.startsWith("storage/")) {
                if (!hasAllFilesAccess()) {
                    throw new IOException("All Files Access permission is required to access ~/storage.");
                }
                String sub = rest.equals("storage") ? "" : rest.substring("storage/".length());
                return resolveUnder(externalRoot(), sub, rawPath);
            }
            return resolveUnder(homeDir(), rest, rawPath);
        }

        // 3) Convenience alias: /sdcard/... -> /storage/emulated/0/...
        if (p.equals("/sdcard") || p.startsWith("/sdcard/")) {
            if (!hasAllFilesAccess()) {
                throw new IOException("All Files Access permission is required to access " + rawPath + ".");
            }
            String sub = p.equals("/sdcard") ? "" : p.substring("/sdcard/".length());
            return resolveUnder(externalRoot(), sub, rawPath);
        }

        // 4) Real POSIX paths inside allowed roots
        if (p.startsWith("/")) {
            File candidate = new File(p);
            String canon = candidate.getCanonicalPath();
            String[] allowed = new String[]{
                    homeDir().getCanonicalPath(),
                    workspaceDir().getCanonicalPath(),
                    attachmentsDir().getCanonicalPath(),
                    prefixDir().getCanonicalPath(),
                    activity.getCacheDir().getCanonicalPath()
            };
            for (String root : allowed) {
                if (canon.equals(root) || canon.startsWith(root + File.separator)) {
                    return candidate;
                }
            }
            String extCanon = externalRoot().getCanonicalPath();
            if (canon.equals(extCanon) || canon.startsWith(extCanon + File.separator)
                    || canon.equals("/storage/emulated/0") || canon.startsWith("/storage/emulated/0/")) {
                if (!hasAllFilesAccess()) {
                    throw new IOException("All Files Access permission is required to open " + rawPath + ".");
                }
                return candidate;
            }
            throw new IOException("Access outside allowed storage roots is blocked: " + rawPath);
        }

        // 5) Relative fallback -> inside ~/projects
        return resolveUnder(projectsDir(), p, rawPath);
    }

    private File resolveUnder(File base, String rel, String original) throws IOException {
        File target = base;
        if (rel != null && !rel.isEmpty()) {
            String[] segs = rel.split("/");
            for (String s : segs) {
                if (s.isEmpty() || s.equals(".")) continue;
                if (s.equals("..")) throw new IOException("Path traversal is not allowed: " + original);
                target = new File(target, s);
            }
        }
        String baseCanon = base.getCanonicalPath();
        String targetCanon = target.getCanonicalPath();
        if (!targetCanon.equals(baseCanon) && !targetCanon.startsWith(baseCanon + File.separator)) {
            throw new IOException("Path escapes root boundary: " + original);
        }
        return target;
    }

    public String toDisplayPath(File file) {
        try {
            String canon = file.getCanonicalPath();
            String wsCanon = workspaceDir().getCanonicalPath();
            if (canon.equals(wsCanon)) return "/him/workspace";
            if (canon.startsWith(wsCanon + File.separator)) {
                return "/him/workspace/" + canon.substring(wsCanon.length() + 1).replace(File.separatorChar, '/');
            }
            String homeCanon = homeDir().getCanonicalPath();
            if (canon.equals(homeCanon)) return "~";
            if (canon.startsWith(homeCanon + File.separator)) {
                return "~/" + canon.substring(homeCanon.length() + 1).replace(File.separatorChar, '/');
            }
            return canon;
        } catch (IOException e) {
            return file.getAbsolutePath();
        }
    }

    // --------------------------------------------------------- FileObserver

    public void startWatch(String rootPath, WatchCallback callback) throws IOException {
        stopWatch(rootPath);
        File root = resolve(rootPath);
        if (!root.isDirectory()) return;
        List<FileObserver> list = new ArrayList<>();
        attachObserver(rootPath, root, callback, list, 0);
        watchers.put(rootPath, list);
    }

    private void attachObserver(String rootKey, File dir, WatchCallback callback, List<FileObserver> out, int depth) {
        if (depth > 3 || out.size() > 64) return;
        final String dirAbs = dir.getAbsolutePath();
        int mask = FileObserver.CREATE | FileObserver.DELETE | FileObserver.MODIFY
                | FileObserver.MOVED_FROM | FileObserver.MOVED_TO | FileObserver.CLOSE_WRITE;
        FileObserver observer = new FileObserver(dirAbs, mask) {
            @Override
            public void onEvent(int event, String path) {
                if (path == null || path.equals(".git") || path.startsWith(".git/")) return;
                String kind = "change";
                int masked = event & FileObserver.ALL_EVENTS;
                if (masked == FileObserver.CREATE || masked == FileObserver.MOVED_TO) kind = "create";
                else if (masked == FileObserver.DELETE || masked == FileObserver.MOVED_FROM) kind = "delete";
                else if (masked == FileObserver.MODIFY || masked == FileObserver.CLOSE_WRITE) kind = "modify";
                callback.onEvent(rootKey, dirAbs + "/" + path, kind);
            }
        };
        observer.startWatching();
        out.add(observer);

        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (!child.isDirectory()) continue;
            String name = child.getName();
            if (name.equals(".git") || name.equals("node_modules") || name.equals(".venv")
                    || name.equals("__pycache__") || name.equals("build") || name.equals("dist")) {
                continue;
            }
            attachObserver(rootKey, child, callback, out, depth + 1);
        }
    }

    public void stopWatch(String rootPath) {
        List<FileObserver> list = watchers.remove(rootPath);
        if (list == null) return;
        for (FileObserver obs : list) {
            try {
                obs.stopWatching();
            } catch (Exception ignored) {
            }
        }
    }

    public void stopAllWatches() {
        for (String key : new ArrayList<>(watchers.keySet())) {
            stopWatch(key);
        }
    }
}

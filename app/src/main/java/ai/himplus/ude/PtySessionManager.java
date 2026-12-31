package ai.himplus.ude;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Multi-session PTY terminal manager supporting:
 *   1. External Termux Bridge (127.0.0.1 loopback daemon with Keystore Bearer token)
 *   2. Native POSIX PTY via JNI libhim_pty.so (full ANSI, SIGWINCH, interactive TUIs)
 *   3. Interactive ProcessBuilder shell fallback (when built without NDK)
 */
public class PtySessionManager {

    public interface EventCallback {
        void onData(String sessionId, String data);
        void onExit(String sessionId, int code);
    }

    private final StorageManagerHelper storage;
    private final TermuxEnvManager termux;
    private final EventCallback callback;
    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final AtomicInteger counter = new AtomicInteger(1);

    private static class Session {
        final String id;
        final String label;
        String cwd;
        String backend; // "termux-bridge" | "native-pty" | "pipe-fallback"
        String shell;
        volatile boolean disposed = false;

        // Native PTY state
        final AtomicInteger masterFd = new AtomicInteger(-1);
        int pid = -1;

        // Fallback ProcessBuilder state
        Process process;
        OutputStream stdin;

        // External bridge state
        String remoteId;

        Session(String id, String label, String cwd, String backend, String shell) {
            this.id = id;
            this.label = label;
            this.cwd = cwd;
            this.backend = backend;
            this.shell = shell;
        }
    }

    public PtySessionManager(StorageManagerHelper storage, TermuxEnvManager termux, EventCallback callback) {
        this.storage = storage;
        this.termux = termux;
        this.callback = callback;
    }

    public JSONObject createSession(String id, String requestedCwd, int cols, int rows) {
        JSONObject out = new JSONObject();
        try {
            String sid = (id == null || id.trim().isEmpty()) ? "pty-" + counter.get() : id.trim();
            int num = counter.getAndIncrement();
            String label = "sh " + num;
            File cwdDir;
            try {
                cwdDir = storage.resolve(requestedCwd == null || requestedCwd.trim().isEmpty() ? "~/projects" : requestedCwd);
                if (!cwdDir.isDirectory()) cwdDir = storage.projectsDir();
            } catch (Exception e) {
                cwdDir = storage.workspaceDir();
            }
            String cwd = cwdDir.getAbsolutePath();
            String shell = termux.preferredShell();
            int r = rows > 0 ? rows : 24;
            int c = cols > 0 ? cols : 80;

            // 1) Try External Termux Bridge if enabled
            if (termux.isBridgeEnabled()) {
                Session remote = tryCreateBridgeSession(sid, label, cwd, c, r);
                if (remote != null) {
                    sessions.put(sid, remote);
                    out.put("ok", true);
                    out.put("id", sid);
                    out.put("label", label);
                    out.put("cwd", cwd);
                    out.put("shell", remote.shell);
                    out.put("backend", remote.backend);
                    out.put("truePty", true);
                    return out;
                }
            }

            // 2) Try native POSIX PTY (libhim_pty.so)
            if (PtyBridge.isAvailable()) {
                Map<String, String> envMap = termux.buildEnv(cwd);
                String[] envp = mapToEnvp(envMap);
                String[] args = shell.endsWith("bash")
                        ? new String[]{shell, "-l"}
                        : new String[]{shell, "-i"};
                int[] pair = PtyBridge.createSubprocess(shell, cwd, args, envp, r, c);
                if (pair != null && pair.length == 2 && pair[0] >= 0 && pair[1] > 0) {
                    Session s = new Session(sid, label, cwd, "native-pty", shell);
                    s.masterFd.set(pair[0]);
                    s.pid = pair[1];
                    sessions.put(sid, s);
                    startNativeReader(s);
                    startNativeWaiter(s);
                    out.put("ok", true);
                    out.put("id", sid);
                    out.put("label", label);
                    out.put("cwd", cwd);
                    out.put("shell", shell);
                    out.put("backend", s.backend);
                    out.put("truePty", true);
                    return out;
                }
            }

            // 3) Fallback: interactive ProcessBuilder shell
            Session fb = createFallbackSession(sid, label, cwd, shell);
            sessions.put(sid, fb);
            out.put("ok", true);
            out.put("id", sid);
            out.put("label", label);
            out.put("cwd", cwd);
            out.put("shell", shell);
            out.put("backend", fb.backend);
            out.put("truePty", false);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage() == null ? "Could not start terminal session" : e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private Session tryCreateBridgeSession(String sid, String label, String cwd, int cols, int rows) {
        HttpURLConnection conn = null;
        try {
            String base = termux.getBridgeUrl();
            conn = (HttpURLConnection) new URL(base + "/pty/create").openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            String token = termux.getBridgeToken();
            if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);

            JSONObject body = new JSONObject();
            body.put("cwd", cwd);
            body.put("cols", cols);
            body.put("rows", rows);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            if (conn.getResponseCode() >= 400) return null;
            String resp = readAll(conn.getInputStream());
            JSONObject json = new JSONObject(resp);
            String remoteId = json.optString("id", sid);
            Session s = new Session(sid, label, cwd, "termux-bridge", json.optString("shell", "termux-bash"));
            s.remoteId = remoteId;
            startBridgeStreamReader(s);
            return s;
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void startBridgeStreamReader(Session s) {
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                String base = termux.getBridgeUrl();
                conn = (HttpURLConnection) new URL(base + "/pty/stream?id=" + s.remoteId).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(5000);
                conn.setReadTimeout(0);
                String token = termux.getBridgeToken();
                if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
                try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    char[] buf = new char[2048];
                    int n;
                    while (!s.disposed && (n = br.read(buf)) > 0) {
                        callback.onData(s.id, new String(buf, 0, n));
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
                if (!s.disposed) callback.onExit(s.id, 0);
            }
        }, "him-bridge-pty-" + s.id).start();
    }

    private void startNativeReader(Session s) {
        new Thread(() -> {
            byte[] buf = new byte[4096];
            while (!s.disposed) {
                int fd = s.masterFd.get();
                if (fd < 0) break;
                int n = PtyBridge.readFd(fd, buf, buf.length);
                if (n > 0) {
                    callback.onData(s.id, new String(buf, 0, n, StandardCharsets.UTF_8));
                } else {
                    break;
                }
            }
        }, "him-pty-read-" + s.id).start();
    }

    private void startNativeWaiter(Session s) {
        new Thread(() -> {
            int code = PtyBridge.waitFor(s.pid);
            int fd = s.masterFd.getAndSet(-1);
            if (fd >= 0) PtyBridge.closeFd(fd);
            sessions.remove(s.id);
            if (!s.disposed) callback.onExit(s.id, code);
        }, "him-pty-wait-" + s.id).start();
    }

    private Session createFallbackSession(String sid, String label, String cwd, String shell) throws Exception {
        ProcessBuilder pb = new ProcessBuilder(shell, "-i");
        pb.directory(new File(cwd));
        pb.redirectErrorStream(true);
        Map<String, String> env = pb.environment();
        env.clear();
        env.putAll(termux.buildEnv(cwd));
        Process p = pb.start();
        Session s = new Session(sid, label, cwd, "pipe-fallback", shell);
        s.process = p;
        s.stdin = p.getOutputStream();

        new Thread(() -> {
            try (InputStream in = p.getInputStream()) {
                byte[] buf = new byte[4096];
                int n;
                while (!s.disposed && (n = in.read(buf)) > 0) {
                    callback.onData(s.id, new String(buf, 0, n, StandardCharsets.UTF_8));
                }
            } catch (Exception ignored) {
            }
        }, "him-pty-fb-read-" + sid).start();

        new Thread(() -> {
            int code = 0;
            try {
                code = p.waitFor();
            } catch (InterruptedException ignored) {
            }
            sessions.remove(s.id);
            if (!s.disposed) callback.onExit(s.id, code);
        }, "him-pty-fb-wait-" + sid).start();

        return s;
    }

    public boolean write(String sessionId, String data) {
        Session s = sessions.get(sessionId);
        if (s == null || s.disposed || data == null) return false;
        try {
            if ("termux-bridge".equals(s.backend)) {
                sendBridgePost("/pty/input", new JSONObject().put("id", s.remoteId).put("data", data));
                return true;
            }
            byte[] bytes = data.getBytes(StandardCharsets.UTF_8);
            if ("native-pty".equals(s.backend)) {
                int fd = s.masterFd.get();
                if (fd >= 0) return PtyBridge.writeFd(fd, bytes, bytes.length) >= 0;
            }
            if (s.stdin != null) {
                s.stdin.write(bytes);
                s.stdin.flush();
                return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    public boolean resize(String sessionId, int cols, int rows) {
        Session s = sessions.get(sessionId);
        if (s == null || s.disposed) return false;
        try {
            if ("termux-bridge".equals(s.backend)) {
                sendBridgePost("/pty/resize", new JSONObject().put("id", s.remoteId).put("cols", cols).put("rows", rows));
                return true;
            }
            if ("native-pty".equals(s.backend)) {
                int fd = s.masterFd.get();
                if (fd >= 0) {
                    PtyBridge.setPtyWindowSize(fd, rows, cols, s.pid);
                    return true;
                }
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    public boolean sendSignal(String sessionId, String sigName) {
        Session s = sessions.get(sessionId);
        if (s == null || s.disposed) return false;
        try {
            int sig = PtyBridge.SIGINT;
            if ("TERM".equalsIgnoreCase(sigName) || "SIGTERM".equalsIgnoreCase(sigName)) sig = PtyBridge.SIGTERM;
            else if ("KILL".equalsIgnoreCase(sigName) || "SIGKILL".equalsIgnoreCase(sigName)) sig = PtyBridge.SIGKILL;
            else if ("HUP".equalsIgnoreCase(sigName) || "SIGHUP".equalsIgnoreCase(sigName)) sig = PtyBridge.SIGHUP;

            if ("termux-bridge".equals(s.backend)) {
                sendBridgePost("/pty/signal", new JSONObject().put("id", s.remoteId).put("signal", sigName));
                return true;
            }
            if ("native-pty".equals(s.backend) && s.pid > 0) {
                if (sig == PtyBridge.SIGINT) {
                    // Send Ctrl+C byte AND SIGINT to foreground process group
                    write(sessionId, "\u0003");
                }
                return PtyBridge.sendSignal(s.pid, sig) == 0;
            }
            if (s.process != null) {
                if (sig == PtyBridge.SIGINT && s.stdin != null) {
                    s.stdin.write(3);
                    s.stdin.flush();
                } else {
                    s.process.destroy();
                }
                return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    public void dispose(String sessionId) {
        Session s = sessions.remove(sessionId);
        if (s == null) return;
        s.disposed = true;
        try {
            if ("termux-bridge".equals(s.backend)) {
                sendBridgePost("/pty/dispose", new JSONObject().put("id", s.remoteId));
            } else if ("native-pty".equals(s.backend)) {
                if (s.pid > 0) PtyBridge.sendSignal(s.pid, PtyBridge.SIGHUP);
                int fd = s.masterFd.getAndSet(-1);
                if (fd >= 0) {
                    PtyBridge.closeFd(fd);
                }
            } else if (s.process != null) {
                s.process.destroy();
            }
        } catch (Exception ignored) {
        }
    }

    public void disposeAll() {
        for (String id : new ArrayList<>(sessions.keySet())) {
            dispose(id);
        }
    }

    public JSONArray listSessions() {
        JSONArray arr = new JSONArray();
        for (Session s : sessions.values()) {
            try {
                JSONObject o = new JSONObject();
                o.put("id", s.id);
                o.put("label", s.label);
                o.put("cwd", s.cwd);
                o.put("backend", s.backend);
                o.put("shell", s.shell);
                arr.put(o);
            } catch (Exception ignored) {
            }
        }
        return arr;
    }

    private void sendBridgePost(String path, JSONObject payload) {
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                String base = termux.getBridgeUrl();
                conn = (HttpURLConnection) new URL(base + path).openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(3000);
                conn.setReadTimeout(3000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                String token = termux.getBridgeToken();
                if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(payload.toString().getBytes(StandardCharsets.UTF_8));
                }
                conn.getResponseCode();
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    private static String[] mapToEnvp(Map<String, String> env) {
        List<String> list = new ArrayList<>();
        for (Map.Entry<String, String> e : env.entrySet()) {
            list.add(e.getKey() + "=" + e.getValue());
        }
        return list.toArray(new String[0]);
    }

    private static String readAll(InputStream in) throws Exception {
        BufferedReader br = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = br.readLine()) != null) sb.append(line).append('\n');
        return sb.toString();
    }
}

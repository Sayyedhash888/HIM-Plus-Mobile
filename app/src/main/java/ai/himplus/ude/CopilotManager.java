package ai.himplus.ude;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Native Android GitHub Copilot inline-completion manager.
 *
 * Implements GitHub OAuth device-flow sign-in (no Node.js / language server required),
 * stores the GitHub OAuth token encrypted in Android Keystore via CredentialStore,
 * exchanges it for short-lived Copilot API tokens, and requests inline ghost-text
 * completions directly over HTTPS.
 */
public class CopilotManager {

    public interface StatusCallback {
        void onStatus(JSONObject status);
    }

    private static final String CLIENT_ID = "Iv1.b507a08c87ecfe98";
    private static final String DEVICE_CODE_URL = "https://github.com/login/device/code";
    private static final String ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
    private static final String GITHUB_USER_URL = "https://api.github.com/user";
    private static final String COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
    private static final String DEFAULT_PROXY_BASE = "https://copilot-proxy.githubusercontent.com";

    private static final String KEY_GITHUB_TOKEN = "copilot.github.token";
    private static final String KEY_GITHUB_USER = "copilot.github.user";

    private static final String USER_AGENT = "GithubCopilot/1.250.0";
    private static final String EDITOR_VERSION = "HIMPlus/0.0.4";
    private static final String PLUGIN_VERSION = "him-plus-mobile/0.0.4";

    private static final int MAX_PREFIX_CHARS = 6000;
    private static final int MAX_SUFFIX_CHARS = 2000;

    private final CredentialStore credentials;
    private final StatusCallback statusCallback;

    private volatile String activeRoot = "";
    private volatile String cachedApiToken = null;
    private volatile long cachedApiTokenExpiresAtSec = 0L;
    private volatile String cachedProxyBase = DEFAULT_PROXY_BASE;
    private volatile String cachedUser = null;
    private volatile String lastKind = "Inactive";
    private volatile String lastMessage = "Not signed in. Sign in with your GitHub Copilot account.";
    private volatile boolean busy = false;

    private final AtomicInteger pollGeneration = new AtomicInteger(0);
    private final AtomicBoolean polling = new AtomicBoolean(false);
    private final AtomicInteger completionSeq = new AtomicInteger(0);
    private volatile HttpURLConnection activeCompletionConn = null;

    public CopilotManager(CredentialStore credentials, StatusCallback statusCallback) {
        this.credentials = credentials;
        this.statusCallback = statusCallback;
        this.cachedUser = credentials.get(KEY_GITHUB_USER);
        String token = credentials.get(KEY_GITHUB_TOKEN);
        if (token != null && !token.isEmpty()) {
            this.lastKind = "Normal";
            this.lastMessage = (cachedUser != null && !cachedUser.isEmpty())
                    ? "Signed in as " + cachedUser + "."
                    : "Signed in to GitHub Copilot.";
        }
    }

    public JSONObject getStatus() {
        JSONObject out = new JSONObject();
        String ghToken = credentials.get(KEY_GITHUB_TOKEN);
        boolean signedIn = ghToken != null && !ghToken.isEmpty();
        try {
            out.put("running", signedIn);
            out.put("serverAvailable", true);
            out.put("signedIn", signedIn);
            out.put("kind", signedIn ? lastKind : "Inactive");
            out.put("message", signedIn
                    ? (lastMessage != null && !lastMessage.isEmpty()
                        ? lastMessage
                        : (cachedUser != null && !cachedUser.isEmpty()
                            ? "Signed in as " + cachedUser + "."
                            : "Signed in to GitHub Copilot."))
                    : (polling.get() && lastMessage != null && !lastMessage.isEmpty()
                        ? lastMessage
                        : "Not signed in. Sign in with your GitHub Copilot account."));
            if (busy) out.put("busy", true);
            if (signedIn && cachedUser != null && !cachedUser.isEmpty()) {
                out.put("user", cachedUser);
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    private void emitStatus() {
        if (statusCallback != null) {
            statusCallback.onStatus(getStatus());
        }
    }

    public JSONObject setRoot(String root) {
        this.activeRoot = root == null ? "" : root.trim();
        return getStatus();
    }

    public JSONObject signIn(String root) {
        if (root != null && !root.trim().isEmpty()) {
            this.activeRoot = root.trim();
        }
        JSONObject out = new JSONObject();
        try {
            String existingToken = credentials.get(KEY_GITHUB_TOKEN);
            if (existingToken != null && !existingToken.isEmpty()) {
                JSONObject verified = verifyAuth();
                if (verified.optBoolean("signedIn", false)) {
                    out.put("ok", true);
                    out.put("signedIn", true);
                    if (cachedUser != null && !cachedUser.isEmpty()) out.put("user", cachedUser);
                    out.put("message", verified.optString("message", "Signed in to GitHub Copilot."));
                    return out;
                }
            }

            // Start GitHub OAuth Device Flow
            String body = "client_id=" + URLEncoder.encode(CLIENT_ID, "UTF-8")
                    + "&scope=" + URLEncoder.encode("read:user", "UTF-8");
            HttpResponse resp = httpRequest("POST", DEVICE_CODE_URL, body,
                    "application/x-www-form-urlencoded", null, false, 15000);
            if (resp.code < 200 || resp.code >= 300) {
                String msg = "GitHub device code request failed (HTTP " + resp.code + ").";
                out.put("ok", false);
                out.put("error", msg);
                return out;
            }
            JSONObject json = new JSONObject(resp.body);
            String deviceCode = json.optString("device_code", "");
            String userCode = json.optString("user_code", "");
            String verificationUri = json.optString("verification_uri", "https://github.com/login/device");
            int intervalSec = Math.max(5, json.optInt("interval", 5));
            int expiresInSec = Math.max(60, json.optInt("expires_in", 900));

            if (deviceCode.isEmpty() || userCode.isEmpty()) {
                out.put("ok", false);
                out.put("error", "GitHub did not return a device code.");
                return out;
            }

            lastKind = "Warning";
            lastMessage = "Enter code " + userCode + " at " + verificationUri;
            emitStatus();

            startDevicePolling(deviceCode, intervalSec, expiresInSec);

            out.put("ok", true);
            out.put("signedIn", false);
            out.put("userCode", userCode);
            out.put("verificationUri", verificationUri);
            out.put("message", "Enter code " + userCode + " at " + verificationUri);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage() == null ? "Could not start GitHub Copilot sign-in." : e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private void startDevicePolling(String deviceCode, int initialIntervalSec, int expiresInSec) {
        final int gen = pollGeneration.incrementAndGet();
        polling.set(true);
        final long deadlineMs = System.currentTimeMillis() + (expiresInSec * 1000L);

        new Thread(() -> {
            int intervalSec = initialIntervalSec;
            try {
                while (pollGeneration.get() == gen && System.currentTimeMillis() < deadlineMs) {
                    try {
                        Thread.sleep(intervalSec * 1000L);
                    } catch (InterruptedException ignored) {
                        break;
                    }
                    if (pollGeneration.get() != gen) break;

                    String body = "client_id=" + URLEncoder.encode(CLIENT_ID, "UTF-8")
                            + "&device_code=" + URLEncoder.encode(deviceCode, "UTF-8")
                            + "&grant_type=" + URLEncoder.encode("urn:ietf:params:oauth:grant-type:device_code", "UTF-8");
                    HttpResponse resp;
                    try {
                        resp = httpRequest("POST", ACCESS_TOKEN_URL, body,
                                "application/x-www-form-urlencoded", null, false, 15000);
                    } catch (Exception ignored) {
                        continue;
                    }
                    if (pollGeneration.get() != gen) break;

                    JSONObject json;
                    try {
                        json = new JSONObject(resp.body);
                    } catch (Exception ignored) {
                        continue;
                    }

                    String accessToken = json.optString("access_token", "");
                    if (!accessToken.isEmpty()) {
                        credentials.put(KEY_GITHUB_TOKEN, accessToken);
                        String user = fetchGitHubUser(accessToken);
                        if (user != null && !user.isEmpty()) {
                            cachedUser = user;
                            credentials.put(KEY_GITHUB_USER, user);
                        }
                        // Exchange immediately to verify Copilot entitlement
                        try {
                            ensureApiToken(accessToken, true);
                            lastKind = "Normal";
                            lastMessage = (cachedUser != null && !cachedUser.isEmpty())
                                    ? "Signed in as " + cachedUser + "."
                                    : "Signed in to GitHub Copilot.";
                        } catch (Exception e) {
                            lastKind = "Error";
                            lastMessage = e.getMessage() == null
                                    ? "Signed in to GitHub, but Copilot token exchange failed."
                                    : e.getMessage();
                        }
                        polling.set(false);
                        emitStatus();
                        return;
                    }

                    String error = json.optString("error", "");
                    if ("authorization_pending".equals(error)) {
                        continue;
                    } else if ("slow_down".equals(error)) {
                        intervalSec = Math.min(30, intervalSec + 5);
                    } else if ("expired_token".equals(error) || "access_denied".equals(error)) {
                        lastKind = "Error";
                        lastMessage = "access_denied".equals(error)
                                ? "GitHub Copilot sign-in was denied."
                                : "Device code expired. Please try signing in again.";
                        polling.set(false);
                        emitStatus();
                        return;
                    }
                }
                if (pollGeneration.get() == gen) {
                    lastKind = "Error";
                    lastMessage = "GitHub Copilot sign-in timed out.";
                    polling.set(false);
                    emitStatus();
                }
            } catch (Exception e) {
                if (pollGeneration.get() == gen) {
                    lastKind = "Error";
                    lastMessage = e.getMessage() == null ? "Sign-in polling failed." : e.getMessage();
                    polling.set(false);
                    emitStatus();
                }
            }
        }, "him-copilot-auth").start();
    }

    public void signOut() {
        pollGeneration.incrementAndGet();
        polling.set(false);
        cancelActiveCompletion();
        credentials.delete(KEY_GITHUB_TOKEN);
        credentials.delete(KEY_GITHUB_USER);
        cachedApiToken = null;
        cachedApiTokenExpiresAtSec = 0L;
        cachedProxyBase = DEFAULT_PROXY_BASE;
        cachedUser = null;
        lastKind = "Inactive";
        lastMessage = "Signed out of GitHub Copilot.";
        emitStatus();
    }

    public JSONObject verifyAuth() {
        JSONObject out = new JSONObject();
        try {
            String ghToken = credentials.get(KEY_GITHUB_TOKEN);
            if (ghToken == null || ghToken.isEmpty()) {
                lastKind = "Inactive";
                lastMessage = "Not signed in to GitHub Copilot.";
                emitStatus();
                out.put("signedIn", false);
                out.put("message", lastMessage);
                return out;
            }
            if (cachedUser == null || cachedUser.isEmpty()) {
                String u = fetchGitHubUser(ghToken);
                if (u != null && !u.isEmpty()) {
                    cachedUser = u;
                    credentials.put(KEY_GITHUB_USER, u);
                }
            }
            ensureApiToken(ghToken, true);
            lastKind = "Normal";
            lastMessage = (cachedUser != null && !cachedUser.isEmpty())
                    ? "Signed in as " + cachedUser + "."
                    : "Signed in to GitHub Copilot.";
            emitStatus();
            out.put("signedIn", true);
            if (cachedUser != null && !cachedUser.isEmpty()) out.put("user", cachedUser);
            out.put("message", lastMessage);
        } catch (Exception e) {
            String msg = e.getMessage() == null ? "Copilot auth check failed." : e.getMessage();
            lastKind = "Error";
            lastMessage = msg;
            emitStatus();
            try {
                out.put("signedIn", false);
                out.put("message", msg);
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    public JSONObject complete(String inputJson) {
        final int seq = completionSeq.incrementAndGet();
        cancelActiveCompletion();

        try {
            String ghToken = credentials.get(KEY_GITHUB_TOKEN);
            if (ghToken == null || ghToken.isEmpty()) {
                return null;
            }

            JSONObject input = new JSONObject(inputJson == null ? "{}" : inputJson);
            String text = input.optString("text", "");
            String languageId = input.optString("languageId", "plaintext");
            int line = Math.max(0, input.optInt("line", 0));
            int character = Math.max(0, input.optInt("character", 0));

            int offset = positionToOffset(text, line, character);
            int prefixStart = Math.max(0, offset - MAX_PREFIX_CHARS);
            int suffixEnd = Math.min(text.length(), offset + MAX_SUFFIX_CHARS);
            String prefix = text.substring(prefixStart, offset);
            String suffix = text.substring(offset, suffixEnd);

            // Don't waste API calls on completely empty buffers
            if (prefix.trim().isEmpty() && suffix.trim().isEmpty()) {
                return null;
            }

            String apiToken = ensureApiToken(ghToken, false);
            if (completionSeq.get() != seq) return null;

            JSONObject extra = new JSONObject();
            extra.put("language", mapLanguageId(languageId));
            extra.put("next_indent", 0);
            extra.put("trim_by_indentation", true);

            JSONArray stop = new JSONArray();
            stop.put("\n\n");

            JSONObject payload = new JSONObject();
            payload.put("prompt", prefix);
            payload.put("suffix", suffix);
            payload.put("max_tokens", 256);
            payload.put("temperature", 0);
            payload.put("top_p", 1);
            payload.put("n", 1);
            payload.put("stop", stop);
            payload.put("extra", extra);

            String endpoint = cachedProxyBase.replaceAll("/+$", "") + "/v1/engines/copilot-codex/completions";
            busy = true;
            HttpResponse resp = httpRequest("POST", endpoint, payload.toString(),
                    "application/json", apiToken, true, 12000);
            busy = false;

            if (completionSeq.get() != seq) return null;

            if (resp.code == 401 || resp.code == 403) {
                // Retry once with refreshed Copilot API token
                apiToken = ensureApiToken(ghToken, true);
                if (completionSeq.get() != seq) return null;
                busy = true;
                resp = httpRequest("POST", endpoint, payload.toString(),
                        "application/json", apiToken, true, 12000);
                busy = false;
                if (completionSeq.get() != seq) return null;
            }

            if (resp.code < 200 || resp.code >= 300) {
                return null;
            }

            String completionText = extractCompletionText(resp.body);
            if (completionText == null || completionText.isEmpty()) {
                return null;
            }

            JSONObject range = new JSONObject();
            range.put("startLine", line + 1);
            range.put("startColumn", character + 1);
            range.put("endLine", line + 1);
            range.put("endColumn", character + 1);

            JSONObject result = new JSONObject();
            result.put("text", completionText);
            result.put("range", range);
            return result;
        } catch (Exception ignored) {
            busy = false;
            return null;
        }
    }

    public void cancelActiveCompletion() {
        HttpURLConnection conn = activeCompletionConn;
        activeCompletionConn = null;
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
    }

    public void cleanup() {
        pollGeneration.incrementAndGet();
        polling.set(false);
        cancelActiveCompletion();
    }

    private synchronized String ensureApiToken(String ghToken, boolean forceRefresh) throws Exception {
        long nowSec = System.currentTimeMillis() / 1000L;
        if (!forceRefresh && cachedApiToken != null && cachedApiTokenExpiresAtSec - nowSec > 60) {
            return cachedApiToken;
        }
        HttpResponse resp = httpRequest("GET", COPILOT_TOKEN_URL, null,
                null, "token " + ghToken, false, 15000);
        if (resp.code == 401) {
            throw new Exception("GitHub token expired or revoked. Please sign in again.");
        }
        if (resp.code == 403 || resp.code == 404) {
            throw new Exception("No active GitHub Copilot subscription found for this account.");
        }
        if (resp.code < 200 || resp.code >= 300) {
            throw new Exception("Copilot token request failed (HTTP " + resp.code + ").");
        }
        JSONObject json = new JSONObject(resp.body);
        String token = json.optString("token", "");
        if (token.isEmpty()) {
            throw new Exception("Copilot token response was empty.");
        }
        long expiresAt = json.optLong("expires_at", nowSec + 1800L);
        JSONObject endpoints = json.optJSONObject("endpoints");
        if (endpoints != null) {
            String proxy = endpoints.optString("proxy", "");
            if (!proxy.isEmpty()) {
                cachedProxyBase = proxy;
            }
        }
        cachedApiToken = token;
        cachedApiTokenExpiresAtSec = expiresAt;
        return token;
    }

    private String fetchGitHubUser(String ghToken) {
        try {
            HttpResponse resp = httpRequest("GET", GITHUB_USER_URL, null,
                    null, "token " + ghToken, false, 10000);
            if (resp.code >= 200 && resp.code < 300) {
                JSONObject json = new JSONObject(resp.body);
                return json.optString("login", null);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private String extractCompletionText(String rawBody) {
        if (rawBody == null || rawBody.trim().isEmpty()) return null;
        String trimmed = rawBody.trim();
        try {
            // Standard JSON response
            if (trimmed.startsWith("{")) {
                JSONObject json = new JSONObject(trimmed);
                JSONArray choices = json.optJSONArray("choices");
                if (choices != null && choices.length() > 0) {
                    JSONObject first = choices.getJSONObject(0);
                    String text = first.optString("text", "");
                    if (!text.isEmpty()) return text;
                }
                return null;
            }
            // SSE fallback (if proxy returns data: lines)
            StringBuilder sb = new StringBuilder();
            String[] lines = trimmed.split("\\r?\\n");
            for (String line : lines) {
                if (!line.startsWith("data:")) continue;
                String data = line.substring(5).trim();
                if (data.isEmpty() || "[DONE]".equals(data)) continue;
                JSONObject chunk = new JSONObject(data);
                JSONArray choices = chunk.optJSONArray("choices");
                if (choices != null && choices.length() > 0) {
                    JSONObject first = choices.getJSONObject(0);
                    String t = first.optString("text", "");
                    if (!t.isEmpty()) sb.append(t);
                }
            }
            return sb.length() > 0 ? sb.toString() : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static int positionToOffset(String text, int targetLine, int targetCol) {
        if (text == null || text.isEmpty()) return 0;
        int line = 0;
        int idx = 0;
        int len = text.length();
        while (line < targetLine && idx < len) {
            char ch = text.charAt(idx++);
            if (ch == '\n') {
                line++;
            } else if (ch == '\r') {
                if (idx < len && text.charAt(idx) == '\n') idx++;
                line++;
            }
        }
        int col = 0;
        while (col < targetCol && idx < len) {
            char ch = text.charAt(idx);
            if (ch == '\n' || ch == '\r') break;
            idx++;
            col++;
        }
        return Math.max(0, Math.min(len, idx));
    }

    private static String mapLanguageId(String lang) {
        if (lang == null || lang.isEmpty()) return "plaintext";
        String l = lang.toLowerCase();
        switch (l) {
            case "js": return "javascript";
            case "ts": return "typescript";
            case "py": return "python";
            case "sh":
            case "bash":
            case "zsh": return "shellscript";
            case "yml": return "yaml";
            default: return l;
        }
    }

    private static class HttpResponse {
        final int code;
        final String body;
        HttpResponse(int code, String body) {
            this.code = code;
            this.body = body;
        }
    }

    private HttpResponse httpRequest(
            String method,
            String urlStr,
            String body,
            String contentType,
            String authHeaderOrBearer,
            boolean isCompletion,
            int timeoutMs
    ) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            if (isCompletion) {
                activeCompletionConn = conn;
            }
            conn.setRequestMethod(method);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("User-Agent", USER_AGENT);
            conn.setRequestProperty("Editor-Version", EDITOR_VERSION);
            conn.setRequestProperty("Editor-Plugin-Version", PLUGIN_VERSION);
            conn.setRequestProperty("Connection", "close");

            if (authHeaderOrBearer != null && !authHeaderOrBearer.isEmpty()) {
                if (authHeaderOrBearer.startsWith("token ") || authHeaderOrBearer.startsWith("Bearer ")) {
                    conn.setRequestProperty("Authorization", authHeaderOrBearer);
                } else {
                    conn.setRequestProperty("Authorization", "Bearer " + authHeaderOrBearer);
                }
            }
            if (isCompletion) {
                conn.setRequestProperty("Openai-Intent", "copilot-ghost");
            }

            if (body != null && !body.isEmpty() && ("POST".equals(method) || "PUT".equals(method))) {
                conn.setDoOutput(true);
                if (contentType != null) {
                    conn.setRequestProperty("Content-Type", contentType);
                }
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                }
            }

            int code = conn.getResponseCode();
            InputStream stream = (code >= 400) ? conn.getErrorStream() : conn.getInputStream();
            String respBody = "";
            if (stream != null) {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                    StringBuilder sb = new StringBuilder();
                    char[] buf = new char[2048];
                    int n;
                    while ((n = br.read(buf)) > 0) {
                        sb.append(buf, 0, n);
                    }
                    respBody = sb.toString();
                }
            }
            return new HttpResponse(code, respBody);
        } finally {
            if (isCompletion && activeCompletionConn == conn) {
                activeCompletionConn = null;
            }
            if (conn != null) conn.disconnect();
        }
    }
}

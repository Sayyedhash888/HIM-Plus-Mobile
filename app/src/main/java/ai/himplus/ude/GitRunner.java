package ai.himplus.ude;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * Executes real git commands inside the active workspace using $PREFIX/bin/git
 * (or Termux / system git on PATH). Supports HTTPS PATs and SSH keys stored in
 * Android Keystore.
 */
public class GitRunner {

    public interface CloneProgressCallback {
        void onOutput(String stream, String chunk);
    }

    private final StorageManagerHelper storage;
    private final TermuxEnvManager termux;
    private final CredentialStore credentials;

    public GitRunner(StorageManagerHelper storage, TermuxEnvManager termux, CredentialStore credentials) {
        this.storage = storage;
        this.termux = termux;
        this.credentials = credentials;
    }

    private static class GitResult {
        int code;
        String stdout = "";
        String stderr = "";
    }

    public boolean isGitAvailable() {
        return termux.findExecutable("git") != null;
    }

    private String gitBinary() {
        String bin = termux.findExecutable("git");
        return bin != null ? bin : "git";
    }

    private GitResult run(File cwd, List<String> args, long timeoutMs, Map<String, String> extraEnv,
                          CloneProgressCallback cb) {
        GitResult res = new GitResult();
        String git = termux.findExecutable("git");
        if (git == null) {
            res.code = 127;
            res.stderr = "git is not installed yet. Open Settings -> Storage & Termux to install the Termux bootstrap (includes git, python3, openssh, node).";
            return res;
        }
        try {
            List<String> cmd = new ArrayList<>();
            cmd.add(git);
            cmd.addAll(args);
            ProcessBuilder pb = new ProcessBuilder(cmd);
            if (cwd != null && cwd.isDirectory()) pb.directory(cwd);
            Map<String, String> env = pb.environment();
            env.clear();
            env.putAll(termux.buildEnv(cwd != null ? cwd.getAbsolutePath() : storage.projectsDir().getAbsolutePath()));
            env.put("GIT_TERMINAL_PROMPT", "0");
            if (extraEnv != null) env.putAll(extraEnv);

            Process p = pb.start();
            try {
                p.getOutputStream().close();
            } catch (Exception ignored) {
            }
            ByteArrayOutputStream outBuf = new ByteArrayOutputStream();
            ByteArrayOutputStream errBuf = new ByteArrayOutputStream();
            Thread tOut = readThread(p.getInputStream(), outBuf, "stdout", cb);
            Thread tErr = readThread(p.getErrorStream(), errBuf, "stderr", cb);
            tOut.start();
            tErr.start();
            boolean finished = p.waitFor(timeoutMs > 0 ? timeoutMs : 30000L, TimeUnit.MILLISECONDS);
            if (!finished) p.destroyForcibly();
            tOut.join(1500);
            tErr.join(1500);
            res.code = finished ? p.exitValue() : 124;
            res.stdout = new String(outBuf.toByteArray(), StandardCharsets.UTF_8);
            res.stderr = new String(errBuf.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            res.code = 127;
            res.stderr = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
        }
        return res;
    }

    private static Thread readThread(InputStream in, ByteArrayOutputStream sink, String stream, CloneProgressCallback cb) {
        return new Thread(() -> {
            try (InputStreamReader r = new InputStreamReader(in, StandardCharsets.UTF_8)) {
                char[] buf = new char[1024];
                int n;
                while ((n = r.read(buf)) > 0) {
                    String chunk = new String(buf, 0, n);
                    synchronized (sink) {
                        sink.write(chunk.getBytes(StandardCharsets.UTF_8));
                    }
                    if (cb != null) cb.onOutput(stream, chunk);
                }
            } catch (Exception ignored) {
            }
        });
    }

    private File resolveDir(String rootPath) {
        try {
            File f = storage.resolve(rootPath);
            if (f.isDirectory()) return f;
            File p = f.getParentFile();
            if (p != null && p.isDirectory()) return p;
        } catch (Exception ignored) {
        }
        return storage.workspaceDir();
    }

    public JSONObject status(String rootPath) {
        JSONObject out = new JSONObject();
        try {
            File dir = resolveDir(rootPath);
            out.put("ok", true);
            out.put("root", rootPath);
            out.put("gitAvailable", isGitAvailable());

            // Fast fallback check for .git directory when git binary is absent
            boolean hasGitDir = new File(dir, ".git").exists();
            if (!isGitAvailable()) {
                out.put("isRepo", hasGitDir);
                out.put("branch", hasGitDir ? readHeadBranch(dir) : JSONObject.NULL);
                out.put("files", new JSONArray());
                out.put("ahead", 0);
                out.put("behind", 0);
                if (hasGitDir) out.put("warning", "git binary not installed — install Termux bootstrap for full Git support.");
                return out;
            }

            GitResult r = run(dir, Arrays.asList("status", "--porcelain=v1", "-b"), 15000, null, null);
            if (r.code != 0) {
                out.put("isRepo", false);
                out.put("branch", JSONObject.NULL);
                out.put("files", new JSONArray());
                out.put("ahead", 0);
                out.put("behind", 0);
                return out;
            }

            String branch = null;
            int ahead = 0;
            int behind = 0;
            JSONArray files = new JSONArray();
            String[] lines = r.stdout.split("\r?\n");
            for (String line : lines) {
                if (line.isEmpty()) continue;
                if (line.startsWith("## ")) {
                    String header = line.substring(3).trim();
                    int bracket = header.indexOf('[');
                    if (bracket >= 0) {
                        String meta = header.substring(bracket + 1, header.indexOf(']') > bracket ? header.indexOf(']') : header.length());
                        for (String part : meta.split(",")) {
                            String pt = part.trim();
                            if (pt.startsWith("ahead ")) {
                                try { ahead = Integer.parseInt(pt.substring(6).trim()); } catch (Exception ignored) {}
                            } else if (pt.startsWith("behind ")) {
                                try { behind = Integer.parseInt(pt.substring(7).trim()); } catch (Exception ignored) {}
                            }
                        }
                        header = header.substring(0, bracket).trim();
                    }
                    int dots = header.indexOf("...");
                    branch = dots >= 0 ? header.substring(0, dots) : header;
                    if (branch.startsWith("No commits yet on ")) {
                        branch = branch.substring("No commits yet on ".length());
                    }
                    continue;
                }
                if (line.length() < 4) continue;
                char x = line.charAt(0);
                char y = line.charAt(1);
                String path = line.substring(3).trim();
                int arrow = path.indexOf(" -> ");
                if (arrow >= 0) path = path.substring(arrow + 4);
                if (path.startsWith("\"") && path.endsWith("\"") && path.length() >= 2) {
                    path = path.substring(1, path.length() - 1);
                }

                JSONObject f = new JSONObject();
                f.put("path", path);
                f.put("index", String.valueOf(x));
                f.put("working", String.valueOf(y));
                f.put("staged", x != ' ' && x != '?');
                f.put("unstaged", y != ' ' || x == '?');
                f.put("untracked", x == '?' && y == '?');
                String statusCode = x == '?' ? "U" : (x != ' ' ? String.valueOf(x) : String.valueOf(y));
                f.put("status", statusCode);
                files.put(f);
            }

            out.put("isRepo", true);
            out.put("branch", branch == null ? JSONObject.NULL : branch);
            out.put("ahead", ahead);
            out.put("behind", behind);
            out.put("files", files);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    public JSONObject repoSummary(File dir) {
        JSONObject s = new JSONObject();
        try {
            boolean hasGit = new File(dir, ".git").exists();
            s.put("isRepo", hasGit);
            if (!hasGit) {
                s.put("branch", JSONObject.NULL);
                s.put("modifiedCount", 0);
                return s;
            }
            if (isGitAvailable()) {
                JSONObject st = status(dir.getAbsolutePath());
                s.put("branch", st.opt("branch"));
                JSONArray files = st.optJSONArray("files");
                s.put("modifiedCount", files != null ? files.length() : 0);
            } else {
                s.put("branch", readHeadBranch(dir));
                s.put("modifiedCount", 0);
            }
        } catch (Exception ignored) {
        }
        return s;
    }

    private static String readHeadBranch(File repoDir) {
        File head = new File(repoDir, ".git/HEAD");
        if (!head.exists()) return "main";
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new java.io.FileInputStream(head), StandardCharsets.UTF_8))) {
            String line = br.readLine();
            if (line == null) return "HEAD";
            if (line.startsWith("ref: refs/heads/")) return line.substring("ref: refs/heads/".length()).trim();
            return line.length() > 7 ? line.substring(0, 7) : line;
        } catch (Exception e) {
            return "HEAD";
        }
    }

    public JSONObject branches(String rootPath) {
        JSONObject out = new JSONObject();
        try {
            File dir = resolveDir(rootPath);
            GitResult r = run(dir, Arrays.asList("branch", "--list", "--format=%(refname:short)\t%(HEAD)"), 15000, null, null);
            if (r.code != 0) return fail(r.stderr);
            JSONArray list = new JSONArray();
            for (String line : r.stdout.split("\r?\n")) {
                if (line.trim().isEmpty()) continue;
                String[] parts = line.split("\t");
                JSONObject b = new JSONObject();
                b.put("name", parts[0].trim());
                b.put("current", parts.length > 1 && "*".equals(parts[1].trim()));
                list.put(b);
            }
            out.put("ok", true);
            out.put("branches", list);
        } catch (Exception e) {
            return fail(e.getMessage());
        }
        return out;
    }

    public JSONObject checkout(String rootPath, String branch, boolean create) {
        File dir = resolveDir(rootPath);
        List<String> args = create
                ? Arrays.asList("checkout", "-b", branch)
                : Arrays.asList("checkout", branch);
        GitResult r = run(dir, args, 20000, null, null);
        return simpleResult(r);
    }

    public JSONObject stage(String rootPath, List<String> paths) {
        File dir = resolveDir(rootPath);
        List<String> args = new ArrayList<>();
        args.add("add");
        if (paths == null || paths.isEmpty()) {
            args.add("-A");
        } else {
            args.add("--");
            args.addAll(paths);
        }
        return simpleResult(run(dir, args, 20000, null, null));
    }

    public JSONObject unstage(String rootPath, List<String> paths) {
        File dir = resolveDir(rootPath);
        List<String> args = new ArrayList<>();
        args.add("reset");
        args.add("HEAD");
        if (paths != null && !paths.isEmpty()) {
            args.add("--");
            args.addAll(paths);
        }
        return simpleResult(run(dir, args, 20000, null, null));
    }

    public JSONObject discard(String rootPath, String filePath) {
        File dir = resolveDir(rootPath);
        GitResult r = run(dir, Arrays.asList("checkout", "--", filePath), 15000, null, null);
        if (r.code != 0) {
            // Possibly untracked file
            try {
                File f = new File(dir, filePath);
                if (f.exists()) //noinspection ResultOfMethodCallIgnored
                    f.delete();
                return okResult("", "");
            } catch (Exception ignored) {
            }
        }
        return simpleResult(r);
    }

    public JSONObject diff(String rootPath, String filePath, boolean staged) {
        File dir = resolveDir(rootPath);
        List<String> args = new ArrayList<>();
        args.add("diff");
        if (staged) args.add("--cached");
        if (filePath != null && !filePath.trim().isEmpty()) {
            args.add("--");
            args.add(filePath.trim());
        }
        GitResult r = run(dir, args, 20000, null, null);
        JSONObject o = new JSONObject();
        try {
            o.put("ok", r.code == 0);
            o.put("diff", r.stdout);
            if (r.code != 0) o.put("error", r.stderr);
        } catch (Exception ignored) {
        }
        return o;
    }

    public JSONObject showFile(String rootPath, String ref, String filePath) {
        File dir = resolveDir(rootPath);
        String spec = (ref == null || ref.isEmpty() ? "HEAD" : ref) + ":" + filePath;
        GitResult r = run(dir, Arrays.asList("show", spec), 15000, null, null);
        JSONObject o = new JSONObject();
        try {
            o.put("ok", r.code == 0);
            o.put("content", r.stdout);
            if (r.code != 0) o.put("error", r.stderr);
        } catch (Exception ignored) {
        }
        return o;
    }

    public JSONObject commit(String rootPath, String message) {
        if (message == null || message.trim().isEmpty()) return fail("Commit message is required.");
        File dir = resolveDir(rootPath);
        return simpleResult(run(dir, Arrays.asList("commit", "-m", message.trim()), 20000, null, null));
    }

    public JSONObject log(String rootPath, int limit) {
        File dir = resolveDir(rootPath);
        int max = limit > 0 ? Math.min(limit, 100) : 25;
        GitResult r = run(dir, Arrays.asList("log", "-n", String.valueOf(max),
                "--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s", "--date=short"), 15000, null, null);
        if (r.code != 0) return fail(r.stderr);
        JSONArray commits = new JSONArray();
        try {
            for (String line : r.stdout.split("\r?\n")) {
                if (line.trim().isEmpty()) continue;
                String[] parts = line.split("\u001f");
                if (parts.length < 5) continue;
                JSONObject c = new JSONObject();
                c.put("hash", parts[0]);
                c.put("shortHash", parts[1]);
                c.put("author", parts[2]);
                c.put("date", parts[3]);
                c.put("message", parts[4]);
                commits.put(c);
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("commits", commits);
            return out;
        } catch (Exception e) {
            return fail(e.getMessage());
        }
    }

    public JSONObject pull(String rootPath, String patKey) {
        File dir = resolveDir(rootPath);
        Map<String, String> extraEnv = authEnv(patKey, null);
        return simpleResult(run(dir, Collections.singletonList("pull"), 60000, extraEnv, null));
    }

    public JSONObject push(String rootPath, String patKey) {
        File dir = resolveDir(rootPath);
        Map<String, String> extraEnv = authEnv(patKey, null);
        return simpleResult(run(dir, Collections.singletonList("push"), 60000, extraEnv, null));
    }

    public JSONObject stash(String rootPath) {
        return simpleResult(run(resolveDir(rootPath), Collections.singletonList("stash"), 20000, null, null));
    }

    public JSONObject stashPop(String rootPath) {
        return simpleResult(run(resolveDir(rootPath), Arrays.asList("stash", "pop"), 20000, null, null));
    }

    public JSONObject cloneRepo(String rawUrl, String targetDirName, String patKey, String sshKeyName,
                                CloneProgressCallback cb) {
        try {
            if (rawUrl == null || rawUrl.trim().isEmpty()) return fail("Repository URL is required.");
            String url = rawUrl.trim();
            String repoName = (targetDirName != null && !targetDirName.trim().isEmpty())
                    ? targetDirName.trim()
                    : deriveRepoName(url);
            repoName = repoName.replaceAll("[^a-zA-Z0-9._-]", "-");
            if (repoName.isEmpty()) repoName = "repo-" + System.currentTimeMillis();

            File projects = storage.projectsDir();
            //noinspection ResultOfMethodCallIgnored
            projects.mkdirs();
            File dest = new File(projects, repoName);
            if (dest.exists()) {
                return fail("Folder already exists: " + storage.toDisplayPath(dest));
            }

            // Inject PAT into HTTPS GitHub/GitLab URLs if provided
            String effectiveUrl = url;
            String pat = patKey != null && !patKey.isEmpty() ? credentials.get(patKey) : null;
            if (pat != null && !pat.isEmpty() && url.startsWith("https://") && !url.contains("@")) {
                effectiveUrl = "https://x-access-token:" + URLEncoder.encode(pat, "UTF-8") + "@" + url.substring("https://".length());
            }

            Map<String, String> extraEnv = authEnv(patKey, sshKeyName);
            List<String> args = Arrays.asList("clone", "--progress", effectiveUrl, dest.getAbsolutePath());
            GitResult r = run(projects, args, 180000, extraEnv, cb);
            if (r.code != 0) {
                // Redact token if present in stderr
                String err = r.stderr;
                if (pat != null && !pat.isEmpty()) err = err.replace(pat, "***");
                return fail(err.isEmpty() ? "git clone failed (exit " + r.code + ")" : err);
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("path", dest.getAbsolutePath());
            out.put("displayPath", storage.toDisplayPath(dest));
            out.put("repoName", repoName);
            out.put("stdout", r.stdout);
            out.put("stderr", r.stderr);
            return out;
        } catch (Exception e) {
            return fail(e.getMessage());
        }
    }

    private Map<String, String> authEnv(String patKey, String sshKeyName) {
        java.util.HashMap<String, String> env = new java.util.HashMap<>();
        if (sshKeyName != null && !sshKeyName.isEmpty()) {
            String keyContent = credentials.get(sshKeyName);
            if (keyContent != null && !keyContent.isEmpty()) {
                try {
                    File sshDir = storage.sshDir();
                    //noinspection ResultOfMethodCallIgnored
                    sshDir.mkdirs();
                    File keyFile = new File(sshDir, "active_key");
                    try (FileOutputStream fos = new FileOutputStream(keyFile)) {
                        fos.write(keyContent.getBytes(StandardCharsets.UTF_8));
                    }
                    //noinspection ResultOfMethodCallIgnored
                    keyFile.setReadable(false, false);
                    //noinspection ResultOfMethodCallIgnored
                    keyFile.setReadable(true, true);
                    //noinspection ResultOfMethodCallIgnored
                    keyFile.setWritable(false, false);
                    //noinspection ResultOfMethodCallIgnored
                    keyFile.setWritable(true, true);
                    String ssh = termux.findExecutable("ssh");
                    String sshCmd = (ssh != null ? ssh : "ssh")
                            + " -i " + keyFile.getAbsolutePath()
                            + " -o StrictHostKeyChecking=accept-new";
                    env.put("GIT_SSH_COMMAND", sshCmd);
                } catch (Exception ignored) {
                }
            }
        }
        return env;
    }

    public static String deriveRepoName(String url) {
        String s = url.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        int slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf(':'));
        String name = slash >= 0 ? s.substring(slash + 1) : s;
        if (name.endsWith(".git")) name = name.substring(0, name.length() - 4);
        return name;
    }

    private static JSONObject simpleResult(GitResult r) {
        if (r.code == 0) return okResult(r.stdout, r.stderr);
        String msg = r.stderr != null && !r.stderr.trim().isEmpty() ? r.stderr.trim() : r.stdout.trim();
        return fail(msg.isEmpty() ? "git command failed (exit " + r.code + ")" : msg);
    }

    private static JSONObject okResult(String stdout, String stderr) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("stdout", stdout == null ? "" : stdout);
            o.put("stderr", stderr == null ? "" : stderr);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static JSONObject fail(String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", message == null ? "Git error" : message);
        } catch (Exception ignored) {
        }
        return o;
    }
}

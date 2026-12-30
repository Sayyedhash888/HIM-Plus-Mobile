package ai.himplus.ude;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

/**
 * Manages remote VM / SSH connections using Android Keystore credentials and
 * the Termux/system openssh binary inside the PTY terminal.
 */
public class SshManager {

    private final StorageManagerHelper storage;
    private final TermuxEnvManager termux;
    private final CredentialStore credentials;

    public SshManager(StorageManagerHelper storage, TermuxEnvManager termux, CredentialStore credentials) {
        this.storage = storage;
        this.termux = termux;
        this.credentials = credentials;
    }

    public boolean isSshInstalled() {
        return termux.findExecutable("ssh") != null;
    }

    public String sshBinary() {
        String bin = termux.findExecutable("ssh");
        return bin != null ? bin : "ssh";
    }

    public JSONObject getStatusJson() {
        JSONObject o = new JSONObject();
        try {
            String bin = termux.findExecutable("ssh");
            o.put("ok", true);
            o.put("sshInstalled", bin != null);
            o.put("sshPath", bin == null ? JSONObject.NULL : bin);
            o.put("sshDir", storage.sshDir().getAbsolutePath());
        } catch (Exception ignored) {
        }
        return o;
    }

    /**
     * Pure-Java TCP + SSH greeting banner probe (works even before openssh is installed).
     */
    public JSONObject testConnection(String host, int port) {
        JSONObject out = new JSONObject();
        String cleanHost = host == null ? "" : host.trim();
        int cleanPort = (port > 0 && port <= 65535) ? port : 22;
        if (cleanHost.isEmpty()) {
            try {
                out.put("ok", false);
                out.put("error", "Host or IP address is required.");
            } catch (Exception ignored) {
            }
            return out;
        }
        long start = System.currentTimeMillis();
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(cleanHost, cleanPort), 4500);
            socket.setSoTimeout(3000);
            long latency = System.currentTimeMillis() - start;
            String banner = "";
            try {
                BufferedReader br = new BufferedReader(
                        new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
                String line = br.readLine();
                if (line != null) banner = line.trim();
            } catch (Exception ignored) {
            }
            out.put("ok", true);
            out.put("reachable", true);
            out.put("host", cleanHost);
            out.put("port", cleanPort);
            out.put("latencyMs", latency);
            out.put("banner", banner);
            out.put("sshInstalled", isSshInstalled());
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("reachable", false);
                out.put("host", cleanHost);
                out.put("port", cleanPort);
                out.put("error", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    /**
     * Materializes a Keystore-stored private key to $HOME/.ssh/<safeId> with 0600 permissions
     * and returns its absolute path, or null if no key is stored under keyName.
     */
    private File materializeKey(String keyName) throws Exception {
        if (keyName == null || keyName.trim().isEmpty()) return null;
        String keyContent = credentials.get(keyName.trim());
        if (keyContent == null || keyContent.trim().isEmpty()) return null;
        File dir = storage.sshDir();
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        String safeName = keyName.trim().replaceAll("[^a-zA-Z0-9._-]", "_");
        File keyFile = new File(dir, safeName);
        String normalized = keyContent.endsWith("\n") ? keyContent : keyContent + "\n";
        try (FileOutputStream fos = new FileOutputStream(keyFile)) {
            fos.write(normalized.getBytes(StandardCharsets.UTF_8));
        }
        //noinspection ResultOfMethodCallIgnored
        keyFile.setReadable(false, false);
        //noinspection ResultOfMethodCallIgnored
        keyFile.setReadable(true, true);
        //noinspection ResultOfMethodCallIgnored
        keyFile.setWritable(false, false);
        //noinspection ResultOfMethodCallIgnored
        keyFile.setWritable(true, true);
        return keyFile;
    }

    /**
     * Builds the SSH command string to execute inside a live PTY session.
     */
    public JSONObject buildConnectCommand(String host, int port, String user, String keyName, String remotePath) {
        JSONObject out = new JSONObject();
        try {
            String cleanHost = host == null ? "" : host.trim();
            if (cleanHost.isEmpty()) {
                out.put("ok", false);
                out.put("error", "Host or IP address is required.");
                return out;
            }
            int cleanPort = (port > 0 && port <= 65535) ? port : 22;
            String cleanUser = user == null ? "" : user.trim();
            String target = cleanUser.isEmpty() ? cleanHost : (cleanUser + "@" + cleanHost);

            StringBuilder cmd = new StringBuilder();
            cmd.append(shellQuote(sshBinary()));
            cmd.append(" -tt");
            cmd.append(" -p ").append(cleanPort);
            cmd.append(" -o StrictHostKeyChecking=accept-new");
            cmd.append(" -o ServerAliveInterval=30");
            cmd.append(" -o ServerAliveCountMax=3");

            File keyFile = materializeKey(keyName);
            if (keyFile != null) {
                cmd.append(" -i ").append(shellQuote(keyFile.getAbsolutePath()));
            }
            cmd.append(" ").append(shellQuote(target));

            String rp = remotePath == null ? "" : remotePath.trim();
            if (!rp.isEmpty()) {
                String remoteCmd = "cd " + shellQuote(rp) + " && exec ${SHELL:-sh} -l";
                cmd.append(" ").append(shellQuote(remoteCmd));
            }

            out.put("ok", true);
            out.put("command", cmd.toString());
            out.put("sshInstalled", isSshInstalled());
            out.put("target", target);
            out.put("port", cleanPort);
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", e.getMessage() == null ? "Failed to prepare SSH command." : e.getMessage());
            } catch (Exception ignored) {
            }
        }
        return out;
    }

    private static String shellQuote(String s) {
        return "'" + s.replace("'", "'\"'\"'") + "'";
    }
}

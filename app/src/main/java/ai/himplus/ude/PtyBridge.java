package ai.himplus.ude;

/**
 * Thin Java wrapper over libhim_pty.so (app/src/main/jni/him_pty.c).
 * Loads lazily and degrades gracefully if the APK was built without NDK.
 */
public final class PtyBridge {

    public static final int SIGINT = 2;
    public static final int SIGHUP = 1;
    public static final int SIGKILL = 9;
    public static final int SIGTERM = 15;
    public static final int SIGWINCH = 28;

    private static final boolean LOADED;

    static {
        boolean ok = false;
        try {
            System.loadLibrary("him_pty");
            ok = true;
        } catch (Throwable ignored) {
            ok = false;
        }
        LOADED = ok;
    }

    private PtyBridge() {
    }

    public static boolean isAvailable() {
        return LOADED;
    }

    public static native int[] createSubprocess(
            String cmd,
            String cwd,
            String[] args,
            String[] envp,
            int rows,
            int cols
    );

    public static native void setPtyWindowSize(int fd, int rows, int cols, int pid);

    public static native int sendSignal(int pid, int sig);

    public static native int readFd(int fd, byte[] buffer, int maxLen);

    public static native int writeFd(int fd, byte[] data, int len);

    public static native void closeFd(int fd);

    public static native int waitFor(int pid);
}

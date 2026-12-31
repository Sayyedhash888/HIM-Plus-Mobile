#define _GNU_SOURCE
#include <jni.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>

/**
 * Minimal, dependency-free POSIX PTY engine for Android JNI.
 * Provides true pseudo-terminal allocation (posix_openpt / fork / setsid /
 * TIOCSCTTY), dynamic window resizing (TIOCSWINSZ / SIGWINCH), and process
 * group signalling (SIGINT / SIGTERM / SIGHUP / SIGKILL).
 */

static char **jstring_array_to_c(JNIEnv *env, jobjectArray arr) {
    if (!arr) return NULL;
    jsize len = (*env)->GetArrayLength(env, arr);
    char **out = (char **)calloc((size_t)len + 1, sizeof(char *));
    if (!out) return NULL;
    for (jsize i = 0; i < len; i++) {
        jstring js = (jstring)(*env)->GetObjectArrayElement(env, arr, i);
        if (js) {
            const char *utf = (*env)->GetStringUTFChars(env, js, NULL);
            if (utf) {
                out[i] = strdup(utf);
                (*env)->ReleaseStringUTFChars(env, js, utf);
            }
            (*env)->DeleteLocalRef(env, js);
        }
    }
    out[len] = NULL;
    return out;
}

static void free_c_array(char **arr) {
    if (!arr) return;
    for (int i = 0; arr[i] != NULL; i++) free(arr[i]);
    free(arr);
}

JNIEXPORT jintArray JNICALL
Java_ai_himplus_ude_PtyBridge_createSubprocess(
        JNIEnv *env,
        jclass clazz,
        jstring jCmd,
        jstring jCwd,
        jobjectArray jArgs,
        jobjectArray jEnvp,
        jint rows,
        jint cols) {

    const char *cmd = (*env)->GetStringUTFChars(env, jCmd, NULL);
    const char *cwd = jCwd ? (*env)->GetStringUTFChars(env, jCwd, NULL) : NULL;
    char **argv = jstring_array_to_c(env, jArgs);
    char **envp = jstring_array_to_c(env, jEnvp);

    int master_fd = posix_openpt(O_RDWR | O_NOCTTY);
    if (master_fd < 0) {
        if (cmd) (*env)->ReleaseStringUTFChars(env, jCmd, cmd);
        if (cwd) (*env)->ReleaseStringUTFChars(env, jCwd, cwd);
        free_c_array(argv);
        free_c_array(envp);
        return NULL;
    }
    fcntl(master_fd, F_SETFD, FD_CLOEXEC);

    if (grantpt(master_fd) != 0 || unlockpt(master_fd) != 0) {
        close(master_fd);
        if (cmd) (*env)->ReleaseStringUTFChars(env, jCmd, cmd);
        if (cwd) (*env)->ReleaseStringUTFChars(env, jCwd, cwd);
        free_c_array(argv);
        free_c_array(envp);
        return NULL;
    }

    char slave_name[128];
    if (ptsname_r(master_fd, slave_name, sizeof(slave_name)) != 0) {
        close(master_fd);
        if (cmd) (*env)->ReleaseStringUTFChars(env, jCmd, cmd);
        if (cwd) (*env)->ReleaseStringUTFChars(env, jCwd, cwd);
        free_c_array(argv);
        free_c_array(envp);
        return NULL;
    }

    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_row = (unsigned short)(rows > 0 ? rows : 24);
    ws.ws_col = (unsigned short)(cols > 0 ? cols : 80);
    ioctl(master_fd, TIOCSWINSZ, &ws);

    pid_t pid = fork();
    if (pid < 0) {
        close(master_fd);
        if (cmd) (*env)->ReleaseStringUTFChars(env, jCmd, cmd);
        if (cwd) (*env)->ReleaseStringUTFChars(env, jCwd, cwd);
        free_c_array(argv);
        free_c_array(envp);
        return NULL;
    }

    if (pid == 0) {
        // Child process: start a new session and attach the slave PTY
        close(master_fd);
        setsid();

        int slave_fd = open(slave_name, O_RDWR);
        if (slave_fd < 0) _exit(127);

        ioctl(slave_fd, TIOCSCTTY, 0);
        ioctl(slave_fd, TIOCSWINSZ, &ws);

        dup2(slave_fd, STDIN_FILENO);
        dup2(slave_fd, STDOUT_FILENO);
        dup2(slave_fd, STDERR_FILENO);
        if (slave_fd > STDERR_FILENO) close(slave_fd);

        // Reset signal handlers to default
        sigset_t set;
        sigfillset(&set);
        sigprocmask(SIG_UNBLOCK, &set, NULL);
        signal(SIGPIPE, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        signal(SIGQUIT, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        signal(SIGCHLD, SIG_DFL);

        if (cwd && cwd[0] != '\0') {
            if (chdir(cwd) != 0) {
                // ignore, keep inherited cwd
            }
        }

        if (envp) {
            execve(cmd, argv, envp);
        } else {
            execv(cmd, argv);
        }
        fprintf(stderr, "execve(%s) failed: %s\n", cmd ? cmd : "(null)", strerror(errno));
        _exit(127);
    }

    if (cmd) (*env)->ReleaseStringUTFChars(env, jCmd, cmd);
    if (cwd) (*env)->ReleaseStringUTFChars(env, jCwd, cwd);
    free_c_array(argv);
    free_c_array(envp);

    // Return [master_fd, child_pid]
    jintArray result = (*env)->NewIntArray(env, 2);
    jint pair[2] = {master_fd, (jint)pid};
    (*env)->SetIntArrayRegion(env, result, 0, 2, pair);
    return result;
}

JNIEXPORT void JNICALL
Java_ai_himplus_ude_PtyBridge_setPtyWindowSize(
        JNIEnv *env, jclass clazz, jint fd, jint rows, jint cols, jint pid) {
    if (fd < 0) return;
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    ws.ws_row = (unsigned short)(rows > 0 ? rows : 24);
    ws.ws_col = (unsigned short)(cols > 0 ? cols : 80);
    ioctl(fd, TIOCSWINSZ, &ws);
    if (pid > 0) {
        kill(-pid, SIGWINCH);
    }
}

JNIEXPORT jint JNICALL
Java_ai_himplus_ude_PtyBridge_sendSignal(
        JNIEnv *env, jclass clazz, jint pid, jint sig) {
    if (pid <= 0) return -1;
    // Signal the entire process group first so child pipelines receive Ctrl+C
    int r = kill(-pid, sig);
    if (r != 0) {
        r = kill(pid, sig);
    }
    return r;
}

JNIEXPORT jint JNICALL
Java_ai_himplus_ude_PtyBridge_readFd(
        JNIEnv *env, jclass clazz, jint fd, jbyteArray buffer, jint maxLen) {
    if (fd < 0 || !buffer || maxLen <= 0) return -1;
    jbyte *buf = (jbyte *)malloc((size_t)maxLen);
    if (!buf) return -1;
    ssize_t n = read(fd, buf, (size_t)maxLen);
    if (n > 0) {
        (*env)->SetByteArrayRegion(env, buffer, 0, (jsize)n, buf);
    }
    free(buf);
    return (jint)n;
}

JNIEXPORT jint JNICALL
Java_ai_himplus_ude_PtyBridge_writeFd(
        JNIEnv *env, jclass clazz, jint fd, jbyteArray data, jint len) {
    if (fd < 0 || !data || len <= 0) return -1;
    jbyte *bytes = (*env)->GetByteArrayElements(env, data, NULL);
    if (!bytes) return -1;
    ssize_t written = write(fd, bytes, (size_t)len);
    (*env)->ReleaseByteArrayElements(env, data, bytes, JNI_ABORT);
    return (jint)written;
}

JNIEXPORT void JNICALL
Java_ai_himplus_ude_PtyBridge_closeFd(JNIEnv *env, jclass clazz, jint fd) {
    if (fd >= 0) close(fd);
}

JNIEXPORT jint JNICALL
Java_ai_himplus_ude_PtyBridge_waitFor(JNIEnv *env, jclass clazz, jint pid) {
    if (pid <= 0) return -1;
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -1;
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return status;
}

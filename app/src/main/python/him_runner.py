"""HIM+ UDE — on-device Python runner.

Called from HimNative.java through Chaquopy (CPython embedded in the APK).
Every entry point returns a JSON string so the Java/JS side stays trivial:

    {"code": 0, "stdout": "...", "stderr": "..."}

Supported CLI shapes (translated by HimNative before calling here):
    python3 script.py [args...]
    python3 -m module [args...]      (e.g. -m py_compile file.py, -m json.tool ...)
    python3 -c "code" [args...]
    python3 -V / --version
"""

import contextlib
import io
import json
import os
import runpy
import sys
import traceback
import types

_NOTEBOOK_NAMESPACES = {}
_NOTEBOOK_COUNTS = {}


def _capture(fn):
    stdout = io.StringIO()
    stderr = io.StringIO()
    code = 0
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                fn()
            except SystemExit as exc:
                if isinstance(exc.code, int):
                    code = exc.code
                elif exc.code is None:
                    code = 0
                else:
                    stderr.write(str(exc.code) + "\n")
                    code = 1
            except BaseException:
                traceback.print_exc()
                code = 1
    except BaseException:
        traceback.print_exc(file=stderr)
        code = 1
    return json.dumps({"code": code, "stdout": stdout.getvalue(), "stderr": stderr.getvalue()})


def _with_cwd(cwd):
    if cwd:
        try:
            os.chdir(cwd)
        except OSError:
            pass
    home = os.environ.get("HOME") or os.getcwd()
    try:
        os.makedirs(home, exist_ok=True)
    except OSError:
        pass


def _parse_args(args_json):
    if not args_json:
        return []
    try:
        value = json.loads(args_json)
        return [str(item) for item in value] if isinstance(value, list) else []
    except Exception:
        return []


def version():
    _with_cwd(None)
    return sys.version.replace("\n", " ")


def run_script(script_path, args_json, cwd):
    args = _parse_args(args_json)
    _with_cwd(cwd)

    def go():
        folder = os.path.dirname(os.path.abspath(script_path))
        if folder and folder not in sys.path:
            sys.path.insert(0, folder)
        sys.argv = [script_path] + args
        runpy.run_path(script_path, run_name="__main__")

    return _capture(go)


def run_module(module_name, args_json, cwd):
    args = _parse_args(args_json)
    _with_cwd(cwd)

    def go():
        sys.argv = [module_name] + args
        runpy.run_module(module_name, run_name="__main__", alter_sys=True)

    return _capture(go)


def run_code(source, args_json, cwd):
    args = _parse_args(args_json)
    _with_cwd(cwd)

    def go():
        sys.argv = ["-c"] + args
        namespace = {"__name__": "__main__", "__builtins__": __builtins__}
        exec(compile(source, "<string>", "exec"), namespace, namespace)

    return _capture(go)


def compile_file(path, cwd):
    """python3 -m py_compile <path>, reporting the produced .pyc path."""
    _with_cwd(cwd)

    def go():
        import py_compile

        target = py_compile.compile(path, doraise=True)
        print("compiled -> " + str(target))

    return _capture(go)


def notebook_exec(path, source):
    """Execute a notebook cell in a persistent namespace per notebook path."""
    namespace = _NOTEBOOK_NAMESPACES.get(path)
    if namespace is None:
        namespace = {"__name__": "__main__"}
        _NOTEBOOK_NAMESPACES[path] = namespace
    count = _NOTEBOOK_COUNTS.get(path, 0) + 1
    _NOTEBOOK_COUNTS[path] = count
    stdout = io.StringIO()
    stderr = io.StringIO()
    outputs = []
    ok = True
    error = None
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            exec(compile(source, path, "exec"), namespace, namespace)
    except BaseException as exc:
        ok = False
        error = "%s: %s" % (type(exc).__name__, exc)
        tb = traceback.format_exc()
        outputs.append({
            "type": "error",
            "ename": type(exc).__name__,
            "evalue": str(exc),
            "traceback": tb.strip().split("\n"),
        })
    out_text = stdout.getvalue()
    err_text = stderr.getvalue()
    if out_text:
        outputs.insert(0, {"type": "stream", "name": "stdout", "text": out_text})
    if err_text:
        outputs.insert(1 if out_text else 0, {"type": "stream", "name": "stderr", "text": err_text})
    return json.dumps({
        "ok": ok,
        "error": error,
        "executionCount": count,
        "outputs": outputs,
    })

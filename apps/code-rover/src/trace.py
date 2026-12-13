# Executed inside the existing JupyterLite kernel on an explicit Visualise run.
def _rover_trace(source, initial):
    import json
    import sys
    import types
    from contextlib import redirect_stdout
    from itertools import islice

    class Output:
        text = ""

        def write(self, text):
            self.text = (self.text + text[:1200])[-1200:]
            return len(text)

        def flush(self):
            pass

    out = Output()
    events = []
    refs = {}
    scope = {"__name__": "__main__", **initial}
    file = "<rover>"
    limit = 200
    clipped = False
    previous = sys.gettrace()
    error = ""
    failed_line = None

    def describe(value, depth=0):
        kind = type(value)
        if kind is str:
            return repr(value[:60]) + ("…" if len(value) > 60 else "")
        if kind is int and value.bit_length() > 320:
            return "<large integer>"
        if value is None or kind in (bool, int, float, complex):
            return repr(value)
        if kind is types.FunctionType:
            return "def " + value.__name__[:36] + "(…)"
        if kind is type:
            return "class " + value.__name__[:36]
        if kind is types.ModuleType:
            return value.__name__[:36] + " module"
        label = kind.__name__[:32]
        # Keep a stable reference label for aliases, including list slices.
        ref = ""
        if kind in (list, dict, set) or kind.__module__ in ("__main__", "numpy"):
            key = id(value)
            if key not in refs and len(refs) < 180:
                refs[key] = (len(refs) + 1, value)
            if key in refs:
                ref = "#" + str(refs[key][0]) + " "
        if depth >= 2:
            return ref + label
        if kind in (list, tuple, set, dict):
            braces = {list: "[]", tuple: "()", dict: "{}", set: "{}"}[kind]
            items = []
            for item in islice(value, 6):
                part = describe(item, depth + 1)
                if kind is dict:
                    part += ": " + describe(value[item], depth + 1)
                items.append(part)
            if len(value) > 6:
                items.append("…")
            return (ref + braces[0] + ", ".join(items) + braces[1])[:120]
        if kind.__module__ == "numpy":
            if label == "ndarray":
                vals = [describe(v.item(), depth + 1) for v in islice(value.flat, 5)]
                if value.size > 5:
                    vals.append("…")
                return ref + "array " + str(value.shape) + " [" + ", ".join(vals) + "]"
            return str(value)[:50]
        if kind.__module__ == "__main__" and hasattr(value, "__dict__"):
            return ref + label + " " + describe(vars(value), depth + 1)
        return ref + label

    def snapshot(mapping):
        rows = []
        for k, v in mapping.items():
            if type(k) is not str or k.startswith("__"):
                continue
            try:
                rows.append([k[:48], describe(v)[:120]])
            except Exception:
                rows.append([k[:48], "…"])
            if len(rows) == 12:
                break
        return rows

    def visit(frame, event, arg):
        nonlocal clipped, failed_line
        if frame.f_code.co_filename != file:
            return None
        if len(events) >= limit:
            clipped = True
            sys.settrace(None)
            return None
        if event not in ("call", "line", "return", "exception"):
            return visit
        name = frame.f_code.co_name
        top = name == "<module>"
        if event == "call" and top:
            return visit
        line = frame.f_lineno
        if event == "exception":
            failed_line = line
        if event == "return" and events and events[-1]["event"] == "exception":
            return visit
        stack = []
        cur = frame
        while cur and cur.f_code.co_filename == file and len(stack) < 8:
            stack.append(cur.f_code.co_name[:40])
            cur = cur.f_back
        detail = ""
        if event == "return" and not top:
            try:
                detail = describe(arg)[:120]
            except Exception:
                detail = "…"
        if event == "exception":
            detail = arg[0].__name__
        events.append(dict(event=event, line=line, stack=stack[::-1], detail=detail,
                           local=[] if top else snapshot(frame.f_locals),
                           names=snapshot(scope), output=out.text))
        return visit

    try:
        program = compile(source, file, "exec")
        with redirect_stdout(out):
            sys.settrace(visit)
            exec(program, scope)
    except BaseException as exc:
        error = type(exc).__name__ + " · " + str(exc)[:240]
        failed_line = getattr(exc, "lineno", None) or failed_line
    finally:
        sys.settrace(previous)
    return json.dumps(dict(events=events, clipped=clipped, error=error, line=failed_line),
                      ensure_ascii=False)

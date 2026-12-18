# Executed inside the existing JupyterLite kernel on an explicit Visualise run.
def _rover_trace(source, initial, control=None):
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

    class ReplayLimit(BaseException):
        pass

    class PauseHere(BaseException):
        pass

    control = control or {}
    paused, changed = False, None

    out = Output()
    events = []
    refs = {}
    scope = {"__name__": "__main__", **initial}
    file = "<rover>"
    limit = 200
    clipped = False
    encoded = 0
    last_write = {}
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
            if kind is set and not value:
                return ref + "set()"
            braces = {list: "[]", tuple: "()", dict: "{}", set: "{}"}[kind]
            items = []
            for item in islice(value, 6):
                part = describe(item, depth + 1)
                if kind is dict:
                    part += ": " + describe(value[item], depth + 1)
                items.append(part)
            if len(value) > 6:
                items.append("…")
            comma = "," if kind is tuple and len(value) == 1 else ""
            return (ref + braces[0] + ", ".join(items) + comma + braces[1])[:120]
        if kind.__module__ == "numpy":
            if label == "ndarray":
                vals = [describe(v.item(), depth + 1) for v in islice(value.flat, 5)]
                if value.size > 5:
                    vals.append("…")
                if control.get("memory"):
                    # NumPy views have distinct Python identities but may use
                    # one backing allocation. No addresses leave the kernel.
                    root = value
                    while type(root) is kind and root.base is not None:
                        root = root.base
                    key = id(root)
                    if key not in refs and len(refs) < 180:
                        refs[key] = (len(refs) + 1, root)
                    if key in refs:
                        ref += "buffer " + str(refs[key][0]) + " · "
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

    def editable(mapping, local):
        # Recompute targets from the current frame on every run. Never eval
        # student-supplied attribute paths or use an address as an identifier.
        for name, obj in islice(mapping.items(), 32):
            if type(name) is not str or name.startswith("__") or len(name) > 48:
                continue
            kind = type(obj)
            slots = []
            if kind in (int, float):
                slots = [(None, obj, mapping, name)]
            elif kind is list:
                slots = [(i, v, obj, i) for i, v in enumerate(obj[:6])]
            elif kind is dict or (kind.__module__ == "__main__" and kind is not type
                                  and hasattr(obj, "__dict__")):
                fields = obj if kind is dict else vars(obj)
                slots = [(k, v, fields, k) for k, v in islice(fields.items(), 6)
                         if type(k) is str and len(k) <= 32 and not k.startswith("_")]
            elif (kind.__module__ == "numpy" and kind.__name__ == "ndarray"
                  and obj.flags.writeable and obj.dtype.kind in "iuf"):
                slots = [(i, v.item(), obj.flat, i) for i, v in enumerate(islice(obj.flat, 6))]
            for slot, v, container, pos in slots:
                if type(v) in (int, float) and -1000000 <= v <= 1000000:
                    yield [name, slot, local, kind.__name__[:24], v], container, pos

    def targets(frame):
        if frame.f_code.co_name != "<module>":
            yield from editable(frame.f_locals, True)
        yield from editable(scope, False)

    def sequence(frame):
        # One bounded row of real values. Never parse the printable variable labels.
        scopes = (frame.f_locals, scope) if frame.f_locals is not scope else (scope,)
        for mapping in scopes:
            for key, value in islice(mapping.items(), 32):
                if type(key) is not str or key.startswith("__"):
                    continue
                kind = type(value)
                if kind is list or kind is tuple:
                    return [key[:30], str(len(value)), [describe(v, 1)[:14] for v in islice(value, 6)]]
                if kind.__module__ == "numpy" and kind.__name__ == "ndarray":
                    return [key[:30], str(value.shape)[:40], [describe(v.item() if hasattr(v, 'item') else v, 1)[:14] for v in islice(value.flat, 6)]]

    # Structured data for private replay only. Never return process addresses.
    def microscope(frame):
        calls, arrays, names = [], [], set()
        cur = frame
        while cur and cur.f_code.co_filename == file and len(calls) < 6:
            if cur.f_code.co_name != "<module>":
                pairs = [[name, text[:50]] for name, text in snapshot(cur.f_locals)[:4]]
                calls.append([cur.f_code.co_name[:32], cur.f_lineno, pairs])
            cur = cur.f_back
        for mapping in (frame.f_locals, scope):
            for name, value in islice(mapping.items(), 32):
                if type(name) is not str or name in names or name.startswith("__"):
                    continue
                names.add(name)
                kind = type(value)
                if kind.__name__ != "ndarray" or kind.__module__ != "numpy":
                    continue
                root = value
                while type(root) is kind and root.base is not None:
                    root = root.base
                cells = []
                for pos, v in enumerate(islice(value.flat, 12)):
                    at, key = pos, []
                    for width in reversed(value.shape):
                        key.insert(0, at % width)
                        at //= width
                    cells.append(["[" + ",".join(map(str, key))[:55] + "]", describe(v.item() if hasattr(v, "item") else v, 1)[:28]])
                arrays.append([name[:40], str(value.shape)[:64], str(value.strides)[:64], refs.get(id(root), (0,))[0], cells])
                if len(arrays) == 4:
                    return calls[::-1], arrays
        return calls[::-1], arrays

    def visit(frame, event, arg):
        nonlocal changed, encoded
        if frame.f_code.co_filename != file:
            return None
        if len(events) >= limit:
            # Stop only the replay. Preserve the trace even for a runaway loop.
            raise ReplayLimit
        if event not in ("call", "line", "return", "exception"):
            return visit
        name = frame.f_code.co_name
        top = name == "<module>"
        if event == "call" and top:
            return visit
        line = frame.f_lineno
        if event == "return" and events and events[-1]["event"] == "exception":
            return visit
        stack = []
        cur = frame
        while cur and cur.f_code.co_filename == file and len(stack) < 8:
            stack.append(cur.f_code.co_name[:40])
            cur = cur.f_back
        detail = ""
        if (event == "line" and len(events) == control.get("index")
                and line == control.get("line")):
            target = frame.f_locals if control.get("local") else scope
            key, value = control.get("name"), control.get("value")
            scalars = (int, float, bool, str, type(None))
            if control.get("memory") and type(control.get("cell")) is list:
                for spec, container, pos in islice(targets(frame), 16):
                    if spec == control["cell"] and type(value) is int and abs(value) <= 1000000:
                        try:
                            container[pos] = value
                            changed = len(events)
                            detail = "Changed " + spec[0]
                        except (ValueError, TypeError, OverflowError):
                            pass
                        break
            elif (key in target and type(target[key]) in scalars and type(value) in scalars
                    and not key.startswith("__")):
                target[key] = value
                changed = len(events)
                detail = "Changed " + key
        if event == "return" and not top:
            try:
                detail = describe(arg)[:120]
            except Exception:
                detail = "…"
        if event == "exception":
            detail = arg[0].__name__
            if arg[2] and arg[2].tb_next and arg[2].tb_next.tb_frame.f_code.co_filename == file:
                detail += " from the called function"
        events.append(dict(event=event, line=line, stack=stack[::-1], detail=detail,
                           local=[] if top else snapshot(frame.f_locals),
                           names=snapshot(scope), output=out.text))
        if "watch" in control and name == "solve":
            # Trace callbacks precede lines. Credit the last line observed in this frame.
            prev, value = last_write.get(id(frame), (None, None))
            values = frame.f_locals.get("result")
            slot = control["watch"]
            if type(values) is list and type(slot) is int and 0 <= slot < min(len(values), 24):
                current = values[slot]
                if type(current) in (int, float) and -1e6 <= current <= 1e6 and current != value:
                    if prev is not None:
                        events[-1]["produced"] = [current]
                        events[-1]["writeLine"] = prev
                    value = current
            last_write[id(frame)] = (line, value)
        if control.get("microscope"):
            try:
                events[-1]["calls"], events[-1]["arrays"] = microscope(frame)
            except Exception:
                pass
        if event == "line" and control.get("memory"):
            events[-1]["cells"] = [spec for spec, _, _ in islice(targets(frame), 16)]
        if control.get("motion"):
            try:
                cells = sequence(frame)
                if cells:
                    events[-1]["sequence"] = cells
            except Exception:
                pass
        encoded += len(json.dumps(events[-1], ensure_ascii=False).encode("utf-8", errors="backslashreplace"))
        if encoded > 2100000:
            events.pop()
            raise ReplayLimit
        if event == "line" and line == control.get("pause"):
            raise PauseHere
        return visit

    try:
        program = compile(source, file, "exec")
        with redirect_stdout(out):
            sys.settrace(visit)
            exec(program, scope)
    except PauseHere:
        paused = True
    except ReplayLimit:
        clipped = True
    except BaseException as exc:
        error = type(exc).__name__ + " · " + str(exc)[:240]
        # The last exception event can be the caller.
        # Follow the traceback to the innermost line in the student's own cell.
        failed_line = getattr(exc, "lineno", None)
        tb = exc.__traceback__
        while tb:
            if tb.tb_frame.f_code.co_filename == file:
                failed_line = tb.tb_lineno
            tb = tb.tb_next
    finally:
        sys.settrace(previous)
    return json.dumps(dict(events=events, clipped=clipped, error=error, line=failed_line,
                           paused=paused, changed=changed, requested=bool(control.get("name") or control.get("cell"))),
                      ensure_ascii=False).encode("utf-8", errors="backslashreplace").decode("utf-8")

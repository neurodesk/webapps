"""Build and validate resolved `scanner.json` descriptors for portable CLI archives.

Loads the shared schema rules from scripts/lib/scanner-descriptor-schema.json so
this Python stdlib implementation and scripts/lib/scanner-descriptor.mjs stay in lockstep.
"""

from __future__ import annotations

import json
import pathlib
import re

_SCHEMA_PATH = pathlib.Path(__file__).with_name("scanner-descriptor-schema.json")
SCHEMA = json.loads(_SCHEMA_PATH.read_text(encoding="utf-8"))
SCHEMA_VERSION = SCHEMA["schemaVersion"]


def _compile_full(pattern: str) -> re.Pattern[str]:
    if pattern.endswith("$"):
        pattern = pattern[:-1] + r"\Z"
    return re.compile(pattern)


_PATTERNS = SCHEMA["patterns"]
_SAFE_ID = _compile_full(_PATTERNS["safeId"])
_SAFE_FIELD = _compile_full(_PATTERNS["safeField"])
_VERSION_RE = _compile_full(_PATTERNS["version"])
_SAFE_REL_PATH = _compile_full(_PATTERNS["safeRelPath"])
_PLACEHOLDER_RE = re.compile(r"\{([^{}]+)\}")
_VALID_PLACEHOLDER = _compile_full(_PATTERNS["validPlaceholder"])
_REPORT_FLAG_RE = _compile_full(_PATTERNS["reportFlag"])

_ALLOWED_TOP_LEVEL_KEYS = frozenset(SCHEMA["allowedTopLevelKeys"])
_VALID_TARGETS = frozenset(SCHEMA["targets"])
_VALID_LAYOUTS = frozenset(SCHEMA["archiveLayouts"])
_VALID_OPTION_TYPES = frozenset(SCHEMA["optionTypes"])
_VALID_ENCODINGS = frozenset(SCHEMA["encodings"])
_VALID_GRID_MODES = frozenset(SCHEMA["gridModes"])
_VALID_GRID_CHECKS = frozenset(SCHEMA["gridChecks"])
_VALID_CAPABILITIES = frozenset(SCHEMA["capabilities"])
_MAX_SERIES_DESC = int(SCHEMA["maxSeriesDescriptionLength"])
_MAX_TIMEOUT_SECS = int(SCHEMA["maxTimeoutSecs"])
_DEFAULTS = SCHEMA["defaults"]


def _assert_safe_token(token: str, where: str, input_roles: set[str], option_names: set[str]) -> None:
    if not isinstance(token, str) or not token:
        raise ValueError(f"{where}: argv token must be a non-empty string")
    stripped = token
    for match in _PLACEHOLDER_RE.finditer(token):
        key = match.group(1)
        if not _VALID_PLACEHOLDER.fullmatch(key):
            raise ValueError(f"{where}: disallowed placeholder {{{key}}}")
        if key.startswith("input:"):
            role = key[len("input:") :]
            if role not in input_roles:
                raise ValueError(f"{where}: unknown input placeholder {{{key}}}")
        elif key.startswith("opt:"):
            name = key[len("opt:") :]
            if name not in option_names:
                raise ValueError(f"{where}: unknown option placeholder {{{key}}}")
        stripped = stripped.replace(match.group(0), "", 1)
    if "{" in stripped or "}" in stripped:
        raise ValueError(f"{where}: unbalanced braces in token {token!r}")


def validate_scanner_descriptor(descriptor: dict) -> dict:
    if not isinstance(descriptor, dict):
        raise ValueError("scanner.json: must be a JSON object")
    for key in descriptor:
        if key not in _ALLOWED_TOP_LEVEL_KEYS:
            raise ValueError(f"scanner.json: unexpected top-level field {key!r}")
    if descriptor.get("schemaVersion") != SCHEMA_VERSION or isinstance(descriptor.get("schemaVersion"), bool):
        raise ValueError(f"scanner.json: unsupported schemaVersion {descriptor.get('schemaVersion')}")
    app = descriptor.get("app")
    if not isinstance(app, str) or not _SAFE_ID.fullmatch(app):
        raise ValueError(f"scanner.json: invalid app id {app!r}")
    version = descriptor.get("version")
    if not isinstance(version, str) or not _VERSION_RE.fullmatch(version):
        raise ValueError(f"scanner.json: invalid version {version!r}")
    if descriptor.get("target") not in _VALID_TARGETS:
        raise ValueError(f"scanner.json: unsupported target {descriptor.get('target')!r}")
    exe = descriptor.get("executable")
    if not isinstance(exe, str) or not _SAFE_REL_PATH.fullmatch(exe) or "\\" in exe:
        raise ValueError(f"scanner.json: unsafe executable path {exe!r}")
    if descriptor.get("archiveLayout") not in _VALID_LAYOUTS:
        raise ValueError(f"scanner.json: invalid archiveLayout {descriptor.get('archiveLayout')!r}")
    for key in ("displayName", "description"):
        if not isinstance(descriptor.get(key), str) or not descriptor[key].strip():
            raise ValueError(f"scanner.json: missing {key}")
    notices = descriptor.get("notices")
    if not isinstance(notices, list) or not all(
        isinstance(p, str) and _SAFE_REL_PATH.fullmatch(p) and "\\" not in p for p in notices
    ):
        raise ValueError("scanner.json: notices must be safe relative paths")

    sc = descriptor.get("selfCheck")
    if (
        not isinstance(sc, dict)
        or not isinstance(sc.get("args"), list)
        or not sc["args"]
        or not all(isinstance(a, str) and bool(a) for a in sc["args"])
    ):
        raise ValueError("scanner.json: selfCheck.args must be a non-empty string list")
    min_ram = sc.get("minFreeRamMiB")
    if isinstance(min_ram, bool) or not isinstance(min_ram, int) or min_ram <= 0:
        raise ValueError("scanner.json: selfCheck.minFreeRamMiB must be a positive int")

    inputs = descriptor.get("inputs")
    if not isinstance(inputs, list) or not inputs:
        raise ValueError("scanner.json: inputs must be non-empty")
    input_roles: set[str] = set()
    for item in inputs:
        role = item.get("role", "") if isinstance(item, dict) else ""
        if not isinstance(role, str) or not _SAFE_FIELD.fullmatch(role) or role in input_roles:
            raise ValueError(f"scanner.json: invalid or duplicate input role {role!r}")
        if not isinstance(item.get("required"), bool):
            raise ValueError(f"scanner.json: input {role} requires boolean required")
        input_roles.add(role)

    options = descriptor.get("options", [])
    if not isinstance(options, list):
        raise ValueError("scanner.json: options must be a list")
    option_names: set[str] = set()
    for opt in options:
        name = opt.get("name", "") if isinstance(opt, dict) else ""
        if not isinstance(name, str) or not _SAFE_FIELD.fullmatch(name) or name in option_names:
            raise ValueError(f"scanner.json: invalid or duplicate option {name!r}")
        if opt.get("type") not in _VALID_OPTION_TYPES:
            raise ValueError(f"scanner.json: option {name} has unsupported type {opt.get('type')!r}")
        option_names.add(name)

    outputs = descriptor.get("outputs")
    if not isinstance(outputs, list) or not outputs:
        raise ValueError("scanner.json: outputs must be non-empty")
    output_roles: set[str] = set()
    for out in outputs:
        role = out.get("role", "") if isinstance(out, dict) else ""
        if not isinstance(role, str) or not _SAFE_FIELD.fullmatch(role) or role in output_roles:
            raise ValueError(f"scanner.json: invalid or duplicate output role {role!r}")
        output_roles.add(role)
        if out.get("encoding") not in _VALID_ENCODINGS:
            raise ValueError(f"scanner.json: invalid output encoding {out.get('encoding')!r}")
        if out.get("gridMode") not in _VALID_GRID_MODES:
            raise ValueError(f"scanner.json: invalid gridMode {out.get('gridMode')!r}")
        if out.get("gridCheck") not in _VALID_GRID_CHECKS:
            raise ValueError(f"scanner.json: invalid gridCheck {out.get('gridCheck')!r}")
        series_desc = out.get("seriesDescription")
        if not isinstance(series_desc, str) or not series_desc.strip() or len(series_desc) > _MAX_SERIES_DESC:
            raise ValueError(f"scanner.json: output {role} requires seriesDescription (1..{_MAX_SERIES_DESC} chars)")
        deriv_desc = out.get("derivationDescription")
        if not isinstance(deriv_desc, str) or not deriv_desc.strip():
            raise ValueError(f"scanner.json: output {role} requires derivationDescription")
        if out.get("encoding") == "quantitative-map":
            ucum = out.get("ucumUnit")
            if not isinstance(ucum, str) or not ucum.strip():
                raise ValueError(f"scanner.json: quantitative output {role} requires ucumUnit")

    inv = descriptor.get("invocation")
    if not isinstance(inv, dict) or not isinstance(inv.get("args"), list) or not inv["args"]:
        raise ValueError("scanner.json: invocation.args must be non-empty")
    for token in inv["args"]:
        _assert_safe_token(token, "invocation.args", input_roles, option_names)
    for role, tokens in (inv.get("optionalArgs") or {}).items():
        if role not in input_roles:
            raise ValueError(f"invocation.optionalArgs: unknown role {role!r}")
        if not isinstance(tokens, list) or not tokens:
            raise ValueError(f"invocation.optionalArgs.{role}: must be non-empty")
        for token in tokens:
            _assert_safe_token(token, f"invocation.optionalArgs.{role}", input_roles, option_names)
    for name, spec in (inv.get("optionArgs") or {}).items():
        if name not in option_names:
            raise ValueError(f"invocation.optionArgs: unknown option {name!r}")
        if isinstance(spec, list):
            for token in spec:
                _assert_safe_token(token, f"invocation.optionArgs.{name}", input_roles, option_names)
        elif isinstance(spec, dict):
            for branch in ("true", "false"):
                val = spec.get(branch)
                if val is not None:
                    if not isinstance(val, list):
                        raise ValueError(f"invocation.optionArgs.{name}.{branch}: must be a list")
                    for token in val:
                        _assert_safe_token(token, f"invocation.optionArgs.{name}.{branch}", input_roles, option_names)
        else:
            raise ValueError(f"invocation.optionArgs.{name}: invalid template")
    timeout = inv.get("timeoutSecs")
    if isinstance(timeout, bool) or not isinstance(timeout, int) or timeout <= 0 or timeout > _MAX_TIMEOUT_SECS:
        raise ValueError(f"scanner.json: invocation.timeoutSecs must be in 1..{_MAX_TIMEOUT_SECS}")
    caps = inv.get("capabilities")
    if not isinstance(caps, list) or not all(c in _VALID_CAPABILITIES for c in caps):
        raise ValueError("scanner.json: invalid invocation.capabilities")
    report_flag = inv.get("reportFlag")
    if not isinstance(report_flag, str) or not _REPORT_FLAG_RE.fullmatch(report_flag):
        raise ValueError("scanner.json: invalid invocation.reportFlag")
    return descriptor


def resolve_scanner_operation(contract: dict) -> tuple[str, dict] | None:
    operations = contract.get("operations") or {}
    default_name = contract.get("defaultOperation")
    if default_name and isinstance(operations.get(default_name), dict) and operations[default_name].get("scanner"):
        return default_name, operations[default_name]
    matches = [(name, op) for name, op in operations.items() if isinstance(op, dict) and op.get("scanner")]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        names = ", ".join(name for name, _ in matches)
        raise ValueError(f"{contract.get('app')}: multiple operations declare scanner bindings ({names})")
    return None


def build_scanner_descriptor_from_repo(
    repo: pathlib.Path,
    *,
    app_id: str,
    version: str,
    target: str,
    executable: str,
    archive_layout: str = _DEFAULTS["archiveLayout"],
    notices: list[str] | None = None,
) -> dict | None:
    """Return a resolved scanner.json dict if apps/<app_id>/automation.json declares a scanner binding."""
    automation_path = repo / "apps" / app_id / "automation.json"
    if not automation_path.is_file():
        return None
    contract = json.loads(automation_path.read_text(encoding="utf8"))
    resolved = resolve_scanner_operation(contract)
    if resolved is None:
        return None
    op_name, op = resolved
    s = op["scanner"]

    inputs = []
    for entry in s["inputs"]:
        defn = op["inputs"][entry["role"]]
        kind = entry.get("kind") or ("volume" if defn["type"] == "neuro:volume" else "sidecar")
        input_type = "neuro:volume" if kind == "volume" and defn["type"] in ("neuro:mask", "neuro:label-map", "neuro:labelmap") else defn["type"]
        item = {
            "role": entry["role"],
            "kind": kind,
            "required": entry.get("required", _DEFAULTS["required"]),
            "type": input_type,
            "formats": defn.get("formats", ["nifti"]),
            "description": defn["description"],
            "allowEnhancedMr": entry.get("allowEnhancedMr", _DEFAULTS["allowEnhancedMr"]),
            "minContrasts": entry.get("minContrasts", _DEFAULTS["minContrasts"]),
        }
        if entry.get("modalityHint"):
            item["modalityHint"] = entry["modalityHint"]
        inputs.append(item)

    option_arg_names = set((s["invocation"].get("optionArgs") or {}).keys())
    overrides = s.get("optionOverrides") or {}
    all_params = {**(op.get("parameters") or {}), **(s.get("extraOptions") or {})}
    options = []
    for name, param in all_params.items():
        if name not in option_arg_names:
            continue
        merged = dict(param)
        if name in overrides and isinstance(overrides[name], dict):
            merged.update(overrides[name])
        opt = {
            "name": name,
            "type": merged["type"],
            "description": merged["description"],
        }
        for field in ("enum", "minimum", "maximum", "default"):
            if field in merged:
                opt[field] = merged[field]
        options.append(opt)

    outputs = []
    for out in s["outputs"]:
        art = (op.get("artifacts") or {}).get(out["role"]) or {}
        item = {
            "role": out["role"],
            "encoding": out["encoding"],
            "mediaType": art.get("mediaType", "application/json" if out["encoding"] == "qc-report" else "application/gzip"),
            "space": art.get("space", "subject-1mm" if out.get("gridMode") == "nifti-grid" else "input"),
            "seriesDescription": out["seriesDescription"],
            "derivationDescription": out["derivationDescription"],
            "gridMode": out.get("gridMode", _DEFAULTS["gridMode"]),
            "gridCheck": out.get("gridCheck", _DEFAULTS["gridCheck"]),
            "minInBoundsPercent": out.get("minInBoundsPercent", _DEFAULTS["minInBoundsPercent"]),
            "requireNonzeroVoxels": out.get("requireNonzeroVoxels", _DEFAULTS["requireNonzeroVoxels"]),
            "allowEmptyMask": out.get("allowEmptyMask", _DEFAULTS["allowEmptyMask"]),
            "required": out.get("required", _DEFAULTS["required"]),
        }
        if art.get("labelSystem"):
            item["labelSystem"] = art["labelSystem"]
        if out.get("imageType"):
            item["imageType"] = out["imageType"]
        if out.get("ucumUnit"):
            item["ucumUnit"] = out["ucumUnit"]
        outputs.append(item)

    inv = {
        "args": list(s["invocation"]["args"]),
        "timeoutSecs": s["invocation"].get("timeoutSecs", _DEFAULTS["timeoutSecs"]),
        "capabilities": list(s["invocation"].get("capabilities", _DEFAULTS["capabilities"])),
        "reportFlag": s["invocation"].get("reportFlag", _DEFAULTS["reportFlag"]),
    }
    if s["invocation"].get("optionalArgs"):
        inv["optionalArgs"] = s["invocation"]["optionalArgs"]
    if s["invocation"].get("optionArgs"):
        inv["optionArgs"] = s["invocation"]["optionArgs"]

    descriptor = {
        "schemaVersion": SCHEMA_VERSION,
        "app": contract["app"],
        "operation": op_name,
        "version": version,
        "target": target,
        "executable": executable,
        "archiveLayout": archive_layout,
        "displayName": s["displayName"],
        "description": s["description"],
        "notices": list(notices or _DEFAULTS["notices"]),
        "selfCheck": {
            "args": list(s["selfCheck"]["args"]),
            "minFreeRamMiB": s["selfCheck"]["minFreeRamMiB"],
        },
        "invocation": inv,
        "inputs": inputs,
        "options": options,
        "outputs": outputs,
    }
    return validate_scanner_descriptor(descriptor)

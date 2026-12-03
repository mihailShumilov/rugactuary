"""RFC 8785 JSON Canonicalization Scheme, byte-identical to packages/core/src/jcs.ts.

Keys are sorted by UTF-16 code units, numbers use the ECMAScript Number::toString form, strings are escaped like
JSON.stringify. Non-finite numbers and non-JSON values raise JcsError (never silently dropped).
"""

import hashlib
import json
import math
from decimal import Decimal
from typing import Any

MAX_SAFE_INTEGER = 2**53 - 1


class JcsError(ValueError):
    pass


def _number(x: float, path: str) -> str:
    if not math.isfinite(x):
        raise JcsError(f"{path}: non-finite number")
    if x == 0:
        return "0"  # also -0
    if x.is_integer() and abs(x) <= MAX_SAFE_INTEGER:
        return str(int(x))
    # repr gives the shortest round-tripping digits (same digits as ES Number::toString).
    t = Decimal(repr(abs(x))).as_tuple()
    assert isinstance(t.exponent, int)
    full = "".join(map(str, t.digits))
    n = len(full) + t.exponent  # value = 0.DIGITS × 10^n
    digits = full.rstrip("0")
    k = len(digits)
    sign = "-" if x < 0 else ""
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        out = digits[0] + ("." + digits[1:] if k > 1 else "") + "e" + ("+" if e > 0 else "-") + str(abs(e))
    return sign + out


def _string(s: str) -> str:
    # json.dumps with ensure_ascii=False escapes exactly what JSON.stringify escapes (", \\, control chars).
    return json.dumps(s, ensure_ascii=False)


def _utf16_key(s: str) -> bytes:
    return s.encode("utf-16-be", "surrogatepass")


def _ser(v: Any, path: str) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, int):
        if abs(v) > MAX_SAFE_INTEGER:
            raise JcsError(f"{path}: integer outside the IEEE-754 safe range")
        return str(v)
    if isinstance(v, float):
        return _number(v, path)
    if isinstance(v, str):
        return _string(v)
    if isinstance(v, list | tuple):
        return "[" + ",".join(_ser(x, f"{path}[{i}]") for i, x in enumerate(v)) + "]"
    if isinstance(v, dict):
        for k in v:
            if not isinstance(k, str):
                raise JcsError(f"{path}: non-string key {k!r}")
        keys = sorted(v, key=_utf16_key)
        return "{" + ",".join(f"{_string(k)}:{_ser(v[k], f'{path}.{k}')}" for k in keys) + "}"
    raise JcsError(f"{path}: unsupported type {type(v).__name__}")


def canonicalize(value: Any) -> str:
    return _ser(value, "$")


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _parse_int(s: str) -> int | float:
    i = int(s)
    return i if abs(i) <= MAX_SAFE_INTEGER else float(s)


def loads_js(text: str) -> Any:
    """json.loads with JSON.parse number semantics: integers outside the safe range become doubles."""
    return json.loads(text, parse_int=_parse_int)


def model_hash(model: dict[str, Any]) -> str:
    """sha256 of JCS(model without `model_hash`), as core computeModelHash."""
    return sha256_hex(canonicalize({k: v for k, v in model.items() if k != "model_hash"}))

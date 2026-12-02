"""An example building_thermal_demand engine: the transmission term alone, step by step.

Contract 1 (packages/connectors/README.md): the envelope arrives on stdin, the answer
leaves on stdout, stderr is a log. A refusal is `{"error": name, "detail":
text}` on stdout with exit code 1. Pure Python, no dependency: nothing here
reads a database, calls the network or writes a file.

At each step the building loses H_T x (inside - outside) through its envelope,
W, the heat transfer coefficient H_T in W/K as the `building` module reads it.
Below the heating set point it needs that loss brought back, above the
cooling set point the gain taken out: kWh thermal over the step that starts
at its stamp, H_T x max(0, set point - outside) x hours / 1000 for heating,
H_T x max(0, outside - set point) x hours / 1000 for cooling. Solar and
internal gains, ventilation, the thermal mass and the ground are not
modelled: an hourly method of EN ISO 52016-1, EnergyPlus or Modelica
Buildings computes them, behind the same contract.

This is the place to write your own physics: replace `need()`, keep the rest.
"""

import json
import math
import platform
import re
import sys

from . import __version__

ENGINE = "thermal_demand_example"
CONTRACT = 1
KINDS = ["building_thermal_demand"]
NOT_MODELLED = ["solar_gains", "internal_gains", "ventilation", "thermal_mass", "ground"]
UNITS = {"second": 1 / 3600, "minute": 1 / 60, "hour": 1, "day": 24}


class Refusal(Exception):
    """A refusal by name: `building_invalid`, `setpoint_required`, `series_missing`..."""

    def __init__(self, name, detail):
        super().__init__(f"{name}: {detail}")
        self.name = name
        self.detail = detail


def hours(step):
    """The length of a step written as a Postgres interval (`1 hour`, `15 minutes`, `1 day`), hours."""
    m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*(second|minute|hour|day)s?\s*", str(step or ""))
    if not m:
        raise Refusal("step_invalid", f"{step!r}; this engine reads seconds, minutes, hours or days")
    return float(m.group(1)) * UNITS[m.group(2)]


def need(h_t, setpoint, outside, step_hours, sign):
    """One step: the kWh thermal to bring (sign 1, heating) or take out (sign -1, cooling)."""
    return h_t * max(0.0, sign * (setpoint - outside)) * step_hours / 1000


def thermal_demand(request):
    building = request.get("building") or {}
    h_t = building.get("h_t_w_per_k")
    if not isinstance(h_t, (int, float)) or isinstance(h_t, bool) or not math.isfinite(h_t) or h_t < 0:
        raise Refusal("building_invalid", f"h_t_w_per_k is {h_t!r}; a coefficient in W/K, zero or more, is needed")
    setpoints = request.get("setpoints") or {}
    heating = setpoints.get("heating_c")
    cooling = setpoints.get("cooling_c")
    if heating is None and cooling is None:
        raise Refusal("setpoint_required", "neither a heating nor a cooling set point is given")
    if heating is not None and cooling is not None and cooling < heating:
        raise Refusal("setpoint_invalid", f"the cooling set point {cooling} is below the heating set point {heating}")
    rules = request.get("rules") or {}
    if rules:
        raise Refusal("rule_unknown", f"{', '.join(sorted(rules))}; this engine applies no rule")
    temperature = next((s for s in request.get("weather") or [] if s.get("quantity_code") == "temperature"), None)
    if temperature is None:
        raise Refusal("series_missing", "the request has no temperature series")
    points = temperature.get("values") or []
    if not points:
        raise Refusal("series_missing", "the temperature series has no value")
    step = request.get("step")
    step_hours = hours(step)
    stamps = [p["at"] for p in points]
    outside = []
    for p in points:
        v = p.get("value")
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v):
            raise Refusal("series_incomplete", f"the temperature at {p.get('at')} is {v!r}; a step is never filled")
        outside.append(float(v))
    # A need whose set point is not given is not computed, never answered as zero.
    out = {}
    if heating is not None:
        out["heating_need"] = [need(h_t, heating, t, step_hours, 1) for t in outside]
    if cooling is not None:
        out["cooling_need"] = [need(h_t, cooling, t, step_hours, -1) for t in outside]

    def series(q, values):
        return {"quantity_code": q, "value_kind": "interval", "step": step, "unit": "kWh",
                "values": [{"at": a, "value": round(v, 6)} for a, v in zip(stamps, values)]}

    return {
        "series": [series(q, v) for q, v in out.items()],
        "totals": {q: round(sum(round(x, 6) for x in v), 6) for q, v in out.items()},
        "meta": {
            "method": "transmission term, step by step: H_T x max(0, set point - outside) x hours",
            "building": {"id": building.get("id"), "h_t_w_per_k": h_t, "read": ["h_t_w_per_k"]},
            "setpoints": {"heating_c": heating, "cooling_c": cooling},
            "not_modelled": NOT_MODELLED,
            "rules": {},
        },
    }


def answer(request):
    if not isinstance(request, dict):
        raise Refusal("request_invalid", "the request is not a JSON object")
    if request.get("describe") is True:
        return {"dependencies": {"nexgen_thermal_demand_example": __version__, "python": platform.python_version()}, "kinds": KINDS}
    if request.get("kind") == "building_thermal_demand":
        return thermal_demand(request)
    raise Refusal("kind_unknown", f"{request.get('kind')!r}; this engine accepts {', '.join(KINDS)}")


def main(stdin=None, stdout=None):
    stdin = stdin or sys.stdin
    stdout = stdout or sys.stdout
    try:
        try:
            envelope = json.load(stdin)
        except json.JSONDecodeError as e:
            raise Refusal("request_invalid", f"the envelope is not JSON: {e}")
        if not isinstance(envelope, dict) or envelope.get("engine") != ENGINE:
            raise Refusal("engine_contract_mismatch", f"this is {ENGINE}")
        if envelope.get("contract") != CONTRACT:
            raise Refusal("engine_contract_mismatch", f"this engine speaks contract {CONTRACT}, asked {envelope.get('contract')!r}")
        result = answer(envelope.get("request"))
        json.dump({"engine": ENGINE, "version": f"{ENGINE} {__version__}", "contract": CONTRACT, "result": result, "log": []}, stdout, allow_nan=False)
        return 0
    except Refusal as r:
        json.dump({"error": r.name, "detail": r.detail}, stdout)
        return 1

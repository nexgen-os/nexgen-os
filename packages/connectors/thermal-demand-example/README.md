# `thermal_demand_example` — a building_thermal_demand engine to copy

An engine of the `building_thermal_demand` kind ([`../README.md`](../README.md),
[`thermal-demand.ts`](../../core/src/connectors/thermal-demand.ts)) in pure
Python, without a dependency: the heat a building needs to stay above its
heating set point and the cold it needs to stay below its cooling set point,
step by step, from its transmission heat transfer coefficient alone. It is
an example, meant to be copied and replaced by finer physics — an hourly
method of EN ISO 52016-1, an EnergyPlus or a Modelica Buildings model —
behind the same contract; `nexgen-os init` does not install it.

At each step the building loses H_T × (inside − outside) through its
envelope, H_T in W/K as `building.transmission_heat_loss()` reads it. The
heating need is H_T × max(0, heating set point − outside) × hours / 1000,
the cooling need H_T × max(0, outside − cooling set point) × hours / 1000,
kWh thermal over the step that starts at its stamp. A need whose set point
the request does not give is not computed. Solar and internal gains,
ventilation, the thermal mass and the ground are not modelled, and the
answer says so in `meta.not_modelled`.

```bash
pip install -e packages/connectors/thermal-demand-example
export NEXGEN_ENGINE_THERMAL_DEMAND_EXAMPLE="python3 -m nexgen_thermal_demand_example"
echo '{"engine":"thermal_demand_example","contract":1,"request":{"describe":true}}' | $NEXGEN_ENGINE_THERMAL_DEMAND_EXAMPLE
```

Worked by hand: H_T 250 W/K, set points 20 °C and 26 °C, four hours at
−2, 4, 21 and 28 °C: heating 5.5, 4, 0 and 0 kWh (9.5), cooling 0, 0, 0
and 0.5 kWh (0.5).

## Writing your own physics

Copy the folder, rename the package and `ENGINE`, and replace `need()` in
`run.py`, or the whole of `thermal_demand()`: the building as the request
gives it (`request["building"]`, its `attributes` passed as the caller
holds them), the outdoor `temperature` per step, the set points of the
caller; out, the need of each set point given, kWh thermal per step, its
total, and in `meta` the method, what you read and what you did not
model. Refuse by name what you do not know.

Refusals: `building_invalid`, `setpoint_required`, `setpoint_invalid`,
`series_missing`, `series_incomplete`, `step_invalid`, `rule_unknown`,
`kind_unknown`, `request_invalid`, `engine_contract_mismatch`.

## Licence

MIT ([`LICENSE`](LICENSE)).

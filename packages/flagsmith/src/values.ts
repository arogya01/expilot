import {
  ContractError,
  CreateMvOptionRequestSchema,
  VALUE_TYPE_TO_MV_OPTION_TYPE,
  type CreateMvOptionRequest,
  type FeatureValueType,
  type MultivariateOption,
  type MvOptionType,
  type Variation,
} from "@expilot/contracts";

type Scalar = string | number | boolean;

/** Flagsmith's value vocabulary on rollout/complete payloads is string-encoded. */
export function valueAsString(v: Scalar): string {
  return String(v);
}

function asBoolean(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (t === "true") return true;
    if (t === "false") return false;
  }
  return null;
}

/** Type-aware equality between a prereg value and whatever Flagsmith echoes back ("True", "1", 1, ...). */
export function valuesEqual(type: FeatureValueType, a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return false;
  if (a === null || b === null) return a === b;
  switch (type) {
    case "string":
      return String(a) === String(b);
    case "integer": {
      const x = Number(a);
      const y = Number(b);
      return Number.isFinite(x) && Number.isFinite(y) && x === y;
    }
    case "boolean": {
      const x = asBoolean(a);
      const y = asBoolean(b);
      return x !== null && y !== null && x === y;
    }
  }
}

/** Build the strict mv-options create body for a prereg variation (always allocation 0, never "control"). */
export function mvOptionRequestFor(variation: Variation, featureId: number): CreateMvOptionRequest {
  const type = VALUE_TYPE_TO_MV_OPTION_TYPE[variation.value.type];
  const raw = variation.value.value;
  let body: Record<string, unknown>;
  switch (type) {
    case "unicode":
      body = { string_value: String(raw) };
      break;
    case "int": {
      const n = Number(raw);
      if (!Number.isInteger(n)) throw new ContractError(`Variation "${variation.key}" has type integer but value ${JSON.stringify(raw)}`);
      body = { integer_value: n };
      break;
    }
    case "bool": {
      const b = asBoolean(raw);
      if (b === null) throw new ContractError(`Variation "${variation.key}" has type boolean but value ${JSON.stringify(raw)}`);
      body = { boolean_value: b };
      break;
    }
  }
  return CreateMvOptionRequestSchema.parse({ feature: featureId, type, key: variation.key, default_percentage_allocation: 0, ...body });
}

/** The value an MV option carries, read from the field its type uses. */
export function mvOptionValue(option: MultivariateOption): unknown {
  const field: Record<MvOptionType, unknown> = {
    unicode: option.string_value,
    int: option.integer_value,
    bool: option.boolean_value,
  };
  return field[option.type];
}

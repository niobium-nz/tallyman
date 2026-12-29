import schemas from './schemas.json';

type Schema = {
  $ref?: string; type?: string; const?: unknown; enum?: unknown[]; anyOf?: Schema[]; oneOf?: Schema[];
  properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean;
  items?: Schema; minItems?: number; maxItems?: number; minimum?: number; maximum?: number;
  minLength?: number; maxLength?: number; format?: string;
};
function matches(value: unknown, schema: Schema): boolean {
  if (schema.$ref) return matches(value, (schemas as Record<string, Schema>)[schema.$ref.split('/').at(-1)!]!);
  if ('const' in schema && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.anyOf && !schema.anyOf.some(part => matches(value, part))) return false;
  if (schema.oneOf && schema.oneOf.filter(part => matches(value, part)).length !== 1) return false;
  if (schema.type === 'null' && value !== null) return false;
  if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
  if (schema.type === 'string') {
    if (typeof value !== 'string') return false;
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) return false;
    if (schema.format === 'date-time' && (!/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value)))) return false;
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) return false;
    if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) return false;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return false;
    if (schema.items && !value.every(item => matches(item, schema.items!))) return false;
  }
  if (schema.type === 'object' || schema.properties) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    if (schema.required?.some(key => !Object.hasOwn(object, key))) return false;
    if (schema.additionalProperties === false && Object.keys(object).some(key => !Object.hasOwn(schema.properties ?? {}, key))) return false;
    for (const [key, spec] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(object, key) && !matches(object[key], spec)) return false;
    }
  }
  return true;
}

/** Validate derived API data against the same schemas used by reviewers. */
export function validateContract(name: keyof typeof schemas, value: unknown): boolean {
  return matches(value, schemas[name] as Schema);
}

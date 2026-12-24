// The JSON contract every explanation must follow, plus a small validator for it.
// The validator supports exactly the JSON Schema keywords used here, so it needs no library.

export const EXPLAIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'explanation', 'analogy', 'key_points', 'example', 'flashcard'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 80, maxWords: 8, description: 'Short topic name, max 8 words' },
    explanation: { type: 'string', minLength: 20, maxLength: 1500, description: 'Markdown, 3-6 sentences' },
    analogy: { type: 'string', maxLength: 300, description: 'One-sentence analogy, or empty string' },
    key_points: {
      type: 'array', minItems: 3, maxItems: 5,
      items: { type: 'string', minLength: 1, maxLength: 200 }
    },
    example: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['language', 'code'],
      properties: {
        language: { type: 'string', minLength: 1, maxLength: 30 },
        code: { type: 'string', minLength: 1, maxLength: 2000, maxLines: 25 }
      },
      description: 'Short runnable example, or null when code would not help'
    },
    flashcard: {
      type: 'object',
      additionalProperties: false,
      required: ['q', 'a'],
      properties: {
        q: { type: 'string', minLength: 5, maxLength: 300 },
        a: { type: 'string', minLength: 1, maxLength: 500 }
      }
    }
  }
};

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

/** Returns a list of human-readable errors; an empty list means the value is valid. */
export function validate(value, schema = EXPLAIN_SCHEMA, path = '$') {
  const errors = [];
  const types = [].concat(schema.type || []);
  const t = typeOf(value);
  if (types.length && !types.includes(t) && !(t === 'integer' && types.includes('number'))) {
    errors.push(`${path}: expected ${types.join(' or ')}, got ${t}`);
    return errors;
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);
  if (t === 'string') {
    if (schema.minLength != null && value.trim().length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength} characters`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength} characters (${value.length})`);
    if (schema.maxWords != null && value.trim().split(/\s+/).length > schema.maxWords) errors.push(`${path}: allows at most ${schema.maxWords} words`);
    if (schema.maxLines != null && value.split('\n').length > schema.maxLines) errors.push(`${path}: allows at most ${schema.maxLines} lines`);
  }
  if (t === 'array') {
    if (schema.minItems != null && value.length < schema.minItems) errors.push(`${path}: needs at least ${schema.minItems} items, got ${value.length}`);
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${path}: allows at most ${schema.maxItems} items, got ${value.length}`);
    if (schema.items) value.forEach((v, i) => errors.push(...validate(v, schema.items, `${path}[${i}]`)));
  }
  if (t === 'object') {
    for (const k of schema.required || []) if (!(k in value)) errors.push(`${path}.${k}: missing required field`);
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) errors.push(...validate(v, props[k], `${path}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${path}.${k}: unexpected field`);
    }
  }
  return errors;
}

/** Gemini's responseSchema takes an OpenAPI subset: upper-case types, `nullable`, no length limits. */
export function toGeminiSchema(s) {
  const types = [].concat(s.type || []);
  const nonNull = types.filter((x) => x !== 'null');
  const out = { type: (nonNull[0] || 'string').toUpperCase() };
  if (types.includes('null')) out.nullable = true;
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.enum;
  if (s.minItems != null) out.minItems = s.minItems;
  if (s.maxItems != null) out.maxItems = s.maxItems;
  if (s.items) out.items = toGeminiSchema(s.items);
  if (s.properties) {
    out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
    out.propertyOrdering = Object.keys(s.properties); // title and explanation first, so streaming shows them early
    if (s.required) out.required = s.required;
  }
  return out;
}

/** OpenAI strict mode rejects length/count keywords; our own validator still enforces them. */
export function toOpenAISchema(s) {
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (['minLength', 'maxLength', 'minItems', 'maxItems', 'maxWords', 'maxLines'].includes(k)) continue;
    if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toOpenAISchema(pv)]));
    else if (k === 'items') out.items = toOpenAISchema(v);
    else out[k] = v;
  }
  return out;
}

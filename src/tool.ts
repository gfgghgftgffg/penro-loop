const id = { type: 'string', pattern: '^[rx][0-9]{6,}$' };
const string = { type: 'string', minLength: 1 };
function object(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', properties, required, additionalProperties: false };
}
const fields: Record<string, unknown> = { start_id: id, end_id: id, text: { anyOf: [string, { type: 'null' }] } };
export const tool = {
  description:
    'Find current complete groups by 1–8 literal queries. Replace disjoint completed ranges with compact effective-state text, or null to delete. Omit end_id for one group. To fold non-adjacent summaries, pass text: null on the earlier summary and reconciled text on the later span in the same call. Originals indexed in <=2K-token spans in history.txt via <penro_directory>. Call alone; success leaves a receipt.',
  schema: object(
    {
      action: { type: 'string', enum: ['find', 'replace'] },
      queries: { type: 'array', minItems: 1, maxItems: 8, items: string },
      changes: { type: 'array', minItems: 1, items: object(fields, ['start_id', 'text']) },
    },
    ['action'],
  ),
};

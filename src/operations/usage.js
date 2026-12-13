/** Usage and cost summary operation (shared across CLI, MCP, and HTTP). */
import { formatUsageCost, parseUsageBound } from '../usage.js';
import { schema, str } from './schema.js';

export const USAGE_GROUP_BY = ['tool', 'model', 'member', 'team', 'persona'];

function formatUsageSummary(summary) {
  const t = summary.totals;
  const range = [
    summary.since ? `since ${summary.since}` : null,
    summary.until ? `until ${summary.until}` : null,
  ].filter(Boolean).join(', ');
  const lines = [
    `Usage summary${range ? ` (${range})` : ''}:`,
    `  runs: ${t.runs}  input: ${t.input_tokens}  output: ${t.output_tokens}  cached: ${t.cached_tokens}  cost: ${formatUsageCost(t)}`,
  ];
  if (summary.groups?.length) {
    lines.push(`By ${summary.group_by}:`);
    for (const g of summary.groups) {
      lines.push(`  ${g.label}: ${g.runs} runs, in=${g.input_tokens}, out=${g.output_tokens}, cached=${g.cached_tokens}, cost=${formatUsageCost(g)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export const USAGE_OPERATIONS = [
  {
    name: 'usage.summary',
    mcp: 'usage_summary',
    group: 'usage',
    view: 'detail',
    description: 'Summarize token usage and USD cost across runs, optionally bounded by date/time and grouped by tool, model, member, team, or persona.',
    inputSchema: schema({
      since: str('Lower bound date (YYYY-MM-DD) or ISO datetime (inclusive).'),
      until: str('Upper bound date (YYYY-MM-DD) or ISO datetime (inclusive).'),
      group_by: str('Dimension to group totals by.', { enum: USAGE_GROUP_BY }),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    validate(a) {
      const since = a.since !== undefined ? parseUsageBound(a.since, 'since', { endOfDay: false }) : null;
      const until = a.until !== undefined ? parseUsageBound(a.until, 'until', { endOfDay: true }) : null;
      if (since && until && Date.parse(since) > Date.parse(until)) {
        throw new Error('since must not be after until');
      }
    },
    http: { method: 'GET', path: '/api/usage' },
    cli: {
      words: 'usage summary',
      positionals: [],
      format: formatUsageSummary,
    },
    handler(ctx, a) {
      const since = a.since !== undefined ? parseUsageBound(a.since, 'since', { endOfDay: false }) : null;
      const until = a.until !== undefined ? parseUsageBound(a.until, 'until', { endOfDay: true }) : null;
      return ctx.store.usageSummary({
        since,
        until,
        groupBy: a.group_by ?? null,
      });
    },
  },
];

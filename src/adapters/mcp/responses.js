// Successful MCP tool results: a human-readable `content` text and the same data,
// validated by the tool's output schema, as `structuredContent`.
// Text built from catalogue records is source data, not instructions: it is quoted
// as data and never interpreted.

const line = (parts) => parts.filter(Boolean).join(' · ');

function searchText(r) {
  const rows = r.rows.map((row, i) => {
    const who = row.composer ?? (row.creators?.length ? `creators (roles not stated): ${row.creators.join('; ')}` : 'composer not stated');
    const head = `${i + 1}. [${row.ref}] ${row.title} (${who})`;
    const facts = line([row.catalogueNumber, row.source, row.documentType, row.date, row.edition, row.institution]);
    const access = `   Access: ${row.access.status} (${row.access.label})${row.access.url ? ` ${row.access.url}` : ''}`;
    const also = row.alsoAt.length ? `   Also at: ${row.alsoAt.map((a) => a.source).join(', ')}` : null;
    const rights = row.licence ? `   Rights: ${row.licence}` : null;
    return [head, facts ? `   ${facts}` : null, access, rights, also].filter(Boolean).join('\n');
  });
  const statuses = r.sources.filter((s) => s.status !== 'ok' && s.status !== 'skipped').map((s) => `${s.name}: ${s.status}`);
  return [r.headline, ...rows, statuses.length ? `Sources not answering: ${statuses.join(', ')}` : null].filter(Boolean).join('\n');
}

function detailsText(r) {
  if (!r.details) return r.headline;
  const d = r.details;
  const versions = d.versions.filter((v) => v.kind !== 'recording' && v.kind !== 'audio').slice(0, 8).map((v) => `- ${v.kind}${v.label ? `: ${v.label}` : ''}${v.contributors.length ? ` (${v.contributors.map((c) => `${c.role} ${c.name}`).join(', ')})` : ''}`);
  return [
    r.headline,
    line([d.title, d.composer, d.catalogueNumber, d.period, d.language]),
    d.attributionNote ? `Attribution: ${d.attributionNote}` : null,
    d.instrumentation ? `Instrumentation: ${d.instrumentation}` : null,
    versions.length ? `Score editions and versions (first ${versions.length}; all, with files, in structuredContent):\n${versions.join('\n')}` : null,
    d.unknown.length ? `Not stated by the source: ${d.unknown.join(', ')}` : null,
  ].filter(Boolean).join('\n');
}

function accessText(r) {
  if (!r.access) return r.headline;
  const a = r.access;
  return [
    r.headline,
    `Status: ${a.status} (${a.label})${a.url ? ` ${a.url}` : ''}`,
    a.pdfOrigin ? `PDF: ${a.pdfOrigin}` : null,
    a.formats.length ? `Formats: ${a.formats.join(', ')}` : null,
    `Rights: ${a.rights ?? 'not stated in the record'}`,
    a.attribution ? `Attribution: ${a.attribution}` : null,
    ...a.restrictions.map((x) => `Restriction: ${x}`),
    ...a.limitations.map((x) => `Note: ${x}`),
  ].filter(Boolean).join('\n');
}

const sourcesText = (r) => [r.headline, ...r.rows.map((s) => `- ${s.code} (${s.name}, ${s.kind}${s.configured ? '' : `, ${s.status}`}): ${s.description}${s.statusReason && !s.configured ? ` [${s.statusReason}]` : ''}`)].join('\n');
const healthText = (r) => [r.headline + (r.cached ? ' (from a check made within the last minute)' : ''), ...r.rows.map((h) => `- ${h.source}: ${h.health}${h.note ? ` (${h.note})` : ''}`)].join('\n');

const TEXT = { search_scores: searchText, get_score_details: detailsText, get_score_access: accessText, list_sources: sourcesText, check_source_health: healthText };

/** The CallToolResult for a successful operation result. */
export function okResult(structured) {
  return { content: [{ type: 'text', text: TEXT[structured.tool](structured) }], structuredContent: structured };
}

// GoHighLevel (LeadConnector API v2) - upserts the contact, fills estimate custom fields,
// adds a note, and opens an opportunity. Unlike v1, a failed opportunity now shows as a red error in admin.
// Env: GHL_TOKEN, GHL_LOCATION_ID, GHL_PIPELINE_ID, GHL_STAGE_ID, GHL_TAGS
const BASE = 'https://services.leadconnectorhq.com';

// Custom fields created automatically in GHL (contact model) the first time a lead is sent.
const FIELDS = [
  ['Estimate Low', (l) => l.quote?.low],
  ['Estimate High', (l) => l.quote?.high],
  ['Estimate Range', (l) => (l.quote ? `$${l.quote.low.toLocaleString()} - $${l.quote.high.toLocaleString()}` : 'Needs manual measurement')],
  ['Estimate Link', (l) => l.estimateUrl],
  ['Estimate All Options', (l) => (l.options || []).map((o) => `${o.materialName}: $${o.low.toLocaleString()} - $${o.high.toLocaleString()}`).join('\n')],
  ['Estimate Material', (l) => l.quote?.materialName],
  ['Estimate Roof Sq Ft', (l) => l.roof?.totalAreaSqFt],
  ['Estimate Squares', (l) => l.quote?.squares],
  ['Estimate Roof Pitch', (l) => l.roof?.predominantPitch],
  ['Estimate Stories', (l) => l.answers?.stories],
  ['Estimate Layers', (l) => l.answers?.layers],
  ['Estimate Skylights', (l) => l.answers?.skylights],
  ['Estimate Chimneys', (l) => l.answers?.chimneys],
  ['Estimate Reason', (l) => l.answers?.reason],
  ['Estimate Timeline', (l) => l.answers?.timeline],
  ['Estimate Financing Interest', (l) => (l.answers?.financing ? 'Yes' : 'No')],
  ['Estimate Needs Manual Measure', (l) => (l.needsManualMeasure ? 'Yes' : 'No')],
  ['Estimate Notes', (l) => l.notes],
];
let fieldIdCache = null;

async function fieldIds(http, headers, locationId) {
  if (fieldIdCache) return fieldIdCache;
  const list = await http(`${BASE}/locations/${locationId}/customFields?model=contact`, { headers });
  if (!list.ok) throw new Error(`GHL custom fields list ${list.status}: ${JSON.stringify(list.body).slice(0, 160)} (token needs the custom fields scope)`);
  const byName = {};
  for (const f of list.body?.customFields || []) byName[(f.name || '').toLowerCase()] = f.id;
  for (const [name] of FIELDS) {
    if (byName[name.toLowerCase()]) continue;
    const c = await http(`${BASE}/locations/${locationId}/customFields`, {
      method: 'POST', headers, body: JSON.stringify({ name, dataType: /All Options|Notes/.test(name) ? 'LARGE_TEXT' : 'TEXT', model: 'contact' }),
    });
    if (!c.ok) throw new Error(`GHL create field "${name}" ${c.status}: ${JSON.stringify(c.body).slice(0, 160)}`);
    byName[name.toLowerCase()] = c.body?.customField?.id;
  }
  fieldIdCache = byName;
  return byName;
}

async function send(lead, summary) {
  const { http } = require('./index');
  const token = process.env.GHL_TOKEN, locationId = process.env.GHL_LOCATION_ID;
  if (!token || !locationId) throw new Error('GHL_TOKEN / GHL_LOCATION_ID not set');
  const headers = { Authorization: `Bearer ${token}`, Version: '2021-07-28' };
  const tags = (process.env.GHL_TAGS || 'online-estimate').split(',').map((t) => t.trim()).filter(Boolean);
  if (lead.needsManualMeasure) tags.push('needs-manual-measure');
  if (lead.quote?.materialId) tags.push(`estimate-${lead.quote.materialId}`);

  // Custom fields are best-effort: if they fail, the contact and opportunity still go through.
  let customFields = [], fieldWarning = null;
  try {
    const ids = await fieldIds(http, headers, locationId);
    customFields = FIELDS.map(([name, fn]) => ({ id: ids[name.toLowerCase()], field_value: String(fn(lead) ?? '') }))
      .filter((f) => f.id && f.field_value !== '');
  } catch (e) { fieldWarning = e.message; console.error('[crm:gohighlevel] fields', e.message); }

  const c = await http(`${BASE}/contacts/upsert`, {
    method: 'POST', headers,
    body: JSON.stringify({
      locationId, firstName: lead.firstName, lastName: lead.lastName, email: lead.email, phone: lead.phone,
      address1: lead.address?.street, city: lead.address?.city, state: lead.address?.state, postalCode: lead.address?.zip,
      source: lead.source || 'Website roof estimator', tags, customFields,
    }),
  });
  if (!c.ok) throw new Error(`GHL contact ${c.status}: ${JSON.stringify(c.body).slice(0, 200)}`);
  const contactId = c.body?.contact?.id;

  await http(`${BASE}/contacts/${contactId}/notes`, { method: 'POST', headers, body: JSON.stringify({ body: summary }) });

  const pipelineId = process.env.GHL_PIPELINE_ID, stageId = process.env.GHL_STAGE_ID;
  if (!pipelineId || !stageId) throw new Error(`Contact saved (${contactId}) but NO opportunity: GHL_PIPELINE_ID and GHL_STAGE_ID are not both set on Render`);
  const o = await http(`${BASE}/opportunities/`, {
    method: 'POST', headers,
    body: JSON.stringify({
      locationId, contactId, pipelineId, pipelineStageId: stageId,
      name: `Roof estimate - ${lead.address?.street || lead.lastName}${lead.quote ? ` ($${lead.quote.low.toLocaleString()}-$${lead.quote.high.toLocaleString()})` : ''}`, status: 'open',
      monetaryValue: lead.quote?.mid || lead.quote?.high || 0,
    }),
  });
  if (!o.ok) throw new Error(`Contact saved (${contactId}) but opportunity failed ${o.status}: ${JSON.stringify(o.body).slice(0, 250)}`);
  return { contactId, opportunityId: o.body?.opportunity?.id, fieldsFilled: customFields.length, ...(fieldWarning ? { fieldWarning } : {}) };
}
module.exports = { send };

// Observed names, never customer values. Recheck all form variants before rollout.
export const SITE = 'https://www.altamiraltd.com';
export const CONTACT = '00NVv000008b0Sf';
export const ADS = '00NVv00000P1msE';
export const PRODUCT = '00N0a00000Cabrf';
export const DETAILS = '00NVv000008MjMr';
export const SOURCES = Object.freeze([
  'Website Contact Form', 'Google Ads Indy', 'Google Ads Indy Bathroom',
  'OpenAI/ChatGPT', 'Indy Stairlift Page', 'Pittsburgh Website', 'Edison Website',
  'Indianapolis Website', 'Lexington Website', 'Dayton Website', 'Henderson Website'
]);
export const BRANCH = Object.freeze([
  '00NVv00000ODxMD', '00NVv00000OJnSD','00NVv00000OJnLm','00NVv00000OJnwr',
  '00NVv00000OJjJn','00NVv00000OJmCo','00NVv00000OJo3J','00NVv00000OJiAp',
  '00NVv00000FpsP7'
]);
export const CAMPAIGN = Object.freeze([
  '00NVv00000P1xMD','00NVv00000P4qhZ','00NVv00000P4j6c','00NVv00000P4qpd',
  '00NVv00000P4quT','00NVv00000P4qw5','00NVv00000P4lVI','00NVv00000P4rs9',
  '00NVv00000P4x9Z','00NVv00000P4xCn'
]);
const allowed = new Set(['oid', 'retURL', 'lead_source', 'recordType', 'assign', 'autoResponse',
  'first_name','last_name','email','mobile','phone','street','city','state','zip',
  CONTACT, ADS, PRODUCT, DETAILS, ...BRANCH, ...CAMPAIGN]);
const localOnly = new Set(['hp_name','form_start_ts','g-recaptcha-response','submit']);
const affirmative = /^(?:1|true|on|yes)$/i;
const boolean = /^(?:0|1|true|false|on|off|yes|no|)$/i;
const sfID = /^(?:[a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/;

export function validateSubmissionField(field) {
  // Only a new, dedicated Salesforce Web-to-Lead field from the generated form.
  // Reject attempts to alias attribution, consent, product or ad identifiers.
  if (typeof field!=='string' || !/^00N[a-zA-Z0-9]{12}$/.test(field) || allowed.has(field))
    throw Error('BAD_SUBMISSION_FIELD');
  return field;
}

export function validateConfig(cfg) {
  validateSubmissionField(cfg?.submissionField);
  if (!cfg?.org?.startsWith('00D') || !sfID.test(cfg.org) ||
      !cfg.secret || typeof cfg.secret !== 'string' ||
      !Array.isArray(cfg.routes) || !cfg.routes.length) throw Error('CONFIG');
  // Pin the form's routing combination, including the presence or absence of
  // its two automation flags. An unfamiliar combination requires investigation.
  for (const route of cfg.routes) {
    if (!route || !SOURCES.includes(route.source) ||
        !route.recordType?.startsWith('012') || !sfID.test(route.recordType) ||
        typeof route.retURL !== 'string' || !route.retURL.startsWith(SITE + '/') ||
        ![route.assign,route.autoResponse].every(v => v === undefined ||
          (typeof v === 'string' && boolean.test(v)))) throw Error('CONFIG');
    const u = new URL(route.retURL);
    if (u.origin !== SITE || u.search || u.hash || u.href !== route.retURL)
      throw Error('CONFIG');
  }
  return cfg;
}

export function parseForm(body, cfg) {
  if (Buffer.byteLength(body) > 65536) return { error: 'size' };
  const p = new URLSearchParams(body);
  // Five pages append a token even when FormData already includes the widget.
  // Only collapse an identical nonempty pair. Google must still verify it once.
  const widget = 'g-recaptcha-response';
  const tokens = p.getAll(widget);
  if (tokens.length === 2 && tokens[0].trim() && tokens[0] === tokens[1])
    p.set(widget, tokens[0]);
  const seen = new Set();
  for (const [name,value] of p) {
    if (!allowed.has(name) && !localOnly.has(name)) return { error:'mapping' };
    if (seen.has(name)) return { error:'repeated_field' };
    seen.add(name);
    if (value.includes('\0') || value.length > (name === 'g-recaptcha-response' ? 16384 : 8192))
      return { error:'size' };
  }
  if (p.get('hp_name')?.trim()) return { error:'verification' };
  const stamp = p.get('form_start_ts') || '';
  if (stamp && !/^\d{10,13}$/.test(stamp)) return { error:'invalid_start' };
  const captcha = p.get('g-recaptcha-response')?.trim();
  if (!captcha) return { error:'captcha_missing' };
  const read = name => p.get(name)?.trim() || '';
  if (!read('last_name') || read('last_name').length > 80) return { error:'last_name' };
  const email = read('email');
  const phone = read('mobile') || read('phone');
  if (!email && !phone) return { error:'contact_method' };
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) || email.length > 80))
    return { error:'email' };
  if (phone && (!/^[0-9+.()\s#x-]+$/i.test(phone) || phone.replace(/\D/g,'').length<7 ||
                phone.length>40)) return { error:'phone' };
  if (!affirmative.test(read(CONTACT))) return { error:'contact_consent' };
  if (p.has(ADS) && !boolean.test(p.get(ADS))) return { error:'advertising_choice' };
  if (p.get('oid') !== cfg.org || !cfg.routes.some(r =>
        p.get('lead_source') === r.source && p.get('retURL') === r.retURL &&
        p.get('recordType') === r.recordType && p.get('assign') === (r.assign ?? null) &&
        p.get('autoResponse') === (r.autoResponse ?? null))) return { error:'routing' };
  for (const key of localOnly) p.delete(key);
  // Only business fields supplied by the original form. The server stamps the ID after storage.
  return { fields:Object.fromEntries(p), encoded:p.toString(), captcha, stamp };
}

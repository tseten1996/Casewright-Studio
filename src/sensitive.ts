interface TracePlan {
  title: string;
  steps: Array<{
    locator?: { name: string; container?: { hasText: string } };
    value?: string;
  }>;
}

// The last alternative starts at the dot of a JSON Web Token, so that a long text without one takes linear time.
export function hasCredential(text: string) {
  return /\b(?:password|passwd|pwd|token|secret|api[-_]?key)\s*[:=]\s*\S|\bBearer\s+\S|\.(?<=\beyJ[\w-]+\.)[\w-]+\./i.test(text);
}

export function sensitiveWorkflowValue(value: string) {
  return sensitive('', value.trim()) || hasCredential(value) || /(?:token|secret|api[-_]?key)\s*[:=]\s*\S/i.test(value);
}

export function isFieldValueAction(action: string): action is 'fill' | 'selectOption' | 'value' | 'notValue' {
  return ['fill', 'selectOption', 'value', 'notValue'].includes(action);
}

// Heuristic only. Use synthetic data even when recording on a private device.
export function sensitive(name: string, value: string) {
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  // An email address is checked for a second @ first, so that a long text with many dots takes linear time.
  return (
    /password|passwd|passphrase|passcode|pwd|token|secret|apikey|privatekey|authcode|securitycode|verificationcode|onetime|otp|mfacode|2facode|creditcard|cardnumber|cardno|cvv|cvc|socialsecurity|ssn|bankaccount|routingnumber|email|phone|dateofbirth/.test(
      key,
    ) ||
    /^(pin|dob|pan|cc|card|codepin)$/.test(key) ||
    /^(?:bearer |basic |sk-[a-z0-9_-]{12}|gh[pousr]_|github_pat_|eyJ[\w-]+\.[\w-]+\.)/i.test(value) ||
    /^(?=[^\s@]+@[^\s@]+$)[^\s@]+@[^\s@]+\.[^\s@]+$|^\d{3}-\d{2}-\d{4}$|^(?:\d[ -]?){13,19}$/.test(value)
  );
}

export function sensitiveSegment(part: string) {
  return sensitive(part, part) || /^(session|auth|magic[-_]?link|reset|key|authorization|bearer|credentials?|cookie|session[-_]?id)$/i.test(part);
}

// Decide before Playwright starts recording, including for assertions and clicks.
export function traceSkipReason(plan: TracePlan): string | undefined {
  if (/\[REDACTED\]/i.test(JSON.stringify(plan)) || sensitive('', plan.title.trim()) ||
      plan.steps.some(({ locator, value = '' }) =>
        (locator && sensitive(locator.name, locator.name.trim())) ||
        (locator?.container && sensitive(locator.container.hasText, locator.container.hasText.trim())) ||
        sensitive('', value.trim())))
    return 'Trace skipped because the plan may contain sensitive data.';
}

// Ordinary route names and validation messages can contain credential labels.
// Look at the associated value, including common sequences used as weak secrets.
export function credentialValue(value: string) {
  if (!value || value.length < 8) return false;
  return /^[a-f\d]{8,}$/i.test(value) ||
    'abcdefghijklmnopqrstuvwxyz'.includes(value.toLowerCase()) ||
    /\d|[_+/=~@#$%&*!]|\w\.\w/.test(value) ||
    (/[A-Z]/.test(value.slice(1)) && /[a-z]/.test(value)) ||
    value.length >= 24;
}

function containsSecret(text: string) {
  if (/\[REDACTED\]|-----BEGIN [\w ]*PRIVATE KEY|\b(?:sk-[\w-]{12}|gh[pousr]_|github_pat_)/i.test(text))
    return true;
  // A standalone authorization header can contain even a short opaque token.
  if (/^(?:authorization:\s*bearer\s+[\w.+/~=-]+|bearer\s+[\w.+/~=-]{8,})$/im.test(text.trim())) return true;
  for (const [, encoded] of text.matchAll(/\bBasic\s+([a-z\d+/]{10,}={0,2})/gi)) {
    if (encoded.length >= 12 && (Buffer.from(encoded, 'base64').includes(':') ||
        /[A-Z\d+/=]/.test(encoded))) return true;
  }
  const fields = /(?:\bBearer\s+|(?:password|token|secret|api[-_]?key)\s*[:=]\s*["']?)([^\s"',;]+)/gi;
  for (const [, value] of text.matchAll(fields)) {
    if (credentialValue(value)) return true;
  }
  return false;
}

const secretNames = ['MODEL_API_KEY', 'OPENAI_API_KEY', 'CASEWRIGHT_GITHUB_TOKEN', 'COMPOSIO_API_KEY'];

export function configuredSecrets(): string[] {
  return secretNames.map(name => process.env[name]?.trim()).filter(Boolean);
}

export function browserEnvironment(env: NodeJS.ProcessEnv = process.env) {
  // Windows environment names are case-insensitive.
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secretNames.includes(name.toUpperCase())));
}

export function checkSecret(field: string, value: string) {
  if (configuredSecrets().some(key => value.includes(key)) || containsSecret(value))
    throw Object.assign(new Error(field + ' contains a possible secret or redacted data. Remove it before saving.'), { status: 400 });
}

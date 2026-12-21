export function hasCredential(text) {
  return /\b(?:password|passwd|pwd|token|secret|api[-_]?key)\s*[:=]\s*\S|\bBearer\s+\S|\beyJ[\w-]+\.[\w-]+\./i.test(text);
}

export function isFieldValueAction(action) {
  return ['fill', 'selectOption', 'value', 'notValue'].includes(action);
}

// Heuristic only. Use synthetic data even when recording on a private device.
export function sensitive(name, value) {
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    /password|passwd|passphrase|passcode|pwd|token|secret|apikey|privatekey|authcode|securitycode|verificationcode|onetime|otp|mfacode|2facode|creditcard|cardnumber|cardno|cvv|cvc|socialsecurity|ssn|bankaccount|routingnumber|email|phone|dateofbirth/.test(
      key,
    ) ||
    /^(pin|dob|pan|cc|card|codepin)$/.test(key) ||
    /^(?:bearer |basic |sk-[a-z0-9_-]{12}|gh[pousr]_|github_pat_|eyJ[\w-]+\.[\w-]+\.)/i.test(value) ||
    /^[^\s@]+@[^\s@]+\.[^\s@]+$|^\d{3}-\d{2}-\d{4}$|^(?:\d[ -]?){13,19}$/.test(value)
  );
}

export function sensitiveSegment(part) {
  return sensitive(part, part) || /^(session|auth|magic[-_]?link|reset|key|authorization|bearer|credentials?|cookie|session[-_]?id)$/i.test(part);
}

// Decide before Playwright starts recording, including for assertions and clicks.
export function traceSkipReason(plan) {
  if (/\[REDACTED\]/i.test(JSON.stringify(plan)) || sensitive('', plan.title.trim()) ||
      plan.steps.some(({ locator, value = '' }) =>
        (locator && sensitive(locator.name, locator.name.trim())) ||
        (locator?.container && sensitive(locator.container.hasText, locator.container.hasText.trim())) ||
        sensitive('', value.trim())))
    return 'Trace skipped because the plan may contain sensitive data.';
}

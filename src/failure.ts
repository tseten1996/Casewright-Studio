import { stripVTControlCharacters } from 'node:util';

// Only recognize Playwright diagnostics. Locator names and page text can contain
// error phrases, and none of the raw output belongs in the report.
export function failureCause(error?: { message?: string, name?: string }, status?: string) {
  const message = stripVTControlCharacters(error?.message ?? '').replaceAll('\r\n', '\n');
  const [heading] = message.split('\n', 1);
  if (/^(?:Error: )?Screenshot differs from baseline\.$/.test(heading)) return 'assertion did not match';
  if (/^(?:Error: )?locator\.\w+: (?:Error: )?strict mode violation:/.test(heading))
    return 'target not unique';

  if (/^(?:Error: )?expect\(locator\)\.(?:not\.)?to\w+\(\w*\) failed$/.test(heading)) {
    const diagnostic = message.split('\nCall log:', 1)[0];
    if (/^Error: strict mode violation:/m.test(diagnostic)) return 'target not unique';
    if (/^Error: element\(s\) not found$/m.test(diagnostic)) return 'target not found';
    return 'assertion did not match';
  }

  if (/^(?:TimeoutError: )?locator\.\w+: Timeout \d+ms exceeded\.$/.test(heading)) {
    // A resolved but disabled or obscured control is a timeout.
    if (/\nCall log:\n  - waiting for getBy\w+\(.*\)\s*$/.test(message))
      return 'target not found';
    return 'timed out';
  }
  if (status === 'timedOut' || error?.name === 'TimeoutError' || heading.startsWith('TimeoutError: '))
    return 'timed out';
  return 'unknown';
}

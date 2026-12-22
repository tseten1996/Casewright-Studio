/** Returns the canonical https origin, or '' when unset or invalid. */
export function trustedOrigin(value: string | undefined): string {
  const url = value && URL.parse(value);
  return url && url.protocol === 'https:' && !url.username && !url.password && value === url.origin
    ? value : '';
}

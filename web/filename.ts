export function fileName(title: string) {
  return (
    title.toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 55) || 'scenario'
  );
}

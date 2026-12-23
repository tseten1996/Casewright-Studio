export async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { method: 'GET', credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Dashboard request failed (${response.status})`);
  return response.json();
}

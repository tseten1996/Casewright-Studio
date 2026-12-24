/** Opens the Start URL, login state and requirement fields if they are collapsed. */
export async function openScenario(page) {
  const disclosure = page.locator('#scenario-details');
  if (!await disclosure.evaluate(details => details.open)) await disclosure.locator('summary').click();
}

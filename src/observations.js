const passed = 'Both demo builds passed.';
const blankSubmission = passed + ' The faulty build adds an invalid driver.';

// The demo starts with one empty input. Keep the summary neutral unless the
// validated steps establish that the blank form was submitted.
export function comparisonObservation(steps) {
  let blank = true;
  for (const { action, locator, value } of steps) {
    if (action === 'url' || action === 'request' || action === 'noRequest') continue;
    if (action === 'fill') blank = !value.trim();
    const submit = (locator.by === 'role' && locator.role === 'button' &&
      (!locator.name || locator.name === 'Add driver')) ||
      (locator.by === 'text' && locator.name === 'Add driver');
    const input = (locator.by === 'label' && locator.name === 'License number') ||
      (locator.role === 'textbox' && (!locator.name || locator.name === 'License number'));
    if (blank && submit && (action === 'click' || (action === 'press' && value === 'Space')))
      return blankSubmission;
    if (blank && action === 'press' && value === 'Enter' && (submit || input))
      return blankSubmission;
  }
  return passed;
}

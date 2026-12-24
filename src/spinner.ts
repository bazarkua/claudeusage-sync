import ora, { type Ora } from "ora"; // the moving sign while a step runs

// Some automation tools start a terminal without a size. ora divides by the width, so a width of 0
// makes it print without end and fill the memory. Without the animation it prints the text once.
export function startSpinner(text: string): Ora {
  return ora({ text, ...(process.stderr.columns === 0 ? { isEnabled: false } : {}) }).start();
}

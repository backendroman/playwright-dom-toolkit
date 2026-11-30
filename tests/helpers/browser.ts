import fs from 'node:fs';
import { chromium, type Browser } from 'playwright';

export async function launchTestBrowser(): Promise<Browser> {
  const bundled = chromium.executablePath();
  if (fs.existsSync(bundled)) {
    return chromium.launch({ headless: true });
  }
  return chromium.launch({ headless: true, channel: 'chrome' });
}

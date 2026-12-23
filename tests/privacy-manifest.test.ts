// The iOS privacy manifest names every kind of personal data that identify() sends.
import { readFileSync } from 'fs';
import { join } from 'path';

const manifest = readFileSync(join(__dirname, '../ios/PrivacyInfo.xcprivacy'), 'utf8');

it.each(['UserID', 'Name', 'EmailAddress', 'PhoneNumber'])('declares %s, as linked and used for tracking', (type) => {
  const [, entry = ''] = manifest.split(`<string>NSPrivacyCollectedDataType${type}</string>`);
  const own = entry.split('</dict>')[0].replace(/\s/g, '');
  expect(own).toContain('<key>NSPrivacyCollectedDataTypeLinked</key><true/>');
  expect(own).toContain('<key>NSPrivacyCollectedDataTypeTracking</key><true/>');
});

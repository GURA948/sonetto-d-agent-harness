import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const dsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
const sdk = createRequire(dsh.resolve('@deepseek-ai/dsh-sdk-minimal'));

export function sdkPackage(name) {
  return sdk.resolve('@deepseek-ai/' + name);
}

export function loadSdkPackage(name) {
  return import(pathToFileURL(sdkPackage(name)));
}

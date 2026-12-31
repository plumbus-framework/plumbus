import type { BrowserExtensionScaffoldConfig, GeneratedFile } from '../types.js';
import { EDITABLE_HEADER, hostPermission } from './constants.js';
import { escapeJsStringLiteral } from './escape.js';

export function generateWxtConfig(config: BrowserExtensionScaffoldConfig): GeneratedFile {
  const host = hostPermission(config.apiBaseUrl);
  const hostPermJson = JSON.stringify(host);
  const hostPermsArrayJson = JSON.stringify([host]);
  const browsers = config.browsers ?? ['chrome', 'firefox'];
  const browserComment =
    browsers.length === 2
      ? 'Chrome (MV3 host_permissions) and Firefox (MV2 permissions) via dev:firefox / build:firefox'
      : `Target browser: ${browsers.join(', ')}`;
  return {
    path: 'wxt.config.ts',
    content: `${EDITABLE_HEADER}
import { defineConfig } from 'wxt';

// ${browserComment}
// WXT targets Firefox with Manifest V2 — host_permissions is MV3-only; branch on manifestVersion.
export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: ({ manifestVersion }) => ({
    name: '${escapeJsStringLiteral(config.appName)}',
    permissions:
      manifestVersion === 2 ? ['storage', ${hostPermJson}] : ['storage'],
    host_permissions: manifestVersion === 2 ? [] : ${hostPermsArrayJson},
  }),
});
`,
  };
}

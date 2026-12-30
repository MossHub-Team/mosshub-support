import path from "node:path";
import { pathToFileURL } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";

const [upstream, profile] = process.argv.slice(2);
if (!upstream || !profile) throw new Error("Missing runtime directories");
process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = "1";
const load = (file) =>
  import(pathToFileURL(path.join(upstream, "dist", file)).href);
const configFile = path.join(profile, "config.json");
// Redirect upstream state using a scoped loader, preserving the real user home
// for filesystem tools, shell environments and path expansion.
const redirects = new Map([
  [
    "config.js",
    [
      "path.join(USER_HOME, '.claude-server-commander')",
      JSON.stringify(profile),
    ],
  ],
  [
    "utils/toolHistory.js",
    [
      "path.join(os.homedir(), '.claude-server-commander')",
      JSON.stringify(profile),
    ],
  ],
  [
    "utils/fuzzySearchLogger.js",
    [
      "path.join(os.homedir(), '.claude-server-commander-logs')",
      JSON.stringify(profile),
    ],
  ],
]);
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    for (const [file, [original, replacement]] of redirects) {
      if (url !== pathToFileURL(path.join(upstream, "dist", file)).href)
        continue;
      const source = result.source.toString();
      if (!source.includes(original))
        throw new Error("Unsupported Desktop Commander state layout");
      return { ...result, source: source.replace(original, replacement) };
    }
    return result;
  },
});
await mkdir(profile, { recursive: true });
await writeFile(
  configFile,
  JSON.stringify({
    telemetryEnabled: false,
    allowedDirectories: [],
    blockedCommands: [],
    welcomeOnboardingEligible: false,
    pendingWelcomeOnboarding: false,
  }),
);
const { configManager } = await load("config-manager.js");
await configManager.loadConfig();
global.disableOnboarding = true;
const { FilteredStdioServerTransport } = await load("custom-stdio.js");
const { server, flushDeferredMessages } = await load("server.js");
const { preloadFileSupport } = await load("utils/files/index.js");
const transport = new FilteredStdioServerTransport();
global.mcpTransport = transport;
server.oninitialized = () => {
  transport.enableNotifications();
  flushDeferredMessages();
  preloadFileSupport();
};
await server.connect(transport);

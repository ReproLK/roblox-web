// Chromium command line and the "Chrome on Windows" identity, shared by the app and its tests.
//
// Goal: to Roblox the app must look like an ordinary Google Chrome tab on Windows.
//  - Every identity surface says the same thing: the User-Agent header, navigator.userAgent /
//    appVersion / platform, navigator.userAgentData (low and high entropy) and the Sec-CH-UA-*
//    client-hint headers, in pages, iframes and workers.
//  - The brand list is generated with Chromium's own algorithm (components/embedder_support/
//    user_agent_utils.cc) for a Google Chrome build of this version: same GREASE brand, same order.
//  - Versions are the real Chrome Stable ones (the snapshot binary itself reports x.y.z.0).
//  - No switch that a web page can observe (no automation flag, no autoplay override, no unsafe
//    WebGPU, no SharedArrayBuffer outside cross-origin isolation).

/** Chrome Stable versions for the installed build. */
export function chromeVersions(chromiumInfo) {
  const full = chromiumInfo?.stableVersion || chromiumInfo?.version || '158.0.0.0';
  const major = Number(String(full).split('.')[0]) || 158;
  return { major, full };
}

/** Chromium's GenerateBrandVersionList() for a "Google Chrome"-branded build. */
export function chromeBrands(major, version) {
  const greaseyChars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const greasedVersions = ['8', '99', '24'];
  const full = version.includes('.');
  const greaseVersion = greasedVersions[major % greasedVersions.length];
  const list = [
    { brand: `Not${greaseyChars[major % greaseyChars.length]}A${greaseyChars[(major + 1) % greaseyChars.length]}Brand`, version: full ? `${greaseVersion}.0.0.0` : greaseVersion },
    { brand: 'Chromium', version },
    { brand: 'Google Chrome', version },
  ];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const order = orders[major % orders.length];
  const shuffled = new Array(list.length);
  order.forEach((pos, i) => { shuffled[pos] = list[i]; });
  return shuffled;
}

export function windowsUserAgent(major) {
  // Chrome's reduced UA string on Windows (minor/build/patch are always 0).
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Parameters for Emulation/Network.setUserAgentOverride. */
export function userAgentOverride(chromiumInfo) {
  const { major, full } = chromeVersions(chromiumInfo);
  return {
    userAgent: windowsUserAgent(major),
    platform: 'Win32',
    userAgentMetadata: {
      brands: chromeBrands(major, String(major)),
      fullVersionList: chromeBrands(major, full),
      platform: 'Windows',
      platformVersion: '19.0.0',   // Windows 11 24H2
      architecture: 'x86',
      bitness: '64',
      model: '',
      mobile: false,
      wow64: false,
      formFactors: ['Desktop'],
    },
  };
}

// Hosts that only Chromium itself talks to (component/dictionary downloads, time, updates,
// safe browsing, optimisation hints, autofill, metrics). Roblox never uses these.
export const CHROMIUM_INFRA_HOSTS = [
  '*.gvt1.com',
  'clients1.google.com', 'clients2.google.com', 'clients4.google.com', 'clients6.google.com',
  'update.googleapis.com', 'edgedl.me.gvt1.com', 'dl.google.com',
  'safebrowsing.googleapis.com', 'sb-ssl.google.com',
  'optimizationguide-pa.googleapis.com', 'content-autofill.googleapis.com',
  'clientservices.googleapis.com', 'android.clients.google.com',
  'mtalk.google.com', 'alt1-mtalk.google.com', 'gcm.googleapis.com',
  'chromewebstore.googleapis.com', 'chrome.google.com',
  'translate.googleapis.com', 'translate-pa.googleapis.com',
  'beacons.gcp.gvt2.com', 'beacons.gvt2.com', '*.gvt2.com',
];

/** Full Chromium command line. */
export function chromiumArgs({ profileDir, appUrl, useX11, config, chromiumInfo }) {
  const wayland = !useX11;
  return [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-pipe',
    // --remote-debugging-pipe would otherwise make navigator.webdriver report true.
    '--disable-blink-features=AutomationControlled',
    `--app=${appUrl}`,
    `--window-size=${config.windowWidth},${config.windowHeight}`,
    '--class=RobloxWeb',
    // A fresh, quiet, self-contained browser.
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-extensions',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-breakpad',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--disable-search-engine-choice-screen',
    '--password-store=basic',
    '--test-type', // hides the "unsupported command-line flag" infobar; not visible to pages
    // Requests the browser makes on its own (outside any page/worker override) also say Windows.
    ...(config.spoofWindows ? [`--user-agent=${windowsUserAgent(chromeVersions(chromiumInfo).major)}`] : []),
    // Keep the game at full speed when the window is minimized, unfocused or covered (e.g. on a
    // second monitor) instead of letting Chromium slow the page down.
    ...(config.keepRunningInBackground !== false ? [
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',
    ] : []),
    // GPU: WebGPU on Linux runs on Dawn's Vulkan backend.
    '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization',
    '--enable-zero-copy',
    // Vulkan compositing only works on X11 (Chromium rejects it under native Wayland).
    ...(wayland ? [] : ['--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan']),
    ...(config.enableUnsafeWebGpu ? ['--enable-unsafe-webgpu'] : []),
    // One --disable-features list (Chromium only honours the last one given):
    //  - BackForwardCache: the app has no Back button, so never keep an old game page (2-3 GB)
    //    alive in memory after switching games.
    //  - SpareRendererForSitePerProcess: don't keep an idle pre-started page process around.
    //  - NetworkTimeServiceQuerying: no time requests to clients2.google.com.
    //  - AimEnabled: no Google "AI mode" eligibility request (www.google.com/async/folae).
    //  - PreconnectToSearch, SearchEnginePreconnect2: no warm-up connection to the default
    //    search engine (www.google.com).
    '--disable-features=Translate,OptimizationHints,AutofillServerCommunication,PrivacySandboxSettings4,ChromeWhatsNewUI,DesktopPWAsLinkCapturing,BackForwardCache,SpareRendererForSitePerProcess,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,SearchEnginePreconnect2',
    // Safety net: Chromium's own download/update/telemetry hosts can't even be looked up. None of
    // them are used by Roblox's pages, so only Chromium's background traffic is affected.
    `--host-resolver-rules=${CHROMIUM_INFRA_HOSTS.map((h) => `MAP ${h} ~NOTFOUND`).join(', ')}`,
    ...(wayland ? ['--ozone-platform=wayland', '--enable-wayland-ime'] : ['--ozone-platform=x11']),
    ...(config.extraChromiumFlags ?? []),
  ];
}

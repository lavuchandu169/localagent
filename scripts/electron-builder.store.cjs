// electron-builder config for the Microsoft Store package (.appx). The normal build (package.json "build") makes the NSIS
// installer that is published on GitHub; this one only changes what the Store needs:
//  - the target is appx, for x64;
//  - there is no signing hook and no publishing: the Store signs the package itself, and updates it;
//  - the package identity comes from Partner Center (Product identity). The three values are read from the environment so
//    that nothing here has to be guessed. Without them the build still runs, with a placeholder identity that the Store
//    would reject, which is enough to check that the package can be built.
const pkg = require("../package.json");
const { storeVersion } = require("./store-version.cjs");
const base = pkg.build;

const identityName = process.env.APPX_IDENTITY_NAME || "localagent.Placeholder";
const publisher = process.env.APPX_PUBLISHER || "CN=00000000-0000-0000-0000-000000000000";
const publisherDisplayName = process.env.APPX_PUBLISHER_DISPLAY_NAME || "localagent";

const { signtoolOptions, ...win } = base.win;
void signtoolOptions;

module.exports = {
  ...base,
  // The Store version must be A.B.C.0 with A not 0, and higher for each submission (see store-version.cjs).
  extraMetadata: { ...base.extraMetadata, version: storeVersion(pkg.version) },
  win: { ...win, target: [{ target: "appx", arch: ["x64"] }] },
  appx: {
    applicationId: "localagent",
    displayName: "localagent",
    identityName,
    publisher,
    publisherDisplayName,
    languages: ["en-US"],
    // runFullTrust is the default: the agent runs your commands and git, so it cannot run in the restricted app container.
    capabilities: ["runFullTrust"],
    backgroundColor: "#0b0f14",
  },
  // No update feed in a Store package (see shouldWireAutoUpdater).
  publish: null,
};

// The Microsoft Store needs a package version of the form A.B.C.0 where:
//  - A is not 0 (the Store rejects a first part of 0), and
//  - every new submission is higher than the one before.
// electron-builder turns "0.1.0-beta.242" into "0.1.0.0" (it drops the beta suffix), so every beta would get the same Store
// version. For the Store build only, map "0.1.0-beta.N" to "1.0.N", which electron-builder then writes as "1.0.N.0".
// The normal installer and the version in package.json do not change.
//
// When the app leaves beta, "1.0.0" would be lower than "1.0.243". Change this rule before the first stable release
// (for example, start the stable versions at major 2). Until then, a version that is not a beta throws, so nobody ships a
// Store package whose version is wrong without noticing.
function storeVersion(version) {
  const m = /^\d+\.\d+\.\d+-beta\.(\d+)$/.exec(String(version));
  if (!m) {
    throw new Error(`No Microsoft Store version rule for "${version}". Update scripts/store-version.cjs.`);
  }
  return `1.0.${Number(m[1])}`;
}

module.exports = { storeVersion };

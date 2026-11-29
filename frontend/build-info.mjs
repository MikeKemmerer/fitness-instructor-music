export const versionPlaceholder = '<span id="app-version">dev</span>';

// signin.html is copied verbatim from public/, so the build stamps the release version into it.
export function stampAppVersion(page, version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Invalid app version: ${version}`);
  if (page.split(versionPlaceholder).length !== 2) {
    throw new Error('signin.html does not contain exactly one app-version placeholder; refusing to stamp.');
  }
  return page.replace(versionPlaceholder, `<span id="app-version">${version}</span>`);
}

# TimeMaster

TimeMaster is a static, local-first resourcing and timesheet planner. It runs entirely in the browser and keeps a browser-local recovery copy in IndexedDB.

## File workflow

In a recent Chrome or Edge browser:

1. Open **File**.
2. Choose an existing JSON file, or create a new `TimeMaster.json`.
3. TimeMaster automatically saves edits back to the chosen local file. **Save now** and **Refresh from file** are also available.

TimeMaster does not connect to any data service. It reads and writes only the local file you choose.

## Development

```sh
npm install
npm run dev
```

Validation:

```sh
npm test
npm run lint
npm run build
```

The production build is a single static HTML file (`dist/index.html`). GitHub Pages serves it from https://hamishe2.github.io/TimeMaster/ (deployed by `.github/workflows/pages.yml` on every push to `main`). The app makes no network requests for application data.

## Mac app

`src-tauri/` wraps the same build in a small Mac app (Tauri), so TimeMaster can autosave straight to a local file, such as `TimeMaster.json` in your synced OneDrive folder, without Chrome or Edge. Inside the app, `src/lib/macFiles.js` supplies the file pickers that Safari's engine lacks; everything else is shared with the web build.

- Build and install locally (needs Rust and Xcode command line tools): quit TimeMaster, then `npm run mac:install`. It builds `TimeMaster.app`, signs it for this Mac, replaces the copy in `/Applications` and removes the build copy so only one TimeMaster shows in Spotlight and Launchpad.
- Online-only OneDrive files can only be opened while the OneDrive app is running. To keep `TimeMaster.json` available offline, right-click its folder in Finder and choose **Always Keep on This Device**.
- Download: the Mac app is built for final versions only. On GitHub, open **Actions**, **Build Mac app**, **Run workflow** and choose `main`; that puts a new [TimeMaster.app.zip](https://github.com/HamishE2/TimeMaster/releases/download/mac-latest/TimeMaster.app.zip) on the `mac-latest` release. Run from another branch, it attaches the zip to the run instead. Unzip it and move `TimeMaster.app` to Applications.
- Developer ID signing and notarisation happen automatically once the repository has the secrets `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID`.
- The app can read and write files only inside your home folder.

# Build Instructions

## Prerequisites

- Node.js v22+ (mileage may vary on older versions)
- npm v11.4+ (comes with Node.js - mileage may vary on older versions)

## Quick Build (Windows)

Run the included batch script:

```bash
build.bat
```

This installs dependencies and builds the Windows installer + portable exe.

## Manual Build

```bash
# Install dependencies
npm install

# Windows (NSIS installer + portable)
npm run build-win

# macOS (DMG)
npm run build-mac

# Linux (AppImage + deb)
npm run build-linux
```

## Output

Built files appear in the `dist/` folder:

| Platform | File | Type |
|----------|------|------|
| Windows | `FlashforgeDash Setup X.X.X.exe` | NSIS installer |
| Windows | `FlashforgeDash-Portable-X.X.X.exe` | Portable exe |
| macOS | `FlashforgeDash-X.X.X.dmg` | DMG installer |
| Linux | `FlashforgeDash-X.X.X.AppImage` | AppImage |
| Linux | `flashforgedash_X.X.X_amd64.deb` | Debian package |

## Build Config

Configuration lives in `package.json` under the `"build"` key:

| Field | Value |
|-------|-------|
| App ID | `com.flashforgedash.app` |
| Product Name | `FlashforgeDash` |
| Output Dir | `dist/` |

## Icons

App icons are in the `assets/` folder. The build expects:

- `icon.ico` -- Windows
- `icon.icns` -- macOS
- `icon-512.png` -- Linux

## Clean Build

```bash
npm run clean     # delete dist/
npm run rebuild   # clean + build
```

No additional installation required on target machines.

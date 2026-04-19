# FlashforgeDash

A desktop application for monitoring and controlling Flashforge 3D printers over your local network. Built with Electron and Tailwind CSS.

> [!NOTE]
> This was a vibecoded attempt, using wireshark data, my two braincells, and using external data to fill in the gaps. 

> [!CAUTION]
> This was only tested on my Flashforge Adventurer 5M. It may not work on other Flashforge 3D Printer, nor do I have access to test it on any other machine. 

![License](https://img.shields.io/badge/License-Apache_2.0-green)
![Electron](https://img.shields.io/badge/Electron-41-47848F?logo=electron&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-3.4-06B6D4?logo=tailwindcss&logoColor=white)
![Platform](https://img.shields.io/badge/Platform-Windows%20|%20macOS%20|%20Linux-lightgrey)
![GitHub repo size](https://img.shields.io/github/repo-size/HBIDamian/flashforgedash)

## Features

- **Live Telemetry** -- Bed temp, nozzle temp, and print progress updated on a configurable interval
- **Print Controls** -- Start, pause, and stop print jobs remotely
- **Internal Storage Browser** -- List, search, and manage G-Code files on the printer
- **Thumbnails** -- Model thumbnails fetched via the printer's HTTP API
- **File Upload** -- Upload `.gcode` files to the printer, or upload and print in one step
- **Device Discovery** -- Scan the local network to find Flashforge printers automatically
- **Light & Dark Mode** -- Theme toggle with full UI support
- **Settings Persistence** -- Connection settings saved to local storage

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) v22+ (Milage may vary on older versions)
- A Flashforge printer on the same LAN

### Install

```bash
npm install
```

### Run

```bash
# Development (with DevTools)
npm run dev

# Production
npm start
```


## Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| IP Address | -- | Printer's LAN IP |
| Port | `8899` | TCP command port |
| Poll Rate | `5` s | Status polling interval (5-3600s) |
| Printer ID | -- | Check code for HTTP thumbnail API (optional) |

The Printer ID can be found on the printer's touchscreen under **Network Settings > LAN Only**.

## Acknowledgements

Portions of the printer communication code (TCP command protocol, response parsing, LAN discovery, and HTTP thumbnail fetching) were adapted from the [FlashForge TypeScript API](https://github.com/GhostTypes/ff-5mp-api-ts) by [GhostTypes](https://github.com/GhostTypes). The SDK is not used as a runtime dependency -- relevant snippets were extracted and integrated directly into `main.js`.

## License

[Apache 2.0](LICENSE)

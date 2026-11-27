# GearWebz

A local Windows URL checker with a frameless desktop window and embedded HTML, CSS, and JavaScript interface.

## Build notes

The original single-file executable was the only supplied app artifact. The Python backend has been reconstructed from its bundled interface and packaged runtime behavior; review the source before distributing it. The GearWebz executable preserves the supplied PyInstaller bootloader and bundled runtime.

Hugeicons are loaded from the official Hugeicons stylesheet CDN, so the icon font requires an internet connection. URL checks remain direct from this computer and do not use a proxy.

Saved scan history and preferences are stored in `%APPDATA%\SynaptixLinkChecker` to keep existing scans and settings available. The history page supports deleting one scan or clearing all saved scans.

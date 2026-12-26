# Authentication SDK 0.6.0

This copy is distributed with Statuspage under AGPL-3.0-only.
It corresponds to upstream revision ba6dfd8924af5a767f8e51697f8f1204032793fd.
The package metadata is adapted for local builds. The SDK implementation is unchanged.

From this directory, use Node 22.13 or later and npm.

```sh
npm ci --ignore-scripts
npm test
npm pack --pack-destination ../../web/vendor
```

The pack step builds JavaScript and declarations from src. If you change the
archive, update the root lockfile integrity for the local package before running
npm ci. To build the application as released, use the included archive.

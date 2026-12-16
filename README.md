# ahmed-hani site

Static portfolio site (GitHub Pages). No build step: `index.html` + `work/` case studies + `3d/` Draco-compressed board models.

Regenerate 3D models: `python ../tools/export_glb.py` then compress with gltf-transform (see ../tools).

## The home page as a circuit board

`js/board.js` draws the home page as a circuit board with three.js. The hero stays the page itself, over the board, with U1 in its inspection frame. Scrolling flies the camera from U1 to the sections. The sections lie on the board as blocks, apart from each other in a ring around U1, each turned a quarter from the one before. The blocks are the real HTML, drawn flat by CSS3DRenderer under the same camera, so text stays selectable and links and buttons still work. The board around them (traces, parts, current pulses) is generated from where the blocks land, so it fits any window size.

- The figures in the Services cards and the photos in the Work cards are not drawn on the cards: each card has a projector, and hovering the card (or tapping it once on a touch screen) projects its figure or photo as a hologram.
- A bus of traces joins each section to the next. Between sections the camera rides that bus with a packet of current, at a pace set by the scroll.
- A loading screen shows while the board is built. It ticks off each real step (the 3D engine, fonts, routing, shaders) and ends on the board's first frame. Without JavaScript it never shows; if the board has not started after 20 s, the plain page shows.
- The gallery models colour their parts from a small palette texture. When a model loads, its near-black entries become a matte charcoal, so the parts show their shape (pure black plastic takes no light in this scene).
- Without WebGL, or if the board fails, the flat page stays. The "Boards in 3D" gallery then uses `js/viewer.js`.
- `index.html?board=top` shows the whole board from above (a layout check).
- `vendor/three/` holds three.js 0.187 as one minified ES module, plus the Draco decoder. `vendor/three/entry.js` lists what the bundle exports: the core, plus the post-processing passes, CSS3DRenderer, GLTFLoader, DRACOLoader, OrbitControls and a few helpers. To rebuild the bundle, run this in a folder with `three@0.187.0` and `esbuild` installed:

  ```
  npx esbuild entry.js --bundle --format=esm --minify --target=es2020 --legal-comments=eof --outfile=three.min.js
  ```

three.js 0.187.0 (MIT, see LICENSE) with the addons this site uses, bundled into one ES module.
Rebuild: npm i three@0.187.0 esbuild, then
  npx esbuild entry.js --bundle --format=esm --minify --target=es2020 --legal-comments=eof --outfile=three.min.js
draco/ is the glTF Draco decoder from three/examples/jsm/libs/draco/gltf (Apache-2.0, Google).

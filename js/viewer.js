// Orbit viewer for the board models in "Boards in 3D" (three.js; replaces model-viewer).
// The .glb files are Draco-compressed exports from KiCad; the decoder is vendored next to three.js.

import * as THREE from '../vendor/three/three.min.js';

const { GLTFLoader, DRACOLoader, OrbitControls, RoomEnvironment } = THREE;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

export function mountViewer(stage, status) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch (e) {
    status.textContent = 'The 3D view needs WebGL, which is turned off in this browser.';
    return null;
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.05;
  const canvas = renderer.domElement;
  canvas.className = 'viewer-canvas';
  stage.prepend(canvas);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  const key = new THREE.DirectionalLight(0xffffff, 0.6); key.position.set(-2, 4, 3); scene.add(key);

  const camera = new THREE.PerspectiveCamera(17, 1, 0.01, 100);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.enablePan = false;
  controls.autoRotate = !reduceMotion;
  controls.autoRotateSpeed = 1.1;
  controls.addEventListener('start', () => { controls.autoRotate = false; });
  canvas.style.touchAction = 'pan-y';   // a vertical swipe still scrolls the page

  // soft shadow under the board
  const sc = document.createElement('canvas'); sc.width = sc.height = 128;
  const g = sc.getContext('2d'), grad = g.createRadialGradient(64, 64, 8, 64, 64, 64);
  grad.addColorStop(0, 'rgba(0,0,0,.75)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(sc), transparent: true, depthWrite: false }));
  scene.add(shadow);

  const draco = new DRACOLoader().setDecoderPath(new URL('../vendor/three/draco/', import.meta.url).href);
  const loader = new GLTFLoader().setDRACOLoader(draco);
  const cache = new Map();
  let current = null, token = 0;

  function prepare(root) {
    const box = new THREE.Box3().setFromObject(root), c = box.getCenter(new THREE.Vector3());
    root.position.sub(c);
    const size = box.getSize(new THREE.Vector3());
    return { root, size, radius: size.length() / 2 };
  }
  function frame({ size, radius }) {
    const fov = THREE.MathUtils.degToRad(camera.fov);
    const hfov = 2 * Math.atan(Math.tan(fov / 2) * camera.aspect);
    const dist = radius / Math.sin(Math.min(fov, hfov) / 2) * 0.72;   // a flat board seen at 58° fills far less than its sphere
    camera.near = dist / 100; camera.far = dist * 10; camera.updateProjectionMatrix();
    controls.target.set(0, 0, 0);
    camera.position.setFromSphericalCoords(dist, THREE.MathUtils.degToRad(58), THREE.MathUtils.degToRad(-30));
    controls.minDistance = dist * 0.35; controls.maxDistance = dist * 2.2;
    controls.update();
    shadow.scale.set(size.x * 1.5, 1, size.z * 1.5);
    shadow.position.y = -size.y / 2 - radius * 0.004;
  }

  async function load(src) {
    const mine = ++token;
    stage.classList.add('loading');
    status.textContent = 'Loading the 3D model…';
    try {
      let entry = cache.get(src);
      if (!entry) {
        const gltf = await loader.loadAsync(src);
        entry = prepare(gltf.scene);
        cache.set(src, entry);
      }
      if (mine !== token) return;
      if (current) scene.remove(current.root);
      scene.add(entry.root); current = entry;
      frame(entry);
      status.textContent = '';
    } catch (e) {
      if (mine === token) status.textContent = 'This model did not load. Check the connection, then choose the board again.';
    } finally {
      if (mine === token) stage.classList.remove('loading');
    }
  }

  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(stage);

  let visible = false, raf = 0;
  const loop = () => { raf = requestAnimationFrame(loop); controls.update(); renderer.render(scene, camera); };
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    cancelAnimationFrame(raf);
    if (visible) raf = requestAnimationFrame(loop);
  }).observe(stage);

  return { load };
}

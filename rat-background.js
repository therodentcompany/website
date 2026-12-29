// A spinning PS1-style rat for a page background.
//
//   import { mountRat } from './rat-background.js';
//   const rat = await mountRat(document.querySelector('canvas'), { model: 'assets/rat.glb' });
//
// The canvas is transparent, so the page's own background shows through.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const VERT = /* glsl */ `
  uniform vec2 res;
  uniform float snap;
  varying vec3 vUvw;      // uv * w, w: undoes perspective correction (affine warp)
  varying vec3 vView;
  void main() {
    vec4 view = modelViewMatrix * vec4(position, 1.0);
    vec4 clip = projectionMatrix * view;
    vec2 grid = res * 0.5 / max(snap, 0.001);
    if (snap > 0.0) clip.xy = floor(clip.xy / clip.w * grid + 0.5) / grid * clip.w;
    vUvw = vec3(uv * clip.w, clip.w);
    vView = view.xyz;
    gl_Position = clip;
  }`;

const FRAG = /* glsl */ `
  uniform sampler2D map;
  uniform vec3 keyDir, keyColor, rimDir, rimColor, ambient;
  uniform float levels;
  varying vec3 vUvw;
  varying vec3 vView;
  void main() {
    vec4 t = texture2D(map, vUvw.xy / vUvw.z);
    if (t.a < 0.5) discard;
    vec3 n = normalize(cross(dFdx(vView), dFdy(vView)));   // one normal per polygon
    vec3 light = ambient
      + keyColor * max(dot(n, keyDir), 0.0)
      + rimColor * pow(max(dot(n, rimDir), 0.0), 1.5);
    float peak = max(light.r, max(light.g, light.b));      // few light steps, so facets separate
    light *= floor(peak * 9.0 + 0.5) / 9.0 / peak;
    vec3 c = t.rgb * light;
    c = floor(c * levels + 0.5) / levels;                  // 15-bit colour, no dither: flat faces
    gl_FragColor = vec4(c, 1.0);
  }`;

// A soft-edged blob on the floor, faded with an ordered dither
const SHADOW_VERT = /* glsl */ `
  varying vec2 vPos;
  void main() { vPos = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const SHADOW_FRAG = /* glsl */ `
  uniform vec3 color;
  varying vec2 vPos;
  float bayer2(vec2 a) { a = floor(a); return fract(a.x / 2.0 + a.y * a.y * 0.75); }
  float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
  void main() {
    if ((1.0 - length(vPos)) * 2.2 <= bayer4(gl_FragCoord.xy)) discard;
    gl_FragColor = vec4(color, 1.0);
  }`;

const DEFAULTS = {
  model: 'assets/rat.glb',
  pixelSize: 4,           // CSS pixels per rendered pixel: higher is crunchier
  secondsPerTurn: 9,
  tilt: 0.2,              // camera height above the rat, in radians
  zoom: 1,                // 1 fits the whole rat, tail included
  offset: [0, 0],         // shift right and down, as a fraction of the canvas
  startAngle: 0.6,
  jitter: 1,              // vertex snapping, 0 turns the wobble off
  drag: true,             // let visitors spin it by hand
  dragTarget: null,       // element that listens for drags (default: the canvas)
  shadow: '#101a78',      // colour of the floor shadow, or null for none
  key: '#fff1dc',
  rim: '#8fa2ff',
  ambient: '#988a94',
};

const vec = (hex, k = 1) => {
  const n = parseInt(hex.slice(1), 16);
  return new THREE.Vector3(n >> 16, (n >> 8) & 255, n & 255).multiplyScalar(k / 255);
};

export async function mountRat(canvas, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const loader = new GLTFLoader();
  // Decode the texture through <img>: the default fetches a blob: URL, which strict CSPs block
  loader.register((parser) => {
    parser.textureLoader = new THREE.TextureLoader(parser.options.manager);
    return { name: 'img-textures' };
  });
  const gltf = await loader.loadAsync(o.model);
  const source = gltf.scene.getObjectByProperty('isMesh', true);

  const map = source.material.map;
  map.colorSpace = THREE.NoColorSpace;      // light in gamma space, as the hardware did
  map.magFilter = map.minFilter = THREE.LinearFilter;     // texels are about screen-pixel size: blend, don't sparkle
  map.generateMipmaps = false;
  map.needsUpdate = true;

  const uniforms = {
    map: { value: map },
    res: { value: new THREE.Vector2(1, 1) },
    snap: { value: o.jitter },
    levels: { value: 31 },
    keyDir: { value: new THREE.Vector3(-0.45, 0.75, 0.6).normalize() },
    rimDir: { value: new THREE.Vector3(0.85, 0.1, -0.35).normalize() },
    keyColor: { value: vec(o.key, 1.15) },
    rimColor: { value: vec(o.rim, 0.9) },
    ambient: { value: vec(o.ambient, 0.62) },
  };
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT, fragmentShader: FRAG, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(source.geometry, material);
  mesh.position.y = -0.62;                  // spin about the body, not the feet
  const spinner = new THREE.Group().add(mesh);
  let blob = null;
  if (o.shadow) {
    blob = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 1.15).rotateX(-Math.PI / 2),
      new THREE.ShaderMaterial({ uniforms: { color: { value: vec(o.shadow) } }, vertexShader: SHADOW_VERT, fragmentShader: SHADOW_FRAG }));
    blob.position.set(0.1, -0.64, 0);
    spinner.add(blob);
  }
  const scene = new THREE.Scene().add(spinner);
  const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 50);
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, powerPreference: 'low-power' });
  renderer.setPixelRatio(1);
  renderer.setClearColor(0, 0);
  canvas.style.imageRendering = 'pixelated';

  const set = (next) => { Object.assign(o, next); uniforms.snap.value = o.jitter; resize(); };

  function resize() {
    const cw = canvas.clientWidth || 1, ch = canvas.clientHeight || 1;
    const w = Math.max(1, Math.ceil(cw / o.pixelSize)), h = Math.max(1, Math.ceil(ch / o.pixelSize));
    renderer.setSize(w, h, false);
    uniforms.res.value.set(w, h);
    camera.aspect = w / h;
    // The turning rat sweeps a cylinder about 4.2 wide and 2 tall
    const half = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const dist = Math.max(2.1 / (half * camera.aspect), 1.15 / half) / o.zoom;
    camera.position.set(0, Math.sin(o.tilt) * dist, Math.cos(o.tilt) * dist);
    camera.lookAt(0, 0, 0);
    camera.setViewOffset(w, h, -o.offset[0] * w, -o.offset[1] * h, w, h);
    draw();
  }

  let angle = o.startAngle, velocity = 0, last = 0, raf = 0, visible = true, grab = null;
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  function draw() {
    spinner.rotation.y = angle;
    renderer.render(scene, camera);
  }

  function frame(now) {
    raf = 0;
    const dt = Math.min((now - (last || now)) / 1000, 0.1);
    last = now;
    if (!grab) {
      const cruise = calm.matches ? 0 : (Math.PI * 2) / o.secondsPerTurn;
      velocity += (cruise - velocity) * Math.min(1, dt * 1.5);   // ease back after a flick
      angle += velocity * dt;
    }
    draw();
    run();
  }

  function run() {
    const idle = calm.matches && !grab && Math.abs(velocity) < 0.01;
    if (!raf && visible && !document.hidden && !idle) raf = requestAnimationFrame(frame);
  }
  const wake = () => { last = 0; run(); };

  const target = o.dragTarget || canvas;
  const down = (e) => {
    if (e.button || e.target.closest('a, button, input, textarea, select, label')) return;
    grab = { x: e.clientX, t: e.timeStamp, id: e.pointerId };
    velocity = 0;
    wake();
  };
  const move = (e) => {
    if (!grab || e.pointerId !== grab.id) return;
    const turn = (e.clientX - grab.x) * 0.008;
    velocity = THREE.MathUtils.clamp(turn / Math.max((e.timeStamp - grab.t) / 1000, 0.008), -14, 14);
    angle += turn;
    grab.x = e.clientX;
    grab.t = e.timeStamp;
  };
  const up = (e) => { if (grab && e.pointerId === grab.id) { grab = null; wake(); } };
  if (o.drag) {
    target.style.touchAction = 'pan-y';     // sideways drags spin, vertical ones scroll
    target.addEventListener('pointerdown', down);
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  }

  const sizes = new ResizeObserver(resize);
  sizes.observe(canvas);
  const sight = new IntersectionObserver(([e]) => { visible = e.isIntersecting; wake(); });
  sight.observe(canvas);
  document.addEventListener('visibilitychange', wake);
  calm.addEventListener('change', wake);
  resize();
  if (!calm.matches) velocity = (Math.PI * 2) / o.secondsPerTurn;
  run();

  return {
    set,
    get angle() { return angle; },
    set angle(a) { angle = a; draw(); },
    destroy() {
      cancelAnimationFrame(raf);
      visible = false;
      sizes.disconnect();
      sight.disconnect();
      document.removeEventListener('visibilitychange', wake);
      calm.removeEventListener('change', wake);
      target.removeEventListener('pointerdown', down);
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      source.geometry.dispose();
      blob?.geometry.dispose();
      blob?.material.dispose();
      map.dispose();
      material.dispose();
      renderer.dispose();
    },
  };
}

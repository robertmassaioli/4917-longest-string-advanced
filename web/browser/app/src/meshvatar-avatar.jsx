import React from "react";

// Meshvatar's model modules are deliberately loaded only when a visible avatar
// needs rendering. The package contains large, independently imported meshes.
const CACHE_LIMIT = 96;
const imageCache = new Map();
let renderQueue = Promise.resolve();
let sharedRenderer = null;

function stableFallback(seed = "") {
  let hash = 2166136261;
  for (const char of String(seed)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  const hue = (hash >>> 0) % 360;
  const flip = hash & 1;
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="24" fill="hsl(${hue} 42% 20%)"/><path d="M16 16h28v28H16zM52 16h28v28H52zM16 52h28v28H16zM52 52h28v28H52z" fill="hsl(${(hue + 42) % 360} 72% 58%)" opacity="${flip ? ".72" : ".48"}"/><circle cx="${flip ? 64 : 32}" cy="${flip ? 32 : 64}" r="12" fill="hsl(${(hue + 180) % 360} 70% 70%)"/></svg>`)}`;
}

async function digestSeed(seed) {
  const bytes = new TextEncoder().encode(`4917:meshvatar:v1:${seed}`);
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
  }
  // Deterministic fallback mapping for contexts without Web Crypto.
  let state = 2166136261;
  for (const byte of bytes) state = Math.imul(state ^ byte, 16777619);
  return Array.from({ length: 8 }, () => (state >>> 0).toString(16).padStart(8, "0")).join("");
}

function cached(key, value) {
  imageCache.delete(key);
  imageCache.set(key, value);
  if (imageCache.size > CACHE_LIMIT) {
    const oldestKey = imageCache.keys().next().value;
    const oldestUrl = imageCache.get(oldestKey);
    imageCache.delete(oldestKey);
    if (oldestUrl?.startsWith("blob:")) URL.revokeObjectURL(oldestUrl);
  }
}

function getSharedRenderer(THREE) {
  if (sharedRenderer) return sharedRenderer;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
  renderer.setSize(96, 96, false);
  renderer.setPixelRatio(1);
  const canvas = renderer.domElement;
  canvas.addEventListener("webglcontextlost", event => {
    event.preventDefault();
    if (sharedRenderer?.renderer === renderer) sharedRenderer = null;
    renderer.dispose();
  });
  sharedRenderer = { renderer, canvas };
  return sharedRenderer;
}

function disposeSharedRenderer() {
  const current = sharedRenderer;
  sharedRenderer = null;
  current?.renderer.dispose();
}

if (typeof window !== "undefined") window.addEventListener("pagehide", disposeSharedRenderer);

async function renderAvatar(seed) {
  const digest = await digestSeed(seed);
  const key = `v1:meshvatar@0.1.0:squircle-1:${digest}`;
  if (imageCache.has(key)) return imageCache.get(key);
  renderQueue = renderQueue.then(async () => {
    if (imageCache.has(key)) return imageCache.get(key);
    try {
      const [{ selectMeshvatar }, models, THREE] = await Promise.all([
        import("meshvatar"), import("meshvatar/models"), import("three"),
      ]);
      const catalog = models;
      const selection = selectMeshvatar(digest, {
        slots: {
          legs: [...catalog.MESHVATAR_MODEL_CATALOG.legs],
          torso: [...catalog.MESHVATAR_MODEL_CATALOG.torso],
          arms: [...catalog.MESHVATAR_MODEL_CATALOG.arms],
          headShell: [...catalog.MESHVATAR_MODEL_CATALOG["head-shell"]],
          antennae: [...catalog.MESHVATAR_MODEL_CATALOG.antennae],
          hairstyle: [...catalog.MESHVATAR_MODEL_CATALOG.hairstyle],
          robotEyes: [...catalog.MESHVATAR_MODEL_CATALOG["robot-eyes"]],
          nose: [...catalog.MESHVATAR_MODEL_CATALOG.nose],
          mouth: [...catalog.MESHVATAR_MODEL_CATALOG.mouth],
          ears: [...catalog.MESHVATAR_MODEL_CATALOG.ears],
        },
        palettes: [...catalog.MESHVATAR_PALETTE_IDS],
      });
      const avatar = await models.createMeshvatarAvatar(selection);
      let scene;
      try {
        scene = new THREE.Scene();
        scene.background = new THREE.Color("#102f35");
        scene.add(avatar.group, new THREE.HemisphereLight(0xd9fff2, 0x153238, 2.2));
        const light = new THREE.DirectionalLight(0xffffff, 2.5);
        light.position.set(3, 5, 7); scene.add(light);
        const bounds = new THREE.Box3().setFromObject(avatar.group);
        const center = bounds.getCenter(new THREE.Vector3());
        const sphere = bounds.getBoundingSphere(new THREE.Sphere());
        avatar.group.position.sub(center);
        const camera = new THREE.PerspectiveCamera(30, 1, 0.01, 100);
        camera.position.set(0, sphere.radius * 0.15, Math.max(sphere.radius * 3.4, 1));
        camera.lookAt(0, 0, 0);
        const { renderer } = getSharedRenderer(THREE);
        renderer.render(scene, camera);
        const blob = await new Promise((resolve, reject) => {
          try { renderer.domElement.toBlob(result => result ? resolve(result) : reject(new Error("Avatar thumbnail capture failed")), "image/png"); }
          catch (error) { reject(error); }
        });
        const url = URL.createObjectURL(blob);
        cached(key, url);
        return url;
      } finally {
        scene?.remove(avatar.group);
        avatar.dispose();
      }
    } catch (error) {
      console.error("Meshvatar avatar render failed; using the local fallback.", error);
      return stableFallback(seed);
    }
  });
  return renderQueue;
}

export function MeshvatarAvatar({ seed, className = "", size, ...props }) {
  const [src, setSrc] = React.useState(() => stableFallback(seed));
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (!seed) return;
    let disposed = false;
    const node = ref.current;
    const load = async () => { const result = await renderAvatar(seed); if (!disposed) setSrc(result); };
    if (typeof IntersectionObserver === "undefined") void load();
    else {
      const observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void load(); }
      }, { rootMargin: "120px" });
      if (node) observer.observe(node);
      return () => { disposed = true; observer.disconnect(); };
    }
    return () => { disposed = true; };
  }, [seed]);
  return <img ref={ref} className={`meshvatar-avatar ${className}`} src={src} width={size} height={size} alt="" aria-hidden="true" loading="lazy" decoding="async" {...props}/>;
}

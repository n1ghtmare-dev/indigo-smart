// Пересборка: npm i three@0.188 esbuild && npx esbuild three.entry.js --bundle --minify --format=esm --legal-comments=inline --outfile=three.js
export {
  WebGLRenderer, Scene, PerspectiveCamera, Group, Mesh, InstancedMesh, Object3D, Color, Vector2, Vector3,
  MeshPhysicalMaterial, MeshStandardMaterial, MeshBasicMaterial, PlaneGeometry, BoxGeometry, CylinderGeometry,
  ExtrudeGeometry, TubeGeometry, CatmullRomCurve3, Shape, CanvasTexture, SRGBColorSpace, NeutralToneMapping,
  DirectionalLight, PMREMGenerator, PCFShadowMap, BackSide, RepeatWrapping, SphereGeometry
} from 'three';

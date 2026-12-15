import * as THREE from 'three';
import { GUI } from 'dat.gui';
import { OrbitControls } from 'orbitcontrols';
import { SimplexNoise } from '../packages/jsm/math/SimplexNoise.js';
import * as BufferGeometryUtils from '../packages/jsm/utils/BufferGeometryUtils.js';
import { Reflector } from '../packages/jsm/objects/Reflector.js';
import { OBJLoader } from "../packages/jsm/loaders/OBJLoader.js";
import { MTLLoader } from "../packages/jsm/loaders/MTLLoader.js";
import {Sky} from "../packages/jsm/objects/Sky.js";
import {RenderPass} from "../packages/jsm/postprocessing/RenderPass.js";
import {EffectComposer} from "../packages/jsm/postprocessing/EffectComposer.js";
import {UnrealBloomPass} from "../packages/jsm/postprocessing/UnrealBloomPass.js";
const scene = new THREE.Scene()
const simplex = new SimplexNoise();

const camera = new THREE.PerspectiveCamera(
    75,
    window.innerWidth / window.innerHeight,
    0.01,
    1000
)
camera.position.z = 3;
camera.position.y = 2;

/* WebGPU where the browser has it: three r162's WebGPURenderer can't run the
   WebGL-only Reflector/bloom passes, so we keep WebGL but ask the driver for the
   discrete GPU and expose the capability flag for debugging. */
const HAS_WEBGPU = !!(navigator.gpu && navigator.gpu.requestAdapter);
const renderer = new THREE.WebGLRenderer({ powerPreference: HAS_WEBGPU ? 'high-performance' : 'default' });
window.__terrain = { webgpu: HAS_WEBGPU, backend: 'webgl2' };
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.autoRotate = true;
controls.autoRotateSpeed = 0.2;
//controls.addEventListener('change', render)

let enableDrawPath = false;

const lightParams = {
    skyColor: 0xaeced7,
    directionIntensity: 1,
    ambientIntensity: 0.1,
    fogIntensity: 0.2,
    autoRotate: true
};

// parameters for colours
const terrainColor = {
    bottomColor: 0xffff00,
    brownGreenColor: 0x7abf89,
    darkerGreenColor: 0xafeb9b,
    topColor: 0xffffff,
    threshold1: 0.05,
    threshold2: 0.4,
    threshold3: 1.0,
    threshold4: 1.01,
    seaColor: 0x65afb9,
    sunColor: 0xFFA500,
    sunIntensity: 10
};

var skyColor = new THREE.Color(lightParams.skyColor);
const ambientLight = new THREE.AmbientLight(lightParams.skyColor, lightParams.ambientIntensity);
scene.add(ambientLight);
scene.fog = new THREE.FogExp2(lightParams.skyColor, lightParams.fogIntensity);

const directionalLight = new THREE.DirectionalLight(lightParams.skyColor, lightParams.directionIntensity);
directionalLight.castShadow = true;
directionalLight.position.x = 3;
directionalLight.position.y = 5;
scene.add(directionalLight);

var sky = new Sky();
sky.scale.setScalar(450000);
scene.add(sky);
sky.material.uniforms.mieCoefficient.value = 0.003;
sky.material.uniforms.mieDirectionalG.value = 0.7;
//console.log(sky.material.uniforms);
var sun = new THREE.Vector3;
var phi = THREE.MathUtils.degToRad(88);
var theta = THREE.MathUtils.degToRad(180);
sun.setFromSphericalCoords(1,phi,theta);
sky.material.uniforms.sunPosition.value.copy( sun );

//LoadBirdAttempt
var PlaneMesh;
var mtlLoader = new MTLLoader();
mtlLoader.setPath('./models/');
mtlLoader.load('Plane.mtl', function (materials) {
    materials.preload();
    var objLoader = new OBJLoader();
    objLoader.setMaterials(materials);
    objLoader.setPath('./models/');
    objLoader.load('Plane.obj', function (object) {
        PlaneMesh = object;
        var sca = new THREE.Matrix4();
        var tra = new THREE.Matrix4();
        var rot = new THREE.Matrix4();
        var combined = new THREE.Matrix4();

        sca.makeScale(.05,.05,.05);
        tra.makeTranslation (0,0,0);
        rot.makeRotationX(-90*Math.PI/180);
        rot.makeRotationY(180*Math.PI/180);
        combined.multiply(sca);
        combined.multiply(tra);
        combined.multiply(rot);
        object.applyMatrix4(combined);
        object.position.set(0,2,0);
        scene.add( object );

        object.traverse(c => {
            if (c.name == "VLJ_Plane") {
                c.material = applyShaderToBody();
            }
        });
    });
});

// plane shader
const p_vertexShader = `
#include <fog_pars_vertex>
varying vec3 vNormal;
varying vec3 vNormal1;
varying vec2 vUV;

void main() {
    #include <begin_vertex>
    #include <project_vertex>
    #include <fog_vertex>
    vec4 shiftedPosition = vec4(position.x, position.y, position.z, 1.0);

    gl_Position = projectionMatrix * modelViewMatrix * shiftedPosition;

    vNormal1 = normalize(normalMatrix * normal);
    vNormal = normalize(normalMatrix * normal);
    vUV = uv;
}
`;

const p_fragmentShader = `
#include <fog_pars_fragment>
uniform vec3 lightDirection;
uniform float lightIntensity;
uniform vec3 lightColor;
uniform vec3 ambientColor;
uniform float ambientIntensity;
uniform sampler2D texture1;
uniform float threshold1;
uniform float threshold2;
uniform vec3 specularColor;
uniform float specularIntensity;
uniform float shininess;
uniform mat4 projectionMatrixInverse;
uniform mat4 modelViewMatrixInverse;
uniform bool noisePattern;
uniform bool chunkPattern;

varying vec3 vNormal;
varying vec3 vNormal1;
varying vec2 vUV;

vec3 convertFragCoordToWorld(vec4 fragCoord) {
    vec4 ndc = vec4(
        fragCoord.x / gl_FragCoord.w * 2.0 - 1.0,
        fragCoord.y / gl_FragCoord.w * 2.0 - 1.0,
        fragCoord.z * 2.0 - 1.0,
        1.0
    );

    vec4 viewCoordinates = projectionMatrixInverse * ndc;
    vec4 worldCoordinates = modelViewMatrixInverse * viewCoordinates;

    return worldCoordinates.xyz;
}

void main() {
    float dotProduct = dot(-vNormal, normalize(lightDirection));
    float shading;

    float modifiedThreshold1 = threshold1;
    float modifiedThreshold2 = threshold2;

    if (chunkPattern) {
        vec2 chunkCoord = floor(gl_FragCoord.xy / 3.0);
        float checkerPattern = mod(chunkCoord.x + chunkCoord.y, 2.0);
        modifiedThreshold1 = threshold1 + (checkerPattern - 0.5) * 0.2;
        modifiedThreshold2 = threshold2 + (checkerPattern - 0.5) * 0.2;
    }

    if (noisePattern) {
        float noise = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        modifiedThreshold1 = threshold1 + noise * 0.1;
        modifiedThreshold2 = threshold2 + noise * 0.1;   
    }

    // shading
    if (dotProduct > modifiedThreshold1) { shading = 1.0; }
    else if (dotProduct > modifiedThreshold2) { shading = 0.5; }
    else { shading = 0.2; }

    // specular
    vec3 viewerDirection = normalize(cameraPosition - convertFragCoordToWorld(gl_FragCoord));
    vec3 reflectionDirection = reflect(lightDirection, -vNormal1);
    float specularDot = max(dot(viewerDirection, reflectionDirection), 0.0);
    float specularFactor = pow(specularDot, shininess);
    float specularLevel;

    float noise = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
    vec2 chunkCoord = floor(gl_FragCoord.xy / 3.0);
    float checkerPattern = mod(chunkCoord.x + chunkCoord.y, 2.0);

    if (specularFactor > 0.7) { specularLevel = 1.0; }
    else if (specularFactor > 0.5) { specularLevel = 0.5; }
    else if (specularFactor > 0.3) { specularLevel = 0.2; }
    else { specularLevel = 0.0; }

    if (noisePattern) {
        if (specularFactor > 0.7 + noise * 0.1 ) { specularLevel = 1.0; }
        else if (specularFactor > 0.5 + noise * 0.1 ) { specularLevel = 0.5; }
        else if (specularFactor > 0.3 + noise * 0.1 ) { specularLevel = 0.2; }
        else { specularLevel = 0.0; }
    }

    if (chunkPattern) {
        if (specularFactor > 0.7 + (checkerPattern - 0.5) * 0.2 ) { specularLevel = 1.0; }
        else if (specularFactor > 0.5 + (checkerPattern - 0.5) * 0.2 ) { specularLevel = 0.5; }
        else if (specularFactor > 0.3 + (checkerPattern - 0.5) * 0.2 ) { specularLevel = 0.2; }
        else { specularLevel = 0.0; }
    }

    vec3 specularLighting = specularColor * specularIntensity * specularLevel;
    vec3 ambientLighting = ambientColor * ambientIntensity;

    vec3 lighting = ambientLighting + lightColor * shading * lightIntensity + specularLighting;
    vec4 texColor = texture2D(texture1, vUV);

    vec3 white = vec3(1.0, 1.0, 1.0);
    vec3 lightenedColor = mix(texColor.rgb, white, 0.6);
    gl_FragColor = texColor * vec4(lightenedColor * lighting, texColor.a);
    #include <fog_fragment>
}
`;

const textureLoader = new THREE.TextureLoader();
const lightDirection = new THREE.Vector3();
directionalLight.target.getWorldPosition(lightDirection);
lightDirection.sub(directionalLight.position);
lightDirection.normalize();

const projectionMatrix = camera.projectionMatrix;
const modelViewMatrix = camera.modelViewMatrix;

const projectionMatrixInverse = new THREE.Matrix4();
projectionMatrixInverse.copy(projectionMatrix);
projectionMatrixInverse.invert();

const modelViewMatrixInverse = new THREE.Matrix4();
modelViewMatrixInverse.copy(modelViewMatrix);
modelViewMatrixInverse.invert();

const uniforms1 = {
    ...THREE.UniformsUtils.merge([THREE.UniformsLib['fog']]),
    lightDirection: { value: lightDirection },
    lightIntensity: { value: directionalLight.intensity },
    lightColor: { value: directionalLight.color },
    ambientColor: { value: ambientLight.color },
    ambientIntensity: { value: 0.8 },
    threshold1: { value: 0.5 },
    threshold2: { value: 0.2 },
    texture1: { type: "t", value: textureLoader.load('./models/CIRRUSTS19.JPG') },
    specularColor: { value: directionalLight.color },
    specularIntensity: { value: 5 },
    shininess: { value: 100 },
    projectionMatrixInverse: { value: projectionMatrixInverse },
    modelViewMatrixInverse: { value: modelViewMatrixInverse },
    noisePattern: { value: false },
    chunkPattern: { value: true }
}

const depthMaterial_body = new THREE.ShaderMaterial({
    fog: true,
    vertexShader: p_vertexShader,
    fragmentShader: p_fragmentShader,
    uniforms: uniforms1
});

function applyShaderToBody() { return depthMaterial_body; }

// change scene color
scene.background = new THREE.Color(lightParams.skyColor);

// skybox
const loader = new THREE.TextureLoader();
const skyTexture = loader.load('./images/skybox.jpg');
const skyTextureNight = loader.load('./images/skybox_night.jpg');
skyTexture.wrapS = THREE.RepeatWrapping;
skyTexture.wrapT = THREE.RepeatWrapping;
skyTextureNight.wrapS = THREE.RepeatWrapping;
skyTextureNight.wrapT = THREE.RepeatWrapping;


const uniforms = {
    time: { type: 'float', value: 0 },
    skyTexture: { value: skyTexture },
    tintColor: { value: new THREE.Color(lightParams.skyColor) },
    blendingFactor: { value: 0.5 }
};

// Vertex shader: pass through UVs
const vertexShader = `
varying vec2 vUv;

void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

// Fragment shader: combine the texture and tint color using blending
const fragmentShader = `
uniform sampler2D skyTexture;
uniform vec3 tintColor;
uniform float time;
varying vec2 vUv;

void main() {
    float scrollingSpeed = 0.001;
    float u = mod(vUv.x + time * scrollingSpeed, 1.0);
    vec2 scrolledUV = vec2(u, vUv.y);

    vec4 textureColor = texture2D(skyTexture, scrolledUV);
    
    float mixFactor = 0.6;
    vec3 blendedColor = mix(textureColor.rgb, tintColor, mixFactor);

    gl_FragColor = vec4(blendedColor, textureColor.a);
}
`;

const material = new THREE.ShaderMaterial({
    vertexShader: vertexShader,
    fragmentShader: fragmentShader,
    uniforms: uniforms
});

// sphere as skydome
const skyDomeGeometry = new THREE.SphereGeometry(500, 60, 40);
const skyDomeMesh = new THREE.Mesh(skyDomeGeometry, material);
scene.add(skyDomeMesh);
skyDomeGeometry.scale(-1, 1, 1); // dome invert to see texture on the inside


window.addEventListener('resize', onWindowResize, false);
function onWindowResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    render();
}

// noise variables
const noiseParams = {
    noiseFrequency: 0.5,
    noiseAmplitude: 2.8,
    noiseOctaves: 2,
    noiseLacunarity: 8,
    noisePersistence: 0.18,
    noiseSize: 1,
    // smoothing / falloff (if we just wanted an island)
    falloffCenterX: 0,
    falloffCenterY: 0,
    falloffRadius: 3.9,
    falloffIntensity: 0.5,
    // try clamping Z
    minZ: 0,
    drawPath: false,
    resolution: 500
};

// parameters to change terrain below specified Z
const minZParams = {
    noiseFrequency: 1,
    noiseAmplitude: 0.1,
    noiseOctaves: 2,
    noiseLacunarity: 5,
    noisePersistence: 0.2,
    waterOffset: 0.02,
    radiusOffset: 0.5
}

// noise geo set up
var baseMeshSub = noiseParams.resolution;
const noiseGeometry = new THREE.PlaneGeometry(10, 10, baseMeshSub, baseMeshSub);
const positions = noiseGeometry.attributes.position.array;

// water shader
const waterVertex = `
#include <fog_pars_vertex>

varying vec2 vUv;
uniform float time;
const float speed = 1.0; // Adjust the speed of the waves

void main() {
    #include <begin_vertex>
    #include <project_vertex>
    #include <fog_vertex>
    vUv = uv;
    // Calculate wave animation based on time and UV coordinates
    float wave = sin(position.x * 10.0 + time * speed) * 0.005 + sin(position.y * 10.0 + time * speed) * 0.005;
    vec3 newPosition = position + vec3(0.0, 0.0, wave);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(newPosition, 1.0);
}
`;

// Fragment shader code
const waterFragment = `
    #include <fog_pars_fragment>
    varying vec2 vUv;
    uniform float time;
    uniform vec3 skyColor; // Add a uniform for the sky color
    uniform vec3 baseColor;

    void main() {
        // Define a static blue color with transparency
        float alpha = 0.5; // Transparency level (adjust as needed)

        float blendFactor = 0.2;
        vec3 mixedColor = mix(baseColor, skyColor, blendFactor);

        gl_FragColor = vec4(mixedColor, alpha);
        #include <fog_fragment>
    }
`;

// water set up
const waterMeshSub = 100;
const waterGeometry = new THREE.PlaneGeometry(100, 100, waterMeshSub);
const waterMaterial = new THREE.ShaderMaterial({
    fog: true,
    vertexShader: waterVertex,
    fragmentShader: waterFragment,
    transparent: true,
    blending: THREE.NormalBlending,
    uniforms: {
        ...THREE.UniformsUtils.merge([THREE.UniformsLib['fog']]),
        time: { value: 0.0 },
        skyColor: { value: new THREE.Color(lightParams.skyColor) },
        baseColor: { value: new THREE.Color(terrainColor.seaColor) }
    }
});
var waterMesh;

// Create the reflector
const reflectorGeometry = new THREE.PlaneGeometry(100, 100, waterMeshSub, waterMeshSub);
const reflector = new Reflector(reflectorGeometry, {
    clipBias: 0.003,
    textureWidth: window.innerWidth * window.devicePixelRatio,
    textureHeight: window.innerHeight * window.devicePixelRatio,
    // material: waterMaterial,
});

// water
function addWater() {
    waterMesh = new THREE.Mesh(waterGeometry,waterMaterial);
    waterMesh.receiveShadow = true;
    scene.add(waterMesh);
    waterMesh.rotation.x = -Math.PI / 2;
    waterMesh.position.y = noiseParams.minZ + minZParams.waterOffset;
    reflector.rotation.x = -Math.PI / 2;
    reflector.position.y = noiseParams.minZ + minZParams.waterOffset - 0.01;
    scene.add(reflector);
}

function updateWaterPos() {
    waterMesh.position.y = noiseParams.minZ + minZParams.waterOffset;
    reflector.position.y = noiseParams.minZ + minZParams.waterOffset - 0.01;
}

// generate noise function
function generateNoise() {
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i] * noiseParams.noiseSize;
        const y = positions[i + 1] * noiseParams.noiseSize;
        let noise = 0;
        let frequency = noiseParams.noiseFrequency;
        let amplitude = noiseParams.noiseAmplitude;

        // calculate falloff factor based on distance from falloff center
        const distanceSq = (x - noiseParams.falloffCenterX) ** 2 + (y - noiseParams.falloffCenterY) ** 2;
        const falloffFactor = Math.max(0, 1 - (distanceSq / (noiseParams.falloffRadius ** 2)));

        // fractal noise generation
        for (let octave = 0; octave < noiseParams.noiseOctaves; octave++) {
            noise += simplex.noise3d(x * frequency, y * frequency, 0) * amplitude;
            frequency *= noiseParams.noiseLacunarity;
            amplitude *= noiseParams.noisePersistence;
        }

        // apply falloff effect
        noise *= falloffFactor * noiseParams.falloffIntensity;
        noise = Math.max(noise, noiseParams.minZ);
        positions[i + 2] = noise;
    }
    noiseGeometry.attributes.position.needsUpdate = true; // Update the geometry
}

function makeUnEven() {
    for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i];
        const y = positions[i + 1];
        const distanceSq = (x - noiseParams.falloffCenterX) ** 2 + (y - noiseParams.falloffCenterY) ** 2;

        if (positions[i + 2] <= 0 && distanceSq <= (noiseParams.falloffRadius + minZParams.radiusOffset) ** 2) {
            let noise = 0;
            let frequency = minZParams.noiseFrequency;
            let amplitude = minZParams.noiseAmplitude;

            for (let octave = 0; octave < minZParams.noiseOctaves; octave++) {
                noise += simplex.noise3d(x * frequency, y * frequency, 0) * amplitude;
                frequency *= minZParams.noiseLacunarity;
                amplitude *= minZParams.noisePersistence;
            }
            positions[i + 2] = noise + noiseParams.minZ + 0.01;
        }
    }
    noiseGeometry.attributes.position.needsUpdate = true;
}

// initial generation
generateNoise();
makeUnEven();
generateColor();
addWater();

// called when updating
function doTerrainStuff() {
    generateNoise();
    makeUnEven();
    generateColor();
    updateWaterPos();
    generateTrees();
    placeRocks();
    doSunStuff();
    updatePoints();
    if (enableDrawPath) updatePath();
}

// calc height then apply color
function generateColor() {
    const colors = [];
    for (let i = 0; i < positions.length; i += 3) {
        const height = positions[i + 2];
        const color = getColorForHeight(height);
        colors.push(color.r, color.g, color.b);
    }

    // Set the colors to the geometry
    noiseGeometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
}


const noiseMaterial = new THREE.MeshLambertMaterial({
    // wireframe: true,
    flatShading: true,
    color: 0xffffff,
    vertexColors: true
});

noiseGeometry.computeVertexNormals();
const noiseMesh = new THREE.Mesh(noiseGeometry, noiseMaterial);
noiseMesh.receiveShadow = true;
noiseMesh.castShadow = true;
scene.add(noiseMesh);
noiseMesh.rotation.x = -Math.PI / 2;

function getColorForHeight(height) {

    let bottomColor = new THREE.Color(terrainColor.bottomColor);
    let brownGreenColor = new THREE.Color(terrainColor.brownGreenColor);
    let darkerGreenColor = new THREE.Color(terrainColor.darkerGreenColor);
    let topColor = new THREE.Color(terrainColor.topColor);

    let yellowThreshold = terrainColor.threshold1;
    let brownGreenThreshold = terrainColor.threshold2;
    let darkerGreenThreshold = terrainColor.threshold3;
    let whiteThreshold = terrainColor.threshold4;

    if (height <= yellowThreshold) { return addRandomness(bottomColor); }
    else if (height <= brownGreenThreshold) { return addRandomness(brownGreenColor); }
    else if (height <= darkerGreenThreshold) { return addRandomness(darkerGreenColor); }
    else if (height <= whiteThreshold) { return topColor; }
    else { return topColor; }
}

function addRandomness(color) {
    const maxDeviation = 0.15;
    const rDeviation = Math.random() * maxDeviation * 1.5 - maxDeviation;
    const gDeviation = Math.random() * maxDeviation * 1.5 - maxDeviation;
    const bDeviation = Math.random() * maxDeviation * 1.5 - maxDeviation;

    const finalColor = new THREE.Color(
        Math.min(Math.max(color.r + rDeviation, 0), 1),
        Math.min(Math.max(color.g + gDeviation, 0), 1),
        Math.min(Math.max(color.b + bDeviation, 0), 1)
    );

    return finalColor;
}

noiseGeometry.colorsNeedUpdate = true;

// grab verts within certain height range
function getVerticesWithinHeight(mesh, minHeight, maxHeight) {
    const vertices = mesh.geometry.attributes.position.array;
    const result = [];

    for (let i = 0; i < vertices.length; i += 3) {
        const height = vertices[i + 2]; // z is the height, sorry but I shoulda started coding it the proper way
        if (height >= minHeight && height <= maxHeight) {
            result.push(new THREE.Vector3(vertices[i], vertices[i + 1], vertices[i + 2]));
        }
    }
    return result;
}

// first pass remove verts within a certain distance
function removeCloseVertices(vertices, minDistance) {
    const filteredVertices = [];
    for (let i = 0; i < vertices.length; i++) {
        let isClose = false;
        for (let j = i + 1; j < vertices.length; j++) {
            const distanceSq = vertices[i].distanceToSquared(vertices[j]);
            if (distanceSq < minDistance ** 2) {
                isClose = true;
                break;
            }
        }
        if (!isClose) {
            filteredVertices.push(vertices[i]);
        }
    }
    return filteredVertices;
}

// tree params
const treeParams = {
    minHeight: 0.1,
    maxHeight: 0.3,
    density: 1.01,
    segments: 3
}

function generateTrees() {

    var toRemove;
    var toRemove2;

    scene.traverse((object) => {
        if (object.isInstancedMesh && object.name === 'treeInstancedMesh') {
            toRemove = object
            object.geometry.dispose();
            object.material.dispose();
        }
        if (object.isInstancedMesh && object.name === 'stumpInstancedMesh') {
            toRemove2 = object
            object.geometry.dispose();
            object.material.dispose();
        }
    });

    scene.remove(toRemove);
    scene.remove(toRemove2);

    // quick tree group set up
    const minHeight = treeParams.minHeight;
    const maxHeight = treeParams.maxHeight;
    const verticesWithinHeight = getVerticesWithinHeight(noiseMesh, minHeight, maxHeight);
    // console.log(verticesWithinHeight.length);

    const minDistance = 5 - Math.log(treeParams.density*142); // Adjust the minimum distance threshold as needed
    const filteredVertices = removeCloseVertices(verticesWithinHeight, minDistance);
    // console.log(filteredVertices.length);

    const cubeGeo = new THREE.ConeGeometry(0.05, 0.07, 4);
    const cubeMat = new THREE.MeshLambertMaterial({
        // color: 0x1a6634,
        transparent: true,
        opacity: 0.9,
        flatShading: true,
    });

    const cylnGeo = new THREE.CylinderGeometry(0.01, 0.02, treeParams.segments / 35, 8);
    const cylnMat = new THREE.MeshLambertMaterial({
        color: 0xbdaf8e,
        transparent: true,
        opacity: 0.9,
        flatShading: true,
    });

    const treeInstancedMesh = new THREE.InstancedMesh(cubeGeo, cubeMat, filteredVertices.length*treeParams.segments)
    treeInstancedMesh.name = 'treeInstancedMesh';

    const stumpInstancedMesh = new THREE.InstancedMesh(cylnGeo, cylnMat, filteredVertices.length)
    stumpInstancedMesh.name = 'stumpInstancedMesh';

    const tempMatrix = new THREE.Matrix4();

    const colors = [];
    const scales = [];

    for (let i = 0; i < filteredVertices.length; i++) {
        const randomRed = Math.random() * 0.5;
        const randomBlue = Math.random() * 0.5;
        const randomGreen = 0.5 + Math.random() * 0.5;
        const color = new THREE.Color(randomRed, randomGreen, randomBlue);
        colors.push(color);

        const scale = Math.random() + 0.7;
        scales.push(scale);

        var verticies = [];
        const vertex = filteredVertices[i].clone();
        vertex.x += Math.random() * 0.02 - 0.01;

        for (let j = 0; j < treeParams.segments; j++) {
            verticies.push(vertex.clone());
            verticies[j].z += 0.03*(j+1);

            const rotationX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
            const rotationY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.random() * Math.PI * 2);
            const rotation = new THREE.Quaternion().multiplyQuaternions(rotationX, rotationY);

            tempMatrix.compose(verticies[j], rotation, new THREE.Vector3(scale/1.5, scale/1.5, 1/1.5));
            treeInstancedMesh.setMatrixAt(filteredVertices.length*j + i, tempMatrix);
            stumpInstancedMesh.setMatrixAt(filteredVertices.length*j + i, tempMatrix);
            treeInstancedMesh.setColorAt(filteredVertices.length*j + i, colors[i]);
        }
    }

    treeInstancedMesh.instanceMatrix.needsUpdate = true;
    treeInstancedMesh.instanceColor.needsUpdate = true;

    scene.add(treeInstancedMesh);
    treeInstancedMesh.castShadow = true;

    scene.add(stumpInstancedMesh);

    treeInstancedMesh.rotation.x -= Math.PI / 2;
    stumpInstancedMesh.rotation.x -= Math.PI / 2;
}

const rockParams = {
    minHeight: 0.05,
    maxHeight: 0.1,
    density: 0.98,
    scaleFactor: 0.5
}

function placeRocks(){
    //remove old rocks
    var toRemove;
    scene.traverse((object) => {
        if (object.isInstancedMesh && object.name === 'rockInstancedMesh') {
            toRemove = object
            object.geometry.dispose();
            object.material.dispose();
        }
    });
    scene.remove(toRemove);
    //get verticies
    const minHeight = rockParams.minHeight;
    const maxHeight = rockParams.maxHeight;
    const verticesWithinHeight = getVerticesWithinHeight(noiseMesh, minHeight, maxHeight);
    //Reverse verticies array so the filtered verticies of rocks are different to the filtered verticies of trees
    verticesWithinHeight.reverse();
    //remove close vercities
    const minDistance = 5 - Math.log(rockParams.density*140.5);
    const filteredVertices = removeCloseVertices(verticesWithinHeight, minDistance);
    //Instantiate instance mesh
    const rockGeometry = new THREE.TetrahedronGeometry(0.04,2);
    const rockMaterial = new THREE.MeshLambertMaterial({
        flatShading: true,
    });
    const rockInstancedMesh = new THREE.InstancedMesh(rockGeometry, rockMaterial, filteredVertices.length)
    rockInstancedMesh.name = 'rockInstancedMesh';
    //Change colour, rotation, size and position
    const tempMatrix = new THREE.Matrix4();
    for (let i = 0; i < filteredVertices.length; i++) {
        //Rock colour
        const rand = Math.random();
        const colour = new THREE.Color(rand + 0.04,rand,rand);
        //Rock Rotation
        const rotationX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
        const rotationY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.random() * Math.PI * 2);
        const rotation = new THREE.Quaternion().multiplyQuaternions(rotationX, rotationY);
        //Rock scale
        const scaleFactor = (1-rockParams.scaleFactor);
        const scale = new THREE.Vector3(1 - (Math.random()*scaleFactor), 1- (Math.random()*scaleFactor), 1- (Math.random()*scaleFactor))
        //Rock instantiation
        tempMatrix.compose(filteredVertices[i], rotation, scale);
        rockInstancedMesh.setMatrixAt(i, tempMatrix);
        rockInstancedMesh.setColorAt(i, colour);
    }
    //Add to scene
    rockInstancedMesh.instanceMatrix.needsUpdate = true;
    rockInstancedMesh.instanceColor.needsUpdate = true;
    scene.add(rockInstancedMesh);
    rockInstancedMesh.castShadow = true;
    rockInstancedMesh.rotation.x -= Math.PI / 2;
}

// test path
var pathGroup = new THREE.Group();

function generatePath() {

    function filterVerticesByHeight(vertices, minHeight, maxHeight) {
        return vertices.filter(vertex => vertex.z >= minHeight && vertex.z <= maxHeight);
    }

    function chooseRandomVertex(vertices) {
        const randomIndex = Math.floor(Math.random() * vertices.length);
        return vertices[randomIndex];
    }

    const minHeight = 0.05;
    const maxHeight = 0.3;
    const thresholdDistance = 1;

    function convertArrayToVertices(array) {
        const vertices = [];
        for (let i = 0; i < array.length; i += 3) {
            vertices.push(new THREE.Vector3(array[i], array[i + 1], array[i + 2]));
        }
        return vertices;
    }

    const verticesArray = noiseMesh.geometry.attributes.position.array;
    const vertices = convertArrayToVertices(verticesArray);
    const filteredVertices = filterVerticesByHeight(vertices, minHeight, maxHeight);

    if (filteredVertices.length > 1) {
        const numIterations = 70;
        const maxDistance = 0.06;
        const pathVertices = [];
        const chosenVertices = [];

        let currentVertex = chooseRandomVertex(filteredVertices);
        pathVertices.push(currentVertex);

        for (let i = 0; i < numIterations; i++) {
            const availableVertices = filteredVertices.filter(vertex => vertex.distanceTo(currentVertex) <= maxDistance);
            const filteredAvailableVertices = availableVertices.filter(vertex => !chosenVertices.includes(vertex));

            let nextVertex = chooseRandomVertex(filteredAvailableVertices);

            if (pathVertices.length > 1) {
                const prevVertex = pathVertices[pathVertices.length - 2];
                const angleThreshold = Math.PI / 10;
                const angle = currentVertex.angleTo(prevVertex);
                if (angle > angleThreshold) { nextVertex = null; }
            }

            if (!nextVertex) break;
            pathVertices.push(nextVertex);
            chosenVertices.push(nextVertex);
            currentVertex = nextVertex;
        }

        if (pathVertices.length >= 40) {
            const thresholdDistance = 0.1;
            const isLooping = pathVertices[0].distanceToSquared(pathVertices[pathVertices.length - 1]) < thresholdDistance * thresholdDistance;
        
            if (!isLooping) {
                const simplifiedPathVertices = [];
                simplifiedPathVertices.push(pathVertices[0]);
        
                for (let i = 1; i < pathVertices.length; i++) {
                    const prevVertex = simplifiedPathVertices[simplifiedPathVertices.length - 1];
                    const currentVertex = pathVertices[i];
                    const distance = prevVertex.distanceTo(currentVertex);
        
                    if (distance > thresholdDistance) {
                        simplifiedPathVertices.push(currentVertex);
                    }
                }
        
                // use cubic interpolation (didn't really help lol)
                const spline = new THREE.CatmullRomCurve3(simplifiedPathVertices);
        
                if (simplifiedPathVertices.length >= 4) {
                    const pathTubeGeometry = new THREE.TubeGeometry(spline, simplifiedPathVertices.length * 5, 0.01, 8, false);
                    const pathMaterial = new THREE.MeshBasicMaterial({
                        color: 0xb8b67d,
                        transparent: true,
                        opacity: 1
                    });
                    const pathMesh = new THREE.Mesh(pathTubeGeometry, pathMaterial);
                    pathGroup.add(pathMesh);
                }
            }
        }
    }
}

function drawPath() {
    for (var i = 0; i < 50; i++) {
        generatePath();
    }
    pathGroup.rotation.x = -Math.PI / 2;
    pathGroup.position.y = -0.002;
    scene.add(pathGroup);
}

function updatePath() {
    pathGroup.children.forEach(child => {
        if (child.geometry) {
            child.geometry.dispose();
        }
        if (child.material) {
            child.material.dispose();
        }
    });
    pathGroup.clear();
    if (enableDrawPath) drawPath();
}

if (enableDrawPath) drawPath();


generateTrees();
placeRocks();

//Sun Shader Test
// water shader
const sunVertex = `
varying vec3 vUv;
varying vec3 v_Norm;
void main() {
    vUv = position;
    vec4 ViewPosition=modelViewMatrix*vec4(position.x, position.y, position.z,1.0);
    gl_Position=projectionMatrix*ViewPosition;
    v_Norm = normal;
}
`;

// Fragment shader code
const sunFragment = `
varying vec3 vUv;
varying vec3 v_Norm;
uniform float time;
uniform float bloomLight;
uniform float timeOfDay;

    void main() {
        vec3 colorA = vec3(255./255., 127./255., 80./255.);
        float bonus = (sin(time)+1.5)/2.;
        if (bloomLight >= 3.0) {
            bonus = 1.;
        }
        float test = timeOfDay*(vUv.y+1.+bonus);
        vec3 temp = (vec3(test, test*test, test*test*test*test)*bloomLight);
        gl_FragColor = vec4(temp, 1.0);
    }
`;

var material_sun = new THREE.ShaderMaterial({
    vertexShader: sunVertex,
    fragmentShader: sunFragment,
    uniforms: {
        time: { value: 0.0 },
        bloomLight: { value: 25.},
        timeOfDay: { value: 0.25 } // day time 0.24 night (bluish glow around 0.7)
    }
});

var geometry_sun = new THREE.SphereGeometry(.5, 32, 16);
var sunMesh = new THREE.Mesh(geometry_sun, material_sun);
sunMesh.material.emissive = new THREE.Color(terrainColor.sunColor);
sunMesh.material.emissiveIntensity = terrainColor.sunIntensity;
var valueforUse;
const light = new THREE.PointLight( lightParams.skyColor, 15, 100 );

function doSunStuff() {
    valueforUse = noiseParams.falloffRadius;
    if (valueforUse >= 5) {
        valueforUse = 5;
    }
    sunMesh.position.set(valueforUse+noiseParams.falloffCenterX,3,(-valueforUse/10)-noiseParams.falloffCenterY);
    sunMesh.rotation.y = (0);
    sunMesh.material.toneMapped = false;
    light.position.set(sunMesh.position.x, sunMesh.position.y, sunMesh.position.z);
    directionalLight.position.set(sunMesh.position.x, sunMesh.position.y, sunMesh.position.z);
}

doSunStuff();
scene.add( light );
scene.add(sunMesh);

//Player Movement
var clock = new THREE.Clock();
var speed = 0.25;
var moveLeft = false;
var moveRight = false;
var moveUp = false;
var moveDown = false;
var dash = false;
var bird = false;
var barrel = false;
var sunLeft = false;
var sunRight = false;
var material_player = new THREE.MeshPhongMaterial();
material_player.shininess=100;
material_player.transparent = true;
material_player.opacity = 0.0;
material_player.color = new THREE.Color(1,0,0);
var geometry_player = new THREE.BoxGeometry(.01,.01,.01,1,1,1,1);

var PlayerMesh = new THREE.Mesh(geometry_player, material_player);
PlayerMesh.position.x=0;
PlayerMesh.position.y=2;
scene.add(PlayerMesh);
var Update = function() {
    var Delta = clock.getDelta();
    if (sunLeft) {
    sunMesh.translateZ(-0.15*20*Delta);
    sunMesh.rotation.y += (0.029/valueforUse/2*Math.PI)*Delta*70;
    directionalLight.position.set(sunMesh.position.x, sunMesh.position.y, sunMesh.position.z);
    light.position.set(sunMesh.position.x, sunMesh.position.y, sunMesh.position.z);
    }
    if (sunRight) {
        sunMesh.translateZ(0.15*20*Delta);
        sunMesh.rotation.y -= (0.029/valueforUse/2*Math.PI)*Delta*70;
        directionalLight.position.set(sunMesh.position.x, sunMesh.position.y, sunMesh.position.z);
        light.position.set(sunMesh.position.x, sunMesh.position.y, sunMesh.position.z);
    }
    if (PlaneMesh) {
        if (PlaneMesh) {
            PlayerMesh.add(PlaneMesh);
        }
    if (bird) {
        
    camera.lookAt(PlayerMesh.position);
    PlayerMesh.translateZ(-speed*Delta);
    if (barrel) {
        //if (PlayerMesh.rotation.y)
            if (PlaneMesh.rotation.y > -6.25) {
                PlaneMesh.rotation.y -= Math.PI/(0.2)/2*Delta;
            }
            else {
                PlaneMesh.rotation.y = 0;
                barrel = false;
            }
        console.log(PlaneMesh.rotation.y);
    }
    else {
    if (dash) {
        speed = 0.7;
    }
    else {
        speed = 0.5;
    }
    //bird2.translateZ(-speed*Delta);
    if (moveLeft) {
        if (PlaneMesh.rotation.y > 0) {
            //PlayerMesh.rotation.y +=Math.PI/(4-speed)/2*Delta;
            PlaneMesh.rotation.y -= Math.PI/(1)/2*Delta;
        } 
        else {
        PlayerMesh.translateX(-speed*Delta);
        PlayerMesh.rotation.y +=Math.PI/(2-speed)/2*Delta;
        if (PlaneMesh.rotation.y > -0.8) {
            PlaneMesh.rotation.y -= Math.PI/(2-speed)/2*Delta;
        }
    }
    }
    if (moveRight) {
        if (PlaneMesh.rotation.y < 0) {
            PlaneMesh.rotation.y += Math.PI/(1)/2*Delta;
        }
        else {
        PlayerMesh.translateX(speed*Delta);
        PlayerMesh.rotation.y -=Math.PI/(2-speed)/2*Delta;
        if (PlaneMesh.rotation.y < 0.8) {
            PlaneMesh.rotation.y += Math.PI/(2-speed)/2*Delta;
        }
    }
    }
    if (moveUp) {
        if (PlaneMesh.rotation.x < -90*Math.PI/180) {
            PlaneMesh.rotation.x += Math.PI/(1)/2*Delta;
        }
        else {
            PlayerMesh.translateY(speed*Delta);
            if (PlaneMesh.rotation.x < -1) {
                PlaneMesh.rotation.x += Math.PI/(1-speed)/2*Delta;
            }
        }
    }
    if (moveDown) {
        if (PlaneMesh.rotation.x > -90*Math.PI/180) {
            PlaneMesh.rotation.x -= Math.PI/(1)/2*Delta;
        }
        else {
        PlayerMesh.translateY(-speed*Delta);
        if (PlaneMesh.rotation.x > -2.5) {
            PlaneMesh.rotation.x -= Math.PI/(1-speed)/2*Delta;
        }
    }
    }
    if (!moveUp && ! moveDown) {
        if (PlaneMesh.rotation.x < -90*Math.PI/180) {
            PlayerMesh.translateY(-speed/2*Delta);
            PlaneMesh.rotation.x += Math.PI/(4-speed)/2*Delta;
            if (PlaneMesh.rotation.x + 90*Math.PI/180 > 0.01) {
                PlaneMesh.rotation.x = -90*Math.PI/180;
            }
        }
        else if (PlaneMesh.rotation.x > -90*Math.PI/180) {
            PlayerMesh.translateY(speed/2*Delta);
            PlaneMesh.rotation.x -= Math.PI/(4-speed)/2*Delta;
            if (PlaneMesh.rotation.x + 90*Math.PI/180 < 0.01) {
                PlaneMesh.rotation.x = -90*Math.PI/180;
            }
        }
    }
    if (!moveLeft && !moveRight) {
        if (PlaneMesh.rotation.y > 0) {
            PlayerMesh.translateX(-speed/2*Delta);
        PlayerMesh.rotation.y -=Math.PI/(2-speed)/2*Delta;
            PlaneMesh.rotation.y -= Math.PI/(3-speed)/2*Delta;
            if (PlaneMesh.rotation.y < 0.01) {
                PlaneMesh.rotation.y = 0;
            }
        }
        else if (PlaneMesh.rotation.y < 0) {
            PlayerMesh.translateX(speed/2*Delta);
            PlayerMesh.rotation.y +=Math.PI/(2-speed)/2*Delta;
            PlaneMesh.rotation.y += Math.PI/(3-speed)/2*Delta;
            if (PlaneMesh.rotation.y > -0.01) {
                PlaneMesh.rotation.y = 0;
            }
        }
        }
    }
    }
}
    requestAnimationFrame(Update);
}
requestAnimationFrame(Update);
var OnKeyDown = function(event) {
    switch (event.keyCode) {
      case 37:
      case 65:
        moveLeft = true;
        break;
      case 39:
      case 68:
        moveRight = true;
        break;
      case 87:
      case 38:
        moveUp = true;
        break;
      case 83:
      case 40:
        moveDown = true;
        break;     
    case 16:
        dash = true;    
        break;
    case 32:
        bird = !bird;
        if (PlayerMesh) {
            if (bird) {
                lightParams.autoRotate = false;
                PlaneMesh.rotation.x = -90*Math.PI/180;
                PlaneMesh.rotation.y = 0;
                PlaneMesh.rotation.z = 180*Math.PI/180;
                //PlayerMesh.position.set(0,2,0);
                PlaneMesh.position.set(0,0,0);
                PlayerMesh.add(camera);
                camera.position.set(0,0.2,0.2);
            }
            if (!bird) {
                lightParams.autoRotate = true;
                PlayerMesh.remove(camera);
                camera.position.set(0,2,3);                
            }
        }  
        break;
    case 81: 
        barrel = true;
        break;
    case 74:
        sunLeft = true;
        break;
    case 76:
        sunRight = true;
    }
  }
  var OnKeyUp = function(event) {
    switch (event.keyCode) {
        case 37:
        case 65:
            moveLeft = false;
            break;  
        case 39:
        case 68:
            moveRight = false;
            break;
        case 87:
        case 38:
            moveUp = false;
            break;
        case 83:
        case 40:
            moveDown = false;
            break;
            case 16: 
            dash = false;
        case 74:
            sunLeft = false;
            break;
        case 76:
            sunRight = false;
            break;       
    }
  }

  const bloomParams = {
    strength: .3,
    radius: .4,
    sunBloom: true
};


const gui = new GUI();
gui.close();
if (gui.__ul) gui.__ul.classList.add('closed');
gui.domElement.querySelector('.main')?.classList.add('closed');
const lights = gui.addFolder('Light');
const mountains = gui.addFolder('Mountains');
const islands = gui.addFolder('Island');
const lands = gui.addFolder('Land');
const trees = gui.addFolder('Trees');
const rocks = gui.addFolder('Rocks');
const bloom = gui.addFolder('Bloom');
const colorControl = gui.addFolder('Colour Control');


lights.addColor(lightParams, 'skyColor').name('Colour').onChange((value) => {
        const newColor = new THREE.Color(value);
        skyColor.set(newColor);
        scene.background.set(newColor);
        scene.fog.color.set(newColor);
        directionalLight.color.set(newColor);
        ambientLight.color.set(newColor);
        skyDomeMesh.material.uniforms.tintColor.value.copy(newColor);
        skyDomeMesh.material.uniforms.tintColor.needsUpdate = true;
});
lights.add(lightParams, 'directionIntensity', 0, 2).name('Intensity').onChange((value) => {
        directionalLight.intensity = value;
});
lights.add(lightParams, 'ambientIntensity', 0, 1).name('Ambience').onChange((value) => {
    ambientLight.intensity = value;
});

mountains.add(noiseParams, 'noiseFrequency', 0.1, 1).name('Distribution').onChange(doTerrainStuff);
mountains.add(noiseParams, 'noiseAmplitude', 0, 10).name('Height').onChange(doTerrainStuff);
mountains.add(noiseParams, 'noiseOctaves', 1, 10).name('Bumpiness').step(1).onChange(doTerrainStuff);
mountains.add(noiseParams, 'noiseLacunarity', 1, 20).name('Complexity').onChange(doTerrainStuff);
// mountains.add(noiseParams, 'noisePersistence', 0, 1).name('Persistence').onChange(doTerrainStuff);

islands.add(noiseParams, 'noiseSize', 0.1, 2).name('Scale').onChange(doTerrainStuff);
islands.add(noiseParams, 'falloffCenterX', -10, 10).name('Shift Horizontal').onChange(doTerrainStuff);
islands.add(noiseParams, 'falloffCenterY', -10, 10).name('Shift Vertical').onChange(doTerrainStuff);
islands.add(noiseParams, 'falloffRadius', 1, 10).name('Area').onChange(doTerrainStuff);
islands.add(noiseParams, 'falloffIntensity', 0, 1).name('High Point').onChange(doTerrainStuff);
islands.add(noiseParams, 'drawPath').name("Draw Paths").onChange((value) => {
    noiseParams.drawPath = value;
    enableDrawPath = noiseParams.drawPath;
    updatePath();
});


// lands.add(noiseParams, 'minZ', -1, 1).name("Land Height").onChange(doTerrainStuff); // this just makes it look bad
lands.add(minZParams, 'noiseFrequency', 0, 2).name('Concentration').onChange(doTerrainStuff);
lands.add(minZParams, 'noiseAmplitude', 0, 0.2).name('Height').onChange(doTerrainStuff);
lands.add(minZParams, 'noiseOctaves', 1, 10).name('Bumpiness').step(1).onChange(doTerrainStuff);
// lands.add(minZParams, 'noiseLacunarity', 1, 20).name('Min Lacunarity').onChange(doTerrainStuff);
lands.add(minZParams, 'noisePersistence', 0, 1).name('Sharpness').onChange(doTerrainStuff);
lands.add(minZParams, 'waterOffset', -1, 1).name('Water Height').onChange(doTerrainStuff);
lands.add(minZParams, 'radiusOffset', 0, 5).name('Area').onChange(doTerrainStuff);

trees.add(treeParams, 'minHeight', 0, 0.2).name('Spawn Min Ht').onChange(doTerrainStuff);
trees.add(treeParams, 'maxHeight', 0, 2).name('Spawn Max Ht').onChange(doTerrainStuff);
trees.add(treeParams, 'density', 0.9, 1.02).name('Tree Density').onChange(doTerrainStuff);
trees.add(treeParams, 'segments', 1, 5).name('Tree Seg Num').step(1).onChange(doTerrainStuff);

rocks.add(rockParams, 'minHeight', 0, 0.2).name('Rock Min Ht').onChange(doTerrainStuff);
rocks.add(rockParams, 'maxHeight', 0, 2).name('Rock Max Ht').onChange(doTerrainStuff);
rocks.add(rockParams, 'density', 0.95, 1.02).name('Rock Density').onChange(doTerrainStuff);
rocks.add(rockParams, 'scaleFactor',0,1).name('Scale Factor').onChange(doTerrainStuff);

colorControl.addColor(terrainColor, 'bottomColor').name("Base").onChange(generateColor);
colorControl.add(terrainColor, 'threshold1', 0, 0.5).name("Base Height").onChange(generateColor);
colorControl.addColor(terrainColor, 'brownGreenColor').name("Layer 1").onChange(generateColor);
colorControl.add(terrainColor, 'threshold2', 0.4, 0.6).name("Layer 1 Height").onChange(generateColor);
colorControl.addColor(terrainColor, 'darkerGreenColor').name("Layer 2").onChange(generateColor);
colorControl.add(terrainColor, 'threshold3', 0.5, 0.8).name("Layer 2 Height").onChange(generateColor);
colorControl.addColor(terrainColor, 'topColor').name("Top").onChange(generateColor);
colorControl.add(terrainColor, 'threshold4', 0.8, 1.0).name("Top Height").onChange(generateColor);
colorControl.addColor(terrainColor, 'seaColor').name("Sea Colour").onChange((value) => {
    const newColor = new THREE.Color(value);
    waterMaterial.uniforms.baseColor.value.copy(newColor);
    waterMaterial.uniforms.baseColor.needsUpdate = true;
});

bloom.add(bloomParams, 'sunBloom').name('Sun Bloom').onChange((value) => {
    lightParams.sunBloom = value;
    if (lightParams.sunBloom) {
        sunMesh.material.uniforms.bloomLight.value = 25.0;
    }
    else {
        sunMesh.material.uniforms.bloomLight.value = 1.5;
    }
});
bloom.add(bloomParams, 'strength', 0, 2).name('Bloom Strength').onChange((value) => {bloomParams.strength = value; setBloom()});
bloom.add(bloomParams, 'radius', 0, 1).name('Bloom Radius').onChange((value) => {bloomParams.radius = value; setBloom()});

// presets
var presets = {
    // placeholder
    None: {},
    // night
    Night: {
        skyColor: 0xa2a34,
        seaColor: 0x91d39,
        ambience: 1,
        bloomStrength: 0.05,
        bloomRadius: 0.0,
        timeOfDay: 0.7,
        texture: skyTextureNight
    },
    // day
    Day: {
        skyColor: 0xaeced7,
        seaColor: 0x65afb9,
        ambience: 0.1,
        bloomStrength: 0.3,
        bloomRadius: 0.4,
        timeOfDay: 0.25,
        texture: skyTexture
    }
};

var presetsTerrain = {
    None: {},
    Default: {
        skyColor: 0xaeced7,
        skyIntensity: 1.0,
        ambience: 0.1,
        mDistro: 0.5,
        mHeight: 2.8,
        mBump: 2.0,
        mComplex: 8.0,
        iScale: 1.0,
        iArea: 3.9,
        iHighPt: 0.5,        
        lConcentration: 1.0,
        lHeight: 0.1,
        lBump: 2.0,
        lSharp: 0.2,
        lWaterHt: 0.02,
        lArea: 0.5,
        tMin: 0.1,
        tMax: 0.3,
        tDensity: 1.01,
        tSegment: 3,
        rMin: 0.05,
        rMax: 0.1,
        rDensity: 0.98,
        rScale: 0.5,
        cBase: 0xffff00,
        cBaseHt: 0.05,
        cLayer1: 0x7abf89,
        cLayer1Ht: 0.4,
        cLayer2: 0xafeb9b,
        cLayer2Ht: 1.0,
        cTop: 0xffffff,
        cTopHt: 1.0,
        seaColor: 0x65afb9
    },
    FlatHilly: {
        skyColor: 0xf1fff7,
        skyIntensity: 0.5,
        ambience: 1.0,
        mDistro: 0.9,
        mHeight: 1.6,
        mBump: 6.0,
        mComplex: 5.7,
        iScale: 1.0,
        iArea: 5.3,
        iHighPt: 0.19,        
        lConcentration: 0.6,
        lHeight: 0.2,
        lBump: 2.0,
        lSharp: 0.23,
        lWaterHt: -0.084,
        lArea: 0.74,
        tMin: 0.03,
        tMax: 0.6,
        tDensity: 1.02,
        tSegment: 5,
        rMin: 0.05,
        rMax: 0.45,
        rDensity: 1.01,
        rScale: 0.3,
        cBase: 0x9eb68e,
        cBaseHt: 0.008,
        cLayer1: 0x8ee1a0,
        cLayer1Ht: 0.4,
        cLayer2: 0xafeb9b,
        cLayer2Ht: 1.0,
        cTop: 0xffffff,
        cTopHt: 1.0,
        seaColor: 0xffffff
    },
    Marsh: {
        skyColor: 0xbad9ba,
        skyIntensity: 1.7,
        ambience: 0.47,
        mDistro: 0.1,
        mHeight: 0.0,
        mBump: 9.0,
        mComplex: 18.3,
        iScale: 1.1,
        iArea: 3.2,
        iHighPt: 0.1,        
        lConcentration: 2.0,
        lHeight: 0.09,
        lBump: 4.0,
        lSharp: 0.27,
        lWaterHt: 0.002,
        lArea: 3.33,
        tMin: 0.0,
        tMax: 0.05,
        tDensity: 0.9,
        tSegment: 2,
        rMin: 0.0,
        rMax: 0.45,
        rDensity: 1.01,
        rScale: 0.73,
        cBase: 0xb68e90,
        cBaseHt: 0.046,
        cLayer1: 0xb3a92b,
        cLayer1Ht: 0.4,
        cLayer2: 0xafeb9b,
        cLayer2Ht: 1.0,
        cTop: 0xffffff,
        cTopHt: 1.0,
        seaColor: 0xdec932
    },
    Forest: {
        skyColor: 0xde7070,
        skyIntensity: 2.0,
        ambience: 1.0,
        mDistro: 0.62,
        mHeight: 7.8,
        mBump: 5.0,
        mComplex: 9.5,
        iScale: 1.1,
        iArea: 2.1,
        iHighPt: 0.1,        
        lConcentration: 0.3,
        lHeight: 0.2,
        lBump: 4.0,
        lSharp: 0.56,
        lWaterHt: 0.046,
        lArea: 3.33,
        tMin: 0.1,
        tMax: 1.02,
        tDensity: 1.02,
        tSegment: 4,
        rMin: 0.0,
        rMax: 0.16,
        rDensity: 1.01,
        rScale: 0.04,
        cBase: 0xd7e315,
        cBaseHt: 0.046,
        cLayer1: 0xc2ebce,
        cLayer1Ht: 0.4,
        cLayer2: 0x77a4c5,
        cLayer2Ht: 0.6,
        cTop: 0xffffff,
        cTopHt: 1.0,
        seaColor: 0xeda9a9
    },
    Desert: {
        skyColor: 0xffd100,
        skyIntensity: 2.0,
        ambience: 0.0,
        mDistro: 0.27,
        mHeight: 1.1,
        mBump: 2.0,
        mComplex: 1.0,
        iScale: 1.0,
        iArea: 3.9,
        iHighPt: 0.6,        
        lConcentration: 0.9,
        lHeight: 0.06,
        lBump: 1.0,
        lSharp: 0.0,
        lWaterHt: -0.427,
        lArea: 0.5,
        tMin: 0.0,
        tMax: 0.0,
        tDensity: 0.9,
        tSegment: 4,
        rMin: 0.0,
        rMax: 0.0,
        rDensity: 0.95,
        rScale: 0.0,
        cBase: 0xf5e88a,
        cBaseHt: 0.09,
        cLayer1: 0xc8bb8e,
        cLayer1Ht: 0.4,
        cLayer2: 0xe6e0b7,
        cLayer2Ht: 0.7,
        cTop: 0xebeb11,
        cTopHt: 1.0,
        seaColor: 0xeda9a9
    }

};

// gui drop down
gui.add(presets, 'None', ['Day', 'Night']).name('Time of Day').onChange((value) => { updateParameters(value); });
gui.add(presetsTerrain, 'None', ['Default', 'FlatHilly', 'Marsh', 'Forest', 'Desert']).name('Land Presets').onChange((value) => { updatePresets(value); });
gui.add(lightParams, 'autoRotate').name('Auto Rotate').onChange((value) => {
    controls.autoRotate = value;
});

function updateParameters(option) {
    const newColor = new THREE.Color(presets[option].skyColor);
    skyColor.set(newColor);
    scene.background.set(newColor);
    scene.fog.color.set(newColor);
    directionalLight.color.set(newColor);
    ambientLight.color.set(newColor);
    ambientLight.intensity = presets[option].ambience;
    skyDomeMesh.material.uniforms.tintColor.value.copy(newColor);
    skyDomeMesh.material.uniforms.tintColor.needsUpdate = true;

    bloomParams.strength = presets[option].bloomStrength;
    bloomParams.radius = presets[option].bloomRadius;
    setBloom();
    
    sunMesh.material.uniforms.timeOfDay.value = presets[option].timeOfDay;
    sunMesh.material.uniforms.timeOfDay.needsUpdate = true;

    skyDomeMesh.material.uniforms.skyTexture.value = presets[option].texture;
    const newSeaColor = new THREE.Color(presets[option].seaColor);
    waterMaterial.uniforms.baseColor.value.copy(newSeaColor);
    waterMaterial.uniforms.baseColor.needsUpdate = true;
}

function updatePresets(option) {
    const newColor = new THREE.Color(presetsTerrain[option].skyColor);
    skyColor.set(newColor);
    scene.background.set(newColor);
    scene.fog.color.set(newColor);
    directionalLight.color.set(newColor);
    directionalLight.intensity = presetsTerrain[option].skyIntensity;
    ambientLight.intensity = presetsTerrain[option].ambience;
    ambientLight.color.set(newColor);
    skyDomeMesh.material.uniforms.tintColor.value.copy(newColor);
    skyDomeMesh.material.uniforms.tintColor.needsUpdate = true;
    const newSeaColor = new THREE.Color(presetsTerrain[option].seaColor);
    waterMaterial.uniforms.baseColor.value.copy(newSeaColor);
    waterMaterial.uniforms.baseColor.needsUpdate = true;

    noiseParams.noiseFrequency = presetsTerrain[option].mDistro;
    noiseParams.noiseAmplitude = presetsTerrain[option].mHeight;
    noiseParams.noiseOctaves = presetsTerrain[option].mBump;
    noiseParams.noiseLacunarity = presetsTerrain[option].mComplex;
    noiseParams.noiseSize = presetsTerrain[option].iScale;
    noiseParams.falloffRadius = presetsTerrain[option].iArea;
    noiseParams.falloffIntensity = presetsTerrain[option].iHighPt;
    minZParams.noiseFrequency = presetsTerrain[option].lConcentration;
    minZParams.noiseAmplitude = presetsTerrain[option].lHeight;
    minZParams.noiseOctaves = presetsTerrain[option].lBump;
    minZParams.noisePersistence = presetsTerrain[option].lSharp;
    minZParams.waterOffset = presetsTerrain[option].lWaterHt;
    minZParams.radiusOffset = presetsTerrain[option].lArea;

    treeParams.minHeight = presetsTerrain[option].tMin;
    treeParams.maxHeight = presetsTerrain[option].tMax;
    treeParams.density = presetsTerrain[option].tDensity;
    treeParams.segments = presetsTerrain[option].tSegment;
    rockParams.minHeight = presetsTerrain[option].rMin;
    rockParams.maxHeight = presetsTerrain[option].rMax;
    rockParams.density = presetsTerrain[option].rDensity;
    rockParams.scaleFactor = presetsTerrain[option].rScale;

    terrainColor.bottomColor = presetsTerrain[option].cBase;
    terrainColor.threshold1 = presetsTerrain[option].cBaseHt;
    terrainColor.brownGreenColor = presetsTerrain[option].cLayer1;
    terrainColor.threshold2 = presetsTerrain[option].cLayer1Ht;
    terrainColor.darkerGreenColor = presetsTerrain[option].cLayer2;
    terrainColor.threshold3 = presetsTerrain[option].cLayer2Ht;
    terrainColor.topColor = presetsTerrain[option].cTop;
    terrainColor.threshold4 = presetsTerrain[option].cTopHt;
    
    doTerrainStuff();
    generateColor();
}

// leave this closed I guess otherwise too many options
// mountains.open();
// islands.open();
// lands.open();
// trees.open();
// rocks.open();
// lights.open();
// bloom.open();
// colorControl.open();

// simple trail
var mainObject = PlayerMesh;
const maxTrailLength = 80;
const trailSpheres = [];

function createSphereAtPosition(position) {
    const sphereGeometry = new THREE.SphereGeometry(0.005);
    const sphereMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9});
    const sphereMaterialDash = new THREE.MeshBasicMaterial({ color: 0xFF0000, transparent: true, opacity: 0.9});
    const trailSphere = new THREE.Mesh(sphereGeometry, sphereMaterial);
    if (dash) {
        trailSphere.material.color.set(0xff0000);
    }

    trailSphere.position.copy(position);
    
    scene.add(trailSphere);
    trailSpheres.push(trailSphere);
    
    if (trailSpheres.length > maxTrailLength) {
        const sphereToRemove = trailSpheres.shift();
        scene.remove(sphereToRemove);
    }
}

function updateTrail() {
    var pos;
    createSphereAtPosition(mainObject.position);

    for (let i = trailSpheres.length - 1; i >= 0; i--) {
        const trailSphere = trailSpheres[i];
        trailSphere.material.opacity -= 0.005;

        const newScale = trailSphere.material.opacity;
        trailSphere.scale.set(newScale, newScale, newScale);
        
        if (trailSphere.material.opacity <= 0) {
            trailSpheres.splice(i, 1);
            scene.remove(trailSphere);
        }
    }
}
const bloomPass = new UnrealBloomPass(
     new THREE.Vector2(window.innerWidth, window.innerHeight),
     1.5,
     .4,
     1.
);

function setBloom() {
    bloomPass.strength = bloomParams.strength;
    bloomPass.radius = bloomParams.radius;
}

setBloom();

const renderPass = new RenderPass(scene, camera);
const composer = new EffectComposer(renderer);
composer.addPass(renderPass);
composer.addPass(bloomPass);

var points;
var path;
var pathObject;

function updatePoints() {
    var xPos =  noiseParams.falloffCenterX;
    var yPos = -noiseParams.falloffCenterY;
    var areaSize =  noiseParams.falloffRadius;
    if (areaSize > 7.5) {
        areaSize = 7.5;
    }
    points = [
        new THREE.Vector3(areaSize+xPos,2,yPos),
        new THREE.Vector3(xPos,1,-areaSize+yPos),
        new THREE.Vector3(-areaSize+xPos,2,yPos),
        new THREE.Vector3(xPos,1,areaSize+yPos),
    ]
    path = new THREE.CatmullRomCurve3(points, true); 
    if (pathObject) {
        scene.remove(pathObject);
    }
    const pathGeometry = new THREE.BufferGeometry().setFromPoints(path.getPoints(50));
    const pathMaterial = new THREE.LineBasicMaterial({
        color: 0xff0000,
        transparent: true,
        opacity: 0.0
    });
    // did you want to keep the line in there?
    // pathObject = new THREE.Line(pathGeometry, pathMaterial);
    // scene.add(pathObject);
}
updatePoints();

//var path = new THREE.CatmullRomCurve3(points, true);

/* the embed runs its own rAF loop — pause it when the demo is off screen or
   not clicked into, so scrolling the page doesn't pay for three.js frames */
let demoVisible = true;
new IntersectionObserver(function(es){ demoVisible = es[0].isIntersecting; },
  {threshold:0}).observe(document.body);

function animate(time) {
    requestAnimationFrame(animate)
    if (!demoVisible || document.hidden) return;
    updateTrail();
    if (lightParams.autoRotate) controls.update();

    if (!bird) {
        const t = (time/2000 % 5) / 5;
        if (t) {
            const position = path.getPointAt(t);
            const tangent = path.getTangentAt(t).normalize();
            tangent.y += 5;

            if (PlaneMesh) {
                PlaneMesh.position.set(0,0,0);
                PlayerMesh.position.copy(position);
                PlaneMesh.lookAt(position.clone().add(tangent));
            }
        // PlayerMesh.rotation.z = 90*Math.PI/180;         
        // PlaneMesh.rotation.x += -90*Math.PI/180;
        // PlaneMesh.rotation.y = 180*Math.PI/180;
        }
    }
    // animate shader
    waterMaterial.uniforms.time.value += 0.01;
    material.uniforms.time.value += 0.01;
    material_sun.uniforms.time.value += 0.01;
    render()

    // stats removed for the portfolio embed
}

function render() {
    composer.render();
    //renderer.render(scene, camera)
}
window.addEventListener('keydown', OnKeyDown, false);
window.addEventListener('keyup', OnKeyUp, false);

animate()
//render()